/**
 * Raw stdin tokenizer for global Command Center hotkeys, sidebar navigation keys,
 * SGR mouse events, and lossless UTF-8/CSI passthrough to embedded `agy` PTYs.
 */

export type GlobalAction =
  | "nav-left"
  | "nav-right"
  | "quick-prev"
  | "quick-next"
  | "toggle-fullscreen"
  | "toggle-focus"
  | "resize-shrink"
  | "resize-grow"
  | "scroll-up"
  | "scroll-down"
  | "new-session"
  | "toggle-help"
  | "quit";

export type KeyEvent =
  | { kind: "global"; action: GlobalAction; raw: string }
  | {
      kind: "mouse";
      button: number;
      x: number; // 1-based terminal column
      y: number; // 1-based terminal row
      release: boolean;
      raw: string;
    }
  | { kind: "special"; name: "up" | "down" | "shift-up" | "shift-down" | "left" | "right" | "enter" | "escape" | "backspace" | "delete" | "tab" | "pgup" | "pgdn" | "home" | "end"; raw: string }
  | { kind: "paste"; text: string; raw: string }
  | { kind: "raw"; raw: string };

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const CSI_RE = /^\x1b\[[0-9;:?]*[ -/]*[@-~]/;
const SS3_RE = /^\x1bO[@-~]/;

/**
 * Translate an SGR mouse event to a new 1-based X/Y coordinate inside a child pane.
 */
export function translateSgrMouse(
  button: number,
  x: number,
  y: number,
  release: boolean,
  offsetX: number,
  offsetY: number
): string {
  const localX = Math.max(1, x - offsetX);
  const localY = Math.max(1, y - offsetY);
  return `\x1b[<${button};${localX};${localY}${release ? "m" : "M"}`;
}

/**
 * Parse a decoded UTF-8 stdin chunk into ordered `KeyEvent` tokens.
 */
export function parseInputChunk(chunk: string): KeyEvent[] {
  const events: KeyEvent[] = [];
  let i = 0;

  while (i < chunk.length) {
    const rest = chunk.slice(i);

    // 1. Bracketed paste block: \x1b[200~ ... \x1b[201~
    if (rest.startsWith("\x1b[200~")) {
      const endIdx = rest.indexOf("\x1b[201~", 6);
      if (endIdx !== -1) {
        const raw = rest.slice(0, endIdx + 6);
        const text = rest.slice(6, endIdx);
        events.push({ kind: "paste", text, raw });
        i += raw.length;
        continue;
      }
    }

    // 2. SGR Mouse: \x1b[<btn;x;yM or m
    const mouseMatch = rest.match(SGR_MOUSE_RE);
    if (mouseMatch) {
      const raw = mouseMatch[0]!;
      events.push({
        kind: "mouse",
        button: Number(mouseMatch[1]),
        x: Number(mouseMatch[2]),
        y: Number(mouseMatch[3]),
        release: mouseMatch[4] === "m",
        raw,
      });
      i += raw.length;
      continue;
    }

    // 3. Alt+Arrow double-ESC forms (\x1b\x1b[D, \x1b\x1b[C, \x1b\x1b[A, \x1b\x1b[B)
    if (rest.startsWith("\x1b\x1b[") && rest.length >= 4) {
      const dir = rest[3];
      if (dir === "D") {
        events.push({ kind: "global", action: "nav-left", raw: rest.slice(0, 4) });
        i += 4;
        continue;
      }
      if (dir === "C") {
        events.push({ kind: "global", action: "nav-right", raw: rest.slice(0, 4) });
        i += 4;
        continue;
      }
      if (dir === "A") {
        events.push({ kind: "global", action: "quick-prev", raw: rest.slice(0, 4) });
        i += 4;
        continue;
      }
      if (dir === "B") {
        events.push({ kind: "global", action: "quick-next", raw: rest.slice(0, 4) });
        i += 4;
        continue;
      }
    }

    // 4. CSI escape sequences
    if (rest.startsWith("\x1b[")) {
      const csiMatch = rest.match(CSI_RE);
      if (csiMatch) {
        const seq = csiMatch[0]!;
        const mapped = mapCsiSequence(seq);
        events.push(mapped);
        i += seq.length;
        continue;
      }
    }

    // 5. SS3 sequences (\x1bOA .. \x1bOD, \x1bOH, \x1bOF)
    if (rest.startsWith("\x1bO")) {
      const ss3Match = rest.match(SS3_RE);
      if (ss3Match) {
        const seq = ss3Match[0]!;
        const ch = seq[2];
        if (ch === "A") events.push({ kind: "special", name: "up", raw: seq });
        else if (ch === "B") events.push({ kind: "special", name: "down", raw: seq });
        else if (ch === "C") events.push({ kind: "special", name: "right", raw: seq });
        else if (ch === "D") events.push({ kind: "special", name: "left", raw: seq });
        else if (ch === "H") events.push({ kind: "special", name: "home", raw: seq });
        else if (ch === "F") events.push({ kind: "special", name: "end", raw: seq });
        else if (ch === "P") events.push({ kind: "global", action: "toggle-help", raw: seq }); // F1
        else if (ch === "Q") events.push({ kind: "global", action: "toggle-focus", raw: seq }); // F2
        else if (ch === "R") events.push({ kind: "global", action: "toggle-fullscreen", raw: seq }); // F3
        else events.push({ kind: "raw", raw: seq });
        i += seq.length;
        continue;
      }
    }

    // 6. Alt + single key (\x1b + char)
    if (rest[0] === "\x1b" && rest.length >= 2 && rest[1] !== "\x1b" && rest[1] !== "[") {
      const second = rest[1]!;
      const seq = rest.slice(0, 2);
      if (second === "q" || second === "Q") {
        events.push({ kind: "global", action: "quit", raw: seq });
        i += 2;
        continue;
      }
      if (second === "n" || second === "N") {
        events.push({ kind: "global", action: "new-session", raw: seq });
        i += 2;
        continue;
      }
      if (second === "-") {
        events.push({ kind: "global", action: "resize-shrink", raw: seq });
        i += 2;
        continue;
      }
      if (second === "=" || second === "+") {
        events.push({ kind: "global", action: "resize-grow", raw: seq });
        i += 2;
        continue;
      }
      if (second === "?") {
        events.push({ kind: "global", action: "toggle-help", raw: seq });
        i += 2;
        continue;
      }
      events.push({ kind: "raw", raw: seq });
      i += 2;
      continue;
    }

    // 7. Single-byte control / printable UTF-8 codepoint
    const cp = chunk.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;

    if (ch === "\x1c") {
      // Ctrl+\ -> swap between Full Screen Mode and Split Screen Mode
      events.push({ kind: "global", action: "toggle-fullscreen", raw: ch });
    } else if (ch === "\x07" || ch === "\x00") {
      // Ctrl+G or Ctrl+Space -> effortless CC Sidebar ↔ Session PTY focus toggle
      events.push({ kind: "global", action: "toggle-focus", raw: ch });
    } else if (ch === "\r" || ch === "\n") {
      events.push({ kind: "special", name: "enter", raw: ch });
    } else if (ch === "\x1b") {
      events.push({ kind: "special", name: "escape", raw: ch });
    } else if (ch === "\x7f" || ch === "\x08") {
      events.push({ kind: "special", name: "backspace", raw: ch });
    } else if (ch === "\t") {
      events.push({ kind: "special", name: "tab", raw: ch });
    } else {
      events.push({ kind: "raw", raw: ch });
    }
  }

  return events;
}

function mapCsiSequence(seq: string): KeyEvent {
  // Alt+Arrows: \x1b[1;3D, \x1b[3D (rxvt/some terms)
  if (seq === "\x1b[1;3D" || seq === "\x1b[3D") {
    return { kind: "global", action: "nav-left", raw: seq };
  }
  if (seq === "\x1b[1;3C" || seq === "\x1b[3C") {
    return { kind: "global", action: "nav-right", raw: seq };
  }
  if (seq === "\x1b[1;3A" || seq === "\x1b[3A") {
    return { kind: "global", action: "quick-prev", raw: seq };
  }
  if (seq === "\x1b[1;3B" || seq === "\x1b[3B") {
    return { kind: "global", action: "quick-next", raw: seq };
  }

  // Shift+Alt+Left/Right or Ctrl+Alt+Left/Right to resize sidebar from anywhere
  if (seq === "\x1b[1;4D" || seq === "\x1b[1;7D") {
    return { kind: "global", action: "resize-shrink", raw: seq };
  }
  if (seq === "\x1b[1;4C" || seq === "\x1b[1;7C") {
    return { kind: "global", action: "resize-grow", raw: seq };
  }

  // Help toggle variants: F1 (\x1b[11~ / \x1b[1;1P / Kitty \x1b[57364u) and Kitty Alt+? (\x1b[63;3u)
  if (
    seq === "\x1b[11~" ||
    seq === "\x1b[1;1P" ||
    seq === "\x1b[57364u" ||
    seq === "\x1b[63;3u"
  ) {
    return { kind: "global", action: "toggle-help", raw: seq };
  }

  // Full Screen Mode <-> Split Screen Mode toggle: F3 (\x1b[13~ / \x1b[1;1R / Kitty \x1b[57366u)
  if (seq === "\x1b[13~" || seq === "\x1b[1;1R" || seq === "\x1b[57366u") {
    return { kind: "global", action: "toggle-fullscreen", raw: seq };
  }

  // Easy CC ↔ Session focus toggle variants: F2 (\x1b[12~ / \x1b[1;1Q), Ctrl+Tab, Kitty Ctrl+Space
  if (
    seq === "\x1b[12~" ||
    seq === "\x1b[1;1Q" ||
    seq === "\x1b[27;5;9~" ||
    seq === "\x1b[9;5u" ||
    seq === "\x1b[32;5u"
  ) {
    return { kind: "global", action: "toggle-focus", raw: seq };
  }

  // Shift+PageUp / Shift+PageDown for right-pane scrollback
  if (seq === "\x1b[5;2~") {
    return { kind: "global", action: "scroll-up", raw: seq };
  }
  if (seq === "\x1b[6;2~") {
    return { kind: "global", action: "scroll-down", raw: seq };
  }

  // Shift+Up / Shift+Down for manual project group reordering in Grouped sidebar mode
  if (seq === "\x1b[1;2A" || seq === "\x1b[2A") {
    return { kind: "special", name: "shift-up", raw: seq };
  }
  if (seq === "\x1b[1;2B" || seq === "\x1b[2B") {
    return { kind: "special", name: "shift-down", raw: seq };
  }

  // Standard navigation keys
  if (seq === "\x1b[A") return { kind: "special", name: "up", raw: seq };
  if (seq === "\x1b[B") return { kind: "special", name: "down", raw: seq };
  if (seq === "\x1b[C") return { kind: "special", name: "right", raw: seq };
  if (seq === "\x1b[D") return { kind: "special", name: "left", raw: seq };
  if (seq === "\x1b[5~") return { kind: "special", name: "pgup", raw: seq };
  if (seq === "\x1b[6~") return { kind: "special", name: "pgdn", raw: seq };
  if (seq === "\x1b[H" || seq === "\x1b[1~" || seq === "\x1b[7~") {
    return { kind: "special", name: "home", raw: seq };
  }
  if (seq === "\x1b[F" || seq === "\x1b[4~" || seq === "\x1b[8~") {
    return { kind: "special", name: "end", raw: seq };
  }
  if (seq === "\x1b[3~") {
    return { kind: "special", name: "delete", raw: seq };
  }

  // Kitty keyboard protocol Alt+Q (\x1b[113;3u) and Alt+N (\x1b[110;3u)
  if (seq === "\x1b[113;3u") {
    return { kind: "global", action: "quit", raw: seq };
  }
  if (seq === "\x1b[110;3u") {
    return { kind: "global", action: "new-session", raw: seq };
  }

  return { kind: "raw", raw: seq };
}
