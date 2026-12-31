import { describe, expect, test } from "bun:test";
import {
  parseInputChunk,
  resolveLeaderEvent,
  resolveScrollModeEvent,
  translateSgrMouse,
} from "../src/input.ts";

describe("input parser", () => {
  test("parses Termux/mobile-friendly Ctrl global chords and Alt+Arrow Extra Keys", () => {
    // 6 direct mobile-safe Ctrl+<letter> global hotkeys (raw bytes + Kitty CSI-u)
    expect(parseInputChunk("\x07")).toEqual([
      { kind: "global", action: "toggle-focus", raw: "\x07" },
    ]);
    expect(parseInputChunk("\x1b[103;5u")).toEqual([
      { kind: "global", action: "toggle-focus", raw: "\x1b[103;5u" },
    ]);
    expect(parseInputChunk("\x06")).toEqual([
      { kind: "global", action: "toggle-fullscreen", raw: "\x06" },
    ]);
    expect(parseInputChunk("\x1b[102;5u")).toEqual([
      { kind: "global", action: "toggle-fullscreen", raw: "\x1b[102;5u" },
    ]);
    expect(parseInputChunk("\x10")).toEqual([
      { kind: "global", action: "quick-prev", raw: "\x10" },
    ]);
    expect(parseInputChunk("\x1b[112;5u")).toEqual([
      { kind: "global", action: "quick-prev", raw: "\x1b[112;5u" },
    ]);
    expect(parseInputChunk("\x0e")).toEqual([
      { kind: "global", action: "quick-next", raw: "\x0e" },
    ]);
    expect(parseInputChunk("\x1b[110;5u")).toEqual([
      { kind: "global", action: "quick-next", raw: "\x1b[110;5u" },
    ]);
    expect(parseInputChunk("\x14")).toEqual([
      { kind: "global", action: "new-session", raw: "\x14" },
    ]);
    expect(parseInputChunk("\x1b[116;5u")).toEqual([
      { kind: "global", action: "new-session", raw: "\x1b[116;5u" },
    ]);
    expect(parseInputChunk("\x18")).toEqual([
      { kind: "global", action: "leader-prefix", raw: "\x18" },
    ]);
    expect(parseInputChunk("\x1b[120;5u")).toEqual([
      { kind: "global", action: "leader-prefix", raw: "\x1b[120;5u" },
    ]);

    // Termux Extra Keys ALT + arrows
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

    // Delete stays special ONLY for text-input editing (e.g. New Session path bar); sidebar ignores it
    expect(parseInputChunk("\x1b[3~")).toEqual([
      { kind: "special", name: "delete", raw: "\x1b[3~" },
    ]);
    // Plain '?' and 'Z' stay raw for PTY passthrough (sidebar handles them directly)
    expect(parseInputChunk("?")).toEqual([{ kind: "raw", raw: "?" }]);
    expect(parseInputChunk("Z")).toEqual([{ kind: "raw", raw: "Z" }]);
  });

  test("does NOT intercept removed legacy desktop hotkeys (F1-F3, Ctrl+\\, Ctrl+Space, Ctrl+Tab, Alt+N/Q/-/=/?, Shift+PgUp/Arrow)", () => {
    const legacySeqs = [
      // F1 / F2 / F3 (SS3, CSI, Kitty)
      "\x1bOP",
      "\x1bOQ",
      "\x1bOR",
      "\x1b[11~",
      "\x1b[12~",
      "\x1b[13~",
      "\x1b[1;1P",
      "\x1b[1;1Q",
      "\x1b[1;1R",
      "\x1b[57364u",
      "\x1b[57366u",
      // Ctrl+\, Ctrl+Space, Ctrl+Tab
      "\x1c",
      "\x00",
      "\x1b[32;5u",
      "\x1b[27;5;9~",
      "\x1b[9;5u",
      // Legacy Alt+key chords
      "\x1bn",
      "\x1bq",
      "\x1b-",
      "\x1b=",
      "\x1b?",
      "\x1b[63;3u",
      "\x1b[110;3u",
      "\x1b[113;3u",
      // Legacy Shift+Alt / Ctrl+Alt / Shift+PgUp / Shift+Arrow
      "\x1b[1;4D",
      "\x1b[1;4C",
      "\x1b[1;7D",
      "\x1b[1;7C",
      "\x1b[5;2~",
      "\x1b[6;2~",
      "\x1b[1;2A",
      "\x1b[1;2B",
    ];
    for (const seq of legacySeqs) {
      expect(parseInputChunk(seq)).toEqual([{ kind: "raw", raw: seq }]);
    }
  });

  test("resolves Ctrl+X leader follow-up keys including agy Ctrl+G / Ctrl+X passthrough", () => {
    // Single-chunk Ctrl+X + h parses as leader-prefix followed by raw 'h'
    const chunkEvents = parseInputChunk("\x18h");
    expect(chunkEvents).toEqual([
      { kind: "global", action: "leader-prefix", raw: "\x18" },
      { kind: "raw", raw: "h" },
    ]);
    expect(resolveLeaderEvent(chunkEvents[1]!)).toEqual({
      kind: "action",
      action: "toggle-help",
    });

    expect(resolveLeaderEvent(parseInputChunk("?")[0]!)).toEqual({
      kind: "action",
      action: "toggle-help",
    });
    expect(resolveLeaderEvent(parseInputChunk("u")[0]!)).toEqual({
      kind: "action",
      action: "scroll-up",
    });
    expect(resolveLeaderEvent(parseInputChunk("d")[0]!)).toEqual({
      kind: "action",
      action: "scroll-down",
    });
    expect(resolveLeaderEvent(parseInputChunk("\x1b[A")[0]!)).toEqual({
      kind: "action",
      action: "scroll-up",
    });
    expect(resolveLeaderEvent(parseInputChunk("\x1b[6~")[0]!)).toEqual({
      kind: "action",
      action: "scroll-down",
    });
    expect(resolveLeaderEvent(parseInputChunk("-")[0]!)).toEqual({
      kind: "action",
      action: "resize-shrink",
    });
    expect(resolveLeaderEvent(parseInputChunk("=")[0]!)).toEqual({
      kind: "action",
      action: "resize-grow",
    });
    expect(resolveLeaderEvent(parseInputChunk("0")[0]!)).toEqual({
      kind: "action",
      action: "resize-reset",
    });
    expect(resolveLeaderEvent(parseInputChunk("q")[0]!)).toEqual({
      kind: "action",
      action: "quit",
    });
    expect(resolveLeaderEvent(parseInputChunk("f")[0]!)).toEqual({
      kind: "action",
      action: "toggle-fullscreen",
    });
    expect(resolveLeaderEvent(parseInputChunk("n")[0]!)).toEqual({
      kind: "action",
      action: "new-session",
    });
    expect(resolveLeaderEvent(parseInputChunk("p")[0]!)).toEqual({
      kind: "action",
      action: "quick-prev",
    });
    expect(resolveLeaderEvent(parseInputChunk("j")[0]!)).toEqual({
      kind: "action",
      action: "quick-next",
    });

    // Passthrough literal Ctrl+G (`^X g` or `^X ^G`) and literal Ctrl+X (`^X ^X`) to agy
    expect(resolveLeaderEvent(parseInputChunk("g")[0]!)).toEqual({
      kind: "passthrough",
      data: "\x07",
    });
    expect(resolveLeaderEvent(parseInputChunk("\x07")[0]!)).toEqual({
      kind: "passthrough",
      data: "\x07",
    });
    expect(resolveLeaderEvent(parseInputChunk("\x18")[0]!)).toEqual({
      kind: "passthrough",
      data: "\x18",
    });

    // Cancel & delegation
    expect(resolveLeaderEvent(parseInputChunk("\x1b")[0]!)).toEqual({
      kind: "cancel",
      silent: true,
    });
    expect(resolveLeaderEvent(parseInputChunk("z")[0]!)).toEqual({
      kind: "cancel",
      silent: false,
    });
    expect(resolveLeaderEvent(parseInputChunk("\x06")[0]!)).toEqual({
      kind: "delegate",
    });
    expect(resolveLeaderEvent(parseInputChunk("\x1b[<0;10;5M")[0]!)).toEqual({
      kind: "delegate",
    });
  });

  test("resolves PTY scroll-repeat mode keys cleanly", () => {
    expect(resolveScrollModeEvent(parseInputChunk("u")[0]!)).toEqual({
      kind: "scroll",
      unit: "lines",
      direction: 1,
    });
    expect(resolveScrollModeEvent(parseInputChunk("d")[0]!)).toEqual({
      kind: "scroll",
      unit: "lines",
      direction: -1,
    });
    expect(resolveScrollModeEvent(parseInputChunk("\x15")[0]!)).toEqual({
      kind: "scroll",
      unit: "lines",
      direction: 1,
    });
    expect(resolveScrollModeEvent(parseInputChunk("\x04")[0]!)).toEqual({
      kind: "scroll",
      unit: "lines",
      direction: -1,
    });
    expect(resolveScrollModeEvent(parseInputChunk("\x1b[5~")[0]!)).toEqual({
      kind: "scroll",
      unit: "page",
      direction: 1,
    });
    expect(resolveScrollModeEvent(parseInputChunk(" ")[0]!)).toEqual({
      kind: "scroll",
      unit: "page",
      direction: -1,
    });
    for (const exitKey of ["\x1b", "\r", "0", "G", "q", "\x03"]) {
      expect(resolveScrollModeEvent(parseInputChunk(exitKey)[0]!)).toEqual({
        kind: "exit",
        jumpBottom: true,
      });
    }
    expect(resolveScrollModeEvent(parseInputChunk("\x07")[0]!)).toEqual({
      kind: "delegate",
    });
    expect(resolveScrollModeEvent(parseInputChunk("a")[0]!)).toEqual({
      kind: "ignore",
    });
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
