import { Terminal } from "@xterm/headless";
import { randomUUID } from "node:crypto";
import { statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  bridgeSnapshotToBlockedKind,
  bridgeSnapshotToRunState,
  isBridgeConfirmedIdle,
  normalizeBlockedKind,
  type PtyBridgeSnapshot,
} from "./pty-tracker.ts";
import type { BlockedKind, PtyRenderView, PtyRunState } from "./types.ts";
import { serializeXtermRowAnsi, serializeXtermRowHtml } from "./xterm-render.ts";

export const OSC_7501_PROBE_REPLY =
  "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

export interface Osc7501Event {
  state?: PtyRunState;
  kind?: string;
  title?: string;
  msg?: string;
  isProbe?: boolean;
}

/**
 * Parse AGY OSC 7501 (Program Status Protocol) payload.
 * Supports probe (`?`), JSON (`{"state":"working","title":"..."}`),
 * colon-delimited Program Status Protocol (`state=blocked:kind=permission:app=antigravity`),
 * and semicolon/ampersand key=value (`state=working;title=...`).
 */
export function parseOsc7501(data: string): Osc7501Event {
  const trimmed = data.trim();
  if (!trimmed) return {};
  if (trimmed === "?" || trimmed.startsWith("?:")) return { isProbe: true };

  let fields: Record<string, string> = {};
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") fields[k.toLowerCase()] = v;
      }
    } catch {
      return {};
    }
  } else {
    // Split on `:`, `;`, or `&` only when followed by a `<key>=` token so colons
    // inside `title=...` or `msg=...` values stay intact.
    const parts = trimmed.split(/[:;&](?=[a-zA-Z_][a-zA-Z0-9_-]*=)/);
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const k = part.slice(0, eq).trim().toLowerCase();
      const v = part.slice(eq + 1).trim();
      if (k) fields[k] = v;
    }
  }

  const out: Osc7501Event = {};
  const rawState = (fields.state ?? fields.status ?? "").toLowerCase();
  if (rawState === "idle" || rawState === "ready" || rawState === "clear") out.state = "idle";
  else if (rawState === "working" || rawState === "running" || rawState === "busy") out.state = "working";
  else if (rawState === "blocked" || rawState === "waiting" || rawState === "needs_you" || rawState === "attention")
    out.state = "blocked";
  else if (rawState === "done" || rawState === "completed") out.state = "done";
  else if (rawState === "error" || rawState === "failed") out.state = "error";

  if (fields.kind) out.kind = fields.kind.toLowerCase();
  if (fields.title) out.title = fields.title;
  if (fields.msg) out.msg = fields.msg;
  return out;
}

export interface PtySessionConfig {
  key: string;
  command: string[];
  cwd: string;
  cols: number;
  rows: number;
  ptyId?: string;
  ptyStateDir?: string;
  extraEnv?: Record<string, string>;
  onUpdate: () => void;
  onExit?: (exitCode: number | null) => void;
}

const MAX_SYNC_HOLD_MS = 60;

/**
 * Manages a single embedded `agy` subprocess attached to a native `Bun.Terminal`
 * PTY and backed by an `@xterm/headless` VT100/TrueColor/CJK terminal emulator.
 */
export class PtySession implements PtyRenderView {
  key: string;
  readonly ptyId: string;
  readonly ptyStateDir: string | null;
  readonly cwd: string;
  readonly terminal: Terminal;
  private proc: Bun.Subprocess | null = null;
  private onUpdate: () => void;
  private onExitCb?: (exitCode: number | null) => void;

  runState: PtyRunState = "starting";
  blockedKind: BlockedKind = "";
  liveTitle = "";
  unread = false;
  cursorVisible = true;
  syncOutput = false;
  exitCode: number | null = null;
  lastOutputAtMs = Date.now();
  startedAtMs = Date.now();
  scrollOffset = 0;

  /** Whether child emitted real OSC 7501 status updates */
  hasOsc7501 = false;
  osc7501UpdatedAtMs = 0;
  /** Timestamp when OSC 7501 explicitly transitioned out of `blocked` to a non-blocked state */
  osc7501ClearedBlockedAtMs = 0;
  /** Latest statusLine bridge confirmation metadata */
  bridgeConfirmedIdle = false;
  bridgeUpdatedAtMs = 0;
  contextPct: number | null = null;
  contextEstimated = false;
  /** Lightweight file-stat cache for throttled bridge polling */
  lastBridgeCheckAtMs = 0;
  lastBridgeMtimeMs = 0;
  lastBridgeSize = -1;

