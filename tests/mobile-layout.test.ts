import { describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { computeFooterButtons, computeLayout } from "../src/renderer.ts";
import { serializeXtermRowHtml } from "../src/xterm-render.ts";

describe("Stage 1: mobile responsive layout & HTML terminal renderer", () => {
  test("narrow terminal (< 72 cols) switches split between list-only and pty-only by focus", () => {
    const mobileList = computeLayout(50, 30, "split", 52, "sidebar");
    expect(mobileList.isNarrow).toBe(true);
    expect(mobileList.mode).toBe("list-only");
    expect(mobileList.sidebarCols).toBe(50);
    expect(mobileList.ptyCols).toBe(0);

    // Crucial fix: focusing PTY on narrow mobile screen MUST render fullscreen pty-only!
    const mobilePty = computeLayout(50, 30, "split", 52, "pty");
    expect(mobilePty.isNarrow).toBe(true);
    expect(mobilePty.mode).toBe("pty-only");
    expect(mobilePty.sidebarCols).toBe(0);
    expect(mobilePty.ptyCols).toBe(50);

    // Super narrow 32-col portrait screen stays within exact bounds
    const tiny = computeLayout(32, 24, "split", 52, "sidebar");
    expect(tiny.cols).toBe(32);
    expect(tiny.sidebarCols).toBe(32);

    // Wide terminal (>= 72 cols) stays in split mode
    const desktop = computeLayout(120, 36, "split", 52, "pty");
    expect(desktop.isNarrow).toBe(false);
    expect(desktop.mode).toBe("split");
    expect(desktop.sidebarCols).toBe(52);
    expect(desktop.ptyCols).toBe(67);
  });

  test("computeFooterButtons exposes non-overflowing touch hitboxes on mobile & fullscreen PTY", () => {
    const mobilePty = computeLayout(48, 28, "pty-only", 52, "pty");
    const ptyBtns = computeFooterButtons({
      layout: mobilePty,
      focus: "pty",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 2,
      statusMessage: "",
    });
    expect(ptyBtns.map((b) => b.action)).toEqual([
      "open-sidebar",
      "quick-prev",
      "quick-next",
      "new-session",
    ]);
    for (const b of ptyBtns) {
      expect(b.startX).toBeGreaterThanOrEqual(2);
      expect(b.endX).toBeLessThan(mobilePty.cols);
    }

    const mobileSidebar = computeLayout(36, 24, "list-only", 52, "sidebar");
    const sbBtns = computeFooterButtons({
      layout: mobileSidebar,
      focus: "sidebar",
      activeSessionId: "s1",
      showArchived: false,
      archivedCount: 3,
      statusMessage: "",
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
});
