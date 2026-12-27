import type { Socket, SocketListener } from "bun";
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { probeDaemonStatus } from "./daemon-client.ts";
import {
  encodeNdjson,
  NdjsonLineDecoder,
  type ClientMessage,
  type DaemonMessage,
  type DaemonStatePayload,
  type DaemonStatusInfo,
  type DaemonWebInfo,
  type PtyFrameData,
  type PtySummary,
} from "./daemon-protocol.ts";
import { PtySession } from "./pty-session.ts";
import {
  cleanupStalePtyStateFiles,
  defaultPtyStateDir,
  planPtyRebindings,
  readPtyBridgeSnapshot,
} from "./pty-tracker.ts";
import { effectiveSessionState } from "./renderer.ts";
import {
  folderLabel,
  loadSessionCatalog,
  loadUiState,
  saveUiState,
  type UiState,
} from "./store.ts";
import { DEFAULT_WEB_PORT, type AppOptions, type SessionRecord, type ViewMode } from "./types.ts";
import {
  buildPickerCandidates,
  collectWorkspaceEntries,
  ensureLaunchDirectory,
  normalizeDirPath,
  recordRecentDir,
} from "./workspace-picker.ts";

export interface WebServerHandle {
  info: DaemonWebInfo;
  stop(): void;
}

export interface DaemonObserver {
  onStateChange: () => void;
  onPtyUpdate: (sessionId: string) => void;
  onSessionRebound?: (oldSessionId: string, newSessionId: string) => void;
}

interface ClientConn {
  socket: Socket<ClientConn>;
  decoder: NdjsonLineDecoder;
  subscribedSessionId: string | null;
  showAll: boolean;
  isInteractive: boolean;
}

const IDLE_EXIT_GRACE_MS = 5000;
const ORPHAN_PTY_MIN_AGE_MS = 10_000;
const ORPHAN_PTY_MISS_THRESHOLD = 2;

export class AgyDaemon {
  readonly opts: AppOptions;
  readonly ptyStateDir: string;
  readonly startedAtMs = Date.now();

  private listener: SocketListener<ClientConn> | null = null;
  private clients = new Set<ClientConn>();
  private observers = new Set<DaemonObserver>();
  private webHandle: WebServerHandle | null = null;

  private catalog: SessionRecord[] = [];
  private tempSessions: SessionRecord[] = [];
  private tempSessionMeta = new Map<
    string,
    { cwd: string; createdAtMs: number; knownIdsAtLaunch: Set<string> }
  >();
  private livePtys = new Map<string, PtySession>();
  private lastActiveSessionId: string | null = null;
  private newSessionSeq = 0;

  private uiState: UiState;
  private archivedSet: Set<string>;
  private starredSet: Set<string>;
  private unstarredSet: Set<string>;
  private stateSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private idleExitTimer: ReturnType<typeof setTimeout> | null = null;
  private ptyFrameTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastPtySummarySig = new Map<string, string>();
  private lastPtyRunState = new Map<string, string>();
  private orphanMissCounts = new Map<string, number>();
  private quickRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  private running = false;
  private resolveStop: (() => void) | null = null;

  constructor(opts: AppOptions) {
    this.opts = opts;
    this.ptyStateDir = defaultPtyStateDir(opts.socketPath);
    this.uiState = loadUiState(opts.statePath);
    this.archivedSet = new Set(this.uiState.archivedIds ?? []);
    this.starredSet = new Set(this.uiState.starredIds ?? []);
    this.unstarredSet = new Set(this.uiState.unstarredIds ?? []);
  }

  async start(): Promise<void> {
    if (this.running) return;
    const sockPath = this.opts.socketPath;
    mkdirSync(dirname(sockPath), { recursive: true });
    mkdirSync(this.ptyStateDir, { recursive: true });
    cleanupStalePtyStateFiles(this.ptyStateDir, new Set());

    // Clean up stale socket if no live daemon responds on it
    if (existsSync(sockPath)) {
      const alive = await probeDaemonStatus(sockPath, 350);
      if (alive) {
        throw new Error(`agy-cc daemon already running (pid ${alive.pid}) on ${sockPath}`);
      }
      try {
        unlinkSync(sockPath);
      } catch {
        // ignore
      }
    }

    this.running = true;
    this.refreshCatalog(false);

    this.listener = Bun.listen<ClientConn>({
      unix: sockPath,
      socket: {
        open: (socket) => {
          const conn: ClientConn = {
            socket,
            decoder: new NdjsonLineDecoder(),
            subscribedSessionId: null,
            showAll: false,
            isInteractive: false,
          };
          socket.data = conn;
          this.clients.add(conn);
          this.cancelIdleExit();
        },
        data: (socket, chunk) => {
          const conn = socket.data;
          if (!conn) return;
          for (const raw of conn.decoder.push(chunk)) {
            this.handleClientMessage(conn, raw as ClientMessage);
          }
        },
        close: (socket) => {
          const conn = socket.data;
          if (conn) {
            this.clients.delete(conn);
            this.maybeScheduleIdleExit();
          }
        },
        error: (socket) => {
          const conn = socket.data;
          if (conn) {
            this.clients.delete(conn);
            this.maybeScheduleIdleExit();
          }
        },
      },
    });

    // Restrict socket permissions to owner only (0600)
    try {
      chmodSync(sockPath, 0o600);
    } catch {
      // ignore on platforms without unix chmod on sockets
    }
    try {
      writeFileSync(`${sockPath}.pid`, `${process.pid}\n`, "utf8");
    } catch {
      // ignore
    }

    if (this.opts.webEnabled || this.opts.webOnly) {
      await this.enableWeb({
        host: this.opts.webHost,
        port: this.opts.webPort,
        token: this.opts.webToken,
        noAuth: this.opts.webNoAuth,
      });
    }

    this.pollTimer = setInterval(() => {
      if (this.running) {
        this.refreshCatalog(true);
      }
    }, this.opts.pollIntervalMs);

    process.on("SIGTERM", this.onSignal);
    process.on("SIGINT", this.onSignal);
    process.on("SIGHUP", this.onSignal);
  }

