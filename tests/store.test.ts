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
  loadSessionCatalog,
  loadUiState,
  parseAnnotationPbtxt,
  parseWorkspaceUri,
  readLastReplyTimestampMs,
  saveUiState,
  splitPrefixedTitle,
} from "../src/store.ts";
import { hasUnreadReply } from "../src/renderer.ts";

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
      });
      const loadedState = loadUiState(stateFile);
      expect(loadedState.sidebarWidth).toBe(60);

      const sessionsWithReads = loadSessionCatalog({
        agyDataDir: agyDir,
        cwdMapPath: join(root, "missing-cwd-map.json"),
        readTimes: loadedState.readTimes,
        homeDir: fakeHome,
      });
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
});
