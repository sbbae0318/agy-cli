import {
  formatLocalTimestamp,
  formatRelativeAge,
  isDbStatusRunning,
  isSessionRunning,
  isSessionWaiting,
  mergeBlockedKinds,
} from "./store.ts";
import {
  MIN_SPLIT_COLS,
  NARROW_BREAKPOINT_COLS,
  PORTRAIT_MAX_COLS,
  type BlockedKind,
  type FocusTarget,
  type GroupMode,
  type LayoutMode,
  type PtyRenderView,
  type PtyRunState,
  type SessionRecord,
  type SidebarItem,
  type ViewMode,
} from "./types.ts";
import {
  displayWidth,
  padLeftDisplay,
  padRightDisplay,
  stripAnsi,
  truncateDisplay,
} from "./unicode.ts";
import type { PickerCandidate } from "./workspace-picker.ts";

// ANSI helpers (24-bit TrueColor, GitHub-Dark / Tokyo-Night inspired)
const RST = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";

const FG_TEXT = "\x1b[38;2;230;237;243m";
const FG_MUTED = "\x1b[38;2;125;133;144m";
const FG_DIM = "\x1b[38;2;88;96;105m";
const FG_CYAN = "\x1b[38;2;88;166;255m";
const FG_GREEN = "\x1b[38;2;63;185;80m";
const FG_YELLOW = "\x1b[38;2;210;153;34m";
const FG_GOLD = "\x1b[38;2;240;198;64m";
const FG_RED = "\x1b[38;2;248;81;73m";
const FG_MAGENTA = "\x1b[38;2;247;120;186m";
const FG_PURPLE = "\x1b[38;2;188;140;255m";
const FG_WHITE = "\x1b[38;2;255;255;255m";

const BG_HEADER = "\x1b[48;2;22;27;34m";
const BG_SEL_FOCUS = "\x1b[48;2;31;58;95m";
const BG_SEL_BLUR = "\x1b[48;2;33;38;45m";
const BG_FOOTER = "\x1b[48;2;22;27;34m";
const BG_MODAL = "\x1b[48;2;28;33;40m";
const BG_INPUT = "\x1b[48;2;18;23;30m";

export interface LayoutMetrics {
  cols: number;
  rows: number;
  mode: LayoutMode;
  /** True when terminal dimensions themselves are compact / phone / portrait */
  isNarrow: boolean;
  /** True when currently operating in Full Screen Mode (fullscreen AGY CC <-> fullscreen Session only) */
  isFullscreen: boolean;
  /** True when terminal is wide enough (>= MIN_SPLIT_COLS) to enter Split Screen Mode */
  canSplit: boolean;
  sidebarCols: number;
  dividerCol: number; // -1 if no divider
  ptyX: number; // 0-based x origin of right pane
  ptyY: number; // 0-based y origin of right pane (0 = top row)
  ptyCols: number;
  ptyRows: number;
  sidebarBodyRows: number;
}

export interface ViewModeState {
  /** Persisted user preference: "split" or "fullscreen" */
  viewMode: ViewMode;
  /** In-session override allowing split on compact-but-splittable viewports (>= MIN_SPLIT_COLS) */
  forceSplitOnCompact: boolean;
}

/**
 * Detect mobile / phone / portrait / compact terminals that default to
 * Full Screen Mode (AGY CC list OR active AGY PTY, never cramped side-by-side split).
 *
 * Since terminal cells are roughly 2× taller than wide:
 * - `cols < 100` covers phones in portrait (even with soft keyboard open) and narrow panes.
 * - `cols <= 116 && cols < rows * 2` covers high-DPI portrait phones with small fonts (e.g. 104×68).
 */
export function isFullscreenOnlyViewport(cols: number, rows: number): boolean {
  const safeCols = Math.max(30, cols);
  const safeRows = Math.max(10, rows);
  if (safeCols < NARROW_BREAKPOINT_COLS) return true;
  if (safeCols <= PORTRAIT_MAX_COLS && safeCols < safeRows * 2) return true;
  return false;
}

/**
 * Resolve the effective mode ("fullscreen" vs "split") from terminal dimensions and user ViewModeState.
 */
export function resolveEffectiveViewMode(
  cols: number,
  rows: number,
  state: ViewModeState
): { effectiveMode: ViewMode; isCompactViewport: boolean; canSplit: boolean } {
  const safeCols = Math.max(30, cols);
  const safeRows = Math.max(10, rows);
  const isCompactViewport = isFullscreenOnlyViewport(safeCols, safeRows);
  const canSplit = safeCols >= MIN_SPLIT_COLS;

  if (!canSplit) {
    return { effectiveMode: "fullscreen", isCompactViewport, canSplit };
  }
  if (isCompactViewport) {
    return {
      effectiveMode: state.forceSplitOnCompact ? "split" : "fullscreen",
      isCompactViewport,
      canSplit,
    };
  }
  return {
    effectiveMode: state.viewMode === "fullscreen" ? "fullscreen" : "split",
    isCompactViewport,
    canSplit,
  };
}

/**
 * Pure state-changing transition function to set Full Screen Mode or Split Screen Mode.
 */
export function setViewModeState(
  cols: number,
  rows: number,
  current: ViewModeState,
  target: ViewMode
): {
  next: ViewModeState;
  effectiveMode: ViewMode;
  changed: boolean;
  shouldPersist: boolean;
  reason?: string;
} {
  const before = resolveEffectiveViewMode(cols, rows, current);
  if (target === "split" && !before.canSplit) {
    return {
      next: current,
      effectiveMode: "fullscreen",
      changed: false,
      shouldPersist: false,
      reason: `Terminal too narrow for Split mode (min ${MIN_SPLIT_COLS} cols)`,
    };
  }

  let next: ViewModeState;
  let shouldPersist = false;
  if (before.isCompactViewport) {
    // On compact/phone viewports, toggle an in-session override without clobbering desktop preference
    next = {
      viewMode: current.viewMode,
      forceSplitOnCompact: target === "split",
    };
  } else {
    next = {
      viewMode: target,
      forceSplitOnCompact: false,
    };
    shouldPersist = true;
  }

  const after = resolveEffectiveViewMode(cols, rows, next);
  return {
    next,
    effectiveMode: after.effectiveMode,
    changed: after.effectiveMode !== before.effectiveMode,
    shouldPersist,
  };
}

/**
 * Pure state-changing function to swap between Full Screen Mode and Split Screen Mode.
 */
export function toggleViewModeState(
  cols: number,
  rows: number,
  current: ViewModeState
): {
  next: ViewModeState;
  effectiveMode: ViewMode;
  changed: boolean;
  shouldPersist: boolean;
  reason?: string;
} {
  const { effectiveMode } = resolveEffectiveViewMode(cols, rows, current);
  const target: ViewMode = effectiveMode === "fullscreen" ? "split" : "fullscreen";
  return setViewModeState(cols, rows, current, target);
}

export function computeLayout(
  cols: number,
  rows: number,
  requestedMode: LayoutMode,
  preferredSidebarWidth: number,
  focus: FocusTarget = "sidebar",
  viewMode: "auto" | ViewMode = "auto"
): LayoutMetrics {
  const safeCols = Math.max(30, cols);
  const safeRows = Math.max(10, rows);
  const bodyRows = safeRows - 1; // Reserve bottom row for status/hint bar
  const isNarrow = isFullscreenOnlyViewport(safeCols, safeRows);
  const canSplit = safeCols >= MIN_SPLIT_COLS;

  // Determine whether Full Screen Mode is active:
  // - "fullscreen": always fullscreen-only (AGY CC <-> active Session) on ANY screen size
  // - "split": split screen unless terminal is physically too narrow (< MIN_SPLIT_COLS)
  // - "auto" (default): automatic fullscreen on phone/portrait/compact viewports
  const isFullscreen =
    viewMode === "fullscreen"
      ? true
      : viewMode === "split"
        ? !canSplit
        : isNarrow;

  // In Full Screen Mode, ALWAYS render strictly fullscreen based on active focus
  // (never side-by-side split, never desynced from focus):
  // - focus === "pty" -> fullscreen active AGY session (`pty-only`)
  // - sidebar / filter / new-session / help -> fullscreen AGY CC (`list-only`)
  let mode = requestedMode;
  if (isFullscreen) {
    mode = focus === "pty" ? "pty-only" : "list-only";
  }

  if (mode === "list-only") {
    return {
      cols: safeCols,
      rows: safeRows,
      mode,
      isNarrow,
      isFullscreen,
      canSplit,
      sidebarCols: safeCols,
      dividerCol: -1,
      ptyX: safeCols,
      ptyY: 0,
      ptyCols: 0,
      ptyRows: bodyRows,
      sidebarBodyRows: Math.max(1, bodyRows - 2), // header + subheader
    };
  }

  if (mode === "pty-only") {
    return {
      cols: safeCols,
      rows: safeRows,
      mode,
      isNarrow,
      isFullscreen,
      canSplit,
      sidebarCols: 0,
      dividerCol: -1,
      ptyX: 0,
      ptyY: 0,
      ptyCols: safeCols,
      ptyRows: bodyRows,
      sidebarBodyRows: Math.max(1, bodyRows - 2),
    };
  }

  // Split mode — allow generous sidebar width up to 75% while keeping >= 22 cols for right PTY
  const maxSidebar = Math.max(28, Math.min(safeCols - 22, Math.floor(safeCols * 0.75)));
  const sidebarCols = Math.max(28, Math.min(preferredSidebarWidth, maxSidebar));
  const dividerCol = sidebarCols;
  const ptyX = sidebarCols + 1;
  const ptyCols = Math.max(20, safeCols - ptyX);

  return {
    cols: safeCols,
    rows: safeRows,
    mode,
    isNarrow,
    isFullscreen,
    canSplit,
    sidebarCols,
    dividerCol,
    ptyX,
    ptyY: 0,
    ptyCols,
    ptyRows: bodyRows,
    sidebarBodyRows: Math.max(1, bodyRows - 2),
  };
}

