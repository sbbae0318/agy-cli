import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import type { BlockedKind, GroupMode, SessionRecord, SidebarItem, ViewMode } from "./types.ts";

export interface AnnotationInfo {
  title: string;
  pinned: boolean;
  archived: boolean;
  starred: boolean;
  markedUnread: boolean;
  lastViewAtMs: number;
}

export interface UiState {
  sidebarWidth?: number;
  viewMode?: ViewMode;
  readTimes: Record<string, number>;
  recentDirs?: string[];
  archivedIds?: string[];
  starredIds?: string[];
  unstarredIds?: string[];
  projectOrder?: string[];
}

const FOLDER_PREFIX_RE = /^([^|]{1,24})\s*\|\s*(.*)$/;
const BRAILLE_BLANK = /\u2800/g;

/**
 * Parse simple protobuf text format (.pbtxt) files in `~/.gemini/antigravity-cli/annotations/`.
 * Example: `title:"api-server⠀⠀ | refactor-auth" pinned:true marked_as_unread:false`
 */
export function parseAnnotationPbtxt(content: string): AnnotationInfo {
  let title = "";
  const titleMatch = content.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (titleMatch && titleMatch[1] !== undefined) {
    title = unescapePbtxtString(titleMatch[1]);
  }
  const pinned = /\bpinned\s*:\s*true\b/.test(content);
  const archived = /\barchived\s*:\s*true\b/.test(content);
  const starred = /\bstarred\s*:\s*true\b/.test(content);
  const markedUnread = /\bmarked_as_unread\s*:\s*true\b/.test(content);
  let lastViewAtMs = 0;
  const viewMatch = content.match(
    /\blast_user_view_time\s*:\s*\{\s*seconds\s*:\s*(\d+)(?:\s+nanos\s*:\s*(\d+))?/
  );
  if (viewMatch && viewMatch[1]) {
    const secs = Number(viewMatch[1]);
    const nanos = viewMatch[2] ? Number(viewMatch[2]) : 0;
    if (Number.isFinite(secs) && secs > 0) {
      lastViewAtMs = secs * 1000 + Math.floor(nanos / 1_000_000);
    }
  }
  return { title, pinned, archived, starred, markedUnread, lastViewAtMs };
}

function unescapePbtxtString(raw: string): string {
  // Handle standard escapes and octal UTF-8 sequences (\353\247\210...) emitted by proto textformat
  const bytes: number[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      // Octal escape: \NNN (up to 3 octal digits)
      if (next >= "0" && next <= "7") {
        let oct = next;
        let j = i + 2;
        while (j < raw.length && oct.length < 3 && raw[j]! >= "0" && raw[j]! <= "7") {
          oct += raw[j]!;
          j++;
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i = j;
        continue;
      }
      const simpleMap: Record<string, string> = {
        n: "\n",
        r: "\r",
        t: "\t",
        '"': '"',
        "'": "'",
        "\\": "\\",
      };
      const mapped = simpleMap[next] ?? next;
      for (const b of Buffer.from(mapped, "utf8")) bytes.push(b);
      i += 2;
      continue;
    }
    // Regular UTF-8 char
    const cp = raw.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
    i += ch.length;
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Extract absolute filesystem path from AGY `workspace_uris` JSON column.
 * Example: `["file:///home/user/project/my-app"]`
 */
export function parseWorkspaceUri(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "string") {
      return fileUriToPath(parsed[0]);
    }
  } catch {
    if (trimmed.startsWith("file://")) {
      return fileUriToPath(trimmed);
    }
  }
  return "";
}

function fileUriToPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  try {
    return decodeURIComponent(uri.slice("file://".length));
  } catch {
    return uri.slice("file://".length);
  }
}

/**
 * Normalize a directory path into a concise project folder label.
 * Mirrors `title_prefix.py`'s `folder_label` logic (home -> "~", worktrees -> repo name).
 */
export function folderLabel(cwd: string, homeDir = homedir()): string {
  if (!cwd || cwd === "-") return "~";
  const norm = normalize(cwd.startsWith("~") ? join(homeDir, cwd.slice(1)) : cwd);
  const normHome = normalize(homeDir);
  if (norm === normHome) return "~";

  // Claude worktrees: <repo>/.claude/worktrees/<wt>
  const claudeWt = norm.indexOf("/.claude/worktrees/");
  if (claudeWt !== -1) {
    const base = basename(norm.slice(0, claudeWt));
    if (base) return base;
  }

  // AGY workflow worktrees: .../.gemini/antigravity-cli/worktrees/<cid>/workflow-<type>-<id>-<repo>
  if (norm.includes("/.gemini/antigravity-cli/worktrees/")) {
    const base = basename(norm);
    const parts = base.split("-");
    if (parts.length >= 4 && parts[0] === "workflow") {
      return parts.slice(3).join("-");
    }
    return base || "~";
  }

  return basename(norm) || "/";
}

/**
 * Split an existing `<folder><braille> | <title>` formatted title into
 * `{ prefixFolder, cleanTitle }` so the Command Center sidebar never duplicates the folder column.
 */
