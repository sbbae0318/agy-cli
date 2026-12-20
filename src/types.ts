export type PtyRunState =
  | "detached"
  | "starting"
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "error"
  | "exited";

export interface SessionRecord {
  /** Conversation UUID */
  id: string;
  /** Raw stored title from annotations or summary */
  rawTitle: string;
  /** Clean title with redundant `<folder><braille> | ` prefix stripped for two-column rendering */
  title: string;
  /** Preview / first prompt snippet */
  preview: string;
  /** Resolved working directory path (absolute), or "" if unknown */
  cwd: string;
  /** Display folder label (e.g. "api-server", "~", "web-app") */
  folder: string;
  /** Last modified timestamp from AGY DB (ms since epoch) */
  updatedAtMs: number;
  /** Last assistant/agent reply timestamp (ms since epoch; from transcript PLANNER_RESPONSE, fallback updatedAtMs) */
  lastReplyAtMs: number;
  /** Last time the user viewed/checked this session (ms since epoch; 0 if never recorded) */
  lastReadAtMs: number;
  /** Step count from SQLite (for metadata/filtering, never shown as noisy column) */
  stepCount: number;
  /** Whether conversation is pinned in annotations */
  pinned: boolean;
  /** Whether conversation is archived in annotations */
  archived: boolean;
  /** Whether conversation is starred in annotations */
  starred: boolean;
  /** Whether conversation is marked unread in annotations */
  markedUnread: boolean;
  /** AGY DB status string (e.g. CASCADE_RUN_STATUS_RUNNING / CASCADE_RUN_STATUS_IDLE) */
  dbStatus: string;
  /** Whether DB reports not_fully_idle */
  notFullyIdle: boolean;
  /** Whether this is an interactive top-level conversation (vs subagent/workflow) */
  isInteractive: boolean;
  /** Whether this is a locally spawned brand-new PTY session not yet matched to an ID */
  isNewTemp?: boolean;
}

export type FocusTarget = "sidebar" | "pty" | "filter" | "new-session";

export type LayoutMode = "split" | "list-only" | "pty-only";

export type GroupMode = "flat" | "grouped";

export interface SidebarItem {
  kind: "group-header" | "session";
  /** For group-header */
  groupName?: string;
  groupCount?: number;
  collapsed?: boolean;
  /** For session */
  session?: SessionRecord;
}

export const DEFAULT_SIDEBAR_WIDTH = 52;

export interface AppOptions {
  agyDataDir: string;
  cwdMapPath: string;
  statePath: string;
  agyBin: string;
  agyArgs: string[];
  groupMode: GroupMode;
  sidebarWidth: number;
  showAll: boolean;
  pollIntervalMs: number;
  openPrefix?: string;
  listOnly?: boolean;
  jsonOnly?: boolean;
}
