import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "../src/daemon-client.ts";
import { AgyDaemon } from "../src/daemon.ts";
import {
  bridgeSnapshotToRunState,
  detectPresenceLockConvId,
  isBridgeConfirmedIdle,
  planPtyRebindings,
  type PtyBridgeSnapshot,
  type TrackablePty,
} from "../src/pty-tracker.ts";
import { effectiveSessionState, renderStatusGlyph } from "../src/renderer.ts";
import type { AppOptions, PtyRenderView, PtyRunState, SessionRecord } from "../src/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeMockTrackablePty(opts: {
  key: string;
  ptyId: string;
  pid?: number | null;
  statePath?: string | null;
  runState?: PtyRunState;
  startedAtMs?: number;
}): TrackablePty & { appliedSnaps: PtyBridgeSnapshot[] } {
  const appliedSnaps: PtyBridgeSnapshot[] = [];
  const pty: TrackablePty & { appliedSnaps: PtyBridgeSnapshot[] } = {
    key: opts.key,
    ptyId: opts.ptyId,
    startedAtMs: opts.startedAtMs ?? Date.now() - 10_000,
    runState: opts.runState ?? "idle",
    appliedSnaps,
    isRunning() {
      return this.runState !== "exited";
    },
    getPid() {
      return opts.pid ?? null;
    },
    getPtyStatePath() {
      return opts.statePath ?? null;
    },
    applyBridgeSnapshot(snap: PtyBridgeSnapshot) {
      appliedSnaps.push(snap);
      const mapped = bridgeSnapshotToRunState(snap);
      if (mapped && mapped !== this.runState) {
        this.runState = mapped;
        return true;
      }
      return false;
    },
  };
  return pty;
}