  private cols: number;
  private rows: number;
  private active = false;
  private disposed = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private decoder = new TextDecoder();

  constructor(cfg: PtySessionConfig) {
    this.key = cfg.key;
    this.ptyId = cfg.ptyId?.trim() || randomUUID();
    this.ptyStateDir = cfg.ptyStateDir?.trim() || null;
    let validCwd = homedir();
    if (cfg.cwd) {
      try {
        if (statSync(cfg.cwd).isDirectory()) {
          validCwd = cfg.cwd;
        }
      } catch {
        // fallback to homedir
      }
    }
    this.cwd = validCwd;
    this.cols = Math.max(20, cfg.cols);
    this.rows = Math.max(5, cfg.rows);
    this.onUpdate = cfg.onUpdate;
    this.onExitCb = cfg.onExit;

    this.terminal = new Terminal({
      cols: this.cols,
      rows: this.rows,
      scrollback: 2000,
      allowProposedApi: true,
    });

    this.registerTerminalHandlers();
    this.spawn(cfg.command, cfg.extraEnv);
  }

  private registerTerminalHandlers(): void {
    // Forward emulator replies (DSR, DA1, DECRQM, etc.) back to the PTY child
    this.terminal.onData((reply) => {
      if (!this.disposed) {
        try {
          this.proc?.terminal?.write(reply);
        } catch {
          // PTY may already be closed
        }
      }
    });

    // OSC 10 / 11 foreground/background color queries — reply immediately with dark palette
    this.terminal.parser.registerOscHandler(10, (data) => {
      if (data.trim() === "?") {
        this.writeRaw("\x1b]10;rgb:e6e6/eded/f3f3\x07");
      }
      return true;
    });
    this.terminal.parser.registerOscHandler(11, (data) => {
      if (data.trim() === "?") {
        this.writeRaw("\x1b]11;rgb:0d0d/1111/1717\x07");
      }
      return true;
    });

    // OSC 0 / 2 window title
    const handleTitle = (data: string) => {
      const cleaned = data.trim();
      if (cleaned) {
        this.liveTitle = cleaned;
        this.notify();
      }
      return true;
    };
    this.terminal.parser.registerOscHandler(0, handleTitle);
    this.terminal.parser.registerOscHandler(2, handleTitle);

    // OSC 7501 AGY status reporting (Program Status Protocol)
    this.terminal.parser.registerOscHandler(7501, (data) => {
      const ev = parseOsc7501(data);
      if (ev.isProbe) {
        // Advertise Program Status Protocol support so `agy` actively emits OSC 7501 state updates
        this.writeRaw(OSC_7501_PROBE_REPLY);
        return true;
      }
      if (ev.state) {
        const prevState = this.runState;
        this.hasOsc7501 = true;
        this.osc7501UpdatedAtMs = Date.now();
        if (ev.state === "blocked") {
          this.osc7501ClearedBlockedAtMs = 0;
          this.blockedKind = normalizeBlockedKind(ev.kind) || "other";
        } else {
          if (prevState === "blocked") {
            this.osc7501ClearedBlockedAtMs = this.osc7501UpdatedAtMs;
          }
          this.blockedKind = "";
        }
        this.runState = ev.state;
        if (
          !this.active &&
          this.osc7501UpdatedAtMs - this.startedAtMs > 2000 &&
          (ev.state === "blocked" || ev.state === "done" || ev.state === "error")
        ) {
          this.unread = true;
        }
      }
      if (ev.title) {
        this.liveTitle = ev.title;
      }
      this.notify();
      return true;
    });

    // Track DECTCEM cursor visibility (?25h / ?25l) and Synchronized Output (?2026h / ?2026l)
    this.terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      for (const p of params) {
        const val = Array.isArray(p) ? p[0] : p;
        if (val === 25) this.cursorVisible = true;
        if (val === 2026) this.beginSyncOutput();
      }
      return false; // Let xterm process normally
    });
    this.terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      for (const p of params) {
        const val = Array.isArray(p) ? p[0] : p;
        if (val === 25) this.cursorVisible = false;
        if (val === 2026) this.endSyncOutput();
      }
      return false;
    });
  }

  private beginSyncOutput(): void {
    this.syncOutput = true;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncOutput = false;
      this.syncTimer = null;
      this.onUpdate();
    }, MAX_SYNC_HOLD_MS);
  }

  private endSyncOutput(): void {
    this.syncOutput = false;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.onUpdate();
  }

  private spawn(command: string[], extraEnv?: Record<string, string>): void {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      // Strip parent agent env vars so child `agy` starts cleanly as an independent interactive TUI
      if (k.startsWith("ANTIGRAVITY_")) continue;
      env[k] = v;
    }
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    env.AGY_CLI_OSC94 = "off";
    env.AGY_CC_PTY_ID = this.ptyId;
    if (this.ptyStateDir) {
      env.AGY_CC_PTY_STATE_DIR = this.ptyStateDir;
    }
    if (extraEnv) {
      Object.assign(env, extraEnv);
    }

    const proc = Bun.spawn(command, {
      cwd: this.cwd,
      env,
      terminal: {
        cols: this.cols,
        rows: this.rows,
        data: (_term, chunk) => {
          if (this.disposed) return;
          this.lastOutputAtMs = Date.now();
          if (this.runState === "starting") {
            this.runState = "idle";
          }
          // Mark background unread only after initial 2s startup settle
          if (!this.active && this.lastOutputAtMs - this.startedAtMs > 2000) {
            this.unread = true;
          }
          const str = this.decoder.decode(chunk, { stream: true });
          if (str) {
            this.terminal.write(str, () => {
              if (!this.syncOutput && !this.disposed) {
                this.onUpdate();
              }
            });
          }
        },
      },
    });

    this.proc = proc;
    proc.exited.then((code) => {
      if (this.disposed) return;
      this.exitCode = code;
      this.runState = "exited";
      this.blockedKind = "";
      this.syncOutput = false;
      this.terminal.write(`\r\n\x1b[2m[Process exited with code ${code}]\x1b[0m\r\n`, () => {
        this.onUpdate();
      });
      this.onExitCb?.(code);
    });
  }

  private notify(): void {
    if (!this.disposed && !this.syncOutput) {
      this.onUpdate();
    }
  }

  setActive(active: boolean): void {
    this.active = active;
    if (active) {
      this.unread = false;
    }
  }

  isRunning(): boolean {
    return !this.disposed && this.runState !== "exited";
  }

  getPid(): number | null {
    return this.proc?.pid ?? null;
  }

  getPtyStatePath(): string | null {
    if (!this.ptyStateDir) return null;
    return join(this.ptyStateDir, `${this.ptyId}.json`);
  }

  /**
   * Merge live state snapshot written by `agy-statusline` (`AGY_CC_PTY_ID` bridge).
   * Returns `true` if observable PTY status metadata changed.
   */
  applyBridgeSnapshot(snap: PtyBridgeSnapshot): boolean {
    if (this.disposed || this.runState === "exited") return false;
    let changed = false;

    const nextConfirmedIdle = isBridgeConfirmedIdle(snap);
    if (this.bridgeConfirmedIdle !== nextConfirmedIdle) {
      this.bridgeConfirmedIdle = nextConfirmedIdle;
      changed = true;
    }
    if (snap.tsMs > this.bridgeUpdatedAtMs) {
      this.bridgeUpdatedAtMs = snap.tsMs;
    }
    if (snap.contextPct !== undefined) {
      const nextPct = snap.contextPct;
      const nextEst = Boolean(snap.contextEstimated);
      if (this.contextPct !== nextPct || this.contextEstimated !== nextEst) {
        this.contextPct = nextPct;
        this.contextEstimated = nextEst;
        changed = true;
      }
    }

    const mapped = bridgeSnapshotToRunState(snap);
    if (mapped) {
      let nextState: PtyRunState = this.runState;
      let nextBlockedKind: BlockedKind = this.blockedKind;
      if (mapped === "blocked") {
        nextState = "blocked";
        const bridgeKind = bridgeSnapshotToBlockedKind(snap);
        if (!nextBlockedKind || nextBlockedKind === "other") {
          nextBlockedKind = bridgeKind || "other";
        }
      } else if (snap.runningSubagents > 0 || snap.taskCount > 0) {
        if (nextState === "idle" || nextState === "done" || nextState === "starting") {
          nextState = "working";
          nextBlockedKind = "";
        }
      } else if (!this.hasOsc7501) {
        nextState = mapped;
        nextBlockedKind = "";
      }

      if (nextState !== this.runState || nextBlockedKind !== this.blockedKind) {
        this.runState = nextState;
        this.blockedKind = nextBlockedKind;
        if (
          !this.active &&
          Date.now() - this.startedAtMs > 2000 &&
          (nextState === "blocked" || nextState === "error")
        ) {
          this.unread = true;
        }
        changed = true;
      }
    }

    return changed;
  }

  getSize(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  getCursorPosition(): { x: number; y: number } {
    const buf = this.terminal.buffer.active;
    return { x: buf.cursorX, y: buf.cursorY };
  }

  getMouseTrackingMode(): string {
    return this.terminal.modes.mouseTrackingMode;
  }

  isBracketedPasteMode(): boolean {
    return this.terminal.modes.bracketedPasteMode;
  }

  renderRow(rowIndex: number, width: number): string {
    return serializeXtermRowAnsi(this.terminal, this.scrollOffset, rowIndex, width);
  }

  renderHtmlRows(width = this.cols, rows = this.rows): string[] {
    const cur = this.getCursorPosition();
    const showCur = this.cursorVisible && this.scrollOffset === 0;
    const out: string[] = [];
    for (let y = 0; y < rows; y++) {
      out.push(
        serializeXtermRowHtml(
          this.terminal,
          this.scrollOffset,
          y,
          width,
          showCur && y === cur.y ? cur.x : -1
        )
      );
    }
    return out;
  }

  resize(cols: number, rows: number): void {
    const nextCols = Math.max(20, cols);
    const nextRows = Math.max(5, rows);
    if (nextCols === this.cols && nextRows === this.rows) return;
    this.cols = nextCols;
    this.rows = nextRows;
    try {
      this.terminal.resize(nextCols, nextRows);
    } catch {
      // ignore
    }
    try {
      this.proc?.terminal?.resize(nextCols, nextRows);
    } catch {
      // ignore if already exited
    }
    this.clampScrollOffset();
  }

  writeRaw(data: string | Uint8Array): void {
    if (this.disposed || this.runState === "exited") return;
    try {
      this.proc?.terminal?.write(data);
    } catch {
      // ignore
    }
  }

  sendUserInput(data: string | Uint8Array): void {
    if (this.scrollOffset > 0) {
      this.scrollOffset = 0;
    }
    this.writeRaw(data);
  }

  scrollLines(delta: number): void {
    const buf = this.terminal.buffer.active;
    if (buf.type === "alternate") {
      this.scrollOffset = 0;
      return;
    }
    this.scrollOffset = Math.max(0, Math.min(buf.baseY, this.scrollOffset + delta));
    this.onUpdate();
  }

  scrollToBottom(): void {
    if (this.scrollOffset !== 0) {
      this.scrollOffset = 0;
      this.onUpdate();
    }
  }

  private clampScrollOffset(): void {
    const buf = this.terminal.buffer.active;
    if (buf.type === "alternate") {
      this.scrollOffset = 0;
    } else {
      this.scrollOffset = Math.max(0, Math.min(buf.baseY, this.scrollOffset));
    }
  }

  /**
   * Synchronously terminate the child process and free xterm resources.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    const statePath = this.getPtyStatePath();
    if (statePath) {
      try {
        unlinkSync(statePath);
      } catch {
        // ignore
      }
    }
    try {
      this.proc?.terminal?.close();
    } catch {
      // ignore
    }
    try {
      this.proc?.kill("SIGTERM");
    } catch {
      // ignore
    }
    const p = this.proc;
    if (p) {
      setTimeout(() => {
        try {
          if (p.exitCode === null) p.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1200).unref();
    }
    try {
      this.terminal.dispose();
    } catch {
      // ignore
    }
  }
}
