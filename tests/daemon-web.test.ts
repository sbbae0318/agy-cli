import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient, probeDaemonStatus, shutdownDaemon } from "../src/daemon-client.ts";
import type { DaemonStatePayload, PtyFrameData } from "../src/daemon-protocol.ts";
import { AgyDaemon } from "../src/daemon.ts";
import type { AppOptions } from "../src/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Stage 2 & 3: background daemon detach/reattach + Web UI server", () => {
  test("keeps live PTY running after client detach, reattaches cleanly, and serves authenticated Web UI + WS", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-cc-daemon-test-"));
    const sockPath = join(root, "daemon.sock");
    const statePath = join(root, "state.json");
    const dataDir = join(root, "agy-data");
    const workDir = join(root, "demo-project");
    const fakeAgy = join(root, "fake-agy");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    writeFileSync(
      fakeAgy,
      `#!/bin/sh
echo "DAEMON_PTY_BOOT cwd=$(pwd)"
while IFS= read -r line; do
  echo "GOT:$line"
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
      expect(existsSync(sockPath)).toBe(true);

      // 1. Client 1 connects and launches a new session
      const box = {
        c1State: null as DaemonStatePayload | null,
        c1Frame: null as PtyFrameData | null,
        c2Frame: null as PtyFrameData | null,
        openedId: "",
      };
      const c1 = await DaemonClient.connect(sockPath, {
        onState: (s) => { box.c1State = s; },
        onPtyFrame: (f) => { box.c1Frame = f; },
        onSessionOpened: (id) => { box.openedId = id; },
      });
      c1.send({ type: "hello", showAll: false });
      await sleep(80);
      expect(box.c1State).not.toBeNull();

      c1.send({ type: "new-session", cwd: workDir, cols: 70, rows: 20 });
      for (let i = 0; i < 30; i++) {
        await sleep(50);
        if (box.openedId && box.c1Frame && box.c1Frame.lines.join("\n").includes("DAEMON_PTY_BOOT")) break;
      }
      expect(box.openedId).toBe("new-session-1");
      expect(box.c1Frame!.lines.join("\n")).toContain(`DAEMON_PTY_BOOT cwd=${workDir}`);

      // Send input before detaching
      c1.send({ type: "pty-input", sessionId: box.openedId, data: "before-detach\r" });
      for (let i = 0; i < 20; i++) {
        await sleep(40);
        if (box.c1Frame!.lines.join("\n").includes("GOT:before-detach")) break;
      }
      expect(box.c1Frame!.lines.join("\n")).toContain("GOT:before-detach");

      // 2. Client 1 detaches (simulating q / Ctrl+X q) -> daemon & live PTY MUST stay alive!
      c1.detach();
      await sleep(120);

      const statusAfterDetach = await probeDaemonStatus(sockPath);
      expect(statusAfterDetach).not.toBeNull();
      expect(statusAfterDetach!.liveCount).toBe(1);
      expect(statusAfterDetach!.liveSessions[0]?.id).toBe("new-session-1");

      // 3. Client 2 reattaches -> immediately sees live PTY & preserved output!
      const c2 = await DaemonClient.connect(sockPath, {
        onState: () => {},
        onPtyFrame: (f) => { box.c2Frame = f; },
      });
      c2.send({ type: "hello", showAll: false });
      c2.send({ type: "subscribe-pty", sessionId: "new-session-1", cols: 70, rows: 20, active: true });
      for (let i = 0; i < 20; i++) {
        await sleep(40);
        if (box.c2Frame) break;
      }
      expect(box.c2Frame).not.toBeNull();
      expect(box.c2Frame!.lines.join("\n")).toContain("GOT:before-detach");
      c2.detach();

      // 4. Enable Stage 3 Web UI with explicit token auth on ephemeral port 0
      const webInfo = await daemon.enableWeb({
        host: "127.0.0.1",
        port: 0,
        token: "test-secret-token",
      });
      expect(webInfo.requiresAuth).toBe(true);
      expect(webInfo.port).toBeGreaterThan(0);

      const base = `http://127.0.0.1:${webInfo.port}`;

      // Unauthenticated API request rejected with 401
      const unauth = await fetch(`${base}/api/state`);
      expect(unauth.status).toBe(401);

      // Query token login sets HttpOnly cookie and redirects 302 to /
      const loginRes = await fetch(`${base}/?token=test-secret-token`, { redirect: "manual" });
      expect(loginRes.status).toBe(302);
      const setCookie = loginRes.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("agy_cc_token=test-secret-token");
      expect(setCookie.toLowerCase()).toContain("httponly");

      // Authenticated GET / serves SPA HTML (including Help modal, Starred filter & valid inline JS)
      const cookieHeader = setCookie.split(";")[0]!;
      const pageRes = await fetch(`${base}/`, { headers: { Cookie: cookieHeader } });
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).toContain("AGY Command Center");
      expect(html).toContain('id="help-modal"');
      expect(html).toContain('id="tab-starred"');
      expect(html).toContain('id="btn-close-cc"');
      expect(html).toContain('id="btn-view-mode"');
      expect(html).toContain('id="btn-sb-view-mode"');
      expect(html).toContain('id="top-ctx"');
      expect(html).toContain(".app.fullscreen-mode");
      expect(html).toContain("width: 100vw");
      expect(html).toContain("orientation: portrait");
      expect(html).toContain("Status Icons");
      expect(html).toContain("Ctrl+F / f");
      expect(html).toContain("Ctrl+X → h / ?");
      expect(html).toContain("Z · u · h · x");
      expect(html).not.toContain('e.key === "F1"');
      expect(html).not.toContain('e.key === "F3"');
      expect(html).not.toContain("Delete · u");
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).not.toBeNull();
      expect(() => new Function(scriptMatch![1]!)).not.toThrow();

      // Authenticated workspace picker API works for arbitrary paths
      const wsRes = await fetch(`${base}/api/workspaces?q=${encodeURIComponent(workDir)}`, {
        headers: { Authorization: "Bearer test-secret-token" },
      });
      expect(wsRes.status).toBe(200);
      const wsData = (await wsRes.json()) as { candidates: Array<{ kind: string; path: string }> };
      expect(wsData.candidates[0]?.kind).toBe("open-exact");
      expect(wsData.candidates[0]?.path).toBe(workDir);

      // Authenticated WebSocket connects to the SAME live daemon PTY, receives HTML frame, sends input!
      const wsUrl = `ws://127.0.0.1:${webInfo.port}/ws?token=test-secret-token`;
      const wsMessages: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      ws.onmessage = (ev) => {
        wsMessages.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };
      ws.send(JSON.stringify({ type: "open", sessionId: "new-session-1", cols: 60, rows: 18 }));
      for (let i = 0; i < 25; i++) {
        await sleep(40);
        if (wsMessages.some((m) => m.type === "frame")) break;
      }
      const frameMsg = wsMessages.find((m) => m.type === "frame") as
        | { rowsHtml: string[] }
        | undefined;
      expect(frameMsg).toBeDefined();
      expect(frameMsg!.rowsHtml.join("\n")).toContain("GOT:before-detach");

      // Star the live session over WebSocket and verify broadcast state reflects starred: true
      ws.send(JSON.stringify({ type: "set-starred", sessionId: "new-session-1", starred: true }));
      for (let i = 0; i < 20; i++) {
        await sleep(30);
        const latestState = [...wsMessages].reverse().find((m) => m.type === "state") as
          | { tempSessions?: Array<{ id: string; starred?: boolean }> }
          | undefined;
        if (latestState?.tempSessions?.find((s) => s.id === "new-session-1")?.starred) break;
      }
      const starredState = [...wsMessages].reverse().find((m) => m.type === "state") as
        | { tempSessions?: Array<{ id: string; starred?: boolean }> }
        | undefined;
      expect(starredState?.tempSessions?.find((s) => s.id === "new-session-1")?.starred).toBe(true);

      // Send Korean + ASCII input over WebSocket and verify live frame-diff update
      ws.send(JSON.stringify({ type: "input", sessionId: "new-session-1", data: "웹안녕\r" }));
      for (let i = 0; i < 25; i++) {
        await sleep(40);
        const allHtml = wsMessages
          .filter((m) => m.type === "frame" || m.type === "frame-diff")
          .map((m) => JSON.stringify(m))
          .join("\n");
        if (allHtml.includes("GOT:웹안녕")) break;
      }
      const allFrameJson = wsMessages
        .filter((m) => m.type === "frame" || m.type === "frame-diff")
        .map((m) => JSON.stringify(m))
        .join("\n");
      expect(allFrameJson).toContain("GOT:웹안녕");
      ws.close();

      // 5. Shutdown daemon cleanly -> socket removed & daemon unreachable
      const stopped = await shutdownDaemon(sockPath);
      expect(stopped).toBe(true);
      await sleep(80);
      expect(existsSync(sockPath)).toBe(false);
    } finally {
      daemon.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
