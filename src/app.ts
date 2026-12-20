import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseInputChunk, translateSgrMouse, type KeyEvent } from "./input.ts";
import { PtySession } from "./pty-session.ts";
import {
  computeLayout,
  ScreenRenderer,
  type LayoutMetrics,
} from "./renderer.ts";
import {
  buildSidebarItems,
  collectKnownWorkspaces,
  filterSessions,
  folderLabel,
  loadSessionCatalog,
  loadUiState,
  saveUiState,
  type UiState,
} from "./store.ts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  type AppOptions,
  type FocusTarget,
  type GroupMode,
  type LayoutMode,
  type SessionRecord,
  type SidebarItem,
} from "./types.ts";

export class CommandCenterApp {
  private opts: AppOptions;
  private renderer = new ScreenRenderer();

  private catalog: SessionRecord[] = [];
  private tempSessions: SessionRecord[] = [];
  private items: SidebarItem[] = [];
  private collapsedGroups = new Set<string>();
  private livePtys = new Map<string, PtySession>();

  private layoutMode: LayoutMode = "split";
  private focus: FocusTarget = "sidebar";
  private groupMode: GroupMode;
  private showAll: boolean;
  private filterQuery = "";

  private selectedIndex = 0;
  private scrollTop = 0;
  private activeSessionId: string | null = null;
  private statusMessage = "";
  private statusClearTimer: ReturnType<typeof setTimeout> | null = null;

  // New session modal state
  private allWorkspaces: string[] = [];
  private filteredWorkspaces: string[] = [];
  private newSessionIndex = 0;
  private newSessionQuery = "";
  private newSessionSeq = 0;

  // Mouse double-click & divider drag tracking
  private lastClickIdx = -1;
  private lastClickAtMs = 0;
  private draggingDivider = false;

  // Persisted UI state (sidebar width + per-session read timestamps)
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

  constructor(opts: AppOptions) {
    this.opts = opts;
    this.groupMode = opts.groupMode;
    this.showAll = opts.showAll;
    this.uiState = loadUiState(opts.statePath);
  }

  private getLayout(): LayoutMetrics {
    const cols = process.stdout.columns || 120;
    const rows = process.stdout.rows || 36;
    return computeLayout(cols, rows, this.layoutMode, this.opts.sidebarWidth);
  }

  async start(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error("Error: agy-cc requires an interactive TTY. Use --list or --json for non-TTY output.");
      process.exit(1);
    }

    this.running = true;
    this.refreshCatalog();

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

    // Optional --open <id-prefix>
    if (this.opts.openPrefix) {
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
    }

    // Periodic catalog refresh (picks up newly created/updated AGY sessions)
    this.pollTimer = setInterval(() => {
      if (this.running) {
        this.refreshCatalog();
      }
    }, this.opts.pollIntervalMs);

    // Spinner tick for working sessions
    this.spinnerTimer = setInterval(() => {
      if (!this.running) return;
      let hasWorking = false;
      for (const pty of this.livePtys.values()) {
        if (pty.runState === "working" || pty.runState === "starting") {
          hasWorking = true;
          break;
        }
      }
      if (!hasWorking) {
        for (const s of this.catalog) {
          if (s.dbStatus === "CASCADE_RUN_STATUS_RUNNING") {
            hasWorking = true;
            break;
          }
        }
      }
      if (hasWorking) {
        this.spinnerFrame = (this.spinnerFrame + 1) % 4;
        this.scheduleRender();
      }
    }, 180);

    this.scheduleRender();

    // Keep event loop alive until quit()
    await new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  private resolveExit: (() => void) | null = null;

  private onSignal = (): void => {
    this.quit();
  };

  private onFatalError = (err: Error): void => {
    this.cleanupTerminal();
    console.error("agy-cc fatal error:", err);
    process.exit(1);
  };