  async waitUntilStopped(): Promise<void> {
    if (!this.running) return;
    await new Promise<void>((resolve) => {
      this.resolveStop = resolve;
    });
  }

  private onSignal = (): void => {
    this.stop();
  };

  stop(): void {
    if (!this.running) return;
    this.running = false;
    process.off("SIGTERM", this.onSignal);
    process.off("SIGINT", this.onSignal);
    process.off("SIGHUP", this.onSignal);

    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.idleExitTimer) clearTimeout(this.idleExitTimer);
    if (this.quickRefreshTimer) clearTimeout(this.quickRefreshTimer);
    if (this.stateSaveTimer) {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = null;
    }
    for (const timer of this.ptyFrameTimers.values()) {
      clearTimeout(timer);
    }
    this.ptyFrameTimers.clear();

    saveUiState(this.opts.statePath, this.uiState);

    for (const conn of this.clients) {
      this.sendToClient(conn, { type: "bye" });
      try {
        conn.socket.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    if (this.webHandle) {
      try {
        this.webHandle.stop();
      } catch {
        // ignore
      }
      this.webHandle = null;
    }

    for (const pty of this.livePtys.values()) {
      pty.dispose();
    }
    this.livePtys.clear();

    try {
      this.listener?.stop(true);
    } catch {
      // ignore
    }
    this.listener = null;

    try {
      if (existsSync(this.opts.socketPath)) unlinkSync(this.opts.socketPath);
    } catch {
      // ignore
    }
    try {
      const pidFile = `${this.opts.socketPath}.pid`;
      if (existsSync(pidFile)) unlinkSync(pidFile);
    } catch {
      // ignore
    }

    this.resolveStop?.();
    this.resolveStop = null;
  }

  addObserver(observer: DaemonObserver): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  async enableWeb(webOpts: {
    host?: string;
    port?: number;
    token?: string;
    noAuth?: boolean;
  }): Promise<DaemonWebInfo> {
    if (this.webHandle) {
      return this.webHandle.info;
    }
    const { startWebServer } = await import("./web-server.ts");
    this.webHandle = startWebServer(this, {
      host: webOpts.host ?? this.opts.webHost ?? "127.0.0.1",
      port: webOpts.port ?? this.opts.webPort ?? DEFAULT_WEB_PORT,
      token: webOpts.token ?? this.opts.webToken,
      noAuth: webOpts.noAuth ?? this.opts.webNoAuth ?? false,
    });
    this.cancelIdleExit();
    this.broadcastState();
    return this.webHandle.info;
  }

  getWebInfo(): DaemonWebInfo | null {
    return this.webHandle?.info ?? null;
  }

  private countLiveRunningPtys(): number {
    let n = 0;
    for (const pty of this.livePtys.values()) {
      if (pty.isRunning()) n++;
    }
    return n;
  }

  private cancelIdleExit(): void {
    if (this.idleExitTimer) {
      clearTimeout(this.idleExitTimer);
      this.idleExitTimer = null;
    }
  }

  private maybeScheduleIdleExit(): void {
    if (!this.running) return;
    // Stay alive whenever any interactive client, live PTY, or Web UI is active!
    const hasInteractiveClient = Array.from(this.clients).some((c) => c.isInteractive);
    if (hasInteractiveClient || this.livePtys.size > 0 || this.webHandle !== null) {
      this.cancelIdleExit();
      return;
    }
    if (this.idleExitTimer) return;
    this.idleExitTimer = setTimeout(() => {
      this.idleExitTimer = null;
      const stillInteractive = Array.from(this.clients).some((c) => c.isInteractive);
      if (!stillInteractive && this.livePtys.size === 0 && this.webHandle === null) {
        this.stop();
      }
    }, IDLE_EXIT_GRACE_MS);
  }

  getStatus(): DaemonStatusInfo {
    const liveSessions: DaemonStatusInfo["liveSessions"] = [];
    for (const [id, pty] of this.livePtys.entries()) {
      const rec =
        this.tempSessions.find((s) => s.id === id) ??
        this.catalog.find((s) => s.id === id);
      const eff = rec
        ? effectiveSessionState(rec, pty, false)
        : { state: pty.runState, blockedKind: pty.blockedKind };
      liveSessions.push({
        id,
        folder: rec?.folder ?? folderLabel(pty.cwd),
        title: (rec?.isNewTemp && pty.liveTitle) ? pty.liveTitle : (rec?.title ?? id.slice(0, 8)),
        runState: eff.state,
        blockedKind: eff.blockedKind || undefined,
        cwd: pty.cwd,
      });
    }
    return {
      pid: process.pid,
      startedAtMs: this.startedAtMs,
      liveCount: this.countLiveRunningPtys(),
      liveSessions,
      clientsCount: Array.from(this.clients).filter((c) => c.isInteractive).length,
      web: this.webHandle?.info ?? null,
    };
  }

  private buildPtySummary(pty: PtySession): PtySummary {
    const sz = pty.getSize();
    return {
      key: pty.key,
      cwd: pty.cwd,
      runState: pty.runState,
      blockedKind: pty.blockedKind || undefined,
      liveTitle: pty.liveTitle,
      unread: pty.unread,
      cursorVisible: pty.cursorVisible,
      scrollOffset: pty.scrollOffset,
      exitCode: pty.exitCode,
      cols: sz.cols,
      rows: sz.rows,
      mouseTrackingMode: pty.getMouseTrackingMode(),
      bracketedPasteMode: pty.isBracketedPasteMode(),
      hasOsc7501: pty.hasOsc7501,
      osc7501UpdatedAtMs: pty.osc7501UpdatedAtMs,
      osc7501ClearedBlockedAtMs: pty.osc7501ClearedBlockedAtMs,
      bridgeConfirmedIdle: pty.bridgeConfirmedIdle,
      bridgeUpdatedAtMs: pty.bridgeUpdatedAtMs,
      contextPct: pty.contextPct,
      contextEstimated: pty.contextEstimated,
    };
  }

  getStatePayload(includeSubagents = false): DaemonStatePayload {
    const catalog = includeSubagents
      ? this.catalog
      : this.catalog.filter((s) => s.isInteractive);
    const ptys: PtySummary[] = [];
    for (const pty of this.livePtys.values()) {
      ptys.push(this.buildPtySummary(pty));
    }
    return {
      catalog,
      tempSessions: this.tempSessions,
      ptys,
      lastActiveSessionId: this.lastActiveSessionId,
      uiState: this.uiState,
      web: this.webHandle?.info ?? null,
    };
  }

  buildPtyFrame(sessionId: string): PtyFrameData | null {
    const pty = this.livePtys.get(sessionId);
    if (!pty) return null;
    const sz = pty.getSize();
    const cur = pty.getCursorPosition();
    const lines: string[] = [];
    for (let y = 0; y < sz.rows; y++) {
      lines.push(pty.renderRow(y, sz.cols));
    }
    return {
      sessionId,
      cols: sz.cols,
      rows: sz.rows,
      lines,
      cursorX: cur.x,
      cursorY: cur.y,
      cursorVisible: pty.cursorVisible,
      scrollOffset: pty.scrollOffset,
      runState: pty.runState,
      blockedKind: pty.blockedKind || undefined,
      mouseTrackingMode: pty.getMouseTrackingMode(),
      bracketedPasteMode: pty.isBracketedPasteMode(),
    };
  }

  getPty(sessionId: string): PtySession | undefined {
    return this.livePtys.get(sessionId);
  }

  refreshCatalog(broadcast = true): void {
    // Always load all rows (including subagents & archived); each client filters by its own flags
    this.catalog = loadSessionCatalog({
      agyDataDir: this.opts.agyDataDir,
      cwdMapPath: this.opts.cwdMapPath,
      readTimes: this.uiState.readTimes,
      archivedIds: this.archivedSet,
      starredIds: this.starredSet,
      unstarredIds: this.unstarredSet,
      includeArchived: true,
      includeSubagents: true,
    });
    this.reconcileLivePtyKeys(false);
    this.reconcileTempSessions();
    this.pruneOrphanedPtys();
    if (broadcast) {
      this.broadcastState();
    }
  }

  /**
   * Dispose live PTYs whose conversation has been deleted from disk (absent from
   * `catalog`, `tempSessions`, and `conversations/<id>.db|.pb`) across consecutive
   * non-empty catalog refreshes so ghost PTYs never leak or skew header counts.
   */
  pruneOrphanedPtys(minAgeMs = ORPHAN_PTY_MIN_AGE_MS): string[] {
    const pruned: string[] = [];
    // Never prune if catalog load returned empty (guards against transient SQLite lock/error)
    if (this.catalog.length === 0 || this.livePtys.size === 0) {
      return pruned;
    }

    const knownIds = new Set<string>();
    for (const s of this.catalog) knownIds.add(s.id);
    for (const s of this.tempSessions) knownIds.add(s.id);

    for (const trackedKey of Array.from(this.orphanMissCounts.keys())) {
      if (!this.livePtys.has(trackedKey) || knownIds.has(trackedKey)) {
        this.orphanMissCounts.delete(trackedKey);
      }
    }

    const now = Date.now();
    const convDir = join(this.opts.agyDataDir, "conversations");

    for (const [key, pty] of Array.from(this.livePtys.entries())) {
      if (knownIds.has(key)) {
        this.orphanMissCounts.delete(key);
        continue;
      }
      if (
        existsSync(join(convDir, `${key}.db`)) ||
        existsSync(join(convDir, `${key}.pb`))
      ) {
        this.orphanMissCounts.delete(key);
        continue;
      }
      if (now - pty.startedAtMs < minAgeMs) {
        continue;
      }

      const misses = (this.orphanMissCounts.get(key) ?? 0) + 1;
      if (misses < ORPHAN_PTY_MISS_THRESHOLD) {
        this.orphanMissCounts.set(key, misses);
        continue;
      }

      this.orphanMissCounts.delete(key);
      const timer = this.ptyFrameTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        this.ptyFrameTimers.delete(key);
      }
      this.lastPtySummarySig.delete(key);
      this.lastPtyRunState.delete(key);
      pty.dispose();
      this.livePtys.delete(key);
      if (this.lastActiveSessionId === key) {
        this.lastActiveSessionId = null;
      }
      for (const conn of this.clients) {
        if (conn.subscribedSessionId === key) {
          conn.subscribedSessionId = null;
        }
      }
      pruned.push(key);
    }

    if (pruned.length > 0) {
      this.maybeScheduleIdleExit();
    }
    return pruned;
  }

