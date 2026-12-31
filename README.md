# agy-cc (`agy-cli`)

A **PTY-embedded Command Center TUI** for Google Antigravity CLI (`agy`) — browse, filter, group, and instantly switch between multiple live `agy` sessions across projects in a single terminal window **without `tmux`**.

## Preview

**Split Mode (Flat aligned sidebar + live `agy` PTY):**
```text
◇ AGY CC [FLT]                               ●2 [+] │
  PROJECT        | SESSION                   REP  RD│       ▄▀▀▄        Antigravity CLI
* api-server     | Auth Refactor           ●  3m now│      ▀▀▀▀▀▀       Gemini · ~/project/api-server
  web-app        | 인프라 마이그레이션     ◐ now 11m│     ▀▀▀▀▀▀▀▀
  data-pipeline  | Batch Optimizer         •  6m  2h│
  ~              | Daily Ops               ·  3h  3h│  > ...
                                                    │
 Ctrl+G CC | Ctrl+P/N Switch | Ctrl+T New | Ctrl+F Full | Ctrl+X More      api-server · Auth Refactor
```

**Grouped Mode (`g`):**
```text
◆ AGY CC [GRP]                               ●2 [+] │
  PROJECTS (6)                               REP  RD│
 ▾ api-server (2)                                   │
  * Auth Refactor                          ●  3m now│
    Rate Limiter                           ·  2h  2h│
 ▾ web-app (1)                                      │
    인프라 마이그레이션                    ◐ now 11m│
```

## Features

- **Zero `tmux` dependency + Persistent Background Daemon**: Embeds real `agy` CLI processes directly using native `Bun.Terminal` PTYs and `@xterm/headless` inside a lightweight Unix-socket background daemon (`~/.cache/agy-cc/daemon.sock`, `0600`).
  - Pressing **`q` or `Ctrl+X q` detaches cleanly** while all running `agy` sessions keep executing in the background (with full screen state, scrollback, and in-progress turns preserved).
  - Run `agy-cc` again to reattach instantaneously, `agy-cc --status` to inspect running sessions, or `agy-cc --kill` to stop the daemon and all child PTYs (or pass `--no-daemon` for single-process mode).
- **Stateful Full Screen Mode ↔ Split Screen Mode (`Ctrl+F` / `f` / `[Split]`)**: Swap cleanly between side-by-side **Split Screen Mode** and dedicated **Full Screen Mode** on any screen size (desktop, tablet, or phone):
  - **Full Screen Mode**: Exclusively alternates between **100% fullscreen AGY CC** and **100% fullscreen active Session** (never splits side-by-side). Single-click or `Enter`/`Tab` opens a session fullscreen; `Ctrl+G`/`[◀ CC]`/bottom-bar tap returns to fullscreen AGY CC; press `Ctrl+F` / `f` / `[Split]` anytime to swap back to Split Screen Mode.
  - Automatically defaults to Full Screen Mode on phones & portrait screens (`< 100 cols` or portrait ratio), and persists your desktop preference in `~/.cache/agy-cc/state.json` (or override on launch via `--fullscreen` / `--split`).
- **Built-in Mobile & Desktop Web UI (`agy-cc web` / `--web`)**: Zero-CDN, self-contained responsive Web App backed by the exact same live daemon PTY pool:
  - Stateful **Full Screen Mode (`⛶ Full`) ↔ Split Screen Mode (`◫ Split`)** toggle on desktop, tablet, and mobile (`Alt+F` or header button; fullscreen AGY CC ↔ fullscreen session via `☰ CC` / `▶ PTY`).
  - Native mobile Korean/CJK IME prompt composer + quick TUI key chips (`Esc`, `Tab`, `⇧Tab`, arrows, `Ctrl+C`, `PgUp`/`PgDn`) + toggleable direct terminal keyboard mode.
  - TrueColor HTML terminal streaming over WebSocket with line-level diffs, New Session arbitrary-path browser, and Hide/Undo/Hidden controls.
  - Automatic random access-token authentication (`HttpOnly` cookie) whenever bound to a non-loopback address (`--web-host 0.0.0.0`).