export function splitPrefixedTitle(rawTitle: string): {
  prefixFolder: string;
  cleanTitle: string;
} {
  const normalized = rawTitle.replace(BRAILLE_BLANK, " ").trim();
  if (!normalized) return { prefixFolder: "", cleanTitle: "" };

  const match = normalized.match(FOLDER_PREFIX_RE);
  if (match && match[1] && match[2] !== undefined) {
    const candidateFolder = match[1].trim();
    const rest = match[2].trim();
    // Avoid falsely splitting titles like "A | B" if left side has multiple spaces / long sentence
    if (
      candidateFolder.length > 0 &&
      candidateFolder.length <= 20 &&
      !candidateFolder.includes("  ") &&
      !/\s/.test(candidateFolder) &&
      rest.length > 0
    ) {
      return { prefixFolder: candidateFolder, cleanTitle: rest };
    }
  }
  return { prefixFolder: "", cleanTitle: normalized.replace(/\s+/g, " ") };
}

/**
 * Parse AGY SQLite timestamp like `2026-12-20 07:34:34.090225519+00:00` into epoch ms.
 */
export function parseAgyTimestampMs(raw: string | null | undefined): number {
  if (!raw || raw.startsWith("0001-01-01")) return 0;
  // Trim nanoseconds to milliseconds so JS Date.parse handles it reliably
  const iso = raw
    .trim()
    .replace(" ", "T")
    .replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

export function formatRelativeAge(timestampMs: number, nowMs = Date.now()): string {
  if (!timestampMs || timestampMs <= 0) return "--";
  const sec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (sec < 60) return "now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 100) return `${day}d`;
  const months = Math.floor(day / 30);
  if (months < 12) return `${months}M`;
  return `${Math.floor(day / 365)}y`;
}

export function formatLocalTimestamp(timestampMs: number): string {
  if (!timestampMs || timestampMs <= 0) return "(never)";
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

interface TranscriptReplyCacheEntry {
  mtimeMs: number;
  size: number;
  lastReplyAtMs: number;
}

const transcriptReplyCache = new Map<string, TranscriptReplyCacheEntry>();

function scanTranscriptTailForReplyMs(
  filePath: string,
  fileSize: number,
  windowBytes: number
): number {
  const start = Math.max(0, fileSize - windowBytes);
  const len = fileSize - start;
  if (len <= 0) return 0;

  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const lines = text.split("\n");
    const firstIdx = start > 0 ? 1 : 0; // discard truncated first line when seeking mid-file
    for (let i = lines.length - 1; i >= firstIdx; i--) {
      const line = lines[i]!;
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      try {
        const obj = JSON.parse(line) as { type?: string; created_at?: string };
        if (obj.type === "PLANNER_RESPONSE" && obj.created_at) {
          const ms = parseAgyTimestampMs(obj.created_at);
          if (ms > 0) return ms;
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    return 0;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  return 0;
}

/**
 * Read the latest `PLANNER_RESPONSE` timestamp from a conversation's transcript.jsonl tail.
 * Results are cached by (mtimeMs, size) so unchanged files perform zero disk reads.
 */
export function readLastReplyTimestampMs(transcriptPath: string): number {
  if (!existsSync(transcriptPath)) return 0;
  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return 0;
  }
  const cached = transcriptReplyCache.get(transcriptPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.lastReplyAtMs;
  }

  let ms = scanTranscriptTailForReplyMs(transcriptPath, st.size, 65536);
  if (ms === 0 && st.size > 65536) {
    ms = scanTranscriptTailForReplyMs(transcriptPath, st.size, 262144);
  }
  transcriptReplyCache.set(transcriptPath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    lastReplyAtMs: ms,
  });
  return ms;
}

export function defaultUiStatePath(homeDir = homedir()): string {
  const xdgCache = process.env.XDG_CACHE_HOME;
  if (xdgCache && xdgCache.trim()) {
    return join(xdgCache, "agy-cc", "state.json");
  }
  return join(homeDir, ".cache", "agy-cc", "state.json");
}

export function loadUiState(statePath: string): UiState {
  if (!statePath || !existsSync(statePath)) return { readTimes: {} };
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    const readTimes: Record<string, number> = {};
    if (raw.readTimes && typeof raw.readTimes === "object") {
      for (const [k, v] of Object.entries(raw.readTimes as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) {
          readTimes[k] = v;
        }
      }
    }
    const sidebarWidth =
      typeof raw.sidebarWidth === "number" && Number.isFinite(raw.sidebarWidth)
        ? raw.sidebarWidth
        : undefined;
    const viewMode: ViewMode | undefined =
      raw.viewMode === "fullscreen" || raw.viewMode === "split"
        ? raw.viewMode
        : undefined;
    const recentDirs = Array.isArray(raw.recentDirs)
      ? raw.recentDirs.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : undefined;
    const archivedIds = Array.isArray(raw.archivedIds)
      ? Array.from(
          new Set(
            raw.archivedIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          )
        )
      : undefined;
    const starredIds = Array.isArray(raw.starredIds)
      ? Array.from(
          new Set(
            raw.starredIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          )
        )
      : undefined;
    const unstarredIds = Array.isArray(raw.unstarredIds)
      ? Array.from(
          new Set(
            raw.unstarredIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          )
        )
      : undefined;
    const projectOrder = Array.isArray(raw.projectOrder)
      ? Array.from(
          new Set(
            raw.projectOrder.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          )
        )
      : undefined;
    return {
      sidebarWidth,
      viewMode,
      readTimes,
      recentDirs,
      archivedIds,
      starredIds,
      unstarredIds,
      projectOrder,
    };
  } catch {
    return { readTimes: {} };
  }
}

export function saveUiState(statePath: string, state: UiState): void {
  if (!statePath) return;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    renameSync(tmp, statePath);
  } catch {
    // Non-fatal persistence error
  }
}

function loadAnnotationsDir(annotationsDir: string): Map<string, AnnotationInfo> {
  const result = new Map<string, AnnotationInfo>();
  if (!existsSync(annotationsDir)) return result;
  try {
    for (const entry of readdirSync(annotationsDir)) {
      if (!entry.endsWith(".pbtxt")) continue;
      const cid = entry.slice(0, -".pbtxt".length);
      try {
        const content = readFileSync(join(annotationsDir, entry), "utf8");
        result.set(cid, parseAnnotationPbtxt(content));
      } catch {
        // Ignore unreadable annotation file
      }
    }
  } catch {
    // Ignore directory read error
  }
  return result;
}

function loadHistoryWorkspaces(historyPath: string): {
  interactiveIds: Set<string>;
  workspaceByCid: Map<string, string>;
} {
  const interactiveIds = new Set<string>();
  const workspaceByCid = new Map<string, string>();
  if (!existsSync(historyPath)) return { interactiveIds, workspaceByCid };
  try {
    const raw = readFileSync(historyPath, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as { conversationId?: string; workspace?: string };
        if (obj.conversationId) {
          interactiveIds.add(obj.conversationId);
          if (obj.workspace) {
            workspaceByCid.set(obj.conversationId, obj.workspace);
          }
        }
      } catch {
        // Skip malformed line
      }
    }
  } catch {
    // Ignore file read error
  }
  return { interactiveIds, workspaceByCid };
}