  private notifySessionRebound(oldId: string, newId: string): void {
    if (this.lastActiveSessionId === oldId) {
      this.lastActiveSessionId = newId;
    }
    for (const conn of this.clients) {
      if (conn.subscribedSessionId === oldId) {
        conn.subscribedSessionId = newId;
        this.sendToClient(conn, {
          type: "session-rebound",
          oldSessionId: oldId,
          newSessionId: newId,
        });
      }
    }
    for (const obs of this.observers) {
      obs.onSessionRebound?.(oldId, newId);
    }
  }

  /**
   * Reconcile every live PTY's key against the conversation it is actually attached to
   * (via `agy-statusline` `pty-state/<ptyId>.json` bridge and Linux `/proc/<pid>/fd`
   * `presence/<convId>.lock` fallback). Handles `/fork`, `/switch`, `/resume`, and exact
   * `new-session-*` promotion without spawning duplicate PTYs.
   */
  reconcileLivePtyKeys(broadcastOnChange = false): Map<string, string> {
    const rebound = new Map<string, string>();
    if (this.livePtys.size === 0) return rebound;

    const catalogIds = new Set(this.catalog.map((s) => s.id));
    const plan = planPtyRebindings({
      livePtys: this.livePtys,
      catalogIds,
      agyDataDir: this.opts.agyDataDir,
    });

    if (plan.moves.length > 0) {
      // Phase 1: detach all source keys and dispose any exited occupant at destination
      for (const m of plan.moves) {
        if (m.replaceExited) {
          m.replaceExited.dispose();
          this.livePtys.delete(m.to);
        }
        this.livePtys.delete(m.from);
        const oldTimer = this.ptyFrameTimers.get(m.from);
        if (oldTimer) {
          clearTimeout(oldTimer);
          this.ptyFrameTimers.delete(m.from);
        }
        this.lastPtySummarySig.delete(m.from);
        this.lastPtyRunState.delete(m.from);
        this.orphanMissCounts.delete(m.from);
        this.orphanMissCounts.delete(m.to);
      }

      // Phase 2: attach all destination keys and transfer client subscriptions
      for (const m of plan.moves) {
        m.pty.key = m.to;
        this.livePtys.set(m.to, m.pty);
        this.lastPtyRunState.set(m.to, `${m.pty.runState}:${m.pty.blockedKind}`);
        rebound.set(m.from, m.to);

        // If promoting a temp new-session-*, clean up temp metadata & transfer read/star state
        const tempRec = this.tempSessions.find((t) => t.id === m.from);
        if (tempRec) {
          const match = this.catalog.find((c) => c.id === m.to);
          if (match && tempRec.lastReadAtMs > 0) {
            const readAt = Math.max(match.lastReadAtMs, tempRec.lastReadAtMs);
            match.lastReadAtMs = readAt;
            this.uiState.readTimes[match.id] = readAt;
            this.scheduleStateSave();
          }
          if (tempRec.starred) {
            this.starredSet.add(m.to);
            this.unstarredSet.delete(m.to);
            this.uiState.starredIds = Array.from(this.starredSet);
            this.uiState.unstarredIds = Array.from(this.unstarredSet);
            if (match) match.starred = true;
            this.scheduleStateSave();
          }
          this.tempSessionMeta.delete(m.from);
        }

        this.notifySessionRebound(m.from, m.to);
        if (this.lastActiveSessionId === m.to) {
          this.markSessionRead(m.to, false);
        }
        this.schedulePtyBroadcast(m.to);
      }

      this.tempSessions = this.tempSessions.filter((t) => !rebound.has(t.id));
    }

    if (broadcastOnChange && (rebound.size > 0 || plan.stateChanged)) {
      this.broadcastState();
    }
    return rebound;
  }

