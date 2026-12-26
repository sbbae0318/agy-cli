import type { ServerWebSocket } from "bun";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import type { DaemonWebInfo } from "./daemon-protocol.ts";
import type { AgyDaemon, WebServerHandle } from "./daemon.ts";
import { renderLoginHtml, WEB_UI_HTML } from "./web-ui.ts";

export interface WebServerOptions {
  host: string;
  port: number;
  token?: string;
  noAuth?: boolean;
}

interface WsClientData {
  subscribedSessionId: string | null;
  showAll: boolean;
  lastRowsHtml: string[];
  lastCols: number;
  lastRows: number;
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function safeTokenEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function findReachableDisplayHost(bindHost: string): string {
  if (bindHost !== "0.0.0.0" && bindHost !== "::") return bindHost;
  const nets = networkInterfaces();
  let fallback = "127.0.0.1";
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== "IPv4" || info.internal) continue;
      // Prefer Tailscale CGNAT (100.64.0.0/10) if present, otherwise first LAN IPv4
      if (info.address.startsWith("100.")) return info.address;
      if (fallback === "127.0.0.1") fallback = info.address;
    }
  }
  return fallback;
}

export function startWebServer(
  daemon: AgyDaemon,
  opts: WebServerOptions
): WebServerHandle {
  const host = opts.host || "127.0.0.1";
  const requiresAuth = !opts.noAuth && (!isLoopbackHost(host) || Boolean(opts.token));
  const token = requiresAuth
    ? opts.token && opts.token.trim()
      ? opts.token.trim()
      : randomBytes(24).toString("hex")
    : undefined;

  const sockets = new Set<ServerWebSocket<WsClientData>>();

  const extractToken = (req: Request, url: URL): string => {
    const queryTok = url.searchParams.get("token");
    if (queryTok) return queryTok;
    const auth = req.headers.get("authorization");
    if (auth && auth.toLowerCase().startsWith("bearer ")) {
      return auth.slice(7).trim();
    }
    const cookies = parseCookies(req.headers.get("cookie"));
    return cookies.agy_cc_token ?? "";
  };

  const isAuthorized = (req: Request, url: URL): boolean => {
    if (!requiresAuth || !token) return true;
    const candidate = extractToken(req, url);
    return Boolean(candidate) && safeTokenEquals(candidate, token);
  };

  const buildStateMessage = (showAll: boolean) => {
    const st = daemon.getStatePayload(showAll);
    return JSON.stringify({
      type: "state",
      catalog: st.catalog,
      tempSessions: st.tempSessions,
      ptys: st.ptys,
      lastActiveSessionId: st.lastActiveSessionId,
      projectOrder: st.uiState.projectOrder ?? [],
      skipPermissions: daemon.opts.agyArgs.includes("--dangerously-skip-permissions"),
    });
  };

  const sendPtyFrameToWs = (ws: ServerWebSocket<WsClientData>, sessionId: string, forceFull = false) => {
    const pty = daemon.getPty(sessionId);
    if (!pty) return;
    const sz = pty.getSize();
    const cur = pty.getCursorPosition();
    const rowsHtml = pty.renderHtmlRows(sz.cols, sz.rows);

    const canDiff =
      !forceFull &&
      ws.data.lastCols === sz.cols &&
      ws.data.lastRows === sz.rows &&
      ws.data.lastRowsHtml.length === rowsHtml.length;

    if (canDiff) {
      const changes: Array<[number, string]> = [];
      for (let y = 0; y < rowsHtml.length; y++) {
        if (ws.data.lastRowsHtml[y] !== rowsHtml[y]) {
          changes.push([y, rowsHtml[y]!]);
        }
      }
      ws.data.lastRowsHtml = rowsHtml;
      if (changes.length === 0) return;
      try {
        ws.send(
          JSON.stringify({
            type: "frame-diff",
            sessionId,
            cols: sz.cols,
            rows: sz.rows,
            changes,
            cursorX: cur.x,
            cursorY: cur.y,
            cursorVisible: pty.cursorVisible,
            scrollOffset: pty.scrollOffset,
            runState: pty.runState,
            blockedKind: pty.blockedKind || "",
          })
        );
      } catch {
        // ignore closed ws
      }
      return;
    }

    ws.data.lastCols = sz.cols;
    ws.data.lastRows = sz.rows;
    ws.data.lastRowsHtml = rowsHtml;
    try {
      ws.send(
        JSON.stringify({
          type: "frame",
          sessionId,
          cols: sz.cols,
          rows: sz.rows,
          rowsHtml,
          cursorX: cur.x,
          cursorY: cur.y,
          cursorVisible: pty.cursorVisible,
          scrollOffset: pty.scrollOffset,
          runState: pty.runState,
          blockedKind: pty.blockedKind || "",
        })
      );
    } catch {
      // ignore closed ws
    }
  };

  const unsubscribeObserver = daemon.addObserver({
    onStateChange: () => {
      const latest = daemon.getStatePayload(false);
      for (const ws of sockets) {
        if (
          ws.data.subscribedSessionId &&
          ws.data.subscribedSessionId.startsWith("new-session-") &&
          !daemon.getPty(ws.data.subscribedSessionId) &&
          latest.lastActiveSessionId &&
          daemon.getPty(latest.lastActiveSessionId)
        ) {
          ws.data.subscribedSessionId = latest.lastActiveSessionId;
        }
        try {
          ws.send(buildStateMessage(ws.data.showAll));
        } catch {
          // ignore
        }
      }
    },
    onPtyUpdate: (sessionId) => {
      for (const ws of sockets) {
        if (ws.data.subscribedSessionId === sessionId) {
          sendPtyFrameToWs(ws, sessionId, false);
        }
      }
    },
    onSessionRebound: (oldSessionId, newSessionId) => {
      for (const ws of sockets) {
        if (ws.data.subscribedSessionId === oldSessionId) {
          ws.data.subscribedSessionId = newSessionId;
          try {
            ws.send(
              JSON.stringify({
                type: "session-rebound",
                oldSessionId,
                newSessionId,
              })
            );
          } catch {
            // ignore
          }
          sendPtyFrameToWs(ws, newSessionId, false);
        }
      }
    },
  });

  const server = Bun.serve<WsClientData>({
    hostname: host,
    port: opts.port,
    fetch(req, srv) {
      const url = new URL(req.url);

      // Token query login flow -> set HttpOnly cookie and redirect to clean '/'
      if (url.pathname === "/" && requiresAuth && token) {
        const qTok = url.searchParams.get("token");
        if (qTok !== null) {
          if (safeTokenEquals(qTok, token)) {
            return new Response(null, {
              status: 302,
              headers: {
                Location: "/",
                "Set-Cookie": `agy_cc_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`,
              },
            });
          }
          return new Response(renderLoginHtml("Invalid access token."), {
            status: 401,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        if (!isAuthorized(req, url)) {
          return new Response(renderLoginHtml(), {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
      }

      if (!isAuthorized(req, url)) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }

      // WebSocket upgrade
      if (url.pathname === "/ws") {
        const upgraded = srv.upgrade(req, {
          data: {
            subscribedSessionId: null,
            showAll: false,
            lastRowsHtml: [],
            lastCols: 0,
            lastRows: 0,
          },
        });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      // Main SPA HTML
      if (url.pathname === "/" && req.method === "GET") {
        return new Response(WEB_UI_HTML, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      // REST API: workspace picker for New Session modal
      if (url.pathname === "/api/workspaces" && req.method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const selectedCwd = url.searchParams.get("selectedCwd") ?? undefined;
        const result = daemon.listWorkspaceCandidates(q, selectedCwd);
        return Response.json(result);
      }

      // REST API: snapshot of current sessions & PTYs
      if (url.pathname === "/api/state" && req.method === "GET") {
        const showAll = url.searchParams.get("all") === "1";
        return Response.json(daemon.getStatePayload(showAll));
      }

      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.send(buildStateMessage(ws.data.showAll));
      },
      message(ws, raw) {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
        } catch {
          return;
        }
        const type = String(msg.type ?? "");
        switch (type) {
          case "open": {
            const id = String(msg.sessionId ?? "");
            const cols = Number(msg.cols) || 80;
            const rows = Number(msg.rows) || 24;
            const pty = daemon.openSession(id, cols, rows);
            if (!pty) {
              ws.send(JSON.stringify({ type: "toast", message: "Session not found" }));
              return;
            }
            ws.data.subscribedSessionId = pty.key;
            ws.data.lastRowsHtml = [];
            pty.setActive(true);
            ws.send(JSON.stringify({ type: "session-opened", sessionId: pty.key }));
            sendPtyFrameToWs(ws, pty.key, true);
            break;
          }
          case "new-session": {
            const path = String(msg.path ?? "");
            const allowCreate = Boolean(msg.allowCreate);
            const cols = Number(msg.cols) || 80;
            const rows = Number(msg.rows) || 24;
            const res = daemon.launchNewSession(path, cols, rows, allowCreate);
            if (!res.ok) {
              ws.send(JSON.stringify({ type: "toast", message: res.error }));
              return;
            }
            ws.data.subscribedSessionId = res.session.id;
            ws.data.lastRowsHtml = [];
            res.pty.setActive(true);
            ws.send(JSON.stringify({ type: "session-opened", sessionId: res.session.id }));
            sendPtyFrameToWs(ws, res.session.id, true);
            break;
          }
          case "input": {
            const id = String(msg.sessionId ?? "");
            const data = String(msg.data ?? "");
            if (id && data) {
              daemon.markSessionRead(id, false);
              daemon.sendPtyInput(id, data);
            }
            break;
          }
          case "resize": {
            const id = String(msg.sessionId ?? "");
            const cols = Number(msg.cols) || 80;
            const rows = Number(msg.rows) || 24;
            if (id) {
              daemon.resizePty(id, cols, rows);
              sendPtyFrameToWs(ws, id, true);
            }
            break;
          }
          case "scroll": {
            const id = String(msg.sessionId ?? "");
            if (id) {
              daemon.scrollPty(
                id,
                typeof msg.delta === "number" ? msg.delta : undefined,
                Boolean(msg.reset)
              );
              sendPtyFrameToWs(ws, id, false);
            }
            break;
          }
          case "stop-pty": {
            const id = String(msg.sessionId ?? "");
            if (id) daemon.stopPty(id);
            break;
          }
          case "archive": {
            const id = String(msg.sessionId ?? "");
            if (id) daemon.archiveSession(id);
            break;
          }
          case "unarchive": {
            const id = String(msg.sessionId ?? "");
            if (id) daemon.unarchiveSession(id);
            break;
          }
          case "set-starred": {
            const id = String(msg.sessionId ?? "");
            if (id) daemon.setSessionStarred(id, Boolean(msg.starred));
            break;
          }
          case "refresh":
            daemon.refreshCatalog(true);
            break;
          case "set-show-all":
            ws.data.showAll = Boolean(msg.showAll);
            ws.send(buildStateMessage(ws.data.showAll));
            break;
          case "save-project-order":
            if (Array.isArray(msg.projectOrder)) {
              daemon.saveProjectOrder(
                msg.projectOrder.filter((x): x is string => typeof x === "string")
              );
            }
            break;
        }
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });

  const actualPort = server.port ?? opts.port;
  const displayHost = findReachableDisplayHost(host);
  const baseUrl = `http://${displayHost}:${actualPort}`;
  const info: DaemonWebInfo = {
    url: requiresAuth && token ? `${baseUrl}/?token=${token}` : baseUrl,
    host,
    port: actualPort,
    requiresAuth,
    token,
  };

  return {
    info,
    stop() {
      unsubscribeObserver();
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      server.stop(true);
    },
  };
}