- **Pixel-aligned, resizable sidebar**:
  - Flat aligned view (`* <project> | <title> <status> <REP> <RD>`) with exact display-width padding across ASCII, Korean/CJK, and Braille-prefixed titles (no `steps` clutter, no `[CURRENT]` alignment shift, and no duplicate folder prefixes).
  - Collapsible project-grouped view (`g`) with a **fixed / manually reorderable project order policy**: project groups never jump around when sessions finish — only sessions *within* each project sort by completion/reply recency. Move any project up/down manually with `K`/`J` (and `↑`/`↓` buttons in the Web UI), persisted in `~/.cache/agy-cc/state.json`.
  - **Separate Reply (`REP`) and Read (`RD`) timers**: `REP` tracks the session's actual last agent reply (`transcript.jsonl` `PLANNER_RESPONSE`), while `RD` tracks when you last viewed/checked the session (`annotations/*.pbtxt` `last_user_view_time` + `~/.cache/agy-cc/state.json`). Viewing a session only updates `RD` and never resets `REP` or scrambles sort order; unread replies (`REP` newer than `RD`) are highlighted automatically.
  - **Live sidebar resizing**: Drag the `│` vertical divider with the mouse, or resize from anywhere with `Ctrl+X` → `-` / `=` / `0`, or `-` / `=` / `0` in the sidebar — persisted automatically in `~/.cache/agy-cc/state.json`.
- **Live session status indicators**:
  - `?` (magenta): Waiting for your answer (clarifying question / `ask_question` via OSC 7501 or DB `waiting_steps`)
  - `!` (red): Needs approval / sign-in (tool permission, command confirmation, or auth via OSC 7501, statusLine bridge, or DB `waiting_steps`)
  - `◐` (yellow spinner): Working / running (active turn, background task, or running subagents)
  - `★` (cyan, status column): Unread output or completed in background
  - `●` (green): Live attached PTY (idle/ready)
  - `·` (dim): Saved session on disk (auto-spawns `agy -r <id>` in its workspace directory on demand)
- **Important / Starred sessions (`s` / `S`)**: Mark key sessions as important/starred from the sidebar (`s`), mobile footer (`[★]`), or Web UI (`☆`/`★` button):
  - Starred sessions display a gold **`★`** badge before their title and automatically pin to the top (globally in Flat mode, and at the top of each project group in Grouped mode without disturbing fixed project order).
  - Press `S` (or `--starred`, or the `★ (N)` tab in Web UI) to filter down to starred sessions only. Persisted in `~/.cache/agy-cc/state.json` and compatible with AGY `annotations/*.pbtxt` `starred:true`.
- **Standalone catalog discovery**: Reads `~/.gemini/antigravity-cli/conversation_summaries.db`, `annotations/*.pbtxt`, `history.jsonl`, and `~/.cache/agy-statusline/cwd-map.json` directly — works from any normal shell.
- **Non-destructive session hide/archive (`Z` / `u` / `h`)**: Clean finished sessions out of your Command Center list without deleting conversation history on disk:
  - Press `Z` (`Shift+z`) to hide the selected session (automatically stops any running background PTY).
  - Press `u` to undo and immediately restore the most recently hidden session.
  - Press `h` to switch to the **Hidden view (`[HID]`)**, browse or reopen archived sessions anytime, or press `Z`/`u` to restore them back to the active list. Hidden IDs persist safely in `~/.cache/agy-cc/state.json`.
- **New session launcher (`n`, `Ctrl+T`, or `[+]` button)**: Start a brand-new `agy` session from **any project or arbitrary filesystem path**:
  - Fuzzy-filter known workspaces (selected session dir, `cwd`, recently launched custom dirs, existing AGY projects, `trustedWorkspaces`, `~`).
  - Type any absolute, tilde, or relative path (`/tmp`, `~/work/app`, `./sub`, `../other`) with live filesystem directory browsing, **shell-style `Tab` completion & subfolder drill-down**, and `Ctrl+W` / `Alt+Backspace` to step up a directory.
  - Type a non-existent path to **create it (`mkdir -p`) and start a new session in one step**.
  - Custom launched directories are remembered in `~/.cache/agy-cc/state.json` (`recentDirs`), and newly spawned sessions automatically reconcile to their real AGY conversation ID once created on disk (no duplicate sidebar entries).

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
# Start interactive PTY Command Center (auto-starts or reattaches to background daemon)
agy-cc