  private pollPtyBridgeIfChanged(pty: PtySession): void {
    const statePath = pty.getPtyStatePath();
    if (!statePath || !pty.isRunning()) return;
    const now = Date.now();
    if (now - pty.lastBridgeCheckAtMs < 350) return;
    pty.lastBridgeCheckAtMs = now;

    let st;
    try {
      st = statSync(statePath);
    } catch {
      return;
    }
    if (st.mtimeMs === pty.lastBridgeMtimeMs && st.size === pty.lastBridgeSize) {
      return;
    }
    pty.lastBridgeMtimeMs = st.mtimeMs;
    pty.lastBridgeSize = st.size;

    const snap = readPtyBridgeSnapshot(statePath);
    if (!snap || snap.tsMs < pty.startedAtMs - 2000) return;

    pty.applyBridgeSnapshot(snap);
    if (snap.conversationId && snap.conversationId !== pty.key) {
      // Conversation switched in-place (/fork, /switch, /resume, or new session saved) -> sync promptly!
      if (!this.quickRefreshTimer) {
        this.quickRefreshTimer = setTimeout(() => {
          this.quickRefreshTimer = null;
          if (this.running) this.refreshCatalog(true);
        }, 120);
      }
    }
  }

  private reconcileTempSessions(): void {
    if (this.tempSessions.length === 0) return;
    const orderedTemps = [...this.tempSessions].reverse();
    const claimedRealIds = new Set<string>();
    const promoted = new Map<string, string>();

    for (const temp of orderedTemps) {
      const meta = this.tempSessionMeta.get(temp.id);
      if (!meta) continue;
      const match = this.catalog.find(
        (real) =>
          real.isInteractive &&
          !meta.knownIdsAtLaunch.has(real.id) &&
          !claimedRealIds.has(real.id) &&
          !this.livePtys.has(real.id) &&
          real.updatedAtMs >= meta.createdAtMs - 5000 &&
          Boolean(real.cwd) &&
          normalizeDirPath(real.cwd) === meta.cwd
      );
      if (!match) continue;

      claimedRealIds.add(match.id);
      promoted.set(temp.id, match.id);

      const pty = this.livePtys.get(temp.id);
      if (pty) {
        this.livePtys.delete(temp.id);
        pty.key = match.id;
        this.livePtys.set(match.id, pty);
      }
      this.notifySessionRebound(temp.id, match.id);
      if (temp.lastReadAtMs > 0) {
        const readAt = Math.max(match.lastReadAtMs, temp.lastReadAtMs);
        match.lastReadAtMs = readAt;
        this.uiState.readTimes[match.id] = readAt;
        this.scheduleStateSave();
      }
      if (temp.starred) {
        this.starredSet.add(match.id);
        this.unstarredSet.delete(match.id);
        this.uiState.starredIds = Array.from(this.starredSet);
        this.uiState.unstarredIds = Array.from(this.unstarredSet);
        match.starred = true;
        this.scheduleStateSave();
      }
      this.tempSessionMeta.delete(temp.id);
    }

    if (promoted.size > 0) {
      this.tempSessions = this.tempSessions.filter((t) => !promoted.has(t.id));
    }
  }

