import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HELP_TEXT,
  loadUserConfig,
  parseCliArgs,
  SKIP_PERMISSIONS_FLAG,
} from "../src/main.ts";

describe("CLI args and user config", () => {
  test("defaults to empty agyArgs when config file does not exist", () => {
    const parsed = parseCliArgs(
      [],
      "/tmp/nonexistent-agy-cc-config.json",
      "/tmp/nonexistent-agy-cc-state.json"
    );
    expect("help" in parsed).toBe(false);
    if ("help" in parsed) return;
    expect(parsed.agyArgs).toEqual([]);
    expect(parsed.sidebarWidth).toBe(52);
  });

  test("restores persisted sidebarWidth from state.json when not set in config", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-cc-state-"));
    try {
      const statePath = join(dir, "state.json");
      writeFileSync(statePath, JSON.stringify({ sidebarWidth: 64, readTimes: {} }));
      const parsed = parseCliArgs([], "/tmp/nonexistent-agy-cc-config.json", statePath);
      expect("help" in parsed).toBe(false);
      if ("help" in parsed) return;
      expect(parsed.sidebarWidth).toBe(64);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loads dangerouslySkipPermissions and agyArgs from config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-cc-cfg-"));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          dangerouslySkipPermissions: true,
          agyArgs: ["--mode", "auto"],
          groupMode: "grouped",
          sidebarWidth: 50,
        })
      );

      expect(loadUserConfig(cfgPath).dangerouslySkipPermissions).toBe(true);

      const parsed = parseCliArgs([], cfgPath);
      expect("help" in parsed).toBe(false);
      if ("help" in parsed) return;
      expect(parsed.agyArgs).toEqual([SKIP_PERMISSIONS_FLAG, "--mode", "auto"]);
      expect(parsed.groupMode).toBe("grouped");
      expect(parsed.sidebarWidth).toBe(50);

      // CLI --no-dangerously-skip-permissions overrides config
      const safe = parseCliArgs(["--no-dangerously-skip-permissions"], cfgPath);
      expect("help" in safe).toBe(false);
      if ("help" in safe) return;
      expect(safe.agyArgs).toEqual(["--mode", "auto"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports CLI --dangerously-skip-permissions, --new, --archived, --starred, and -- passthrough", () => {
    const parsed = parseCliArgs(
      [
        SKIP_PERMISSIONS_FLAG,
        "--new",
        "~/workspace/demo",
        "--archived",
        "--starred",
        "--",
        "--effort",
        "high",
      ],
      "/tmp/nonexistent-agy-cc-config.json"
    );
    expect("help" in parsed).toBe(false);
    if ("help" in parsed) return;
    expect(parsed.agyArgs).toEqual([SKIP_PERMISSIONS_FLAG, "--effort", "high"]);
    expect(parsed.newSessionDir).toBe("~/workspace/demo");
    expect(parsed.showArchived).toBe(true);
    expect(parsed.showStarredOnly).toBe(true);
  });

  test("supports 'agy-cc help', '-h', and '--help' with status icons and keybindings", () => {
    expect(parseCliArgs(["help"])).toEqual({ help: true });
    expect(parseCliArgs(["-h"])).toEqual({ help: true });
    expect(parseCliArgs(["--help"])).toEqual({ help: true });

    expect(HELP_TEXT).toContain("Status Icons:");
    for (const glyph of ["?", "!", "◐", "★", "●", "•", "·", "○", "✕", "*"]) {
      expect(HELP_TEXT).toContain(glyph);
    }
    expect(HELP_TEXT).toContain("--fullscreen");
    expect(HELP_TEXT).toContain("--split");
    expect(HELP_TEXT).toContain("--starred");
    expect(HELP_TEXT).toContain("s Star");
    expect(HELP_TEXT).toContain("Z Hide");
    expect(HELP_TEXT).toContain("Ctrl+F");
    expect(HELP_TEXT).toContain("Ctrl+P / Ctrl+N");
    expect(HELP_TEXT).toContain("Ctrl+T");
    expect(HELP_TEXT).toContain("Ctrl+X → h / ?");
    expect(HELP_TEXT).toContain("? Help");
    for (const legacy of ["F1", "F2", "F3", "Del Hide", "Ctrl+\\", "Shift+PgUp", "Shift+↑"]) {
      expect(HELP_TEXT).not.toContain(legacy);
    }
  });

  test("supports --fullscreen / --split CLI flags, config viewMode, and state.json viewMode persistence", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-cc-viewmode-"));
    try {
      const statePath = join(dir, "state.json");
      const cfgPath = join(dir, "config.json");
      writeFileSync(statePath, JSON.stringify({ viewMode: "fullscreen", readTimes: {} }));

      // Restores persisted viewMode from state.json
      const fromState = parseCliArgs([], "/tmp/nonexistent-agy-cc-config.json", statePath);
      expect("help" in fromState).toBe(false);
      if ("help" in fromState) return;
      expect(fromState.viewMode).toBe("fullscreen");
      expect(fromState.viewModeExplicit).toBe(false);

      // Config fullscreenMode boolean overrides state.json
      writeFileSync(cfgPath, JSON.stringify({ fullscreenMode: false }));
      const fromCfg = parseCliArgs([], cfgPath, statePath);
      expect("help" in fromCfg).toBe(false);
      if ("help" in fromCfg) return;
      expect(fromCfg.viewMode).toBe("split");

      // Explicit CLI --fullscreen / --split overrides config & sets viewModeExplicit
      const cliFull = parseCliArgs(["--fullscreen"], cfgPath, statePath);
      expect("help" in cliFull).toBe(false);
      if ("help" in cliFull) return;
      expect(cliFull.viewMode).toBe("fullscreen");
      expect(cliFull.viewModeExplicit).toBe(true);

      const cliSplit = parseCliArgs(["--split"], cfgPath, statePath);
      expect("help" in cliSplit).toBe(false);
      if ("help" in cliSplit) return;
      expect(cliSplit.viewMode).toBe("split");
      expect(cliSplit.viewModeExplicit).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
