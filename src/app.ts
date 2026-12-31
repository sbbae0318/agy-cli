import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DaemonClient, ensureDaemonRunning } from "./daemon-client.ts";
import {
  RemotePtyProxy,
  type DaemonStatePayload,
  type DaemonWebInfo,
  type PtyFrameData,
} from "./daemon-protocol.ts";
import {
  parseInputChunk,
  resolveLeaderEvent,
  resolveScrollModeEvent,
  translateSgrMouse,
  type KeyEvent,
} from "./input.ts";
import { PtySession } from "./pty-session.ts";
import { defaultPtyStateDir, planPtyRebindings } from "./pty-tracker.ts";
import {
  computeFooterButtons,
  computeHelpMetrics,
  computeLayout,
  computeModalMetrics,
  effectiveSessionState,
  getHelpTotalLines,
  isFullscreenOnlyViewport,
  resolveEffectiveViewMode,
  ScreenRenderer,
  setViewModeState,
  type FooterButtonAction,
  type LayoutMetrics,
  type ViewModeState,
} from "./renderer.ts";
import {
  buildSidebarItems,
  filterSessions,
  folderLabel,
  loadSessionCatalog,
  loadUiState,
  moveProjectInOrder,
  saveUiState,
  type UiState,
} from "./store.ts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  type AppOptions,
  type FocusTarget,
  type GroupMode,
  type LayoutMode,
  type PtyRenderView,
  type SessionRecord,
  type SidebarItem,
  type ViewMode,
} from "./types.ts";
import { truncateDisplay } from "./unicode.ts";
import {
  buildPickerCandidates,
  collectWorkspaceEntries,
  computeTabCompletion,
  deleteLastPathSegment,
  ensureLaunchDirectory,
  expandUserPath,
  formatTildePath,
  normalizeDirPath,
  recordRecentDir,
  type KnownWorkspaceEntry,
  type PickerCandidate,
} from "./workspace-picker.ts";

export class CommandCenterApp {
  private opts: AppOptions;
  private renderer = new ScreenRenderer();

  // Daemon client (null in --no-daemon standalone mode)
  private daemonClient: DaemonClient | null = null;
  private daemonWebInfo: DaemonWebInfo | null = null;
  private remotePtys = new Map<string, RemotePtyProxy>();
  private initialDaemonStateResolved = false;
  private resolveInitialState: (() => void) | null = null;

  // Local standalone state (used only when --no-daemon)
  private localPtys = new Map<string, PtySession>();
  private localPtyStateDir: string;
  private localOrphanMissCounts = new Map<string, number>();

  private catalog: SessionRecord[] = [];
  private tempSessions: SessionRecord[] = [];
  private items: SidebarItem[] = [];
  private collapsedGroups = new Set<string>();

  private layoutMode: LayoutMode = "split";
  private viewModeState: ViewModeState;
  private lastCompactViewport: boolean;
  private focus: FocusTarget = "sidebar";
  private groupMode: GroupMode;
  private showAll: boolean;
  private showArchived: boolean;
  private showStarredOnly: boolean;
  private archivedSet: Set<string>;
  private starredSet: Set<string>;
  private unstarredSet: Set<string>;
  private archiveUndoStack: string[] = [];
  private filterQuery = "";

  private selectedIndex = 0;
  private scrollTop = 0;
  private activeSessionId: string | null = null;
  private pendingReboundSelectId: string | null = null;
  private statusMessage = "";
  private statusClearTimer: ReturnType<typeof setTimeout> | null = null;

  // New session modal state
  private knownWorkspaceEntries: KnownWorkspaceEntry[] = [];
  private newSessionCandidates: PickerCandidate[] = [];
  private newSessionIndex = 0;
  private newSessionScrollTop = 0;
  private newSessionQuery = "";
  private newSessionCursor = 0;
  private newSessionStatusHint = "";
  private newSessionUserNavigated = false;
  private newSessionBaseCwd = process.cwd();
  private newSessionReturnFocus: "sidebar" | "pty" = "sidebar";
  private newSessionSeq = 0;

  // Interactive Help modal state
  private helpScrollTop = 0;
  private helpReturnFocus: "sidebar" | "pty" = "sidebar";

  // Ctrl+X leader prefix & PTY scroll-repeat mode state
  private leaderActive = false;
  private leaderTimer: ReturnType<typeof setTimeout> | null = null;
  private ptyScrollMode = false;
  private tempSessionMeta = new Map<
    string,
    { cwd: string; createdAtMs: number; knownIdsAtLaunch: Set<string> }
  >();

  // Mouse double-click & divider drag tracking
  private lastClickIdx = -1;
  private lastClickAtMs = 0;
  private lastModalClickIdx = -1;
  private lastModalClickAtMs = 0;
  private draggingDivider = false;

  // Persisted UI state (sidebar width + per-session read timestamps + recentDirs + archivedIds)
  private uiState: UiState;
  private stateSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActiveInputReadAtMs = 0;

  // Timers & lifecycle
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private spinnerFrame = 0;
  private running = false;
  private stdinDecoder = new TextDecoder();
  private exitNotice = "";

  constructor(opts: AppOptions) {
    this.opts = opts;
    this.groupMode = opts.groupMode;
    this.showAll = opts.showAll;
    this.showArchived = opts.showArchived ?? false;
    this.showStarredOnly = !this.showArchived && (opts.showStarredOnly ?? false);
    this.uiState = loadUiState(opts.statePath);
    this.archivedSet = new Set(this.uiState.archivedIds ?? []);
    this.starredSet = new Set(this.uiState.starredIds ?? []);
    this.unstarredSet = new Set(this.uiState.unstarredIds ?? []);
    const initialViewMode: ViewMode =
      opts.viewMode ?? this.uiState.viewMode ?? "split";
    this.viewModeState = {
      viewMode: initialViewMode,
      forceSplitOnCompact: Boolean(opts.viewModeExplicit && opts.viewMode === "split"),
    };
    this.lastCompactViewport = isFullscreenOnlyViewport(
      process.stdout.columns || 120,
      process.stdout.rows || 36
    );
    this.localPtyStateDir = defaultPtyStateDir(opts.socketPath);
  }

  private getLivePtys(): Map<string, PtyRenderView> {
    return this.daemonClient ? this.remotePtys : this.localPtys;
  }

  /**
   * Returns the effective view mode ("fullscreen" or "split") for the current terminal size & state.
   */
  getViewMode(): ViewMode {
    const cols = process.stdout.columns || 120;
    const rows = process.stdout.rows || 36;
    return resolveEffectiveViewMode(cols, rows, this.viewModeState).effectiveMode;
  }

  private isFullscreenActive(): boolean {
    return this.getViewMode() === "fullscreen";
  }

  /**
   * State-changing function to explicitly enter Full Screen Mode (`true`) or Split Screen Mode (`false`).
   * In Full Screen Mode, AGY CC and the active Session PTY each occupy 100% fullscreen exclusively.
   */
  setFullscreenMode(enabled: boolean): boolean {
    const cols = process.stdout.columns || 120;
    const rows = process.stdout.rows || 36;
    const target: ViewMode = enabled ? "fullscreen" : "split";
    const res = setViewModeState(cols, rows, this.viewModeState, target);
    this.viewModeState = res.next;

    if (!res.changed) {
      if (res.reason) {
        this.flashStatus(res.reason);
      }
      return false;
    }

    if (res.shouldPersist) {
      this.uiState.viewMode = res.next.viewMode;
      if (this.daemonClient) {
        this.daemonClient.send({ type: "save-view-mode", viewMode: res.next.viewMode });
      } else {
        this.scheduleStateSave();
      }
    }

    if (res.effectiveMode === "split") {
      this.layoutMode = "split";
      if (this.activeSessionId && this.getActivePty()) {
        this.setActivePtyFlag(this.focus === "pty");
      }
    } else {
      if (this.focus === "pty" && this.activeSessionId && this.getActivePty()) {
        this.setActivePtyFlag(true);
      } else if (this.focus === "pty") {
        this.focus = "sidebar";
      }
    }

    this.onResize();
    this.flashStatus(
      res.effectiveMode === "fullscreen"
        ? "Full Screen Mode — AGY CC ↔ Session fullscreen (Ctrl+F for Split)"
        : "Split Screen Mode (Ctrl+F for Full Screen)"
    );
    return true;
  }

  /**
   * State-changing function to swap between Full Screen Mode and Split Screen Mode.
   */
  toggleFullscreenMode(): boolean {
    return this.setFullscreenMode(this.getViewMode() !== "fullscreen");
  }

  private getLayout(): LayoutMetrics {
    const cols = process.stdout.columns || 120;
    const rows = process.stdout.rows || 36;
    const effectiveMode = resolveEffectiveViewMode(cols, rows, this.viewModeState).effectiveMode;
    return computeLayout(
      cols,
      rows,
      this.layoutMode,
      this.opts.sidebarWidth,
      this.focus,
      effectiveMode
    );
  }

  async start(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error(
        "Error: agy-cc requires an interactive TTY. Use --list, --json, --status, or --web-only for non-TTY output."
      );
      process.exit(1);
    }

    // Connect to background daemon unless --no-daemon was requested
    if (!this.opts.noDaemon) {
      await ensureDaemonRunning(this.opts);
      const initialWait = new Promise<void>((resolve) => {
        this.resolveInitialState = resolve;
        setTimeout(resolve, 800);
      });
      this.daemonClient = await DaemonClient.connect(this.opts.socketPath, {
        onState: (payload) => this.handleDaemonState(payload),
        onPtyFrame: (frame) => this.handleDaemonPtyFrame(frame),
        onSessionOpened: (sessionId, focus, createdDir) =>
          this.handleDaemonSessionOpened(sessionId, focus, createdDir),
        onSessionRebound: (oldSessionId, newSessionId) =>
          this.handleDaemonSessionRebound(oldSessionId, newSessionId),
        onToast: (msg) => this.flashStatus(msg),
        onError: (msg) => this.flashStatus(msg),
        onClose: () => {
          if (this.running) {
            this.exitNotice = "Disconnected from agy-cc daemon.";
            this.quit();
          }
        },
      });
      this.daemonClient.send({
        type: "hello",
        showAll: this.showAll,
        agyArgs: this.opts.agyArgs,
      });
      await initialWait;
    } else {
      mkdirSync(this.localPtyStateDir, { recursive: true });
      this.refreshCatalog();
    }

    this.running = true;