  openSession(sessionId: string, cols: number, rows: number): PtySession | null {
    // Reconcile in-place /fork / /switch PTY keys BEFORE deciding whether to spawn a new `agy -r`
    this.reconcileLivePtyKeys(false);

    let rec =
      this.tempSessions.find((s) => s.id === sessionId) ??
      this.catalog.find((s) => s.id === sessionId);
    if (!rec) {
      this.refreshCatalog(false);
      rec =
        this.tempSessions.find((s) => s.id === sessionId) ??
        this.catalog.find((s) => s.id === sessionId);
      if (!rec) return null;
    }

    const safeCols = Math.max(20, cols);
    const safeRows = Math.max(5, rows);

    let pty = this.livePtys.get(sessionId);
    if (!pty || pty.runState === "exited") {
      if (pty) {
        pty.dispose();
        this.livePtys.delete(sessionId);
      }
      const cmd = rec.isNewTemp
        ? [this.opts.agyBin, ...this.opts.agyArgs]
        : [this.opts.agyBin, ...this.opts.agyArgs, "-r", rec.id];
      pty = new PtySession({
        key: rec.id,
        command: cmd,
        cwd: rec.cwd || homedir(),
        cols: safeCols,
        rows: safeRows,
        ptyStateDir: this.ptyStateDir,
        onUpdate: () => this.schedulePtyBroadcast(pty!.key),
        onExit: () => {
          this.schedulePtyBroadcast(pty!.key);
          this.broadcastState();
        },
      });
      this.livePtys.set(rec.id, pty);
    } else {
      pty.resize(safeCols, safeRows);
    }

    this.lastActiveSessionId = rec.id;
    this.markSessionRead(rec.id, false);
    this.cancelIdleExit();
    this.broadcastState();
    this.schedulePtyBroadcast(rec.id);
    return pty;
  }

