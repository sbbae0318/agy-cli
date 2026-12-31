import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CommandCenterApp } from "./app.ts";
import {
  enableDaemonWeb,
  ensureDaemonRunning,
  probeDaemonStatus,
  shutdownDaemon,
} from "./daemon-client.ts";
import { defaultDaemonSocketPath } from "./daemon-protocol.ts";
import { AgyDaemon } from "./daemon.ts";
import { effectiveSessionState } from "./renderer.ts";
import {
  defaultAgyDataDir,
  defaultCwdMapPath,
  defaultUiStatePath,
  formatRelativeAge,
  loadSessionCatalog,
  loadUiState,
} from "./store.ts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_WEB_PORT,
  type AppOptions,
  type GroupMode,
  type ViewMode,
} from "./types.ts";
import { padLeftDisplay, padRightDisplay } from "./unicode.ts";

export const SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";

export interface UserWebConfig {
  enabled?: boolean;
  host?: string;
  port?: number;
  token?: string;
  noAuth?: boolean;
}

export interface UserConfig {
  agyBin?: string;
  agyArgs?: string[];
  dangerouslySkipPermissions?: boolean;
  groupMode?: GroupMode;
  viewMode?: ViewMode;
  sidebarWidth?: number;
  showAll?: boolean;
  pollIntervalMs?: number;
  noDaemon?: boolean;
  web?: UserWebConfig;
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
    if (raw.viewMode === "fullscreen" || raw.viewMode === "split") {
      cfg.viewMode = raw.viewMode;
    } else if (typeof raw.fullscreenMode === "boolean") {
      cfg.viewMode = raw.fullscreenMode ? "fullscreen" : "split";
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
    if (typeof raw.noDaemon === "boolean") {
      cfg.noDaemon = raw.noDaemon;
    }
    if (raw.web && typeof raw.web === "object") {
      const w = raw.web as Record<string, unknown>;
      cfg.web = {
        enabled: typeof w.enabled === "boolean" ? w.enabled : undefined,
        host: typeof w.host === "string" && w.host.trim() ? w.host.trim() : undefined,
        port: typeof w.port === "number" && Number.isFinite(w.port) ? w.port : undefined,
        token: typeof w.token === "string" && w.token.trim() ? w.token.trim() : undefined,
        noAuth: typeof w.noAuth === "boolean" ? w.noAuth : undefined,
      };
    }
    return cfg;
  } catch {
    return {};
  }
}

