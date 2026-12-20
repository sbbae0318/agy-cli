import { CommandCenterApp } from "./app.ts";
import {
  defaultAgyDataDir,
  defaultCwdMapPath,
  formatRelativeAge,
  loadSessionCatalog,
} from "./store.ts";
import type { AppOptions } from "./types.ts";
import { padLeftDisplay, padRightDisplay } from "./unicode.ts";

const HELP_TEXT = `agy-cc — PTY-embedded Command Center for Google Antigravity CLI (agy)

Usage:
  agy-cc [options]

Options:
  --list                 Print aligned session table and exit
  --json                 Print discovered sessions as JSON and exit
  --open <id-prefix>     Immediately open & attach matching session on launch
  --grouped              Start sidebar grouped by project folder
  --flat                 Start sidebar in flat aligned mode (default)
  --sidebar-width <N>    Initial sidebar width in columns (default: 46)
  --all                  Include subagent / workflow conversations
  --poll-ms <N>          Catalog refresh interval in ms (default: 3000)
  --agy-bin <path>       Override agy binary (default: agy)
  --data-dir <path>      Override AGY data dir (default: ~/.gemini/antigravity-cli)
  -h, --help             Show this help

Keybindings:
  Alt+← / Alt+→          Switch focus / step layout (List ↔ Split ↔ Fullscreen PTY)
  Alt+↑ / Alt+↓          Quick-switch to prev/next session from anywhere
  Ctrl+\\                 Toggle sidebar (Split ↔ Fullscreen PTY)
  Ctrl+G                 Fallback focus toggle (Sidebar ↔ PTY)
  Shift+PgUp / PgDn      Scroll right-pane PTY scrollback history
  Sidebar: ↑↓/jk Move · Enter/→ Attach · / Filter · g Group · n New · x Stop PTY · r Refresh · q Quit
`;

export function parseCliArgs(argv: string[]): AppOptions | { help: true } {
  const opts: AppOptions = {
    agyDataDir: defaultAgyDataDir(),
    cwdMapPath: defaultCwdMapPath(),
    agyBin: process.env.AGY_BIN || "agy",
    groupMode: "flat",
    sidebarWidth: 46,
    showAll: false,
    pollIntervalMs: 3000,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return { help: true };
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
    } else if (arg === "--open" && argv[i + 1]) {
      opts.openPrefix = argv[++i];
    } else if (arg.startsWith("--open=")) {
      opts.openPrefix = arg.slice("--open=".length);
    } else if (arg === "--sidebar-width" && argv[i + 1]) {
      opts.sidebarWidth = Math.max(28, Number(argv[++i]) || 46);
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
  const sessions = loadSessionCatalog({
    agyDataDir: opts.agyDataDir,
    cwdMapPath: opts.cwdMapPath,
    includeSubagents: opts.showAll,
  });
  const cols = process.stdout.columns || 120;
  const folderW = 14;
  const ageW = 4;
  const idW = 8;
  const statusW = 1;
  // format: `  <folder> | <title>  <status> <age>  <id>`
  const titleW = Math.max(16, cols - (2 + folderW + 3 + 2 + statusW + 1 + ageW + 2 + idW));
  const now = Date.now();

  for (const s of sessions) {
    const st = s.dbStatus === "CASCADE_RUN_STATUS_RUNNING" ? "◐" : "·";
    const row =
      `  ${padRightDisplay(s.folder, folderW, ".")} | ` +
      `${padRightDisplay(s.title, titleW)}  ` +
      `${st} ${padLeftDisplay(formatRelativeAge(s.updatedAtMs, now), ageW)}  ` +
      `${s.id.slice(0, idW)}`;
    console.log(row);
  }
}

function printSessionJson(opts: AppOptions): void {
  const sessions = loadSessionCatalog({
    agyDataDir: opts.agyDataDir,
    cwdMapPath: opts.cwdMapPath,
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
