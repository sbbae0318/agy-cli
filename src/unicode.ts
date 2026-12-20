/**
 * Unicode display-width utilities for accurate fixed-width column alignment
 * across Korean (Hangul), CJK, emoji, Braille blank (U+2800), and ANSI text.
 */

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/**
 * Returns terminal cell width (0, 1, or 2) for a single Unicode code point.
 */
export function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  // Control characters
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Zero-width joiners / variation selectors / combining marks
  if (
    cp === 0x200b || // ZWSP
    cp === 0x200c || // ZWNJ
    cp === 0x200d || // ZWJ
    cp === 0xfeff || // BOM
    (cp >= 0x0300 && cp <= 0x036f) || // Combining Diacritical Marks
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) || // Variation Selectors
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }

  // Braille Patterns (U+2800..U+28FF) are 1-cell wide
  if (cp >= 0x2800 && cp <= 0x28ff) return 1;

  // East Asian Wide / Fullwidth + Hangul + CJK + common Emoji blocks
  if (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo init
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals, Kangxi, CJK Symbols
    (cp >= 0x3040 && cp <= 0x3247) || // Hiragana, Katakana, Bopomofo, Hangul Compat
    (cp >= 0x3250 && cp <= 0x4dbf) || // Enclosed CJK, CJK Unified Ext A
    (cp >= 0x4e00 && cp <= 0xa4cf) || // CJK Unified Ideographs, Yi
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables (가-힣)
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility Forms
    (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth ASCII / Punctuation
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth signs
    (cp >= 0x1f300 && cp <= 0x1f9ff) || // Misc Symbols & Pictographs, Emoticons, Emoji
    (cp >= 0x1fa00 && cp <= 0x1faff) || // Symbols & Pictographs Extended-A
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Ext B..G
  ) {
    return 2;
  }

  return 1;
}

/**
 * Computes terminal display width of a plain string (without ANSI codes).
 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      width += codePointWidth(cp);
    }
  }
  return width;
}

/**
 * Truncates `text` so its display width is <= `maxWidth`.
 * Uses `ellipsis` (default "…") when truncated.
 */
export function truncateDisplay(
  text: string,
  maxWidth: number,
  ellipsis = "…"
): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(text) <= maxWidth) return text;

  const ellipsisWidth = displayWidth(ellipsis);
  if (maxWidth <= ellipsisWidth) {
    // Fit as much of ellipsis or raw chars as possible
    let out = "";
    let w = 0;
    for (const ch of text) {
      const cw = codePointWidth(ch.codePointAt(0) ?? 0);
      if (w + cw > maxWidth) break;
      out += ch;
      w += cw;
    }
    return out;
  }

  const budget = maxWidth - ellipsisWidth;
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = codePointWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > budget) break;
    out += ch;
    w += cw;
  }
  return out + ellipsis;
}

/**
 * Truncates and right-pads `text` with spaces to exact display width `width`.
 */
export function padRightDisplay(
  text: string,
  width: number,
  ellipsis = "…"
): string {
  const truncated = truncateDisplay(text, width, ellipsis);
  const w = displayWidth(truncated);
  if (w >= width) return truncated;
  return truncated + " ".repeat(width - w);
}

/**
 * Left-pads `text` with spaces to exact display width `width`.
 */
export function padLeftDisplay(text: string, width: number): string {
  const truncated = truncateDisplay(text, width, "");
  const w = displayWidth(truncated);
  if (w >= width) return truncated;
  return " ".repeat(width - w) + truncated;
}