export interface ModalMetrics {
  originX: number; // 0-based x origin of modal pane
  width: number;
  height: number;
  padX: number;
  inputRow: number; // 0-based row of path input bar
  listStartRow: number; // 0-based row where candidate list begins
  listVisibleRows: number;
}

export function computeModalMetrics(layout: LayoutMetrics): ModalMetrics {
  const inRight = layout.ptyCols > 0;
  const originX = inRight ? layout.ptyX : 0;
  const width = inRight ? layout.ptyCols : layout.sidebarCols;
  const height = layout.ptyRows;
  const padX = width >= 36 ? 2 : 1;
  const inputRow = 2;
  const listStartRow = 5;
  const listVisibleRows = Math.max(1, height - listStartRow - 1);
  return {
    originX,
    width,
    height,
    padX,
    inputRow,
    listStartRow,
    listVisibleRows,
  };
}

export interface RenderState {
  layout: LayoutMetrics;
  focus: FocusTarget;
  groupMode: GroupMode;
  items: SidebarItem[];
  selectedIndex: number;
  scrollTop: number;
  activeSessionId: string | null;
  activePty: PtyRenderView | null;
  livePtys: Map<string, PtyRenderView>;
  filterQuery: string;
  showAll: boolean;
  showArchived: boolean;
  archivedCount: number;
  showStarredOnly?: boolean;
  starredCount?: number;
  skipPermissions: boolean;
  daemonConnected?: boolean;
  draggingDivider: boolean;
  statusMessage: string;
  spinnerFrame: number;
  /** New session workspace/path picker overlay */
  newSessionCandidates: PickerCandidate[];
  newSessionIndex: number;
  newSessionScrollTop: number;
  newSessionQuery: string;
  newSessionCursor: number;
  newSessionStatusHint: string;
  /** Scroll offset for interactive Help overlay */
  helpScrollTop?: number;
  /** True while waiting for the follow-up key after Ctrl+X leader prefix */
  leaderActive?: boolean;
  /** True while PTY scroll-repeat mode (Ctrl+X -> u/d) is active */
  ptyScrollMode?: boolean;
}

const SPINNER = ["◐", "◓", "◑", "◒"];

export function hasUnreadReply(
  session: SessionRecord,
  isFocusedPty: boolean
): boolean {
  if (isFocusedPty) return false;
  if (session.markedUnread) return true;
  if (session.lastReplyAtMs <= 0) return false;
  if (session.lastReadAtMs <= 0) return false;
  return session.lastReplyAtMs > session.lastReadAtMs + 3000;
}

export function effectiveSessionState(
  session: SessionRecord,
  pty: PtyRenderView | undefined,
  isFocusedPty = false
): { state: PtyRunState; blockedKind: BlockedKind; unread: boolean } {
  const unreadReply = hasUnreadReply(session, isFocusedPty);
  const dbBlocked = isSessionWaiting(session);
  const dbRunning = isSessionRunning(session);
  const dbKind: BlockedKind = session.waitingKind || (dbBlocked ? "other" : "");

  if (pty) {
    let st = pty.runState;
    let blockedKind: BlockedKind = st === "blocked" ? pty.blockedKind || "other" : "";

    const staleDbRunning =
      Boolean(pty.bridgeConfirmedIdle) &&
      (session.activeSubagentCount ?? 0) === 0 &&
      (session.waitingSubagentCount ?? 0) === 0 &&
      (pty.bridgeUpdatedAtMs ?? 0) > session.updatedAtMs + 2000;

    const oscSupersedesDbBlocked =
      Boolean(pty.hasOsc7501) &&
      st !== "blocked" &&
      (session.waitingSubagentCount ?? 0) === 0 &&
      (pty.osc7501ClearedBlockedAtMs ?? 0) > session.updatedAtMs;

    if (st === "blocked") {
      // Enrich generic bridge/OSC blocked with specific DB waiting kind (e.g. "question")
      blockedKind = mergeBlockedKinds(pty.blockedKind, dbKind) || "other";
    } else if (
      (st === "idle" || st === "done" || st === "working" || st === "starting") &&
      dbBlocked &&
      !oscSupersedesDbBlocked
    ) {
      // DB raw_summary.waiting_steps catches active ask_question / approval prompts
      // even when status stays CASCADE_RUN_STATUS_RUNNING or PTY lacks OSC 7501.
      st = "blocked";
      blockedKind = dbKind || "other";
    } else if ((st === "idle" || st === "done") && dbRunning && !staleDbRunning) {
      // Upgrade idle/done -> working whenever the session itself, a background task
      // (`not_fully_idle`), or any descendant subagent is actively running in AGY DB,
      // unless a fresher live PTY bridge explicitly confirms idle with zero tasks/subagents.
      st = "working";
    }

    return {
      state: st,
      blockedKind: st === "blocked" ? blockedKind : "",
      unread: pty.unread || unreadReply,
    };
  }
  if (dbBlocked) {
    return { state: "blocked", blockedKind: dbKind || "other", unread: unreadReply };
  }
  if (dbRunning) {
    return { state: "working", blockedKind: "", unread: unreadReply };
  }
  return { state: "detached", blockedKind: "", unread: unreadReply };
}

export function renderStatusGlyph(
  state: PtyRunState,
  unread: boolean,
  spinnerFrame: number,
  blockedKind: BlockedKind = ""
): { text: string; ansi: string } {
  switch (state) {
    case "blocked":
      if (blockedKind === "question") {
        return { text: "?", ansi: `${BOLD}${FG_MAGENTA}?${RST}` };
      }
      return { text: "!", ansi: `${BOLD}${FG_RED}!${RST}` };
    case "working":
    case "starting": {
      const ch = SPINNER[spinnerFrame % SPINNER.length]!;
      return { text: ch, ansi: `${FG_YELLOW}${ch}${RST}` };
    }
    case "error":
      return { text: "✕", ansi: `${BOLD}${FG_RED}✕${RST}` };
    case "exited":
      return { text: "○", ansi: `${FG_DIM}○${RST}` };
    case "done":
      return { text: "★", ansi: `${FG_CYAN}★${RST}` };
    case "idle":
      if (unread) return { text: "★", ansi: `${FG_CYAN}★${RST}` };
      return { text: "●", ansi: `${FG_GREEN}●${RST}` };
    case "detached":
    default:
      if (unread) return { text: "•", ansi: `${FG_CYAN}•${RST}` };
      return { text: "·", ansi: `${FG_DIM}·${RST}` };
  }
}

/**
 * Render a single row from a `PtyRenderView` (either local `@xterm/headless`
 * or streamed from the `agy-cc` background daemon).
 */
export function renderXtermRow(
  pty: PtyRenderView,
  rowIndex: number,
  width: number
): string {
  return pty.renderRow(rowIndex, width);
}

