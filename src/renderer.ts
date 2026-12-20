import type { IBufferCell } from "@xterm/headless";
import type { PtySession } from "./pty-session.ts";
import { formatLocalTimestamp, formatRelativeAge } from "./store.ts";
import type {
  FocusTarget,
  GroupMode,
  LayoutMode,
  PtyRunState,
  SessionRecord,
  SidebarItem,
} from "./types.ts";
import {
  displayWidth,
  padLeftDisplay,
  padRightDisplay,
  stripAnsi,
  truncateDisplay,
} from "./unicode.ts";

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
const FG_RED = "\x1b[38;2;248;81;73m";
const FG_PURPLE = "\x1b[38;2;188;140;255m";
const FG_WHITE = "\x1b[38;2;255;255;255m";

const BG_HEADER = "\x1b[48;2;22;27;34m";
const BG_SEL_FOCUS = "\x1b[48;2;31;58;95m";
const BG_SEL_BLUR = "\x1b[48;2;33;38;45m";
const BG_FOOTER = "\x1b[48;2;22;27;34m";
const BG_MODAL = "\x1b[48;2;28;33;40m";

export interface LayoutMetrics {
  cols: number;
  rows: number;
  mode: LayoutMode;
  sidebarCols: number;
  dividerCol: number; // -1 if no divider
  ptyX: number; // 0-based x origin of right pane
  ptyY: number; // 0-based y origin of right pane (0 = top row)
  ptyCols: number;
  ptyRows: number;
  sidebarBodyRows: number;
}

