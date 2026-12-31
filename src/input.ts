/**
 * Raw stdin tokenizer for mobile/Termux-friendly global Command Center hotkeys,
 * Ctrl+X leader & scroll-mode resolvers, SGR mouse events, and lossless UTF-8/CSI
 * passthrough to embedded `agy` PTYs.
 */

export type GlobalAction =
  | "nav-left"
  | "nav-right"
  | "quick-prev"
  | "quick-next"
  | "toggle-fullscreen"
  | "toggle-focus"
  | "new-session"
  | "leader-prefix";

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
  | {
      kind: "special";
      name:
        | "up"
        | "down"
        | "left"
        | "right"
        | "enter"
        | "escape"
        | "backspace"
        | "delete"
        | "tab"
        | "pgup"
        | "pgdn"
        | "home"
        | "end";
      raw: string;
    }
  | { kind: "paste"; text: string; raw: string }
  | { kind: "raw"; raw: string };

export type LeaderAction =
  | "toggle-help"
  | "scroll-up"
  | "scroll-down"
  | "resize-shrink"
  | "resize-grow"
  | "resize-reset"
  | "quit"
  | "toggle-fullscreen"
  | "new-session"
  | "quick-prev"
  | "quick-next";

export type LeaderResult =
  | { kind: "action"; action: LeaderAction }
  | { kind: "passthrough"; data: "\x07" | "\x18" }
  | { kind: "cancel"; silent: boolean }
  | { kind: "delegate" };

export type ScrollModeResult =
  | { kind: "scroll"; unit: "lines" | "page"; direction: 1 | -1 }
  | { kind: "exit"; jumpBottom: boolean }
  | { kind: "delegate" }
  | { kind: "ignore" };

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
 * Resolve the follow-up key pressed after `Ctrl+X` leader prefix.
 */
export function resolveLeaderEvent(ev: KeyEvent): LeaderResult {
  if (ev.kind === "mouse") {
    return { kind: "delegate" };
  }
  if (ev.kind === "global") {
    if (ev.action === "leader-prefix") {
      return { kind: "passthrough", data: "\x18" };
    }
    if (ev.action === "toggle-focus") {
      return { kind: "passthrough", data: "\x07" };
    }
    return { kind: "delegate" };
  }
  if (ev.kind === "special") {
    switch (ev.name) {
      case "escape":
        return { kind: "cancel", silent: true };
      case "up":
      case "pgup":
        return { kind: "action", action: "scroll-up" };
      case "down":
      case "pgdn":
        return { kind: "action", action: "scroll-down" };
      default:
        return { kind: "cancel", silent: false };
    }
  }
  if (ev.kind === "raw") {
    switch (ev.raw) {
      case "?":
      case "h":
      case "H":
        return { kind: "action", action: "toggle-help" };
      case "u":
      case "U":
        return { kind: "action", action: "scroll-up" };
      case "d":
      case "D":
        return { kind: "action", action: "scroll-down" };
      case "-":
        return { kind: "action", action: "resize-shrink" };
      case "=":
      case "+":
        return { kind: "action", action: "resize-grow" };
      case "0":
        return { kind: "action", action: "resize-reset" };
      case "q":
      case "Q":
        return { kind: "action", action: "quit" };
      case "f":
      case "F":
        return { kind: "action", action: "toggle-fullscreen" };
      case "n":
      case "N":
      case "c":
      case "C":
        return { kind: "action", action: "new-session" };
      case "p":
      case "P":
      case "k":
      case "K":
        return { kind: "action", action: "quick-prev" };
      case "j":
      case "J":
        return { kind: "action", action: "quick-next" };
      case "g":
      case "G":
        return { kind: "passthrough", data: "\x07" };
      case "\x03":
        return { kind: "cancel", silent: true };
      default:
        return { kind: "cancel", silent: false };
    }
  }
  return { kind: "cancel", silent: false };
}

/**
 * Resolve a key pressed while PTY scroll-repeat mode (`Ctrl+X` -> `u`/`d`) is active.
 */