function buildSidebarLines(state: RenderState): string[] {
  const { layout, focus, groupMode, items, selectedIndex, scrollTop } = state;
  const w = layout.sidebarCols;
  const totalRows = layout.ptyRows;
  const lines: string[] = [];

  // Collect the exact set of sessions represented in this sidebar view
  // (visible session rows + sessions inside collapsed project groups).
  // Never count orphaned/deleted, hidden-from-view, or filtered-out PTYs so the
  // top summary badges ALWAYS match the list below 1-to-1.
  const viewSessions: SessionRecord[] = [];
  const countedIds = new Set<string>();
  const pushViewSession = (s: SessionRecord) => {
    if (countedIds.has(s.id)) return;
    countedIds.add(s.id);
    viewSessions.push(s);
  };
  for (const item of items) {
    if (item.kind === "session" && item.session) {
      pushViewSession(item.session);
    } else if (item.kind === "group-header" && item.collapsed && item.groupSessions) {
      for (const s of item.groupSessions) {
        pushViewSession(s);
      }
    }
  }

  let liveCount = 0;
  let workingCount = 0;
  let questionCount = 0;
  let approvalBlockedCount = 0;
  for (const s of viewSessions) {
    const pty = state.livePtys.get(s.id);
    if (pty?.isRunning()) liveCount++;
    const eff = effectiveSessionState(s, pty, false);
    if (eff.state === "working" || eff.state === "starting") workingCount++;
    if (eff.state === "blocked") {
      if (eff.blockedKind === "question") questionCount++;
      else approvalBlockedCount++;
    }
  }

  // Row 0: Sidebar Header (with clickable [+] new-session button on the right)
  const focusDot =
    focus === "sidebar" || focus === "filter"
      ? state.showArchived
        ? `${FG_YELLOW}◆`
        : state.showStarredOnly
          ? `${FG_GOLD}◆`
          : `${FG_CYAN}◆`
      : `${FG_DIM}◇`;
  const modeBadge = state.showArchived
    ? "HID"
    : state.showStarredOnly
      ? "STR"
      : groupMode === "grouped"
        ? "GRP"
        : "FLT";
  const statTokens: Array<{ plain: string; ansi: string }> = [];
  if (approvalBlockedCount > 0) {
    statTokens.push({ plain: `!${approvalBlockedCount}`, ansi: `${FG_RED}!${approvalBlockedCount}` });
  }
  if (questionCount > 0) {
    statTokens.push({ plain: `?${questionCount}`, ansi: `${FG_MAGENTA}?${questionCount}` });
  }
  if (workingCount > 0 && (w >= 40 || statTokens.length === 0)) {
    statTokens.push({ plain: `◐${workingCount}`, ansi: `${FG_YELLOW}◐${workingCount}` });
  }
  const liveColor = liveCount > 0 ? FG_GREEN : FG_MUTED;
  statTokens.push({ plain: `●${liveCount}`, ansi: `${liveColor}●${liveCount}` });

  const rightStatsPlain = statTokens.map((t) => t.plain).join(" ");
  const rightStatsAnsi = statTokens.map((t) => t.ansi).join(" ");
  const headerLeft = ` AGY CC [${modeBadge}]`;
  // Width budget: focusDot(1) + headerLeft + rightStatsPlain + " "(1) + "[+]"(3) + " "(1) = w
  const leftBudget = Math.max(4, w - displayWidth(rightStatsPlain) - 6);
  const headerLeftTrim = padRightDisplay(headerLeft, leftBudget);
  const headerTitleColor = state.showArchived
    ? FG_YELLOW
    : state.showStarredOnly
      ? FG_GOLD
      : FG_WHITE;
  const newBtnAnsi =
    focus === "new-session"
      ? `${BG_SEL_FOCUS}${FG_WHITE}[+]${BG_HEADER}`
      : `${FG_CYAN}[+]`;
  lines.push(
    `${BG_HEADER}${BOLD}${focusDot}${headerTitleColor}${headerLeftTrim}${rightStatsAnsi} ${newBtnAnsi} ${RST}`
  );

  // Row 1: Filter bar or column header
  const compactMeta = w < 38;
  const folderColW = w >= 50 ? 14 : w >= 42 ? 11 : w >= 36 ? 9 : 7;
  // Right metadata:
  // - full:    " " + glyph(1) + " " + REP(3) + " " + RD(3) = 10 cells
  // - compact: " " + glyph(1) + " " + REP(3)               = 6 cells (for very narrow mobile)
  const rightMetaW = compactMeta ? 6 : 10;

  if (focus === "filter" || state.filterQuery) {
    const prefix = focus === "filter" ? " / " : " filter: ";
    const content = padRightDisplay(`${prefix}${state.filterQuery}`, w);
    const barColor = focus === "filter" ? `${BG_SEL_FOCUS}${FG_WHITE}` : `${BG_HEADER}${FG_CYAN}`;
    lines.push(`${barColor}${content}${RST}`);
  } else if (groupMode === "flat") {
    const sessCount = items.filter((i) => i.kind === "session").length;
    const titleColW = Math.max(4, w - 2 - folderColW - 3 - rightMetaW);
    const sessionHdr = state.showArchived
      ? `HIDDEN (${sessCount})`
      : state.showStarredOnly
        ? `★ STARRED (${sessCount})`
        : "SESSION";
    const metaHdr = compactMeta
      ? `   ${padLeftDisplay("REP", 3)}`
      : `   ${padLeftDisplay("REP", 3)} ${padLeftDisplay("RD", 3)}`;
    const hdr =
      "  " +
      padRightDisplay("PROJECT", folderColW) +
      " | " +
      padRightDisplay(sessionHdr, titleColW) +
      metaHdr;
    const colHdrColor = state.showArchived
      ? FG_YELLOW
      : state.showStarredOnly
        ? FG_GOLD
        : FG_DIM;
    lines.push(`${colHdrColor}${padRightDisplay(hdr, w)}${RST}`);
  } else {
    const sessCount = viewSessions.length;
    const leftHdr = state.showArchived
      ? `  HIDDEN (${sessCount})`
      : state.showStarredOnly
        ? `  ★ STARRED (${sessCount})`
        : `  PROJECTS (${sessCount})`;
    const rightHdr = compactMeta
      ? `   ${padLeftDisplay("REP", 3)}`
      : `   ${padLeftDisplay("REP", 3)} ${padLeftDisplay("RD", 3)}`;
    const leftW = Math.max(4, w - rightMetaW);
    const colHdrColor = state.showArchived
      ? FG_YELLOW
      : state.showStarredOnly
        ? FG_GOLD
        : FG_DIM;
    lines.push(`${colHdrColor}${padRightDisplay(leftHdr, leftW)}${rightHdr}${RST}`);
  }

  // Body rows
  const bodyRows = totalRows - 2;
  const nowMs = Date.now();

  for (let rowIdx = 0; rowIdx < bodyRows; rowIdx++) {
    const idx = scrollTop + rowIdx;
    if (idx >= items.length) {
      if (rowIdx === 0 && items.length === 0) {
        const emptyMsg = state.showArchived
          ? "  No hidden sessions (h or Esc to return)"
          : state.showStarredOnly
            ? "  No starred sessions (s to star · S/Esc back)"
            : state.filterQuery
              ? "  No matches (Esc to clear filter)"
              : "  No sessions (press n to start new)";
        lines.push(`${FG_MUTED}${padRightDisplay(emptyMsg, w)}${RST}`);
      } else {
        lines.push(" ".repeat(w));
      }
      continue;
    }

    const item = items[idx]!;
    const isSel = idx === selectedIndex;
    const selBg = isSel ? (focus === "sidebar" ? BG_SEL_FOCUS : BG_SEL_BLUR) : "";

    if (item.kind === "group-header") {
      const arrow = item.collapsed ? "▸" : "▾";
      const label = ` ${arrow} ${item.groupName ?? "~"} (${item.groupCount ?? 0})`;
      if (item.collapsed && item.groupSessions && item.groupSessions.length > 0) {
        let gApproval = 0;
        let gQuestion = 0;
        let gWorking = 0;
        let gLive = 0;
        for (const gs of item.groupSessions) {
          const gp = state.livePtys.get(gs.id);
          if (gp?.isRunning()) gLive++;
          const ge = effectiveSessionState(gs, gp, false);
          if (ge.state === "blocked") {
            if (ge.blockedKind === "question") gQuestion++;
            else gApproval++;
          } else if (ge.state === "working" || ge.state === "starting") {
            gWorking++;
          }
        }
        const gTokens: Array<{ plain: string; ansi: string }> = [];
        if (gApproval > 0) gTokens.push({ plain: `!${gApproval}`, ansi: `${FG_RED}!${gApproval}` });
        if (gQuestion > 0) gTokens.push({ plain: `?${gQuestion}`, ansi: `${FG_MAGENTA}?${gQuestion}` });
        if (gWorking > 0) gTokens.push({ plain: `◐${gWorking}`, ansi: `${FG_YELLOW}◐${gWorking}` });
        if (gLive > 0 && (gTokens.length === 0 || w >= 38)) {
          gTokens.push({ plain: `●${gLive}`, ansi: `${FG_GREEN}●${gLive}` });
        }
        if (gTokens.length > 0) {
          const badgePlain = ` ${gTokens.map((t) => t.plain).join(" ")} `;
          const badgeAnsi = ` ${gTokens.map((t) => t.ansi).join(" ")} `;
          const badgeW = displayWidth(badgePlain);
          const leftW = Math.max(4, w - badgeW);
          const leftStr = padRightDisplay(label, leftW);
          lines.push(`${selBg}${BOLD}${FG_PURPLE}${leftStr}${badgeAnsi}${RST}`);
          continue;
        }
      }
      const padded = padRightDisplay(label, w);
      lines.push(`${selBg}${BOLD}${FG_PURPLE}${padded}${RST}`);
      continue;
    }

    const session = item.session!;
    const pty = state.livePtys.get(session.id);
    const isActive = state.activeSessionId === session.id;
    const isFocusedPty = isActive && focus === "pty";
    const {
      state: effState,
      blockedKind,
      unread,
    } = effectiveSessionState(session, pty, isFocusedPty);
    const glyph = renderStatusGlyph(effState, unread, state.spinnerFrame, blockedKind);

    // Reply time comes strictly from actual conversation replies (NEVER bumped by viewing!)
    const repAge = formatRelativeAge(session.lastReplyAtMs, nowMs);
    const rdAge = formatRelativeAge(session.lastReadAtMs, nowMs);
    const repStr = padLeftDisplay(repAge, 3);
    const rdStr = padLeftDisplay(rdAge, 3);

    const markerAnsi = isActive ? `${BOLD}${FG_CYAN}*${RST}` : " ";
    const displayTitle =
      session.isNewTemp && pty?.liveTitle ? pty.liveTitle : session.title;

    const repColor =
      effState === "blocked"
        ? blockedKind === "question"
          ? `${BOLD}${FG_MAGENTA}`
          : `${BOLD}${FG_RED}`
        : effState === "working"
          ? FG_YELLOW
          : unread
            ? `${BOLD}${FG_CYAN}`
            : FG_MUTED;
    const rdColor = isActive && rdAge === "now" ? FG_GREEN : FG_DIM;

    const metaSuffix = compactMeta
      ? `${glyph.ansi}${selBg} ${repColor}${repStr}${RST}`
      : `${glyph.ansi}${selBg} ${repColor}${repStr}${RST}${selBg} ${rdColor}${rdStr}${RST}`;

    const starW = session.starred ? 2 : 0;
    const starPrefixAnsi = session.starred ? `${BOLD}${FG_GOLD}★${RST}${selBg} ` : "";

    if (groupMode === "flat") {
      // Exact aligned layout: `* <folder> | [★ ]<title> <glyph> <REP> [RD]`
      const titleW = Math.max(4, w - 2 - folderColW - 3 - rightMetaW);
      const folderStr = padRightDisplay(session.folder, folderColW, ".");
      const titleStr = padRightDisplay(displayTitle, Math.max(1, titleW - starW));

      const folderColor = isActive ? `${BOLD}${FG_CYAN}` : isSel ? FG_WHITE : FG_MUTED;
      const titleColor = isActive || isSel ? `${BOLD}${FG_WHITE}` : FG_TEXT;
      const sepColor = FG_DIM;

      lines.push(
        `${selBg}${markerAnsi}${selBg} ${folderColor}${folderStr}${sepColor} | ${starPrefixAnsi}${titleColor}${titleStr} ${metaSuffix}`
      );
    } else {
      // Grouped indented row: ` * [★ ]<title> <glyph> <REP> [RD]`
      const titleW = Math.max(4, w - 3 - rightMetaW);
      const titleStr = padRightDisplay(displayTitle, Math.max(1, titleW - starW));
      const titleColor = isActive || isSel ? `${BOLD}${FG_WHITE}` : FG_TEXT;
      lines.push(
        `${selBg} ${markerAnsi}${selBg} ${starPrefixAnsi}${titleColor}${titleStr} ${metaSuffix}`
      );
    }
  }

  return lines;
}

