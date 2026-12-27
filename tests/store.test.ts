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
  isSessionWaiting,
  loadSessionCatalog,
  loadUiState,
  moveProjectInOrder,
  parseAnnotationPbtxt,
  parseRawSummaryWaitingInfo,
  parseWorkspaceUri,
  readLastReplyTimestampMs,
  resolveProjectOrder,
  saveUiState,
  splitPrefixedTitle,
} from "../src/store.ts";
import { effectiveSessionState, hasUnreadReply, renderStatusGlyph } from "../src/renderer.ts";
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

  test("decodes raw_summary waiting_steps to distinguish question vs permission vs working", () => {
    const encodeVarint = (n: number): number[] => {
      const out: number[] = [];
      let v = n;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v = Math.floor(v / 128);
      }
      out.push(v & 0x7f);
      return out;
    };
    const pbVarint = (field: number, val: number): Uint8Array =>
      new Uint8Array([...encodeVarint(field * 8), ...encodeVarint(val)]);
    const pbBytes = (field: number, payload: Uint8Array): Uint8Array =>
      new Uint8Array([
        ...encodeVarint(field * 8 + 2),
        ...encodeVarint(payload.byteLength),
        ...payload,
      ]);
    const concat = (...parts: Uint8Array[]): Uint8Array => {
      const len = parts.reduce((acc, p) => acc + p.byteLength, 0);
      const out = new Uint8Array(len);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };
    const wrapWaitingSummary = (stepPayload: Uint8Array, stepIndex = 79): Uint8Array => {
      const wrapper = concat(pbBytes(1, stepPayload), pbVarint(2, stepIndex));
      return concat(pbBytes(1, new TextEncoder().encode("Title")), pbVarint(5, 2), pbBytes(8, wrapper));
    };

    // 1. Live AGY ask_question shape: GENERIC(132) + WAITING(9) + requested_interaction.ask_question(f56.f22)
    const askQuestionReq = pbBytes(22, new TextEncoder().encode("Which mode?"));
    const askQuestionStep = concat(
      pbVarint(1, 132),
      pbVarint(4, 9),
      pbBytes(56, askQuestionReq)
    );
    const askSummary = wrapWaitingSummary(askQuestionStep);
    expect(parseRawSummaryWaitingInfo(askSummary)).toEqual({
      waitingStepCount: 1,
      waitingKind: "question",
    });

    // 2. MCP elicitation (f56.f20) -> question
    const elicitSummary = wrapWaitingSummary(
      concat(pbVarint(1, 132), pbVarint(4, 9), pbBytes(56, pbBytes(20, new Uint8Array([1]))))
    );
    expect(parseRawSummaryWaitingInfo(elicitSummary)).toEqual({
      waitingStepCount: 1,
      waitingKind: "question",
    });

    // 3. Generic step with args["questions"] fallback (no f56) -> question
    const genericArgsEntry = pbBytes(1, new TextEncoder().encode("questions"));
    const genericQuestionsSummary = wrapWaitingSummary(
      concat(pbVarint(1, 132), pbVarint(4, 9), pbBytes(140, pbBytes(1, genericArgsEntry)))
    );
    expect(parseRawSummaryWaitingInfo(genericQuestionsSummary)).toEqual({
      waitingStepCount: 1,
      waitingKind: "question",
    });

    // 4. Tool permission / run_command confirmation (f56.f21 / f56.f3) -> permission
    const permSummary = wrapWaitingSummary(
      concat(pbVarint(1, 21), pbVarint(4, 9), pbBytes(56, pbBytes(21, new Uint8Array([1]))))
    );
    expect(parseRawSummaryWaitingInfo(permSummary)).toEqual({
      waitingStepCount: 1,
      waitingKind: "permission",
    });

    // 5. Completed step (status=DONE=3) is ignored
    const doneSummary = wrapWaitingSummary(
      concat(pbVarint(1, 132), pbVarint(4, 3), pbBytes(56, askQuestionReq))
    );
    expect(parseRawSummaryWaitingInfo(doneSummary)).toEqual({
      waitingStepCount: 0,
      waitingKind: "",
    });

    // 6. Corrupt / truncated / empty blob never throws
    expect(parseRawSummaryWaitingInfo(null)).toEqual({ waitingStepCount: 0, waitingKind: "" });
    expect(parseRawSummaryWaitingInfo(new Uint8Array([0x42, 0xff, 0xff]))).toEqual({
      waitingStepCount: 0,
      waitingKind: "",
    });

    // 7. Full SQLite catalog test: question vs permission vs working vs subagent question vs killed/idle
    const root = mkdtempSync(join(tmpdir(), "agy-cc-waiting-db-"));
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
          killed numeric DEFAULT 0,
          raw_summary blob
        );
      `);
      const ins = db.query(`
        INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      ins.run("sess-question", "Ask Q", "q", 10, "2026-12-23 04:30:00+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "", 0, 1, 0, askSummary);
      ins.run("sess-perm", "Approve Cmd", "p", 10, "2026-12-23 04:29:00+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "", 0, 1, 0, permSummary);
      ins.run("sess-working", "Actually Working", "w", 10, "2026-12-23 04:28:00+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "", 0, 1, 0, pbBytes(1, new TextEncoder().encode("Working")));
      ins.run("sess-idle-stale", "Idle Stale", "i", 10, "2026-12-23 04:27:00+00:00", "[]", "CASCADE_RUN_STATUS_IDLE", "", 0, 0, 0, askSummary);
      ins.run("sess-parent-subq", "Parent SubQ", "ps", 10, "2026-12-23 04:26:00+00:00", "[]", "CASCADE_RUN_STATUS_IDLE", "", 0, 1, 0, null);
      ins.run("child-subq", "", "", 3, "2026-12-23 04:26:05+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "sess-parent-subq", 1, 1, 0, askSummary);
      ins.run("child-killed-q", "", "", 3, "2026-12-23 04:26:05+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "sess-working", 1, 1, 1, askSummary);
      db.close();

      const sessions = loadSessionCatalog({
        agyDataDir: agyDir,
        cwdMapPath: join(root, "missing-cwd-map.json"),
        homeDir: fakeHome,
      });

      const sq = sessions.find((s) => s.id === "sess-question")!;
      const sp = sessions.find((s) => s.id === "sess-perm")!;
      const sw = sessions.find((s) => s.id === "sess-working")!;
      const si = sessions.find((s) => s.id === "sess-idle-stale")!;
      const sps = sessions.find((s) => s.id === "sess-parent-subq")!;

      expect(isSessionWaiting(sq)).toBe(true);
      expect(sq.waitingKind).toBe("question");
      const effQ = effectiveSessionState(sq, undefined);
      expect(effQ.state).toBe("blocked");
      expect(effQ.blockedKind).toBe("question");
      expect(renderStatusGlyph(effQ.state, effQ.unread, 0, effQ.blockedKind).text).toBe("?");

      expect(isSessionWaiting(sp)).toBe(true);
      expect(sp.waitingKind).toBe("permission");
      const effP = effectiveSessionState(sp, undefined);
      expect(effP.state).toBe("blocked");
      expect(effP.blockedKind).toBe("permission");
      expect(renderStatusGlyph(effP.state, effP.unread, 0, effP.blockedKind).text).toBe("!");

      // Killed child waiting_steps must NOT taint sess-working
      expect(isSessionWaiting(sw)).toBe(false);
      const effW = effectiveSessionState(sw, undefined);
      expect(effW.state).toBe("working");
      expect(renderStatusGlyph(effW.state, effW.unread, 0, effW.blockedKind).text).toBe("◐");

      // Fully idle session ignores leftover f8
      expect(isSessionWaiting(si)).toBe(false);
      expect(effectiveSessionState(si, undefined).state).toBe("detached");

      // Subagent waiting on question propagates up to parent!
      expect(isSessionWaiting(sps)).toBe(true);
      expect(sps.waitingSubagentCount).toBe(1);
      expect(sps.waitingKind).toBe("question");
      const effSubQ = effectiveSessionState(sps, undefined);
      expect(effSubQ.state).toBe("blocked");
      expect(effSubQ.blockedKind).toBe("question");
      expect(renderStatusGlyph(effSubQ.state, effSubQ.unread, 0, effSubQ.blockedKind).text).toBe("?");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("persists starred/unstarred state, pins starred sessions to top, and supports onlyStarred filter", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-starred-"));
    try {
      const agyDir = join(root, "agy");
      const annDir = join(agyDir, "annotations");
      const fakeHome = join(root, "home");
      mkdirSync(annDir, { recursive: true });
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
          not_fully_idle numeric
        );
      `);
      const ins = db.query(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      ins.run("sess-newest", "Newest Plain", "p", 4, "2026-12-26 10:00:00+00:00", '["file:///home/user/project/alpha"]', "CASCADE_RUN_STATUS_IDLE", "", 0, 0);
      ins.run("sess-old-star", "Old Important", "p", 4, "2026-12-20 10:00:00+00:00", '["file:///home/user/project/alpha"]', "CASCADE_RUN_STATUS_IDLE", "", 0, 0);
      ins.run("sess-ann-star", "Annotation Starred", "p", 4, "2026-12-22 10:00:00+00:00", '["file:///home/user/project/beta"]', "CASCADE_RUN_STATUS_IDLE", "", 0, 0);
      ins.run("sess-pinned", "Pinned Top", "p", 4, "2026-12-19 10:00:00+00:00", '["file:///home/user/project/beta"]', "CASCADE_RUN_STATUS_IDLE", "", 0, 0);
      db.close();

      writeFileSync(join(annDir, "sess-ann-star.pbtxt"), 'title:"Annotation Starred" starred:true\n');
      writeFileSync(join(annDir, "sess-pinned.pbtxt"), 'title:"Pinned Top" pinned:true\n');

      // Persist starredIds + unstarredIds + viewMode round-trip
      const stateFile = join(root, "state.json");
      saveUiState(stateFile, {
        readTimes: {},
        viewMode: "fullscreen",
        starredIds: ["sess-old-star", "sess-old-star"],
        unstarredIds: ["sess-ann-star"],
      });
      const loaded = loadUiState(stateFile);
      expect(loaded.viewMode).toBe("fullscreen");
      expect(loaded.starredIds).toEqual(["sess-old-star"]);
      expect(loaded.unstarredIds).toEqual(["sess-ann-star"]);

      // Load catalog: sess-pinned (pinned) > sess-old-star (starred) > sess-newest (newer) > sess-ann-star (unstarred override)
      const all = loadSessionCatalog({
        agyDataDir: agyDir,
        cwdMapPath: join(root, "no-cwd.json"),
        starredIds: loaded.starredIds,
        unstarredIds: loaded.unstarredIds,
        homeDir: fakeHome,
      });
      expect(all.map((s) => s.id)).toEqual([
        "sess-pinned",
        "sess-old-star",
        "sess-newest",
        "sess-ann-star",
      ]);
      expect(all.find((s) => s.id === "sess-old-star")?.starred).toBe(true);
      expect(all.find((s) => s.id === "sess-ann-star")?.starred).toBe(false);

      // Grouped mode keeps fixed project order (alpha before beta) while pinning starred inside alpha
      const grouped = buildSidebarItems(all, "grouped", new Set());
      expect(grouped.filter((i) => i.kind === "group-header").map((i) => i.groupName)).toEqual([
        "alpha",
        "beta",
      ]);
      const alphaIds = grouped
        .filter((i) => i.kind === "session" && i.session!.folder === "alpha")
        .map((i) => i.session!.id);
      expect(alphaIds).toEqual(["sess-old-star", "sess-newest"]);

      // Flat buildSidebarItems re-sorts dynamically after an in-memory star toggle
      const flipped = all.map((s) =>
        s.id === "sess-newest" ? { ...s, starred: true } : s
      );
      const flatAfter = buildSidebarItems(flipped, "flat", new Set());
      expect(flatAfter.map((i) => i.session!.id)).toEqual([
        "sess-pinned",
        "sess-newest",
        "sess-old-star",
        "sess-ann-star",
      ]);

      // onlyStarred returns only starred sessions
      const starredOnly = loadSessionCatalog({
        agyDataDir: agyDir,
        cwdMapPath: join(root, "no-cwd.json"),
        starredIds: loaded.starredIds,
        unstarredIds: loaded.unstarredIds,
        onlyStarred: true,
        homeDir: fakeHome,
      });
      expect(starredOnly.map((s) => s.id)).toEqual(["sess-old-star"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