  private onResize = (): void => {
    const layout = this.getLayout();
    this.renderer.invalidate();
    if (layout.ptyCols > 0) {
      const activePty = this.getActivePty();
      activePty?.resize(layout.ptyCols, layout.ptyRows);
    }
    this.ensureSelectionVisible(layout);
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

  private handleEvent(ev: KeyEvent): void {
    // 1. Global hotkeys work regardless of focus
    if (ev.kind === "global") {
      switch (ev.action) {
        case "quit":
          this.quit();
          return;
        case "nav-left":
          this.navigateLeft();
          return;
        case "nav-right":
          this.navigateRight();
          return;
        case "toggle-sidebar":
          this.toggleSidebar();
          return;
        case "toggle-focus":
          if (this.focus === "pty") this.navigateLeft();
          else if (this.focus === "sidebar") this.navigateRight();
          return;
        case "resize-shrink":
          this.resizeSidebarBy(-4);
          return;
        case "resize-grow":
          this.resizeSidebarBy(4);
          return;
        case "quick-prev":
          this.quickSwitchSession(-1);
          return;
        case "quick-next":
          this.quickSwitchSession(1);
          return;
        case "scroll-up":
          this.getActivePty()?.scrollLines(6);
          return;
        case "scroll-down":
          this.getActivePty()?.scrollLines(-6);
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
      if (activePty) {
        if (this.activeSessionId) {
          const now = Date.now();
          if (now - this.lastActiveInputReadAtMs > 5000) {
            this.lastActiveInputReadAtMs = now;
            this.markSessionRead(this.activeSessionId, false);
          }
        }
        if (ev.kind === "paste") {
          activePty.sendUserInput(
            activePty.terminal.modes.bracketedPasteMode ? ev.raw : ev.text
          );
        } else {
          activePty.sendUserInput(ev.raw);
        }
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

    // Default: sidebar focus
    this.handleSidebarKey(ev);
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

    // Mouse wheel up (64) / down (65)
    if (ev.button === 64 || ev.button === 65) {
      const dir = ev.button === 64 ? -1 : 1;
      if (inSidebar) {
        this.moveSelection(dir * 3);
      } else if (inPty) {
        const pty = this.getActivePty();
        if (pty) {
          if (pty.terminal.modes.mouseTrackingMode !== "none") {
            pty.writeRaw(
              translateSgrMouse(ev.button, ev.x, ev.y, ev.release, layout.ptyX, layout.ptyY)
            );
          } else {
            pty.scrollLines(-dir * 3);
          }
        }
      }
      return;
    }

    // Ignore pure motion outside divider unless child PTY wants mouse tracking
    if (isMotion) {
      if (inPty && this.focus === "pty") {
        const pty = this.getActivePty();
        if (pty && pty.terminal.modes.mouseTrackingMode !== "none") {
          pty.writeRaw(
            translateSgrMouse(ev.button, ev.x, ev.y, ev.release, layout.ptyX, layout.ptyY)
          );
        }
      }
      return;
    }

    // Left click press (button === 0 && !release)
    if (ev.button === 0 && !ev.release) {
      if (inSidebar) {
        if (this.focus === "pty" && this.activeSessionId) {
          this.markSessionRead(this.activeSessionId, false);
        }
        if (this.focus === "pty" || this.focus === "new-session") {
          this.focus = "sidebar";
        }
        // Header is rows 1..2 (1-based), body starts at row 3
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
        if (pty && this.focus !== "new-session") {
          this.focus = "pty";
          pty.setActive(true);
          if (this.activeSessionId) {
            this.markSessionRead(this.activeSessionId, false);
          }
          if (pty.terminal.modes.mouseTrackingMode !== "none") {
            pty.writeRaw(
              translateSgrMouse(ev.button, ev.x, ev.y, ev.release, layout.ptyX, layout.ptyY)
            );
          }
          this.scheduleRender();
        }
        return;
      }
    } else if (inPty && this.focus === "pty") {
      // Forward drag/release/other buttons when child wants mouse events
      const pty = this.getActivePty();
      if (pty && pty.terminal.modes.mouseTrackingMode !== "none") {
        pty.writeRaw(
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
          } else if (this.getActivePty()) {
            this.focus = "pty";
            this.scheduleRender();
          }
          return;
        case "tab":
          if (this.getActivePty()) {
            this.navigateRight();
          }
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
    } else if (ch === "/") {
      this.focus = "filter";
      this.scheduleRender();
    } else if (ch === "g") {
      this.groupMode = this.groupMode === "flat" ? "grouped" : "flat";
      this.rebuildItems();
      this.flashStatus(`Sidebar: ${this.groupMode === "grouped" ? "Grouped by project" : "Flat aligned"}`);
    } else if (ch === "a") {
      this.showAll = !this.showAll;
      this.refreshCatalog();
      this.flashStatus(this.showAll ? "Showing all sessions (incl. subagents)" : "Showing interactive sessions");
    } else if (ch === "r" || ch === "R") {
      this.refreshCatalog();
      this.flashStatus("Refreshed session catalog");
    } else if (ch === "n") {
      this.openNewSessionModal();
    } else if (ch === "x" || ch === "K") {
      this.stopSelectedPty();
    } else if (ch === "[" || ch === "<") {
      this.resizeSidebarBy(-4);
    } else if (ch === "]" || ch === ">") {
      this.resizeSidebarBy(4);
    } else if (ch === "=" || ch === "0") {
      this.setSidebarWidth(DEFAULT_SIDEBAR_WIDTH, true);
      this.flashStatus(`Sidebar width reset: ${this.opts.sidebarWidth} cols`);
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

  private openNewSessionModal(): void {
    this.allWorkspaces = collectKnownWorkspaces(this.catalog, this.opts.agyDataDir);
    this.newSessionQuery = "";
    this.filteredWorkspaces = [...this.allWorkspaces];
    this.newSessionIndex = 0;
    this.focus = "new-session";
    this.scheduleRender();
  }

  private handleNewSessionKey(ev: KeyEvent): void {
    if (ev.kind === "special") {
      if (ev.name === "escape") {
        this.focus = "sidebar";
        this.scheduleRender();
        return;
      }
      if (ev.name === "up") {
        this.newSessionIndex = Math.max(0, this.newSessionIndex - 1);
        this.scheduleRender();
        return;
      }
      if (ev.name === "down") {
        this.newSessionIndex = Math.min(
          Math.max(0, this.filteredWorkspaces.length - 1),
          this.newSessionIndex + 1
        );
        this.scheduleRender();
        return;
      }
      if (ev.name === "backspace") {
        const chars = Array.from(this.newSessionQuery);
        chars.pop();
        this.newSessionQuery = chars.join("");
        this.updateNewSessionFilter();
        return;
      }
      if (ev.name === "enter") {
        const chosen =
          this.filteredWorkspaces[this.newSessionIndex] ??
          this.resolveTypedDir(this.newSessionQuery);
        if (!chosen || !existsSync(chosen)) {
          this.flashStatus(`Directory not found: ${chosen || "(empty)"}`);
          return;
        }
        this.launchBrandNewSession(chosen);
        return;
      }
      return;
    }

    if (ev.kind === "paste") {
      this.newSessionQuery += ev.text.replace(/[\r\n]/g, "");
      this.updateNewSessionFilter();
      return;
    }

    if (ev.kind === "raw" && ev.raw >= " " && !ev.raw.startsWith("\x1b")) {
      this.newSessionQuery += ev.raw;
      this.updateNewSessionFilter();
    }
  }

  private resolveTypedDir(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return process.cwd();
    if (trimmed === "~") return homedir();
    if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
    return trimmed;
  }

  private updateNewSessionFilter(): void {
    const q = this.newSessionQuery.trim().toLowerCase();
    this.filteredWorkspaces = q
      ? this.allWorkspaces.filter((w) => w.toLowerCase().includes(q))
      : [...this.allWorkspaces];
    this.newSessionIndex = Math.min(
      this.newSessionIndex,
      Math.max(0, this.filteredWorkspaces.length - 1)
    );
    this.scheduleRender();
  }

  private launchBrandNewSession(cwd: string): void {
    this.newSessionSeq += 1;
    const tempId = `new-session-${this.newSessionSeq}`;
    const folder = folderLabel(cwd);
    const now = Date.now();
    const rec: SessionRecord = {
      id: tempId,
      rawTitle: `New session #${this.newSessionSeq}`,
      title: `New session #${this.newSessionSeq}`,
      preview: "",
      cwd,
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
      isInteractive: true,
      isNewTemp: true,
    };
    this.tempSessions.unshift(rec);
    this.rebuildItems(tempId);

    const layout = this.getLayout();
    const ptyCols = layout.ptyCols > 0 ? layout.ptyCols : Math.max(40, layout.cols - 36);
    const ptyRows = layout.ptyRows;

    const pty = new PtySession({
      key: tempId,
      command: [this.opts.agyBin, ...this.opts.agyArgs],
      cwd,
      cols: ptyCols,
      rows: ptyRows,
      onUpdate: () => this.scheduleRender(),
      onExit: () => this.scheduleRender(),
    });
    this.livePtys.set(tempId, pty);
    this.attachToSession(tempId, true);
    this.flashStatus(`Started new agy session in ${folder}`);
  }

  private navigateLeft(): void {
    if (this.focus === "new-session" || this.focus === "filter") {
      this.focus = "sidebar";
      this.scheduleRender();
      return;
    }

    if (this.layoutMode === "pty-only") {
      // Step back from fullscreen PTY -> split with sidebar focused
      this.layoutMode = "split";
      this.focus = "sidebar";
      this.onResize();
      return;
    }

    if (this.focus === "pty") {
      if (this.activeSessionId) {
        this.markSessionRead(this.activeSessionId, false);
      }
      this.getActivePty()?.setActive(false);
      this.focus = "sidebar";
      this.scheduleRender();
    } else if (this.layoutMode === "split") {
      // Already in sidebar in split mode -> step to list-only for wide overview
      this.layoutMode = "list-only";
      this.onResize();
    }
  }

  private navigateRight(): void {
    if (this.focus === "new-session" || this.focus === "filter") {
      return;
    }

    if (this.layoutMode === "list-only") {
      this.layoutMode = "split";
      this.onResize();
      if (this.getActivePty()) {
        this.focus = "pty";
        this.getActivePty()?.setActive(true);
      } else {
        this.activateSelectedItem(true);
      }
      return;
    }

    if (this.focus === "sidebar") {
      if (this.getActivePty()) {
        this.focus = "pty";
        this.getActivePty()?.setActive(true);
        this.scheduleRender();
      } else {
        this.activateSelectedItem(true);
      }
    } else if (this.focus === "pty" && this.layoutMode === "split") {
      // Already in PTY in split mode -> step to fullscreen PTY
      this.layoutMode = "pty-only";
      this.onResize();
    }
  }

  private toggleSidebar(): void {
    if (this.layoutMode === "pty-only") {
      this.layoutMode = "split";
      this.onResize();
    } else if (this.getActivePty()) {
      this.layoutMode = "pty-only";
      this.focus = "pty";
      this.getActivePty()?.setActive(true);
      this.onResize();
    } else {
      this.flashStatus("Open a session first before hiding sidebar");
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

    if (this.layoutMode === "list-only" && focusPty) {
      this.layoutMode = "split";
    }

    const layout = this.getLayout();
    const ptyCols = layout.ptyCols > 0 ? layout.ptyCols : Math.max(40, layout.cols - 36);
    const ptyRows = layout.ptyRows;

    let pty = this.livePtys.get(session.id);
    if (!pty || pty.runState === "exited") {
      if (pty) {
        pty.dispose();
        this.livePtys.delete(session.id);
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
        onUpdate: () => this.scheduleRender(),
        onExit: () => this.scheduleRender(),
      });
      this.livePtys.set(session.id, pty);
    } else {
      pty.resize(ptyCols, ptyRows);
    }

    this.attachToSession(session.id, focusPty);
  }

  private attachToSession(sessionId: string, focusPty: boolean): void {
    const prev = this.getActivePty();
    if (prev && prev.key !== sessionId) {
      this.markSessionRead(prev.key, false);
      prev.setActive(false);
    }
    this.activeSessionId = sessionId;
    this.markSessionRead(sessionId, false);
    const next = this.livePtys.get(sessionId);
    if (next) {
      const layout = this.getLayout();
      if (layout.ptyCols > 0) {
        next.resize(layout.ptyCols, layout.ptyRows);
      }
      next.setActive(focusPty);
    }
    if (focusPty) {
      this.focus = "pty";
    }
    this.renderer.invalidate();
    this.scheduleRender();
  }

  private resizeSidebarBy(delta: number): void {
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
    this.scheduleStateSave();
  }

  private markSessionRead(sessionId: string, triggerRender = true): void {
    const now = Date.now();
    this.uiState.readTimes[sessionId] = now;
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
    this.scheduleStateSave();
    if (triggerRender) {
      this.scheduleRender();
    }
  }

  private scheduleStateSave(): void {
    if (this.stateSaveTimer) return;
    this.stateSaveTimer = setTimeout(() => {
      this.stateSaveTimer = null;
      saveUiState(this.opts.statePath, this.uiState);
    }, 400);
  }

  private stopSelectedPty(): void {
    const item = this.items[this.selectedIndex];
    const targetId = item?.session?.id ?? this.activeSessionId;
    if (!targetId) return;
    const pty = this.livePtys.get(targetId);
    if (!pty) {
      this.flashStatus("Session has no running PTY");
      return;
    }
    pty.dispose();
    this.livePtys.delete(targetId);
    if (this.activeSessionId === targetId) {
      this.activeSessionId = null;
      if (this.focus === "pty") {
        this.focus = "sidebar";
      }
      if (this.layoutMode === "pty-only") {
        this.layoutMode = "split";
      }
    }
    // Remove temp session entry if stopped
    this.tempSessions = this.tempSessions.filter((s) => s.id !== targetId);
    this.rebuildItems();
    this.renderer.invalidate();
    this.flashStatus("Stopped session PTY");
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
    const keepId = this.items[this.selectedIndex]?.session?.id;
    this.catalog = loadSessionCatalog({
      agyDataDir: this.opts.agyDataDir,
      cwdMapPath: this.opts.cwdMapPath,
      readTimes: this.uiState.readTimes,
      includeSubagents: this.showAll,
    });
    this.rebuildItems(keepId);
    this.scheduleRender();
  }

  private rebuildItems(keepSessionId?: string): void {
    const merged = [...this.tempSessions, ...this.catalog];
    const filtered = filterSessions(merged, this.filterQuery);
    this.items = buildSidebarItems(filtered, this.groupMode, this.collapsedGroups);

    if (keepSessionId) {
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

  private getActivePty(): PtySession | null {
    if (!this.activeSessionId) return null;
    return this.livePtys.get(this.activeSessionId) ?? null;
  }

  private flashStatus(msg: string): void {
    this.statusMessage = msg;
    if (this.statusClearTimer) clearTimeout(this.statusClearTimer);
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
        livePtys: this.livePtys,
        filterQuery: this.filterQuery,
        showAll: this.showAll,
        skipPermissions: this.opts.agyArgs.includes("--dangerously-skip-permissions"),
        draggingDivider: this.draggingDivider,
        statusMessage: this.statusMessage,
        spinnerFrame: this.spinnerFrame,
        newSessionWorkspaces: this.filteredWorkspaces,
        newSessionIndex: this.newSessionIndex,
        newSessionQuery: this.newSessionQuery,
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

    // Disable mouse, bracketed paste, show cursor, leave alternate screen
    process.stdout.write("\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[0m\x1b[?1049l");
  }

  quit(): void {
    if (!this.running) return;
    this.running = false;
    if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    if (this.statusClearTimer) clearTimeout(this.statusClearTimer);
    if (this.stateSaveTimer) {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = null;
    }
    if (this.activeSessionId && this.focus === "pty") {
      this.uiState.readTimes[this.activeSessionId] = Date.now();
    }
    saveUiState(this.opts.statePath, this.uiState);

    for (const pty of this.livePtys.values()) {
      pty.dispose();
    }
    this.livePtys.clear();
    this.cleanupTerminal();
    process.stdin.pause();
    this.resolveExit?.();
  }
}