function loadCwdMap(cwdMapPath: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!existsSync(cwdMapPath)) return result;
  try {
    const data = JSON.parse(readFileSync(cwdMapPath, "utf8")) as Record<string, unknown>;
    if (data && typeof data === "object") {
      for (const [k, v] of Object.entries(data)) {
        if (typeof v === "string" && v.trim()) {
          result.set(k, v.trim());
        }
      }
    }
  } catch {
    // Ignore parse error
  }
  return result;
}

/**
 * Try resolving a known folder label (like "api-server" or "web-app") back to a real
 * workspace path when `workspace_uris`, `history.jsonl`, and `cwd-map.json` have no path.
 */
function inferCwdFromFolderHint(
  folderHint: string,
  knownPaths: Map<string, string>,
  homeDir = homedir()
): string {
  if (!folderHint) return "";
  if (folderHint === "~") return homeDir;
  const exact = knownPaths.get(folderHint);
  if (exact) return exact;
  const candidate = join(homeDir, "project", folderHint);
  if (existsSync(candidate)) return candidate;
  return "";
}

export interface LoadCatalogOptions {
  agyDataDir?: string;
  cwdMapPath?: string;
  readTimes?: Record<string, number>;
  archivedIds?: Iterable<string>;
  starredIds?: Iterable<string>;
  unstarredIds?: Iterable<string>;
  includeArchived?: boolean;
  onlyArchived?: boolean;
  onlyStarred?: boolean;
  includeSubagents?: boolean;
  homeDir?: string;
}

export function defaultAgyDataDir(homeDir = homedir()): string {
  return join(homeDir, ".gemini", "antigravity-cli");
}

export function defaultCwdMapPath(homeDir = homedir()): string {
  return join(homeDir, ".cache", "agy-statusline", "cwd-map.json");
}

export function isDbStatusRunning(status: string | null | undefined): boolean {
  if (!status) return false;
  const u = status.toUpperCase();
  return u === "CASCADE_RUN_STATUS_RUNNING" || u === "RUN_STATE_RUNNING";
}

export function isDbStatusBlocked(status: string | null | undefined): boolean {
  if (!status) return false;
  const u = status.toUpperCase();
  return u.includes("WAITING") || u.includes("BLOCKED");
}

export function isSessionRunning(
  session: Pick<SessionRecord, "dbStatus" | "notFullyIdle" | "activeSubagentCount">
): boolean {
  return (
    isDbStatusRunning(session.dbStatus) ||
    session.notFullyIdle ||
    (session.activeSubagentCount ?? 0) > 0
  );
}

export function isSessionWaiting(
  session: Pick<SessionRecord, "dbStatus" | "waitingStepCount" | "waitingSubagentCount">
): boolean {
  return (
    (session.waitingStepCount ?? 0) > 0 ||
    (session.waitingSubagentCount ?? 0) > 0 ||
    isDbStatusBlocked(session.dbStatus)
  );
}

function isSpecificBlockedKind(kind: BlockedKind | undefined): boolean {
  return kind === "question" || kind === "permission" || kind === "auth";
}