function buildRightWelcomeLines(state: RenderState): string[] {
  const { layout, items, selectedIndex } = state;
  const w = layout.ptyCols;
  const h = layout.ptyRows;
  const lines: string[] = Array.from({ length: h }, () => " ".repeat(w));
  if (w <= 0) return lines;

  const sel = items[selectedIndex]?.session;
  const card: string[] = [
    `${BOLD}${FG_CYAN}AGY Command Center${RST}`,
    `${FG_MUTED}PTY-embedded multi-session workspace (no tmux required)${RST}`,
    "",
  ];

  if (sel) {
    const selPty = state.livePtys.get(sel.id);
    const selEff = effectiveSessionState(sel, selPty, false);
    const subOnlyWaiting =
      (sel.waitingSubagentCount ?? 0) > 0 &&
      (sel.waitingStepCount ?? 0) <= (sel.waitingSubagentCount ?? 0);
    const statusLabel =
      selEff.state === "blocked"
        ? selEff.blockedKind === "question"
          ? subOnlyWaiting
            ? `${BOLD}${FG_MAGENTA}Waiting for answer (subagent question)${RST}`
            : `${BOLD}${FG_MAGENTA}Waiting for answer (question)${RST}`
          : selEff.blockedKind === "auth"
            ? `${BOLD}${FG_RED}Needs sign-in / auth${RST}`
            : selEff.blockedKind === "permission"
              ? subOnlyWaiting
                ? `${BOLD}${FG_RED}Needs approval (subagent permission)${RST}`
                : `${BOLD}${FG_RED}Needs approval (permission)${RST}`
              : `${BOLD}${FG_RED}Needs attention${RST}`
        : selEff.state === "working"
          ? sel.activeSubagentCount > 0 && !isDbStatusRunning(sel.dbStatus)
            ? `${FG_YELLOW}Working (${sel.activeSubagentCount} subagent${sel.activeSubagentCount === 1 ? "" : "s"} running)${RST}`
            : sel.activeSubagentCount > 0
              ? `${FG_YELLOW}Working (+${sel.activeSubagentCount} subagent${sel.activeSubagentCount === 1 ? "" : "s"})${RST}`
              : sel.notFullyIdle && !isDbStatusRunning(sel.dbStatus)
                ? `${FG_YELLOW}Working (background task / subagent active)${RST}`
                : `${FG_YELLOW}Working${RST}`
          : selEff.state === "idle"
            ? `${FG_GREEN}Live (idle)${RST}`
            : `${FG_DIM}Idle (detached)${RST}`;
    card.push(`${FG_DIM}Selected Session${RST}`);
    card.push(`${FG_MUTED}Project : ${FG_CYAN}${truncateDisplay(sel.folder, w - 16)}${RST}`);
    const titlePrefix = sel.starred ? `${BOLD}${FG_GOLD}★ ${RST}` : "";
    card.push(
      `${FG_MUTED}Title   : ${titlePrefix}${BOLD}${FG_WHITE}${truncateDisplay(sel.title, w - 16 - (sel.starred ? 2 : 0))}${RST}`
    );
    card.push(`${FG_MUTED}Status  : ${statusLabel}`);
    if (selPty && typeof selPty.contextPct === "number") {
      const pct = selPty.contextPct;
      const ctxCol = pct >= 85 ? `${BOLD}${FG_RED}` : pct >= 70 ? FG_YELLOW : FG_CYAN;
      const est = selPty.contextEstimated ? "~" : "";
      card.push(`${FG_MUTED}Context : ${ctxCol}${est}${pct}%${RST}`);
    }
    card.push(`${FG_MUTED}Path    : ${FG_TEXT}${truncateDisplay(sel.cwd || "(unknown)", w - 16)}${RST}`);
    card.push(
      `${FG_MUTED}Reply   : ${FG_CYAN}${formatLocalTimestamp(sel.lastReplyAtMs)} (${formatRelativeAge(sel.lastReplyAtMs)})${RST}`
    );
    card.push(
      `${FG_MUTED}Read    : ${FG_TEXT}${formatLocalTimestamp(sel.lastReadAtMs)} (${formatRelativeAge(sel.lastReadAtMs)})${RST}`
    );
    card.push(`${FG_MUTED}ID      : ${FG_DIM}${sel.id}${RST}`);
    if (sel.preview && sel.preview !== sel.title) {
      card.push(`${FG_MUTED}Preview : ${FG_DIM}${truncateDisplay(sel.preview, w - 16)}${RST}`);
    }
    card.push("");
  }

  card.push(`${FG_GREEN}Enter${RST} / ${FG_GREEN}Tab${RST}    Attach & focus live agy session`);
  card.push(`${FG_CYAN}Ctrl+G${RST}         Toggle focus between AGY CC ↔ Session (${FG_CYAN}Alt+←→${RST})`);
  card.push(`${FG_CYAN}Ctrl+P / N${RST}     Quick-switch prev/next session (${FG_CYAN}Alt+↑↓${RST})`);
  card.push(`${FG_CYAN}Ctrl+T${RST} / ${FG_CYAN}n${RST}     New session in any project or directory`);
  card.push(`${FG_CYAN}g${RST} / ${FG_CYAN}K J${RST}        Group by project (fixed order; ${FG_CYAN}K/J${RST} reorders)`);
  card.push(`${FG_GOLD}s${RST} / ${FG_GOLD}S${RST}          Star/important session (pins to top) · Filter starred only`);
  card.push(`${FG_CYAN}Z${RST} / ${FG_CYAN}u${RST} / ${FG_CYAN}h${RST}      Hide/Archive session (${FG_CYAN}Shift+z${RST}) · Undo · View hidden`);
  card.push(`${FG_CYAN}Ctrl+F${RST} / ${FG_CYAN}f${RST}     Swap Full Screen Mode ↔ Split Screen Mode`);
  card.push(`${FG_CYAN}- = 0${RST}          Resize/reset sidebar in Split mode (or drag │ divider)`);
  card.push(`${FG_MAGENTA}?${RST} / ${FG_CYAN}Ctrl+X h${RST}   Help — status icons & all keybindings (${FG_CYAN}Ctrl+X${RST} leader)`);

  const startY = Math.max(1, Math.floor((h - card.length) / 2));
  const padX = Math.max(2, Math.min(6, Math.floor((w - 58) / 2)));
  const indent = " ".repeat(padX);

  for (let i = 0; i < card.length; i++) {
    const y = startY + i;
    if (y >= h) break;
    const raw = card[i]!;
    const visW = displayWidth(stripAnsi(raw));
    if (padX + visW > w) {
      lines[y] = `${indent}${padRightDisplay(stripAnsi(raw), Math.max(0, w - padX))}${RST}`;
    } else {
      const trail = Math.max(0, w - padX - visW);
      lines[y] = `${indent}${raw}${" ".repeat(trail)}${RST}`;
    }
  }

  return lines;
}

