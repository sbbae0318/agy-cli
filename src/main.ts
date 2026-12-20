import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CommandCenterApp } from "./app.ts";
import {
  defaultAgyDataDir,
  defaultCwdMapPath,
  defaultUiStatePath,
  formatRelativeAge,
  loadSessionCatalog,
  loadUiState,
} from "./store.ts";
import { DEFAULT_SIDEBAR_WIDTH, type AppOptions, type GroupMode } from "./types.ts";
import { padLeftDisplay, padRightDisplay } from "./unicode.ts";

export const SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";

export interface UserConfig {
  agyBin?: string;
  agyArgs?: string[];
  dangerouslySkipPermissions?: boolean;
  groupMode?: GroupMode;
  sidebarWidth?: number;
  showAll?: boolean;
  pollIntervalMs?: number;
}

export function defaultConfigPath(homeDir = homedir()): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && xdg.trim()) {
    return join(xdg, "agy-cc", "config.json");
  }
  return join(homeDir, ".config", "agy-cc", "config.json");
}

export function loadUserConfig(configPath: string): UserConfig {
  if (!configPath || !existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return {};
    const cfg: UserConfig = {};
    if (typeof raw.agyBin === "string" && raw.agyBin.trim()) {
      cfg.agyBin = raw.agyBin.trim();
    }
    if (Array.isArray(raw.agyArgs)) {
      cfg.agyArgs = raw.agyArgs.filter((x): x is string => typeof x === "string" && x.length > 0);
    }
    if (typeof raw.dangerouslySkipPermissions === "boolean") {
      cfg.dangerouslySkipPermissions = raw.dangerouslySkipPermissions;
    }
    if (raw.groupMode === "flat" || raw.groupMode === "grouped") {
      cfg.groupMode = raw.groupMode;
    }
    if (typeof raw.sidebarWidth === "number" && Number.isFinite(raw.sidebarWidth)) {
      cfg.sidebarWidth = raw.sidebarWidth;
    }
    if (typeof raw.showAll === "boolean") {
      cfg.showAll = raw.showAll;
    }
    if (typeof raw.pollIntervalMs === "number" && Number.isFinite(raw.pollIntervalMs)) {
      cfg.pollIntervalMs = raw.pollIntervalMs;
    }
    return cfg;
  } catch {
    return {};
  }
}

const HELP_TEXT = `agy-cc — PTY-embedded Command Center for Google Antigravity CLI (agy)

Usage:
  agy-cc [options] [-- <extra agy flags...>]

Options:
  --list                             Print aligned session table and exit
  --json                             Print discovered sessions as JSON and exit
  --open <id-prefix>                 Immediately open & attach matching session on launch
  --grouped                          Start sidebar grouped by project folder
  --flat                             Start sidebar in flat aligned mode (default)
  --sidebar-width <N>                Initial sidebar width in columns (default: 52)
  --all                              Include subagent / workflow conversations
  --poll-ms <N>                      Catalog refresh interval in ms (default: 3000)
  --dangerously-skip-permissions     Pass --dangerously-skip-permissions to child agy sessions
  --no-dangerously-skip-permissions  Disable --dangerously-skip-permissions even if set in config
  --config <path>                    Override config file (default: ~/.config/agy-cc/config.json)
  --agy-bin <path>                   Override agy binary (default: agy)
  --data-dir <path>                  Override AGY data dir (default: ~/.gemini/antigravity-cli)
  -h, --help                         Show this help

Config (~/.config/agy-cc/config.json):
  { "dangerouslySkipPermissions": true, "agyArgs": [], "groupMode": "flat" }

Keybindings:
  Alt+← / Alt+→          Switch focus / step layout (List ↔ Split ↔ Fullscreen PTY)
  Alt+↑ / Alt+↓          Quick-switch to prev/next session from anywhere
  Alt+- / Alt+=          Shrink / widen left CC sidebar (or drag │ divider with mouse)
  Ctrl+\\                 Toggle sidebar (Split ↔ Fullscreen PTY)
  Ctrl+G                 Fallback focus toggle (Sidebar ↔ PTY)
  Shift+PgUp / PgDn      Scroll right-pane PTY scrollback history
  Sidebar: ↑↓/jk Move · Enter/→ Attach · / Filter · g Group · [/]= Resize · n New · x Stop · q Quit
`;