# Print status icons legend, keybindings, and CLI options
agy-cc help

# Check background daemon & live running sessions
agy-cc --status

# Stop background daemon and all running child agy PTYs
agy-cc --kill

# Run standalone single-process mode (q terminates child PTYs)
agy-cc --no-daemon

# Start Mobile & Desktop Web UI on the background daemon (LAN/Tailscale with auto token auth)
agy-cc web --web-host 0.0.0.0 --web-port 4567

# Start TUI and also enable Web UI on localhost:4567
agy-cc --web

# Start grouped by project folder
agy-cc --grouped

# Start in Full Screen Mode (AGY CC <-> Session fullscreen only) or Split Screen Mode
agy-cc --fullscreen
agy-cc --split

# Immediately open a specific conversation by ID prefix
agy-cc --open a1b2c3d4

# Immediately launch a brand-new agy session in any directory (creates dir if needed)
agy-cc --new ~/projects/new-idea

# Launch child agy sessions with --dangerously-skip-permissions
agy-cc --dangerously-skip-permissions

# Pass arbitrary extra flags through to child agy sessions
agy-cc -- --mode auto --effort high

# Customize initial sidebar width
agy-cc --sidebar-width 50

# Non-interactive aligned table or JSON output
agy-cc --list
agy-cc --list --starred
agy-cc --list --archived
agy-cc --json
```

### Configuration File (`~/.config/agy-cc/config.json`)

Set persistent defaults in `~/.config/agy-cc/config.json` (or override via `--config <path>` / `AGY_CC_CONFIG`):

```json
{
  "dangerouslySkipPermissions": true,
  "agyArgs": [],
  "groupMode": "flat",
  "sidebarWidth": 52,
  "web": {
    "enabled": false,
    "host": "127.0.0.1",
    "port": 4567
  }
}
```

When `dangerouslySkipPermissions` is enabled, the bottom status bar shows `[skip-perms]`. You can temporarily disable it for a single run with `agy-cc --no-dangerously-skip-permissions`.

## Keybindings

Designed for **Termux Extra Keys + standard mobile keyboards** as well as desktop keyboards — no `F1–F12`, `Delete`, `Shift+Arrow`, `Shift+PgUp/Dn`, or `Ctrl+\` required.

### Global (Sidebar or inside live `agy` PTY)
| Key | Action |
| :--- | :--- |
| `Ctrl+G` | Effortless focus toggle between AGY CC Sidebar ↔ Session PTY (`Alt+←`/`Alt+→` also supported) |
| `Ctrl+F` | Swap between **Full Screen Mode** (AGY CC ↔ Session fullscreen only) and **Split Screen Mode** |
| `Ctrl+P` / `Ctrl+N` | Quick-switch to previous / next session (`Alt+↑`/`Alt+↓` also supported) |
| `Ctrl+T` | Open New Session launcher from anywhere (known projects or any directory path) |
| `Ctrl+X` → `h` / `?` | Toggle interactive Help overlay (status icons & all keybindings) |
| `Ctrl+X` → `u` / `d` | Scroll active PTY scrollback (`u`/`d`/`↑`/`↓`/`PgUp`/`PgDn` repeat; `0`/`Esc`/`Enter`/`q` jump to bottom) |
| `Ctrl+X` → `-` / `=` / `0` | Shrink / widen / reset left CC sidebar in Split mode |
| `Ctrl+X` → `q` | Detach from daemon cleanly (keeps running sessions alive; use `agy-cc --kill` to stop all) |
| `Ctrl+X` → `g` / `Ctrl+X` | Pass literal `Ctrl+G` or `Ctrl+X` through to active `agy` PTY |

### Sidebar Focused
| Key | Action |
| :--- | :--- |
| `↑` / `↓` or `k` / `j` | Move selection (`Ctrl+U`/`Ctrl+D` half-page, `PgUp`/`PgDn`, `Home`/`End`) |
| `Enter` / `Tab` / `→` | Attach & focus selected session (or expand/collapse project group) |
| `/` | Live incremental filter across project, title, path, and ID |
| `g` | Toggle Flat aligned ↔ Grouped by project (fixed project order; recency applies only inside each project) |
| `f` | Swap between **Full Screen Mode** (AGY CC ↔ Session fullscreen only) and **Split Screen Mode** |
| `K` / `J` | Manually reorder the selected project group up / down (Grouped mode, persisted in `state.json`) |
| `n` | Launch a new `agy` session in a chosen directory |
| `s` | Star / unstar selected session as important (gold `★`, pins to top) |
| `S` | Toggle Starred-only view (`[STR]`) |
| `Z` (`Shift+z`) | Hide/archive selected session from CC list (stops PTY if running; data stays on disk). In Hidden view, restores it |
| `u` | Undo last hide (or restore selected session in Hidden view) |
| `h` | Toggle Hidden/Archived sessions view (`[HID]`) |
| `x` | Stop running background PTY for the selected session (keeps session in list) |
| `-` / `=` / `0` | Shrink / widen / reset sidebar width in Split mode |
| `a` | Toggle interactive sessions vs all (including subagents/workflows) |
| `r` | Refresh session catalog from disk |
| `?` | Toggle interactive Help overlay (status icons & all keybindings) |
| `q` | Detach from daemon cleanly (or quit in `--no-daemon` mode) |

### New Session Launcher (`n` / `Ctrl+T` / `[+]`)
| Key | Action |
| :--- | :--- |
| Type filter or path | Filter known workspaces, or type `/...`, `~/...`, `./...`, `../...` to browse any path |
| `↑` / `↓` / `PgUp` / `PgDn` | Navigate candidate directories |
| `Tab` | Autocomplete common path prefix or drill into highlighted folder |
| `Ctrl+W` / `Alt+Backspace` | Remove last path segment (step up one directory) |
| `Ctrl+U` | Clear input back to known workspaces |
| `Enter` (or double-click) | Start new `agy` session in selected directory (creates directory if `[mkdir]`) |
| `Esc` / `Ctrl+C` | Cancel and return to previous focus (Sidebar or live PTY) |

### Mouse & Mobile Touch (SSH TUI)
- **Mobile / phone portrait screens (`< 100 cols` or portrait ratio)**: Always runs fullscreen-only (AGY CC ↔ AGY prompt). Tap any session once to open fullscreen PTY; tap **`[◀ CC]`** (or the bottom bar) / **`[▶ PTY]`**, **`[▲]`**, **`[▼]`**, **`[+]`**, **`[?]`** to switch without `Alt`/`Ctrl` chords.
- **Click `[+]`** in the sidebar header to open or close the New Session launcher.
- **Drag the `│` divider** left or right to resize the left Command Center sidebar live.
- **Click** a session in the sidebar to preview/attach; **double-click** (or click the right pane) to focus the `agy` PTY.
- **Scroll wheel** scrolls the sidebar, New Session picker, or right-pane scrollback history. Hold `Shift` for native terminal text selection.

## Architecture

```text
bin/agy-cc              Executable Bun entrypoint
src/
├── main.ts             CLI options (daemon, web, --status, --kill, --open, --new, ...)
├── daemon.ts           Background Unix-socket daemon owning shared PTY pool & state
├── daemon-client.ts    Auto-spawning daemon client & RPC helpers
├── daemon-protocol.ts  NDJSON Unix-socket protocol & RemotePtyProxy
├── web-server.ts       Authenticated HTTP + WebSocket server attached to daemon
├── web-ui.ts           Self-contained responsive Mobile + Desktop SPA (zero CDN)
├── app.ts              TUI controller, mobile responsive navigation & focus state machine
├── workspace-picker.ts Arbitrary path browser, Tab completion, mkdir & recent dir store
├── store.ts            Local AGY catalog loader (SQLite + .pbtxt + history + cwd-map)
├── pty-session.ts      Bun.Terminal PTY + @xterm/headless wrapper (OSC 7501/10/11, sync output)
├── xterm-render.ts     24-bit TrueColor ANSI & HTML row serializers with CJK handling
├── renderer.ts         Zero-flicker differential renderer, mobile footer bar & layout engine
├── input.ts            Raw stdin tokenizer (global hotkeys, SGR mouse, UTF-8/CSI passthrough)
├── unicode.ts          East Asian / Korean / Braille cell display-width utilities
└── types.ts            Shared TypeScript definitions
```

## Development

```bash
bun install
bun check   # TypeScript typecheck
bun test    # Unit + PTY integration tests
```

## License

MIT