export const HELP_TEXT = `agy-cc — PTY-embedded Command Center for Google Antigravity CLI (agy)

Usage:
  agy-cc [options] [-- <extra agy flags...>]
  agy-cc web [--web-host 0.0.0.0] [--web-port 4567]
  agy-cc status | kill | help

Daemon & Background Sessions:
  By default, agy-cc runs a lightweight background daemon so pressing q / Ctrl+X q
  detaches cleanly while live agy sessions KEEP RUNNING in the background.
  Run 'agy-cc' again to reattach instantly, or 'agy-cc --kill' to stop all sessions.

Options:
  --list                             Print aligned session table and exit
  --json                             Print discovered sessions as JSON and exit
  --open <id-prefix>                 Immediately open & attach matching session on launch
  --new <dir>                        Immediately launch a new agy session in <dir> (creates dir if needed)
  --grouped                          Start sidebar grouped by project folder
  --flat                             Start sidebar in flat aligned mode (default)
  --fullscreen                       Start in Full Screen Mode (AGY CC ↔ Session fullscreen only)
  --split                            Start in Split Screen Mode (side-by-side CC + Session)
  --sidebar-width <N>                Initial sidebar width in columns (default: 52)
  --all                              Include subagent / workflow conversations
  --starred                          Show starred/important sessions only (or filter --list/--json)
  --archived                         Show hidden/archived sessions view (or filter --list/--json)
  --status                           Show background daemon status, live sessions, and Web UI URL
  --kill, --stop-daemon              Stop background daemon and all running child agy PTYs
  --no-daemon                        Run standalone in-process (q terminates child PTYs)
  --web                              Enable Mobile/Desktop Web UI on the daemon (alongside TUI)
  --web-only                         Start/enable Web UI on daemon and print URL without TUI
  --web-host <addr>                  Web UI bind host (default: 127.0.0.1; use 0.0.0.0 for LAN/Tailscale)
  --web-port <N>                     Web UI port (default: 4567)
  --web-token <secret>               Custom Web UI auth token (auto-generated for non-loopback binds)
  --web-no-auth                      Disable Web UI token auth (only for trusted private networks)
  --poll-ms <N>                      Catalog refresh interval in ms (default: 3000)
  --dangerously-skip-permissions     Pass --dangerously-skip-permissions to child agy sessions
  --no-dangerously-skip-permissions  Disable --dangerously-skip-permissions even if set in config
  --config <path>                    Override config file (default: ~/.config/agy-cc/config.json)
  --socket <path>                    Override daemon Unix socket path
  --agy-bin <path>                   Override agy binary (default: agy)
  --data-dir <path>                  Override AGY data dir (default: ~/.gemini/antigravity-cli)
  help, -h, --help                   Show this help (status icons, keybindings & options)

Config (~/.config/agy-cc/config.json):
  { "dangerouslySkipPermissions": true, "agyArgs": [], "groupMode": "flat" }

Status Icons:
  ?   (magenta) Waiting for your answer (ask_question / clarifying question)
  !   (red)     Needs approval / sign-in (tool permission, command confirmation, auth)
  ◐   (yellow)  Working / running (active turn, background task, or running subagents)
  ★   (cyan)    Live PTY idle/done with unread output or newer reply (REP > RD)
  ●   (green)   Live attached PTY (idle / ready, already read)
  •   (cyan)    Saved session on disk (detached) with unread reply
  ·   (dim)     Saved session on disk (detached; opens with agy -r on demand)
  ○   (dim)     Exited PTY process
  ✕   (red)     Error state
  ★   (gold)    Before title: starred / important session (toggle: s, filter: S)
  *   (left)    Currently open active session in the right pane
  REP / RD      Time since last agent reply / time since you last viewed the session

Keybindings (Termux Extra Keys + Mobile & Desktop Keyboard friendly):
  Ctrl+G                    Toggle focus between AGY CC Sidebar ↔ Session PTY (Alt+←→ also supported)
  Ctrl+F                    Swap Full Screen Mode (AGY CC ↔ Session fullscreen) ↔ Split Screen Mode
  Ctrl+P / Ctrl+N           Quick-switch to prev/next session from anywhere (Alt+↑↓ also supported)
  Ctrl+T                    Open New Session launcher from anywhere (any project or path)
  Ctrl+X → h / ?            Toggle interactive Help overlay (status icons & keybindings)
  Ctrl+X → u / d            Scroll active PTY scrollback (u/d/↑↓/PgUp/PgDn repeat; 0/Esc/Enter/q done)
  Ctrl+X → - / = / 0        Shrink / widen / reset left CC sidebar in Split mode (or drag │ divider)
  Ctrl+X → q                Detach cleanly (keeps live sessions running in background daemon)
  Ctrl+X → g / Ctrl+X       Pass literal Ctrl+G or Ctrl+X through to active agy PTY
  Sidebar: ↑↓/jk/Ctrl+U D Move · Enter/Tab Open · f Full/Split · s Star · S Starred · Z Hide · u Undo · h Hid · g Group · K/J Reorder · n New · x Stop · -/=/0 Width · ? Help · q Detach
  Full Screen Mode (auto on <100 cols/portrait, or toggle via Ctrl+F / f): Tap [◀ CC] / [▶ PTY] / [Split] or Ctrl+G
`;