    // Enter alternate screen, enable raw mode, SGR button-event mouse (click/wheel/drag), bracketed paste
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?1002h\x1b[?1006h\x1b[?2004h");

    // Signal & terminal listeners
    process.stdin.on("data", this.onStdinData);
    process.stdout.on("resize", this.onResize);
    process.on("SIGINT", this.onSignal);
    process.on("SIGTERM", this.onSignal);
    process.on("SIGHUP", this.onSignal);
    process.on("uncaughtException", this.onFatalError);

    // Optional --new <dir> or --open <id-prefix> or reattach to daemon's last active PTY
    if (this.opts.newSessionDir) {
      const resolved = expandUserPath(this.opts.newSessionDir);
      const ensured = ensureLaunchDirectory(resolved, true);
      if (ensured.ok) {
        this.launchBrandNewSession(ensured.path, ensured.created);
      } else {
        this.flashStatus(ensured.error);
      }
    } else if (this.opts.openPrefix) {
      const needle = this.opts.openPrefix.toLowerCase();
      const targetIdx = this.items.findIndex(
        (it) => it.kind === "session" && it.session!.id.toLowerCase().startsWith(needle)
      );
      if (targetIdx !== -1) {
        this.selectedIndex = targetIdx;
        this.openSelectedSession(true);
      } else {
        this.flashStatus(`No session matching '${this.opts.openPrefix}'`);
      }
    } else if (this.daemonClient && this.activeSessionId && this.remotePtys.has(this.activeSessionId)) {
      // Automatically subscribe & display the daemon's active session on reattach!
      const layout = this.getLayout();
      if (layout.ptyCols > 0) {
        this.daemonClient.send({
          type: "subscribe-pty",
          sessionId: this.activeSessionId,
          cols: layout.ptyCols,
          rows: layout.ptyRows,
          active: false,
        });
      }
      const liveCnt = this.countLivePtys();
      if (liveCnt > 0) {
        this.flashStatus(`Reattached to daemon (${liveCnt} live session${liveCnt === 1 ? "" : "s"})`);
      }
    }

    // Periodic catalog refresh (only needed locally in --no-daemon mode; daemon pushes updates!)
    if (!this.daemonClient) {
      this.pollTimer = setInterval(() => {
        if (this.running) {
          this.refreshCatalog();
        }
      }, this.opts.pollIntervalMs);
    }

    // Spinner tick for actively working sessions (paused question/approval sessions stay static)
    this.spinnerTimer = setInterval(() => {
      if (!this.running) return;
      let hasWorking = false;
      const livePtys = this.getLivePtys();
      for (const s of [...this.tempSessions, ...this.catalog]) {
        if (s.archived) continue;
        const eff = effectiveSessionState(s, livePtys.get(s.id), false).state;
        if (eff === "working" || eff === "starting") {
          hasWorking = true;
          break;
        }
      }
      if (hasWorking) {
        this.spinnerFrame = (this.spinnerFrame + 1) % 4;
        this.scheduleRender();
      }
    }, 180);

    this.scheduleRender();

    await new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });

