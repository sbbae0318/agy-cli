import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BlockedKind, PtyRunState } from "./types.ts";

export interface PtyBridgeSnapshot {
  ptyId: string;
  conversationId: string;
  conversationTitle: string;
  cwd: string;
  agentState: string;
  toolConfirmationPending: boolean;
  runningSubagents: number;
  waitingSubagents: number;
  taskCount: number;
  contextPct?: number | null;
  contextEstimated?: boolean;
  /** Epoch milliseconds when snapshot was written */
  tsMs: number;
}

export interface TrackablePty {
  key: string;
  readonly ptyId: string;
  readonly startedAtMs: number;
  runState: PtyRunState;
  isRunning(): boolean;
  getPid(): number | null;
  getPtyStatePath(): string | null;
  applyBridgeSnapshot(snap: PtyBridgeSnapshot): boolean;
}

export interface DetectedPtyConversation {
  convId: string | null;
  source: "bridge" | "presence-lock" | null;
  hasPresenceLock: boolean;
  bridge: PtyBridgeSnapshot | null;
}

export interface PlannedPtyMove<T extends TrackablePty> {
  from: string;
  to: string;
  pty: T;
  replaceExited?: T;
}

export interface RebindingPlan<T extends TrackablePty> {
  moves: PlannedPtyMove<T>[];
  stateChanged: boolean;
}

export function defaultPtyStateDir(socketPath?: string, homeDir = homedir()): string {
  const envDir = process.env.AGY_CC_PTY_STATE_DIR;
  if (envDir && envDir.trim()) return envDir.trim();
  if (socketPath && socketPath.trim()) {
    return join(dirname(socketPath.trim()), "pty-state");
  }
  const xdgCache = process.env.XDG_CACHE_HOME;
  if (xdgCache && xdgCache.trim()) {
    return join(xdgCache, "agy-cc", "pty-state");
  }
  return join(homeDir, ".cache", "agy-cc", "pty-state");
}

function normalizeTsMs(rawTs: unknown, fallbackMtimeMs: number): number {
  if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0) {
    // Python writes Unix seconds (e.g. 1.79e9); JS writes ms (e.g. 1.79e12)
    return rawTs < 1e11 ? Math.round(rawTs * 1000) : Math.round(rawTs);
  }
  return Math.round(fallbackMtimeMs);
}

/**
 * Read a per-PTY state snapshot written by `agy-statusline` (`AGY_CC_PTY_ID` bridge).
 */
export function readPtyBridgeSnapshot(statePath: string): PtyBridgeSnapshot | null {
  if (!statePath || !existsSync(statePath)) return null;
  try {
    const st = statSync(statePath);
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    const ptyId = typeof raw.ptyId === "string" ? raw.ptyId.trim() : "";
    const conversationId =
      typeof raw.conversationId === "string" ? raw.conversationId.trim() : "";
    const conversationTitle =
      typeof raw.conversationTitle === "string" ? raw.conversationTitle.trim() : "";
    const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
    const agentState =
      typeof raw.agentState === "string" ? raw.agentState.trim().toLowerCase() : "";
    const toolConfirmationPending = Boolean(raw.toolConfirmationPending);
    const runningSubagents =
      typeof raw.runningSubagents === "number" && Number.isFinite(raw.runningSubagents)
        ? Math.max(0, Math.floor(raw.runningSubagents))
        : 0;
    const waitingSubagents =
      typeof raw.waitingSubagents === "number" && Number.isFinite(raw.waitingSubagents)
        ? Math.max(0, Math.floor(raw.waitingSubagents))
        : 0;
    const taskCount =
      typeof raw.taskCount === "number" && Number.isFinite(raw.taskCount)
        ? Math.max(0, Math.floor(raw.taskCount))
        : 0;
    const contextPct =
      typeof raw.contextPct === "number" && Number.isFinite(raw.contextPct)
        ? Math.max(0, Math.min(100, Math.round(raw.contextPct)))
        : null;
    const contextEstimated = Boolean(raw.contextEstimated);
    const tsMs = normalizeTsMs(raw.ts, st.mtimeMs);
    return {
      ptyId,
      conversationId,
      conversationTitle,
      cwd,
      agentState,
      toolConfirmationPending,
      runningSubagents,
      waitingSubagents,
      taskCount,
      contextPct,
      contextEstimated,
      tsMs,
    };
  } catch {
    return null;
  }
}

export function normalizeBlockedKind(raw: string | null | undefined): BlockedKind {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (
    s === "question" ||
    s === "asking" ||
    s === "ask_question" ||
    s === "elicitation" ||
    s === "input"
  ) {
    return "question";
  }
  if (
    s === "permission" ||
    s === "approval" ||
    s === "confirm" ||
    s === "confirmation" ||
    s === "tool_confirmation"
  ) {
    return "permission";
  }
  if (s === "auth" || s === "login" || s === "signin" || s === "sign_in") {
    return "auth";
  }
  return "other";
}