  launchNewSession(
    rawDir: string,
    cols: number,
    rows: number,
    allowCreate = true
  ): { ok: true; session: SessionRecord; pty: PtySession; created: boolean } | { ok: false; error: string } {
    const ensured = ensureLaunchDirectory(rawDir, allowCreate);
    if (!ensured.ok) {
      return { ok: false, error: ensured.error };
    }
    const normCwd = ensured.path;
    this.newSessionSeq += 1;
    const tempId = `new-session-${this.newSessionSeq}`;
    const folder = folderLabel(normCwd);
    const now = Date.now();

    this.uiState.recentDirs = recordRecentDir(this.uiState.recentDirs, normCwd);
    this.scheduleStateSave();

    const rec: SessionRecord = {
      id: tempId,
      rawTitle: `New session #${this.newSessionSeq}`,
      title: `New session #${this.newSessionSeq}`,
      preview: "",
      cwd: normCwd,
      folder,
      updatedAtMs: now,
      lastReplyAtMs: 0,
      lastReadAtMs: now,
      stepCount: 0,
      pinned: false,
      archived: false,
      starred: false,
      markedUnread: false,
      dbStatus: "",
      notFullyIdle: false,
      activeSubagentCount: 0,
      isInteractive: true,
      isNewTemp: true,
    };
    this.tempSessions.unshift(rec);
    this.tempSessionMeta.set(tempId, {
      cwd: normCwd,
      createdAtMs: now,
      knownIdsAtLaunch: new Set(this.catalog.map((s) => s.id)),
    });

    const pty = new PtySession({
      key: tempId,
      command: [this.opts.agyBin, ...this.opts.agyArgs],
      cwd: normCwd,
      cols: Math.max(20, cols),
      rows: Math.max(5, rows),
      ptyStateDir: this.ptyStateDir,
      onUpdate: () => this.schedulePtyBroadcast(pty.key),
      onExit: () => {
        this.schedulePtyBroadcast(pty.key);
        this.broadcastState();
      },
    });
    this.livePtys.set(tempId, pty);
    this.lastActiveSessionId = tempId;
    this.cancelIdleExit();
    this.broadcastState();
    this.schedulePtyBroadcast(tempId);
    return { ok: true, session: rec, pty, created: ensured.created };
  }

  stopPty(sessionId: string): boolean {
    const pty = this.livePtys.get(sessionId);
    if (!pty) return false;
    pty.dispose();
    this.livePtys.delete(sessionId);
    this.orphanMissCounts.delete(sessionId);
    this.lastPtySummarySig.delete(sessionId);
    this.lastPtyRunState.delete(sessionId);
    if (this.lastActiveSessionId === sessionId) {
      this.lastActiveSessionId = null;
    }
    for (const conn of this.clients) {
      if (conn.subscribedSessionId === sessionId) {
        conn.subscribedSessionId = null;
      }
    }
    this.tempSessions = this.tempSessions.filter((s) => s.id !== sessionId);
    this.tempSessionMeta.delete(sessionId);
    this.broadcastState();
    this.maybeScheduleIdleExit();
    return true;
  }

  archiveSession(sessionId: string): { ok: boolean; title: string; isTemp: boolean } {
    const rec =
      this.tempSessions.find((s) => s.id === sessionId) ??
      this.catalog.find((s) => s.id === sessionId);
    if (!rec) return { ok: false, title: "", isTemp: false };

    const pty = this.livePtys.get(sessionId);
    if (pty) {
      pty.dispose();
      this.livePtys.delete(sessionId);
    }
    if (this.lastActiveSessionId === sessionId) {
      this.lastActiveSessionId = null;
    }
    for (const conn of this.clients) {
      if (conn.subscribedSessionId === sessionId) {
        conn.subscribedSessionId = null;
      }
    }

    if (rec.isNewTemp) {
      this.tempSessions = this.tempSessions.filter((s) => s.id !== sessionId);
      this.tempSessionMeta.delete(sessionId);
      this.broadcastState();
      this.maybeScheduleIdleExit();
      return { ok: true, title: rec.title, isTemp: true };
    }

    this.archivedSet.add(sessionId);
    rec.archived = true;
    this.uiState.archivedIds = Array.from(this.archivedSet);
    this.scheduleStateSave();
    this.broadcastState();
    this.maybeScheduleIdleExit();
    return { ok: true, title: rec.title, isTemp: false };
  }

  unarchiveSession(sessionId: string): { ok: boolean; title: string } {
    if (!this.archivedSet.has(sessionId)) {
      return { ok: false, title: "" };
    }
    this.archivedSet.delete(sessionId);
    this.uiState.archivedIds = Array.from(this.archivedSet);
    const rec = this.catalog.find((s) => s.id === sessionId);
    if (rec) rec.archived = false;
    this.scheduleStateSave();
    this.broadcastState();
    return { ok: true, title: rec?.title ?? sessionId.slice(0, 8) };
  }

  setSessionStarred(
    sessionId: string,
    starred: boolean
  ): { ok: boolean; starred: boolean; title: string } {
    const rec =
      this.tempSessions.find((s) => s.id === sessionId) ??
      this.catalog.find((s) => s.id === sessionId);
    if (!rec) return { ok: false, starred: false, title: "" };

    rec.starred = starred;
    if (!rec.isNewTemp) {
      if (starred) {
        this.starredSet.add(sessionId);
        this.unstarredSet.delete(sessionId);
      } else {
        this.starredSet.delete(sessionId);
        this.unstarredSet.add(sessionId);
      }
      this.uiState.starredIds = Array.from(this.starredSet);
      this.uiState.unstarredIds = Array.from(this.unstarredSet);
      this.scheduleStateSave();
    }
    this.broadcastState();
    return { ok: true, starred, title: rec.title };
  }

