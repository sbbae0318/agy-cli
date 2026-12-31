/**
 * Self-contained responsive Mobile + Desktop Web UI for `agy-cc`.
 * Zero external CDN dependencies — works offline, over LAN, or over Tailscale.
 */

export function renderLoginHtml(errorMsg = ""): string {
  const errHtml = errorMsg
    ? `<p class="err">${errorMsg.replace(/</g, "&lt;")}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
<title>AGY Command Center — Sign In</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center;
    background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    padding: 16px;
  }
  .card {
    width: 100%; max-width: 380px; background: #161b22; border: 1px solid #30363d;
    border-radius: 12px; padding: 24px;
  }
  h1 { margin: 0 0 8px; font-size: 18px; color: #58a6ff; }
  p { margin: 0 0 16px; font-size: 13px; color: #8b949e; }
  .err { color: #f85149; font-weight: 600; }
  input {
    width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #30363d;
    background: #0d1117; color: #e6edf3; font-size: 14px; margin-bottom: 12px;
  }
  button {
    width: 100%; padding: 10px; border-radius: 8px; border: 0; background: #238636;
    color: #fff; font-weight: 600; font-size: 14px; cursor: pointer;
  }
</style>
</head>
<body>
  <form class="card" method="GET" action="/">
    <h1>AGY Command Center</h1>
    <p>Enter the access token shown by <code>agy-cc --status</code>.</p>
    ${errHtml}
    <input name="token" type="password" placeholder="Access token" autocomplete="current-password" autofocus required />
    <button type="submit">Connect</button>
  </form>
</body>
</html>`;
}