export function parseCliArgs(
  argv: string[],
  configPathOverride?: string,
  statePathOverride?: string
): AppOptions | { help: true } {
  // Pre-scan for --config and --help before applying config defaults
  let configPath =
    configPathOverride ?? process.env.AGY_CC_CONFIG ?? defaultConfigPath();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (arg === "-h" || arg === "--help") {
      return { help: true };
    }
    if (arg === "--config" && argv[i + 1]) {
      configPath = argv[++i]!;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    }
  }

  const statePath = statePathOverride ?? defaultUiStatePath();
  const uiState = loadUiState(statePath);
  const cfg = loadUserConfig(configPath);
  const agyArgs: string[] = [...(cfg.agyArgs ?? [])];
  if (cfg.dangerouslySkipPermissions && !agyArgs.includes(SKIP_PERMISSIONS_FLAG)) {
    agyArgs.unshift(SKIP_PERMISSIONS_FLAG);
  }

  const initialWidth =
    cfg.sidebarWidth ?? uiState.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH;

  const opts: AppOptions = {
    agyDataDir: defaultAgyDataDir(),
    cwdMapPath: defaultCwdMapPath(),
    statePath,
    agyBin: process.env.AGY_BIN || cfg.agyBin || "agy",
    agyArgs,
    groupMode: cfg.groupMode ?? "flat",
    sidebarWidth: Math.max(28, initialWidth),
    showAll: cfg.showAll ?? false,
    pollIntervalMs: Math.max(500, cfg.pollIntervalMs ?? 3000),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      for (const extra of argv.slice(i + 1)) {
        if (!opts.agyArgs.includes(extra)) opts.agyArgs.push(extra);
      }
      break;
    } else if (arg === "--config" && argv[i + 1]) {
      i++;
    } else if (arg.startsWith("--config=")) {
      // handled above
    } else if (arg === "--list") {
      opts.listOnly = true;
    } else if (arg === "--json") {
      opts.jsonOnly = true;
    } else if (arg === "--grouped") {
      opts.groupMode = "grouped";
    } else if (arg === "--flat") {
      opts.groupMode = "flat";
    } else if (arg === "--all") {
      opts.showAll = true;
    } else if (arg === SKIP_PERMISSIONS_FLAG) {
      if (!opts.agyArgs.includes(SKIP_PERMISSIONS_FLAG)) {
        opts.agyArgs.unshift(SKIP_PERMISSIONS_FLAG);
      }
    } else if (arg === "--no-dangerously-skip-permissions") {
      opts.agyArgs = opts.agyArgs.filter((a) => a !== SKIP_PERMISSIONS_FLAG);
    } else if (arg === "--open" && argv[i + 1]) {
      opts.openPrefix = argv[++i];
    } else if (arg.startsWith("--open=")) {
      opts.openPrefix = arg.slice("--open=".length);
    } else if (arg === "--sidebar-width" && argv[i + 1]) {
      opts.sidebarWidth = Math.max(28, Number(argv[++i]) || DEFAULT_SIDEBAR_WIDTH);
    } else if (arg === "--poll-ms" && argv[i + 1]) {
      opts.pollIntervalMs = Math.max(500, Number(argv[++i]) || 3000);
    } else if (arg === "--agy-bin" && argv[i + 1]) {
      opts.agyBin = argv[++i]!;
    } else if (arg === "--data-dir" && argv[i + 1]) {
      opts.agyDataDir = argv[++i]!;
    }
  }

  return opts;
}

function printSessionTable(opts: AppOptions): void {
  const uiState = loadUiState(opts.statePath);
  const sessions = loadSessionCatalog({
    agyDataDir: opts.agyDataDir,
    cwdMapPath: opts.cwdMapPath,
    readTimes: uiState.readTimes,
    includeSubagents: opts.showAll,
  });
  const cols = process.stdout.columns || 120;
  const folderW = 14;
  const repW = 4;
  const rdW = 4;
  const idW = 8;
  const statusW = 1;
  // format: `  <folder> | <title>  <status> <rep> <rd>  <id>`
  const titleW = Math.max(16, cols - (2 + folderW + 3 + 2 + statusW + 1 + repW + 1 + rdW + 2 + idW));
  const now = Date.now();

  console.log(
    `  ${padRightDisplay("PROJECT", folderW)} | ` +
      `${padRightDisplay("SESSION", titleW)}  ` +
      `  ${padLeftDisplay("REP", repW)} ${padLeftDisplay("RD", rdW)}  ` +
      `ID`
  );
  for (const s of sessions) {
    const st = s.dbStatus === "CASCADE_RUN_STATUS_RUNNING" ? "◐" : "·";
    const row =
      `  ${padRightDisplay(s.folder, folderW, ".")} | ` +
      `${padRightDisplay(s.title, titleW)}  ` +
      `${st} ${padLeftDisplay(formatRelativeAge(s.lastReplyAtMs, now), repW)} ` +
      `${padLeftDisplay(formatRelativeAge(s.lastReadAtMs, now), rdW)}  ` +
      `${s.id.slice(0, idW)}`;
    console.log(row);
  }
}

function printSessionJson(opts: AppOptions): void {
  const uiState = loadUiState(opts.statePath);
  const sessions = loadSessionCatalog({
    agyDataDir: opts.agyDataDir,
    cwdMapPath: opts.cwdMapPath,
    readTimes: uiState.readTimes,
    includeSubagents: opts.showAll,
  });
  console.log(JSON.stringify(sessions, null, 2));
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv);
  if ("help" in parsed) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (parsed.jsonOnly) {
    printSessionJson(parsed);
    return;
  }
  if (parsed.listOnly) {
    printSessionTable(parsed);
    return;
  }

  const app = new CommandCenterApp(parsed);
  await app.start();
}

if (import.meta.main) {
  await main();
}