    if (this.exitNotice) {
      process.stdout.write(this.exitNotice + "\n");
    }
  }

  private resolveExit: (() => void) | null = null;

  private handleDaemonState(payload: DaemonStatePayload): void {
    const keepId =
      this.pendingReboundSelectId ?? this.items[this.selectedIndex]?.session?.id;
    this.catalog = payload.catalog;
    this.tempSessions = payload.tempSessions;
    this.uiState = payload.uiState;
    this.archivedSet = new Set(payload.uiState.archivedIds ?? []);
    this.starredSet = new Set(payload.uiState.starredIds ?? []);
    this.unstarredSet = new Set(payload.uiState.unstarredIds ?? []);
    this.daemonWebInfo = payload.web ?? null;

    // Sync RemotePtyProxy map
    const seenKeys = new Set<string>();
    for (const summary of payload.ptys) {
      seenKeys.add(summary.key);
      const existing = this.remotePtys.get(summary.key);
      if (existing) {
        existing.applySummary(summary);
      } else {
        this.remotePtys.set(summary.key, new RemotePtyProxy(summary));
      }
    }
    for (const oldKey of Array.from(this.remotePtys.keys())) {
      if (!seenKeys.has(oldKey)) {
        this.remotePtys.delete(oldKey);
      }
    }

    // Reconcile activeSessionId if promoted from temp -> real UUID or stopped
    if (!this.initialDaemonStateResolved) {
      this.initialDaemonStateResolved = true;
      if (!this.opts.viewModeExplicit && payload.uiState.viewMode) {
        this.viewModeState.viewMode = payload.uiState.viewMode;
      }
      if (payload.lastActiveSessionId && this.remotePtys.has(payload.lastActiveSessionId)) {
        this.activeSessionId = payload.lastActiveSessionId;
      }
      this.rebuildItems(this.activeSessionId ?? keepId);
      this.resolveInitialState?.();
      this.resolveInitialState = null;
    } else {
      if (this.activeSessionId && !this.remotePtys.has(this.activeSessionId)) {
        if (
          payload.lastActiveSessionId &&
          this.remotePtys.has(payload.lastActiveSessionId) &&
          this.activeSessionId.startsWith("new-session-")
        ) {
          // Promoted temp session -> real conversation ID!
          this.activeSessionId = payload.lastActiveSessionId;
        } else {
          this.activeSessionId = null;
          this.ptyScrollMode = false;
          if (this.focus === "pty") {
            this.focus = "sidebar";
            if (!this.isFullscreenActive() && this.layoutMode === "pty-only") {
              this.layoutMode = "split";
            }
          }
        }
      }
      this.rebuildItems(keepId);
      if (
        this.pendingReboundSelectId &&
        this.items.some((it) => it.session?.id === this.pendingReboundSelectId)
      ) {
        this.pendingReboundSelectId = null;
      }
    }
    this.scheduleRender();
  }

  private handleDaemonPtyFrame(frame: PtyFrameData): void {
    const proxy = this.remotePtys.get(frame.sessionId);
    if (proxy) {
      proxy.applyFrame(frame);
      if (this.activeSessionId === frame.sessionId) {
        this.scheduleRender();
      }
    }
  }

  private handleDaemonSessionOpened(
    sessionId: string,
    focusPty: boolean,
    createdDir?: boolean
  ): void {
    this.activeSessionId = sessionId;
    if (focusPty) {
      this.focus = "pty";
      if (!this.isFullscreenActive() && this.layoutMode === "list-only") {
        this.layoutMode = "split";
      }
    }
    this.rebuildItems(sessionId);
    const layout = this.getLayout();
    if (layout.ptyCols > 0) {
      this.daemonClient?.send({
        type: "pty-resize",
        sessionId,
        cols: layout.ptyCols,
        rows: layout.ptyRows,
      });
    }
    if (createdDir) {
      const rec =
        this.tempSessions.find((s) => s.id === sessionId) ??
        this.catalog.find((s) => s.id === sessionId);
      if (rec?.cwd) {
        this.flashStatus(`Created ${formatTildePath(rec.cwd)} & started new agy session`);
      }
    }
    this.renderer.invalidate();
    this.scheduleRender();
  }

  private handleDaemonSessionRebound(oldSessionId: string, newSessionId: string): void {
    const existing = this.remotePtys.get(oldSessionId);
    if (existing) {
      this.remotePtys.delete(oldSessionId);
      existing.key = newSessionId;
      this.remotePtys.set(newSessionId, existing);
    }
    const wasSelected = this.items[this.selectedIndex]?.session?.id === oldSessionId;
    if (this.activeSessionId === oldSessionId) {
      this.activeSessionId = newSessionId;
    }
    if (wasSelected || this.activeSessionId === newSessionId) {
      const alreadyInCatalog = this.catalog.some((s) => s.id === newSessionId);
      if (alreadyInCatalog) {
        this.pendingReboundSelectId = null;
        this.rebuildItems(newSessionId);
      } else {
        this.pendingReboundSelectId = newSessionId;
      }
    }
    if (!oldSessionId.startsWith("new-session-")) {
      const rec = this.catalog.find((s) => s.id === newSessionId);
      const label = rec?.title ?? newSessionId.slice(0, 8);
      this.flashStatus(`Session switched → ${truncateDisplay(label, 28)}`);
    }
    this.scheduleRender();
  }

  private onSignal = (): void => {
    this.quit();
  };

  private onFatalError = (err: Error): void => {
    this.cleanupTerminal();
    console.error("agy-cc fatal error:", err);
    process.exit(1);
  };

  private onResize = (): void => {
    const cols = process.stdout.columns || 120;
    const rows = process.stdout.rows || 36;
    const compactNow = isFullscreenOnlyViewport(cols, rows);
    if (compactNow && !this.lastCompactViewport) {
      // Resized into phone/portrait dimensions -> automatically resume Full Screen Mode
      this.viewModeState.forceSplitOnCompact = false;
    }
    this.lastCompactViewport = compactNow;

    const layout = this.getLayout();
    this.renderer.invalidate();
    if (layout.ptyCols > 0 && this.activeSessionId) {
      this.resizeActivePty(layout.ptyCols, layout.ptyRows);
    }
    this.ensureSelectionVisible(layout);
    if (this.focus === "new-session") {
      this.ensureNewSessionVisible(layout);
    } else if (this.focus === "help") {
      this.clampHelpScroll(layout);
    }
    this.scheduleRender();
  };

  private onStdinData = (buf: Buffer): void => {
    if (!this.running) return;
    const str = this.stdinDecoder.decode(buf, { stream: true });
    if (!str) return;
    const events = parseInputChunk(str);
    for (const ev of events) {
      this.handleEvent(ev);
      if (!this.running) break;
    }
  };

  private clearLeader(): void {
    const wasActive = this.leaderActive;
    if (this.leaderTimer) {
      clearTimeout(this.leaderTimer);
      this.leaderTimer = null;
    }
    this.leaderActive = false;
    if (wasActive) {
      this.scheduleRender();
    }
  }

  private enterLeader(): void {
    this.ptyScrollMode = false;
    this.leaderActive = true;
    if (this.leaderTimer) clearTimeout(this.leaderTimer);
    this.leaderTimer = setTimeout(() => {
      this.leaderTimer = null;
      if (this.leaderActive) {
        this.leaderActive = false;
        this.scheduleRender();
      }
    }, 2500);
    this.scheduleRender();
  }

  private exitPtyScrollMode(jumpBottom: boolean): void {
    this.ptyScrollMode = false;
    if (jumpBottom) {
      this.scrollActivePty(-100000);
    }
    this.scheduleRender();
  }

  private handleEvent(ev: KeyEvent): void {
    // 0a. Active Ctrl+X leader prefix intercepts the next key
    if (this.leaderActive) {
      if (
        ev.kind === "mouse" &&
        ev.button === 0 &&
        !ev.release &&
        ev.y === this.getLayout().rows
      ) {
        this.clearLeader();
        return;
      }
      const res = resolveLeaderEvent(ev);
      this.clearLeader();
      if (res.kind === "cancel") {
        if (res.silent) {
          this.scheduleRender();
        } else {
          this.flashStatus("Cancelled ^X");
        }
        return;
      }
      if (res.kind === "passthrough") {
        if (this.focus === "pty" && this.getActivePty()) {
          this.sendActivePtyInput(res.data);
          this.scheduleRender();
        } else {
          this.flashStatus("No active PTY for passthrough");
        }
        return;
      }
      if (res.kind === "action") {
        switch (res.action) {
          case "toggle-help":
            this.toggleHelpModal();
            return;
          case "scroll-up":
            if (this.focus === "help") {
              this.scrollHelpBy(-6);
            } else if (this.getActivePty()) {
              this.scrollActivePty(6);
              if (this.focus === "pty") {
                this.ptyScrollMode = true;
              }
              this.scheduleRender();
            } else {
              this.scheduleRender();
            }
            return;
          case "scroll-down":
            if (this.focus === "help") {
              this.scrollHelpBy(6);
            } else if (this.getActivePty()) {
              this.scrollActivePty(-6);
              if (this.focus === "pty") {
                this.ptyScrollMode = true;
              }
              this.scheduleRender();
            } else {
              this.scheduleRender();
            }
            return;
          case "resize-shrink":
            this.resizeSidebarBy(-4);
            return;
          case "resize-grow":
            this.resizeSidebarBy(4);
            return;
          case "resize-reset":
            if (this.isFullscreenActive()) {
              this.flashStatus("Switch to Split mode (Ctrl+F) to resize sidebar");
            } else {
              this.setSidebarWidth(DEFAULT_SIDEBAR_WIDTH, true);
              this.flashStatus(`Sidebar width reset: ${this.opts.sidebarWidth} cols`);
            }
            return;
          case "quit":
            this.quit();
            return;
          case "toggle-fullscreen":
            this.toggleFullscreenMode();
            return;
          case "new-session":
            if (this.focus === "new-session") {
              this.closeNewSessionModal();
            } else {
              this.openNewSessionModal();
            }
            return;
          case "quick-prev":
            if (this.focus === "new-session") this.moveNewSessionSelection(-1);
            else if (this.focus === "help") this.scrollHelpBy(-1);
            else this.quickSwitchSession(-1);
            return;
          case "quick-next":
            if (this.focus === "new-session") this.moveNewSessionSelection(1);
            else if (this.focus === "help") this.scrollHelpBy(1);
            else this.quickSwitchSession(1);
            return;
        }
      }
      // res.kind === "delegate" -> fall through to normal global / mouse handling
    }

    // 0b. Active PTY scroll-repeat mode (entered via Ctrl+X -> u / d)
    if (this.ptyScrollMode) {
      if (this.focus !== "pty" || !this.getActivePty()) {
        this.ptyScrollMode = false;
      } else if (
        ev.kind === "mouse" &&
        ev.button === 0 &&
        !ev.release &&
        ev.y === this.getLayout().rows
      ) {
        this.exitPtyScrollMode(true);
        return;
      } else {
        const sres = resolveScrollModeEvent(ev);
        if (sres.kind === "scroll") {
          const step =
            sres.unit === "page"
              ? Math.max(6, this.getLayout().ptyRows - 2)
              : 6;
          this.scrollActivePty(sres.direction * step);
          this.scheduleRender();
          return;
        }
        if (sres.kind === "exit") {
          this.exitPtyScrollMode(sres.jumpBottom);
          return;
        }
        if (sres.kind === "ignore") {
          return;
        }
        // sres.kind === "delegate" -> exit scroll mode and process global/mouse event
        this.ptyScrollMode = false;
      }
    }

    // 1. Global hotkeys work regardless of focus
    if (ev.kind === "global") {
      switch (ev.action) {
        case "leader-prefix":
          this.enterLeader();
          return;
        case "nav-left":
          this.navigateLeft();
          return;
        case "nav-right":
          this.navigateRight();
          return;
        case "toggle-fullscreen":
          this.toggleFullscreenMode();
          return;
        case "toggle-focus":
          if (this.focus === "pty") this.navigateLeft();
          else if (this.focus === "sidebar") this.navigateRight();
          else if (this.focus === "new-session") this.closeNewSessionModal();
          else if (this.focus === "help") this.closeHelpModal();
          else if (this.focus === "filter") {
            this.focus = "sidebar";
            this.scheduleRender();
          }
          return;
        case "quick-prev":
          if (this.focus === "new-session") this.moveNewSessionSelection(-1);
          else if (this.focus === "help") this.scrollHelpBy(-1);
          else this.quickSwitchSession(-1);
          return;
        case "quick-next":
          if (this.focus === "new-session") this.moveNewSessionSelection(1);
          else if (this.focus === "help") this.scrollHelpBy(1);
          else this.quickSwitchSession(1);
          return;
        case "new-session":
          if (this.focus === "new-session") {
            this.closeNewSessionModal();
          } else {
            this.openNewSessionModal();
          }
          return;
      }
    }

    // 2. Mouse routing
    if (ev.kind === "mouse") {
      this.handleMouse(ev);
      return;
    }

    // 3. Focus-specific routing
    if (this.focus === "pty") {
      const activePty = this.getActivePty();
      if (activePty && this.activeSessionId) {
        const now = Date.now();
        if (now - this.lastActiveInputReadAtMs > 5000) {
          this.lastActiveInputReadAtMs = now;
          this.markSessionRead(this.activeSessionId, false);
        }
        const payload =
          ev.kind === "paste"
            ? activePty.isBracketedPasteMode()
              ? ev.raw
              : ev.text
            : ev.raw;
        this.sendActivePtyInput(payload);
      } else {
        this.focus = "sidebar";
        this.scheduleRender();
      }
      return;
    }

    if (this.focus === "filter") {
      this.handleFilterKey(ev);
      return;
    }

    if (this.focus === "new-session") {
      this.handleNewSessionKey(ev);
      return;
    }

    if (this.focus === "help") {
      this.handleHelpKey(ev);
      return;
    }

    // Default: sidebar focus
    this.handleSidebarKey(ev);
  }

  private enterSidebarFocus(): void {
    this.ptyScrollMode = false;
    if (this.activeSessionId) {
      this.markSessionRead(this.activeSessionId, false);
    }
    this.setActivePtyFlag(false);
    this.focus = "sidebar";
    if (!this.isFullscreenActive() && this.layoutMode === "pty-only") {
      this.layoutMode = "split";
    }
    this.onResize();
  }

  private enterPtyFocus(): void {
    const activePty = this.getActivePty();
    if (this.activeSessionId && activePty && activePty.isRunning()) {
      this.focus = "pty";
      if (!this.isFullscreenActive() && this.layoutMode === "list-only") {
        this.layoutMode = "split";
      }
      this.markSessionRead(this.activeSessionId, false);
      this.setActivePtyFlag(true);
      this.onResize();
    } else {
      this.activateSelectedItem(true);
    }
  }

  private handleFooterButtonClick(action: FooterButtonAction): void {
    switch (action) {
      case "open-sidebar":
        this.enterSidebarFocus();
        return;
      case "open-pty":
        this.enterPtyFocus();
        return;
      case "quick-prev":
        this.quickSwitchSession(-1);
        return;
      case "quick-next":
        this.quickSwitchSession(1);
        return;
      case "new-session":
        this.openNewSessionModal();
        return;
      case "toggle-fullscreen":
        this.toggleFullscreenMode();
        return;
      case "toggle-star":
        this.toggleStarSelectedSession();
        return;
      case "hide-or-restore":
        this.archiveOrRestoreSelectedSession();
        return;
      case "toggle-hidden":
        this.toggleArchivedView();
        return;
      case "toggle-help":
        this.toggleHelpModal();
        return;
      case "close-overlay":
        if (this.focus === "new-session") this.closeNewSessionModal();
        else if (this.focus === "help") this.closeHelpModal();
        return;
      case "confirm-filter":
        this.focus = "sidebar";
        this.scheduleRender();
        return;
      case "clear-filter":
        this.filterQuery = "";
        this.focus = "sidebar";
        this.rebuildItems();
        this.scheduleRender();
        return;
    }
  }

  private handleMouse(ev: Extract<KeyEvent, { kind: "mouse" }>): void {
    const layout = this.getLayout();
    const isMotion = (ev.button & 32) !== 0;

    // Active divider drag tracking
    if (this.draggingDivider) {
      if (ev.release) {
        this.draggingDivider = false;
        this.persistSidebarWidth();
        this.flashStatus(`Sidebar width: ${this.opts.sidebarWidth} cols`);
        return;
      }
      if (isMotion) {
        this.setSidebarWidth(ev.x - 1, false);
      }
      return;
    }

    // Footer touch/click buttons on bottom row (`ev.y === layout.rows`)
    if (ev.button === 0 && !ev.release && ev.y === layout.rows) {
      const buttons = computeFooterButtons({
        layout,
        focus: this.focus,
        activeSessionId: this.activeSessionId,
        showArchived: this.showArchived,
        archivedCount: this.getArchivedCount(),
        statusMessage: this.statusMessage,
      });
      // Exact hit first
      for (const btn of buttons) {
        if (ev.x >= btn.startX && ev.x <= btn.endX) {
          this.handleFooterButtonClick(btn.action);
          return;
        }
      }
      // Mobile touch forgiveness: ±1 cell adjacent padding
      for (const btn of buttons) {
        if (ev.x >= btn.startX - 1 && ev.x <= btn.endX + 1) {
          this.handleFooterButtonClick(btn.action);
          return;
        }
      }
      // In Full Screen Mode PTY, tapping anywhere else on the bottom bar returns to AGY CC
      if (this.focus === "pty" && (layout.isFullscreen || layout.mode === "pty-only")) {
        this.enterSidebarFocus();
      }
      return;
    }

    // Start dragging when pressing left mouse button on the vertical divider (`│`)
    if (
      ev.button === 0 &&
      !ev.release &&
      layout.mode === "split" &&
      layout.dividerCol >= 0 &&
      ev.x === layout.dividerCol + 1 &&
      ev.y <= layout.ptyRows
    ) {
      this.draggingDivider = true;
      this.renderer.invalidate();
      this.scheduleRender();
      return;
    }

    const inSidebar =
      layout.sidebarCols > 0 && ev.x <= layout.sidebarCols && ev.y <= layout.ptyRows;
    const inPty =
      layout.ptyCols > 0 && ev.x > layout.ptyX && ev.y <= layout.ptyRows;

    // Mouse routing while New Session modal is open
    if (this.focus === "new-session") {
      const modal = computeModalMetrics(layout);
      const inModal =
        ev.x > modal.originX &&
        ev.x <= modal.originX + modal.width &&
        ev.y >= 1 &&
        ev.y <= modal.height;

      if (ev.button === 64 || ev.button === 65) {
        const dir = ev.button === 64 ? -1 : 1;
        if (inModal) {
          this.moveNewSessionSelection(dir * 3);
        } else if (inSidebar) {
          this.moveSelection(dir * 3);
        }
        return;
      }

      if (isMotion) return;

      if (ev.button === 0 && !ev.release) {
        if (
          inSidebar &&
          ev.y === 1 &&
          ev.x >= layout.sidebarCols - 3 &&
          ev.x <= layout.sidebarCols
        ) {
          this.closeNewSessionModal();
          return;
        }
        if (inModal) {
          const listTopY = modal.listStartRow + 1;
          const listEndY = listTopY + modal.listVisibleRows;
          if (ev.y >= listTopY && ev.y < listEndY) {
            const clickedIdx = this.newSessionScrollTop + (ev.y - listTopY);
            if (clickedIdx >= 0 && clickedIdx < this.newSessionCandidates.length) {
              const now = Date.now();
              const isDouble =
                clickedIdx === this.lastModalClickIdx &&
                (layout.isFullscreen || now - this.lastModalClickAtMs < 400);
              this.lastModalClickIdx = clickedIdx;
              this.lastModalClickAtMs = now;
              this.newSessionIndex = clickedIdx;
              this.newSessionUserNavigated = true;
              if (isDouble) {
                this.confirmNewSessionSelection();
              } else {
                this.scheduleRender();
              }
            }
          }
          return;
        }
        if (inSidebar) {
          this.focus = "sidebar";
          this.renderer.invalidate();
        } else {
          return;
        }
      } else {
        return;
      }
    }

    // Mouse routing while Help modal is open
    if (this.focus === "help") {
      const helpMetrics = computeHelpMetrics(layout);
      const inHelp =
        ev.x > helpMetrics.originX &&
        ev.x <= helpMetrics.originX + helpMetrics.width &&
        ev.y >= 1 &&
        ev.y <= helpMetrics.height;

      if (ev.button === 64 || ev.button === 65) {
        const dir = ev.button === 64 ? -1 : 1;
        if (inHelp) {
          this.scrollHelpBy(dir * 3);
        } else if (inSidebar) {
          this.moveSelection(dir * 3);
        }
        return;
      }

      if (isMotion) return;

      if (ev.button === 0 && !ev.release) {
        if (
          inSidebar &&
          ev.y === 1 &&
          ev.x >= layout.sidebarCols - 3 &&
          ev.x <= layout.sidebarCols
        ) {
          this.openNewSessionModal();
          return;
        }
        if (
          inHelp &&
          ev.y === helpMetrics.headerRowY &&
          ev.x >= helpMetrics.closeBtnStartX &&
          ev.x <= helpMetrics.closeBtnEndX
        ) {
          this.closeHelpModal();
          return;
        }
        if (inSidebar) {
          this.focus = "sidebar";
          this.renderer.invalidate();
          this.scheduleRender();
        }
      }
      return;
    }

    // Mouse wheel up (64) / down (65)
    if (ev.button === 64 || ev.button === 65) {
      const dir = ev.button === 64 ? -1 : 1;
      if (inSidebar) {
        this.moveSelection(dir * 3);
      } else if (inPty) {
        const pty = this.getActivePty();
        if (pty) {
          if (pty.getMouseTrackingMode() !== "none") {
            this.sendActivePtyRaw(
              translateSgrMouse(ev.button, ev.x, ev.y, ev.release, layout.ptyX, layout.ptyY)
            );
          } else {
            this.scrollActivePty(-dir * 3);
          }
        }
      }
      return;
    }

    if (isMotion) {
      if (inPty && this.focus === "pty") {
        const pty = this.getActivePty();
        if (pty && pty.getMouseTrackingMode() !== "none") {
          this.sendActivePtyRaw(
            translateSgrMouse(ev.button, ev.x, ev.y, ev.release, layout.ptyX, layout.ptyY)
          );
        }
      }
      return;
    }

    // Left click press (button === 0 && !release)
    if (ev.button === 0 && !ev.release) {
      if (inSidebar) {
        // Click [+] button on sidebar header row 1 to open New Session modal
        if (
          ev.y === 1 &&
          ev.x >= layout.sidebarCols - 3 &&
          ev.x <= layout.sidebarCols
        ) {
          this.openNewSessionModal();
          return;
        }
        if (this.focus === "pty" && this.activeSessionId) {
          this.markSessionRead(this.activeSessionId, false);
        }
        if (this.focus === "pty") {
          this.focus = "sidebar";
        }
        if (ev.y >= 3) {
          const clickedIdx = this.scrollTop + (ev.y - 3);
          if (clickedIdx >= 0 && clickedIdx < this.items.length) {
            const now = Date.now();
            const isDouble =
              clickedIdx === this.lastClickIdx && now - this.lastClickAtMs < 400;
            this.lastClickIdx = clickedIdx;
            this.lastClickAtMs = now;
            this.selectedIndex = clickedIdx;
            const item = this.items[clickedIdx]!;
            if (item.kind === "group-header") {
              this.toggleGroupCollapse(item.groupName!);
            } else if (layout.isFullscreen) {
              // Full Screen Mode UX: single click/tap immediately opens fullscreen session PTY!
              this.openSelectedSession(true);
            } else if (isDouble || item.session!.id === this.activeSessionId) {
              this.openSelectedSession(true);
            } else {
              this.openSelectedSession(false);
            }
          }
        }
        this.scheduleRender();
        return;
      }

      if (inPty) {
        const pty = this.getActivePty();
        if (pty) {
          this.focus = "pty";
          this.setActivePtyFlag(true);
          if (this.activeSessionId) {
            this.markSessionRead(this.activeSessionId, false);
          }
          if (pty.getMouseTrackingMode() !== "none") {
            this.sendActivePtyRaw(
              translateSgrMouse(ev.button, ev.x, ev.y, ev.release, layout.ptyX, layout.ptyY)
            );
          }
          this.scheduleRender();
        }
        return;
      }
    } else if (inPty && this.focus === "pty") {
      const pty = this.getActivePty();
      if (pty && pty.getMouseTrackingMode() !== "none") {
        this.sendActivePtyRaw(
          translateSgrMouse(ev.button, ev.x, ev.y, ev.release, layout.ptyX, layout.ptyY)
        );
      }
    }
  }

  private handleSidebarKey(ev: KeyEvent): void {
    if (ev.kind === "special") {
      switch (ev.name) {
        case "up":
          this.moveSelection(-1);
          return;
        case "down":
          this.moveSelection(1);
          return;
        case "pgup":
          this.moveSelection(-Math.max(1, this.getLayout().sidebarBodyRows - 2));
          return;
        case "pgdn":
          this.moveSelection(Math.max(1, this.getLayout().sidebarBodyRows - 2));
          return;
        case "home":
          this.selectedIndex = 0;
          this.ensureSelectionVisible(this.getLayout());
          this.scheduleRender();
          return;
        case "end":
          this.selectedIndex = Math.max(0, this.items.length - 1);
          this.ensureSelectionVisible(this.getLayout());
          this.scheduleRender();
          return;
        case "enter":
        case "right":
          this.activateSelectedItem(true);
          return;
        case "left": {
          const item = this.items[this.selectedIndex];
          if (item?.kind === "group-header" && !item.collapsed) {
            this.toggleGroupCollapse(item.groupName!);
          }
          return;
        }
        case "escape":
          if (this.filterQuery) {
            this.filterQuery = "";
            this.rebuildItems();
            this.scheduleRender();
          } else if (this.showStarredOnly) {
            this.showStarredOnly = false;
            this.rebuildItems();
            this.flashStatus("Showing all active sessions");
          } else if (this.showArchived) {
            this.showArchived = false;
            this.rebuildItems();
            this.flashStatus("Showing active sessions");
          } else if (this.getActivePty()) {
            this.enterPtyFocus();
          }
          return;
        case "tab":
          this.navigateRight();
          return;
      }
      return;
    }

    if (ev.kind !== "raw") return;
    const ch = ev.raw;
    if (ch === "q" || ch === "\x03") {
      this.quit();
    } else if (ch === "j") {
      this.moveSelection(1);
    } else if (ch === "k") {
      this.moveSelection(-1);
    } else if (ch === "\x15" || ch === "\x1b[117;5u") {
      const half = Math.max(1, Math.floor(this.getLayout().sidebarBodyRows / 2));
      this.moveSelection(-half);
    } else if (ch === "\x04" || ch === "\x1b[100;5u") {
      const half = Math.max(1, Math.floor(this.getLayout().sidebarBodyRows / 2));
      this.moveSelection(half);
    } else if (ch === "/") {
      this.focus = "filter";
      this.scheduleRender();
    } else if (ch === "g") {
      this.groupMode = this.groupMode === "flat" ? "grouped" : "flat";
      this.rebuildItems();
      this.flashStatus(
        `Sidebar: ${this.groupMode === "grouped" ? "Grouped by project" : "Flat aligned"}`
      );
    } else if (ch === "f") {
      this.toggleFullscreenMode();
    } else if (ch === "a") {
      this.showAll = !this.showAll;
      if (this.daemonClient) {
        this.daemonClient.send({ type: "set-show-all", showAll: this.showAll });
      } else {
        this.refreshCatalog();
      }
      this.flashStatus(
        this.showAll ? "Showing all sessions (incl. subagents)" : "Showing interactive sessions"
      );
    } else if (ch === "r" || ch === "R") {
      if (this.daemonClient) {
        this.daemonClient.send({ type: "refresh-catalog" });
      } else {
        this.refreshCatalog();
      }
      this.flashStatus("Refreshed session catalog");
    } else if (ch === "n") {
      this.openNewSessionModal();
    } else if (ch === "s") {
      this.toggleStarSelectedSession();
    } else if (ch === "S") {
      this.toggleStarredOnlyView();
    } else if (ch === "Z") {
      this.archiveOrRestoreSelectedSession();
    } else if (ch === "u") {
      if (this.showArchived) {
        this.archiveOrRestoreSelectedSession();
      } else {
        this.undoLastArchive();
      }
    } else if (ch === "h" || ch === "H") {
      this.toggleArchivedView();
    } else if (ch === "K") {
      this.moveSelectedProject(-1);
    } else if (ch === "J") {
      this.moveSelectedProject(1);
    } else if (ch === "x") {
      this.stopSelectedPty();
    } else if (ch === "-") {
      this.resizeSidebarBy(-4);
    } else if (ch === "=" || ch === "+") {
      this.resizeSidebarBy(4);
    } else if (ch === "0") {
      if (this.isFullscreenActive()) {
        this.flashStatus("Switch to Split mode (Ctrl+F) to resize sidebar");
      } else {
        this.setSidebarWidth(DEFAULT_SIDEBAR_WIDTH, true);
        this.flashStatus(`Sidebar width reset: ${this.opts.sidebarWidth} cols`);
      }
    } else if (ch === "?") {
      this.openHelpModal();
    }
  }

  private handleFilterKey(ev: KeyEvent): void {
    if (ev.kind === "special") {
      if (ev.name === "enter") {
        this.focus = "sidebar";
        this.scheduleRender();
        return;
      }
      if (ev.name === "escape") {
        this.filterQuery = "";
        this.focus = "sidebar";
        this.rebuildItems();
        this.scheduleRender();
        return;
      }
      if (ev.name === "backspace") {
        const chars = Array.from(this.filterQuery);
        chars.pop();
        this.filterQuery = chars.join("");
        this.rebuildItems();
        this.scheduleRender();
        return;
      }
      if (ev.name === "up") {
        this.moveSelection(-1);
        return;
      }
      if (ev.name === "down") {
        this.moveSelection(1);
        return;
      }
      return;
    }

    if (ev.kind === "paste") {
      this.filterQuery += ev.text.replace(/[\r\n]/g, "");
      this.rebuildItems();
      this.scheduleRender();
      return;
    }

    if (ev.kind === "raw" && ev.raw >= " " && !ev.raw.startsWith("\x1b")) {
      this.filterQuery += ev.raw;
      this.rebuildItems();
      this.scheduleRender();
    }
  }

  private openHelpModal(): void {
    this.ptyScrollMode = false;
    this.helpReturnFocus =
      this.focus === "pty" && this.getActivePty()
        ? "pty"
        : this.focus === "new-session"
          ? this.newSessionReturnFocus
          : "sidebar";
    if (this.focus === "pty") {
      this.setActivePtyFlag(false);
    }
    this.helpScrollTop = 0;
    this.focus = "help";
    this.renderer.invalidate();
    this.scheduleRender();
  }

  private closeHelpModal(): void {
    const target =
      this.helpReturnFocus === "pty" && this.getActivePty() ? "pty" : "sidebar";
    this.focus = target;
    if (target === "pty") {
      this.setActivePtyFlag(true);
      this.onResize();
      return;
    }
    this.renderer.invalidate();
    this.scheduleRender();
  }

  private toggleHelpModal(): void {
    if (this.focus === "help") {
      this.closeHelpModal();
    } else {
      this.openHelpModal();
    }
  }

  private clampHelpScroll(layout: LayoutMetrics): void {
    const metrics = computeHelpMetrics(layout);
    const maxScroll = Math.max(0, getHelpTotalLines() - metrics.bodyVisibleRows);
    this.helpScrollTop = Math.max(0, Math.min(this.helpScrollTop, maxScroll));
  }

  private scrollHelpBy(delta: number): void {
    const layout = this.getLayout();
    const metrics = computeHelpMetrics(layout);
    const maxScroll = Math.max(0, getHelpTotalLines() - metrics.bodyVisibleRows);
    const next = Math.max(0, Math.min(maxScroll, this.helpScrollTop + delta));
    if (next !== this.helpScrollTop) {
      this.helpScrollTop = next;
      this.scheduleRender();
    }
  }

  private handleHelpKey(ev: KeyEvent): void {
    const page = Math.max(1, computeHelpMetrics(this.getLayout()).bodyVisibleRows - 2);
    if (ev.kind === "special") {
      switch (ev.name) {
        case "escape":
        case "enter":
          this.closeHelpModal();
          return;
        case "up":
          this.scrollHelpBy(-1);
          return;
        case "down":
          this.scrollHelpBy(1);
          return;
        case "pgup":
          this.scrollHelpBy(-page);
          return;
        case "pgdn":
          this.scrollHelpBy(page);
          return;
        case "home":
          this.scrollHelpBy(-10000);
          return;
        case "end":
          this.scrollHelpBy(10000);
          return;
      }
      return;
    }

    if (ev.kind !== "raw") return;
    const ch = ev.raw;
    if (ch === "?" || ch === "q" || ch === "Q" || ch === "\x03") {
      this.closeHelpModal();
    } else if (ch === "k") {
      this.scrollHelpBy(-1);
    } else if (ch === "j") {
      this.scrollHelpBy(1);
    } else if (ch === "\x15" || ch === "\x1b[117;5u") {
      this.scrollHelpBy(-Math.max(1, Math.floor(page / 2)));
    } else if (ch === "\x04" || ch === "\x1b[100;5u") {
      this.scrollHelpBy(Math.max(1, Math.floor(page / 2)));
    } else if (ch === "g") {
      this.scrollHelpBy(-10000);
    } else if (ch === "G") {
      this.scrollHelpBy(10000);
    } else if (ch === " ") {
      this.scrollHelpBy(page);
    } else if (ch === "b") {
      this.scrollHelpBy(-page);
    }
  }

  private openNewSessionModal(): void {
    this.ptyScrollMode = false;
    this.newSessionReturnFocus =
      this.focus === "pty" && this.getActivePty()
        ? "pty"
        : this.focus === "help"
          ? this.helpReturnFocus
          : "sidebar";
    if (this.focus === "pty") {
      this.setActivePtyFlag(false);
    }
    this.newSessionBaseCwd = process.cwd();
    const selectedCwd = this.items[this.selectedIndex]?.session?.cwd;
    this.knownWorkspaceEntries = collectWorkspaceEntries({
      sessions: [...this.tempSessions, ...this.catalog],
      recentDirs: this.uiState.recentDirs,
      selectedSessionCwd: selectedCwd,
      baseCwd: this.newSessionBaseCwd,
      agyDataDir: this.opts.agyDataDir,
    });
    this.newSessionQuery = "";
    this.newSessionCursor = 0;
    this.newSessionIndex = 0;
    this.newSessionScrollTop = 0;
    this.newSessionUserNavigated = false;
    this.focus = "new-session";
    this.updateNewSessionCandidates(true);
  }

  private closeNewSessionModal(): void {
    const target =
      this.newSessionReturnFocus === "pty" && this.getActivePty()
        ? "pty"
        : "sidebar";
    this.focus = target;
    if (target === "pty") {
      this.setActivePtyFlag(true);
      this.onResize();
      return;
    }
    this.renderer.invalidate();
    this.scheduleRender();
  }

  private handleNewSessionKey(ev: KeyEvent): void {
    const chars = Array.from(this.newSessionQuery);
    this.newSessionCursor = Math.max(0, Math.min(this.newSessionCursor, chars.length));

    if (ev.kind === "special") {
      switch (ev.name) {
        case "escape":
          this.closeNewSessionModal();
          return;
        case "up":
          this.moveNewSessionSelection(-1);
          return;
        case "down":
          this.moveNewSessionSelection(1);
          return;
        case "pgup": {
          const step = Math.max(1, computeModalMetrics(this.getLayout()).listVisibleRows - 2);
          this.moveNewSessionSelection(-step);
          return;
        }
        case "pgdn": {
          const step = Math.max(1, computeModalMetrics(this.getLayout()).listVisibleRows - 2);
          this.moveNewSessionSelection(step);
          return;
        }
        case "left":
          if (this.newSessionCursor > 0) {
            this.newSessionCursor--;
            this.scheduleRender();
          }
          return;
        case "right":
          if (this.newSessionCursor < chars.length) {
            this.newSessionCursor++;
            this.scheduleRender();
          }
          return;
        case "home":
          this.newSessionCursor = 0;
          this.scheduleRender();
          return;
        case "end":
          this.newSessionCursor = chars.length;
          this.scheduleRender();
          return;
        case "backspace":
          if (this.newSessionCursor > 0) {
            chars.splice(this.newSessionCursor - 1, 1);
            this.newSessionCursor--;
            this.newSessionQuery = chars.join("");
            this.newSessionUserNavigated = false;
            this.updateNewSessionCandidates(true);
          }
          return;
        case "delete":
          if (this.newSessionCursor < chars.length) {
            chars.splice(this.newSessionCursor, 1);
            this.newSessionQuery = chars.join("");
            this.newSessionUserNavigated = false;
            this.updateNewSessionCandidates(true);
          }
          return;
        case "tab": {
          const completed = computeTabCompletion({
            query: this.newSessionQuery,
            candidates: this.newSessionCandidates,
            selectedIndex: this.newSessionIndex,
            userNavigated: this.newSessionUserNavigated,
            baseCwd: this.newSessionBaseCwd,
          });
          if (completed !== null) {
            this.newSessionQuery = completed;
            this.newSessionCursor = Array.from(completed).length;
            this.newSessionUserNavigated = false;
            this.updateNewSessionCandidates(true);
          }
          return;
        }
        case "enter":
          this.confirmNewSessionSelection();
          return;
      }
      return;
    }

    if (ev.kind === "paste") {
      const clean = ev.text.replace(/[\r\n]/g, "");
      if (clean) {
        const insertChars = Array.from(clean);
        chars.splice(this.newSessionCursor, 0, ...insertChars);
        this.newSessionCursor += insertChars.length;
        this.newSessionQuery = chars.join("");
        this.newSessionUserNavigated = false;
        this.updateNewSessionCandidates(true);
      }
      return;
    }

    if (ev.kind !== "raw") return;
    const raw = ev.raw;

    if (raw === "\x03") {
      this.closeNewSessionModal();
    } else if (raw === "\x01") {
      this.newSessionCursor = 0;
      this.scheduleRender();
    } else if (raw === "\x05") {
      this.newSessionCursor = chars.length;
      this.scheduleRender();
    } else if (raw === "\x15") {
      this.newSessionQuery = "";
      this.newSessionCursor = 0;
      this.newSessionUserNavigated = false;
      this.updateNewSessionCandidates(true);
    } else if (raw === "\x17" || raw === "\x1b\x7f" || raw === "\x1b\x08") {
      const before = chars.slice(0, this.newSessionCursor).join("");
      const after = chars.slice(this.newSessionCursor).join("");
      const shortened = deleteLastPathSegment(before);
      this.newSessionQuery = shortened + after;
      this.newSessionCursor = Array.from(shortened).length;
      this.newSessionUserNavigated = false;
      this.updateNewSessionCandidates(true);
    } else if (raw >= " " && !raw.startsWith("\x1b")) {
      const insertChars = Array.from(raw);
      chars.splice(this.newSessionCursor, 0, ...insertChars);
      this.newSessionCursor += insertChars.length;
      this.newSessionQuery = chars.join("");
      this.newSessionUserNavigated = false;
      this.updateNewSessionCandidates(true);
    }
  }

  private moveNewSessionSelection(delta: number): void {
    if (this.newSessionCandidates.length === 0) return;
    this.newSessionIndex = Math.max(
      0,
      Math.min(this.newSessionCandidates.length - 1, this.newSessionIndex + delta)
    );
    this.newSessionUserNavigated = true;
    this.ensureNewSessionVisible(this.getLayout());
    this.scheduleRender();
  }

  private ensureNewSessionVisible(layout: LayoutMetrics): void {
    const visible = Math.max(1, computeModalMetrics(layout).listVisibleRows);
    if (this.newSessionIndex < this.newSessionScrollTop) {
      this.newSessionScrollTop = this.newSessionIndex;
    } else if (this.newSessionIndex >= this.newSessionScrollTop + visible) {
      this.newSessionScrollTop = this.newSessionIndex - visible + 1;
    }
    const maxScroll = Math.max(0, this.newSessionCandidates.length - visible);
    this.newSessionScrollTop = Math.max(0, Math.min(this.newSessionScrollTop, maxScroll));
  }

  private updateNewSessionCandidates(resetSelection = false): void {
    const res = buildPickerCandidates({
      query: this.newSessionQuery,
      knownWorkspaces: this.knownWorkspaceEntries,
      baseCwd: this.newSessionBaseCwd,
    });
    this.newSessionCandidates = res.candidates;
    this.newSessionStatusHint = res.statusHint;
    if (resetSelection) {
      this.newSessionIndex = 0;
      this.newSessionScrollTop = 0;
    } else {
      this.newSessionIndex = Math.max(
        0,
        Math.min(this.newSessionIndex, Math.max(0, this.newSessionCandidates.length - 1))
      );
      this.ensureNewSessionVisible(this.getLayout());
    }
    this.scheduleRender();
  }

  private confirmNewSessionSelection(): void {
    const selected = this.newSessionCandidates[this.newSessionIndex];
    if (selected) {
      const allowCreate = selected.kind === "create-dir";
      const ensured = ensureLaunchDirectory(selected.path, allowCreate);
      if (!ensured.ok) {
        this.flashStatus(ensured.error);
        return;
      }
      this.launchBrandNewSession(ensured.path, ensured.created);
      return;
    }

    const trimmed = this.newSessionQuery.trim();
    if (trimmed) {
      const resolved = expandUserPath(trimmed, this.newSessionBaseCwd);
      const ensured = ensureLaunchDirectory(resolved, false);
      if (ensured.ok) {
        this.launchBrandNewSession(ensured.path, false);
        return;
      }
    }
    this.flashStatus("No matching directory — type /path, ~/path, or ./dir to create");
  }

  private launchBrandNewSession(cwd: string, createdDir = false): void {
    const normCwd = normalizeDirPath(cwd);
    if (this.showArchived) {
      this.showArchived = false;
    }
    if (this.showStarredOnly) {
      this.showStarredOnly = false;
    }

    if (!this.isFullscreenActive() && this.layoutMode === "list-only") {
      this.layoutMode = "split";
    }
    this.focus = "pty";

    const layout = this.getLayout();
    const ptyCols = layout.ptyCols > 0 ? layout.ptyCols : layout.cols;
    const ptyRows = layout.ptyRows;

    if (this.daemonClient) {
      this.daemonClient.send({
        type: "new-session",
        cwd: normCwd,
        cols: ptyCols,
        rows: ptyRows,
        createdDir,
      });
      const prettyPath = formatTildePath(normCwd);
      this.flashStatus(
        createdDir
          ? `Created ${prettyPath} & started new agy session`
          : `Started new agy session in ${prettyPath}`
      );
      return;
    }

    // Standalone local mode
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

    this.rebuildItems(tempId);

    const pty = new PtySession({
      key: tempId,
      command: [this.opts.agyBin, ...this.opts.agyArgs],
      cwd: normCwd,
      cols: ptyCols,
      rows: ptyRows,
      ptyStateDir: this.localPtyStateDir,
      onUpdate: () => this.scheduleRender(),
      onExit: () => this.scheduleRender(),
    });
    this.localPtys.set(tempId, pty);
    this.attachToSession(tempId, true);
    const prettyPath = formatTildePath(normCwd);
    this.flashStatus(
      createdDir
        ? `Created ${prettyPath} & started new agy session`
        : `Started new agy session in ${prettyPath}`
    );
  }

  private navigateLeft(): void {
    this.ptyScrollMode = false;
    if (this.focus === "new-session" || this.focus === "help") {
      if (!this.isFullscreenActive() && this.layoutMode === "pty-only") {
        this.layoutMode = "split";
      }
      this.focus = "sidebar";
      this.onResize();
      return;
    }
    if (this.focus === "filter") {
      this.focus = "sidebar";
      this.scheduleRender();
      return;
    }

    if (this.isFullscreenActive()) {
      if (this.focus === "pty") {
        this.enterSidebarFocus();
      }
      return;
    }

    if (this.layoutMode === "pty-only") {
      this.layoutMode = "split";
      this.focus = "sidebar";
      this.onResize();
      return;
    }

    if (this.focus === "pty") {
      if (this.activeSessionId) {
        this.markSessionRead(this.activeSessionId, false);
      }
      this.setActivePtyFlag(false);
      this.focus = "sidebar";
      this.scheduleRender();
    } else if (this.layoutMode === "split") {
      this.layoutMode = "list-only";
      this.onResize();
    }
  }

  private navigateRight(): void {
    if (this.focus === "new-session" || this.focus === "filter") {
      return;
    }
    if (this.focus === "help") {
      this.closeHelpModal();
      return;
    }

    if (this.isFullscreenActive()) {
      this.enterPtyFocus();
      return;
    }

    if (this.layoutMode === "list-only") {
      this.layoutMode = "split";
      this.onResize();
      if (this.getActivePty()) {
        this.focus = "pty";
        this.setActivePtyFlag(true);
      } else {
        this.activateSelectedItem(true);
      }
      return;
    }

    if (this.focus === "sidebar") {
      if (this.getActivePty()) {
        this.focus = "pty";
        this.setActivePtyFlag(true);
        this.scheduleRender();
      } else {
        this.activateSelectedItem(true);
      }
    } else if (this.focus === "pty" && this.layoutMode === "split") {
      this.layoutMode = "pty-only";
      this.onResize();
    }
  }

  private quickSwitchSession(delta: number): void {
    const sessionIndices: number[] = [];
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i]!.kind === "session") sessionIndices.push(i);
    }
    if (sessionIndices.length === 0) return;

    const currentItemIdx = this.activeSessionId
      ? this.items.findIndex((it) => it.session?.id === this.activeSessionId)
      : this.selectedIndex;
    const pos = sessionIndices.indexOf(currentItemIdx);
    const nextPos =
      pos === -1
        ? 0
        : (pos + delta + sessionIndices.length) % sessionIndices.length;
    this.selectedIndex = sessionIndices[nextPos]!;
    this.ensureSelectionVisible(this.getLayout());
    this.openSelectedSession(this.focus === "pty");
  }

  private activateSelectedItem(focusPty: boolean): void {
    const item = this.items[this.selectedIndex];
    if (!item) return;
    if (item.kind === "group-header") {
      this.toggleGroupCollapse(item.groupName!);
      return;
    }
    this.openSelectedSession(focusPty);
  }

  private openSelectedSession(focusPty: boolean): void {
    const item = this.items[this.selectedIndex];
    if (!item || item.kind !== "session" || !item.session) return;
    const session = item.session;

    if (focusPty) {
      if (!this.isFullscreenActive() && this.layoutMode === "list-only") {
        this.layoutMode = "split";
      }
      this.focus = "pty";
    }

    const layout = this.getLayout();
    const ptyCols = layout.ptyCols > 0 ? layout.ptyCols : layout.cols;
    const ptyRows = layout.ptyRows;

    if (this.daemonClient) {
      if (this.activeSessionId && this.activeSessionId !== session.id) {
        this.markSessionRead(this.activeSessionId, false);
      }
      this.activeSessionId = session.id;
      this.daemonClient.send({
        type: "open-session",
        sessionId: session.id,
        cols: ptyCols,
        rows: ptyRows,
        focus: focusPty,
      });
      this.renderer.invalidate();
      this.scheduleRender();
      return;
    }

    // Reconcile any in-place /fork or /switch PTY before deciding whether to spawn `agy -r`
    this.reconcileLocalPtyKeys();

    let pty = this.localPtys.get(session.id);
    if (!pty || pty.runState === "exited") {
      if (pty) {
        pty.dispose();
        this.localPtys.delete(session.id);
      }
      const cmd = session.isNewTemp
        ? [this.opts.agyBin, ...this.opts.agyArgs]
        : [this.opts.agyBin, ...this.opts.agyArgs, "-r", session.id];
      pty = new PtySession({
        key: session.id,
        command: cmd,
        cwd: session.cwd || homedir(),
        cols: ptyCols,
        rows: ptyRows,
        ptyStateDir: this.localPtyStateDir,
        onUpdate: () => this.scheduleRender(),
        onExit: () => this.scheduleRender(),
      });
      this.localPtys.set(session.id, pty);
    } else {
      pty.resize(ptyCols, ptyRows);
    }

    this.attachToSession(session.id, focusPty);
  }

  private attachToSession(sessionId: string, focusPty: boolean): void {
    const prev = this.activeSessionId ? this.localPtys.get(this.activeSessionId) : undefined;
    if (prev && prev.key !== sessionId) {
      this.markSessionRead(prev.key, false);
      prev.setActive(false);
    }
    this.activeSessionId = sessionId;
    this.markSessionRead(sessionId, false);
    if (focusPty) {
      this.focus = "pty";
    }
    const next = this.localPtys.get(sessionId);
    if (next) {
      const layout = this.getLayout();
      if (layout.ptyCols > 0) {
        next.resize(layout.ptyCols, layout.ptyRows);
      }
      next.setActive(focusPty);
    }
    this.renderer.invalidate();
    this.scheduleRender();
  }

  private setActivePtyFlag(active: boolean): void {
    if (!this.activeSessionId) return;
    if (this.daemonClient) {
      const layout = this.getLayout();
      this.daemonClient.send({
        type: "subscribe-pty",
        sessionId: this.activeSessionId,
        cols: layout.ptyCols > 0 ? layout.ptyCols : undefined,
        rows: layout.ptyCols > 0 ? layout.ptyRows : undefined,
        active,
      });
    } else {
      this.localPtys.get(this.activeSessionId)?.setActive(active);
    }
  }

  private sendActivePtyInput(data: string): void {
    if (!this.activeSessionId) return;
    if (this.daemonClient) {
      this.daemonClient.send({ type: "pty-input", sessionId: this.activeSessionId, data });
    } else {
      this.localPtys.get(this.activeSessionId)?.sendUserInput(data);
    }
  }

  private sendActivePtyRaw(data: string): void {
    if (!this.activeSessionId) return;
    if (this.daemonClient) {
      this.daemonClient.send({ type: "pty-raw", sessionId: this.activeSessionId, data });
    } else {
      this.localPtys.get(this.activeSessionId)?.writeRaw(data);
    }
  }

  private resizeActivePty(cols: number, rows: number): void {
    if (!this.activeSessionId) return;
    if (this.daemonClient) {
      this.daemonClient.send({ type: "pty-resize", sessionId: this.activeSessionId, cols, rows });
    } else {
      this.localPtys.get(this.activeSessionId)?.resize(cols, rows);
    }
  }

  private scrollActivePty(delta: number): void {
    if (!this.activeSessionId) return;
    if (this.daemonClient) {
      this.daemonClient.send({ type: "pty-scroll", sessionId: this.activeSessionId, delta });
    } else {
      this.localPtys.get(this.activeSessionId)?.scrollLines(delta);
    }
  }

  private resizeSidebarBy(delta: number): void {
    if (this.isFullscreenActive()) {
      this.flashStatus("Switch to Split mode (Ctrl+F) to resize sidebar");
      return;
    }
    if (this.layoutMode === "pty-only") {
      this.layoutMode = "split";
    }
    this.setSidebarWidth(this.opts.sidebarWidth + delta, true);
    this.flashStatus(`Sidebar width: ${this.opts.sidebarWidth} cols`);
  }

  private setSidebarWidth(targetCols: number, persist: boolean): void {
    const termCols = process.stdout.columns || 120;
    const maxSidebar = Math.max(28, Math.min(termCols - 22, Math.floor(termCols * 0.75)));
    const clamped = Math.max(28, Math.min(maxSidebar, Math.round(targetCols)));
    if (clamped !== this.opts.sidebarWidth || this.layoutMode !== "split") {
      this.opts.sidebarWidth = clamped;
      this.onResize();
    }
    if (persist) {
      this.persistSidebarWidth();
    }
  }

  private persistSidebarWidth(): void {
    this.uiState.sidebarWidth = this.opts.sidebarWidth;
    if (this.daemonClient) {
      this.daemonClient.send({ type: "save-sidebar-width", width: this.opts.sidebarWidth });
    } else {
      this.scheduleStateSave();
    }
  }

  private markSessionRead(sessionId: string, triggerRender = true): void {
    const now = Date.now();
    if (this.daemonClient) {
      this.daemonClient.send({ type: "mark-read", sessionId });
    } else {
      const isTemp = this.tempSessionMeta.has(sessionId);
      if (!isTemp) {
        this.uiState.readTimes[sessionId] = now;
        this.scheduleStateSave();
      }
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
    if (triggerRender) {
      this.scheduleRender();
    }
  }

  private scheduleStateSave(): void {
    if (this.daemonClient || this.stateSaveTimer) return;
    this.stateSaveTimer = setTimeout(() => {
      this.stateSaveTimer = null;
      saveUiState(this.opts.statePath, this.uiState);
    }, 400);
  }

  private stopSelectedPty(): void {
    const item = this.items[this.selectedIndex];
    const targetId = item?.session?.id ?? this.activeSessionId;
    if (!targetId) return;

    if (!this.getLivePtys().has(targetId)) {
      this.flashStatus("Session has no running PTY");
      return;
    }

    if (this.activeSessionId === targetId) {
      this.activeSessionId = null;
      if (this.focus === "pty") {
        this.focus = "sidebar";
      }
      if (!this.isFullscreenActive() && this.layoutMode === "pty-only") {
        this.layoutMode = "split";
      }
    }

    if (this.daemonClient) {
      this.daemonClient.send({ type: "stop-pty", sessionId: targetId });
      this.renderer.invalidate();
      this.flashStatus("Stopped session PTY");
      return;
    }

    const pty = this.localPtys.get(targetId);
    pty?.dispose();
    this.localPtys.delete(targetId);
    this.tempSessions = this.tempSessions.filter((s) => s.id !== targetId);
    this.tempSessionMeta.delete(targetId);
    this.rebuildItems();
    this.renderer.invalidate();
    this.flashStatus("Stopped session PTY");
  }

  private getArchivedCount(): number {
    let count = 0;
    for (const s of this.catalog) {
      if (s.archived) count++;
    }
    return count;
  }

  private getStarredCount(): number {
    let count = 0;
    for (const s of this.tempSessions) {
      if (s.starred) count++;
    }
    for (const s of this.catalog) {
      if (!s.archived && s.starred) count++;
    }
    return count;
  }

  private persistStarredState(): void {
    this.uiState.starredIds = Array.from(this.starredSet);
    this.uiState.unstarredIds = Array.from(this.unstarredSet);
    this.scheduleStateSave();
  }

  private toggleStarSelectedSession(): void {
    const item = this.items[this.selectedIndex];
    if (!item || item.kind !== "session" || !item.session) {
      this.flashStatus("Select a session to star/unstar");
      return;
    }
    const session = item.session;
    const nextStarred = !session.starred;
    session.starred = nextStarred;

    if (!session.isNewTemp) {
      if (nextStarred) {
        this.starredSet.add(session.id);
        this.unstarredSet.delete(session.id);
      } else {
        this.starredSet.delete(session.id);
        this.unstarredSet.add(session.id);
      }
      if (!this.daemonClient) {
        this.persistStarredState();
      }
    }

    if (this.daemonClient) {
      this.daemonClient.send({
        type: "set-starred",
        sessionId: session.id,
        starred: nextStarred,
      });
    }

    if (this.showStarredOnly && !nextStarred && this.getStarredCount() === 0) {
      this.showStarredOnly = false;
      this.rebuildItems(session.id);
    } else if (this.showStarredOnly && !nextStarred) {
      this.rebuildItems();
    } else {
      this.rebuildItems(session.id);
    }
    this.renderer.invalidate();
    this.flashStatus(
      nextStarred
        ? `★ Starred "${truncateDisplay(session.title, 26)}" (S to filter starred)`
        : `☆ Unstarred "${truncateDisplay(session.title, 26)}"`
    );
  }

  private toggleStarredOnlyView(): void {
    if (this.showArchived) {
      this.showArchived = false;
      this.showStarredOnly = true;
    } else {
      this.showStarredOnly = !this.showStarredOnly;
    }
    this.selectedIndex = 0;
    this.scrollTop = 0;
    this.rebuildItems();
    this.renderer.invalidate();
    if (this.showStarredOnly) {
      const cnt = this.getStarredCount();
      this.flashStatus(
        cnt > 0
          ? `★ Starred sessions (${cnt}) — s unstar · Enter open · S/Esc back`
          : "No starred sessions (press s on any session, or S/Esc to return)"
      );
    } else {
      this.flashStatus("Showing all active sessions");
    }
  }

  private countLivePtys(): number {
    let n = 0;
    for (const pty of this.getLivePtys().values()) {
      if (pty.isRunning()) n++;
    }
    return n;
  }

  private persistArchivedIds(): void {
    this.uiState.archivedIds = Array.from(this.archivedSet);
    this.scheduleStateSave();
  }

  private archiveOrRestoreSelectedSession(): void {
    const item = this.items[this.selectedIndex];
    if (!item || item.kind !== "session" || !item.session) {
      this.flashStatus(
        this.showArchived ? "Select a hidden session to restore" : "Select a session to hide"
      );
      return;
    }
    const session = item.session;

    if (this.showArchived) {
      if (!this.archivedSet.has(session.id)) {
        this.flashStatus("Archived in AGY annotations (unarchive via agy)");
        return;
      }
      this.archivedSet.delete(session.id);
      this.archiveUndoStack = this.archiveUndoStack.filter((id) => id !== session.id);
      session.archived = false;
      if (this.daemonClient) {
        this.daemonClient.send({ type: "unarchive-session", sessionId: session.id });
      } else {
        this.persistArchivedIds();
      }

      const remaining = this.getArchivedCount();
      if (remaining === 0) {
        this.showArchived = false;
        this.rebuildItems(session.id);
      } else {
        this.rebuildItems();
      }
      this.renderer.invalidate();
      this.flashStatus(`Restored "${truncateDisplay(session.title, 28)}"`);
      return;
    }

    if (this.activeSessionId === session.id) {
      this.activeSessionId = null;
      if (this.focus === "pty") {
        this.focus = "sidebar";
      }
      if (!this.isFullscreenActive() && this.layoutMode === "pty-only") {
        this.layoutMode = "split";
      }
    }

    if (this.daemonClient) {
      if (!session.isNewTemp) {
        this.archivedSet.add(session.id);
        session.archived = true;
        this.archiveUndoStack.push(session.id);
        if (this.archiveUndoStack.length > 50) this.archiveUndoStack.shift();
      } else {
        this.tempSessions = this.tempSessions.filter((s) => s.id !== session.id);
      }
      this.daemonClient.send({ type: "archive-session", sessionId: session.id });
      this.rebuildItems();
      this.renderer.invalidate();
      this.flashStatus(
        session.isNewTemp
          ? "Closed unsaved new session"
          : `Hidden "${truncateDisplay(session.title, 24)}" (u undo · h hidden: ${this.getArchivedCount()})`
      );
      return;
    }

    const pty = this.localPtys.get(session.id);
    if (pty) {
      pty.dispose();
      this.localPtys.delete(session.id);
    }

    if (session.isNewTemp) {
      this.tempSessions = this.tempSessions.filter((s) => s.id !== session.id);
      this.tempSessionMeta.delete(session.id);
      this.rebuildItems();
      this.renderer.invalidate();
      this.flashStatus("Closed unsaved new session");
      return;
    }

    this.archivedSet.add(session.id);
    session.archived = true;
    this.archiveUndoStack.push(session.id);
    if (this.archiveUndoStack.length > 50) {
      this.archiveUndoStack.shift();
    }
    this.persistArchivedIds();
    this.rebuildItems();
    this.renderer.invalidate();
    this.flashStatus(
      `Hidden "${truncateDisplay(session.title, 24)}" (u undo · h hidden: ${this.getArchivedCount()})`
    );
  }

  private undoLastArchive(): void {
    while (this.archiveUndoStack.length > 0) {
      const id = this.archiveUndoStack.pop()!;
      if (!this.archivedSet.has(id)) continue;
      this.archivedSet.delete(id);
      if (this.daemonClient) {
        this.daemonClient.send({ type: "unarchive-session", sessionId: id });
      } else {
        this.persistArchivedIds();
      }
      const rec = this.catalog.find((s) => s.id === id);
      if (rec) {
        rec.archived = false;
      }
      this.rebuildItems(id);
      this.renderer.invalidate();
      this.flashStatus(
        rec ? `Restored "${truncateDisplay(rec.title, 28)}"` : "Restored session"
      );
      return;
    }
    const cnt = this.getArchivedCount();
    this.flashStatus(
      cnt > 0 ? `Nothing to undo (press h to browse ${cnt} hidden)` : "Nothing to undo"
    );
  }

  private toggleArchivedView(): void {
    this.showArchived = !this.showArchived;
    if (this.showArchived) {
      this.showStarredOnly = false;
    }
    this.selectedIndex = 0;
    this.scrollTop = 0;
    this.rebuildItems();
    this.renderer.invalidate();
    if (this.showArchived) {
      const cnt = this.getArchivedCount();
      this.flashStatus(
        cnt > 0
          ? `Hidden sessions (${cnt}) — Z/u restore · Enter open · h/Esc back`
          : "No hidden sessions (press h or Esc to return)"
      );
    } else {
      this.flashStatus("Showing active sessions");
    }
  }

  private toggleGroupCollapse(groupName: string): void {
    if (this.collapsedGroups.has(groupName)) {
      this.collapsedGroups.delete(groupName);
    } else {
      this.collapsedGroups.add(groupName);
    }
    this.rebuildItems();
    this.scheduleRender();
  }

  private moveSelectedProject(delta: -1 | 1): void {
    if (this.groupMode !== "grouped") {
      this.flashStatus("Switch to Grouped mode (g) to reorder projects");
      return;
    }
    const item = this.items[this.selectedIndex];
    if (!item) return;
    const targetGroup =
      item.kind === "group-header" ? item.groupName : (item.session?.folder || "~");
    if (!targetGroup) return;

    const visibleGroups: string[] = [];
    for (const it of this.items) {
      if (it.kind === "group-header" && it.groupName) {
        visibleGroups.push(it.groupName);
      }
    }

    const nextOrder = moveProjectInOrder(
      this.uiState.projectOrder,
      visibleGroups,
      targetGroup,
      delta
    );
    if (!nextOrder) {
      this.flashStatus(
        `Project "${targetGroup}" is already at the ${delta < 0 ? "top" : "bottom"}`
      );
      return;
    }

    this.uiState.projectOrder = nextOrder;
    if (this.daemonClient) {
      this.daemonClient.send({ type: "save-project-order", projectOrder: nextOrder });
    } else {
      this.scheduleStateSave();
    }

    if (item.kind === "group-header") {
      this.rebuildItems(undefined, targetGroup);
    } else {
      this.rebuildItems(item.session?.id);
    }
    this.flashStatus(`Moved project "${targetGroup}" ${delta < 0 ? "up" : "down"}`);
  }

  private moveSelection(delta: number): void {
    if (this.items.length === 0) return;
    this.selectedIndex = Math.max(
      0,
      Math.min(this.items.length - 1, this.selectedIndex + delta)
    );
    this.ensureSelectionVisible(this.getLayout());
    this.scheduleRender();
  }

  private ensureSelectionVisible(layout: LayoutMetrics): void {
    const bodyRows = Math.max(1, layout.sidebarBodyRows);
    if (this.selectedIndex < this.scrollTop) {
      this.scrollTop = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollTop + bodyRows) {
      this.scrollTop = this.selectedIndex - bodyRows + 1;
    }
    const maxScroll = Math.max(0, this.items.length - bodyRows);
    this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxScroll));
  }

  private refreshCatalog(): void {
    let keepId = this.items[this.selectedIndex]?.session?.id;
    this.catalog = loadSessionCatalog({
      agyDataDir: this.opts.agyDataDir,
      cwdMapPath: this.opts.cwdMapPath,
      readTimes: this.uiState.readTimes,
      archivedIds: this.archivedSet,
      starredIds: this.starredSet,
      unstarredIds: this.unstarredSet,
      includeArchived: true,
      includeSubagents: this.showAll,
    });
    const rebound = this.reconcileLocalPtyKeys();
    const promoted = this.reconcileTempSessions();
    this.pruneOrphanedLocalPtys();
    if (keepId && rebound.has(keepId)) {
      keepId = rebound.get(keepId);
    } else if (keepId && promoted.has(keepId)) {
      keepId = promoted.get(keepId);
    }
    this.rebuildItems(keepId);
    this.scheduleRender();
  }

  private reconcileLocalPtyKeys(): Map<string, string> {
    const rebound = new Map<string, string>();
    if (this.localPtys.size === 0) return rebound;

    const catalogIds = new Set(this.catalog.map((s) => s.id));
    const plan = planPtyRebindings({
      livePtys: this.localPtys,
      catalogIds,
      agyDataDir: this.opts.agyDataDir,
    });
    if (plan.moves.length === 0) return rebound;

    for (const m of plan.moves) {
      if (m.replaceExited) {
        m.replaceExited.dispose();
        this.localPtys.delete(m.to);
      }
      this.localPtys.delete(m.from);
    }
    for (const m of plan.moves) {
      m.pty.key = m.to;
      this.localPtys.set(m.to, m.pty);
      rebound.set(m.from, m.to);
      if (this.activeSessionId === m.from) {
        this.activeSessionId = m.to;
      }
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
          if (match) match.starred = true;
          this.persistStarredState();
        }
        this.tempSessionMeta.delete(m.from);
      }
    }
    this.tempSessions = this.tempSessions.filter((t) => !rebound.has(t.id));
    return rebound;
  }

  private reconcileTempSessions(): Map<string, string> {
    const promoted = new Map<string, string>();
    if (this.tempSessions.length === 0) return promoted;

    const orderedTemps = [...this.tempSessions].reverse();
    const claimedRealIds = new Set<string>();

    for (const temp of orderedTemps) {
      const meta = this.tempSessionMeta.get(temp.id);
      if (!meta) continue;
      const match = this.catalog.find(
        (real) =>
          !meta.knownIdsAtLaunch.has(real.id) &&
          !claimedRealIds.has(real.id) &&
          !this.localPtys.has(real.id) &&
          real.updatedAtMs >= meta.createdAtMs - 5000 &&
          Boolean(real.cwd) &&
          normalizeDirPath(real.cwd) === meta.cwd
      );
      if (!match) continue;

      claimedRealIds.add(match.id);
      promoted.set(temp.id, match.id);

      const pty = this.localPtys.get(temp.id);
      if (pty) {
        this.localPtys.delete(temp.id);
        pty.key = match.id;
        this.localPtys.set(match.id, pty);
      }
      if (this.activeSessionId === temp.id) {
        this.activeSessionId = match.id;
      }
      if (temp.lastReadAtMs > 0) {
        const readAt = Math.max(match.lastReadAtMs, temp.lastReadAtMs);
        match.lastReadAtMs = readAt;
        this.uiState.readTimes[match.id] = readAt;
        this.scheduleStateSave();
      }
      if (temp.starred) {
        this.starredSet.add(match.id);
        this.unstarredSet.delete(match.id);
        match.starred = true;
        this.persistStarredState();
      }
      this.tempSessionMeta.delete(temp.id);
    }

    if (promoted.size > 0) {
      this.tempSessions = this.tempSessions.filter((t) => !promoted.has(t.id));
    }
    return promoted;
  }

  private pruneOrphanedLocalPtys(): void {
    if (this.catalog.length === 0 || this.localPtys.size === 0) return;
    const knownIds = new Set<string>();
    for (const s of this.catalog) knownIds.add(s.id);
    for (const s of this.tempSessions) knownIds.add(s.id);

    for (const trackedKey of Array.from(this.localOrphanMissCounts.keys())) {
      if (!this.localPtys.has(trackedKey) || knownIds.has(trackedKey)) {
        this.localOrphanMissCounts.delete(trackedKey);
      }
    }

    const now = Date.now();
    const convDir = join(this.opts.agyDataDir, "conversations");
    for (const [key, pty] of Array.from(this.localPtys.entries())) {
      if (knownIds.has(key)) continue;
      if (
        existsSync(join(convDir, `${key}.db`)) ||
        existsSync(join(convDir, `${key}.pb`))
      ) {
        this.localOrphanMissCounts.delete(key);
        continue;
      }
      if (now - pty.startedAtMs < 10_000) continue;
      const misses = (this.localOrphanMissCounts.get(key) ?? 0) + 1;
      if (misses < 2) {
        this.localOrphanMissCounts.set(key, misses);
        continue;
      }
      this.localOrphanMissCounts.delete(key);
      pty.dispose();
      this.localPtys.delete(key);
      if (this.activeSessionId === key) {
        this.activeSessionId = null;
        if (this.focus === "pty") {
          this.focus = "sidebar";
        }
      }
    }
  }

  private rebuildItems(keepSessionId?: string, keepGroupHeader?: string): void {
    let merged = this.showArchived
      ? this.catalog.filter((s) => s.archived)
      : [...this.tempSessions, ...this.catalog.filter((s) => !s.archived)];
    if (!this.showArchived && this.showStarredOnly) {
      merged = merged.filter((s) => s.starred);
    }
    const filtered = filterSessions(merged, this.filterQuery);
    this.items = buildSidebarItems(
      filtered,
      this.groupMode,
      this.collapsedGroups,
      this.uiState.projectOrder
    );

    if (keepGroupHeader) {
      const found = this.items.findIndex(
        (it) => it.kind === "group-header" && it.groupName === keepGroupHeader
      );
      if (found !== -1) {
        this.selectedIndex = found;
      }
    } else if (keepSessionId) {
      const found = this.items.findIndex((it) => it.session?.id === keepSessionId);
      if (found !== -1) {
        this.selectedIndex = found;
      }
    }
    this.selectedIndex = Math.max(
      0,
      Math.min(this.selectedIndex, Math.max(0, this.items.length - 1))
    );
    this.ensureSelectionVisible(this.getLayout());
  }

  private getActivePty(): PtyRenderView | null {
    if (!this.activeSessionId) return null;
    return this.getLivePtys().get(this.activeSessionId) ?? null;
  }

  private flashStatus(msg: string): void {
    this.statusMessage = msg;
    if (this.statusClearTimer) clearTimeout(this.statusClearTimer);
    if (this.leaderTimer) {
      clearTimeout(this.leaderTimer);
      this.leaderTimer = null;
    }
    this.leaderActive = false;
    this.ptyScrollMode = false;
    this.statusClearTimer = setTimeout(() => {
      this.statusMessage = "";
      this.scheduleRender();
    }, 2600);
    this.scheduleRender();
  }

  private scheduleRender(): void {
    if (!this.running || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      if (!this.running) return;
      const layout = this.getLayout();
      this.renderer.render({
        layout,
        focus: this.focus,
        groupMode: this.groupMode,
        items: this.items,
        selectedIndex: this.selectedIndex,
        scrollTop: this.scrollTop,
        activeSessionId: this.activeSessionId,
        activePty: this.getActivePty(),
        livePtys: this.getLivePtys(),
        filterQuery: this.filterQuery,
        showAll: this.showAll,
        showArchived: this.showArchived,
        archivedCount: this.getArchivedCount(),
        showStarredOnly: this.showStarredOnly,
        starredCount: this.getStarredCount(),
        skipPermissions: this.opts.agyArgs.includes("--dangerously-skip-permissions"),
        daemonConnected: this.daemonClient !== null,
        draggingDivider: this.draggingDivider,
        statusMessage: this.statusMessage,
        spinnerFrame: this.spinnerFrame,
        newSessionCandidates: this.newSessionCandidates,
        newSessionIndex: this.newSessionIndex,
        newSessionScrollTop: this.newSessionScrollTop,
        newSessionQuery: this.newSessionQuery,
        newSessionCursor: this.newSessionCursor,
        newSessionStatusHint: this.newSessionStatusHint,
        helpScrollTop: this.helpScrollTop,
        leaderActive: this.leaderActive,
        ptyScrollMode: this.ptyScrollMode,
      });
    }, 16);
  }

  private cleanupTerminal(): void {
    try {
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
    } catch {
      // ignore
    }
    process.stdin.off("data", this.onStdinData);
    process.stdout.off("resize", this.onResize);
    process.off("SIGINT", this.onSignal);
    process.off("SIGTERM", this.onSignal);
    process.off("SIGHUP", this.onSignal);
    process.off("uncaughtException", this.onFatalError);

    process.stdout.write("\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[0m\x1b[?1049l");
  }

  quit(): void {
    if (!this.running) return;
    this.running = false;
    if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    if (this.statusClearTimer) clearTimeout(this.statusClearTimer);
    if (this.leaderTimer) {
      clearTimeout(this.leaderTimer);
      this.leaderTimer = null;
    }
    this.leaderActive = false;
    this.ptyScrollMode = false;
    if (this.stateSaveTimer) {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = null;
    }

    if (this.daemonClient) {
      // Detach cleanly — running agy PTYs stay alive inside the background daemon!
      if (this.activeSessionId && this.focus === "pty") {
        this.daemonClient.send({ type: "mark-read", sessionId: this.activeSessionId });
      }
      const liveCnt = this.countLivePtys();
      if (!this.exitNotice && (liveCnt > 0 || this.daemonWebInfo)) {
        const parts: string[] = [];
        if (liveCnt > 0) {
          parts.push(
            `Detached from agy-cc daemon (${liveCnt} live session${liveCnt === 1 ? "" : "s"} still running in background).`
          );
        } else {
          parts.push("Detached from agy-cc daemon (Web UI still running in background).");
        }
        if (this.daemonWebInfo) {
          parts.push(`Web UI: ${this.daemonWebInfo.url}`);
        }
        parts.push("Reattach: agy-cc  |  Status: agy-cc --status  |  Stop all: agy-cc --kill");
        this.exitNotice = parts.join("\n");
      }
      this.daemonClient.detach();
      this.daemonClient = null;
    } else {
      if (
        this.activeSessionId &&
        this.focus === "pty" &&
        !this.tempSessionMeta.has(this.activeSessionId)
      ) {
        this.uiState.readTimes[this.activeSessionId] = Date.now();
      }
      saveUiState(this.opts.statePath, this.uiState);

      for (const pty of this.localPtys.values()) {
        pty.dispose();
      }
      this.localPtys.clear();
    }

    this.cleanupTerminal();
    process.stdin.pause();
    this.resolveExit?.();
  }
}