interface InputWindowResult {
  visibleText: string;
  cursorOffsetCols: number;
}

function sliceInputWindow(
  text: string,
  cursorIdx: number,
  maxWidth: number
): InputWindowResult {
  const chars = Array.from(text);
  const safeCursor = Math.max(0, Math.min(cursorIdx, chars.length));
  const widths = chars.map((ch) => displayWidth(ch));

  // Ensure cursor stays within [0, maxWidth - 1]
  let start = 0;
  let widthBeforeCursor = 0;
  for (let i = 0; i < safeCursor; i++) {
    widthBeforeCursor += widths[i]!;
  }

  const maxCursorCol = Math.max(1, maxWidth - 1);
  while (widthBeforeCursor > maxCursorCol && start < safeCursor) {
    widthBeforeCursor -= widths[start]!;
    start++;
  }

  let visible = "";
  let used = 0;
  for (let i = start; i < chars.length; i++) {
    const cw = widths[i]!;
    if (used + cw > maxWidth) break;
    visible += chars[i]!;
    used += cw;
  }

  return { visibleText: visible, cursorOffsetCols: widthBeforeCursor };
}

function buildNewSessionModal(state: RenderState): {
  lines: string[];
  cursorX: number;
  cursorY: number;
} {
  const {
    layout,
    newSessionCandidates,
    newSessionIndex,
    newSessionScrollTop,
    newSessionQuery,
    newSessionCursor,
    newSessionStatusHint,
  } = state;
  const metrics = computeModalMetrics(layout);
  const w = metrics.width;
  const h = metrics.height;
  const padX = metrics.padX;
  const pad = " ".repeat(padX);
  const innerW = Math.max(16, w - padX * 2);
  const lines: string[] = Array.from({ length: h }, () => `${BG_MODAL}${" ".repeat(w)}${RST}`);

  // Row 1: Header + counter
  const countText =
    newSessionCandidates.length > 0
      ? `${newSessionIndex + 1}/${newSessionCandidates.length}`
      : "0";
  const titleLeftW = Math.max(8, innerW - displayWidth(countText) - 1);
  const titleLeft = padRightDisplay("New AGY Session — Any Project or Directory", titleLeftW);
  if (h > 1) {
    lines[1] = `${BG_MODAL}${pad}${BOLD}${FG_CYAN}${titleLeft} ${RST}${BG_MODAL}${FG_MUTED}${countText}${pad}${RST}`;
  }

  // Row 2: Input bar with real cursor positioning
  const inputPrefix = " Path: ";
  const prefixW = displayWidth(inputPrefix);
  const fieldW = Math.max(6, innerW - prefixW);
  const win = sliceInputWindow(newSessionQuery, newSessionCursor, fieldW);
  const placeholder =
    newSessionQuery.length === 0
      ? truncateDisplay("type project filter or /path, ~/path, ./dir...", fieldW)
      : "";
  const fieldContent =
    newSessionQuery.length === 0
      ? `${FG_DIM}${padRightDisplay(placeholder, fieldW)}`
      : `${FG_WHITE}${padRightDisplay(win.visibleText, fieldW)}`;
  if (h > metrics.inputRow) {
    lines[metrics.inputRow] = `${BG_MODAL}${pad}${BG_INPUT}${BOLD}${FG_CYAN}${inputPrefix}${RST}${BG_INPUT}${fieldContent}${BG_MODAL}${pad}${RST}`;
  }
  const cursorX = Math.min(
    metrics.originX + w - 1,
    metrics.originX + padX + prefixW + win.cursorOffsetCols
  );
  const cursorY = metrics.inputRow;

  // Row 3: Live status hint
  if (h > 3) {
    const first = newSessionCandidates[0];
    const hintColor =
      first?.kind === "create-dir" || first?.kind === "parent-of-file"
        ? FG_YELLOW
        : first?.kind === "open-exact"
          ? FG_GREEN
          : FG_MUTED;
    lines[3] = `${BG_MODAL}${pad}${hintColor}${padRightDisplay(newSessionStatusHint, innerW)}${pad}${RST}`;
  }

  // Row 4: Divider line
  if (h > 4) {
    lines[4] = `${BG_MODAL}${pad}${FG_DIM}${"─".repeat(innerW)}${pad}${RST}`;
  }

  // Rows 5 .. h - 2: Candidate rows
  const maxVisible = metrics.listVisibleRows;
  const start = Math.max(0, newSessionScrollTop);
  const showTwoColumns = innerW >= 44;
  const badgeColW = 10; // e.g. "[selected]"

  for (let i = 0; i < maxVisible; i++) {
    const y = metrics.listStartRow + i;
    if (y >= h - 1) break;
    const idx = start + i;
    if (idx >= newSessionCandidates.length) {
      if (i === 0 && newSessionCandidates.length === 0) {
        lines[y] = `${BG_MODAL}${pad}${FG_YELLOW}${padRightDisplay(
          "  No matching directory — type /path, ~/path, or ./new-folder",
          innerW
        )}${pad}${RST}`;
      }
      continue;
    }

    const cand = newSessionCandidates[idx]!;
    const sel = idx === newSessionIndex;
    const bg = sel ? BG_SEL_FOCUS : BG_MODAL;
    const arrow = sel ? `${BOLD}${FG_CYAN}▸ ` : "  ";
    const badgeText = `[${cand.badge}]`;
    const badgeStr = padLeftDisplay(badgeText, badgeColW);

    let badgeColor = FG_MUTED;
    let labelColor = sel ? `${BOLD}${FG_WHITE}` : FG_TEXT;
    if (cand.kind === "open-exact") {
      badgeColor = `${BOLD}${FG_GREEN}`;
      labelColor = `${BOLD}${FG_GREEN}`;
    } else if (cand.kind === "create-dir") {
      badgeColor = `${BOLD}${FG_YELLOW}`;
      labelColor = `${BOLD}${FG_YELLOW}`;
    } else if (cand.kind === "parent-of-file") {
      badgeColor = FG_YELLOW;
      labelColor = `${BOLD}${FG_YELLOW}`;
    } else if (cand.kind === "fs-dir") {
      badgeColor = FG_CYAN;
      labelColor = sel ? `${BOLD}${FG_WHITE}` : FG_CYAN;
    } else if (cand.badge === "cwd") {
      badgeColor = FG_GREEN;
    } else if (cand.badge === "selected") {
      badgeColor = FG_CYAN;
    } else if (cand.badge === "recent") {
      badgeColor = FG_PURPLE;
    }

    if (showTwoColumns) {
      const labelW = Math.min(20, Math.max(13, Math.floor(innerW * 0.28)));
      const pathW = Math.max(1, innerW - 2 - labelW - 2 - badgeColW - 1);
      const labelStr = padRightDisplay(cand.label, labelW);
      const pathStr = padRightDisplay(cand.displayPath, pathW);
      const pathColor = sel ? FG_WHITE : FG_MUTED;
      lines[y] = `${bg}${pad}${arrow}${RST}${bg}${labelColor}${labelStr}  ${RST}${bg}${pathColor}${pathStr} ${RST}${bg}${badgeColor}${badgeStr}${RST}${bg}${pad}${RST}`;
    } else {
      const tag =
        cand.kind === "open-exact"
          ? "★ "
          : cand.kind === "create-dir"
            ? "+ "
            : "";
      const pathW = Math.max(1, innerW - 2 - badgeColW - 1);
      const pathStr = padRightDisplay(tag + cand.displayPath, pathW);
      lines[y] = `${bg}${pad}${arrow}${RST}${bg}${labelColor}${pathStr} ${RST}${bg}${badgeColor}${badgeStr}${RST}${bg}${pad}${RST}`;
    }
  }

  // Bottom help bar
  lines[h - 1] = `${BG_MODAL}${pad}${FG_MUTED}${padRightDisplay(
    "↑↓ Select · Tab Complete/Drill · Ctrl+W Up · Enter Start · Esc Cancel",
    innerW
  )}${pad}${RST}`;

  return { lines, cursorX, cursorY };
}

export interface HelpModalMetrics {
  originX: number; // 0-based x origin of modal pane
  width: number;
  height: number;
  padX: number;
  bodyStartRow: number; // 0-based row where scrollable body starts
  bodyVisibleRows: number;
  /** 1-based row of header containing [✕] close button */
  headerRowY: number;
  /** 1-based inclusive X range of [✕] close button */
  closeBtnStartX: number;
  closeBtnEndX: number;
}