  markSessionRead(sessionId: string, broadcast = true): void {
    const now = Date.now();
    const isTemp = this.tempSessionMeta.has(sessionId);
    if (!isTemp) {
      this.uiState.readTimes[sessionId] = now;
      this.scheduleStateSave();
    }
    for (const s of this.catalog) {
      if (s.id === sessionId) {
        s.lastReadAtMs = Math.max(s.lastReadAtMs, now);
        break;
      }
    }
    for (const s of this.tempSessions) {
      if (s.id === sessionId) {
        s.lastReadAtMs = Math.max(s.lastReadAtMs, now);
        break;
      }
    }
    const pty = this.livePtys.get(sessionId);
    if (pty) {
      pty.unread = false;
    }
    if (broadcast) {
      this.broadcastState();
    }
  }

  saveSidebarWidth(width: number): void {
    this.uiState.sidebarWidth = width;
    this.scheduleStateSave();
  }

  saveViewMode(viewMode: ViewMode): void {
    this.uiState.viewMode = viewMode;
    this.scheduleStateSave();
  }

  saveProjectOrder(projectOrder: string[]): void {
    this.uiState.projectOrder = Array.from(
      new Set(projectOrder.filter((x) => typeof x === "string" && x.trim().length > 0))
    );
    this.scheduleStateSave();
    this.broadcastState();
  }

  sendPtyInput(sessionId: string, data: string): void {
    const pty = this.livePtys.get(sessionId);
    if (!pty) return;
    pty.sendUserInput(data);
    this.schedulePtyBroadcast(sessionId);
  }

  sendPtyRaw(sessionId: string, data: string): void {
    const pty = this.livePtys.get(sessionId);
    if (!pty) return;
    pty.writeRaw(data);
  }

  resizePty(sessionId: string, cols: number, rows: number): void {
    const pty = this.livePtys.get(sessionId);
    if (!pty) return;
    pty.resize(cols, rows);
    this.schedulePtyBroadcast(sessionId);
  }

  scrollPty(sessionId: string, delta?: number, reset?: boolean): void {
    const pty = this.livePtys.get(sessionId);
    if (!pty) return;
    if (reset) {
      pty.scrollToBottom();
    } else if (typeof delta === "number") {
      pty.scrollLines(delta);
    }
    this.schedulePtyBroadcast(sessionId);
  }

  listWorkspaceCandidates(query: string, selectedSessionCwd?: string) {
    const known = collectWorkspaceEntries({
      sessions: [...this.tempSessions, ...this.catalog],
      recentDirs: this.uiState.recentDirs,
      selectedSessionCwd,
      baseCwd: process.cwd(),
      agyDataDir: this.opts.agyDataDir,
    });
    return buildPickerCandidates({
      query,
      knownWorkspaces: known,
      baseCwd: process.cwd(),
    });
  }

  private scheduleStateSave(): void {
    if (this.stateSaveTimer) return;
    this.stateSaveTimer = setTimeout(() => {
      this.stateSaveTimer = null;
      saveUiState(this.opts.statePath, this.uiState);
    }, 350);
  }

  private sendToClient(conn: ClientConn, msg: DaemonMessage): void {
    try {
      conn.socket.write(encodeNdjson(msg));
    } catch {
      // ignore disconnected client
    }
  }

  private broadcastState(): void {
    for (const conn of this.clients) {
      if (!conn.isInteractive) continue;
      this.sendToClient(conn, {
        type: "state",
        data: this.getStatePayload(conn.showAll),
      });
    }
    for (const obs of this.observers) {
      obs.onStateChange();
    }
  }