/**
 * Pick a blocked kind giving priority to `primary` when specific, otherwise
 * enriching from `fallback` (e.g., OSC 7501 kind or DB waiting_steps kind).
 */
export function mergeBlockedKinds(
  primary: BlockedKind | undefined,
  fallback: BlockedKind | undefined
): BlockedKind {
  if (isSpecificBlockedKind(primary)) return primary!;
  if (isSpecificBlockedKind(fallback)) return fallback!;
  return primary || fallback || "";
}

const SIBLING_KIND_RANK: Record<BlockedKind, number> = {
  "": 0,
  other: 1,
  permission: 2,
  auth: 3,
  question: 4,
};

function combineSiblingBlockedKinds(a: BlockedKind, b: BlockedKind): BlockedKind {
  return SIBLING_KIND_RANK[b] > SIBLING_KIND_RANK[a] ? b : a;
}

function readPbVarint(
  buf: Uint8Array,
  start: number,
  end: number
): { value: number; next: number } | null {
  let pos = start;
  let value = 0;
  let mult = 1;
  let count = 0;
  while (pos < end && count < 10) {
    const b = buf[pos++]!;
    // Keep JS safe-integer math for the first 7 bytes (tags, lengths, enums are small)
    if (count < 7) {
      value += (b & 0x7f) * mult;
      mult *= 128;
    }
    count++;
    if ((b & 0x80) === 0) {
      return { value, next: pos };
    }
  }
  return null;
}

function scanPbFields(
  buf: Uint8Array,
  start: number,
  end: number,
  onField: (fieldNum: number, wireType: number, valOrStart: number, valEnd: number) => void
): void {
  let pos = start;
  while (pos < end) {
    const tag = readPbVarint(buf, pos, end);
    if (!tag || tag.value <= 0) break;
    pos = tag.next;
    const wireType = tag.value & 7;
    const fieldNum = Math.floor(tag.value / 8);
    if (wireType === 0) {
      const v = readPbVarint(buf, pos, end);
      if (!v) break;
      pos = v.next;
      onField(fieldNum, 0, v.value, v.next);
    } else if (wireType === 1) {
      if (pos + 8 > end) break;
      onField(fieldNum, 1, pos, pos + 8);
      pos += 8;
    } else if (wireType === 2) {
      const len = readPbVarint(buf, pos, end);
      if (!len || len.value < 0 || pos + len.value > end) break;
      const valStart = len.next;
      const valEnd = valStart + len.value;
      pos = valEnd;
      onField(fieldNum, 2, valStart, valEnd);
    } else if (wireType === 5) {
      if (pos + 4 > end) break;
      onField(fieldNum, 5, pos, pos + 4);
      pos += 4;
    } else {
      break;
    }
  }
}

const CORTEX_STEP_TYPE_ASK_QUESTION = 138;
const CORTEX_STEP_STATUS_UNSPECIFIED = 0;
const CORTEX_STEP_STATUS_PENDING = 1;
const CORTEX_STEP_STATUS_WAITING = 9;

function classifyRequestedInteraction(
  buf: Uint8Array,
  start: number,
  end: number
): BlockedKind {
  let kind: BlockedKind = "";
  scanPbFields(buf, start, end, (fieldNum, wireType) => {
    if (wireType !== 2) return;
    // RequestedInteraction: f22 = ask_question, f20 = elicitation
    if (fieldNum === 22 || fieldNum === 20) {
      kind = combineSiblingBlockedKinds(kind, "question");
    } else if (
      fieldNum === 19 || // file_permission
      fieldNum === 21 || // permission
      fieldNum === 23 || // approval_interaction
      (fieldNum >= 2 && fieldNum <= 18) // deploy, run_command, browser_*, mcp, etc.
    ) {
      kind = combineSiblingBlockedKinds(kind, "permission");
    }
  });
  return kind;
}

function genericStepHasQuestionsArg(buf: Uint8Array, start: number, end: number): boolean {
  let found = false;
  const decoder = new TextDecoder();
  scanPbFields(buf, start, end, (fieldNum, wireType, vStart, vEnd) => {
    if (found || fieldNum !== 1 || wireType !== 2) return;
    // Map entry ArgsEntry: f1 = key (string)
    scanPbFields(buf, vStart, vEnd, (kField, kWire, kStart, kEnd) => {
      if (kField === 1 && kWire === 2 && kEnd - kStart === 9) {
        if (decoder.decode(buf.subarray(kStart, kEnd)) === "questions") {
          found = true;
        }
      }
    });
  });
  return found;
}

