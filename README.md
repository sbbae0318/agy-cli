# agy-cc (`agy-cli`)

A **PTY-embedded Command Center TUI** for Google Antigravity CLI (`agy`) — browse, filter, group, and instantly switch between multiple live `agy` sessions across projects in a single terminal window **without `tmux`**.

## Preview

**Split Mode (Flat aligned sidebar + live `agy` PTY):**
```text
◇ AGY CC [FLT]                                   ●2 │
  PROJECT        | SESSION                   REP  RD│       ▄▀▀▄        Antigravity CLI
* api-server     | Auth Refactor           ●  3m now│      ▀▀▀▀▀▀       Gemini · ~/project/api-server
  web-app        | 인프라 마이그레이션     ◐ now 11m│     ▀▀▀▀▀▀▀▀
  data-pipeline  | Batch Optimizer         •  6m  2h│
  ~              | Daily Ops               ·  3h  3h│  > ...
                                                    │
 Alt+← Sidebar | Alt+↑↓ Switch | Alt+-/= Resize | Ctrl+\ Toggle             api-server · Auth Refactor
```

**Grouped Mode (`g`):**
```text
◆ AGY CC [GRP]                                   ●2 │
  PROJECTS (6)                               REP  RD│
 ▾ api-server (2)                                   │
  * Auth Refactor                          ●  3m now│
    Rate Limiter                           ·  2h  2h│
 ▾ web-app (1)                                      │
    인프라 마이그레이션                    ◐ now 11m│
```

## Features

- **Zero `tmux` dependency**: Embeds real `agy` CLI processes directly using native `Bun.Terminal` PTYs and `@xterm/headless` (24-bit TrueColor, full Korean/CJK wide-character width handling, 2,000-line scrollback, and Synchronized Output tear-free rendering).
- **Instant background switching**: Opened `agy` sessions stay alive in a background PTY pool so switching back via `Enter`, `Alt+↑`/`Alt+↓`, or mouse click is instantaneous.
- **Pixel-aligned, resizable sidebar**:
  - Flat aligned view (`* <project> | <title> <status> <REP> <RD>`) with exact display-width padding across ASCII, Korean/CJK, and Braille-prefixed titles (no `steps` clutter, no `[CURRENT]` alignment shift, and no duplicate folder prefixes).
  - Collapsible project-grouped view (`g`).
  - **Separate Reply (`REP`) and Read (`RD`) timers**: `REP` tracks the session's actual last agent reply (`transcript.jsonl` `PLANNER_RESPONSE`), while `RD` tracks when you last viewed/checked the session (`annotations/*.pbtxt` `last_user_view_time` + `~/.cache/agy-cc/state.json`). Viewing a session only updates `RD` and never resets `REP` or scrambles sort order; unread replies (`REP` newer than `RD`) are highlighted automatically.
  - **Live sidebar resizing**: Drag the `│` vertical divider with the mouse, or resize from anywhere with `Alt+-` / `Alt+=` (`Shift+Alt+←/→`, `Ctrl+Alt+←/→`), or `[` / `]` / `=` in the sidebar — persisted automatically in `~/.cache/agy-cc/state.json`.
- **Live session status indicators**:
  - `!` (red): Needs you / blocked (via OSC 7501)
  - `◐` (yellow spinner): Working / running
  - `★` (cyan): Unread output or completed in background
  - `●` (green): Live attached PTY (idle/ready)
  - `·` (dim): Saved session on disk (auto-spawns `agy -r <id>` in its workspace directory on demand)
- **Standalone catalog discovery**: Reads `~/.gemini/antigravity-cli/conversation_summaries.db`, `annotations/*.pbtxt`, `history.jsonl`, and `~/.cache/agy-statusline/cwd-map.json` directly — works from any normal shell.
- **New session launcher (`n`)**: Pick any known workspace directory (or enter a custom path) to spawn a fresh `agy` session inside the Command Center.

## Requirements