export function computeHelpMetrics(layout: LayoutMetrics): HelpModalMetrics {
  const inRight = layout.ptyCols > 0;
  const originX = inRight ? layout.ptyX : 0;
  const width = inRight ? layout.ptyCols : layout.sidebarCols;
  const height = layout.ptyRows;
  const padX = width >= 40 ? 2 : 1;
  const bodyStartRow = 3;
  const bodyVisibleRows = Math.max(1, height - bodyStartRow - 1);
  const closeBtnEndX = originX + width - padX;
  const closeBtnStartX = closeBtnEndX - 2; // "[✕]" is 3 cols wide
  return {
    originX,
    width,
    height,
    padX,
    bodyStartRow,
    bodyVisibleRows,
    headerRowY: 2, // 0-based row 1 -> 1-based y = 2
    closeBtnStartX,
    closeBtnEndX,
  };
}

type HelpEntry =
  | { kind: "section"; title: string }
  | { kind: "icon"; glyph: string; color: string; desc: string }
  | { kind: "key"; keys: string; desc: string }
  | { kind: "blank" };

const HELP_ENTRIES: HelpEntry[] = [
  { kind: "section", title: "STATUS ICONS" },
  { kind: "icon", glyph: "?", color: `${BOLD}${FG_MAGENTA}`, desc: "Waiting for your answer (ask_question / clarifying prompt)" },
  { kind: "icon", glyph: "!", color: `${BOLD}${FG_RED}`, desc: "Needs approval / sign-in (tool permission, command, auth)" },
  { kind: "icon", glyph: "◐", color: FG_YELLOW, desc: "Working / running (active turn, bg task, or subagents)" },
  { kind: "icon", glyph: "★", color: FG_CYAN, desc: "Live PTY idle/done with unread output or newer reply" },
  { kind: "icon", glyph: "●", color: FG_GREEN, desc: "Live attached PTY (idle / ready, already read)" },
  { kind: "icon", glyph: "•", color: FG_CYAN, desc: "Saved session on disk (detached) with unread reply" },
  { kind: "icon", glyph: "·", color: FG_DIM, desc: "Saved session on disk (detached; opens via agy -r)" },
  { kind: "icon", glyph: "○", color: FG_DIM, desc: "Exited PTY process" },
  { kind: "icon", glyph: "✕", color: `${BOLD}${FG_RED}`, desc: "Error state" },
  { kind: "icon", glyph: "★", color: `${BOLD}${FG_GOLD}`, desc: "Before title: starred / important session (s toggle, S filter)" },
  { kind: "icon", glyph: "*", color: `${BOLD}${FG_CYAN}`, desc: "Left edge marker: currently open active session" },
  { kind: "icon", glyph: "REP/RD", color: FG_MUTED, desc: "Last agent reply age / last time you viewed session" },
  { kind: "blank" },
  { kind: "section", title: "GLOBAL KEYBINDINGS (ANYWHERE)" },
  { kind: "key", keys: "Ctrl+G", desc: "Toggle focus: Sidebar ↔ Session PTY (Alt+←→ also works)" },
  { kind: "key", keys: "Ctrl+F", desc: "Swap Full Screen Mode (CC ↔ Session) ↔ Split Screen Mode" },
  { kind: "key", keys: "Ctrl+P / Ctrl+N", desc: "Quick-switch previous / next session (Alt+↑↓ also works)" },
  { kind: "key", keys: "Ctrl+T", desc: "New session launcher (any project or directory)" },
  { kind: "key", keys: "Ctrl+X → h / ?", desc: "Toggle this Help overlay" },
  { kind: "key", keys: "Ctrl+X → u / d", desc: "Scroll active PTY (u/d/↑↓/PgUp/PgDn repeat; 0/Esc done)" },
  { kind: "key", keys: "Ctrl+X → - / = / 0", desc: "Shrink / widen / reset sidebar in Split mode (or drag │)" },
  { kind: "key", keys: "Ctrl+X → q", desc: "Detach cleanly (sessions keep running in daemon)" },
  { kind: "key", keys: "Ctrl+X → g / ^X", desc: "Pass literal Ctrl+G or Ctrl+X through to active agy PTY" },
  { kind: "blank" },
  { kind: "section", title: "SIDEBAR KEYBINDINGS" },
  { kind: "key", keys: "↑↓ / k j / Ctrl+U D", desc: "Move selection / half-page scroll (PgUp/PgDn, Home/End)" },
  { kind: "key", keys: "Enter / Tab / →", desc: "Open & focus session (or expand/collapse group)" },
  { kind: "key", keys: "/", desc: "Filter by project, title, path, or ID (Esc clear)" },
  { kind: "key", keys: "g", desc: "Toggle Flat aligned ↔ Grouped by project" },
  { kind: "key", keys: "f", desc: "Swap Full Screen Mode ↔ Split Screen Mode" },
  { kind: "key", keys: "K / J", desc: "Move project group up / down (Grouped mode)" },
  { kind: "key", keys: "n", desc: "Start new session (Tab complete/drill, Ctrl+W up)" },
  { kind: "key", keys: "s / S", desc: "Star/unstar important session (pins to top) / Starred view" },
  { kind: "key", keys: "Z (Shift+z)", desc: "Hide/archive session (in Hidden view: restore)" },
  { kind: "key", keys: "u / h", desc: "Undo last hide / Toggle Hidden sessions ([HID])" },
  { kind: "key", keys: "x", desc: "Stop running PTY for selected session (keeps history)" },
  { kind: "key", keys: "- / = / 0", desc: "Shrink / widen / reset sidebar width (Split mode)" },
  { kind: "key", keys: "a / r", desc: "Toggle all (incl. subagents) / Refresh catalog" },
  { kind: "key", keys: "?", desc: "Toggle this Help overlay" },
  { kind: "key", keys: "q", desc: "Detach from daemon (use 'agy-cc --kill' to stop all)" },
  { kind: "blank" },
  { kind: "section", title: "CLI COMMANDS" },
  { kind: "key", keys: "agy-cc help / --help", desc: "Print status icons, keybindings & CLI options" },
  { kind: "key", keys: "agy-cc --status / --kill", desc: "Inspect or stop background daemon & all live PTYs" },
  { kind: "key", keys: "agy-cc web / --list", desc: "Start Mobile/Desktop Web UI / Print session table" },
];

export function getHelpTotalLines(): number {
  return HELP_ENTRIES.length;
}

function renderHelpEntryLine(entry: HelpEntry, width: number, padX: number): string {
  const pad = " ".repeat(padX);
  const innerW = Math.max(1, width - padX * 2);
  if (entry.kind === "blank") {
    return `${BG_MODAL}${" ".repeat(width)}${RST}`;
  }
  if (entry.kind === "section") {
    const label = padRightDisplay(entry.title, innerW);
    return `${BG_MODAL}${pad}${BOLD}${FG_PURPLE}${label}${RST}${BG_MODAL}${pad}${RST}`;
  }
  if (entry.kind === "icon") {
    const iconColW = innerW >= 42 ? 9 : 8;
    const glyphBudget = Math.max(1, iconColW - 2);
    const glyphPlain = truncateDisplay(entry.glyph, glyphBudget);
    const glyphPad = " ".repeat(Math.max(0, glyphBudget - displayWidth(glyphPlain)));
    const descW = Math.max(1, innerW - iconColW - 1);
    const descStr = padRightDisplay(entry.desc, descW);
    return `${BG_MODAL}${pad}  ${entry.color}${glyphPlain}${RST}${BG_MODAL}${glyphPad} ${FG_TEXT}${descStr}${pad}${RST}`;
  }
  const keyColW =
    innerW >= 66 ? 25 : innerW >= 50 ? 20 : innerW >= 38 ? 15 : Math.max(6, Math.floor(innerW * 0.36));
  const keyStr = padRightDisplay(entry.keys, keyColW);
  const descW = Math.max(1, innerW - 2 - keyColW - 1);
  const descStr = padRightDisplay(entry.desc, descW);
  return `${BG_MODAL}${pad}  ${FG_CYAN}${keyStr}${RST}${BG_MODAL} ${FG_TEXT}${descStr}${pad}${RST}`;
}