function classifyWaitingStep(
  buf: Uint8Array,
  start: number,
  end: number
): BlockedKind | null {
  let stepType = 0;
  let hasStatus = false;
  let stepStatus = 0;
  let interactionKind: BlockedKind = "";
  let hasAskQuestionField = false;
  let hasGenericQuestions = false;

  scanPbFields(buf, start, end, (fieldNum, wireType, valOrStart, valEnd) => {
    if (fieldNum === 1 && wireType === 0) {
      stepType = valOrStart;
    } else if (fieldNum === 4 && wireType === 0) {
      hasStatus = true;
      stepStatus = valOrStart;
    } else if (fieldNum === 56 && wireType === 2) {
      interactionKind = combineSiblingBlockedKinds(
        interactionKind,
        classifyRequestedInteraction(buf, valOrStart, valEnd)
      );
    } else if (fieldNum === 154 && wireType === 2) {
      hasAskQuestionField = true;
    } else if (fieldNum === 140 && wireType === 2) {
      if (genericStepHasQuestionsArg(buf, valOrStart, valEnd)) {
        hasGenericQuestions = true;
      }
    }
  });

  if (
    hasStatus &&
    stepStatus !== CORTEX_STEP_STATUS_WAITING &&
    stepStatus !== CORTEX_STEP_STATUS_PENDING &&
    stepStatus !== CORTEX_STEP_STATUS_UNSPECIFIED
  ) {
    return null;
  }

  if (interactionKind) return interactionKind;
  if (stepType === CORTEX_STEP_TYPE_ASK_QUESTION || hasAskQuestionField || hasGenericQuestions) {
    return "question";
  }
  return "other";
}

/**
 * Decode `CascadeTrajectorySummary.waiting_steps` (field 8) directly from the SQLite
 * `raw_summary` protobuf blob. Distinguishes user-question prompts (`ask_question` /
 * `elicitation`) from tool-approval/permission prompts even when `status` is
 * `CASCADE_RUN_STATUS_RUNNING` and no live PTY is attached.
 */
export function parseRawSummaryWaitingInfo(
  rawSummary: Uint8Array | Buffer | null | undefined
): { waitingStepCount: number; waitingKind: BlockedKind } {
  if (!rawSummary || rawSummary.byteLength === 0) {
    return { waitingStepCount: 0, waitingKind: "" };
  }
  const buf =
    rawSummary instanceof Uint8Array ? rawSummary : new Uint8Array(rawSummary);
  let waitingStepCount = 0;
  let waitingKind: BlockedKind = "";

  scanPbFields(buf, 0, buf.byteLength, (fieldNum, wireType, valStart, valEnd) => {
    if (fieldNum !== 8 || wireType !== 2) return;
    // CortexTrajectoryStepWithIndex: f1 = step (.gemini_coder.Step)
    let foundStep = false;
    scanPbFields(buf, valStart, valEnd, (wField, wWire, sStart, sEnd) => {
      if (wField !== 1 || wWire !== 2) return;
      foundStep = true;
      const stepKind = classifyWaitingStep(buf, sStart, sEnd);
      if (stepKind !== null) {
        waitingStepCount += 1;
        waitingKind = combineSiblingBlockedKinds(waitingKind, stepKind);
      }
    });
    if (!foundStep && valEnd > valStart) {
      waitingStepCount += 1;
      waitingKind = combineSiblingBlockedKinds(waitingKind, "other");
    }
  });

  return { waitingStepCount, waitingKind };
}

/**
 * Load AGY conversation catalog from local disk (`conversation_summaries.db`,
 * `annotations/*.pbtxt`, `history.jsonl`, and `~/.cache/agy-statusline/cwd-map.json`).
 * Works completely standalone outside of any running AGY shell.
 */
