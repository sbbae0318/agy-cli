import { describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import {
  computeFooterButtons,
  computeHelpMetrics,
  computeLayout,
  getHelpTotalLines,
  isFullscreenOnlyViewport,
  resolveEffectiveViewMode,
  ScreenRenderer,
  setViewModeState,
  toggleViewModeState,
  type ViewModeState,
} from "../src/renderer.ts";
import { buildSidebarItems } from "../src/store.ts";
import type { PtyRenderView, SessionRecord } from "../src/types.ts";
import { displayWidth, stripAnsi } from "../src/unicode.ts";
import { serializeXtermRowHtml } from "../src/xterm-render.ts";

describe("Stage 1: mobile responsive layout & HTML terminal renderer", () => {
  test("phone / portrait / narrow viewports always enforce fullscreen-only mode driven by focus", () => {
    // Classic narrow phone (50x30)
    const mobileList = computeLayout(50, 30, "split", 52, "sidebar");
    expect(mobileList.isNarrow).toBe(true);
    expect(mobileList.mode).toBe("list-only");
    expect(mobileList.sidebarCols).toBe(50);
    expect(mobileList.ptyCols).toBe(0);

    const mobilePty = computeLayout(50, 30, "split", 52, "pty");
    expect(mobilePty.isNarrow).toBe(true);
    expect(mobilePty.mode).toBe("pty-only");
    expect(mobilePty.sidebarCols).toBe(0);
    expect(mobilePty.ptyCols).toBe(50);

    // Modern phone portrait with small font (78x55, keyboard closed) & keyboard open (78x24)
    expect(isFullscreenOnlyViewport(78, 55)).toBe(true);
    expect(isFullscreenOnlyViewport(78, 24)).toBe(true);
    expect(isFullscreenOnlyViewport(95, 30)).toBe(true);
    // High-DPI portrait phone (108x68 -> cols <= 116 && cols < rows * 2)
    expect(isFullscreenOnlyViewport(108, 68)).toBe(true);

    // Crucial: even if requestedMode is stale ("pty-only" while focus="sidebar", or "list-only" while focus="pty"),
    // phone/portrait viewports ALWAYS sync fullscreen mode strictly to active focus!
    const desyncToList = computeLayout(80, 52, "pty-only", 52, "sidebar");
    expect(desyncToList.isNarrow).toBe(true);
    expect(desyncToList.mode).toBe("list-only");
    expect(desyncToList.sidebarCols).toBe(80);
    expect(desyncToList.ptyCols).toBe(0);

    const desyncToPty = computeLayout(80, 52, "list-only", 52, "pty");
    expect(desyncToPty.isNarrow).toBe(true);
    expect(desyncToPty.mode).toBe("pty-only");
    expect(desyncToPty.sidebarCols).toBe(0);
    expect(desyncToPty.ptyCols).toBe(80);

    // Super narrow 32-col portrait screen stays within exact bounds
    const tiny = computeLayout(32, 24, "split", 52, "sidebar");
    expect(tiny.cols).toBe(32);
    expect(tiny.sidebarCols).toBe(32);

    // Desktop landscape terminals (>= 100 cols and landscape aspect ratio) stay in split mode
    const laptop = computeLayout(100, 35, "split", 52, "pty");
    expect(laptop.isNarrow).toBe(false);
    expect(laptop.mode).toBe("split");

    const desktop = computeLayout(120, 36, "split", 52, "pty");
    expect(desktop.isNarrow).toBe(false);
    expect(desktop.mode).toBe("split");
    expect(desktop.sidebarCols).toBe(52);
    expect(desktop.ptyCols).toBe(67);

    // Large desktop portrait monitor (> 116 cols) still allows split
    const largePortrait = computeLayout(140, 80, "split", 52, "pty");
    expect(largePortrait.isNarrow).toBe(false);
    expect(largePortrait.mode).toBe("split");
  });

  test("computeFooterButtons stays visible even during statusMessage toasts and covers overlays", () => {
    const mobilePty = computeLayout(48, 28, "pty-only", 52, "pty");
    // Even with a transient status toast active, [◀ CC] and switching controls MUST stay clickable!
    const ptyBtns = computeFooterButtons({
      layout: mobilePty,
      focus: "pty",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 2,
      statusMessage: "Reattached to daemon (3 live sessions)",
    });
    expect(ptyBtns.map((b) => b.action)).toEqual([
      "open-sidebar",
      "quick-prev",
      "quick-next",
      "new-session",
      "toggle-help",
    ]);
    for (const b of ptyBtns) {
      expect(b.startX).toBeGreaterThanOrEqual(2);
      expect(b.endX).toBeLessThan(mobilePty.cols);
    }

    const mobileHelp = computeLayout(48, 28, "split", 52, "help");
    const helpBtns = computeFooterButtons({
      layout: mobileHelp,
      focus: "help",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 2,
      statusMessage: "",
    });
    expect(helpBtns.map((b) => b.action)).toEqual(["toggle-help"]);
    expect(helpBtns[0]?.label).toBe("[✕ Close]");

    const mobileNew = computeLayout(48, 28, "split", 52, "new-session");
    const newBtns = computeFooterButtons({
      layout: mobileNew,
      focus: "new-session",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 2,
      statusMessage: "",
    });
    expect(newBtns.map((b) => b.action)).toEqual(["close-overlay"]);

    const mobileFilter = computeLayout(48, 28, "split", 52, "filter");
    const filterBtns = computeFooterButtons({
      layout: mobileFilter,
      focus: "filter",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 2,
      statusMessage: "",
    });
    expect(filterBtns.map((b) => b.action)).toEqual(["confirm-filter", "clear-filter"]);

    const mobileSidebar = computeLayout(36, 24, "list-only", 52, "sidebar");
    const sbBtns = computeFooterButtons({
      layout: mobileSidebar,
      focus: "sidebar",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 3,
      statusMessage: "★ Starred session",
    });
    expect(sbBtns.length).toBeGreaterThanOrEqual(3);
    expect(sbBtns[0]?.action).toBe("open-pty");
    for (const b of sbBtns) {
      expect(b.endX).toBeLessThan(mobileSidebar.cols);
    }
  });

  test("serializeXtermRowHtml escapes HTML and preserves TrueColor RGB + Korean CJK + cursor", async () => {
    const term = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
    await new Promise<void>((resolve) => {
      term.write("\x1b[38;2;88;166;255m<안녕>\x1b[0m ok", resolve);
    });
    const html = serializeXtermRowHtml(term, 0, 0, 20, 9);
    expect(html).toContain("color:rgb(88,166,255)");
    expect(html).toContain("&lt;안녕&gt;");
    expect(html).not.toContain("<안녕>");
    expect(html).toContain('<span class="t-cur">');
    term.dispose();
  });

  test("ScreenRenderer renders distinct ? / ! / ◐ / ● glyphs and header stats with exact column widths", () => {
    const now = Date.now();
    const mkSess = (
      id: string,
      title: string,
      overrides: Partial<SessionRecord> = {}
    ): SessionRecord => ({
      id,
      rawTitle: title,
      title,
      preview: "",
      cwd: "/tmp/demo",
      folder: "demo",
      updatedAtMs: now,
      lastReplyAtMs: now,
      lastReadAtMs: now,
      stepCount: 5,
      pinned: false,
      archived: false,
      starred: false,
      markedUnread: false,
      dbStatus: "CASCADE_RUN_STATUS_IDLE",
      notFullyIdle: false,
      activeSubagentCount: 0,
      waitingStepCount: 0,
      waitingKind: "",
      waitingSubagentCount: 0,
      isInteractive: true,
      ...overrides,
    });

    const items = [
      {
        kind: "session" as const,
        session: mkSess("s-q", "Ask Design Question", {
          dbStatus: "CASCADE_RUN_STATUS_RUNNING",
          notFullyIdle: true,
          waitingStepCount: 1,
          waitingKind: "question",
        }),
      },
      {
        kind: "session" as const,
        session: mkSess("s-p", "Approve Shell Cmd", {
          dbStatus: "CASCADE_RUN_STATUS_RUNNING",
          notFullyIdle: true,
          waitingStepCount: 1,
          waitingKind: "permission",
        }),
      },
      {
        kind: "session" as const,
        session: mkSess("s-w", "Building Tests", {
          dbStatus: "CASCADE_RUN_STATUS_RUNNING",
          notFullyIdle: true,
        }),
      },
    ];

    const livePtys = new Map<string, PtyRenderView>([
      [
        "s-q",
        {
          key: "s-q",
          cwd: "/tmp/demo",
          runState: "blocked",
          blockedKind: "question",
          liveTitle: "",
          unread: false,
          cursorVisible: true,
          scrollOffset: 0,
          exitCode: null,
          isRunning: () => true,
          getCursorPosition: () => ({ x: 0, y: 0 }),
          getMouseTrackingMode: () => "none",
          isBracketedPasteMode: () => false,
          renderRow: () => "",
        },
      ],
    ]);

    const captureRender = (cols: number, rows: number, sidebarW: number): string[] => {
      const renderer = new ScreenRenderer();
      const layout = computeLayout(cols, rows, "split", sidebarW, "sidebar");
      let raw = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        raw += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      try {
        renderer.render({
          layout,
          focus: "sidebar",
          groupMode: "flat",
          items,
          selectedIndex: 0,
          scrollTop: 0,
          activeSessionId: null,
          activePty: null,
          livePtys,
          filterQuery: "",
          showAll: false,
          showArchived: false,
          archivedCount: 0,
          skipPermissions: false,
          draggingDivider: false,
          statusMessage: "",
          spinnerFrame: 0,
          newSessionCandidates: [],
          newSessionIndex: 0,
          newSessionScrollTop: 0,
          newSessionQuery: "",
          newSessionCursor: 0,
          newSessionStatusHint: "",
        });
      } finally {
        process.stdout.write = origWrite;
      }
      // Split positioned rows (`\x1b[<row>;1H`)
      const rowMatches = Array.from(raw.matchAll(/\x1b\[(\d+);1H([^\x1b]*?(?:(?=\x1b\[\d+;1H|\x1b\[\?2026l)|$))/g));
      // Easier: split on CSI `<n>;1H`
      const stripped = raw.replace(/\x1b\[\?2026[hl]|\x1b\[\?25[hl]/g, "");
      const parts = stripped.split(/\x1b\[\d+;1H/).filter((p) => p.length > 0);
      expect(rowMatches.length).toBeGreaterThanOrEqual(0);
      return parts.map((p) => stripAnsi(p));
    };

    // Desktop split (120 cols, 52-col sidebar)
    const wideRows = captureRender(120, 18, 52);
    expect(wideRows.length).toBe(18);
    expect(wideRows[0]).toContain("!1 ?1 ◐1 ●1");
    expect(wideRows[2]).toContain("Ask Design Question");
    expect(wideRows[2]).toContain(" ? ");
    expect(wideRows[3]).toContain("Approve Shell Cmd");
    expect(wideRows[3]).toContain(" ! ");
    expect(wideRows[4]).toContain("Building Tests");
    expect(wideRows[4]).toContain(" ◐ ");
    expect(wideRows.join("\n")).toContain("Waiting for answer (question)");
    for (const r of wideRows) {
      expect(displayWidth(r)).toBe(120);
    }

    // Narrow mobile portrait (32 cols)
    const narrowRows = captureRender(32, 14, 52);
    expect(narrowRows.length).toBe(14);
    expect(narrowRows[0]).toContain("!1 ?1 ●1");
    for (const r of narrowRows) {
      expect(displayWidth(r)).toBe(32);
    }

    // Ghost/orphaned live PTY NOT in `items` MUST NOT inflate header `!` or `●` counts!
    const liveWithGhost = new Map<string, PtyRenderView>(livePtys);
    liveWithGhost.set("ghost-deleted-id", {
      key: "ghost-deleted-id",
      cwd: "/tmp/deleted",
      runState: "blocked",
      blockedKind: "permission",
      liveTitle: "",
      unread: false,
      cursorVisible: true,
      scrollOffset: 0,
      exitCode: null,
      isRunning: () => true,
      getCursorPosition: () => ({ x: 0, y: 0 }),
      getMouseTrackingMode: () => "none",
      isBracketedPasteMode: () => false,
      renderRow: () => "",
    });
    const ghostCapture = (
      mode: "flat" | "grouped",
      renderItems: typeof items | ReturnType<typeof buildSidebarItems>,
      cols = 120
    ): string[] => {
      const renderer = new ScreenRenderer();
      const layout = computeLayout(cols, 14, "split", 52, "sidebar");
      let raw = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        raw += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      try {
        renderer.render({
          layout,
          focus: "sidebar",
          groupMode: mode,
          items: renderItems,
          selectedIndex: 0,
          scrollTop: 0,
          activeSessionId: null,
          activePty: null,
          livePtys: liveWithGhost,
          filterQuery: "",
          showAll: false,
          showArchived: false,
          archivedCount: 0,
          skipPermissions: false,
          draggingDivider: false,
          statusMessage: "",
          spinnerFrame: 0,
          newSessionCandidates: [],
          newSessionIndex: 0,
          newSessionScrollTop: 0,
          newSessionQuery: "",
          newSessionCursor: 0,
          newSessionStatusHint: "",
        });
      } finally {
        process.stdout.write = origWrite;
      }
      const stripped = raw.replace(/\x1b\[\?2026[hl]|\x1b\[\?25[hl]/g, "");
      return stripped
        .split(/\x1b\[\d+;1H/)
        .filter((p) => p.length > 0)
        .map((p) => stripAnsi(p));
    };

    // Even with a blocked ghost PTY in livePtys, header still matches visible items (!1 ?1 ◐1 ●1, NOT !2 ●2)
    const ghostFlatRows = ghostCapture("flat", items);
    expect(ghostFlatRows[0]).toContain("!1 ?1 ◐1 ●1");
    expect(ghostFlatRows[0]).not.toContain("!2");
    expect(ghostFlatRows[0]).not.toContain("●2");

    // Collapsed project group shows matching `!1 ?1 ◐1 ●1` badges on the group header row with exact width!
    const groupedCollapsed = buildSidebarItems(
      items.map((i) => i.session),
      "grouped",
      new Set(["demo"])
    );
    const groupedRows = ghostCapture("grouped", groupedCollapsed);
    expect(groupedRows[0]).toContain("!1 ?1 ◐1 ●1");
    expect(groupedRows[1]).toContain("PROJECTS (3)");
    expect(groupedRows[2]).toContain("▸ demo (3)");
    expect(groupedRows[2]).toContain("!1 ?1 ◐1 ●1");
    for (const r of groupedRows) {
      expect(displayWidth(r)).toBe(120);
    }
  });

  test("ScreenRenderer renders scrollable Help overlay across desktop, fullscreen, and narrow screens with exact widths", () => {
    const captureHelp = (
      cols: number,
      rows: number,
      layoutMode: "split" | "pty-only",
      helpScrollTop = 0
    ): string[] => {
      const renderer = new ScreenRenderer();
      const layout = computeLayout(cols, rows, layoutMode, 52, "help");
      let raw = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        raw += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      try {
        renderer.render({
          layout,
          focus: "help",
          groupMode: "flat",
          items: [],
          selectedIndex: 0,
          scrollTop: 0,
          activeSessionId: null,
          activePty: null,
          livePtys: new Map(),
          filterQuery: "",
          showAll: false,
          showArchived: false,
          archivedCount: 0,
          skipPermissions: false,
          draggingDivider: false,
          statusMessage: "",
          spinnerFrame: 0,
          newSessionCandidates: [],
          newSessionIndex: 0,
          newSessionScrollTop: 0,
          newSessionQuery: "",
          newSessionCursor: 0,
          newSessionStatusHint: "",
          helpScrollTop,
        });
      } finally {
        process.stdout.write = origWrite;
      }
      const stripped = raw.replace(/\x1b\[\?2026[hl]|\x1b\[\?25[hl]/g, "");
      return stripped
        .split(/\x1b\[\d+;1H/)
        .filter((p) => p.length > 0)
        .map((p) => stripAnsi(p));
    };

    // Desktop split (120x24) — top shows Status Icons legend
    const desktopTop = captureHelp(120, 24, "split", 0);
    expect(desktopTop.length).toBe(24);
    const topText = desktopTop.join("\n");
    expect(topText).toContain("AGY CC Help");
    expect(topText).toContain("STATUS ICONS");
    for (const glyph of ["?", "!", "◐", "★", "●", "•", "·", "○", "✕", "*"]) {
      expect(topText).toContain(glyph);
    }
    for (const r of desktopTop) {
      expect(displayWidth(r)).toBe(120);
    }

    // Scrolled to middle & bottom — shows mobile-friendly global/sidebar keys & CLI Commands
    const desktopLayout = computeLayout(120, 24, "split", 52, "help");
    const metrics = computeHelpMetrics(desktopLayout);
    const maxScroll = Math.max(0, getHelpTotalLines() - metrics.bodyVisibleRows);
    expect(maxScroll).toBeGreaterThan(0);
    const desktopMid = captureHelp(120, 24, "split", Math.floor(maxScroll / 2));
    const midText = desktopMid.join("\n");
    expect(midText).toContain("Ctrl+F");
    expect(midText).toContain("Ctrl+X");
    expect(midText).toContain("SIDEBAR KEYBINDINGS");
    const desktopBottom = captureHelp(120, 24, "split", maxScroll);
    const bottomText = desktopBottom.join("\n");
    expect(bottomText).toContain("s / S");
    expect(bottomText).toContain("Z (Shift+z)");
    expect(bottomText).toContain("- / = / 0");
    expect(bottomText).toContain("CLI COMMANDS");
    expect(bottomText).toContain("agy-cc help");
    const allHelpText = [topText, midText, bottomText].join("\n");
    for (const legacy of ["F1", "F2", "F3", "Delete", "Ctrl+\\", "Shift+PgUp", "Shift+↑"]) {
      expect(allHelpText).not.toContain(legacy);
    }
    for (const r of desktopBottom) {
      expect(displayWidth(r)).toBe(120);
    }

    // Fullscreen PTY (80x24) and ultra-narrow mobile portrait (32x16) maintain exact displayWidth
    for (const [cols, rows, mode] of [
      [80, 24, "pty-only"],
      [32, 16, "split"],
    ] as const) {
      const rendered = captureHelp(cols, rows, mode, 0);
      expect(rendered.length).toBe(rows);
      expect(rendered.join("\n")).toContain("STATUS ICONS");
      for (const r of rendered) {
        expect(displayWidth(r)).toBe(cols);
      }
    }
  });

  test("ScreenRenderer renders starred gold ★ prefix and [STR] starred-only mode with exact widths", () => {
    const now = Date.now();
    const starredSess: SessionRecord = {
      id: "s-star",
      rawTitle: "Critical Prod Fix",
      title: "Critical Prod Fix",
      preview: "",
      cwd: "/tmp/api",
      folder: "api",
      updatedAtMs: now,
      lastReplyAtMs: now,
      lastReadAtMs: now,
      stepCount: 3,
      pinned: false,
      archived: false,
      starred: true,
      markedUnread: false,
      dbStatus: "CASCADE_RUN_STATUS_IDLE",
      notFullyIdle: false,
      activeSubagentCount: 0,
      isInteractive: true,
    };

    const renderWith = (
      cols: number,
      mode: "flat" | "grouped",
      showStarredOnly: boolean
    ): string[] => {
      const renderer = new ScreenRenderer();
      const layout = computeLayout(cols, 16, "split", 52, "sidebar");
      const items = buildSidebarItems([starredSess], mode, new Set());
      let raw = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        raw += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      try {
        renderer.render({
          layout,
          focus: "sidebar",
          groupMode: mode,
          items,
          selectedIndex: mode === "grouped" ? 1 : 0,
          scrollTop: 0,
          activeSessionId: null,
          activePty: null,
          livePtys: new Map(),
          filterQuery: "",
          showAll: false,
          showArchived: false,
          archivedCount: 0,
          showStarredOnly,
          starredCount: 1,
          skipPermissions: false,
          draggingDivider: false,
          statusMessage: "",
          spinnerFrame: 0,
          newSessionCandidates: [],
          newSessionIndex: 0,
          newSessionScrollTop: 0,
          newSessionQuery: "",
          newSessionCursor: 0,
          newSessionStatusHint: "",
        });
      } finally {
        process.stdout.write = origWrite;
      }
      const stripped = raw.replace(/\x1b\[\?2026[hl]|\x1b\[\?25[hl]/g, "");
      return stripped
        .split(/\x1b\[\d+;1H/)
        .filter((p) => p.length > 0)
        .map((p) => stripAnsi(p));
    };

    const flatRows = renderWith(120, "flat", true);
    expect(flatRows[0]).toContain("[STR]");
    expect(flatRows[1]).toContain("★ STARRED (1)");
    expect(flatRows[2]).toContain("★ Critical Prod Fix");
    expect(flatRows.join("\n")).toContain("Title   : ★ Critical Prod Fix");
    for (const r of flatRows) expect(displayWidth(r)).toBe(120);

    const groupedRows = renderWith(120, "grouped", false);
    expect(groupedRows[3]).toContain("★ Critical Prod Fix");
    for (const r of groupedRows) expect(displayWidth(r)).toBe(120);

    const mobileRows = renderWith(32, "flat", true);
    expect(mobileRows[0]).toContain("[STR]");
    expect(mobileRows[2]).toContain("★ ");
    for (const r of mobileRows) expect(displayWidth(r)).toBe(32);

    const mobileBtns = computeFooterButtons({
      layout: computeLayout(48, 24, "list-only", 52, "sidebar"),
      focus: "sidebar",
      activeSessionId: "s-star",
      showArchived: false,
      archivedCount: 0,
      statusMessage: "",
    });
    expect(mobileBtns.map((b) => b.action)).toContain("toggle-star");
  });

  test("stateful Full Screen Mode <-> Split Screen Mode swaps cleanly on desktop, compact, and tiny terminals", () => {
    // 1. Desktop (140x40): starts in split, toggle enters Full Screen Mode (AGY CC <-> Session fullscreen only)
    let state: ViewModeState = { viewMode: "split", forceSplitOnCompact: false };
    expect(resolveEffectiveViewMode(140, 40, state).effectiveMode).toBe("split");

    const toFull = toggleViewModeState(140, 40, state);
    expect(toFull.changed).toBe(true);
    expect(toFull.effectiveMode).toBe("fullscreen");
    expect(toFull.shouldPersist).toBe(true);
    state = toFull.next;

    // In Full Screen Mode on desktop: sidebar focus -> 100% fullscreen AGY CC; pty focus -> 100% fullscreen Session
    const deskFullCC = computeLayout(140, 40, "split", 52, "sidebar", "fullscreen");
    expect(deskFullCC.isFullscreen).toBe(true);
    expect(deskFullCC.canSplit).toBe(true);
    expect(deskFullCC.mode).toBe("list-only");
    expect(deskFullCC.sidebarCols).toBe(140);
    expect(deskFullCC.ptyCols).toBe(0);

    const deskFullPty = computeLayout(140, 40, "split", 52, "pty", "fullscreen");
    expect(deskFullPty.isFullscreen).toBe(true);
    expect(deskFullPty.mode).toBe("pty-only");
    expect(deskFullPty.sidebarCols).toBe(0);
    expect(deskFullPty.ptyCols).toBe(140);

    // Desktop Full Screen Mode exposes clickable [Split] button in both CC and PTY footers
    const fullPtyBtns = computeFooterButtons({
      layout: deskFullPty,
      focus: "pty",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 0,
    });
    expect(fullPtyBtns.map((b) => b.action)).toContain("open-sidebar");
    expect(fullPtyBtns.map((b) => b.action)).toContain("toggle-fullscreen");

    const fullCcBtns = computeFooterButtons({
      layout: deskFullCC,
      focus: "sidebar",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 0,
    });
    expect(fullCcBtns.map((b) => b.action)).toContain("open-pty");
    expect(fullCcBtns.map((b) => b.action)).toContain("toggle-fullscreen");

    // Toggle back to Split Screen Mode on desktop
    const backSplit = toggleViewModeState(140, 40, state);
    expect(backSplit.changed).toBe(true);
    expect(backSplit.effectiveMode).toBe("split");
    expect(backSplit.shouldPersist).toBe(true);
    state = backSplit.next;

    const deskSplit = computeLayout(140, 40, "split", 52, "pty", "split");
    expect(deskSplit.isFullscreen).toBe(false);
    expect(deskSplit.mode).toBe("split");
    expect(deskSplit.sidebarCols).toBe(52);
    expect(deskSplit.ptyCols).toBe(87);

    // 2. Compact splittable screen (80x28): defaults to Full Screen even when desktop prefers split,
    //    allows explicit in-session swap to Split without overwriting desktop preference
    expect(resolveEffectiveViewMode(80, 28, state).effectiveMode).toBe("fullscreen");
    const compactSplit = toggleViewModeState(80, 28, state);
    expect(compactSplit.changed).toBe(true);
    expect(compactSplit.effectiveMode).toBe("split");
    expect(compactSplit.shouldPersist).toBe(false);
    expect(compactSplit.next.forceSplitOnCompact).toBe(true);
    const compactSplitLayout = computeLayout(80, 28, "split", 36, "pty", "split");
    expect(compactSplitLayout.isFullscreen).toBe(false);
    expect(compactSplitLayout.mode).toBe("split");

    // 3. Tiny portrait phone (48x30, < 60 cols): stays safely in Full Screen Mode even if split requested
    const tinyTrySplit = setViewModeState(48, 30, state, "split");
    expect(tinyTrySplit.changed).toBe(false);
    expect(tinyTrySplit.effectiveMode).toBe("fullscreen");
    expect(tinyTrySplit.reason).toContain("min 60 cols");
  });

  test("ScreenRenderer pins live ctx N% cleanly in mobile fullscreen and desktop split footers without overflow", () => {
    const now = Date.now();
    const sess: SessionRecord = {
      id: "s-ctx",
      rawTitle: "Long Mobile Context Test",
      title: "Long Mobile Context Test",
      preview: "",
      cwd: "/tmp/demo",
      folder: "demo",
      updatedAtMs: now,
      lastReplyAtMs: now,
      lastReadAtMs: now,
      stepCount: 5,
      pinned: false,
      archived: false,
      starred: false,
      markedUnread: false,
      dbStatus: "CASCADE_RUN_STATUS_IDLE",
      notFullyIdle: false,
      activeSubagentCount: 0,
      isInteractive: true,
    };
    const pty: PtyRenderView = {
      key: "s-ctx",
      cwd: "/tmp/demo",
      runState: "idle",
      liveTitle: "",
      unread: false,
      cursorVisible: true,
      scrollOffset: 0,
      exitCode: null,
      contextPct: 86,
      contextEstimated: false,
      isRunning: () => true,
      getCursorPosition: () => ({ x: 0, y: 0 }),
      getMouseTrackingMode: () => "none",
      isBracketedPasteMode: () => false,
      renderRow: (_y, w) => " ".repeat(w),
    };

    const renderFooter = (cols: number, focus: "pty" | "sidebar", viewMode: "fullscreen" | "split"): string => {
      const renderer = new ScreenRenderer();
      const layout = computeLayout(cols, 14, "split", 44, focus, viewMode);
      let raw = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        raw += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      try {
        renderer.render({
          layout,
          focus,
          groupMode: "flat",
          items: [{ kind: "session", session: sess }],
          selectedIndex: 0,
          scrollTop: 0,
          activeSessionId: "s-ctx",
          activePty: pty,
          livePtys: new Map([["s-ctx", pty]]),
          filterQuery: "",
          showAll: false,
          showArchived: false,
          archivedCount: 0,
          skipPermissions: false,
          draggingDivider: false,
          statusMessage: "",
          spinnerFrame: 0,
          newSessionCandidates: [],
          newSessionIndex: 0,
          newSessionScrollTop: 0,
          newSessionQuery: "",
          newSessionCursor: 0,
          newSessionStatusHint: "",
        });
      } finally {
        process.stdout.write = origWrite;
      }
      const stripped = raw.replace(/\x1b\[\?2026[hl]|\x1b\[\?25[hl]/g, "");
      const rows = stripped
        .split(/\x1b\[\d+;1H/)
        .filter((p) => p.length > 0)
        .map((p) => stripAnsi(p));
      for (const r of rows) expect(displayWidth(r)).toBe(cols);
      return rows[rows.length - 1]!;
    };

    // Mobile portrait (36 cols & 48 cols) fullscreen PTY footer pins `ctx 86%` without clipping
    const f36 = renderFooter(36, "pty", "fullscreen");
    expect(f36).toContain("[◀ CC]");
    expect(f36).toContain("ctx 86%");

    const f48 = renderFooter(48, "pty", "fullscreen");
    expect(f48).toContain("[◀ CC]");
    expect(f48).toContain("ctx 86%");

    // Desktop split (120 cols) footer also shows `ctx 86%` cleanly
    const f120 = renderFooter(120, "pty", "split");
    expect(f120).toContain("ctx 86%");
    expect(f120).toContain("Ctrl+F Full");
    expect(f120).toContain("Ctrl+X More");
    expect(f120).not.toContain("F1");
    expect(f120).not.toContain("F2");
    expect(f120).not.toContain("F3");
  });

  test("ScreenRenderer displays live Ctrl+X leader guide and PTY scroll-repeat footer across mobile and desktop widths", () => {
    const pty: PtyRenderView = {
      key: "s-scr",
      cwd: "/tmp/demo",
      runState: "idle",
      liveTitle: "",
      unread: false,
      cursorVisible: true,
      scrollOffset: 12,
      exitCode: null,
      contextPct: 42,
      contextEstimated: false,
      isRunning: () => true,
      getCursorPosition: () => ({ x: 0, y: 0 }),
      getMouseTrackingMode: () => "none",
      isBracketedPasteMode: () => false,
      renderRow: (_y, w) => " ".repeat(w),
    };

    const renderBar = (
      cols: number,
      opts: { leaderActive?: boolean; ptyScrollMode?: boolean }
    ): string => {
      const renderer = new ScreenRenderer();
      const layout = computeLayout(cols, 14, "split", 44, "pty", cols < 60 ? "fullscreen" : "split");
      let raw = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        raw += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      try {
        renderer.render({
          layout,
          focus: "pty",
          groupMode: "flat",
          items: [],
          selectedIndex: 0,
          scrollTop: 0,
          activeSessionId: "s-scr",
          activePty: pty,
          livePtys: new Map([["s-scr", pty]]),
          filterQuery: "",
          showAll: false,
          showArchived: false,
          archivedCount: 0,
          skipPermissions: false,
          draggingDivider: false,
          statusMessage: "",
          spinnerFrame: 0,
          newSessionCandidates: [],
          newSessionIndex: 0,
          newSessionScrollTop: 0,
          newSessionQuery: "",
          newSessionCursor: 0,
          newSessionStatusHint: "",
          leaderActive: opts.leaderActive,
          ptyScrollMode: opts.ptyScrollMode,
        });
      } finally {
        process.stdout.write = origWrite;
      }
      const stripped = raw.replace(/\x1b\[\?2026[hl]|\x1b\[\?25[hl]/g, "");
      const rows = stripped
        .split(/\x1b\[\d+;1H/)
        .filter((p) => p.length > 0)
        .map((p) => stripAnsi(p));
      for (const r of rows) expect(displayWidth(r)).toBe(cols);
      return rows[rows.length - 1]!;
    };

    for (const cols of [36, 64, 120]) {
      const leaderBar = renderBar(cols, { leaderActive: true });
      expect(leaderBar).toContain("^X:");
      expect(leaderBar).toContain("u/d");
      const scrollBar = renderBar(cols, { ptyScrollMode: true });
      expect(scrollBar).toContain("SCROLL");
      expect(scrollBar).toContain("12");
    }
    expect(renderBar(120, { ptyScrollMode: true })).toContain("ctx 42%");
  });
});