function buildHelpModal(state: RenderState): string[] {
  const metrics = computeHelpMetrics(state.layout);
  const w = metrics.width;
  const h = metrics.height;
  const padX = metrics.padX;
  const pad = " ".repeat(padX);
  const innerW = Math.max(1, w - padX * 2);
  const lines: string[] = Array.from({ length: h }, () => `${BG_MODAL}${" ".repeat(w)}${RST}`);

  const total = HELP_ENTRIES.length;
  const visible = metrics.bodyVisibleRows;
  const maxScroll = Math.max(0, total - visible);
  const scrollTop = Math.max(0, Math.min(state.helpScrollTop ?? 0, maxScroll));

  // Row 1: Header + scroll indicator + [✕]
  if (h > 1) {
    const rangePlain =
      maxScroll > 0
        ? `${scrollTop + 1}-${Math.min(total, scrollTop + visible)}/${total} `
        : "";
    const closePlain = "[✕]";
    const rightW = displayWidth(rangePlain) + displayWidth(closePlain);
    const titleBudget = Math.max(1, innerW - rightW - 1);
    const titleRaw =
      innerW >= 46
        ? "AGY CC Help — Status Icons & Keybindings"
        : innerW >= 26
          ? "AGY CC Help — Icons & Keys"
          : "AGY CC Help";
    const titleStr = padRightDisplay(titleRaw, titleBudget);
    const sep = innerW > rightW ? " " : "";
    const rightAnsi = `${FG_MUTED}${rangePlain}${FG_CYAN}${closePlain}`;
    if (innerW <= rightW + 1) {
      lines[1] = `${BG_MODAL}${pad}${BOLD}${FG_CYAN}${padRightDisplay(titleRaw, innerW)}${RST}${BG_MODAL}${pad}${RST}`;
    } else {
      lines[1] = `${BG_MODAL}${pad}${BOLD}${FG_CYAN}${titleStr}${RST}${BG_MODAL}${sep}${rightAnsi}${RST}${BG_MODAL}${pad}${RST}`;
    }
  }

  // Row 2: Divider
  if (h > 2) {
    lines[2] = `${BG_MODAL}${pad}${FG_DIM}${"─".repeat(innerW)}${pad}${RST}`;
  }

  // Scrollable body: Rows 3 .. h - 2
  for (let i = 0; i < visible; i++) {
    const y = metrics.bodyStartRow + i;
    if (y >= h - 1) break;
    const entry = HELP_ENTRIES[scrollTop + i];
    if (!entry) break;
    lines[y] = renderHelpEntryLine(entry, w, padX);
  }

  // Bottom hint bar
  if (h > 0) {
    const hint =
      maxScroll > 0
        ? "↑↓/jk Scroll · ^U/^D/PgUp/PgDn Page · ? / Esc / q Close"
        : "Press ? / Esc / q to close";
    lines[h - 1] = `${BG_MODAL}${pad}${FG_MUTED}${padRightDisplay(hint, innerW)}${pad}${RST}`;
  }

  return lines;
}

export type FooterButtonAction =
  | "open-sidebar"
  | "open-pty"
  | "quick-prev"
  | "quick-next"
  | "new-session"
  | "toggle-fullscreen"
  | "toggle-star"
  | "hide-or-restore"
  | "toggle-hidden"
  | "toggle-help"
  | "close-overlay"
  | "confirm-filter"
  | "clear-filter";

export interface FooterButton {
  action: FooterButtonAction;
  label: string;
  /** 1-based inclusive terminal column range */
  startX: number;
  endX: number;
  accent?: string;
}

/**
 * Compute clickable/tappable footer buttons for Full Screen Mode (explicit or phone/portrait)
 * so users can always switch between fullscreen AGY CC, fullscreen Session, and Split Mode
 * cleanly without needing Alt/Ctrl chords. Never hidden by transient `statusMessage` toasts!
 */
export function computeFooterButtons(state: {
  layout: LayoutMetrics;
  focus: FocusTarget;
  activeSessionId: string | null;
  showArchived: boolean;
  archivedCount: number;
  statusMessage?: string;
}): FooterButton[] {
  const { layout, focus } = state;
  const full = layout.isFullscreen;
  const defs: Array<{ action: FooterButtonAction; label: string; accent?: string }> = [];

  if (focus === "help" && (layout.mode === "pty-only" || full)) {
    defs.push({ action: "toggle-help", label: "[✕ Close]", accent: `${BOLD}${FG_CYAN}` });
  } else if (focus === "new-session" && full) {
    defs.push({ action: "close-overlay", label: "[◀ Back]", accent: `${BOLD}${FG_CYAN}` });
  } else if (focus === "filter" && full) {
    defs.push({ action: "confirm-filter", label: "[✓ Done]", accent: `${BOLD}${FG_GREEN}` });
    defs.push({ action: "clear-filter", label: "[✕ Clear]", accent: FG_YELLOW });
  } else if (focus === "pty" && (layout.mode === "pty-only" || full)) {
    defs.push({ action: "open-sidebar", label: "[◀ CC]", accent: `${BOLD}${FG_CYAN}` });
    defs.push({ action: "quick-prev", label: "[▲]", accent: FG_TEXT });
    defs.push({ action: "quick-next", label: "[▼]", accent: FG_TEXT });
    defs.push({ action: "new-session", label: "[+]", accent: FG_GREEN });
    if (layout.canSplit) {
      defs.push({ action: "toggle-fullscreen", label: "[Split]", accent: FG_PURPLE });
    }
    defs.push({ action: "toggle-help", label: "[?]", accent: FG_MAGENTA });
  } else if (focus === "sidebar" && full) {
    if (state.activeSessionId) {
      defs.push({ action: "open-pty", label: "[▶ PTY]", accent: `${BOLD}${FG_GREEN}` });
    }
    defs.push({ action: "new-session", label: "[+]", accent: FG_CYAN });
    defs.push({ action: "toggle-star", label: "[★]", accent: FG_GOLD });
    defs.push({
      action: "hide-or-restore",
      label: state.showArchived ? "[Rest]" : "[Hide]",
      accent: FG_YELLOW,
    });
    defs.push({
      action: "toggle-hidden",
      label: state.showArchived
        ? "[◀ Act]"
        : state.archivedCount > 0
          ? `[Hid:${state.archivedCount}]`
          : "[Hid]",
      accent: FG_PURPLE,
    });
    if (layout.canSplit) {
      defs.push({ action: "toggle-fullscreen", label: "[Split]", accent: FG_CYAN });
    }
    defs.push({ action: "toggle-help", label: "[?]", accent: FG_MAGENTA });
  } else {
    return [];
  }

  const out: FooterButton[] = [];
  let col = 2; // 1-based after 1 leading space
  for (const d of defs) {
    const w = displayWidth(d.label);
    if (col + w > layout.cols) break;
    out.push({
      action: d.action,
      label: d.label,
      startX: col,
      endX: col + w - 1,
      accent: d.accent,
    });
    col += w + 1;
  }
  return out;
}

function formatFooterCtx(pty: PtyRenderView | null): { plain: string; ansi: string } | null {
  if (!pty || typeof pty.contextPct !== "number" || !Number.isFinite(pty.contextPct)) {
    return null;
  }
  const pct = Math.max(0, Math.min(100, Math.round(pty.contextPct)));
  const plain = `ctx ${pty.contextEstimated ? "~" : ""}${pct}%`;
  const color = pct >= 85 ? `${BOLD}${FG_RED}` : pct >= 70 ? FG_YELLOW : FG_CYAN;
  return { plain, ansi: `${color}${plain}${RST}${BG_FOOTER}` };
}