export function loadSessionCatalog(opts: LoadCatalogOptions = {}): SessionRecord[] {
  const homeDir = opts.homeDir ?? homedir();
  const agyDataDir = opts.agyDataDir ?? defaultAgyDataDir(homeDir);
  const cwdMapPath = opts.cwdMapPath ?? defaultCwdMapPath(homeDir);
  const dbPath = join(agyDataDir, "conversation_summaries.db");

  const annotations = loadAnnotationsDir(join(agyDataDir, "annotations"));
  const { interactiveIds, workspaceByCid } = loadHistoryWorkspaces(
    join(agyDataDir, "history.jsonl")
  );
  const cwdMap = loadCwdMap(cwdMapPath);
  const archivedSet = new Set<string>(opts.archivedIds ?? []);
  const starredSet = new Set<string>(opts.starredIds ?? []);
  const unstarredSet = new Set<string>(opts.unstarredIds ?? []);

  // Build lookup of known folderLabel -> real path from settings.json + history + cwdMap
  const knownFolderPaths = new Map<string, string>();
  const registerKnownPath = (p: string) => {
    if (!p) return;
    const lbl = folderLabel(p, homeDir);
    if (lbl && !knownFolderPaths.has(lbl)) {
      knownFolderPaths.set(lbl, p);
    }
  };
  for (const p of workspaceByCid.values()) registerKnownPath(p);
  for (const p of cwdMap.values()) registerKnownPath(p);

  const settingsPath = join(agyDataDir, "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        trustedWorkspaces?: string[];
      };
      for (const ws of settings.trustedWorkspaces ?? []) {
        registerKnownPath(ws);
      }
    } catch {
      // ignore
    }
  }

  interface DbRow {
    conversation_id: string;
    title: string | null;
    preview: string | null;
    step_count: number | null;
    last_modified_time: string | null;
    workspace_uris: string | null;
    status: string | null;
    parent_conversation_id: string | null;
    nesting_depth: number | null;
    not_fully_idle: number | null;
    killed: number | null;
    raw_summary: Uint8Array | Buffer | null;
  }

  const rows: DbRow[] = [];
  const extraParents = new Map<string, string>();
  if (existsSync(dbPath)) {
    let db: Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true });
      const colsInfo = db
        .query<{ name: string }, []>(`PRAGMA table_info(conversation_summaries)`)
        .all();
      const hasKilledCol = colsInfo.some((c) => c.name === "killed");
      const hasRawSummaryCol = colsInfo.some((c) => c.name === "raw_summary");
      const killedSelect = hasKilledCol ? "killed" : "0 AS killed";
      const rawSummarySelect = hasRawSummaryCol ? "raw_summary" : "NULL AS raw_summary";

      const query = db.query<DbRow, []>(`
        SELECT
          conversation_id,
          title,
          preview,
          step_count,
          last_modified_time,
          workspace_uris,
          status,
          parent_conversation_id,
          nesting_depth,
          not_fully_idle,
          ${killedSelect},
          ${rawSummarySelect}
        FROM conversation_summaries
        ORDER BY last_modified_time DESC
      `);
      for (const row of query.all()) {
        rows.push(row);
      }

      // Also read conversation_parents table if present (for newer/alternate AGY schemas)
      try {
        const parentRows = db
          .query<{ conversation_id: string; parent_id: string }, []>(
            `SELECT conversation_id, parent_id FROM conversation_parents`
          )
          .all();
        for (const pr of parentRows) {
          if (pr.conversation_id && pr.parent_id) {
            extraParents.set(pr.conversation_id, pr.parent_id);
          }
        }
      } catch {
        // Table may not exist in older DB fixtures
      }
    } catch {
      // Fallback gracefully if DB is temporarily busy
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  // First pass: register workspace_uris and build parent-child graph to propagate active subagents
  const parentById = new Map<string, string>(extraParents);
  for (const r of rows) {
    const uriPath = parseWorkspaceUri(r.workspace_uris);
    if (uriPath && !uriPath.includes("/.gemini/antigravity-cli/worktrees/")) {
      registerKnownPath(uriPath);
    }
    if (r.conversation_id && r.parent_conversation_id && r.parent_conversation_id.trim()) {
      parentById.set(r.conversation_id, r.parent_conversation_id.trim());
    }
  }

  // Parse per-row waiting_steps from raw_summary & propagate active/waiting descendant subagents
  const ownWaitingById = new Map<string, { count: number; kind: BlockedKind }>();
  const activeSubagentCountById = new Map<string, number>();
  const waitingSubagentCountById = new Map<string, number>();
  const waitingSubagentKindById = new Map<string, BlockedKind>();

  for (const r of rows) {
    if (!r.conversation_id) continue;
    if (Boolean(r.killed)) continue;
    const rowActive =
      isDbStatusRunning(r.status) || Boolean(r.not_fully_idle) || isDbStatusBlocked(r.status);
    if (!rowActive) continue;

    const waitingInfo = parseRawSummaryWaitingInfo(r.raw_summary);
    const rowWaiting = waitingInfo.waitingStepCount > 0 || isDbStatusBlocked(r.status);
    if (rowWaiting) {
      const count = Math.max(1, waitingInfo.waitingStepCount);
      const kind: BlockedKind = waitingInfo.waitingKind || "other";
      ownWaitingById.set(r.conversation_id, { count, kind });
    }

    const visited = new Set<string>([r.conversation_id]);
    let curParent = parentById.get(r.conversation_id);
    while (curParent && !visited.has(curParent)) {
      visited.add(curParent);
      activeSubagentCountById.set(
        curParent,
        (activeSubagentCountById.get(curParent) ?? 0) + 1
      );
      if (rowWaiting) {
        waitingSubagentCountById.set(
          curParent,
          (waitingSubagentCountById.get(curParent) ?? 0) + 1
        );
        const childKind = ownWaitingById.get(r.conversation_id)?.kind ?? "other";
        waitingSubagentKindById.set(
          curParent,
          combineSiblingBlockedKinds(waitingSubagentKindById.get(curParent) ?? "", childKind)
        );
      }
      curParent = parentById.get(curParent);
    }
  }

  const records: SessionRecord[] = [];
  for (const row of rows) {
    const id = row.conversation_id;
    if (!id) continue;

    const ann = annotations.get(id);
    const hasParent = Boolean(row.parent_conversation_id && row.parent_conversation_id.trim());
    const depth = row.nesting_depth ?? 0;
    const uriPath = parseWorkspaceUri(row.workspace_uris);
    const isWorktreeSubagent = uriPath.includes("/.gemini/antigravity-cli/worktrees/");

    const rawTitleCandidate =
      (ann?.title && ann.title.trim()) ||
      (row.title && row.title.trim()) ||
      "";
    const preview = (row.preview ?? "").replace(/\s+/g, " ").trim();

    // Interactive top-level conversations have no parent, depth 0, not workflow worktrees,
    // and either have an annotation, appeared in history.jsonl, or have a non-empty title.
    const isInteractive =
      !hasParent &&
      depth === 0 &&
      !isWorktreeSubagent &&
      (Boolean(ann) || interactiveIds.has(id) || Boolean(rawTitleCandidate));

    if (!opts.includeSubagents && !isInteractive) continue;
    const isArchived = Boolean(ann?.archived) || archivedSet.has(id);
    if (opts.onlyArchived) {
      if (!isArchived) continue;
    } else if (!opts.includeArchived && isArchived) {
      continue;
    }
    const isStarred =
      starredSet.has(id) || (Boolean(ann?.starred) && !unstarredSet.has(id));
    if (opts.onlyStarred && !isStarred) continue;

    const { prefixFolder, cleanTitle } = splitPrefixedTitle(rawTitleCandidate);

    // Resolve CWD priority:
    // 1. explicit non-worktree workspace_uri
    // 2. cwd-map.json recorded by hook
    // 3. specific history.jsonl workspace (non-home), OR inferred path from prefixFolder if history only had homeDir
    // 4. fallback to history.jsonl workspace (even if homeDir) or inferred hint or worktree uri
    const histWs = workspaceByCid.get(id) ?? "";
    const hintPath = inferCwdFromFolderHint(prefixFolder, knownFolderPaths, homeDir);
    const normHome = normalize(homeDir);
    const histIsGenericHome = Boolean(histWs) && normalize(histWs) === normHome && Boolean(prefixFolder) && prefixFolder !== "~";
    let cwd =
      (uriPath && !isWorktreeSubagent ? uriPath : "") ||
      cwdMap.get(id) ||
      (!histIsGenericHome ? histWs : "") ||
      hintPath ||
      histWs ||
      uriPath ||
      "";

    const folder =
      prefixFolder ||
      (cwd ? folderLabel(cwd, homeDir) : "~");

    const displayTitle = cleanTitle || preview || id.slice(0, 8);
    const updatedAtMs = parseAgyTimestampMs(row.last_modified_time);
    const transcriptPath = join(
      agyDataDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    const txReplyMs = readLastReplyTimestampMs(transcriptPath);
    const lastReplyAtMs = txReplyMs || updatedAtMs;
    const lastReadAtMs = Math.max(
      ann?.lastViewAtMs ?? 0,
      opts.readTimes?.[id] ?? 0
    );

    // Skip completely empty ghost rows (step_count=0 and timestamp=0 and no title)
    if (!opts.includeSubagents && (row.step_count ?? 0) === 0 && updatedAtMs === 0 && !rawTitleCandidate) {
      continue;
    }

    const ownWaiting = ownWaitingById.get(id);
    const waitingSubagentCount = waitingSubagentCountById.get(id) ?? 0;
    const waitingSubagentKind = waitingSubagentKindById.get(id) ?? "";
    const waitingStepCount = (ownWaiting?.count ?? 0) + waitingSubagentCount;
    const waitingKind = mergeBlockedKinds(ownWaiting?.kind ?? "", waitingSubagentKind);

    records.push({
      id,
      rawTitle: rawTitleCandidate,
      title: displayTitle,
      preview,
      cwd,
      folder,
      updatedAtMs,
      lastReplyAtMs,
      lastReadAtMs,
      stepCount: row.step_count ?? 0,
      pinned: ann?.pinned ?? false,
      archived: isArchived,
      starred: isStarred,
      markedUnread: ann?.markedUnread ?? false,
      dbStatus: row.status ?? "",
      notFullyIdle: !Boolean(row.killed) && Boolean(row.not_fully_idle),
      activeSubagentCount: activeSubagentCountById.get(id) ?? 0,
      waitingStepCount,
      waitingKind,
      waitingSubagentCount,
      isInteractive,
    });
  }

  // Sort: Pinned first, then Starred, then most recent reply/activity descending (never scrambled by mere reads)
  records.sort(compareSessionsByPriority);

  return records;
}

/**
 * Shared session ordering comparator:
 * unsaved new temp sessions -> pinned -> starred (important) -> newest reply/activity.
 */
export function compareSessionsByPriority(a: SessionRecord, b: SessionRecord): number {
  if (Boolean(a.isNewTemp) !== Boolean(b.isNewTemp)) return a.isNewTemp ? -1 : 1;
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.starred !== b.starred) return a.starred ? -1 : 1;
  return Math.max(b.lastReplyAtMs, b.updatedAtMs) - Math.max(a.lastReplyAtMs, a.updatedAtMs);
}