export function parseCliArgs(
  argv: string[],
  configPathOverride?: string,
  statePathOverride?: string
): AppOptions | { help: true } {
  let configPath =
    configPathOverride ?? process.env.AGY_CC_CONFIG ?? defaultConfigPath();
  let statePath = statePathOverride ?? defaultUiStatePath();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (arg === "-h" || arg === "--help" || (arg === "help" && i === 0)) {
      return { help: true };
    }
    if (arg === "--config" && argv[i + 1]) {
      configPath = argv[++i]!;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else if (arg === "--state-path" && argv[i + 1]) {
      statePath = argv[++i]!;
    } else if (arg.startsWith("--state-path=")) {
      statePath = arg.slice("--state-path=".length);
    }
  }

  const uiState = loadUiState(statePath);
  const cfg = loadUserConfig(configPath);
  const agyArgs: string[] = [...(cfg.agyArgs ?? [])];
  if (cfg.dangerouslySkipPermissions && !agyArgs.includes(SKIP_PERMISSIONS_FLAG)) {
    agyArgs.unshift(SKIP_PERMISSIONS_FLAG);
  }

  const initialWidth =
    cfg.sidebarWidth ?? uiState.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH;
  const initialViewMode: ViewMode =
    cfg.viewMode ?? uiState.viewMode ?? "split";

  const opts: AppOptions = {
    agyDataDir: defaultAgyDataDir(),
    cwdMapPath: defaultCwdMapPath(),
    statePath,
    socketPath: defaultDaemonSocketPath(),
    agyBin: process.env.AGY_BIN || cfg.agyBin || "agy",
    agyArgs,
    groupMode: cfg.groupMode ?? "flat",
    viewMode: initialViewMode,
    viewModeExplicit: false,
    sidebarWidth: Math.max(28, initialWidth),
    showAll: cfg.showAll ?? false,
    pollIntervalMs: Math.max(500, cfg.pollIntervalMs ?? 3000),
    noDaemon: cfg.noDaemon ?? false,
    webEnabled: cfg.web?.enabled ?? false,
    webHost: cfg.web?.host ?? "127.0.0.1",
    webPort: cfg.web?.port ?? DEFAULT_WEB_PORT,
    webToken: process.env.AGY_CC_WEB_TOKEN || cfg.web?.token,
    webNoAuth: cfg.web?.noAuth ?? false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      for (const extra of argv.slice(i + 1)) {
        if (!opts.agyArgs.includes(extra)) opts.agyArgs.push(extra);
      }
      break;
    } else if (arg === "web" && i === 0) {
      opts.webEnabled = true;
      opts.webOnly = true;
    } else if (arg === "status" && i === 0) {
      opts.statusOnly = true;
    } else if (arg === "kill" && i === 0) {
      opts.killDaemon = true;
    } else if (
      (arg === "--config" || arg === "--state-path") &&
      argv[i + 1]
    ) {
      i++;
    } else if (arg.startsWith("--config=") || arg.startsWith("--state-path=")) {
      // handled above
    } else if (arg === "--list") {
      opts.listOnly = true;
    } else if (arg === "--json") {
      opts.jsonOnly = true;
    } else if (arg === "--grouped") {
      opts.groupMode = "grouped";
    } else if (arg === "--flat") {
      opts.groupMode = "flat";
    } else if (arg === "--fullscreen" || arg === "--full-screen") {
      opts.viewMode = "fullscreen";
      opts.viewModeExplicit = true;
    } else if (arg === "--split" || arg === "--split-screen") {
      opts.viewMode = "split";
      opts.viewModeExplicit = true;
    } else if (arg === "--all") {
      opts.showAll = true;
    } else if (arg === "--archived" || arg === "--hidden") {
      opts.showArchived = true;
    } else if (arg === "--starred" || arg === "--favorites") {
      opts.showStarredOnly = true;
    } else if (arg === "--daemon") {
      opts.runDaemon = true;
    } else if (arg === "--no-daemon" || arg === "--standalone") {
      opts.noDaemon = true;
    } else if (arg === "--kill" || arg === "--stop-daemon") {
      opts.killDaemon = true;
    } else if (arg === "--status") {
      opts.statusOnly = true;
    } else if (arg === "--web") {
      opts.webEnabled = true;
    } else if (arg === "--web-only") {
      opts.webEnabled = true;
      opts.webOnly = true;
    } else if (arg === "--web-host" && argv[i + 1]) {
      opts.webHost = argv[++i]!;
    } else if (arg.startsWith("--web-host=")) {
      opts.webHost = arg.slice("--web-host=".length);
    } else if (arg === "--web-port" && argv[i + 1]) {
      opts.webPort = Math.max(1, Number(argv[++i]) || DEFAULT_WEB_PORT);
    } else if (arg.startsWith("--web-port=")) {
      opts.webPort = Math.max(1, Number(arg.slice("--web-port=".length)) || DEFAULT_WEB_PORT);
    } else if (arg === "--web-token" && argv[i + 1]) {
      opts.webToken = argv[++i]!;
    } else if (arg.startsWith("--web-token=")) {
      opts.webToken = arg.slice("--web-token=".length);
    } else if (arg === "--web-no-auth") {
      opts.webNoAuth = true;
    } else if (arg === "--socket" && argv[i + 1]) {
      opts.socketPath = argv[++i]!;
    } else if (arg.startsWith("--socket=")) {
      opts.socketPath = arg.slice("--socket=".length);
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
    } else if (arg === "--new" && argv[i + 1]) {
      opts.newSessionDir = argv[++i];
    } else if (arg.startsWith("--new=")) {
      opts.newSessionDir = arg.slice("--new=".length);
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
    archivedIds: uiState.archivedIds,
    starredIds: uiState.starredIds,
    unstarredIds: uiState.unstarredIds,
    onlyArchived: opts.showArchived,
    onlyStarred: opts.showStarredOnly,
    includeSubagents: opts.showAll,
  });
  const cols = process.stdout.columns || 120;
  const folderW = 14;
  const repW = 4;
  const rdW = 4;
  const idW = 8;
  const statusW = 1;
  const titleW = Math.max(
    16,
    cols - (2 + folderW + 3 + 2 + statusW + 1 + repW + 1 + rdW + 2 + idW)
  );
  const now = Date.now();

  console.log(
    `  ${padRightDisplay("PROJECT", folderW)} | ` +
      `${padRightDisplay("SESSION", titleW)}  ` +
      `  ${padLeftDisplay("REP", repW)} ${padLeftDisplay("RD", rdW)}  ` +
      `ID`
  );
  for (const s of sessions) {
    const eff = effectiveSessionState(s, undefined, false);
    const st =
      eff.state === "blocked"
        ? eff.blockedKind === "question"
          ? "?"
          : "!"
        : eff.state === "working"
          ? "◐"
          : eff.unread
            ? "•"
            : "·";
    const titleLabel = s.starred ? `★ ${s.title}` : s.title;
    const row =
      `  ${padRightDisplay(s.folder, folderW, ".")} | ` +
      `${padRightDisplay(titleLabel, titleW)}  ` +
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
    archivedIds: uiState.archivedIds,
    starredIds: uiState.starredIds,
    unstarredIds: uiState.unstarredIds,
    onlyArchived: opts.showArchived,
    onlyStarred: opts.showStarredOnly,
    includeSubagents: opts.showAll,
  });
  console.log(JSON.stringify(sessions, null, 2));
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv);
  if ("help" in parsed) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  // Internal/explicit background daemon runner
  if (parsed.runDaemon) {
    const daemon = new AgyDaemon(parsed);
    await daemon.start();
    await daemon.waitUntilStopped();
    return;
  }

  if (parsed.killDaemon) {
    const ok = await shutdownDaemon(parsed.socketPath);
    if (ok) {
      console.log("Stopped agy-cc background daemon and all running child sessions.");
    } else {
      console.log("No running agy-cc daemon found.");
    }
    return;
  }

  if (parsed.statusOnly) {
    const status = await probeDaemonStatus(parsed.socketPath);
    if (!status) {
      console.log("agy-cc daemon: not running");
      return;
    }
    console.log(`agy-cc daemon: running (pid ${status.pid}, uptime ${formatDuration(Date.now() - status.startedAtMs)})`);
    console.log(`  Socket     : ${parsed.socketPath}`);
    console.log(`  Clients    : ${status.clientsCount}`);
    console.log(`  Live PTYs  : ${status.liveCount}`);
    if (status.web) {
      console.log(`  Web UI     : ${status.web.url}`);
    }
    for (const s of status.liveSessions) {
      const stateTag =
        s.runState === "blocked" && s.blockedKind && s.blockedKind !== "other"
          ? `blocked:${s.blockedKind}`
          : s.runState;
      console.log(`    - [${stateTag}] ${s.folder} | ${s.title} (${s.id.slice(0, 8)})`);
    }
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

  // Headless Web UI mode (`agy-cc web` or `agy-cc --web-only`)
  if (parsed.webOnly) {
    await ensureDaemonRunning(parsed);
    const webInfo = await enableDaemonWeb(parsed.socketPath, {
      host: parsed.webHost,
      port: parsed.webPort,
      token: parsed.webToken,
      noAuth: parsed.webNoAuth,
    });
    if (!webInfo) {
      console.error("Failed to start Web UI on agy-cc daemon.");
      process.exit(1);
    }
    console.log("agy-cc Mobile & Desktop Web UI is running in background daemon:");
    console.log(`  URL  : ${webInfo.url}`);
    if (webInfo.requiresAuth && webInfo.token) {
      console.log(`  Auth : token required (included in URL above)`);
    }
    console.log("  Stop : agy-cc --kill  |  Status: agy-cc --status");
    return;
  }

  // If --web was passed alongside interactive TUI, ensure daemon has Web UI enabled too
  if (parsed.webEnabled && !parsed.noDaemon) {
    await ensureDaemonRunning(parsed);
    await enableDaemonWeb(parsed.socketPath, {
      host: parsed.webHost,
      port: parsed.webPort,
      token: parsed.webToken,
      noAuth: parsed.webNoAuth,
    });
  }

  const app = new CommandCenterApp(parsed);
  await app.start();
}

if (import.meta.main) {
  await main();
}
