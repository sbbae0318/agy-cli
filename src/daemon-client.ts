import type { Socket } from "bun";
import { fileURLToPath } from "node:url";
import {
  encodeNdjson,
  NdjsonLineDecoder,
  type ClientMessage,
  type DaemonMessage,
  type DaemonStatePayload,
  type DaemonStatusInfo,
  type DaemonWebInfo,
  type PtyFrameData,
} from "./daemon-protocol.ts";
import type { AppOptions } from "./types.ts";

export interface DaemonClientHandlers {
  onState: (state: DaemonStatePayload) => void;
  onPtyFrame: (frame: PtyFrameData) => void;
  onSessionOpened?: (sessionId: string, focus: boolean, createdDir?: boolean) => void;
  onSessionRebound?: (oldSessionId: string, newSessionId: string) => void;
  onToast?: (message: string) => void;
  onError?: (message: string) => void;
  onClose?: () => void;
}

/**
 * Send a single request to the Unix socket daemon and wait for the first matching reply.
 */
async function oneShotRequest<T extends DaemonMessage["type"]>(
  socketPath: string,
  msg: ClientMessage,
  expectedTypes: T[],
  timeoutMs = 1500
): Promise<Extract<DaemonMessage, { type: T }> | null> {
  return await new Promise((resolve) => {
    let settled = false;
    let sockRef: Socket<undefined> | null = null;
    const decoder = new NdjsonLineDecoder();

    const done = (val: Extract<DaemonMessage, { type: T }> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sockRef?.end();
      } catch {
        // ignore
      }
      resolve(val);
    };

    const timer = setTimeout(() => done(null), timeoutMs);

    Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          sockRef = socket;
          socket.write(encodeNdjson(msg));
        },
        data(_socket, chunk) {
          for (const raw of decoder.push(chunk)) {
            const parsed = raw as DaemonMessage;
            if (expectedTypes.includes(parsed.type as T)) {
              done(parsed as Extract<DaemonMessage, { type: T }>);
              return;
            }
          }
        },
        error() {
          done(null);
        },
        close() {
          done(null);
        },
        connectError() {
          done(null);
        },
      },
    }).catch(() => done(null));
  });
}

export async function probeDaemonStatus(
  socketPath: string,
  timeoutMs = 600
): Promise<DaemonStatusInfo | null> {
  const res = await oneShotRequest(socketPath, { type: "status" }, ["status"], timeoutMs);
  return res ? res.data : null;
}

export async function shutdownDaemon(socketPath: string): Promise<boolean> {
  const res = await oneShotRequest(socketPath, { type: "shutdown" }, ["bye"], 2500);
  return res !== null;
}

export async function enableDaemonWeb(
  socketPath: string,
  webOpts: { host?: string; port?: number; token?: string; noAuth?: boolean }
): Promise<DaemonWebInfo | null> {
  const res = await oneShotRequest(
    socketPath,
    { type: "enable-web", ...webOpts },
    ["web-ready"],
    3000
  );
  return res ? res.data : null;
}

/**
 * Ensure the background `agy-cc` daemon is running on `opts.socketPath`.
 * If not already running, spawns a detached background daemon process and waits for readiness.
 */
export async function ensureDaemonRunning(opts: AppOptions): Promise<DaemonStatusInfo> {
  const existing = await probeDaemonStatus(opts.socketPath, 500);
  if (existing) {
    return existing;
  }

  // Resolve entrypoint script (src/main.ts) so Bun spawns the exact same codebase
  const mainScript = fileURLToPath(new URL("./main.ts", import.meta.url));
  const daemonArgs: string[] = [
    process.execPath,
    mainScript,
    "--daemon",
    "--socket",
    opts.socketPath,
    "--data-dir",
    opts.agyDataDir,
    "--agy-bin",
    opts.agyBin,
    "--poll-ms",
    String(opts.pollIntervalMs),
    "--state-path",
    opts.statePath,
  ];
  if (opts.webEnabled || opts.webOnly) {
    daemonArgs.push("--web");
    if (opts.webHost) daemonArgs.push("--web-host", opts.webHost);
    if (opts.webPort) daemonArgs.push("--web-port", String(opts.webPort));
    if (opts.webToken) daemonArgs.push("--web-token", opts.webToken);
    if (opts.webNoAuth) daemonArgs.push("--web-no-auth");
  }
  if (opts.agyArgs.length > 0) {
    daemonArgs.push("--", ...opts.agyArgs);
  }

  const proc = Bun.spawn(daemonArgs, {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
    env: process.env,
  });
  proc.unref();

  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    const status = await probeDaemonStatus(opts.socketPath, 400);
    if (status) return status;
  }
  throw new Error(`Timed out waiting for agy-cc daemon on ${opts.socketPath}`);
}

/**
 * Persistent bidirectional Unix socket client for the interactive TUI.
 */
export class DaemonClient {
  private socket: Socket<undefined> | null = null;
  private decoder = new NdjsonLineDecoder();
  private handlers: DaemonClientHandlers;
  private closed = false;

  private constructor(handlers: DaemonClientHandlers) {
    this.handlers = handlers;
  }

  static async connect(
    socketPath: string,
    handlers: DaemonClientHandlers
  ): Promise<DaemonClient> {
    const client = new DaemonClient(handlers);
    await new Promise<void>((resolve, reject) => {
      let opened = false;
      Bun.connect({
        unix: socketPath,
        socket: {
          open(sock) {
            opened = true;
            client.socket = sock;
            resolve();
          },
          data(_sock, chunk) {
            for (const raw of client.decoder.push(chunk)) {
              client.dispatch(raw as DaemonMessage);
            }
          },
          close() {
            client.closed = true;
            client.socket = null;
            client.handlers.onClose?.();
          },
          error(_sock, err) {
            if (!opened) reject(err);
          },
          connectError(_sock, err) {
            if (!opened) reject(err);
          },
        },
      }).catch(reject);
    });
    return client;
  }

  private dispatch(msg: DaemonMessage): void {
    switch (msg.type) {
      case "state":
        this.handlers.onState(msg.data);
        break;
      case "pty-frame":
        this.handlers.onPtyFrame(msg.data);
        break;
      case "session-opened":
        this.handlers.onSessionOpened?.(msg.sessionId, msg.focus, msg.createdDir);
        break;
      case "session-rebound":
        this.handlers.onSessionRebound?.(msg.oldSessionId, msg.newSessionId);
        break;
      case "toast":
        this.handlers.onToast?.(msg.message);
        break;
      case "error":
        this.handlers.onError?.(msg.message);
        break;
      case "bye":
        this.close();
        break;
    }
  }

  send(msg: ClientMessage): void {
    if (this.closed || !this.socket) return;
    try {
      this.socket.write(encodeNdjson(msg));
    } catch {
      // ignore closed socket
    }
  }

  detach(): void {
    this.send({ type: "detach" });
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket?.end();
    } catch {
      // ignore
    }
    this.socket = null;
  }
}