export function resolveScrollModeEvent(ev: KeyEvent): ScrollModeResult {
  if (ev.kind === "mouse" || ev.kind === "global") {
    return { kind: "delegate" };
  }
  if (ev.kind === "special") {
    switch (ev.name) {
      case "up":
        return { kind: "scroll", unit: "lines", direction: 1 };
      case "down":
        return { kind: "scroll", unit: "lines", direction: -1 };
      case "pgup":
        return { kind: "scroll", unit: "page", direction: 1 };
      case "pgdn":
        return { kind: "scroll", unit: "page", direction: -1 };
      case "end":
      case "escape":
      case "enter":
        return { kind: "exit", jumpBottom: true };
      default:
        return { kind: "ignore" };
    }
  }
  if (ev.kind === "raw") {
    switch (ev.raw) {
      case "u":
      case "U":
      case "k":
      case "K":
      case "\x15":
      case "\x1b[117;5u":
        return { kind: "scroll", unit: "lines", direction: 1 };
      case "d":
      case "D":
      case "j":
      case "J":
      case "\x04":
      case "\x1b[100;5u":
        return { kind: "scroll", unit: "lines", direction: -1 };
      case "b":
      case "B":
        return { kind: "scroll", unit: "page", direction: 1 };
      case " ":
        return { kind: "scroll", unit: "page", direction: -1 };
      case "0":
      case "G":
      case "q":
      case "Q":
      case "\x03":
        return { kind: "exit", jumpBottom: true };
      default:
        return { kind: "ignore" };
    }
  }
  return { kind: "ignore" };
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
    //    Supported directly by Termux Extra Keys (ALT + arrows)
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
        else events.push({ kind: "raw", raw: seq });
        i += seq.length;
        continue;
      }
    }

    // 6. Alt + single key (\x1b + char) -> lossless raw passthrough (e.g. Alt+Backspace in path input, agy Alt chords)
    if (rest[0] === "\x1b" && rest.length >= 2 && rest[1] !== "\x1b" && rest[1] !== "[") {
      const seq = rest.slice(0, 2);
      events.push({ kind: "raw", raw: seq });
      i += 2;
      continue;
    }

    // 7. Single-byte control / printable UTF-8 codepoint
    const cp = chunk.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;

    if (ch === "\x07") {
      // Ctrl+G -> effortless CC Sidebar ↔ Session PTY focus toggle
      events.push({ kind: "global", action: "toggle-focus", raw: ch });
    } else if (ch === "\x06") {
      // Ctrl+F -> swap between Full Screen Mode and Split Screen Mode
      events.push({ kind: "global", action: "toggle-fullscreen", raw: ch });
    } else if (ch === "\x10") {
      // Ctrl+P -> quick-switch previous session
      events.push({ kind: "global", action: "quick-prev", raw: ch });
    } else if (ch === "\x0e") {
      // Ctrl+N -> quick-switch next session
      events.push({ kind: "global", action: "quick-next", raw: ch });
    } else if (ch === "\x14") {
      // Ctrl+T -> open New Session launcher
      events.push({ kind: "global", action: "new-session", raw: ch });
    } else if (ch === "\x18") {
      // Ctrl+X -> leader prefix for secondary global actions (Help, Scroll, Width, Detach, passthrough)
      events.push({ kind: "global", action: "leader-prefix", raw: ch });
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
  // Alt+Arrows: \x1b[1;3D, \x1b[3D (Termux Extra Keys ALT + arrows)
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

  // Kitty keyboard protocol CSI-u equivalents for our 6 global Ctrl+<letter> chords
  if (seq === "\x1b[103;5u") {
    return { kind: "global", action: "toggle-focus", raw: seq }; // Ctrl+G
  }
  if (seq === "\x1b[102;5u") {
    return { kind: "global", action: "toggle-fullscreen", raw: seq }; // Ctrl+F
  }
  if (seq === "\x1b[112;5u") {
    return { kind: "global", action: "quick-prev", raw: seq }; // Ctrl+P
  }
  if (seq === "\x1b[110;5u") {
    return { kind: "global", action: "quick-next", raw: seq }; // Ctrl+N
  }
  if (seq === "\x1b[116;5u") {
    return { kind: "global", action: "new-session", raw: seq }; // Ctrl+T
  }
  if (seq === "\x1b[120;5u") {
    return { kind: "global", action: "leader-prefix", raw: seq }; // Ctrl+X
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

  return { kind: "raw", raw: seq };
}
