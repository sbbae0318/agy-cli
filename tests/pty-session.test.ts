import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOsc7501, PtySession } from "../src/pty-session.ts";
import { computeLayout, renderXtermRow } from "../src/renderer.ts";
import { stripAnsi } from "../src/unicode.ts";

describe("OSC 7501 parser", () => {
  test("handles probe, colon PSP, semicolon/ampersand key-value, clear, and JSON payloads", () => {
    expect(parseOsc7501("?")).toEqual({ isProbe: true });
    expect(parseOsc7501("?:states=idle,working")).toEqual({ isProbe: true });
    expect(parseOsc7501("state=working;title=Build Pipeline")).toEqual({
      state: "working",
      title: "Build Pipeline",
    });
    expect(
      parseOsc7501("state=blocked:kind=permission:app=antigravity:msg=VHJ1c3Q=")
    ).toEqual({
      state: "blocked",
      kind: "permission",
      msg: "VHJ1c3Q=",
    });
    expect(
      parseOsc7501("state=working:title=Build: API v2:msg=step:1")
    ).toEqual({
      state: "working",
      title: "Build: API v2",
      msg: "step:1",
    });
    expect(parseOsc7501("state=clear:app=antigravity")).toEqual({
      state: "idle",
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

  test("replies to OSC 7501 probe, injects AGY_CC_PTY_ID env, and cleans up pty-state on dispose", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "agy-cc-pty-state-"));
    const pty = new PtySession({
      key: "probe-pty",
      ptyId: "pty-probe-test-1",
      ptyStateDir: stateDir,
      command: [
        "sh",
        "-c",
        // Disable local echo, emit OSC 7501 probe, read back reply containing `7501;?`, then emit colon-delimited state=working
        'stty -echo raw; printf "\\033]7501;?\\007"; reply=$(dd bs=128 count=1 2>/dev/null); case "$reply" in *7501\\;?*) printf "\\033]7501;state=working:app=antigravity\\007";; esac; printf "ENV:%s|%s\\r\\n" "$AGY_CC_PTY_ID" "$AGY_CC_PTY_STATE_DIR"; sleep 0.3',
      ],
      cwd: "/tmp",
      cols: 80,
      rows: 10,
      onUpdate: () => {},
    });

    const stateFile = join(stateDir, "pty-probe-test-1.json");
    writeFileSync(stateFile, JSON.stringify({ ptyId: "pty-probe-test-1" }), "utf8");

    try {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !pty.hasOsc7501) {
        await Bun.sleep(25);
      }

      expect(pty.hasOsc7501).toBe(true);
      expect(pty.runState).toBe("working");
      expect(pty.getPid()).toBeGreaterThan(0);

      // Verify AGY_CC_PTY_ID & AGY_CC_PTY_STATE_DIR env injection
      const rowDeadline = Date.now() + 2000;
      let screen = "";
      while (Date.now() < rowDeadline) {
        screen = Array.from({ length: 10 }, (_, y) => stripAnsi(renderXtermRow(pty, y, 80))).join("\n");
        if (screen.includes("ENV:pty-probe-test-1|")) break;
        await Bun.sleep(25);
      }
      expect(screen).toContain(`ENV:pty-probe-test-1|${stateDir}`);
      expect(existsSync(stateFile)).toBe(true);
    } finally {
      pty.dispose();
    }

    expect(existsSync(stateFile)).toBe(false);
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("tracks OSC 7501 blockedKind (question/permission/auth) and preserves it across bridge heartbeats", async () => {
    const pty = new PtySession({
      key: "kind-pty",
      command: [
        "sh",
        "-c",
        'printf "\\033]7501;state=blocked:kind=question:app=antigravity\\007"; sleep 0.25; printf "\\033]7501;state=working:app=antigravity\\007"; sleep 0.25',
      ],
      cwd: "/tmp",
      cols: 60,
      rows: 10,
      onUpdate: () => {},
    });

    try {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && pty.runState !== "blocked") {
        await Bun.sleep(15);
      }
      expect(pty.hasOsc7501).toBe(true);
      expect(pty.runState).toBe("blocked");
      expect(pty.blockedKind).toBe("question");
      expect(pty.osc7501UpdatedAtMs).toBeGreaterThan(0);
      expect(pty.osc7501ClearedBlockedAtMs).toBe(0);

      // A periodic statusLine bridge heartbeat reporting idle MUST NOT clobber active OSC 7501 question state
      pty.applyBridgeSnapshot({
        ptyId: pty.ptyId,
        conversationId: "kind-pty",
        conversationTitle: "",
        cwd: "/tmp",
        agentState: "idle",
        toolConfirmationPending: false,
        runningSubagents: 0,
        waitingSubagents: 0,
        taskCount: 0,
        contextPct: 73,
        contextEstimated: true,
        tsMs: Date.now() + 5000,
      });
      expect(pty.runState).toBe("blocked");
      expect(pty.blockedKind).toBe("question");
      expect(pty.contextPct).toBe(73);
      expect(pty.contextEstimated).toBe(true);

      // Transition back to working via OSC 7501 clears blockedKind and records osc7501ClearedBlockedAtMs
      const workDeadline = Date.now() + 3000;
      while (Date.now() < workDeadline && pty.runState !== "working") {
        await Bun.sleep(15);
      }
      expect(pty.runState).toBe("working");
      expect(pty.blockedKind).toBe("");
      expect(pty.osc7501ClearedBlockedAtMs).toBeGreaterThan(0);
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