/**
 * Filter sessions by free-text query matching folder, title, preview, or ID.
 */
export function filterSessions(
  sessions: SessionRecord[],
  query: string
): SessionRecord[] {
  const q = query.trim().toLowerCase();
  if (!q) return sessions;
  const terms = q.split(/\s+/).filter(Boolean);
  return sessions.filter((s) => {
    const hay = `${s.folder} ${s.title} ${s.cwd} ${s.id} ${s.preview}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/**
 * Deterministic fallback order for projects not yet in `savedOrder`:
 * alphabetical (case-insensitive) with home ("~") always placed last.
 */
export function compareProjectNamesStable(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "~") return 1;
  if (b === "~") return -1;
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

/**
 * Compute fixed/stable project group order:
 * 1. Projects already in `savedOrder` keep their exact manual/fixed order.
 * 2. Newly discovered projects not yet in `savedOrder` are appended in stable alphabetical order (`~` last).
 * Never reorders projects when session completion/reply timestamps change!
 */
export function resolveProjectOrder(
  presentGroups: Iterable<string>,
  savedOrder?: readonly string[]
): string[] {
  const present = new Set<string>(presentGroups);
  const ordered: string[] = [];
  const seen = new Set<string>();

  for (const name of savedOrder ?? []) {
    if (present.has(name) && !seen.has(name)) {
      ordered.push(name);
      seen.add(name);
    }
  }

  const unseen: string[] = [];
  for (const name of present) {
    if (!seen.has(name)) {
      unseen.push(name);
      seen.add(name);
    }
  }
  unseen.sort(compareProjectNamesStable);
  ordered.push(...unseen);
  return ordered;
}

/**
 * Move `groupName` up (`delta = -1`) or down (`delta = 1`) by one visible slot
 * in the persisted project order, preserving non-visible projects cleanly.
 * Returns the updated `projectOrder` array, or `null` if already at the boundary.
 */
export function moveProjectInOrder(
  currentOrder: readonly string[] | undefined,
  visibleGroups: readonly string[],
  groupName: string,
  delta: -1 | 1
): string[] | null {
  const visIdx = visibleGroups.indexOf(groupName);
  if (visIdx === -1) return null;
  const targetVisIdx = visIdx + delta;
  if (targetVisIdx < 0 || targetVisIdx >= visibleGroups.length) return null;

  const targetGroup = visibleGroups[targetVisIdx]!;
  // Start from full persisted order + any newly visible groups in their current display order
  const full: string[] = [];
  const seen = new Set<string>();
  for (const g of currentOrder ?? []) {
    if (g && !seen.has(g)) {
      full.push(g);
      seen.add(g);
    }
  }
  for (const g of visibleGroups) {
    if (g && !seen.has(g)) {
      full.push(g);
      seen.add(g);
    }
  }

  const fromIdx = full.indexOf(groupName);
  if (fromIdx === -1) return null;
  full.splice(fromIdx, 1);

  const targetIdx = full.indexOf(targetGroup);
  if (targetIdx === -1) {
    full.push(groupName);
  } else {
    full.splice(delta < 0 ? targetIdx : targetIdx + 1, 0, groupName);
  }
  return full;
}

/**
 * Build flat or project-grouped sidebar item list.
 * Policy for Grouped mode:
 * - Inter-project order is FIXED / manual (`projectOrder`, unseen projects sorted stably).
 * - Completion/reply recency ONLY reorders sessions *within* each project group.
 */
export function buildSidebarItems(
  sessions: SessionRecord[],
  groupMode: GroupMode,
  collapsedGroups: Set<string>,
  projectOrder?: readonly string[]
): SidebarItem[] {
  if (groupMode === "flat") {
    const sorted = [...sessions].sort(compareSessionsByPriority);
    return sorted.map((session) => ({ kind: "session", session }));
  }

  // Group by folder
  const groups = new Map<string, SessionRecord[]>();
  for (const s of sessions) {
    const key = s.folder || "~";
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(s);
  }

  // Policy: sort sessions *within* each project by new temp + pinned + starred + completion/reply recency
  for (const list of groups.values()) {
    list.sort(compareSessionsByPriority);
  }

  // Policy: project order itself is FIXED / manually ordered, never jumping on reply time
  const orderedGroupNames = resolveProjectOrder(groups.keys(), projectOrder);

  const items: SidebarItem[] = [];
  for (const groupName of orderedGroupNames) {
    const list = groups.get(groupName)!;
    const collapsed = collapsedGroups.has(groupName);
    items.push({
      kind: "group-header",
      groupName,
      groupCount: list.length,
      collapsed,
      groupSessions: list,
    });
    if (!collapsed) {
      for (const session of list) {
        items.push({ kind: "session", session });
      }
    }
  }
  return items;
}

/**
 * Collect distinct workspace directories from trustedWorkspaces + recent sessions
 * for the "New Session (`n`)" directory picker.
 */
export function collectKnownWorkspaces(
  sessions: SessionRecord[],
  agyDataDir = defaultAgyDataDir(),
  homeDir = homedir()
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const add = (dir: string) => {
    if (!dir) return;
    const norm = normalize(dir);
    if (seen.has(norm)) return;
    if (!existsSync(norm)) return;
    seen.add(norm);
    result.push(norm);
  };

  // Current directory first
  add(process.cwd());

  // Recent session directories
  for (const s of sessions) {
    if (s.cwd && !s.cwd.includes("/.gemini/antigravity-cli/worktrees/")) {
      add(s.cwd);
    }
  }

  // Trusted workspaces from AGY settings.json
  const settingsPath = join(agyDataDir, "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        trustedWorkspaces?: string[];
      };
      for (const ws of settings.trustedWorkspaces ?? []) {
        add(ws);
      }
    } catch {
      // ignore
    }
  }

  // Home directory fallback
  add(homeDir);
  return result;
}