export function bridgeSnapshotToRunState(snap: PtyBridgeSnapshot): PtyRunState | null {
  if (snap.toolConfirmationPending || snap.waitingSubagents > 0) return "blocked";
  if (
    snap.agentState === "waiting" ||
    snap.agentState === "blocked" ||
    snap.agentState === "needs_you" ||
    snap.agentState === "needs_input" ||
    snap.agentState === "waiting_for_user" ||
    snap.agentState === "question" ||
    snap.agentState === "asking"
  ) {
    return "blocked";
  }
  if (snap.agentState === "error" || snap.agentState === "failed") return "error";
  if (
    snap.agentState === "working" ||
    snap.agentState === "tool_use" ||
    snap.agentState === "reviewing" ||
    snap.agentState === "running"
  ) {
    return "working";
  }
  if (snap.runningSubagents > 0 || snap.taskCount > 0) {
    return "working";
  }
  if (snap.agentState === "idle" || snap.agentState === "ready") {
    return "idle";
  }
  if (snap.agentState === "authenticating" || snap.agentState === "initializing") {
    return "starting";
  }
  return null;
}

export function bridgeSnapshotToBlockedKind(snap: PtyBridgeSnapshot): BlockedKind {
  if (snap.agentState === "question" || snap.agentState === "asking") {
    return "question";
  }
  if (snap.toolConfirmationPending || snap.waitingSubagents > 0) {
    // Leave as generic "other" so OSC 7501 (`kind=question|permission`) or DB
    // `raw_summary.waiting_steps` can refine question vs permission accurately.
    return "other";
  }
  if (
    snap.agentState === "waiting" ||
    snap.agentState === "blocked" ||
    snap.agentState === "needs_you" ||
    snap.agentState === "needs_input" ||
    snap.agentState === "waiting_for_user"
  ) {
    return "other";
  }
  return "";
}

export function isBridgeConfirmedIdle(snap: PtyBridgeSnapshot): boolean {
  return (
    (snap.agentState === "idle" || snap.agentState === "ready") &&
    !snap.toolConfirmationPending &&
    snap.runningSubagents === 0 &&
    snap.waitingSubagents === 0 &&
    snap.taskCount === 0
  );
}

const PRESENCE_LOCK_TAIL_RE = /\/presence\/([^/]+)\.lock$/;

/**
 * Inspect Linux `/proc/<pid>/fd` for an open `<agyDataDir>/presence/<convId>.lock` file
 * descriptor held by a child `agy` process. Returns `null` on non-Linux or if none found.
 */
export function detectPresenceLockConvId(
  pid: number | null,
  agyDataDir: string,
  procRoot = "/proc"
): string | null {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return null;
  const fdDir = join(procRoot, String(pid), "fd");
  if (!existsSync(fdDir)) return null;

  const prefixes: string[] = [];
  if (agyDataDir) {
    const presenceDir = join(agyDataDir, "presence");
    prefixes.push(presenceDir.endsWith("/") ? presenceDir : `${presenceDir}/`);
    try {
      const realPresence = realpathSync(presenceDir);
      const realPrefix = realPresence.endsWith("/") ? realPresence : `${realPresence}/`;
      if (!prefixes.includes(realPrefix)) prefixes.push(realPrefix);
    } catch {
      // presence dir may not exist yet
    }
  }

  let entries: string[];
  try {
    entries = readdirSync(fdDir);
  } catch {
    return null;
  }

  for (const fd of entries) {
    let target: string;
    try {
      target = readlinkSync(join(fdDir, fd));
    } catch {
      continue;
    }
    if (!target || target.endsWith(" (deleted)") || !target.endsWith(".lock")) {
      continue;
    }

    if (prefixes.length > 0) {
      for (const pref of prefixes) {
        if (target.startsWith(pref)) {
          const rest = target.slice(pref.length);
          if (rest.endsWith(".lock") && !rest.includes("/")) {
            const convId = rest.slice(0, -".lock".length).trim();
            if (convId) return convId;
          }
        }
      }
      continue;
    }

    const m = target.match(PRESENCE_LOCK_TAIL_RE);
    if (m && m[1]) {
      return m[1].trim();
    }
  }
  return null;
}

/**
 * Determine the live conversation ID currently active inside a PTY process.
 *
 * Priority:
 *  1. `pty-state/<ptyId>.json` written by `agy-statusline` (`AGY_CC_PTY_ID` bridge)
 *     — cross-platform, updates within ~300ms, and works even when two PTYs attach
 *       to the same conversation (so only one holds the presence lock).
 *  2. Linux `/proc/<pid>/fd` `<agyDataDir>/presence/<convId>.lock` fallback
 *     — works even without any custom `statusLine` script configured.
 */