describe("pty-tracker: presence lock, bridge snapshots, and 2-phase rebinding", () => {
  test("detectPresenceLockConvId resolves active lock FD and ignores deleted locks", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-lock-test-"));
    try {
      const agyDir = join(root, "agy-data");
      const presenceDir = join(agyDir, "presence");
      const procRoot = join(root, "proc");
      const fdDir = join(procRoot, "4242", "fd");
      mkdirSync(presenceDir, { recursive: true });
      mkdirSync(fdDir, { recursive: true });

      const activeLock = join(presenceDir, "a5284f23-fork.lock");
      writeFileSync(activeLock, "4242");
      symlinkSync(join(presenceDir, "old-conv.lock (deleted)"), join(fdDir, "10"));
      symlinkSync(activeLock, join(fdDir, "16"));

      expect(detectPresenceLockConvId(4242, agyDir, procRoot)).toBe("a5284f23-fork");
      expect(detectPresenceLockConvId(999999, agyDir, procRoot)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("planPtyRebindings handles /fork via bridge, fallback lock, simultaneous swap, and split-brain collision safely", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-plan-test-"));
    try {
      const agyDir = join(root, "agy-data");
      const presenceDir = join(agyDir, "presence");
      const procRoot = join(root, "proc");
      const stateDir = join(root, "pty-state");
      mkdirSync(presenceDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });

      const now = Date.now();
      // 1. Forked PTY detected via statusLine bridge (and applies working state)
      const bridgePath1 = join(stateDir, "pty-1.json");
      writeFileSync(
        bridgePath1,
        JSON.stringify({
          ptyId: "pty-1",
          conversationId: "conv-forked",
          agentState: "tool_use",
          toolConfirmationPending: false,
          runningSubagents: 0,
          taskCount: 0,
          ts: now / 1000,
        })
      );
      const pty1 = makeMockTrackablePty({
        key: "conv-parent",
        ptyId: "pty-1",
        statePath: bridgePath1,
        startedAtMs: now - 5000,
      });

      // 2. PTY without statusLine bridge detected via Linux presence lock fallback
      const fdDir2 = join(procRoot, "2002", "fd");
      mkdirSync(fdDir2, { recursive: true });
      const lock2 = join(presenceDir, "conv-b.lock");
      writeFileSync(lock2, "2002");
      symlinkSync(lock2, join(fdDir2, "16"));
      const pty2 = makeMockTrackablePty({
        key: "conv-a",
        ptyId: "pty-2",
        pid: 2002,
        startedAtMs: now - 5000,
      });

      // 3. Simultaneous swap partner (conv-b -> conv-a)
      const bridgePath3 = join(stateDir, "pty-3.json");
      writeFileSync(
        bridgePath3,
        JSON.stringify({
          ptyId: "pty-3",
          conversationId: "conv-a",
          agentState: "idle",
          toolConfirmationPending: true,
          ts: now / 1000,
        })
      );
      const pty3 = makeMockTrackablePty({
        key: "conv-b",
        ptyId: "pty-3",
        statePath: bridgePath3,
        startedAtMs: now - 5000,
      });

      // 4. Collision case: pty4 wants to move to conv-occupied, but pty5 is actively staying there
      const bridgePath4 = join(stateDir, "pty-4.json");
      writeFileSync(
        bridgePath4,
        JSON.stringify({
          ptyId: "pty-4",
          conversationId: "conv-occupied",
          agentState: "idle",
          ts: now / 1000,
        })
      );
      const pty4 = makeMockTrackablePty({
        key: "conv-dup",
        ptyId: "pty-4",
        statePath: bridgePath4,
        startedAtMs: now - 5000,
      });
      const pty5 = makeMockTrackablePty({
        key: "conv-occupied",
        ptyId: "pty-5",
        startedAtMs: now - 5000,
      });

      // 5. Exited occupant at conv-forked should be cleanly replaced
      const exitedForkPty = makeMockTrackablePty({
        key: "conv-forked",
        ptyId: "pty-dead",
        runState: "exited",
        startedAtMs: now - 20_000,
      });

      const livePtys = new Map<string, TrackablePty>([
        ["conv-parent", pty1],
        ["conv-forked", exitedForkPty],
        ["conv-a", pty2],
        ["conv-b", pty3],
        ["conv-dup", pty4],
        ["conv-occupied", pty5],
      ]);
      const catalogIds = new Set([
        "conv-parent",
        "conv-forked",
        "conv-a",
        "conv-b",
        "conv-dup",
        "conv-occupied",
      ]);

      const plan = planPtyRebindings({
        livePtys,
        catalogIds,
        agyDataDir: agyDir,
        procRoot,
      });

      expect(plan.stateChanged).toBe(true);
      expect(pty1.runState).toBe("working");
      expect(pty3.runState).toBe("blocked");

      const moveSummary = plan.moves
        .map((m) => `${m.from}->${m.to}${m.replaceExited ? "(replace)" : ""}`)
        .sort();
      expect(moveSummary).toEqual([
        "conv-a->conv-b",
        "conv-b->conv-a",
        "conv-parent->conv-forked(replace)",
      ]);
      // Collision move conv-dup -> conv-occupied was NOT scheduled so pty5 is never orphaned
      expect(plan.moves.some((m) => m.from === "conv-dup")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("effectiveSessionState ignores stale DB RUNNING when live PTY bridge confirms fresher idle", () => {
    const now = Date.now();
    const mkSession = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
      id: "sess-1",
      rawTitle: "Test",
      title: "Test",
      preview: "",
      cwd: "/tmp",
      folder: "tmp",
      updatedAtMs: now - 3600_000, // 1 hour old stale DB timestamp
      lastReplyAtMs: now - 3600_000,
      lastReadAtMs: now,
      stepCount: 10,
      pinned: false,
      archived: false,
      starred: false,
      markedUnread: false,
      dbStatus: "CASCADE_RUN_STATUS_RUNNING",
      notFullyIdle: true,
      activeSubagentCount: 0,
      isInteractive: true,
      ...overrides,
    });

    const mkPty = (overrides: Partial<PtyRenderView> = {}): PtyRenderView => ({
      key: "sess-1",
      cwd: "/tmp",
      runState: "idle",
      liveTitle: "",
      unread: false,
      cursorVisible: true,
      scrollOffset: 0,
      exitCode: null,
      bridgeConfirmedIdle: true,
      bridgeUpdatedAtMs: now,
      isRunning: () => true,
      getCursorPosition: () => ({ x: 0, y: 0 }),
      getMouseTrackingMode: () => "none",
      isBracketedPasteMode: () => false,
      renderRow: () => "",
      ...overrides,
    });

    // Stale DB RUNNING (1h old) + fresh bridge idle + 0 subagents => idle!
    expect(effectiveSessionState(mkSession(), mkPty()).state).toBe("idle");

    // Fresh DB RUNNING (just started turn, newer than bridge) => working!
    expect(
      effectiveSessionState(mkSession({ updatedAtMs: now }), mkPty({ bridgeUpdatedAtMs: now - 1000 }))
        .state
    ).toBe("working");

    // Active subagent in DB => working even when main agent bridge reports idle!
    expect(
      effectiveSessionState(mkSession({ activeSubagentCount: 1 }), mkPty()).state
    ).toBe("working");

    // Live PTY without OSC 7501 in working state + DB waiting_steps(question) => blocked:question (`?`)!
    const effQuestion = effectiveSessionState(
      mkSession({ updatedAtMs: now, waitingStepCount: 1, waitingKind: "question" }),
      mkPty({ runState: "working", hasOsc7501: false, bridgeConfirmedIdle: false })
    );
    expect(effQuestion.state).toBe("blocked");
    expect(effQuestion.blockedKind).toBe("question");
    expect(renderStatusGlyph(effQuestion.state, effQuestion.unread, 0, effQuestion.blockedKind).text).toBe("?");

    // Live PTY with generic bridge blocked + DB question waitingKind => enriches to question (`?`)!
    const effEnriched = effectiveSessionState(
      mkSession({ updatedAtMs: now, waitingStepCount: 1, waitingKind: "question" }),
      mkPty({ runState: "blocked", blockedKind: "other", hasOsc7501: false, bridgeConfirmedIdle: false })
    );
    expect(effEnriched.state).toBe("blocked");
    expect(effEnriched.blockedKind).toBe("question");

    // Live PTY with OSC 7501 freshly transitioned OUT of blocked -> working AFTER user answered => stays working (no stale DB flicker)!
    const effAnswered = effectiveSessionState(
      mkSession({ updatedAtMs: now - 5000, waitingStepCount: 1, waitingKind: "question" }),
      mkPty({
        runState: "working",
        hasOsc7501: true,
        osc7501UpdatedAtMs: now,
        osc7501ClearedBlockedAtMs: now,
        bridgeConfirmedIdle: false,
      })
    );
    expect(effAnswered.state).toBe("working");
    expect(effAnswered.blockedKind).toBe("");

    // Resuming a 5-minute-old waiting session: fresh PTY emits OSC 7501 idle on startup
    // (osc7501ClearedBlockedAtMs === 0) => DB waiting_steps(question) MUST still show `?`!
    const effResumedOldQuestion = effectiveSessionState(
      mkSession({ updatedAtMs: now - 300_000, waitingStepCount: 1, waitingKind: "question" }),
      mkPty({
        runState: "idle",
        hasOsc7501: true,
        osc7501UpdatedAtMs: now,
        osc7501ClearedBlockedAtMs: 0,
        bridgeConfirmedIdle: false,
      })
    );
    expect(effResumedOldQuestion.state).toBe("blocked");
    expect(effResumedOldQuestion.blockedKind).toBe("question");

    // A newer question arriving AFTER an earlier blocked->working clear must show `?` again!
    const effSecondQuestion = effectiveSessionState(
      mkSession({ updatedAtMs: now + 2000, waitingStepCount: 1, waitingKind: "question" }),
      mkPty({
        runState: "working",
        hasOsc7501: true,
        osc7501UpdatedAtMs: now,
        osc7501ClearedBlockedAtMs: now,
        bridgeConfirmedIdle: false,
      })
    );
    expect(effSecondQuestion.state).toBe("blocked");
    expect(effSecondQuestion.blockedKind).toBe("question");

    // Waiting subagent in DB still surfaces question even when main PTY OSC 7501 is working!
    const effSubWaiting = effectiveSessionState(
      mkSession({
        updatedAtMs: now - 5000,
        waitingStepCount: 1,
        waitingSubagentCount: 1,
        waitingKind: "question",
      }),
      mkPty({
        runState: "working",
        hasOsc7501: true,
        osc7501UpdatedAtMs: now,
        osc7501ClearedBlockedAtMs: now,
        bridgeConfirmedIdle: false,
      })
    );
    expect(effSubWaiting.state).toBe("blocked");
    expect(effSubWaiting.blockedKind).toBe("question");

    // Bridge snapshot with waitingSubagents > 0 maps to blocked and is NOT confirmed idle
    const waitSubSnap: PtyBridgeSnapshot = {
      ptyId: "p1",
      conversationId: "sess-1",
      conversationTitle: "",
      cwd: "/tmp",
      agentState: "idle",
      toolConfirmationPending: false,
      runningSubagents: 0,
      waitingSubagents: 1,
      taskCount: 0,
      tsMs: now,
    };
    expect(bridgeSnapshotToRunState(waitSubSnap)).toBe("blocked");
    expect(isBridgeConfirmedIdle(waitSubSnap)).toBe(false);
  });
});

describe("AgyDaemon end-to-end /fork rebinding & duplicate-spawn prevention", () => {
  test("rebinds live PTY on in-place /fork, notifies TUI + Web clients, and reuses existing PTY on open", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-fork-e2e-"));
    const sockPath = join(root, "daemon.sock");
    const statePath = join(root, "state.json");
    const dataDir = join(root, "agy-data");
    const workDir = join(root, "hof");
    const fakeAgy = join(root, "fake-agy");
    const spawnLog = join(root, "spawns.log");
    mkdirSync(join(dataDir, "annotations"), { recursive: true });
    mkdirSync(workDir, { recursive: true });

    // Seed SQLite DB with parent conversation
    const dbPath = join(dataDir, "conversation_summaries.db");
    const db = new Database(dbPath);
    db.exec(`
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
        not_fully_idle INTEGER,
        killed INTEGER DEFAULT 0
      );
    `);
    const ins = db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    ins.run(
      "41b6bed6-parent",
      "hof | Parent Roadmap",
      "parent",
      10,
      "2026-12-22 08:00:00.000+00:00",
      JSON.stringify([`file://${workDir}`]),
      "CASCADE_RUN_STATUS_IDLE",
      "",
      0,
      0,
      0
    );

    // Fake agy script:
    // - logs every spawn to spawns.log
    // - writes initial pty-state JSON for the `-r <id>` conversation
    // - when receiving `FORK:<newId>` on stdin, switches its pty-state JSON to `<newId>` + `agentState: "working"`
    writeFileSync(
      fakeAgy,
      `#!/bin/sh
echo "SPAWN pid=$$ args=$*" >> "${spawnLog}"
conv=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-r" ]; then
    shift
    conv="$1"
  fi
  shift
done
write_state() {
  mkdir -p "$AGY_CC_PTY_STATE_DIR"
  printf '{"ptyId":"%s","conversationId":"%s","agentState":"%s","toolConfirmationPending":false,"runningSubagents":0,"taskCount":0,"ts":%s}\n' \
    "$AGY_CC_PTY_ID" "$1" "$2" "$(date +%s)" > "$AGY_CC_PTY_STATE_DIR/$AGY_CC_PTY_ID.json"
}
write_state "$conv" "idle"
echo "READY:$conv"
while IFS= read -r line; do
  case "$line" in
    FORK:*)
      new_id="\${line#FORK:}"
      write_state "$new_id" "working"
      echo "FORKED_TO:$new_id"
      ;;
    *)
      echo "ECHO:$line"
      ;;
  esac
done
`
    );
    chmodSync(fakeAgy, 0o755);

    const opts: AppOptions = {
      agyDataDir: dataDir,
      cwdMapPath: join(root, "no-cwd-map.json"),
      statePath,
      socketPath: sockPath,
      agyBin: fakeAgy,
      agyArgs: [],
      groupMode: "flat",
      sidebarWidth: 52,
      showAll: false,
      pollIntervalMs: 60000,
    };

    const daemon = new AgyDaemon(opts);
    try {
      await daemon.start();
      const webInfo = await daemon.enableWeb({
        host: "127.0.0.1",
        port: 0,
        noAuth: true,
      });

      const reboundEvents: Array<{ oldSessionId: string; newSessionId: string }> = [];
      let openedId = "";
      let latestFrameText = "";
      const client = await DaemonClient.connect(sockPath, {
        onState: () => {},
        onPtyFrame: (f) => {
          latestFrameText = f.lines.join("\n");
        },
        onSessionOpened: (id) => {
          openedId = id;
        },
        onSessionRebound: (oldSessionId, newSessionId) => {
          reboundEvents.push({ oldSessionId, newSessionId });
        },
      });

      // Connect WebSocket client as well to verify Web UI receives `session-rebound`
      const wsEvents: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${webInfo.port}/ws`);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      ws.onmessage = (ev) => {
        wsEvents.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };

      client.send({ type: "hello", showAll: false });
      await sleep(50);

      // 1. Open parent conversation on both TUI client and Web UI
      client.send({
        type: "open-session",
        sessionId: "41b6bed6-parent",
        cols: 70,
        rows: 18,
        focus: true,
      });
      ws.send(JSON.stringify({ type: "open", sessionId: "41b6bed6-parent", cols: 70, rows: 18 }));

      for (let i = 0; i < 40; i++) {
        await sleep(40);
        if (openedId === "41b6bed6-parent" && latestFrameText.includes("READY:41b6bed6-parent")) break;
      }
      expect(openedId).toBe("41b6bed6-parent");
      const originalPty = daemon.getPty("41b6bed6-parent");
      expect(originalPty).toBeDefined();
      const originalPid = originalPty!.getPid();
      expect(originalPid).toBeGreaterThan(0);

      // 2. Simulate in-place `/fork`: DB gains forked row (RUNNING), same PTY updates bridge JSON
      ins.run(
        "a5284f23-forked",
        "hof | Forked PR #9",
        "forked",
        12,
        "2026-12-22 08:05:00.000+00:00",
        JSON.stringify([`file://${workDir}`]),
        "CASCADE_RUN_STATUS_RUNNING",
        "",
        0,
        1,
        0
      );
      client.send({
        type: "pty-input",
        sessionId: "41b6bed6-parent",
        data: "FORK:a5284f23-forked\r",
      });

      // Wait for fake-agy to emit FORKED_TO and daemon's quick bridge poll -> auto-rebind!
      for (let i = 0; i < 60; i++) {
        await sleep(50);
        if (daemon.getPty("a5284f23-forked") && reboundEvents.length > 0) break;
      }

      // Verify automatic rebinding happened cleanly without manual refresh!
      expect(daemon.getPty("41b6bed6-parent")).toBeUndefined();
      const reboundPty = daemon.getPty("a5284f23-forked");
      expect(reboundPty).toBeDefined();
      expect(reboundPty!.getPid()).toBe(originalPid);
      expect(reboundPty!.runState).toBe("working");
      expect(reboundEvents).toContainEqual({
        oldSessionId: "41b6bed6-parent",
        newSessionId: "a5284f23-forked",
      });
      expect(
        wsEvents.some(
          (m) =>
            m.type === "session-rebound" &&
            m.oldSessionId === "41b6bed6-parent" &&
            m.newSessionId === "a5284f23-forked"
        )
      ).toBe(true);

      // 3. Clicking/opening `a5284f23-forked` MUST reuse the exact same PTY (NO duplicate spawn!)
      const reused = daemon.openSession("a5284f23-forked", 70, 18);
      expect(reused).toBe(reboundPty!);
      expect(reused!.getPid()).toBe(originalPid);

      const spawns = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
      expect(spawns.length).toBe(1);

      ws.close();
      client.detach();
    } finally {
      db.close();
      daemon.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("propagates OSC 7501 blocked:kind=question end-to-end across daemon status, TUI protocol, and WebSocket", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-question-e2e-"));
    const sockPath = join(root, "daemon.sock");
    const statePath = join(root, "state.json");
    const dataDir = join(root, "agy-data");
    const workDir = join(root, "proj");
    const fakeAgy = join(root, "fake-agy");
    mkdirSync(join(dataDir, "annotations"), { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const dbPath = join(dataDir, "conversation_summaries.db");
    const db = new Database(dbPath);
    db.exec(`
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
        not_fully_idle INTEGER,
        killed INTEGER DEFAULT 0
      );
    `);
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "conv-ask-1",
      "proj | Design Review",
      "ask",
      8,
      "2026-12-23 04:00:00.000+00:00",
      JSON.stringify([`file://${workDir}`]),
      "CASCADE_RUN_STATUS_RUNNING",
      "",
      0,
      1,
      0
    );

    writeFileSync(
      fakeAgy,
      `#!/bin/sh
printf "\\033]7501;state=blocked:kind=question:app=antigravity\\007"
echo "WAITING_FOR_USER_ANSWER"
while IFS= read -r line; do
  if [ "$line" = "ANSWER" ]; then
    printf "\\033]7501;state=working:app=antigravity\\007"
    echo "RESUMED_WORKING"
  fi
done
`
    );
    chmodSync(fakeAgy, 0o755);

    const opts: AppOptions = {
      agyDataDir: dataDir,
      cwdMapPath: join(root, "no-cwd-map.json"),
      statePath,
      socketPath: sockPath,
      agyBin: fakeAgy,
      agyArgs: [],
      groupMode: "flat",
      sidebarWidth: 52,
      showAll: false,
      pollIntervalMs: 60000,
    };

    const daemon = new AgyDaemon(opts);
    try {
      await daemon.start();
      const webInfo = await daemon.enableWeb({
        host: "127.0.0.1",
        port: 0,
        noAuth: true,
      });

      const wsMessages: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${webInfo.port}/ws`);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      ws.onmessage = (ev) => {
        wsMessages.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };

      ws.send(JSON.stringify({ type: "open", sessionId: "conv-ask-1", cols: 70, rows: 16 }));
      for (let i = 0; i < 40; i++) {
        await sleep(30);
        const st = daemon.getStatus();
        if (st.liveSessions[0]?.runState === "blocked" && st.liveSessions[0]?.blockedKind === "question") {
          break;
        }
      }

      const statusQ = daemon.getStatus();
      expect(statusQ.liveSessions[0]?.runState).toBe("blocked");
      expect(statusQ.liveSessions[0]?.blockedKind).toBe("question");

      // WebSocket state & frame carry blockedKind: "question"
      for (let i = 0; i < 30; i++) {
        await sleep(30);
        const hasQ = wsMessages.some(
          (m) =>
            (m.type === "frame" || m.type === "frame-diff") &&
            m.runState === "blocked" &&
            m.blockedKind === "question"
        );
        if (hasQ) break;
      }
      expect(
        wsMessages.some(
          (m) =>
            (m.type === "frame" || m.type === "frame-diff") &&
            m.runState === "blocked" &&
            m.blockedKind === "question"
        )
      ).toBe(true);

      // Web UI HTML includes distinct question glyph styling & tooltip label, and valid inline JS
      const html = await (await fetch(`http://127.0.0.1:${webInfo.port}/`)).text();
      expect(html).toContain(".g-question");
      expect(html).toContain("Waiting for answer");
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).not.toBeNull();
      expect(() => new Function(scriptMatch![1]!)).not.toThrow();

      // Answering transitions back to working and clears blockedKind
      ws.send(JSON.stringify({ type: "input", sessionId: "conv-ask-1", data: "ANSWER\r" }));
      for (let i = 0; i < 40; i++) {
        await sleep(30);
        const st = daemon.getStatus();
        if (st.liveSessions[0]?.runState === "working") break;
      }
      const statusW = daemon.getStatus();
      expect(statusW.liveSessions[0]?.runState).toBe("working");
      expect(statusW.liveSessions[0]?.blockedKind).toBeUndefined();

      ws.close();
    } finally {
      db.close();
      daemon.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("prunes orphaned live PTYs whose conversation was deleted from disk after consecutive misses", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-orphan-prune-"));
    const sockPath = join(root, "daemon.sock");
    const statePath = join(root, "state.json");
    const dataDir = join(root, "agy-data");
    const convDir = join(dataDir, "conversations");
    const workDir = join(root, "proj");
    const fakeAgy = join(root, "fake-agy");
    mkdirSync(join(dataDir, "annotations"), { recursive: true });
    mkdirSync(convDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const dbPath = join(dataDir, "conversation_summaries.db");
    const db = new Database(dbPath);
    db.exec(`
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
        not_fully_idle INTEGER,
        killed INTEGER DEFAULT 0
      );
    `);
    const ins = db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    ins.run(
      "conv-keep",
      "proj | Keep Session",
      "keep",
      5,
      "2026-12-24 04:00:00.000+00:00",
      JSON.stringify([`file://${workDir}`]),
      "CASCADE_RUN_STATUS_IDLE",
      "",
      0,
      0,
      0
    );
    ins.run(
      "conv-del",
      "proj | Temp Session",
      "temp",
      2,
      "2026-12-24 04:01:00.000+00:00",
      JSON.stringify([`file://${workDir}`]),
      "CASCADE_RUN_STATUS_IDLE",
      "",
      0,
      0,
      0
    );
    const convDelFile = join(convDir, "conv-del.db");
    writeFileSync(convDelFile, "placeholder");

    writeFileSync(
      fakeAgy,
      `#!/bin/sh
printf "\\033]7501;state=blocked:kind=permission:app=antigravity\\007"
while IFS= read -r line; do
  echo "ECHO:$line"
done
`
    );
    chmodSync(fakeAgy, 0o755);

    const daemon = new AgyDaemon({
      agyDataDir: dataDir,
      cwdMapPath: join(root, "no-cwd-map.json"),
      statePath,
      socketPath: sockPath,
      agyBin: fakeAgy,
      agyArgs: [],
      groupMode: "flat",
      sidebarWidth: 52,
      showAll: false,
      pollIntervalMs: 60000,
    });

    try {
      await daemon.start();
      const keepPty = daemon.openSession("conv-keep", 60, 14);
      const delPty = daemon.openSession("conv-del", 60, 14);
      expect(keepPty).not.toBeNull();
      expect(delPty).not.toBeNull();

      // Remove conv-del from SQLite while conv-del.db still exists on disk -> must NOT prune yet!
      db.prepare(`DELETE FROM conversation_summaries WHERE conversation_id = ?`).run("conv-del");
      daemon.refreshCatalog(false);
      expect(daemon.pruneOrphanedPtys(0)).toEqual([]);
      expect(daemon.pruneOrphanedPtys(0)).toEqual([]);
      expect(daemon.getPty("conv-del")).toBeDefined();

      // Remove conv-del.db from disk too -> requires 2 consecutive misses before pruning
      rmSync(convDelFile, { force: true });
      expect(daemon.pruneOrphanedPtys(0)).toEqual([]); // 1st miss
      expect(daemon.getPty("conv-del")).toBeDefined();

      expect(daemon.pruneOrphanedPtys(0)).toEqual(["conv-del"]); // 2nd miss -> pruned!
      expect(daemon.getPty("conv-del")).toBeUndefined();
      expect(daemon.getPty("conv-keep")).toBeDefined();

      // If catalog becomes empty (simulated transient DB failure), surviving PTYs must NOT be pruned
      db.prepare(`DELETE FROM conversation_summaries`).run();
      daemon.refreshCatalog(false);
      expect(daemon.pruneOrphanedPtys(0)).toEqual([]);
      expect(daemon.pruneOrphanedPtys(0)).toEqual([]);
      expect(daemon.getPty("conv-keep")).toBeDefined();
    } finally {
      db.close();
      daemon.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