  private schedulePtyBroadcast(sessionId: string): void {
    if (!this.running || this.ptyFrameTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.ptyFrameTimers.delete(sessionId);
      if (!this.running) return;
      const frame = this.buildPtyFrame(sessionId);
      if (frame) {
        for (const conn of this.clients) {
          if (conn.subscribedSessionId === sessionId) {
            this.sendToClient(conn, { type: "pty-frame", data: frame });
          }
        }
      }
      const pty = this.livePtys.get(sessionId);
      if (pty) {
        this.pollPtyBridgeIfChanged(pty);
        const curRunSig = `${pty.runState}:${pty.blockedKind}`;
        const prevState = this.lastPtyRunState.get(sessionId);
        if (prevState !== curRunSig) {
          this.lastPtyRunState.set(sessionId, curRunSig);
          // Sync SQLite quickly after OSC 7501 / bridge state transition so waiting_steps / subagents stay accurate
          if (!this.quickRefreshTimer) {
            this.quickRefreshTimer = setTimeout(() => {
              this.quickRefreshTimer = null;
              if (this.running) this.refreshCatalog(true);
            }, 300);
          }
        }
        const sig = `${pty.runState}|${pty.blockedKind}|${pty.liveTitle}|${pty.unread}|${pty.scrollOffset}|${pty.bridgeConfirmedIdle ? 1 : 0}|${pty.contextPct ?? ""}|${pty.contextEstimated ? 1 : 0}`;
        if (this.lastPtySummarySig.get(sessionId) !== sig) {
          this.lastPtySummarySig.set(sessionId, sig);
          this.broadcastState();
        }
      }
      for (const obs of this.observers) {
        obs.onPtyUpdate(sessionId);
      }
    }, 16);
    this.ptyFrameTimers.set(sessionId, timer);
  }

  private handleClientMessage(conn: ClientConn, msg: ClientMessage): void {
    switch (msg.type) {
      case "status":
        this.sendToClient(conn, { type: "status", data: this.getStatus() });
        return;

      case "shutdown":
        this.sendToClient(conn, { type: "bye" });
        setTimeout(() => this.stop(), 20);
        return;

      case "detach":
        conn.isInteractive = false;
        conn.subscribedSessionId = null;
        this.sendToClient(conn, { type: "bye" });
        try {
          conn.socket.end();
        } catch {
          // ignore
        }
        this.clients.delete(conn);
        this.maybeScheduleIdleExit();
        return;

      case "enable-web":
        this.enableWeb(msg)
          .then((info) => this.sendToClient(conn, { type: "web-ready", data: info }))
          .catch((err) =>
            this.sendToClient(conn, {
              type: "error",
              message: err instanceof Error ? err.message : String(err),
            })
          );
        return;

      case "hello":
        conn.isInteractive = true;
        conn.showAll = Boolean(msg.showAll);
        this.cancelIdleExit();
        this.sendToClient(conn, {
          type: "state",
          data: this.getStatePayload(conn.showAll),
        });
        return;

      case "set-show-all":
        conn.showAll = msg.showAll;
        this.sendToClient(conn, {
          type: "state",
          data: this.getStatePayload(conn.showAll),
        });
        return;

      case "refresh-catalog":
        this.refreshCatalog(true);
        return;

      case "open-session": {
        const pty = this.openSession(msg.sessionId, msg.cols, msg.rows);
        if (!pty) {
          this.sendToClient(conn, { type: "error", message: `Session not found: ${msg.sessionId}` });
          return;
        }
        conn.subscribedSessionId = pty.key;
        pty.setActive(msg.focus);
        this.sendToClient(conn, {
          type: "session-opened",
          sessionId: pty.key,
          focus: msg.focus,
        });
        const frame = this.buildPtyFrame(pty.key);
        if (frame) {
          this.sendToClient(conn, { type: "pty-frame", data: frame });
        }
        return;
      }

      case "new-session": {
        const res = this.launchNewSession(msg.cwd, msg.cols, msg.rows, true);
        if (!res.ok) {
          this.sendToClient(conn, { type: "error", message: res.error });
          return;
        }
        conn.subscribedSessionId = res.session.id;
        res.pty.setActive(true);
        this.sendToClient(conn, {
          type: "session-opened",
          sessionId: res.session.id,
          focus: true,
          createdDir: res.created,
        });
        const frame = this.buildPtyFrame(res.session.id);
        if (frame) {
          this.sendToClient(conn, { type: "pty-frame", data: frame });
        }
        return;
      }

      case "subscribe-pty": {
        conn.subscribedSessionId = msg.sessionId;
        if (msg.sessionId) {
          const pty = this.livePtys.get(msg.sessionId);
          if (pty) {
            if (msg.cols && msg.rows) {
              pty.resize(msg.cols, msg.rows);
            }
            if (typeof msg.active === "boolean") {
              pty.setActive(msg.active);
            }
            const frame = this.buildPtyFrame(msg.sessionId);
            if (frame) {
              this.sendToClient(conn, { type: "pty-frame", data: frame });
            }
          }
        }
        return;
      }

      case "pty-input":
        this.sendPtyInput(msg.sessionId, msg.data);
        return;

      case "pty-raw":
        this.sendPtyRaw(msg.sessionId, msg.data);
        return;

      case "pty-resize":
        this.resizePty(msg.sessionId, msg.cols, msg.rows);
        return;

      case "pty-scroll":
        this.scrollPty(msg.sessionId, msg.delta, msg.reset);
        return;

      case "stop-pty":
        this.stopPty(msg.sessionId);
        return;

      case "archive-session":
        this.archiveSession(msg.sessionId);
        return;

      case "unarchive-session":
        this.unarchiveSession(msg.sessionId);
        return;

      case "set-starred":
        this.setSessionStarred(msg.sessionId, Boolean(msg.starred));
        return;

      case "mark-read":
        this.markSessionRead(msg.sessionId, true);
        return;

      case "save-sidebar-width":
        this.saveSidebarWidth(msg.width);
        return;

      case "save-view-mode":
        if (msg.viewMode === "fullscreen" || msg.viewMode === "split") {
          this.saveViewMode(msg.viewMode);
        }
        return;

      case "save-project-order":
        this.saveProjectOrder(msg.projectOrder);
        return;
    }
  }
}
