export type PtyRunState =
  | "detached"
  | "starting"
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "error"
  | "exited";

export type BlockedKind = "" | "question" | "permission" | "auth" | "other";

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
  /** Whether DB reports not_fully_idle (e.g. active turn, subagent, or background task) */
  notFullyIdle: boolean;
  /** Number of currently running/active descendant subagents under this session */
  activeSubagentCount: number;
  /** Number of active waiting steps (own + non-killed descendant subagents) from DB raw_summary */
  waitingStepCount?: number;
  /** Classified reason why the session is waiting for user input */
  waitingKind?: BlockedKind;
  /** Number of non-killed descendant subagents currently waiting on user input/approval */
  waitingSubagentCount?: number;
  /** Whether this is an interactive top-level conversation (vs subagent/workflow) */
  isInteractive: boolean;
  /** Whether this is a locally spawned brand-new PTY session not yet matched to an ID */
  isNewTemp?: boolean;
}

export type FocusTarget = "sidebar" | "pty" | "filter" | "new-session" | "help";

export type LayoutMode = "split" | "list-only" | "pty-only";

export type ViewMode = "split" | "fullscreen";

export type GroupMode = "flat" | "grouped";

export interface SidebarItem {
  kind: "group-header" | "session";
  /** For group-header */
  groupName?: string;
  groupCount?: number;
  collapsed?: boolean;
  groupSessions?: SessionRecord[];
  /** For session */
  session?: SessionRecord;
}

export interface PtyRenderView {
  key: string;
  cwd: string;
  runState: PtyRunState;
  blockedKind?: BlockedKind;
  liveTitle: string;
  unread: boolean;
  cursorVisible: boolean;
  scrollOffset: number;
  exitCode: number | null;
  hasOsc7501?: boolean;
  osc7501UpdatedAtMs?: number;
  osc7501ClearedBlockedAtMs?: number;
  bridgeConfirmedIdle?: boolean;
  bridgeUpdatedAtMs?: number;
  /** Latest context window utilization percentage (0..100) from agy-statusline bridge */
  contextPct?: number | null;
  /** True when contextPct is a post-/compact estimate (~N%) */
  contextEstimated?: boolean;
  isRunning(): boolean;
  getCursorPosition(): { x: number; y: number };
  getMouseTrackingMode(): string;
  isBracketedPasteMode(): boolean;
  renderRow(rowIndex: number, width: number): string;
}

export const DEFAULT_SIDEBAR_WIDTH = 52;
export const DEFAULT_WEB_PORT = 4567;
export const NARROW_BREAKPOINT_COLS = 100;
export const PORTRAIT_MAX_COLS = 116;
export const MIN_SPLIT_COLS = 60;

export interface AppOptions {
  agyDataDir: string;
  cwdMapPath: string;
  statePath: string;
  socketPath: string;
  agyBin: string;
  agyArgs: string[];
  groupMode: GroupMode;
  viewMode?: ViewMode;
  viewModeExplicit?: boolean;
  sidebarWidth: number;
  showAll: boolean;
  showArchived?: boolean;
  showStarredOnly?: boolean;
  pollIntervalMs: number;
  openPrefix?: string;
  newSessionDir?: string;
  listOnly?: boolean;
  jsonOnly?: boolean;
  noDaemon?: boolean;
  runDaemon?: boolean;
  killDaemon?: boolean;
  statusOnly?: boolean;
  webEnabled?: boolean;
  webOnly?: boolean;
  webHost?: string;
  webPort?: number;
  webToken?: string;
  webNoAuth?: boolean;
}