export function computeLayout(
  cols: number,
  rows: number,
  requestedMode: LayoutMode,
  preferredSidebarWidth: number
): LayoutMetrics {
  const safeCols = Math.max(40, cols);
  const safeRows = Math.max(10, rows);
  const bodyRows = safeRows - 1; // Reserve bottom row for status/hint bar

  // Auto-collapse split to list-only/pty-only only on very narrow terminals (< 72 cols)
  let mode = requestedMode;
  if (mode === "split" && safeCols < 72) {
    mode = "list-only";
  }

  if (mode === "list-only") {
    return {
      cols: safeCols,
      rows: safeRows,
      mode,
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
    sidebarCols,
    dividerCol,
    ptyX,
    ptyY: 0,
    ptyCols,
    ptyRows: bodyRows,
    sidebarBodyRows: Math.max(1, bodyRows - 2),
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
  activePty: PtySession | null;
  livePtys: Map<string, PtySession>;
  filterQuery: string;
  showAll: boolean;
  skipPermissions: boolean;
  draggingDivider: boolean;
  statusMessage: string;
  spinnerFrame: number;
  /** New session workspace picker overlay */
  newSessionWorkspaces: string[];
  newSessionIndex: number;
  newSessionQuery: string;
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
  pty: PtySession | undefined,
  isFocusedPty = false
): { state: PtyRunState; unread: boolean } {
  const unreadReply = hasUnreadReply(session, isFocusedPty);
  if (pty) {
    let st = pty.runState;
    // Upgrade idle -> working if AGY DB actively says running
    if (st === "idle" && session.dbStatus === "CASCADE_RUN_STATUS_RUNNING") {
      st = "working";
    }
    return { state: st, unread: pty.unread || unreadReply };
  }
  if (session.dbStatus === "CASCADE_RUN_STATUS_RUNNING") {
    return { state: "working", unread: unreadReply };
  }
  return { state: "detached", unread: unreadReply };
}

function renderStatusGlyph(
  state: PtyRunState,
  unread: boolean,
  spinnerFrame: number
): { text: string; ansi: string } {
  switch (state) {
    case "blocked":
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
 * Serialize a single row of an `@xterm/headless` buffer into ANSI SGR escape sequences,
 * accurately respecting 24-bit TrueColor, 256-color, attributes, and CJK double-width cells.
 */
export function renderXtermRow(
  pty: PtySession,
  rowIndex: number,
  width: number
): string {
  const buf = pty.terminal.buffer.active;
  const lineIdx =
    buf.type === "alternate"
      ? rowIndex
      : Math.max(0, buf.baseY - pty.scrollOffset) + rowIndex;
  const line = buf.getLine(lineIdx);
  if (!line) {
    return `${RST}${" ".repeat(width)}`;
  }

  const reusableCell = buf.getNullCell();
  let out = "";
  let prevStyle = "";
  let col = 0;

  while (col < width) {
    const cell: IBufferCell | undefined = line.getCell(col, reusableCell);
    if (!cell) {
      if (prevStyle !== "") {
        out += RST;
        prevStyle = "";
      }
      out += " ";
      col += 1;
      continue;
    }

    const cellWidth = cell.getWidth();
    if (cellWidth === 0) {
      // Continuation half of a wide character — advance safely
      col += 1;
      continue;
    }

    // Prevent a wide char on the very last column from overflowing into next line
    if (cellWidth === 2 && col === width - 1) {
      if (prevStyle !== "") {
        out += RST;
        prevStyle = "";
      }
      out += " ";
      col += 1;
      continue;
    }

    const style = cellToSgr(cell);
    if (style !== prevStyle) {
      out += style ? `${RST}${style}` : RST;
      prevStyle = style;
    }

    const ch = cell.getChars();
    if (cell.isInvisible()) {
      out += " ".repeat(cellWidth);
    } else if (!ch) {
      out += " ";
    } else {
      out += ch;
    }
    col += cellWidth;
  }

  if (prevStyle !== "") {
    out += RST;
  }
  return out;
}

function cellToSgr(cell: IBufferCell): string {
  const codes: string[] = [];
  if (cell.isBold()) codes.push("1");
  if (cell.isDim()) codes.push("2");
  if (cell.isItalic()) codes.push("3");
  if (cell.isUnderline()) codes.push("4");
  if (cell.isBlink()) codes.push("5");
  if (cell.isInverse()) codes.push("7");
  if (cell.isStrikethrough()) codes.push("9");

  if (cell.isFgRGB()) {
    const rgb = cell.getFgColor();
    codes.push(`38;2;${(rgb >> 16) & 0xff};${(rgb >> 8) & 0xff};${rgb & 0xff}`);
  } else if (cell.isFgPalette()) {
    codes.push(`38;5;${cell.getFgColor()}`);
  }

  if (cell.isBgRGB()) {
    const rgb = cell.getBgColor();
    codes.push(`48;2;${(rgb >> 16) & 0xff};${(rgb >> 8) & 0xff};${rgb & 0xff}`);
  } else if (cell.isBgPalette()) {
    codes.push(`48;5;${cell.getBgColor()}`);
  }

  return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
}

function buildSidebarLines(state: RenderState): string[] {
  const { layout, focus, groupMode, items, selectedIndex, scrollTop } = state;
  const w = layout.sidebarCols;
  const totalRows = layout.ptyRows;
  const lines: string[] = [];

  // Count live & needs-you stats
  let liveCount = 0;
  let workingCount = 0;
  let blockedCount = 0;
  for (const pty of state.livePtys.values()) {
    if (pty.isRunning()) liveCount++;
    if (pty.runState === "working" || pty.runState === "starting") workingCount++;
    if (pty.runState === "blocked") blockedCount++;
  }

  // Row 0: Sidebar Header
  const focusDot = focus === "sidebar" || focus === "filter" ? `${FG_CYAN}◆` : `${FG_DIM}◇`;
  const modeBadge = groupMode === "grouped" ? "GRP" : "FLT";
  const rightStats =
    blockedCount > 0
      ? `!${blockedCount} ●${liveCount}`
      : workingCount > 0
        ? `◐${workingCount} ●${liveCount}`
        : `●${liveCount}`;
  const headerLeft = ` AGY CC [${modeBadge}]`;
  const leftBudget = Math.max(4, w - displayWidth(rightStats) - 2);
  const headerLeftTrim = padRightDisplay(headerLeft, leftBudget);
  const headerRightColor = blockedCount > 0 ? FG_RED : liveCount > 0 ? FG_GREEN : FG_MUTED;
  lines.push(
    `${BG_HEADER}${BOLD}${focusDot}${FG_WHITE}${headerLeftTrim}${headerRightColor}${rightStats} ${RST}`
  );

  // Row 1: Filter bar or column header
  const folderColW = w >= 50 ? 14 : w >= 42 ? 11 : w >= 34 ? 9 : 8;
  // Right metadata: " " + glyph(1) + " " + REP(3) + " " + RD(3) = 10 cells
  const rightMetaW = 10;

  if (focus === "filter" || state.filterQuery) {
    const prefix = focus === "filter" ? " / " : " filter: ";
    const content = padRightDisplay(`${prefix}${state.filterQuery}`, w);
    const barColor = focus === "filter" ? `${BG_SEL_FOCUS}${FG_WHITE}` : `${BG_HEADER}${FG_CYAN}`;
    lines.push(`${barColor}${content}${RST}`);
  } else if (groupMode === "flat") {
    const titleColW = Math.max(4, w - 2 - folderColW - 3 - rightMetaW);
    const hdr =
      "  " +
      padRightDisplay("PROJECT", folderColW) +
      " | " +
      padRightDisplay("SESSION", titleColW) +
      "   " +
      padLeftDisplay("REP", 3) +
      " " +
      padLeftDisplay("RD", 3);
    lines.push(`${FG_DIM}${padRightDisplay(hdr, w)}${RST}`);
  } else {
    const sessCount = items.filter((i) => i.kind === "session").length;
    const leftHdr = `  PROJECTS (${sessCount})`;
    const rightHdr = `   ${padLeftDisplay("REP", 3)} ${padLeftDisplay("RD", 3)}`;
    const leftW = Math.max(4, w - rightMetaW);
    lines.push(`${FG_DIM}${padRightDisplay(leftHdr, leftW)}${rightHdr}${RST}`);
  }

  // Body rows
  const bodyRows = totalRows - 2;
  const nowMs = Date.now();

  for (let rowIdx = 0; rowIdx < bodyRows; rowIdx++) {
    const idx = scrollTop + rowIdx;
    if (idx >= items.length) {
      lines.push(" ".repeat(w));
      continue;
    }

    const item = items[idx]!;
    const isSel = idx === selectedIndex;
    const selBg = isSel ? (focus === "sidebar" ? BG_SEL_FOCUS : BG_SEL_BLUR) : "";

    if (item.kind === "group-header") {
      const arrow = item.collapsed ? "▸" : "▾";
      const label = ` ${arrow} ${item.groupName ?? "~"} (${item.groupCount ?? 0})`;
      const padded = padRightDisplay(label, w);
      lines.push(`${selBg}${BOLD}${FG_PURPLE}${padded}${RST}`);
      continue;
    }

    const session = item.session!;
    const pty = state.livePtys.get(session.id);
    const isActive = state.activeSessionId === session.id;
    const isFocusedPty = isActive && focus === "pty";
    const { state: effState, unread } = effectiveSessionState(
      session,
      pty,
      isFocusedPty
    );
    const glyph = renderStatusGlyph(effState, unread, state.spinnerFrame);

    // Reply time comes strictly from actual conversation replies (NEVER bumped by viewing!)
    const repAge = formatRelativeAge(session.lastReplyAtMs, nowMs);
    const rdAge = formatRelativeAge(session.lastReadAtMs, nowMs);
    const repStr = padLeftDisplay(repAge, 3);
    const rdStr = padLeftDisplay(rdAge, 3);

    const markerAnsi = isActive ? `${BOLD}${FG_CYAN}*${RST}` : " ";
    const displayTitle =
      session.isNewTemp && pty?.liveTitle ? pty.liveTitle : session.title;

    const repColor =
      effState === "working"
        ? FG_YELLOW
        : unread
          ? `${BOLD}${FG_CYAN}`
          : FG_MUTED;
    const rdColor = isActive && rdAge === "now" ? FG_GREEN : FG_DIM;

    if (groupMode === "flat") {
      // Exact aligned layout: `* <folder> | <title> <glyph> <REP> <RD>`
      // Width: 2 + folderColW + 3 + titleW + 10 = w
      const titleW = Math.max(4, w - 2 - folderColW - 3 - rightMetaW);
      const folderStr = padRightDisplay(session.folder, folderColW, ".");
      const titleStr = padRightDisplay(displayTitle, titleW);

      const folderColor = isActive ? `${BOLD}${FG_CYAN}` : isSel ? FG_WHITE : FG_MUTED;
      const titleColor = isActive || isSel ? `${BOLD}${FG_WHITE}` : FG_TEXT;
      const sepColor = FG_DIM;

      lines.push(
        `${selBg}${markerAnsi}${selBg} ${folderColor}${folderStr}${sepColor} | ${titleColor}${titleStr} ${glyph.ansi}${selBg} ${repColor}${repStr}${RST}${selBg} ${rdColor}${rdStr}${RST}`
      );
    } else {
      // Grouped indented row: ` * <title> <glyph> <REP> <RD>`
      // Width: 3 + titleW + 10 = w
      const titleW = Math.max(4, w - 3 - rightMetaW);
      const titleStr = padRightDisplay(displayTitle, titleW);
      const titleColor = isActive || isSel ? `${BOLD}${FG_WHITE}` : FG_TEXT;
      lines.push(
        `${selBg} ${markerAnsi}${selBg} ${titleColor}${titleStr} ${glyph.ansi}${selBg} ${repColor}${repStr}${RST}${selBg} ${rdColor}${rdStr}${RST}`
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
    card.push(`${FG_DIM}Selected Session${RST}`);
    card.push(`${FG_MUTED}Project : ${FG_CYAN}${truncateDisplay(sel.folder, w - 16)}${RST}`);
    card.push(`${FG_MUTED}Title   : ${BOLD}${FG_WHITE}${truncateDisplay(sel.title, w - 16)}${RST}`);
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

  card.push(`${FG_GREEN}Enter${RST} / ${FG_GREEN}→${RST}   Attach & stream live agy session`);
  card.push(`${FG_CYAN}Alt+← / Alt+→${RST}  Switch focus between Sidebar ↔ AGY PTY`);
  card.push(`${FG_CYAN}Alt+↑ / Alt+↓${RST}  Quick-switch prev/next session from anywhere`);
  card.push(`${FG_CYAN}Alt+- / Alt+=${RST}  Resize sidebar (or drag │ divider with mouse)`);
  card.push(`${FG_CYAN}Ctrl+\\${RST}         Toggle Sidebar (Split ↔ Fullscreen PTY)`);
  card.push(`${FG_CYAN}g${RST} / ${FG_CYAN}/${RST} / ${FG_CYAN}n${RST}       Group by folder / Filter / New session`);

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

function buildNewSessionModalLines(state: RenderState): string[] {
  const { layout, newSessionWorkspaces, newSessionIndex, newSessionQuery } = state;
  const w = layout.ptyCols > 0 ? layout.ptyCols : layout.sidebarCols;
  const h = layout.ptyRows;
  const lines: string[] = Array.from({ length: h }, () => `${BG_MODAL}${" ".repeat(w)}${RST}`);

  const padX = 2;
  const innerW = Math.max(16, w - padX * 2);
  let y = 1;
  const put = (text: string, color = FG_TEXT) => {
    if (y >= h - 1) return;
    lines[y] = `${BG_MODAL}${" ".repeat(padX)}${color}${padRightDisplay(text, innerW)}${" ".repeat(padX)}${RST}`;
    y++;
  };

  put("New AGY Session — Choose Project Directory", `${BOLD}${FG_CYAN}`);
  put(`Filter or type custom path: ${newSessionQuery}_`, FG_WHITE);
  put("─".repeat(innerW), FG_DIM);

  const maxVisible = Math.max(1, h - y - 2);
  const start = Math.max(0, newSessionIndex - Math.floor(maxVisible / 2));
  for (let i = 0; i < maxVisible && start + i < newSessionWorkspaces.length; i++) {
    const idx = start + i;
    const ws = newSessionWorkspaces[idx]!;
    const sel = idx === newSessionIndex;
    const prefix = sel ? "▸ " : "  ";
    const bg = sel ? BG_SEL_FOCUS : BG_MODAL;
    const fg = sel ? `${BOLD}${FG_WHITE}` : FG_TEXT;
    lines[y] = `${bg}${" ".repeat(padX)}${fg}${padRightDisplay(prefix + ws, innerW)}${" ".repeat(padX)}${RST}`;
    y++;
  }

  if (newSessionWorkspaces.length === 0) {
    put("Press Enter to launch in typed path (if directory exists)", FG_YELLOW);
  }

  lines[h - 1] = `${BG_MODAL}${" ".repeat(padX)}${FG_MUTED}${padRightDisplay(
    "↑↓ Select | Type path/filter | Enter Launch | Esc Cancel",
    innerW
  )}${" ".repeat(padX)}${RST}`;
  return lines;
}

function buildFooterLine(state: RenderState): string {
  const { layout, focus, activePty, statusMessage } = state;
  const w = layout.cols;

  let left = "";
  if (statusMessage) {
    left = ` ${statusMessage}`;
  } else if (focus === "pty") {
    const scrollTag =
      activePty && activePty.scrollOffset > 0
        ? ` [SCROLL +${activePty.scrollOffset} | Shift+PgDn/End]`
        : "";
    left = ` Alt+← Sidebar | Alt+↑↓ Switch | Alt+-/= Resize | Ctrl+\\ Toggle${scrollTag}`;
  } else if (focus === "filter") {
    left = " Type to filter sessions | Enter Confirm | Esc Clear";
  } else if (focus === "new-session") {
    left = " ↑↓ Workspace | Enter Launch new agy | Esc Cancel";
  } else {
    left = " ↑↓ Move | Enter/→ Open | / Filter | g Group | [/]= Resize | n New | x Stop | q Quit";
  }

  const activeRec = state.items.find((i) => i.session?.id === state.activeSessionId)?.session;
  const permsBadge = state.skipPermissions ? "[skip-perms] " : "";
  const rawRight = activeRec
    ? ` ${permsBadge}${activeRec.folder} · ${truncateDisplay(activeRec.title, 28)} `
    : ` ${permsBadge}${state.showAll ? "ALL" : "INTERACTIVE"} `;

  const maxRightW = Math.max(0, Math.floor(w * 0.45));
  const right = truncateDisplay(rawRight, maxRightW);
  const rightW = displayWidth(right);
  const leftBudget = Math.max(0, w - rightW);
  const leftStr = padRightDisplay(left, leftBudget);

  const focusTagColor = focus === "pty" ? FG_GREEN : FG_CYAN;
  return `${BG_FOOTER}${focusTagColor}${leftStr}${FG_MUTED}${right}${RST}`;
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
    if (layout.ptyCols > 0) {
      if (focus === "new-session") {
        rightLines = buildNewSessionModalLines(state);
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
        if (focus === "new-session") {
          const modal = buildNewSessionModalLines(state);
          lines.push(modal[y] ?? " ".repeat(layout.cols));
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
      const termBuf = activePty.terminal.buffer.active;
      const cx = Math.min(layout.ptyCols - 1, Math.max(0, termBuf.cursorX));
      const cy = Math.min(layout.ptyRows - 1, Math.max(0, termBuf.cursorY));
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
    }

    buf += "\x1b[?2026l";
    if (changed || focus === "pty" || focus === "filter") {
      process.stdout.write(buf);
    }
  }
}