function buildFooterLine(state: RenderState): string {
  const { layout, focus, activePty, statusMessage } = state;
  const w = layout.cols;

  // Live Ctrl+X leader guide bar takes priority so mobile/desktop users always see available keys
  if (state.leaderActive) {
    const guide =
      w >= 92
        ? " ^X: h/? Help | u/d Scroll | f Full | n New | p/j Sw | -/=/0 Width | q Detach | g →agy ^G | Esc"
        : w >= 56
          ? " ^X: h/? Help | u/d Scr | f Full | n New | -=0 W | q Quit | g ^G"
          : " ^X: h? u/d f n p/j -=0 q g";
    return `${BG_FOOTER}${BOLD}${FG_YELLOW}${padRightDisplay(guide, w)}${RST}`;
  }

  const activeRec = state.items.find((i) => i.session?.id === state.activeSessionId)?.session;
  const ctxBadge = formatFooterCtx(activePty);

  // Active PTY scroll-repeat mode bar (entered via Ctrl+X -> u/d)
  if (state.ptyScrollMode && focus === "pty") {
    const off = activePty?.scrollOffset ?? 0;
    const scrollHint =
      w >= 72
        ? ` SCROLL (+${off}): u/d/↑↓ Scroll | PgUp/PgDn Page | 0/Esc/Enter/q Bottom`
        : ` SCROLL +${off}: u/d/↑↓ · Esc Done`;
    if (ctxBadge && w >= displayWidth(ctxBadge.plain) + 18) {
      const ctxW = displayWidth(ctxBadge.plain);
      const rightW = ctxW + 2;
      const leftStr = padRightDisplay(scrollHint, Math.max(0, w - rightW));
      return `${BG_FOOTER}${BOLD}${FG_YELLOW}${leftStr}${RST}${BG_FOOTER} ${ctxBadge.ansi} ${RST}`;
    }
    return `${BG_FOOTER}${BOLD}${FG_YELLOW}${padRightDisplay(scrollHint, w)}${RST}`;
  }
  const permsBadge = state.skipPermissions ? "[skip-perms] " : "";
  const fullBadge = layout.isFullscreen ? "[FULL] " : "";
  const modeTag = state.showArchived
    ? "HIDDEN"
    : state.showStarredOnly
      ? "STARRED"
      : state.showAll
        ? "ALL"
        : "INTERACTIVE";
  const rawRight = activeRec
    ? ` ${permsBadge}${fullBadge}${activeRec.folder} · ${truncateDisplay(activeRec.title, 28)} `
    : ` ${permsBadge}${fullBadge}${modeTag} `;

  const buttons = computeFooterButtons(state);
  if (buttons.length > 0) {
    let leftAnsi = " ";
    let leftCols = 1;
    for (const btn of buttons) {
      leftAnsi += `${btn.accent ?? FG_CYAN}${btn.label}${RST}${BG_FOOTER} `;
      leftCols += displayWidth(btn.label) + 1;
    }
    const scrollTag =
      focus === "pty" && activePty && activePty.scrollOffset > 0
        ? `[+${activePty.scrollOffset}] `
        : "";
    const rightAvail = Math.max(0, w - leftCols);
    if (!statusMessage && focus === "pty" && ctxBadge && rightAvail >= displayWidth(ctxBadge.plain) + 1) {
      // Pin `ctx N%` in the footer right side so it never gets truncated on mobile!
      const ctxW = displayWidth(ctxBadge.plain);
      const innerAvail = rightAvail - 1; // reserve 1 trailing space
      const restBudget = innerAvail - ctxW - 3; // " · " separator
      if (restBudget >= 4) {
        const restPlain = truncateDisplay(scrollTag + rawRight.trim(), restBudget);
        const usedW = ctxW + 3 + displayWidth(restPlain);
        const padLeft = " ".repeat(Math.max(0, innerAvail - usedW));
        return `${BG_FOOTER}${leftAnsi}${padLeft}${ctxBadge.ansi}${FG_MUTED} · ${restPlain} ${RST}`;
      }
      const padLeft = " ".repeat(Math.max(0, innerAvail - ctxW));
      return `${BG_FOOTER}${leftAnsi}${padLeft}${ctxBadge.ansi} ${RST}`;
    }
    const rightSource = statusMessage ? statusMessage : scrollTag + rawRight.trim();
    const rightText = truncateDisplay(rightSource, Math.max(0, rightAvail - 1));
    const rightStr = rightAvail > 0 ? padLeftDisplay(rightText, rightAvail - 1) + " " : "";
    const rightColor = statusMessage ? FG_CYAN : FG_MUTED;
    return `${BG_FOOTER}${leftAnsi}${rightColor}${rightStr}${RST}`;
  }

  let left = "";
  if (statusMessage) {
    left = ` ${statusMessage}`;
  } else if (focus === "pty") {
    const scrollTag =
      activePty && activePty.scrollOffset > 0
        ? ` [SCROLL +${activePty.scrollOffset} | ^X u/d]`
        : "";
    left = ` Ctrl+G CC | Ctrl+P/N Switch | Ctrl+T New | Ctrl+F Full | Ctrl+X More${scrollTag}`;
  } else if (focus === "filter") {
    left = " Type to filter sessions | Enter Confirm | Esc Clear";
  } else if (focus === "new-session") {
    left = " Type filter or any path (/... ~/... ./...) | Tab Complete | Enter Start | Esc Cancel";
  } else if (focus === "help") {
    left = " HELP | ↑↓/jk Scroll | ^U/^D/PgUp/PgDn Page | ? / Esc / q Close";
  } else if (state.showArchived) {
    left = " HIDDEN VIEW | ↑↓ Move | Enter Open | Z/u Restore | / Filter | h/Esc Back | ? Help";
  } else if (state.showStarredOnly) {
    left = " ★ STARRED | ↑↓ Move | Enter Open | s Unstar | g Group | f Full | S/Esc Back | ? Help";
  } else if (state.groupMode === "grouped") {
    left = " ↑↓ Move | Enter Open | s Star | K/J Reorder | g Flat | f Full | n New | ? Help";
  } else {
    const starTag = (state.starredCount ?? 0) > 0 ? `S ★(${state.starredCount})` : "S ★";
    const hidTag = state.archivedCount > 0 ? `h Hid(${state.archivedCount})` : "h Hid";
    left = ` ↑↓ Move | Enter Open | s Star | ${starTag} | Z Hide | ${hidTag} | / Filter | g Group | f Full | ? Help`;
  }

  const maxRightW = Math.max(0, Math.floor(w * 0.45));
  const ctxPrefixPlain = ctxBadge ? `${ctxBadge.plain} · ` : "";
  const ctxPrefixW = ctxBadge ? displayWidth(ctxPrefixPlain) : 0;
  let rightAnsi: string;
  let rightW: number;
  if (ctxBadge && maxRightW >= displayWidth(ctxBadge.plain) + 2) {
    const restMax = Math.max(0, maxRightW - ctxPrefixW - 2);
    if (restMax >= 4) {
      const restText = truncateDisplay(rawRight.trim(), restMax);
      rightAnsi = ` ${ctxBadge.ansi}${FG_MUTED} · ${restText} `;
      rightW = 1 + ctxPrefixW + displayWidth(restText) + 1;
    } else {
      rightAnsi = ` ${ctxBadge.ansi} `;
      rightW = 1 + displayWidth(ctxBadge.plain) + 1;
    }
  } else {
    const right = truncateDisplay(rawRight, maxRightW);
    rightAnsi = `${FG_MUTED}${right}`;
    rightW = displayWidth(right);
  }
  const leftBudget = Math.max(0, w - rightW);
  const leftStr = padRightDisplay(left, leftBudget);

  const focusTagColor =
    focus === "pty"
      ? FG_GREEN
      : state.showArchived
        ? FG_YELLOW
        : state.showStarredOnly
          ? FG_GOLD
          : FG_CYAN;
  return `${BG_FOOTER}${focusTagColor}${leftStr}${rightAnsi}${RST}`;
}

export class ScreenRenderer {
  private prevLines: string[] = [];

  invalidate(): void {
    this.prevLines = [];
  }

  render(state: RenderState): void {
    const { layout, focus, activePty } = state;
    const lines: string[] = [];

    const sidebarLines = layout.sidebarCols > 0 ? buildSidebarLines(state) : [];
    const dividerChar = state.draggingDivider
      ? `${BOLD}${FG_YELLOW}┃${RST}`
      : focus === "sidebar" || focus === "filter"
        ? `${FG_CYAN}│${RST}`
        : `${FG_DIM}│${RST}`;

    let rightLines: string[] = [];
    let modalRender: { lines: string[]; cursorX: number; cursorY: number } | null = null;
    let helpLines: string[] | null = null;
    if (focus === "new-session") {
      modalRender = buildNewSessionModal(state);
    } else if (focus === "help") {
      helpLines = buildHelpModal(state);
    }

    if (layout.ptyCols > 0) {
      if (modalRender) {
        rightLines = modalRender.lines;
      } else if (helpLines) {
        rightLines = helpLines;
      } else if (activePty) {
        rightLines = [];
        for (let y = 0; y < layout.ptyRows; y++) {
          rightLines.push(renderXtermRow(activePty, y, layout.ptyCols));
        }
      } else {
        rightLines = buildRightWelcomeLines(state);
      }
    }

    for (let y = 0; y < layout.ptyRows; y++) {
      if (layout.mode === "list-only") {
        if (modalRender) {
          lines.push(modalRender.lines[y] ?? " ".repeat(layout.cols));
        } else if (helpLines) {
          lines.push(helpLines[y] ?? " ".repeat(layout.cols));
        } else {
          lines.push(sidebarLines[y] ?? " ".repeat(layout.cols));
        }
      } else if (layout.mode === "pty-only") {
        lines.push(rightLines[y] ?? " ".repeat(layout.cols));
      } else {
        const leftPart = sidebarLines[y] ?? " ".repeat(layout.sidebarCols);
        const rightPart = rightLines[y] ?? " ".repeat(layout.ptyCols);
        lines.push(`${leftPart}${dividerChar}${rightPart}`);
      }
    }

    lines.push(buildFooterLine(state));

    // Differential flush wrapped in Synchronized Output (?2026h / ?2026l)
    let buf = "\x1b[?2026h\x1b[?25l";
    let changed = false;
    for (let y = 0; y < lines.length; y++) {
      const next = lines[y]!;
      if (this.prevLines[y] !== next) {
        buf += `\x1b[${y + 1};1H${next}`;
        changed = true;
      }
    }
    this.prevLines = lines;

    // Position hardware cursor accurately
    if (focus === "pty" && activePty && layout.ptyCols > 0 && activePty.scrollOffset === 0) {
      const cur = activePty.getCursorPosition();
      const cx = Math.min(layout.ptyCols - 1, Math.max(0, cur.x));
      const cy = Math.min(layout.ptyRows - 1, Math.max(0, cur.y));
      buf += `\x1b[${layout.ptyY + cy + 1};${layout.ptyX + cx + 1}H`;
      if (activePty.cursorVisible) {
        buf += "\x1b[?25h";
      }
    } else if (focus === "filter" && layout.sidebarCols > 0) {
      const cx = Math.min(
        layout.sidebarCols - 1,
        3 + displayWidth(state.filterQuery)
      );
      buf += `\x1b[2;${cx + 1}H\x1b[?25h`;
    } else if (focus === "new-session" && modalRender) {
      buf += `\x1b[${modalRender.cursorY + 1};${modalRender.cursorX + 1}H\x1b[?25h`;
    }

    buf += "\x1b[?2026l";
    if (changed || focus === "pty" || focus === "filter" || focus === "new-session") {
      process.stdout.write(buf);
    }
  }
}