export function detectLivePtyConversation(
  pty: TrackablePty,
  agyDataDir: string,
  procRoot = "/proc"
): DetectedPtyConversation {
  if (!pty.isRunning()) {
    return { convId: null, source: null, hasPresenceLock: false, bridge: null };
  }

  const presenceLockId = detectPresenceLockConvId(pty.getPid(), agyDataDir, procRoot);
  const statePath = pty.getPtyStatePath();
  const rawBridge = statePath ? readPtyBridgeSnapshot(statePath) : null;
  const bridge =
    rawBridge && rawBridge.tsMs >= pty.startedAtMs - 2000 ? rawBridge : null;

  if (bridge && bridge.conversationId) {
    return {
      convId: bridge.conversationId,
      source: "bridge",
      hasPresenceLock: Boolean(presenceLockId && presenceLockId === bridge.conversationId),
      bridge,
    };
  }

  if (presenceLockId) {
    return {
      convId: presenceLockId,
      source: "presence-lock",
      hasPresenceLock: true,
      bridge,
    };
  }

  return { convId: null, source: null, hasPresenceLock: false, bridge };
}

/**
 * Compute a safe, lossless 2-phase rebinding plan for all live PTYs whose active
 * conversation changed in-place (e.g. `/fork`, `/switch`, `/resume`, or brand-new
 * temp session acquiring its real conversation UUID).
 *
 * Also applies fresh bridge snapshots (`agentState`, `toolConfirmationPending`, etc.)
 * to each running PTY.
 */
export function planPtyRebindings<T extends TrackablePty>(opts: {
  livePtys: ReadonlyMap<string, T>;
  catalogIds: ReadonlySet<string>;
  agyDataDir: string;
  procRoot?: string;
}): RebindingPlan<T> {
  const { livePtys, catalogIds, agyDataDir, procRoot = "/proc" } = opts;
  let stateChanged = false;

  interface Candidate {
    from: string;
    to: string;
    pty: T;
    hasPresenceLock: boolean;
    bridgeTsMs: number;
  }

  const staysAt = new Map<string, T>();
  const exitedAt = new Map<string, T>();
  const candidatesByTarget = new Map<string, Candidate[]>();

  for (const [key, pty] of livePtys.entries()) {
    if (!pty.isRunning()) {
      exitedAt.set(key, pty);
      continue;
    }

    const det = detectLivePtyConversation(pty, agyDataDir, procRoot);
    if (det.bridge) {
      if (pty.applyBridgeSnapshot(det.bridge)) {
        stateChanged = true;
      }
    }

    const target = det.convId;
    if (!target || target === key || !catalogIds.has(target)) {
      staysAt.set(key, pty);
      continue;
    }

    const list = candidatesByTarget.get(target) ?? [];
    list.push({
      from: key,
      to: target,
      pty,
      hasPresenceLock: det.hasPresenceLock,
      bridgeTsMs: det.bridge?.tsMs ?? 0,
    });
    candidatesByTarget.set(target, list);
  }

  const moves: PlannedPtyMove<T>[] = [];
  for (const [target, list] of candidatesByTarget.entries()) {
    // Do not overwrite another live PTY that is actively staying on `target`
    if (staysAt.has(target)) {
      continue;
    }
    list.sort((a, b) => {
      if (a.hasPresenceLock !== b.hasPresenceLock) return a.hasPresenceLock ? -1 : 1;
      if (a.bridgeTsMs !== b.bridgeTsMs) return b.bridgeTsMs - a.bridgeTsMs;
      return b.pty.startedAtMs - a.pty.startedAtMs;
    });
    const winner = list[0]!;
    moves.push({
      from: winner.from,
      to: winner.to,
      pty: winner.pty,
      replaceExited: exitedAt.get(target),
    });
  }

  return { moves, stateChanged };
}

/**
 * Remove leftover `pty-state/*.json` files from crashed or previous runs.
 */
export function cleanupStalePtyStateFiles(
  ptyStateDir: string,
  activePtyIds: ReadonlySet<string>,
  maxAgeMs = 24 * 3600_000
): void {
  if (!ptyStateDir || !existsSync(ptyStateDir)) return;
  const now = Date.now();
  try {
    for (const entry of readdirSync(ptyStateDir)) {
      if (!entry.endsWith(".json") && !entry.endsWith(".tmp")) continue;
      const full = join(ptyStateDir, entry);
      if (entry.endsWith(".json")) {
        const id = entry.slice(0, -".json".length);
        if (activePtyIds.has(id)) continue;
      }
      try {
        const st = statSync(full);
        if (activePtyIds.size === 0 || now - st.mtimeMs >= maxAgeMs) {
          unlinkSync(full);
        }
      } catch {
        // ignore individual file cleanup errors
      }
    }
  } catch {
    // ignore
  }
}