- Linux / macOS with [Bun](https://bun.sh) (`>= 1.3`, tested on `1.4.5`)
- Google Antigravity CLI (`agy`) available in `PATH`

## Install

```bash
git clone https://github.com/sbbae0318/agy-cli.git
cd agy-cli
./install.sh
```

`install.sh` installs dependencies (`@xterm/headless`) and symlinks `~/.local/bin/agy-cc` → `./bin/agy-cc`.
You can also specify a custom bin directory: `./install.sh /usr/local/bin`.

## Usage

```bash
# Start interactive PTY Command Center
agy-cc

# Start grouped by project folder
agy-cc --grouped

# Immediately open a specific conversation by ID prefix
agy-cc --open a1b2c3d4

# Launch child agy sessions with --dangerously-skip-permissions
agy-cc --dangerously-skip-permissions

# Pass arbitrary extra flags through to child agy sessions
agy-cc -- --mode auto --effort high

# Customize initial sidebar width
agy-cc --sidebar-width 50

# Non-interactive aligned table or JSON output
agy-cc --list
agy-cc --json
```

### Configuration File (`~/.config/agy-cc/config.json`)

Set persistent defaults in `~/.config/agy-cc/config.json` (or override via `--config <path>` / `AGY_CC_CONFIG`):

```json
{
  "dangerouslySkipPermissions": true,
  "agyArgs": [],
  "groupMode": "flat",
  "sidebarWidth": 52
}
```

When `dangerouslySkipPermissions` is enabled, the bottom status bar shows `[skip-perms]`. You can temporarily disable it for a single run with `agy-cc --no-dangerously-skip-permissions`.

## Keybindings

### Global (Sidebar or inside live `agy` PTY)
| Key | Action |
| :--- | :--- |
| `Alt+←` | Focus Sidebar / step layout toward Sidebar (`PTY-only → Split → List-only`) |
| `Alt+→` | Focus `agy` PTY / step layout toward PTY (`List-only → Split → PTY-only`) |
| `Alt+↑` / `Alt+↓` | Quick-switch to previous / next session |
| `Alt+-` / `Alt+=` | Shrink / widen left CC sidebar (`Shift+Alt+←/→` and `Ctrl+Alt+←/→` also supported) |
| `Ctrl+\` | Toggle Sidebar (`Split ↔ Fullscreen PTY`) |
| `Ctrl+G` | Fallback focus toggle (`Sidebar ↔ PTY`) for terminals intercepting `Alt+Arrow` |
| `Shift+PgUp` / `PgDn` | Scroll right-pane PTY scrollback history |
| `Alt+Q` | Quit `agy-cc` cleanly (terminates child PTYs & restores terminal state) |

### Sidebar Focused
| Key | Action |
| :--- | :--- |
| `↑` / `↓` or `k` / `j` | Move selection |
| `Enter` / `→` | Attach & focus selected session (or expand/collapse project group) |
| `/` | Live incremental filter across project, title, path, and ID |
| `g` | Toggle Flat aligned ↔ Grouped by project |
| `n` | Launch a new `agy` session in a chosen directory |
| `x` / `K` | Stop running background PTY for the selected session |
| `[` / `]` (or `<` / `>`) | Shrink / widen sidebar width (`=` or `0` resets to default) |
| `a` | Toggle interactive sessions vs all (including subagents/workflows) |
| `r` | Refresh session catalog from disk |
| `q` | Quit `agy-cc` |

### Mouse
- **Drag the `│` divider** left or right to resize the left Command Center sidebar live.
- **Click** a session in the sidebar to preview/attach; **double-click** (or click the right pane) to focus the `agy` PTY.
- **Scroll wheel** scrolls the sidebar or right-pane scrollback history. Hold `Shift` for native terminal text selection.

## Architecture

```text
bin/agy-cc          Executable Bun entrypoint
src/
├── main.ts         CLI options (--list, --json, --open, --grouped, ...)
├── app.ts          Command Center controller, PTY pool, focus/layout state machine
├── store.ts        Local AGY catalog loader (SQLite + .pbtxt + history + cwd-map)
├── pty-session.ts  Bun.Terminal PTY + @xterm/headless wrapper (OSC 7501/10/11, sync output)
├── renderer.ts     Zero-flicker differential TrueColor renderer & layout engine
├── input.ts        Raw stdin tokenizer (global hotkeys, SGR mouse, UTF-8/CSI passthrough)
├── unicode.ts      East Asian / Korean / Braille cell display-width utilities
└── types.ts        Shared TypeScript definitions
```

## Development

```bash
bun install
bun check   # TypeScript typecheck
bun test    # Unit + PTY integration tests
```

## License

MIT
