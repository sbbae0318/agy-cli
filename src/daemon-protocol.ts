import { homedir } from "node:os";
import { join } from "node:path";
import type { UiState } from "./store.ts";
import type { BlockedKind, PtyRenderView, PtyRunState, SessionRecord, ViewMode } from "./types.ts";

export function defaultDaemonSocketPath(homeDir = homedir()): string {
  const envSock = process.env.AGY_CC_SOCKET;
  if (envSock && envSock.trim()) return envSock.trim();
  const xdgCache = process.env.XDG_CACHE_HOME;
  if (xdgCache && xdgCache.trim()) {
    return join(xdgCache, "agy-cc", "daemon.sock");
  }
  return join(homeDir, ".cache", "agy-cc", "daemon.sock");
}

export interface PtySummary {
  key: string;
  cwd: string;
  runState: PtyRunState;
  blockedKind?: BlockedKind;
  liveTitle: string;
  unread: boolean;
  cursorVisible: boolean;
  scrollOffset: number;
  exitCode: number | null;
  cols: number;
  rows: number;
  mouseTrackingMode: string;
  bracketedPasteMode: boolean;
  hasOsc7501?: boolean;
  osc7501UpdatedAtMs?: number;
  osc7501ClearedBlockedAtMs?: number;
  bridgeConfirmedIdle?: boolean;
  bridgeUpdatedAtMs?: number;
  contextPct?: number | null;
  contextEstimated?: boolean;
}

export interface PtyFrameData {
  sessionId: string;
  cols: number;
  rows: number;
  lines: string[];
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  scrollOffset: number;
  runState: PtyRunState;
  blockedKind?: BlockedKind;
  mouseTrackingMode: string;
  bracketedPasteMode: boolean;
}

export interface DaemonWebInfo {
  url: string;
  host: string;
  port: number;
  requiresAuth: boolean;
  token?: string;
}

export interface DaemonStatusInfo {
  pid: number;
  startedAtMs: number;
  liveCount: number;
  liveSessions: Array<{
    id: string;
    folder: string;
    title: string;
    runState: PtyRunState;
    blockedKind?: BlockedKind;
    cwd: string;
  }>;
  clientsCount: number;
  web?: DaemonWebInfo | null;
}

export interface DaemonStatePayload {
  catalog: SessionRecord[];
  tempSessions: SessionRecord[];
  ptys: PtySummary[];
  lastActiveSessionId: string | null;
  uiState: UiState;
  web?: DaemonWebInfo | null;
}

export type ClientMessage =
  | { type: "hello"; showAll?: boolean; agyArgs?: string[] }
  | { type: "status" }
  | { type: "shutdown" }
  | { type: "detach" }
  | { type: "enable-web"; host?: string; port?: number; token?: string; noAuth?: boolean }
  | { type: "set-show-all"; showAll: boolean }
  | { type: "refresh-catalog" }
  | { type: "open-session"; sessionId: string; cols: number; rows: number; focus: boolean }
  | { type: "new-session"; cwd: string; cols: number; rows: number; createdDir?: boolean }
  | { type: "subscribe-pty"; sessionId: string | null; cols?: number; rows?: number; active?: boolean }
  | { type: "pty-input"; sessionId: string; data: string }
  | { type: "pty-raw"; sessionId: string; data: string }
  | { type: "pty-resize"; sessionId: string; cols: number; rows: number }
  | { type: "pty-scroll"; sessionId: string; delta?: number; reset?: boolean }
  | { type: "stop-pty"; sessionId: string }
  | { type: "archive-session"; sessionId: string }
  | { type: "unarchive-session"; sessionId: string }
  | { type: "set-starred"; sessionId: string; starred: boolean }
  | { type: "mark-read"; sessionId: string }
  | { type: "save-sidebar-width"; width: number }
  | { type: "save-view-mode"; viewMode: ViewMode }
  | { type: "save-project-order"; projectOrder: string[] };

export type DaemonMessage =
  | { type: "state"; data: DaemonStatePayload }
  | { type: "pty-frame"; data: PtyFrameData }
  | { type: "session-opened"; sessionId: string; focus: boolean; createdDir?: boolean }
  | { type: "session-rebound"; oldSessionId: string; newSessionId: string }
  | { type: "status"; data: DaemonStatusInfo }
  | { type: "web-ready"; data: DaemonWebInfo }
  | { type: "toast"; message: string }
  | { type: "error"; message: string }
  | { type: "bye" };

export function encodeNdjson(msg: ClientMessage | DaemonMessage): string {
  return JSON.stringify(msg) + "\n";
}

export class NdjsonLineDecoder {
  private buf = "";
  private decoder = new TextDecoder();

  push(chunk: string | Uint8Array): unknown[] {
    const str = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    this.buf += str;
    const out: unknown[] = [];
    let nl = this.buf.indexOf("\n");
    while (nl !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) {
        try {
          out.push(JSON.parse(line));
        } catch {
          // Ignore malformed line
        }
      }
      nl = this.buf.indexOf("\n");
    }
    return out;
  }
}

