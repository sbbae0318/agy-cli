import { describe, expect, test } from "bun:test";
import { parseOsc7501, PtySession } from "../src/pty-session.ts";
import { computeLayout, renderXtermRow } from "../src/renderer.ts";
import { stripAnsi } from "../src/unicode.ts";

describe("OSC 7501 parser", () => {
  test("handles probe, key-value, and JSON payloads", () => {
    expect(parseOsc7501("?")).toEqual({ isProbe: true });
    expect(parseOsc7501("state=working;title=Build Pipeline")).toEqual({
      state: "working",
      title: "Build Pipeline",
    });
    expect(
      parseOsc7501('{"state":"blocked","title":"Needs approval"}')
    ).toEqual({
      state: "blocked",
      title: "Needs approval",
    });
  });
});

describe("PtySession + VT100 renderer integration", () => {
  test("streams TrueColor ANSI, Korean CJK wide chars, OSC 7501, and resize cleanly", async () => {
    let updates = 0;
    let exitedCode: number | null = null;

    const pty = new PtySession({
      key: "test-pty",
      command: [
        "sh",
        "-c",
        'printf "\\033[38;2;88;166;255m안녕 AGY\\033[0m\\r\\n\\033]7501;state=working;title=LiveTitle\\007"; sleep 0.25',
      ],
      cwd: "/tmp",
      cols: 50,
      rows: 10,
      onUpdate: () => {
        updates += 1;
      },
      onExit: (code) => {
        exitedCode = code;
      },
    });

    try {
      // Wait for output and OSC 7501 state
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && pty.liveTitle !== "LiveTitle") {
        await Bun.sleep(25);
      }

      expect(updates).toBeGreaterThan(0);
      expect(pty.liveTitle).toBe("LiveTitle");
      expect(pty.runState).toBe("working");

      const row0 = renderXtermRow(pty, 0, 50);
      expect(row0).toContain("\x1b[38;2;88;166;255m");
      expect(stripAnsi(row0).trimEnd()).toBe("안녕 AGY");

      // Verify resize does not throw and updates emulator dimensions
      pty.resize(70, 18);
      expect(pty.getSize()).toEqual({ cols: 70, rows: 18 });

      // Wait for clean exit
      const exitDeadline = Date.now() + 3000;
      while (Date.now() < exitDeadline && pty.exitCode === null) {
        await Bun.sleep(25);
      }
      expect(pty.exitCode).toBe(0);
      expect(exitedCode as number | null).toBe(0);
      expect(pty.runState).toBe("exited");
    } finally {
      pty.dispose();
    }
  });

  test("computeLayout switches smoothly across split, list-only, pty-only, and narrow terminals", () => {
    const split = computeLayout(140, 40, "split", 52);
    expect(split.mode).toBe("split");
    expect(split.sidebarCols).toBe(52);
    expect(split.ptyX).toBe(53);
    expect(split.ptyCols).toBe(87);
    expect(split.ptyRows).toBe(39);

    // Resized wide sidebar allowed up to 75% while keeping right PTY >= 22 cols
    const wide = computeLayout(140, 40, "split", 96);
    expect(wide.sidebarCols).toBe(96);
    expect(wide.ptyCols).toBe(43);

    const narrow = computeLayout(60, 24, "split", 52);
    expect(narrow.mode).toBe("list-only");
    expect(narrow.sidebarCols).toBe(60);

    const full = computeLayout(140, 40, "pty-only", 52);
    expect(full.mode).toBe("pty-only");
    expect(full.ptyX).toBe(0);
    expect(full.ptyCols).toBe(140);
  });
});
