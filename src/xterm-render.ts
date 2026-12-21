import type { IBufferCell, Terminal } from "@xterm/headless";

const RST = "\x1b[0m";

// Standard ANSI 16-color palette (GitHub-Dark inspired) for Web UI 256-color mapping
const PALETTE_16 = [
  "#0d1117",
  "#f85149",
  "#3fb950",
  "#d29922",
  "#58a6ff",
  "#bc8cff",
  "#39c5cf",
  "#b1bac4",
  "#6e7681",
  "#ff7b72",
  "#56d364",
  "#e3b341",
  "#79c0ff",
  "#d2a8ff",
  "#56d4dd",
  "#f0f6fc",
];

function palette256ToCss(idx: number): string {
  if (idx < 16) return PALETTE_16[idx] ?? "#e6edf3";
  if (idx < 232) {
    const n = idx - 16;
    const r = Math.floor(n / 36);
    const g = Math.floor((n % 36) / 6);
    const b = n % 6;
    const toVal = (c: number) => (c === 0 ? 0 : 55 + c * 40);
    return `rgb(${toVal(r)},${toVal(g)},${toVal(b)})`;
  }
  const gray = 8 + (idx - 232) * 10;
  return `rgb(${gray},${gray},${gray})`;
}

function rgbIntToCss(rgb: number): string {
  return `rgb(${(rgb >> 16) & 0xff},${(rgb >> 8) & 0xff},${rgb & 0xff})`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function cellToCssStyle(cell: IBufferCell): string {
  let fg = "";
  let bg = "";

  if (cell.isFgRGB()) fg = rgbIntToCss(cell.getFgColor());
  else if (cell.isFgPalette()) fg = palette256ToCss(cell.getFgColor());

  if (cell.isBgRGB()) bg = rgbIntToCss(cell.getBgColor());
  else if (cell.isBgPalette()) bg = palette256ToCss(cell.getBgColor());

  if (cell.isInverse()) {
    const tmp = fg || "#e6edf3";
    fg = bg || "#0d1117";
    bg = tmp;
  }

  const parts: string[] = [];
  if (fg) parts.push(`color:${fg}`);
  if (bg) parts.push(`background:${bg}`);
  if (cell.isBold()) parts.push("font-weight:700");
  if (cell.isDim()) parts.push("opacity:0.6");
  if (cell.isItalic()) parts.push("font-style:italic");
  if (cell.isUnderline() && cell.isStrikethrough()) {
    parts.push("text-decoration:underline line-through");
  } else if (cell.isUnderline()) {
    parts.push("text-decoration:underline");
  } else if (cell.isStrikethrough()) {
    parts.push("text-decoration:line-through");
  }
  return parts.join(";");
}

/**
 * Serialize a single row of an `@xterm/headless` buffer into ANSI SGR escape sequences,
 * accurately respecting 24-bit TrueColor, 256-color, attributes, and CJK double-width cells.
 */
export function serializeXtermRowAnsi(
  terminal: Terminal,
  scrollOffset: number,
  rowIndex: number,
  width: number
): string {
  const buf = terminal.buffer.active;
  const lineIdx =
    buf.type === "alternate"
      ? rowIndex
      : Math.max(0, buf.baseY - scrollOffset) + rowIndex;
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
      col += 1;
      continue;
    }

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

/**
 * Serialize a single row of an `@xterm/headless` buffer into styled HTML spans
 * for zero-dependency TrueColor + CJK browser terminal rendering.
 */
export function serializeXtermRowHtml(
  terminal: Terminal,
  scrollOffset: number,
  rowIndex: number,
  width: number,
  cursorCol = -1
): string {
  const buf = terminal.buffer.active;
  const lineIdx =
    buf.type === "alternate"
      ? rowIndex
      : Math.max(0, buf.baseY - scrollOffset) + rowIndex;
  const line = buf.getLine(lineIdx);
  if (!line) {
    return cursorCol === 0 ? `<span class="t-cur"> </span>` : " ";
  }

  const reusableCell = buf.getNullCell();
  let html = "";
  let runStyle = "";
  let runText = "";
  let col = 0;

  const flushRun = () => {
    if (!runText) return;
    const escaped = escapeHtml(runText);
    if (runStyle) {
      html += `<span style="${runStyle}">${escaped}</span>`;
    } else {
      html += escaped;
    }
    runText = "";
  };

  while (col < width) {
    const cell: IBufferCell | undefined = line.getCell(col, reusableCell);
    const cellWidth = cell ? cell.getWidth() : 1;
    if (cellWidth === 0) {
      col += 1;
      continue;
    }

    const ch = !cell || cell.isInvisible() || !cell.getChars() ? " " : cell.getChars();
    const isCursor = col === cursorCol;

    if (isCursor) {
      flushRun();
      html += `<span class="t-cur">${escapeHtml(ch)}</span>`;
      col += cellWidth;
      continue;
    }

    const style = cell ? cellToCssStyle(cell) : "";
    if (style !== runStyle) {
      flushRun();
      runStyle = style;
    }
    runText += ch;
    col += cellWidth;
  }

  flushRun();
  return html || " ";
}