export const WEB_UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover,interactive-widget=resizes-content" />
<title>AGY Command Center</title>
<style>
  :root {
    --bg: #0d1117;
    --bg-panel: #161b22;
    --bg-elev: #1f2630;
    --bg-sel: #1f3a5f;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --dim: #6e7681;
    --cyan: #58a6ff;
    --green: #3fb950;
    --yellow: #d29922;
    --gold: #f0c640;
    --red: #f85149;
    --magenta: #f778ba;
    --purple: #bc8cff;
    --mono: ui-monospace, "SFMono-Regular", "JetBrains Mono", "D2Coding", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body {
    margin: 0; padding: 0; height: 100dvh; overflow: hidden;
    background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .app { display: flex; height: 100dvh; width: 100vw; position: relative; }

  /* Sidebar / Mobile Drawer */
  .sidebar {
    width: 340px; min-width: 260px; max-width: 85vw;
    background: var(--bg-panel); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; flex-shrink: 0; z-index: 30;
  }
  .sb-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 12px; border-bottom: 1px solid var(--border); gap: 8px;
  }
  .sb-title { font-weight: 700; font-size: 14px; color: var(--cyan); display: flex; align-items: center; gap: 6px; }
  .sb-actions { display: flex; gap: 6px; align-items: center; }
  .btn {
    border: 1px solid var(--border); background: var(--bg-elev); color: var(--text);
    border-radius: 7px; padding: 5px 9px; font-size: 12px; font-weight: 600;
    cursor: pointer; display: inline-flex; align-items: center; gap: 4px;
    white-space: nowrap;
  }
  .btn:active { opacity: 0.75; }
  .btn-primary { background: #1f6feb; border-color: #388bfd; color: #fff; }
  .btn-accent { color: var(--cyan); border-color: #2c4a70; }
  .btn-warn { color: var(--yellow); border-color: #5a4414; }
  .btn-gold { color: var(--gold); border-color: #6b5312; }
  .btn-danger { color: var(--red); border-color: #5c2222; }
  .btn-active { background: var(--bg-sel); border-color: var(--cyan); color: #fff; }

  .sb-controls { padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; border-bottom: 1px solid var(--border); }
  .sb-tabs { display: flex; gap: 6px; }
  .sb-tabs .btn { flex: 1; justify-content: center; padding: 5px 6px; }
  .search-input {
    width: 100%; padding: 7px 10px; border-radius: 7px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); font-size: 13px; outline: none;
  }
  .search-input:focus { border-color: var(--cyan); }

  .session-list { flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 6px; }
  .group-hdr {
    padding: 6px 8px; font-size: 12px; font-weight: 700; color: var(--purple);
    cursor: pointer; user-select: none; display: flex; align-items: center; justify-content: space-between; gap: 6px;
  }
  .group-hdr-btns { display: inline-flex; gap: 2px; }
  .sess-row {
    display: flex; align-items: center; gap: 8px; padding: 9px 9px;
    border-radius: 8px; cursor: pointer; margin-bottom: 2px; border: 1px solid transparent;
  }
  .sess-row:hover { background: rgba(255,255,255,0.04); }
  .sess-row.starred { border-left: 2px solid var(--gold); }
  .sess-row.active { background: var(--bg-sel); border-color: #388bfd66; }
  .sess-row.starred.active { border-left-color: var(--gold); }
  .sess-glyph { width: 16px; text-align: center; font-size: 13px; flex-shrink: 0; }
  .g-blocked { color: var(--red); font-weight: 800; }
  .g-question { color: var(--magenta); font-weight: 800; }
  .g-working { color: var(--yellow); }
  .g-gold { color: var(--gold); font-weight: 800; }
  .g-done, .g-unread { color: var(--cyan); }
  .g-idle { color: var(--green); }
  .g-detached { color: var(--dim); }
  .sess-main { flex: 1; min-width: 0; }
  .sess-top { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
  .sess-title {
    font-size: 13px; font-weight: 600; color: var(--text);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .sess-row.unread .sess-title { color: var(--cyan); }
  .sess-sub {
    display: flex; align-items: center; justify-content: space-between;
    font-size: 11px; color: var(--muted); margin-top: 2px; gap: 6px;
  }
  .sess-folder {
    background: rgba(88,166,255,0.12); color: var(--cyan); padding: 1px 6px;
    border-radius: 5px; font-family: var(--mono); font-size: 10.5px;
    max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .sess-times { font-family: var(--mono); font-size: 10.5px; color: var(--muted); white-space: nowrap; }
  .sess-times .rep-unread { color: var(--cyan); font-weight: 700; }
  .sess-row-btns { display: flex; gap: 4px; flex-shrink: 0; }
  .icon-btn {
    border: 0; background: transparent; color: var(--muted); cursor: pointer;
    padding: 4px 6px; border-radius: 6px; font-size: 12px;
  }
  .icon-btn:hover { background: rgba(255,255,255,0.08); color: var(--text); }
  .icon-btn.star-on { color: var(--gold); }
  .icon-btn.star-on:hover { color: var(--gold); }

  /* Main pane */
  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; height: 100dvh; background: var(--bg); }
  .topbar {
    display: flex; align-items: center; gap: 6px; padding: 7px 10px;
    background: var(--bg-panel); border-bottom: 1px solid var(--border); flex-shrink: 0;
  }
  .menu-btn { display: none; }
  .mobile-back-btn { display: none; }
  .top-info { flex: 1; min-width: 0; }
  .top-title { font-size: 13px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .top-sub { font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); }
  .top-right { display: flex; gap: 5px; align-items: center; flex-shrink: 0; }

  /* Terminal viewport */
  .term-wrap {
    flex: 1; min-height: 0; position: relative; overflow: hidden;
    background: #0d1117; padding: 4px 6px;
  }
  #term {
    height: 100%; width: 100%; overflow: hidden;
    font-family: var(--mono); font-size: 13px; line-height: 1.28;
    color: var(--text); white-space: pre; outline: none;
    user-select: text; -webkit-user-select: text;
  }
  .t-row { height: 1.28em; overflow: hidden; }
  .t-cur { background: #58a6ff; color: #0d1117; border-radius: 1px; }
  .welcome {
    height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center;
    text-align: center; padding: 24px; color: var(--muted); gap: 12px;
  }
  .welcome h2 { margin: 0; color: var(--cyan); font-size: 20px; }
  .scroll-pill {
    position: absolute; right: 12px; bottom: 10px; z-index: 5;
    background: #1f3a5f; border: 1px solid var(--cyan); color: #fff;
    padding: 5px 10px; border-radius: 999px; font-size: 12px; font-weight: 600;
    cursor: pointer; display: none;
  }
  .scroll-pill.show { display: inline-flex; align-items: center; gap: 6px; }

  /* Bottom input dock (mobile IME friendly + quick TUI keys) */
  .dock {
    background: var(--bg-panel); border-top: 1px solid var(--border);
    padding: 6px 8px calc(6px + env(safe-area-inset-bottom));
    display: flex; flex-direction: column; gap: 6px; flex-shrink: 0;
  }
  .keybar {
    display: flex; gap: 5px; overflow-x: auto; -webkit-overflow-scrolling: touch;
    scrollbar-width: none; padding-bottom: 1px;
  }
  .keybar::-webkit-scrollbar { display: none; }
  .kchip {
    border: 1px solid var(--border); background: var(--bg-elev); color: var(--text);
    border-radius: 6px; padding: 4px 9px; font-size: 11.5px; font-family: var(--mono);
    cursor: pointer; flex-shrink: 0; user-select: none;
  }
  .kchip:active { background: var(--bg-sel); border-color: var(--cyan); }
  .composer { display: flex; gap: 6px; align-items: flex-end; }
  .composer textarea {
    flex: 1; resize: none; min-height: 36px; max-height: 108px;
    padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); font-size: 14px; line-height: 1.35;
    font-family: inherit; outline: none;
  }
  .composer textarea:focus { border-color: var(--cyan); }
  .send-btn {
    height: 36px; padding: 0 14px; border-radius: 8px; border: 0;
    background: #238636; color: #fff; font-weight: 700; font-size: 13px; cursor: pointer;
  }
  .direct-banner {
    display: none; align-items: center; justify-content: space-between;
    font-size: 12px; color: var(--green); padding: 4px 6px;
  }
  .dock.direct-mode .composer { display: none; }
  .dock.direct-mode .direct-banner { display: flex; }

  /* Modal (New Session — arbitrary path browser) */
  .backdrop {
    position: fixed; inset: 0; background: rgba(0,0,0,0.62); z-index: 40;
    display: none; align-items: center; justify-content: center; padding: 14px;
  }
  .backdrop.open { display: flex; }
  .modal {
    width: 100%; max-width: 600px; max-height: 82dvh;
    background: var(--bg-panel); border: 1px solid var(--border); border-radius: 12px;
    display: flex; flex-direction: column; overflow: hidden;
  }
  .modal-hdr {
    padding: 12px 14px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between;
  }
  .modal-hdr h3 { margin: 0; font-size: 15px; color: var(--cyan); }
  .modal-body { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; flex: 1; min-height: 0; }
  .path-row { display: flex; gap: 6px; }
  .path-hint { font-size: 12px; color: var(--muted); }
  .cand-list { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; min-height: 160px; }
  .cand {
    display: flex; align-items: center; gap: 8px; padding: 8px 10px;
    border-radius: 8px; background: var(--bg); border: 1px solid var(--border);
    cursor: pointer;
  }
  .cand:hover { border-color: var(--cyan); }
  .cand-info { flex: 1; min-width: 0; }
  .cand-lbl { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cand-path { font-size: 11px; color: var(--muted); font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge {
    font-size: 10.5px; font-family: var(--mono); padding: 2px 6px; border-radius: 5px;
    background: var(--bg-elev); color: var(--muted); flex-shrink: 0;
  }
  .badge-open { color: var(--green); border: 1px solid #23863688; }
  .badge-mkdir { color: var(--yellow); border: 1px solid #9e6a0388; }
  .badge-dir { color: var(--cyan); }
  .badge-question { color: var(--magenta); border: 1px solid #f778ba66; }
  .badge-blocked { color: var(--red); border: 1px solid #f8514966; }
  .badge-ctx { color: var(--cyan); border: 1px solid #58a6ff55; font-weight: 700; }
  .badge-ctx-warn { color: var(--yellow); border: 1px solid #d2992288; font-weight: 700; }
  .badge-ctx-danger { color: var(--red); border: 1px solid #f8514988; font-weight: 800; }
  .help-body { padding: 12px 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 14px; font-size: 12.5px; }
  .help-sec h4 { margin: 0 0 8px; font-size: 11.5px; letter-spacing: 0.05em; text-transform: uppercase; color: var(--purple); }
  .help-grid { display: flex; flex-direction: column; gap: 6px; }
  .help-item { display: flex; align-items: baseline; gap: 10px; line-height: 1.4; }
  .help-icon { width: 46px; flex-shrink: 0; font-family: var(--mono); font-size: 13px; text-align: center; }
  .help-key { width: 150px; flex-shrink: 0; font-family: var(--mono); font-size: 11.5px; color: var(--cyan); }
  .help-desc { flex: 1; color: var(--text); }

  /* Toast */
  .toast {
    position: fixed; left: 50%; bottom: 86px; transform: translateX(-50%);
    background: #1f2630; border: 1px solid var(--cyan); color: var(--text);
    padding: 8px 14px; border-radius: 10px; font-size: 12.5px; z-index: 60;
    display: none; align-items: center; gap: 10px; box-shadow: 0 8px 24px rgba(0,0,0,0.5);
    max-width: 92vw;
  }
  .toast.show { display: flex; }

  /* Drawer backdrop for mobile */
  .drawer-mask {
    display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.55); z-index: 25;
  }
  .drawer-mask.show { display: block; }

  /* Measure element for exact terminal cell sizing */
  #cell-measure {
    position: fixed; visibility: hidden; pointer-events: none; top: -999px; left: -999px;
    font-family: var(--mono); font-size: 13px; line-height: 1.28; white-space: pre;
  }

  /* Stateful Full Screen Mode (AGY CC fullscreen <-> active Session fullscreen only) */
  .app.fullscreen-mode .menu-btn { display: inline-flex; }
  .app.fullscreen-mode .mobile-back-btn.show { display: inline-flex; }
  .app.fullscreen-mode .sidebar {
    position: fixed; inset: 0; width: 100vw; max-width: 100vw; border-right: 0;
    transform: translateX(-100%); transition: transform 0.16s ease-out;
  }
  .app.fullscreen-mode .sidebar.open { transform: translateX(0); }
  .app.fullscreen-mode .drawer-mask.show { display: none; }

  /* Responsive Mobile / Phone Portrait Layout */
  @media (max-width: 820px), (orientation: portrait) and (max-width: 1024px) {
    #term, #cell-measure { font-size: 11.5px; line-height: 1.26; }
    .t-row { height: 1.26em; }
  }
  @media (max-width: 560px) {
    .view-mode-btn { display: none; }
  }
</style>
</head>
<body>
<div id="app" class="app">
  <div id="drawer-mask" class="drawer-mask"></div>
  <aside id="sidebar" class="sidebar">
    <div class="sb-header">
      <div class="sb-title">
        <span>◆ AGY CC</span>
        <span id="live-pill" class="badge">●0</span>
      </div>
      <div class="sb-actions">
        <button id="btn-close-cc" class="btn btn-accent mobile-back-btn" title="Return to active AGY session">▶ PTY</button>
        <button id="btn-sb-view-mode" class="btn view-mode-btn" title="Swap Full Screen Mode ↔ Split Screen Mode (Alt+F)">⛶ Full</button>
        <button id="btn-help" class="btn" title="Help — Status icons &amp; shortcuts (?)">?</button>
        <button id="btn-refresh" class="btn" title="Refresh">↻</button>
        <button id="btn-new" class="btn btn-primary" title="New session">+ New</button>
      </div>
    </div>
    <div class="sb-controls">
      <div class="sb-tabs">
        <button id="tab-flat" class="btn btn-active">Flat</button>
        <button id="tab-grouped" class="btn">Grouped</button>
        <button id="tab-starred" class="btn" title="Show starred/important sessions only">★ (0)</button>
        <button id="tab-hidden" class="btn">Hidden (0)</button>
      </div>
      <input id="filter-input" class="search-input" type="search" placeholder="Filter project, title, path..." />
    </div>
    <div id="session-list" class="session-list"></div>
  </aside>

  <main class="main">
    <header class="topbar">
      <button id="btn-menu" class="btn btn-accent menu-btn">☰ CC</button>
      <div class="top-info">
        <div id="top-title" class="top-title">AGY Command Center</div>
        <div id="top-sub" class="top-sub">Select a session or tap + New</div>
      </div>
      <div class="top-right">
        <span id="top-ctx" class="badge badge-ctx" style="display:none" title="Context window usage"></span>
        <button id="btn-prev" class="btn" title="Previous session">◀</button>
        <button id="btn-next" class="btn" title="Next session">▶</button>
        <button id="btn-top-new" class="btn btn-accent" title="New session">+</button>
        <button id="btn-stop" class="btn btn-danger" title="Stop running PTY" style="display:none">■</button>
        <button id="btn-view-mode" class="btn view-mode-btn" title="Swap Full Screen Mode ↔ Split Screen Mode (Alt+F)">⛶ Full</button>
        <button id="btn-mode" class="btn" title="Toggle Prompt Bar / Direct Terminal Keyboard">⌨</button>
        <button id="btn-top-help" class="btn" title="Help — Status icons &amp; shortcuts">?</button>
      </div>
    </header>

    <section class="term-wrap" id="term-wrap">
      <div id="term" tabindex="0"></div>
      <div id="welcome" class="welcome">
        <h2>AGY Command Center</h2>
        <div>Live daemon-backed sessions — switch seamlessly between desktop &amp; mobile.</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:6px;">
          <button id="btn-welcome-list" class="btn btn-accent">☰ Open Sessions</button>
          <button id="btn-welcome-new" class="btn btn-primary">+ New Session</button>
        </div>
      </div>
      <button id="scroll-pill" class="scroll-pill">↓ Jump to bottom</button>
    </section>

    <footer id="dock" class="dock">
      <div class="keybar" id="keybar">
        <button class="kchip" data-seq="\\x1b">Esc</button>
        <button class="kchip" data-seq="\\t">Tab</button>
        <button class="kchip" data-seq="\\x1b[Z">⇧Tab</button>
        <button class="kchip" data-seq="\\x1b[A">↑</button>
        <button class="kchip" data-seq="\\x1b[B">↓</button>
        <button class="kchip" data-seq="\\x1b[D">←</button>
        <button class="kchip" data-seq="\\x1b[C">→</button>
        <button class="kchip" data-seq="\\x03">Ctrl+C</button>
        <button class="kchip" data-seq="\\x04">Ctrl+D</button>
        <button class="kchip" data-scroll="6">⇞ PgUp</button>
        <button class="kchip" data-scroll="-6">⇟ PgDn</button>
        <button class="kchip" data-seq="\\r">↵ Enter</button>
      </div>
      <div class="composer">
        <textarea id="prompt-input" rows="1" placeholder="Type prompt (Korean IME / paste supported)..."></textarea>
        <button id="btn-send" class="send-btn">Send ↵</button>
      </div>
      <div class="direct-banner">
        <span>Direct Terminal Keyboard Active (click terminal to type)</span>
        <button id="btn-exit-direct" class="btn">Switch to Prompt Bar</button>
      </div>
    </footer>
  </main>
</div>

<!-- New Session Modal -->
<div id="new-modal" class="backdrop">
  <div class="modal">
    <div class="modal-hdr">
      <h3>New AGY Session — Any Directory</h3>
      <button id="btn-modal-close" class="btn">✕</button>
    </div>
    <div class="modal-body">
      <div class="path-row">
        <input id="new-path-input" class="search-input" placeholder="Filter or type /path, ~/path, ./new-dir..." />
        <button id="btn-path-up" class="btn" title="Parent directory">↑ Up</button>
        <button id="btn-path-home" class="btn" title="Home directory">~</button>
      </div>
      <div id="new-path-hint" class="path-hint"></div>
      <div id="cand-list" class="cand-list"></div>
    </div>
  </div>
</div>

<!-- Help Modal (Status Icons & Shortcuts) -->
<div id="help-modal" class="backdrop">
  <div class="modal">
    <div class="modal-hdr">
      <h3>AGY CC Help — Status Icons &amp; Shortcuts</h3>
      <button id="btn-help-close" class="btn">✕</button>
    </div>
    <div class="help-body">
      <div class="help-sec">
        <h4>Status Icons</h4>
        <div class="help-grid">
          <div class="help-item"><span class="help-icon g-question">?</span><span class="help-desc">Waiting for your answer (<code>ask_question</code> / clarifying prompt)</span></div>
          <div class="help-item"><span class="help-icon g-blocked">!</span><span class="help-desc">Needs approval / sign-in (tool permission, command confirmation, auth)</span></div>
          <div class="help-item"><span class="help-icon g-working">◐</span><span class="help-desc">Working / running (active turn, background task, or subagents)</span></div>
          <div class="help-item"><span class="help-icon g-done">★</span><span class="help-desc">Live PTY idle/done with unread output or newer reply (<code>REP &gt; RD</code>)</span></div>
          <div class="help-item"><span class="help-icon g-idle">●</span><span class="help-desc">Live attached PTY (idle / ready, already read)</span></div>
          <div class="help-item"><span class="help-icon g-unread">•</span><span class="help-desc">Saved session on disk (detached) with unread reply</span></div>
          <div class="help-item"><span class="help-icon g-detached">·</span><span class="help-desc">Saved session on disk (detached; opens via <code>agy -r</code> on demand)</span></div>
          <div class="help-item"><span class="help-icon g-detached">○</span><span class="help-desc">Exited PTY process</span></div>
          <div class="help-item"><span class="help-icon g-blocked">✕</span><span class="help-desc">Error state</span></div>
          <div class="help-item"><span class="help-icon g-gold">★</span><span class="help-desc">Before title / star button: starred / important session (pins to top; TUI: <code>s</code> toggle, <code>S</code> filter)</span></div>
          <div class="help-item"><span class="help-icon g-done">*</span><span class="help-desc">TUI left-edge marker: currently open active session</span></div>
          <div class="help-item"><span class="help-icon" style="color:var(--muted)">REP/RD</span><span class="help-desc">Time since last agent reply / time since you last viewed the session</span></div>
        </div>
      </div>
      <div class="help-sec">
        <h4>TUI Global Shortcuts</h4>
        <div class="help-grid">
          <div class="help-item"><span class="help-key">Ctrl+G</span><span class="help-desc">Toggle focus between Sidebar and Session PTY (<code>Alt+←→</code> also works)</span></div>
          <div class="help-item"><span class="help-key">Ctrl+F / f</span><span class="help-desc">Swap Full Screen Mode (CC ↔ Session fullscreen) ↔ Split Screen Mode</span></div>
          <div class="help-item"><span class="help-key">Ctrl+P / Ctrl+N</span><span class="help-desc">Quick-switch previous / next session (<code>Alt+↑↓</code> also works)</span></div>
          <div class="help-item"><span class="help-key">Ctrl+T</span><span class="help-desc">Start new session in any project or directory</span></div>
          <div class="help-item"><span class="help-key">Ctrl+X → h / ?</span><span class="help-desc">Toggle Help overlay anywhere (<code>?</code> in Sidebar)</span></div>
          <div class="help-item"><span class="help-key">Ctrl+X → u / d</span><span class="help-desc">Scroll PTY scrollback (<code>u/d/↑↓/PgUp/PgDn</code> repeat; <code>0/Esc</code> bottom)</span></div>
          <div class="help-item"><span class="help-key">Ctrl+X → - / = / 0</span><span class="help-desc">Shrink / widen / reset sidebar (or drag divider)</span></div>
          <div class="help-item"><span class="help-key">Ctrl+X → q</span><span class="help-desc">Detach cleanly (live sessions stay running in daemon)</span></div>
          <div class="help-item"><span class="help-key">Ctrl+X → g / ^X</span><span class="help-desc">Pass literal <code>Ctrl+G</code> or <code>Ctrl+X</code> through to active <code>agy</code> PTY</span></div>
        </div>
      </div>
      <div class="help-sec">
        <h4>TUI Sidebar &amp; CLI</h4>
        <div class="help-grid">
          <div class="help-item"><span class="help-key">↑↓ / jk / Ctrl+U D</span><span class="help-desc">Navigate / half-page scroll · <code>Enter</code>/<code>Tab</code> open (or toggle group)</span></div>
          <div class="help-item"><span class="help-key">/ · g · K / J</span><span class="help-desc">Filter · Flat/Grouped · Reorder project group</span></div>
          <div class="help-item"><span class="help-key">s · S</span><span class="help-desc">Star/unstar important session · Filter starred only</span></div>
          <div class="help-item"><span class="help-key">Z · u · h · x</span><span class="help-desc">Hide (<code>Shift+z</code>) · Undo · Hidden view · Stop running PTY</span></div>
          <div class="help-item"><span class="help-key">- · = · 0</span><span class="help-desc">Shrink / widen / reset sidebar width (Split mode)</span></div>
          <div class="help-item"><span class="help-key">agy-cc help</span><span class="help-desc">Print status icons, keybindings &amp; CLI options in terminal</span></div>
        </div>
      </div>
    </div>
  </div>
</div>

<div id="toast" class="toast"></div>
<span id="cell-measure">MMMMMMMMMM</span>

<script>
(() => {
  const state = {
    catalog: [],
    tempSessions: [],
    ptys: new Map(),
    activeSessionId: null,
    groupMode: "flat",
    projectOrder: [],
    showHidden: false,
    showStarredOnly: false,
    filter: "",
    collapsedGroups: new Set(),
    undoStack: [],
    directMode: false,
    cols: 80,
    rows: 24,
    frameRows: [],
    scrollOffset: 0,
    ws: null,
    reconnectTimer: null,
    candidates: [],
    viewMode: "split",
    forceSplitOnCompact: false,
    lastCompactViewport: false,
    initialMobileViewSynced: false,
  };

  const $ = (id) => document.getElementById(id);
  const elApp = $("app");
  const elSidebar = $("sidebar");
  const elMask = $("drawer-mask");
  const elList = $("session-list");
  const elTerm = $("term");
  const elTermWrap = $("term-wrap");
  const elWelcome = $("welcome");
  const elDock = $("dock");
  const elPrompt = $("prompt-input");
  const elScrollPill = $("scroll-pill");
  const elToast = $("toast");
  const elModal = $("new-modal");
  const elHelpModal = $("help-modal");
  const elNewInput = $("new-path-input");
  const elCandList = $("cand-list");
  const elPathHint = $("new-path-hint");

  const MOBILE_MQ = "(max-width: 820px), (orientation: portrait) and (max-width: 1024px)";
  const isMobile = () => window.matchMedia(MOBILE_MQ).matches;
  const canSplitWeb = () => window.innerWidth > 560;
  state.directMode = !isMobile() && !("ontouchstart" in window);
  state.lastCompactViewport = isMobile();
  try {
    const savedMode = localStorage.getItem("agy_cc_view_mode");
    if (savedMode === "fullscreen" || savedMode === "split") state.viewMode = savedMode;
  } catch { /* ignore */ }

  function isFullscreenModeActive() {
    if (!canSplitWeb()) return true;
    if (isMobile()) return !state.forceSplitOnCompact;
    return state.viewMode === "fullscreen";
  }

  function applyViewMode(showNotice = false) {
    const full = isFullscreenModeActive();
    elApp.classList.toggle("fullscreen-mode", full);
    const label = full ? "◫ Split" : "⛶ Full";
    const tip = full
      ? "Swap to Split Screen Mode (Alt+F)"
      : "Swap to Full Screen Mode — AGY CC ↔ Session fullscreen only (Alt+F)";
    for (const id of ["btn-view-mode", "btn-sb-view-mode"]) {
      const b = $(id);
      if (!b) continue;
      b.textContent = label;
      b.title = tip;
      b.classList.toggle("btn-active", full);
    }
    if (!full) {
      elSidebar.classList.remove("open");
      elMask.classList.remove("show");
    } else if (!state.activeSessionId) {
      elSidebar.classList.add("open");
    }
    requestAnimationFrame(() => measureTermSize());
    if (showNotice) {
      showToast(full ? "Full Screen Mode (AGY CC ↔ Session)" : "Split Screen Mode");
    }
  }

  function setViewMode(targetMode) {
    if (targetMode === "split" && !canSplitWeb()) {
      showToast("Screen too narrow for Split mode");
      return;
    }
    if (isMobile()) {
      state.forceSplitOnCompact = targetMode === "split";
    } else {
      state.viewMode = targetMode;
      state.forceSplitOnCompact = false;
      try { localStorage.setItem("agy_cc_view_mode", targetMode); } catch { /* ignore */ }
    }
    applyViewMode(true);
  }

  function toggleViewMode() {
    setViewMode(isFullscreenModeActive() ? "split" : "fullscreen");
  }

  function syncInputMode() {
    elDock.classList.toggle("direct-mode", state.directMode);
    $("btn-mode").classList.toggle("btn-active", state.directMode);
  }
  syncInputMode();
  applyViewMode(false);

  function openDrawer(open) {
    if (open) {
      if (document.activeElement === elPrompt || document.activeElement === elTerm) {
        document.activeElement.blur();
      }
    }
    elSidebar.classList.toggle("open", open);
    elMask.classList.toggle("show", open);
    if (!open) {
      requestAnimationFrame(() => measureTermSize());
    }
  }

  let toastTimer = null;
  function showToast(msg, undoId = null) {
    clearTimeout(toastTimer);
    elToast.innerHTML = "";
    const span = document.createElement("span");
    span.textContent = msg;
    elToast.appendChild(span);
    if (undoId) {
      const btn = document.createElement("button");
      btn.className = "btn btn-accent";
      btn.textContent = "Undo";
      btn.onclick = () => {
        sendWs({ type: "unarchive", sessionId: undoId });
        elToast.classList.remove("show");
      };
      elToast.appendChild(btn);
    }
    elToast.classList.add("show");
    toastTimer = setTimeout(() => elToast.classList.remove("show"), 3500);
  }

  function relAge(ms) {
    if (!ms || ms <= 0) return "--";
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 60) return "now";
    const m = Math.floor(sec / 60);
    if (m < 60) return m + "m";
    const h = Math.floor(m / 60);
    if (h < 48) return h + "h";
    const d = Math.floor(h / 24);
    if (d < 100) return d + "d";
    return Math.floor(d / 30) + "M";
  }

  function measureTermSize() {
    const m = $("cell-measure");
    const rect = m.getBoundingClientRect();
    const charW = rect.width / 10 || 7.8;
    const charH = rect.height || 16.5;
    const wrap = elTermWrap.getBoundingClientRect();
    const cols = Math.max(28, Math.floor((wrap.width - 14) / charW));
    const rows = Math.max(8, Math.floor((wrap.height - 10) / charH));
    const changed = cols !== state.cols || rows !== state.rows;
    state.cols = cols;
    state.rows = rows;
    if (changed && state.activeSessionId) {
      sendWs({ type: "resize", sessionId: state.activeSessionId, cols, rows });
    }
  }
  new ResizeObserver(() => measureTermSize()).observe(elTermWrap);
  function handleViewportResize() {
    const compactNow = isMobile();
    if (compactNow && !state.lastCompactViewport) {
      state.forceSplitOnCompact = false;
    }
    state.lastCompactViewport = compactNow;
    applyViewMode(false);
  }
  window.addEventListener("resize", handleViewportResize);
  window.addEventListener("orientationchange", () => setTimeout(handleViewportResize, 120));

  function sendWs(obj) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(obj));
    }
  }

  function connectWs() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(proto + "//" + location.host + "/ws");
    state.ws = ws;
    ws.onopen = () => {
      measureTermSize();
      if (state.activeSessionId) {
        sendWs({ type: "open", sessionId: state.activeSessionId, cols: state.cols, rows: state.rows });
      }
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "state") {
        state.catalog = msg.catalog || [];
        state.tempSessions = msg.tempSessions || [];
        state.projectOrder = msg.projectOrder || [];
        state.ptys = new Map((msg.ptys || []).map((p) => [p.key, p]));
        if (!state.activeSessionId && msg.lastActiveSessionId && state.ptys.has(msg.lastActiveSessionId)) {
          state.activeSessionId = msg.lastActiveSessionId;
          sendWs({ type: "open", sessionId: state.activeSessionId, cols: state.cols, rows: state.rows });
        } else if (state.activeSessionId && !state.ptys.has(state.activeSessionId)) {
          if (state.activeSessionId.startsWith("new-session-") && msg.lastActiveSessionId && state.ptys.has(msg.lastActiveSessionId)) {
            state.activeSessionId = msg.lastActiveSessionId;
          }
        }
        if (!state.initialMobileViewSynced) {
          state.initialMobileViewSynced = true;
          if (isFullscreenModeActive() && !state.activeSessionId) {
            openDrawer(true);
          }
        }
        renderSidebar();
        renderTopbar();
      } else if (msg.type === "frame") {
        if (msg.sessionId !== state.activeSessionId) return;
        const p = state.ptys.get(msg.sessionId);
        let statusChanged = false;
        if (p && msg.runState) {
          if (p.runState !== msg.runState) {
            p.runState = msg.runState;
            statusChanged = true;
          }
          if (msg.blockedKind !== undefined && p.blockedKind !== msg.blockedKind) {
            p.blockedKind = msg.blockedKind;
            statusChanged = true;
          }
        }
        state.frameRows = msg.rowsHtml || [];
        state.scrollOffset = msg.scrollOffset || 0;
        renderTerminalFull();
        if (statusChanged) { renderSidebar(); renderTopbar(); }
      } else if (msg.type === "frame-diff") {
        if (msg.sessionId !== state.activeSessionId) return;
        const p = state.ptys.get(msg.sessionId);
        let statusChanged = false;
        if (p && msg.runState) {
          if (p.runState !== msg.runState) {
            p.runState = msg.runState;
            statusChanged = true;
          }
          if (msg.blockedKind !== undefined && p.blockedKind !== msg.blockedKind) {
            p.blockedKind = msg.blockedKind;
            statusChanged = true;
          }
        }
        state.scrollOffset = msg.scrollOffset || 0;
        patchTerminalRows(msg.changes || [], msg.rows);
        if (statusChanged) { renderSidebar(); renderTopbar(); }
      } else if (msg.type === "session-opened") {
        state.activeSessionId = msg.sessionId;
        state.frameRows = [];
        openDrawer(false);
        renderSidebar();
        renderTopbar();
      } else if (msg.type === "session-rebound") {
        if (state.activeSessionId === msg.oldSessionId) {
          state.activeSessionId = msg.newSessionId;
          renderSidebar();
          renderTopbar();
        }
      } else if (msg.type === "toast") {
        showToast(msg.message);
      }
    };
    ws.onclose = () => {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(connectWs, 1200);
    };
  }

  function comparePriority(a, b) {
    if (Boolean(a.isNewTemp) !== Boolean(b.isNewTemp)) return a.isNewTemp ? -1 : 1;
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    if (Boolean(a.starred) !== Boolean(b.starred)) return a.starred ? -1 : 1;
    return Math.max(b.lastReplyAtMs || 0, b.updatedAtMs || 0) - Math.max(a.lastReplyAtMs || 0, a.updatedAtMs || 0);
  }

  function allMergedSessions() {
    let base = state.showHidden
      ? state.catalog.filter((s) => s.archived)
      : [...state.tempSessions, ...state.catalog.filter((s) => !s.archived)];
    if (!state.showHidden && state.showStarredOnly) {
      base = base.filter((s) => s.starred);
    }
    const q = state.filter.trim().toLowerCase();
    const filtered = !q
      ? base
      : (() => {
          const terms = q.split(/\\s+/).filter(Boolean);
          return base.filter((s) => {
            const hay = (s.folder + " " + s.title + " " + s.cwd + " " + s.id + " " + (s.preview || "")).toLowerCase();
            return terms.every((t) => hay.includes(t));
          });
        })();
    return [...filtered].sort(comparePriority);
  }

  function isSpecificKind(k) {
    return k === "question" || k === "permission" || k === "auth";
  }

  function mergeKinds(primary, fallback) {
    if (isSpecificKind(primary)) return primary;
    if (isSpecificKind(fallback)) return fallback;
    return primary || fallback || "";
  }

  function glyphFor(s, pty) {
    const unreadReply = !s.archived && s.lastReplyAtMs > 0 && s.lastReadAtMs > 0 && s.lastReplyAtMs > s.lastReadAtMs + 3000;
    const dbBlocked =
      (s.waitingStepCount || 0) > 0 ||
      (s.waitingSubagentCount || 0) > 0 ||
      /WAITING|BLOCKED/i.test(s.dbStatus || "");
    const dbKind = s.waitingKind || (dbBlocked ? "other" : "");
    const dbRunning =
      s.dbStatus === "CASCADE_RUN_STATUS_RUNNING" ||
      Boolean(s.notFullyIdle) ||
      (s.activeSubagentCount || 0) > 0;
    const staleDbRunning =
      Boolean(pty && pty.bridgeConfirmedIdle) &&
      (s.activeSubagentCount || 0) === 0 &&
      (s.waitingSubagentCount || 0) === 0 &&
      ((pty && pty.bridgeUpdatedAtMs) || 0) > (s.updatedAtMs || 0) + 2000;
    const oscSupersedesDbBlocked =
      Boolean(pty && pty.hasOsc7501) &&
      pty.runState !== "blocked" &&
      (s.waitingSubagentCount || 0) === 0 &&
      ((pty && pty.osc7501ClearedBlockedAtMs) || 0) > (s.updatedAtMs || 0);

    let st;
    let blockedKind = "";
    if (pty) {
      st = pty.runState;
      if (st === "blocked") {
        blockedKind = mergeKinds(pty.blockedKind, dbKind) || "other";
      } else if (
        (st === "idle" || st === "done" || st === "working" || st === "starting") &&
        dbBlocked &&
        !oscSupersedesDbBlocked
      ) {
        st = "blocked";
        blockedKind = dbKind || "other";
      } else if ((st === "idle" || st === "done") && dbRunning && !staleDbRunning) {
        st = "working";
      }
    } else if (dbBlocked) {
      st = "blocked";
      blockedKind = dbKind || "other";
    } else if (dbRunning) {
      st = "working";
    } else {
      st = "detached";
    }

    const unread = (pty && pty.unread) || unreadReply || s.markedUnread;
    if (st === "blocked") {
      if (blockedKind === "question") {
        return { ch: "?", cls: "g-question", label: "Waiting for answer", unread: true, state: st, blockedKind };
      }
      const lbl = blockedKind === "auth" ? "Needs sign-in" : "Needs approval";
      return { ch: "!", cls: "g-blocked", label: lbl, unread: true, state: st, blockedKind };
    }
    if (st === "working" || st === "starting") return { ch: "◐", cls: "g-working", label: "Working", unread, state: st, blockedKind: "" };
    if (st === "error") return { ch: "✕", cls: "g-blocked", label: "Error", unread: true, state: st, blockedKind: "" };
    if (st === "done" || (st === "idle" && unread)) return { ch: "★", cls: "g-done", label: "Done (unread)", unread: true, state: st, blockedKind: "" };
    if (st === "idle") return { ch: "●", cls: "g-idle", label: "Live (idle)", unread: false, state: st, blockedKind: "" };
    if (unread) return { ch: "•", cls: "g-unread", label: "Unread reply", unread: true, state: st, blockedKind: "" };
    return { ch: "·", cls: "g-detached", label: "Idle (detached)", unread: false, state: st, blockedKind: "" };
  }

  function renderSidebar() {
    const hiddenCount = state.catalog.filter((s) => s.archived).length;
    const starredCount =
      state.tempSessions.filter((s) => s.starred).length +
      state.catalog.filter((s) => !s.archived && s.starred).length;
    const sessions = allMergedSessions();
    let liveCount = 0;
    let workingCount = 0;
    let questionCount = 0;
    let approvalCount = 0;
    for (const s of sessions) {
      const pty = state.ptys.get(s.id);
      if (pty && pty.runState !== "exited") liveCount++;
      const g = glyphFor(s, pty);
      if (g.state === "blocked") {
        if (g.blockedKind === "question") questionCount++;
        else approvalCount++;
      } else if (g.state === "working" || g.state === "starting") {
        workingCount++;
      }
    }
    const pillEl = $("live-pill");
    const pillParts = [];
    if (approvalCount > 0) pillParts.push("!" + approvalCount);
    if (questionCount > 0) pillParts.push("?" + questionCount);
    if (workingCount > 0) pillParts.push("◐" + workingCount);
    pillParts.push("●" + liveCount);
    pillEl.textContent = pillParts.join(" ");
    pillEl.className = "badge" + (approvalCount > 0 ? " badge-blocked" : questionCount > 0 ? " badge-question" : "");
    $("tab-starred").textContent = "★ (" + starredCount + ")";
    $("tab-hidden").textContent = "Hidden (" + hiddenCount + ")";
    $("tab-flat").classList.toggle("btn-active", !state.showHidden && state.groupMode === "flat");
    $("tab-grouped").classList.toggle("btn-active", !state.showHidden && state.groupMode === "grouped");
    $("tab-starred").classList.toggle("btn-gold", state.showStarredOnly && !state.showHidden);
    $("tab-starred").classList.toggle("btn-active", state.showStarredOnly && !state.showHidden);
    $("tab-hidden").classList.toggle("btn-warn", state.showHidden);
    $("tab-hidden").classList.toggle("btn-active", state.showHidden);

    elList.innerHTML = "";
    if (sessions.length === 0) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:24px 12px;text-align:center;color:var(--muted);font-size:13px;";
      empty.textContent = state.showHidden
        ? "No hidden sessions"
        : state.showStarredOnly
          ? "No starred sessions — click ☆ on any session to star it"
          : "No matching sessions";
      elList.appendChild(empty);
      return;
    }

    const renderRow = (s) => {
      const pty = state.ptys.get(s.id);
      const g = glyphFor(s, pty);
      const row = document.createElement("div");
      row.className =
        "sess-row" +
        (s.starred ? " starred" : "") +
        (s.id === state.activeSessionId ? " active" : "") +
        (g.unread ? " unread" : "");
      const title = (s.isNewTemp && pty && pty.liveTitle) ? pty.liveTitle : s.title;
      const repStr = relAge(s.lastReplyAtMs);
      const rdStr = relAge(s.lastReadAtMs);

      row.innerHTML =
        '<div class="sess-glyph ' + g.cls + '"></div>' +
        '<div class="sess-main">' +
          '<div class="sess-top"><div class="sess-title"></div></div>' +
          '<div class="sess-sub">' +
            '<span class="sess-folder"></span>' +
            '<span class="sess-times"><span class="' + (g.unread ? "rep-unread" : "") + '">R:' + repStr + '</span> · V:' + rdStr + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="sess-row-btns"></div>';

      const glyphEl = row.querySelector(".sess-glyph");
      glyphEl.textContent = g.ch;
      glyphEl.title = g.label || "";
      row.querySelector(".sess-title").textContent = (s.starred ? "★ " : "") + title;
      const subTag = (s.activeSubagentCount || 0) > 0 ? " · sub:" + s.activeSubagentCount : "";
      row.querySelector(".sess-folder").textContent = (s.folder || "~") + subTag;
      row.onclick = () => openSession(s.id);

      const btns = row.querySelector(".sess-row-btns");
      const starB = document.createElement("button");
      starB.className = "icon-btn" + (s.starred ? " star-on" : "");
      starB.title = s.starred ? "Remove star" : "Star / mark important";
      starB.textContent = s.starred ? "★" : "☆";
      starB.onclick = (e) => {
        e.stopPropagation();
        const next = !s.starred;
        s.starred = next;
        sendWs({ type: "set-starred", sessionId: s.id, starred: next });
        showToast((next ? '★ Starred "' : '☆ Unstarred "') + title + '"');
        renderSidebar();
        renderTopbar();
      };
      btns.appendChild(starB);
      if (pty && pty.runState !== "exited") {
        const stopB = document.createElement("button");
        stopB.className = "icon-btn";
        stopB.title = "Stop PTY";
        stopB.textContent = "■";
        stopB.onclick = (e) => {
          e.stopPropagation();
          sendWs({ type: "stop-pty", sessionId: s.id });
        };
        btns.appendChild(stopB);
      }
      const arcB = document.createElement("button");
      arcB.className = "icon-btn";
      arcB.title = state.showHidden ? "Restore" : "Hide from list";
      arcB.textContent = state.showHidden ? "↩" : "×";
      arcB.onclick = (e) => {
        e.stopPropagation();
        if (state.showHidden) {
          sendWs({ type: "unarchive", sessionId: s.id });
          showToast('Restored "' + title + '"');
        } else {
          sendWs({ type: "archive", sessionId: s.id });
          if (!s.isNewTemp) showToast('Hidden "' + title + '"', s.id);
        }
      };
      btns.appendChild(arcB);
      elList.appendChild(row);
    };

    if (state.groupMode === "grouped" && !state.showHidden) {
      const groups = new Map();
      for (const s of sessions) {
        const k = s.folder || "~";
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(s);
      }
      // Policy: within each project sort by new temp + pinned + starred + completion/reply recency; between projects keep fixed/manual order
      for (const list of groups.values()) {
        list.sort(comparePriority);
      }
      const present = Array.from(groups.keys());
      const ordered = [];
      const seen = new Set();
      for (const name of state.projectOrder) {
        if (groups.has(name) && !seen.has(name)) { ordered.push(name); seen.add(name); }
      }
      const unseen = present.filter((n) => !seen.has(n)).sort((a, b) => {
        if (a === "~" && b !== "~") return 1;
        if (b === "~" && a !== "~") return -1;
        return a.localeCompare(b, undefined, { sensitivity: "base" });
      });
      ordered.push(...unseen);

      const moveGroup = (gName, delta) => {
        const vi = ordered.indexOf(gName);
        const ti = vi + delta;
        if (vi === -1 || ti < 0 || ti >= ordered.length) return;
        const target = ordered[ti];
        const full = [];
        const s2 = new Set();
        for (const x of [...state.projectOrder, ...ordered]) {
          if (x && !s2.has(x)) { full.push(x); s2.add(x); }
        }
        const fromIdx = full.indexOf(gName);
        if (fromIdx === -1) return;
        full.splice(fromIdx, 1);
        const tgtIdx = full.indexOf(target);
        full.splice(delta < 0 ? tgtIdx : tgtIdx + 1, 0, gName);
        state.projectOrder = full;
        sendWs({ type: "save-project-order", projectOrder: full });
        renderSidebar();
      };

      for (let gi = 0; gi < ordered.length; gi++) {
        const gName = ordered[gi];
        const list = groups.get(gName);
        const collapsed = state.collapsedGroups.has(gName);
        const hdr = document.createElement("div");
        hdr.className = "group-hdr";
        const lbl = document.createElement("span");
        let grpBadge = "";
        if (collapsed) {
          let gA = 0, gQ = 0, gW = 0, gL = 0;
          for (const gs of list) {
            const gp = state.ptys.get(gs.id);
            if (gp && gp.runState !== "exited") gL++;
            const gg = glyphFor(gs, gp);
            if (gg.state === "blocked") {
              if (gg.blockedKind === "question") gQ++;
              else gA++;
            } else if (gg.state === "working" || gg.state === "starting") {
              gW++;
            }
          }
          const bp = [];
          if (gA > 0) bp.push("!" + gA);
          if (gQ > 0) bp.push("?" + gQ);
          if (gW > 0) bp.push("◐" + gW);
          if (gL > 0) bp.push("●" + gL);
          if (bp.length > 0) grpBadge = "  " + bp.join(" ");
        }
        lbl.textContent = (collapsed ? "▸ " : "▾ ") + gName + " (" + list.length + ")" + grpBadge;
        hdr.appendChild(lbl);

        const gBtns = document.createElement("span");
        gBtns.className = "group-hdr-btns";
        const upB = document.createElement("button");
        upB.className = "icon-btn";
        upB.title = "Move project up";
        upB.textContent = "↑";
        upB.disabled = gi === 0;
        upB.onclick = (e) => { e.stopPropagation(); moveGroup(gName, -1); };
        const dnB = document.createElement("button");
        dnB.className = "icon-btn";
        dnB.title = "Move project down";
        dnB.textContent = "↓";
        dnB.disabled = gi === ordered.length - 1;
        dnB.onclick = (e) => { e.stopPropagation(); moveGroup(gName, 1); };
        gBtns.appendChild(upB);
        gBtns.appendChild(dnB);
        hdr.appendChild(gBtns);

        hdr.onclick = () => {
          if (collapsed) state.collapsedGroups.delete(gName);
          else state.collapsedGroups.add(gName);
          renderSidebar();
        };
        elList.appendChild(hdr);
        if (!collapsed) list.forEach(renderRow);
      }
    } else {
      sessions.forEach(renderRow);
    }
  }

  function renderTopbar() {
    const rec =
      state.tempSessions.find((s) => s.id === state.activeSessionId) ||
      state.catalog.find((s) => s.id === state.activeSessionId);
    const pty = state.activeSessionId ? state.ptys.get(state.activeSessionId) : null;
    if (rec) {
      elWelcome.style.display = "none";
      elTerm.style.display = "block";
      $("btn-close-cc").classList.add("show");
      const g = glyphFor(rec, pty);
      const waitTag =
        g.state === "blocked"
          ? " · " + g.ch + " " + g.label
          : "";
      $("top-title").textContent = (rec.starred ? "★ " : "") + ((rec.isNewTemp && pty && pty.liveTitle) ? pty.liveTitle : rec.title);
      $("top-sub").textContent = (rec.folder || "~") + (rec.cwd ? " · " + rec.cwd : "") + waitTag;
      const ctxEl = $("top-ctx");
      if (pty && typeof pty.contextPct === "number") {
        const pct = Math.max(0, Math.min(100, Math.round(pty.contextPct)));
        ctxEl.textContent = "ctx " + (pty.contextEstimated ? "~" : "") + pct + "%";
        ctxEl.className = "badge " + (pct >= 85 ? "badge-ctx-danger" : pct >= 70 ? "badge-ctx-warn" : "badge-ctx");
        ctxEl.style.display = "inline-flex";
      } else {
        ctxEl.style.display = "none";
      }
      $("btn-stop").style.display = pty && pty.runState !== "exited" ? "inline-flex" : "none";
    } else {
      elWelcome.style.display = "flex";
      elTerm.style.display = "none";
      $("btn-close-cc").classList.remove("show");
      $("top-ctx").style.display = "none";
      $("top-title").textContent = "AGY Command Center";
      $("top-sub").textContent = "Select a session or tap + New";
      $("btn-stop").style.display = "none";
    }
  }

  function renderTerminalFull() {
    elWelcome.style.display = "none";
    elTerm.style.display = "block";
    elTerm.innerHTML = state.frameRows
      .map((h) => '<div class="t-row">' + (h || " ") + "</div>")
      .join("");
    elScrollPill.classList.toggle("show", state.scrollOffset > 0);
    elScrollPill.textContent = "↓ Scroll +" + state.scrollOffset + " · Bottom";
  }

  function patchTerminalRows(changes, totalRows) {
    if (elTerm.childElementCount !== totalRows) {
      while (state.frameRows.length < totalRows) state.frameRows.push(" ");
      state.frameRows.length = totalRows;
      for (const [y, html] of changes) state.frameRows[y] = html;
      renderTerminalFull();
      return;
    }
    for (const [y, html] of changes) {
      state.frameRows[y] = html;
      const node = elTerm.children[y];
      if (node) node.innerHTML = html || " ";
    }
    elScrollPill.classList.toggle("show", state.scrollOffset > 0);
    elScrollPill.textContent = "↓ Scroll +" + state.scrollOffset + " · Bottom";
  }

  function openSession(id) {
    state.activeSessionId = id;
    measureTermSize();
    sendWs({ type: "open", sessionId: id, cols: state.cols, rows: state.rows });
    openDrawer(false);
    renderSidebar();
    renderTopbar();
  }

  function switchRelative(delta) {
    const list = allMergedSessions();
    if (list.length === 0) return;
    const idx = list.findIndex((s) => s.id === state.activeSessionId);
    const next = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
    openSession(list[next].id);
  }

  function sendPrompt() {
    if (!state.activeSessionId) {
      showToast("Open or create a session first");
      return;
    }
    const val = elPrompt.value;
    if (val) {
      sendWs({ type: "input", sessionId: state.activeSessionId, data: val + "\\r" });
    } else {
      sendWs({ type: "input", sessionId: state.activeSessionId, data: "\\r" });
    }
    elPrompt.value = "";
    elPrompt.style.height = "36px";
  }

  // Decode escaped chip sequence strings like "\\x1b[A"
  function decodeSeq(s) {
    return s
      .replace(/\\\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\\\t/g, "\\t")
      .replace(/\\\\r/g, "\\r");
  }

  // Direct keyboard handler when directMode is active
  elTerm.addEventListener("keydown", (e) => {
    if (!state.directMode || !state.activeSessionId) return;
    if (e.isComposing) return;
    let seq = null;
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1) {
      const code = e.key.toLowerCase().charCodeAt(0);
      if (code >= 97 && code <= 122) seq = String.fromCharCode(code - 96);
    } else if (e.key === "Enter") seq = "\\r";
    else if (e.key === "Backspace") seq = "\\x7f";
    else if (e.key === "Tab") seq = e.shiftKey ? "\\x1b[Z" : "\\t";
    else if (e.key === "Escape") seq = "\\x1b";
    else if (e.key === "ArrowUp") seq = "\\x1b[A";
    else if (e.key === "ArrowDown") seq = "\\x1b[B";
    else if (e.key === "ArrowRight") seq = "\\x1b[C";
    else if (e.key === "ArrowLeft") seq = "\\x1b[D";
    else if (e.key === "Home") seq = "\\x1b[H";
    else if (e.key === "End") seq = "\\x1b[F";
    else if (e.key === "Delete") seq = "\\x1b[3~";
    else if (e.key === "PageUp") { e.preventDefault(); sendWs({ type: "scroll", sessionId: state.activeSessionId, delta: 6 }); return; }
    else if (e.key === "PageDown") { e.preventDefault(); sendWs({ type: "scroll", sessionId: state.activeSessionId, delta: -6 }); return; }
    else if (!e.ctrlKey && !e.metaKey && e.key.length === 1) seq = e.key;

    if (seq !== null) {
      e.preventDefault();
      sendWs({ type: "input", sessionId: state.activeSessionId, data: seq });
    }
  });

  // Wheel scrolling & click-to-focus in Direct Mode
  elTerm.addEventListener("click", () => {
    if (state.directMode) elTerm.focus();
  });
  elTermWrap.addEventListener("wheel", (e) => {
    if (!state.activeSessionId) return;
    e.preventDefault();
    sendWs({ type: "scroll", sessionId: state.activeSessionId, delta: e.deltaY < 0 ? 3 : -3 });
  }, { passive: false });

  // Wire UI buttons
  $("btn-menu").onclick = () => openDrawer(!elSidebar.classList.contains("open"));
  $("btn-close-cc").onclick = () => openDrawer(false);
  $("btn-view-mode").onclick = () => toggleViewMode();
  $("btn-sb-view-mode").onclick = () => toggleViewMode();
  $("btn-welcome-list").onclick = () => openDrawer(true);
  elMask.onclick = () => openDrawer(false);
  $("btn-refresh").onclick = () => sendWs({ type: "refresh" });
  $("tab-flat").onclick = () => { state.showHidden = false; state.groupMode = "flat"; renderSidebar(); };
  $("tab-grouped").onclick = () => { state.showHidden = false; state.groupMode = "grouped"; renderSidebar(); };
  $("tab-starred").onclick = () => { state.showHidden = false; state.showStarredOnly = !state.showStarredOnly; renderSidebar(); };
  $("tab-hidden").onclick = () => { state.showHidden = !state.showHidden; if (state.showHidden) state.showStarredOnly = false; renderSidebar(); };
  $("filter-input").oninput = (e) => { state.filter = e.target.value; renderSidebar(); };
  $("btn-prev").onclick = () => switchRelative(-1);
  $("btn-next").onclick = () => switchRelative(1);
  $("btn-stop").onclick = () => { if (state.activeSessionId) sendWs({ type: "stop-pty", sessionId: state.activeSessionId }); };
  $("btn-mode").onclick = () => { state.directMode = !state.directMode; syncInputMode(); if (state.directMode) elTerm.focus(); };
  $("btn-exit-direct").onclick = () => { state.directMode = false; syncInputMode(); elPrompt.focus(); };
  $("btn-send").onclick = () => sendPrompt();
  elScrollPill.onclick = () => { if (state.activeSessionId) sendWs({ type: "scroll", sessionId: state.activeSessionId, reset: true }); };

  elPrompt.addEventListener("input", () => {
    elPrompt.style.height = "36px";
    elPrompt.style.height = Math.min(108, elPrompt.scrollHeight) + "px";
  });
  elPrompt.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isMobile()) {
      e.preventDefault();
      sendPrompt();
    }
  });

  $("keybar").addEventListener("click", (e) => {
    const btn = e.target.closest(".kchip");
    if (!btn || !state.activeSessionId) return;
    if (btn.dataset.scroll) {
      sendWs({ type: "scroll", sessionId: state.activeSessionId, delta: Number(btn.dataset.scroll) });
    } else if (btn.dataset.seq) {
      sendWs({ type: "input", sessionId: state.activeSessionId, data: decodeSeq(btn.dataset.seq) });
    }
  });

  // New Session modal (any project or arbitrary filesystem path)
  let wsFetchSeq = 0;
  async function loadCandidates(q) {
    const seq = ++wsFetchSeq;
    const activeRec = state.catalog.find((s) => s.id === state.activeSessionId);
    const params = new URLSearchParams({ q });
    if (activeRec && activeRec.cwd) params.set("selectedCwd", activeRec.cwd);
    try {
      const res = await fetch("/api/workspaces?" + params.toString());
      if (!res.ok || seq !== wsFetchSeq) return;
      const data = await res.json();
      state.candidates = data.candidates || [];
      elPathHint.textContent = data.statusHint || "";
      renderCandidates();
    } catch {
      // ignore transient network error
    }
  }

  function renderCandidates() {
    elCandList.innerHTML = "";
    if (state.candidates.length === 0) {
      const d = document.createElement("div");
      d.className = "path-hint";
      d.style.padding = "12px";
      d.textContent = "No matching directory — type /path, ~/path, or ./new-folder";
      elCandList.appendChild(d);
      return;
    }
    for (const c of state.candidates) {
      const row = document.createElement("div");
      row.className = "cand";
      const badgeCls = c.kind === "open-exact" ? "badge-open" : c.kind === "create-dir" ? "badge-mkdir" : c.kind === "fs-dir" ? "badge-dir" : "";
      row.innerHTML =
        '<div class="cand-info"><div class="cand-lbl"></div><div class="cand-path"></div></div>' +
        '<span class="badge ' + badgeCls + '"></span>';
      row.querySelector(".cand-lbl").textContent = c.label;
      row.querySelector(".cand-path").textContent = c.displayPath;
      row.querySelector(".badge").textContent = c.badge;

      if (c.kind !== "create-dir") {
        const drill = document.createElement("button");
        drill.className = "btn";
        drill.textContent = "→";
        drill.title = "Browse subfolders";
        drill.onclick = (e) => {
          e.stopPropagation();
          const next = c.displayPath === "/" ? "/" : (c.displayPath.endsWith("/") ? c.displayPath : c.displayPath + "/");
          elNewInput.value = next;
          loadCandidates(next);
          elNewInput.focus();
        };
        row.appendChild(drill);
      }

      row.onclick = () => {
        measureTermSize();
        sendWs({
          type: "new-session",
          path: c.path,
          allowCreate: c.kind === "create-dir",
          cols: state.cols,
          rows: state.rows,
        });
        closeNewModal();
      };
      elCandList.appendChild(row);
    }
  }

  function openNewModal() {
    openDrawer(false);
    elModal.classList.add("open");
    elNewInput.value = "";
    loadCandidates("");
    setTimeout(() => elNewInput.focus(), 40);
  }
  function closeNewModal() {
    elModal.classList.remove("open");
  }

  function openHelpModal() {
    openDrawer(false);
    elHelpModal.classList.add("open");
  }
  function closeHelpModal() {
    elHelpModal.classList.remove("open");
  }
  function toggleHelpModal() {
    if (elHelpModal.classList.contains("open")) closeHelpModal();
    else openHelpModal();
  }

  $("btn-help").onclick = toggleHelpModal;
  $("btn-top-help").onclick = toggleHelpModal;
  $("btn-help-close").onclick = closeHelpModal;
  elHelpModal.addEventListener("click", (e) => { if (e.target === elHelpModal) closeHelpModal(); });
  document.addEventListener("keydown", (e) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      toggleViewMode();
      return;
    }
    if (e.key === "Escape" && elHelpModal.classList.contains("open")) {
      e.preventDefault();
      closeHelpModal();
      return;
    }
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : "";
    const inInput = tag === "input" || tag === "textarea" || e.target === elTerm;
    if (!inInput && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "?") {
      e.preventDefault();
      toggleHelpModal();
    }
  });

  $("btn-new").onclick = openNewModal;
  $("btn-top-new").onclick = openNewModal;
  $("btn-welcome-new").onclick = openNewModal;
  $("btn-modal-close").onclick = closeNewModal;
  elModal.addEventListener("click", (e) => { if (e.target === elModal) closeNewModal(); });
  elNewInput.addEventListener("input", () => loadCandidates(elNewInput.value));
  elNewInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeNewModal();
    if (e.key === "Enter" && state.candidates.length > 0) {
      e.preventDefault();
      const first = state.candidates[0];
      measureTermSize();
      sendWs({
        type: "new-session",
        path: first.path,
        allowCreate: first.kind === "create-dir",
        cols: state.cols,
        rows: state.rows,
      });
      closeNewModal();
    }
  });
  $("btn-path-home").onclick = () => { elNewInput.value = "~/"; loadCandidates("~/"); elNewInput.focus(); };
  $("btn-path-up").onclick = () => {
    let s = elNewInput.value.trim();
    if (s.endsWith("/") && s.length > 1) s = s.slice(0, -1);
    const idx = s.lastIndexOf("/");
    const next = idx > 0 ? s.slice(0, idx + 1) : (idx === 0 ? "/" : "");
    elNewInput.value = next;
    loadCandidates(next);
    elNewInput.focus();
  };

  connectWs();
})();
</script>
</body>
</html>`;