/**
 * Lightweight TUI-side proxy implementing `PtyRenderView` from daemon `PtySummary` + `PtyFrameData`.
 * Lets `ScreenRenderer` render daemon-hosted PTYs identically to local in-process PTYs.
 */
export class RemotePtyProxy implements PtyRenderView {
  key: string;
  cwd: string;
  runState: PtyRunState;
  blockedKind: BlockedKind;
  liveTitle: string;
  unread: boolean;
  cursorVisible: boolean;
  scrollOffset: number;
  exitCode: number | null;
  hasOsc7501: boolean;
  osc7501UpdatedAtMs: number;
  osc7501ClearedBlockedAtMs: number;
  bridgeConfirmedIdle: boolean;
  bridgeUpdatedAtMs: number;
  contextPct: number | null;
  contextEstimated: boolean;
  cols: number;
  rows: number;
  private mouseTrackingMode: string;
  private bracketedPasteMode: boolean;
  private cursorX = 0;
  private cursorY = 0;
  private lines: string[] = [];

  constructor(summary: PtySummary) {
    this.key = summary.key;
    this.cwd = summary.cwd;
    this.runState = summary.runState;
    this.blockedKind = summary.blockedKind ?? "";
    this.liveTitle = summary.liveTitle;
    this.unread = summary.unread;
    this.cursorVisible = summary.cursorVisible;
    this.scrollOffset = summary.scrollOffset;
    this.exitCode = summary.exitCode;
    this.hasOsc7501 = Boolean(summary.hasOsc7501);
    this.osc7501UpdatedAtMs = summary.osc7501UpdatedAtMs ?? 0;
    this.osc7501ClearedBlockedAtMs = summary.osc7501ClearedBlockedAtMs ?? 0;
    this.bridgeConfirmedIdle = Boolean(summary.bridgeConfirmedIdle);
    this.bridgeUpdatedAtMs = summary.bridgeUpdatedAtMs ?? 0;
    this.contextPct = typeof summary.contextPct === "number" ? summary.contextPct : null;
    this.contextEstimated = Boolean(summary.contextEstimated);
    this.cols = summary.cols;
    this.rows = summary.rows;
    this.mouseTrackingMode = summary.mouseTrackingMode;
    this.bracketedPasteMode = summary.bracketedPasteMode;
  }

  applySummary(summary: PtySummary): void {
    this.key = summary.key;
    this.cwd = summary.cwd;
    this.runState = summary.runState;
    this.blockedKind = summary.blockedKind ?? "";
    this.liveTitle = summary.liveTitle;
    this.unread = summary.unread;
    this.cursorVisible = summary.cursorVisible;
    this.scrollOffset = summary.scrollOffset;
    this.exitCode = summary.exitCode;
    this.hasOsc7501 = Boolean(summary.hasOsc7501);
    this.osc7501UpdatedAtMs = summary.osc7501UpdatedAtMs ?? 0;
    this.osc7501ClearedBlockedAtMs = summary.osc7501ClearedBlockedAtMs ?? 0;
    this.bridgeConfirmedIdle = Boolean(summary.bridgeConfirmedIdle);
    this.bridgeUpdatedAtMs = summary.bridgeUpdatedAtMs ?? 0;
    this.contextPct = typeof summary.contextPct === "number" ? summary.contextPct : null;
    this.contextEstimated = Boolean(summary.contextEstimated);
    this.cols = summary.cols;
    this.rows = summary.rows;
    this.mouseTrackingMode = summary.mouseTrackingMode;
    this.bracketedPasteMode = summary.bracketedPasteMode;
  }

  applyFrame(frame: PtyFrameData): void {
    this.cols = frame.cols;
    this.rows = frame.rows;
    this.lines = frame.lines;
    this.cursorX = frame.cursorX;
    this.cursorY = frame.cursorY;
    this.cursorVisible = frame.cursorVisible;
    this.scrollOffset = frame.scrollOffset;
    this.runState = frame.runState;
    if (frame.blockedKind !== undefined) {
      this.blockedKind = frame.blockedKind;
    } else if (frame.runState !== "blocked") {
      this.blockedKind = "";
    }
    this.mouseTrackingMode = frame.mouseTrackingMode;
    this.bracketedPasteMode = frame.bracketedPasteMode;
  }

  isRunning(): boolean {
    return this.runState !== "exited";
  }

  getCursorPosition(): { x: number; y: number } {
    return { x: this.cursorX, y: this.cursorY };
  }

  getMouseTrackingMode(): string {
    return this.mouseTrackingMode;
  }

  isBracketedPasteMode(): boolean {
    return this.bracketedPasteMode;
  }

  renderRow(rowIndex: number, width: number): string {
    const line = this.lines[rowIndex];
    if (line !== undefined) return line;
    return `\x1b[0m${" ".repeat(Math.max(0, width))}`;
  }
}
