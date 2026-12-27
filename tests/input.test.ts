import { describe, expect, test } from "bun:test";
import { parseInputChunk, translateSgrMouse } from "../src/input.ts";

describe("input parser", () => {
  test("parses Alt+Arrow variants into global navigation actions", () => {
    expect(parseInputChunk("\x1b[1;3D")).toEqual([
      { kind: "global", action: "nav-left", raw: "\x1b[1;3D" },
    ]);
    expect(parseInputChunk("\x1b[1;3C")).toEqual([
      { kind: "global", action: "nav-right", raw: "\x1b[1;3C" },
    ]);
    expect(parseInputChunk("\x1b\x1b[A")).toEqual([
      { kind: "global", action: "quick-prev", raw: "\x1b\x1b[A" },
    ]);
    expect(parseInputChunk("\x1b\x1b[B")).toEqual([
      { kind: "global", action: "quick-next", raw: "\x1b\x1b[B" },
    ]);
    expect(parseInputChunk("\x1c")).toEqual([
      { kind: "global", action: "toggle-fullscreen", raw: "\x1c" },
    ]);
    // F3 (SS3, CSI, Kitty) swaps between Full Screen Mode and Split Screen Mode
    expect(parseInputChunk("\x1bOR")).toEqual([
      { kind: "global", action: "toggle-fullscreen", raw: "\x1bOR" },
    ]);
    expect(parseInputChunk("\x1b[13~")).toEqual([
      { kind: "global", action: "toggle-fullscreen", raw: "\x1b[13~" },
    ]);
    expect(parseInputChunk("\x1b[1;1R")).toEqual([
      { kind: "global", action: "toggle-fullscreen", raw: "\x1b[1;1R" },
    ]);
    expect(parseInputChunk("\x1b[57366u")).toEqual([
      { kind: "global", action: "toggle-fullscreen", raw: "\x1b[57366u" },
    ]);
    expect(parseInputChunk("\x07")).toEqual([
      { kind: "global", action: "toggle-focus", raw: "\x07" },
    ]);
    expect(parseInputChunk("\x1b-")).toEqual([
      { kind: "global", action: "resize-shrink", raw: "\x1b-" },
    ]);
    expect(parseInputChunk("\x1b=")).toEqual([
      { kind: "global", action: "resize-grow", raw: "\x1b=" },
    ]);
    expect(parseInputChunk("\x1b[1;4D")).toEqual([
      { kind: "global", action: "resize-shrink", raw: "\x1b[1;4D" },
    ]);
    expect(parseInputChunk("\x1b[1;4C")).toEqual([
      { kind: "global", action: "resize-grow", raw: "\x1b[1;4C" },
    ]);
    expect(parseInputChunk("\x1bn")).toEqual([
      { kind: "global", action: "new-session", raw: "\x1bn" },
    ]);
    expect(parseInputChunk("\x1b[110;3u")).toEqual([
      { kind: "global", action: "new-session", raw: "\x1b[110;3u" },
    ]);
    expect(parseInputChunk("\x1b[3~")).toEqual([
      { kind: "special", name: "delete", raw: "\x1b[3~" },
    ]);
    // Easy CC <-> Session focus toggles: Ctrl+Space, F2 (SS3 & CSI), Ctrl+Tab
    expect(parseInputChunk("\x00")).toEqual([
      { kind: "global", action: "toggle-focus", raw: "\x00" },
    ]);
    expect(parseInputChunk("\x1bOQ")).toEqual([
      { kind: "global", action: "toggle-focus", raw: "\x1bOQ" },
    ]);
    expect(parseInputChunk("\x1b[12~")).toEqual([
      { kind: "global", action: "toggle-focus", raw: "\x1b[12~" },
    ]);
    expect(parseInputChunk("\x1b[27;5;9~")).toEqual([
      { kind: "global", action: "toggle-focus", raw: "\x1b[27;5;9~" },
    ]);
    expect(parseInputChunk("\x1b[9;5u")).toEqual([
      { kind: "global", action: "toggle-focus", raw: "\x1b[9;5u" },
    ]);
    // Help toggle shortcuts: F1 (SS3, CSI, Kitty) and Alt+? (standard & Kitty)
    expect(parseInputChunk("\x1bOP")).toEqual([
      { kind: "global", action: "toggle-help", raw: "\x1bOP" },
    ]);
    expect(parseInputChunk("\x1b[11~")).toEqual([
      { kind: "global", action: "toggle-help", raw: "\x1b[11~" },
    ]);
    expect(parseInputChunk("\x1b[1;1P")).toEqual([
      { kind: "global", action: "toggle-help", raw: "\x1b[1;1P" },
    ]);
    expect(parseInputChunk("\x1b[57364u")).toEqual([
      { kind: "global", action: "toggle-help", raw: "\x1b[57364u" },
    ]);
    expect(parseInputChunk("\x1b?")).toEqual([
      { kind: "global", action: "toggle-help", raw: "\x1b?" },
    ]);
    expect(parseInputChunk("\x1b[63;3u")).toEqual([
      { kind: "global", action: "toggle-help", raw: "\x1b[63;3u" },
    ]);
    // Plain '?' stays raw so it still types '?' inside live PTY prompts (sidebar handles '?' separately)
    expect(parseInputChunk("?")).toEqual([{ kind: "raw", raw: "?" }]);
    // Shift+Up / Shift+Down for manual project group reordering
    expect(parseInputChunk("\x1b[1;2A")).toEqual([
      { kind: "special", name: "shift-up", raw: "\x1b[1;2A" },
    ]);
    expect(parseInputChunk("\x1b[1;2B")).toEqual([
      { kind: "special", name: "shift-down", raw: "\x1b[1;2B" },
    ]);
  });

  test("preserves Korean UTF-8 and agy special sequences like Shift+Tab", () => {
    const events = parseInputChunk("한글\x1b[Z");
    expect(events).toEqual([
      { kind: "raw", raw: "한" },
      { kind: "raw", raw: "글" },
      { kind: "raw", raw: "\x1b[Z" },
    ]);
  });

  test("parses bracketed paste cleanly", () => {
    const evs = parseInputChunk("\x1b[200~hello\nworld\x1b[201~");
    expect(evs).toEqual([
      {
        kind: "paste",
        text: "hello\nworld",
        raw: "\x1b[200~hello\nworld\x1b[201~",
      },
    ]);
  });

  test("parses and translates SGR mouse events", () => {
    const evs = parseInputChunk("\x1b[<0;55;12M");
    expect(evs).toEqual([
      {
        kind: "mouse",
        button: 0,
        x: 55,
        y: 12,
        release: false,
        raw: "\x1b[<0;55;12M",
      },
    ]);
    expect(translateSgrMouse(0, 55, 12, false, 47, 0)).toBe("\x1b[<0;8;12M");
  });
});
