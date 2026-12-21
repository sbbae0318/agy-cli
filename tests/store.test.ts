import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSidebarItems,
  filterSessions,
  folderLabel,
  formatRelativeAge,
  isSessionRunning,
  loadSessionCatalog,
  loadUiState,
  moveProjectInOrder,
  parseAnnotationPbtxt,
  parseWorkspaceUri,
  readLastReplyTimestampMs,
  resolveProjectOrder,
  saveUiState,
  splitPrefixedTitle,
} from "../src/store.ts";
import { effectiveSessionState, hasUnreadReply } from "../src/renderer.ts";
import type { PtyRenderView, SessionRecord } from "../src/types.ts";

describe("store parsers", () => {
  test("parses annotation .pbtxt including octal UTF-8 escapes and last_user_view_time", () => {
    const pbtxt =
      'title:"web-app\\342\\240\\200 | API \\354\\235\\270\\355\\224\\204\\353\\235\\274" pinned:true archived:false last_user_view_time:{seconds:1797751700 nanos:500000000} marked_as_unread:true';
    const parsed = parseAnnotationPbtxt(pbtxt);
    expect(parsed.title).toBe("web-app\u2800 | API 인프라");
    expect(parsed.pinned).toBe(true);
    expect(parsed.archived).toBe(false);
    expect(parsed.markedUnread).toBe(true);
    expect(parsed.lastViewAtMs).toBe(1797751700500);
  });

  test("splits braille-padded prefix without duplicating folder", () => {
    const { prefixFolder, cleanTitle } = splitPrefixedTitle(
      "api-server\u2800\u2800\u2800\u2800 | Auth Refactor"
    );
    expect(prefixFolder).toBe("api-server");
    expect(cleanTitle).toBe("Auth Refactor");

    const plain = splitPrefixedTitle("Normal session title");
    expect(plain.prefixFolder).toBe("");
    expect(plain.cleanTitle).toBe("Normal session title");
  });

  test("normalizes workspace URIs and worktree folder labels", () => {
    expect(parseWorkspaceUri('["file:///home/user/project/agy-cli"]')).toBe(
      "/home/user/project/agy-cli"
    );
    expect(folderLabel("/home/user", "/home/user")).toBe("~");
    expect(
      folderLabel("/home/user/project/api-server/.claude/worktrees/wt-1", "/home/user")
    ).toBe("api-server");
    expect(
      folderLabel(
        "/home/user/.gemini/antigravity-cli/worktrees/abcd1234/workflow-self-deadbeef-web-app",
        "/home/user"
      )
    ).toBe("web-app");
  });

  test("formats relative ages compactly within 3-4 chars", () => {
    const now = 1_800_000_000_000;
    expect(formatRelativeAge(now - 10_000, now)).toBe("now");
    expect(formatRelativeAge(now - 5 * 60_000, now)).toBe("5m");
    expect(formatRelativeAge(now - 3 * 3600_000, now)).toBe("3h");
    expect(formatRelativeAge(now - 5 * 86400_000, now)).toBe("5d");
    expect(formatRelativeAge(now - 150 * 86400_000, now)).toBe("5M");
  });

  test("loads SQLite catalog, filters subagents, strips prefixes, and groups cleanly", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-test-"));
    try {
      const agyDir = join(root, "agy");
      const annDir = join(agyDir, "annotations");
      const fakeHome = join(root, "home");
      const projA = join(fakeHome, "project", "api-server");
      const projB = join(fakeHome, "project", "web-app");
      mkdirSync(annDir, { recursive: true });
      mkdirSync(projA, { recursive: true });
      mkdirSync(projB, { recursive: true });

      const db = new Database(join(agyDir, "conversation_summaries.db"));
      db.run(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          step_count INTEGER,
          last_modified_time TEXT,
          workspace_uris TEXT,
          status TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER,
          not_fully_idle INTEGER
        )
      `);
      const ins = db.prepare(`
        INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      ins.run(
        "aaaa1111-0000-0000-0000-000000000001",
        "api-server\u2800\u2800\u2800\u2800 | refactor-auth",
        "Handoff",
        42,
        "2026-12-20 07:00:00.000+00:00",
        "",
        "CASCADE_RUN_STATUS_IDLE",
        "",
        0,
        0
      );
      ins.run(
        "bbbb2222-0000-0000-0000-000000000002",
        "인프라 마이그레이션",
        "web-app",
        10,
        "2026-12-20 07:30:00.000+00:00",
        JSON.stringify([`file://${projB}`]),
        "CASCADE_RUN_STATUS_RUNNING",
        "",
        0,
        1
      );
      // Subagent should be hidden by default
      ins.run(
        "cccc3333-0000-0000-0000-000000000003",
        "",
        "Child task",
        5,
        "2026-12-20 07:35:00.000+00:00",
        JSON.stringify([`file://${projB}`]),
        "CASCADE_RUN_STATUS_IDLE",
        "bbbb2222-0000-0000-0000-000000000002",
        1,
        0
      );
      db.close();

      writeFileSync(
        join(annDir, "aaaa1111-0000-0000-0000-000000000001.pbtxt"),
        'title:"api-server\u2800\u2800\u2800\u2800 | refactor-auth" pinned:true\n'
      );
      writeFileSync(
        join(annDir, "bbbb2222-0000-0000-0000-000000000002.pbtxt"),
        'title:"인프라 마이그레이션"\n'
      );
      // history.jsonl has generic home dir for aaaa1111 — prefixFolder should still resolve to projA
      writeFileSync(
        join(agyDir, "history.jsonl"),
        JSON.stringify({
          conversationId: "aaaa1111-0000-0000-0000-000000000001",
          workspace: fakeHome,
        }) + "\n"
      );

      const sessions = loadSessionCatalog({
        agyDataDir: agyDir,
        cwdMapPath: join(root, "missing-cwd-map.json"),
        homeDir: fakeHome,
      });

      expect(sessions.length).toBe(2);
      // Pinned aaaa1111 comes first
      expect(sessions[0]!.id).toBe("aaaa1111-0000-0000-0000-000000000001");
      expect(sessions[0]!.folder).toBe("api-server");
      expect(sessions[0]!.title).toBe("refactor-auth");
      expect(sessions[0]!.cwd).toBe(projA);

      expect(sessions[1]!.id).toBe("bbbb2222-0000-0000-0000-000000000002");
      expect(sessions[1]!.folder).toBe("web-app");
      expect(sessions[1]!.cwd).toBe(projB);

      // Filter & grouped sidebar
      expect(filterSessions(sessions, "인프라").length).toBe(1);
      const grouped = buildSidebarItems(sessions, "grouped", new Set(["api-server"]));
      expect(grouped.map((g) => g.kind)).toEqual([
        "group-header",
        "group-header",
        "session",
      ]);

      // Separate Reply vs Read timestamps from transcript PLANNER_RESPONSE + persisted UI state
      const txDir = join(
        agyDir,
        "brain",
        "bbbb2222-0000-0000-0000-000000000002",
        ".system_generated",
        "logs"
      );
      mkdirSync(txDir, { recursive: true });
      const txPath = join(txDir, "transcript.jsonl");
      writeFileSync(
        txPath,
        [
          JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-20T07:20:00Z" }),
          JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-20T07:45:00Z" }),
          JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-20T07:50:00Z" }),
        ].join("\n") + "\n"
      );
      expect(readLastReplyTimestampMs(txPath)).toBe(Date.parse("2026-12-20T07:45:00Z"));

      const stateFile = join(root, "state.json");
      const readAtOlder = Date.parse("2026-12-20T07:30:00Z");
      saveUiState(stateFile, {
        sidebarWidth: 60,
        readTimes: { "bbbb2222-0000-0000-0000-000000000002": readAtOlder },
        archivedIds: ["aaaa1111-0000-0000-0000-000000000001"],
      });
      const loadedState = loadUiState(stateFile);
      expect(loadedState.sidebarWidth).toBe(60);
      expect(loadedState.archivedIds).toEqual(["aaaa1111-0000-0000-0000-000000000001"]);

      const sessionsWithReads = loadSessionCatalog({
        agyDataDir: agyDir,
        cwdMapPath: join(root, "missing-cwd-map.json"),
        readTimes: loadedState.readTimes,
        archivedIds: loadedState.archivedIds,
        homeDir: fakeHome,
      });
      expect(sessionsWithReads.map((s) => s.id)).toEqual([
        "bbbb2222-0000-0000-0000-000000000002",
      ]);

      const archivedOnly = loadSessionCatalog({
        agyDataDir: agyDir,
        cwdMapPath: join(root, "missing-cwd-map.json"),
        readTimes: loadedState.readTimes,
        archivedIds: loadedState.archivedIds,
        onlyArchived: true,
        homeDir: fakeHome,
      });
      expect(archivedOnly.map((s) => s.id)).toEqual([
        "aaaa1111-0000-0000-0000-000000000001",
      ]);
      expect(archivedOnly[0]!.archived).toBe(true);

      const s2 = sessionsWithReads.find(
        (s) => s.id === "bbbb2222-0000-0000-0000-000000000002"
      )!;
      expect(s2.lastReplyAtMs).toBe(Date.parse("2026-12-20T07:45:00Z"));
      expect(s2.lastReadAtMs).toBe(readAtOlder);
      expect(hasUnreadReply(s2, false)).toBe(true);
      expect(hasUnreadReply(s2, true)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("marks parent session as working when subagents or not_fully_idle are active", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-subagent-"));
    try {
      const agyDir = join(root, "agy");
      const fakeHome = join(root, "home");
      mkdirSync(join(agyDir, "annotations"), { recursive: true });
      mkdirSync(fakeHome, { recursive: true });

      const db = new Database(join(agyDir, "conversation_summaries.db"));
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          title text,
          preview text,
          step_count integer,
          last_modified_time datetime,
          workspace_uris text,
          status text,
          parent_conversation_id text,
          nesting_depth integer,
          not_fully_idle numeric,
          killed numeric DEFAULT 0
        );
      `);
      const ins = db.query(`
        INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      // Parent 1: status is IDLE, not_fully_idle=1, has depth-1 & depth-2 running subagents + 1 killed subagent
      ins.run("parent-1", "Orchestrator", "run agents", 5, "2026-12-21 03:30:00+00:00", '["file:///home/user/project/api-server"]', "CASCADE_RUN_STATUS_IDLE", "", 0, 1, 0);
      ins.run("child-1", "", "", 2, "2026-12-21 03:35:00+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "parent-1", 1, 1, 0);
      ins.run("grandchild-1", "", "", 1, "2026-12-21 03:36:00+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "child-1", 2, 1, 0);
      ins.run("child-killed", "", "", 1, "2026-12-21 03:31:00+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "parent-1", 1, 1, 1);

      // Parent 2: status is IDLE, not_fully_idle=1 (background task running even with no child row)
      ins.run("parent-2", "Bg Task", "watch build", 3, "2026-12-21 03:20:00+00:00", '["file:///home/user/project/web-app"]', "CASCADE_RUN_STATUS_IDLE", "", 0, 1, 0);

      // Parent 3: genuinely idle (not_fully_idle=0, only idle subagent)
      ins.run("parent-3", "Finished", "done", 4, "2026-12-21 03:10:00+00:00", '["file:///home/user/project/web-app"]', "CASCADE_RUN_STATUS_IDLE", "", 0, 0, 0);
      ins.run("child-idle", "", "", 2, "2026-12-21 03:09:00+00:00", "[]", "CASCADE_RUN_STATUS_IDLE", "parent-3", 1, 0, 0);
      db.close();

      const sessions = loadSessionCatalog({
        agyDataDir: agyDir,
        cwdMapPath: join(root, "missing-cwd.json"),
        homeDir: fakeHome,
      });

      const p1 = sessions.find((s) => s.id === "parent-1")!;
      const p2 = sessions.find((s) => s.id === "parent-2")!;
      const p3 = sessions.find((s) => s.id === "parent-3")!;

      expect(p1.activeSubagentCount).toBe(2); // child-1 + grandchild-1 (excludes killed)
      expect(isSessionRunning(p1)).toBe(true);
      expect(p2.notFullyIdle).toBe(true);
      expect(isSessionRunning(p2)).toBe(true);
      expect(p3.activeSubagentCount).toBe(0);
      expect(isSessionRunning(p3)).toBe(false);

      const mockPty = (runState: PtyRenderView["runState"]): PtyRenderView => ({
        key: "parent-1",
        cwd: "/tmp",
        runState,
        liveTitle: "",
        unread: false,
        cursorVisible: true,
        scrollOffset: 0,
        exitCode: null,
        isRunning: () => runState !== "exited",
        getCursorPosition: () => ({ x: 0, y: 0 }),
        getMouseTrackingMode: () => "none",
        isBracketedPasteMode: () => false,
        renderRow: () => "",
      });

      // Detached, idle PTY, and done PTY all upgrade to "working" while subagents run
      expect(effectiveSessionState(p1, undefined).state).toBe("working");
      expect(effectiveSessionState(p1, mockPty("idle")).state).toBe("working");
      expect(effectiveSessionState(p1, mockPty("done")).state).toBe("working");
      // Blocked PTY still surfaces highest priority "blocked"
      expect(effectiveSessionState(p1, mockPty("blocked")).state).toBe("blocked");
      // Background task not_fully_idle also shows working
      expect(effectiveSessionState(p2, undefined).state).toBe("working");
      // Finished parent shows detached / idle cleanly
      expect(effectiveSessionState(p3, undefined).state).toBe("detached");
      expect(effectiveSessionState(p3, mockPty("idle")).state).toBe("idle");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("grouped project order stays fixed across reply-time changes and supports manual reordering", () => {
    const mk = (id: string, folder: string, lastReplyAtMs: number): SessionRecord => ({
      id,
      rawTitle: id,
      title: id,
      preview: "",
      cwd: `/home/user/project/${folder}`,
      folder,
      updatedAtMs: lastReplyAtMs,
      lastReplyAtMs,
      lastReadAtMs: lastReplyAtMs,
      stepCount: 1,
      pinned: false,
      archived: false,
      starred: false,
      markedUnread: false,
      dbStatus: "CASCADE_RUN_STATUS_IDLE",
      notFullyIdle: false,
      activeSubagentCount: 0,
      isInteractive: true,
    });

    // Even when `zeta` has the newest completion time, default stable order puts alpha -> beta -> zeta -> ~
    const sessions = [
      mk("z-new", "zeta", 9000),
      mk("z-old", "zeta", 1000),
      mk("h-mid", "~", 8000),
      mk("a-old", "alpha", 2000),
      mk("a-new", "alpha", 5000),
    ];

    const defaultGrouped = buildSidebarItems(sessions, "grouped", new Set());
    const defaultHeaders = defaultGrouped
      .filter((i) => i.kind === "group-header")
      .map((i) => i.groupName);
    expect(defaultHeaders).toEqual(["alpha", "zeta", "~"]);

    // Within each project, sessions ARE sorted by completion/reply time descending
    const alphaSessions = defaultGrouped
      .filter((i) => i.kind === "session" && i.session!.folder === "alpha")
      .map((i) => i.session!.id);
    expect(alphaSessions).toEqual(["a-new", "a-old"]);
    const zetaSessions = defaultGrouped
      .filter((i) => i.kind === "session" && i.session!.folder === "zeta")
      .map((i) => i.session!.id);
    expect(zetaSessions).toEqual(["z-new", "z-old"]);

    // Manual project order is preserved even when another project gets a brand-new reply
    const manualOrder = ["zeta", "~", "alpha"];
    const updatedSessions = [
      mk("a-very-new", "alpha", 99999),
      ...sessions,
    ];
    const manualGrouped = buildSidebarItems(updatedSessions, "grouped", new Set(), manualOrder);
    const manualHeaders = manualGrouped
      .filter((i) => i.kind === "group-header")
      .map((i) => i.groupName);
    expect(manualHeaders).toEqual(["zeta", "~", "alpha"]);

    // Inside alpha, a-very-new moved to the top while alpha itself stayed fixed at position 3!
    const alphaAfter = manualGrouped
      .filter((i) => i.kind === "session" && i.session!.folder === "alpha")
      .map((i) => i.session!.id);
    expect(alphaAfter).toEqual(["a-very-new", "a-new", "a-old"]);

    // moveProjectInOrder moves across visible groups cleanly while keeping non-visible entries intact
    const nextOrder = moveProjectInOrder(["zeta", "hidden-proj", "~", "alpha"], ["zeta", "~", "alpha"], "alpha", -1);
    expect(nextOrder).toEqual(["zeta", "hidden-proj", "alpha", "~"]);
    expect(resolveProjectOrder(["zeta", "~", "alpha"], nextOrder!)).toEqual(["zeta", "alpha", "~"]);
    expect(moveProjectInOrder(nextOrder!, ["zeta", "alpha", "~"], "zeta", -1)).toBeNull();

    // Persistence round-trip in state.json
    const root = mkdtempSync(join(tmpdir(), "agy-cc-projorder-"));
    try {
      const statePath = join(root, "state.json");
      saveUiState(statePath, { readTimes: {}, projectOrder: nextOrder! });
      expect(loadUiState(statePath).projectOrder).toEqual(nextOrder!);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
