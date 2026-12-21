import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { defaultAgyDataDir, folderLabel } from "./store.ts";
import type { SessionRecord } from "./types.ts";

export type PickerCandidateKind =
  | "open-exact"
  | "create-dir"
  | "fs-dir"
  | "known"
  | "parent-of-file";

export interface PickerCandidate {
  /** Normalized absolute directory path */
  path: string;
  /** Tilde-shortened display path (e.g. ~/project/app) */
  displayPath: string;
  /** Concise label shown in left column */
  label: string;
  /** Semantic candidate type */
  kind: PickerCandidateKind;
  /** Short badge shown on the right */
  badge: string;
}

export interface KnownWorkspaceEntry {
  path: string;
  badge: string;
  sessionCount: number;
}

export interface PickerResult {
  candidates: PickerCandidate[];
  statusHint: string;
  isPathMode: boolean;
  typedResolvedPath: string;
}

export type PathKind = "dir" | "file" | "missing";

export function safePathKind(absPath: string): PathKind {
  try {
    const st = statSync(absPath);
    return st.isDirectory() ? "dir" : "file";
  } catch {
    return "missing";
  }
}

export function normalizeDirPath(p: string): string {
  const norm = normalize(p);
  if (norm.length > 1 && norm.endsWith("/")) {
    return norm.slice(0, -1);
  }
  return norm;
}

export function formatTildePath(absPath: string, homeDir = homedir()): string {
  const norm = normalizeDirPath(absPath);
  const normHome = normalizeDirPath(homeDir);
  if (norm === normHome) return "~";
  if (norm.startsWith(normHome + "/")) {
    return "~/" + norm.slice(normHome.length + 1);
  }
  return norm;
}

export function isPathLikeQuery(raw: string): boolean {
  const q = raw.trim();
  if (!q) return false;
  return (
    q.startsWith("/") ||
    q === "~" ||
    q.startsWith("~/") ||
    q === "." ||
    q === ".." ||
    q.startsWith("./") ||
    q.startsWith("../") ||
    q.includes("/")
  );
}

export function expandUserPath(
  raw: string,
  baseCwd = process.cwd(),
  homeDir = homedir()
): string {
  const trimmed = raw.trim();
  if (!trimmed) return normalizeDirPath(baseCwd);
  if (trimmed === "~") return normalizeDirPath(homeDir);
  if (trimmed.startsWith("~/")) {
    return normalizeDirPath(resolve(homeDir, trimmed.slice(2)));
  }
  if (isAbsolute(trimmed)) {
    return normalizeDirPath(resolve(trimmed));
  }
  return normalizeDirPath(resolve(baseCwd, trimmed));
}

/**
 * Verify whether a non-existent path can be created with `mkdir -p`
 * (its nearest existing ancestor must be a directory, not a regular file).
 */
export function canCreateDirectoryAt(absPath: string): boolean {
  const norm = normalizeDirPath(absPath);
  if (!norm || norm === "/") return false;
  let cur = dirname(norm);
  let prev = norm;
  while (cur !== prev) {
    const k = safePathKind(cur);
    if (k === "dir") return true;
    if (k === "file") return false;
    prev = cur;
    cur = dirname(cur);
  }
  return safePathKind(cur) === "dir";
}

function listSubdirectories(
  dirPath: string,
  filter = "",
  includeHidden = false,
  limit = 80
): string[] {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const lowerFilter = filter.toLowerCase();
  const exactPrefix: string[] = [];
  const ciPrefix: string[] = [];
  const ciSubstr: string[] = [];

  for (const entry of entries) {
    const name = entry.name;
    if (name === "." || name === "..") continue;
    if (!includeHidden && name.startsWith(".")) continue;

    const full = join(dirPath, name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      isDir = safePathKind(full) === "dir";
    }
    if (!isDir) continue;

    if (!filter) {
      exactPrefix.push(full);
    } else if (name.startsWith(filter)) {
      exactPrefix.push(full);
    } else if (name.toLowerCase().startsWith(lowerFilter)) {
      ciPrefix.push(full);
    } else if (name.toLowerCase().includes(lowerFilter)) {
      ciSubstr.push(full);
    }
  }

  const byName = (a: string, b: string) =>
    basename(a).localeCompare(basename(b), undefined, { sensitivity: "base" });

  exactPrefix.sort(byName);
  ciPrefix.sort(byName);
  ciSubstr.sort(byName);

  return [...exactPrefix, ...ciPrefix, ...ciSubstr].slice(0, limit);
}

/**
 * Collect deduplicated known workspaces prioritized by relevance:
 * selected session cwd -> current process cwd -> recent custom dirs ->
 * recent AGY session dirs -> trustedWorkspaces -> homeDir.
 */
export function collectWorkspaceEntries(opts: {
  sessions: SessionRecord[];
  recentDirs?: string[];
  selectedSessionCwd?: string;
  baseCwd?: string;
  agyDataDir?: string;
  homeDir?: string;
}): KnownWorkspaceEntry[] {
  const homeDir = opts.homeDir ?? homedir();
  const baseCwd = opts.baseCwd ?? process.cwd();
  const agyDataDir = opts.agyDataDir ?? defaultAgyDataDir(homeDir);

  // Count sessions per normalized directory
  const sessionCounts = new Map<string, number>();
  for (const s of opts.sessions) {
    if (!s.cwd || s.cwd.includes("/.gemini/antigravity-cli/worktrees/")) continue;
    const norm = normalizeDirPath(s.cwd);
    sessionCounts.set(norm, (sessionCounts.get(norm) ?? 0) + 1);
  }

  const seen = new Set<string>();
  const entries: KnownWorkspaceEntry[] = [];
  const add = (dir: string, badge: string) => {
    if (!dir) return;
    const norm = normalizeDirPath(dir);
    if (seen.has(norm)) return;
    if (safePathKind(norm) !== "dir") return;
    seen.add(norm);
    entries.push({
      path: norm,
      badge,
      sessionCount: sessionCounts.get(norm) ?? 0,
    });
  };

  // 1. Currently selected session's workspace (if distinct & valid)
  if (opts.selectedSessionCwd) {
    const selNorm = normalizeDirPath(opts.selectedSessionCwd);
    const cwdNorm = normalizeDirPath(baseCwd);
    add(selNorm, selNorm === cwdNorm ? "cwd" : "selected");
  }

  // 2. Current working directory
  add(baseCwd, "cwd");

  // 3. Recently launched custom directories (from state.json)
  for (const dir of opts.recentDirs ?? []) {
    add(dir, "recent");
  }

  // 4. Directories from existing AGY sessions (in recency order)
  for (const s of opts.sessions) {
    if (s.cwd && !s.cwd.includes("/.gemini/antigravity-cli/worktrees/")) {
      add(s.cwd, "project");
    }
  }

  // 5. Trusted workspaces from AGY settings.json
  const settingsPath = join(agyDataDir, "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        trustedWorkspaces?: string[];
      };
      for (const ws of settings.trustedWorkspaces ?? []) {
        add(ws, "trusted");
      }
    } catch {
      // ignore malformed settings
    }
  }

  // 6. Home directory fallback
  add(homeDir, "home");

  return entries;
}

/**
 * Build interactive candidate list for the New Session launcher.
 * Supports both fuzzy filtering known projects AND navigating/creating any arbitrary path.
 */
export function buildPickerCandidates(opts: {
  query: string;
  knownWorkspaces: KnownWorkspaceEntry[];
  baseCwd?: string;
  homeDir?: string;
}): PickerResult {
  const homeDir = opts.homeDir ?? homedir();
  const baseCwd = opts.baseCwd ?? process.cwd();
  const trimmed = opts.query.trim();

  const knownByPath = new Map<string, KnownWorkspaceEntry>();
  for (const entry of opts.knownWorkspaces) {
    knownByPath.set(normalizeDirPath(entry.path), entry);
  }

  const toKnownCandidate = (entry: KnownWorkspaceEntry): PickerCandidate => ({
    path: entry.path,
    displayPath: formatTildePath(entry.path, homeDir),
    label: folderLabel(entry.path, homeDir),
    kind: "known",
    badge:
      entry.sessionCount > 0 && entry.badge === "project"
        ? `${entry.sessionCount}s`
        : entry.badge,
  });

  // 1. Empty query: show all known workspaces
  if (!trimmed) {
    return {
      candidates: opts.knownWorkspaces.map(toKnownCandidate),
      statusHint: `Base: ${formatTildePath(baseCwd, homeDir)}  (type filter or any path: /..., ~/..., ./...)`,
      isPathMode: false,
      typedResolvedPath: normalizeDirPath(baseCwd),
    };
  }

  // 2. Path-like query: live filesystem browser + exact open + mkdir option
  if (isPathLikeQuery(trimmed)) {
    const resolved = expandUserPath(trimmed, baseCwd, homeDir);
    const kind = safePathKind(resolved);
    const hasTrailingSlash = trimmed.endsWith("/") && trimmed !== "/";
    const candidates: PickerCandidate[] = [];
    const seen = new Set<string>();

    const pushUnique = (cand: PickerCandidate) => {
      const key = `${cand.kind}:${cand.path}`;
      if (seen.has(key) || (cand.kind !== "open-exact" && seen.has(`dir:${cand.path}`))) {
        return;
      }
      seen.add(key);
      if (cand.kind === "fs-dir" || cand.kind === "known") {
        seen.add(`dir:${cand.path}`);
      }
      candidates.push(cand);
    };

    if (kind === "dir") {
      // Exact existing directory is ALWAYS Row 0 so Enter starts right here!
      const display = formatTildePath(resolved, homeDir);
      pushUnique({
        path: resolved,
        displayPath: display,
        label: "★ Start here",
        kind: "open-exact",
        badge: "open",
      });
      seen.add(`dir:${resolved}`);

      // If no trailing slash (e.g. "~/project"), also show matching sibling dirs (e.g. "~/project-2")
      const isSpecialBase =
        hasTrailingSlash ||
        trimmed === "/" ||
        trimmed === "~" ||
        trimmed === "." ||
        trimmed === "..";

      if (!isSpecialBase) {
        const parentDir = dirname(resolved);
        const leaf = basename(resolved);
        if (parentDir !== resolved) {
          for (const sib of listSubdirectories(parentDir, leaf, leaf.startsWith("."))) {
            if (normalizeDirPath(sib) === resolved) continue;
            pushUnique({
              path: sib,
              displayPath: formatTildePath(sib, homeDir),
              label: `${basename(sib)}/`,
              kind: "fs-dir",
              badge: knownByPath.get(normalizeDirPath(sib))?.badge ?? "dir",
            });
          }
        }
      }

      // Show subdirectories of `resolved` so user can pick or Tab-drill further
      for (const child of listSubdirectories(resolved, "", false)) {
        pushUnique({
          path: child,
          displayPath: formatTildePath(child, homeDir),
          label: `${basename(child)}/`,
          kind: "fs-dir",
          badge: knownByPath.get(normalizeDirPath(child))?.badge ?? "dir",
        });
      }

      return {
        candidates,
        statusHint: `Existing directory — Enter to start here, or ↓/Tab into a subfolder`,
        isPathMode: true,
        typedResolvedPath: resolved,
      };
    }

    if (kind === "file") {
      const parentDir = dirname(resolved);
      if (safePathKind(parentDir) === "dir") {
        pushUnique({
          path: parentDir,
          displayPath: formatTildePath(parentDir, homeDir),
          label: `Parent: ${folderLabel(parentDir, homeDir)}`,
          kind: "parent-of-file",
          badge: "parent",
        });
      }
      return {
        candidates,
        statusHint: `Path is a file (not a directory) — Enter to open its parent directory`,
        isPathMode: true,
        typedResolvedPath: resolved,
      };
    }

    // Missing path: list matching directories in parentDir, matching known workspaces, and mkdir option
    const parentDir = dirname(resolved);
    const leaf = basename(resolved);
    const includeHidden = leaf.startsWith(".");

    if (safePathKind(parentDir) === "dir") {
      for (const match of listSubdirectories(parentDir, leaf, includeHidden)) {
        const normMatch = normalizeDirPath(match);
        pushUnique({
          path: normMatch,
          displayPath: formatTildePath(normMatch, homeDir),
          label: `${basename(normMatch)}/`,
          kind: "fs-dir",
          badge: knownByPath.get(normMatch)?.badge ?? "dir",
        });
      }
    }

    // Also include known workspaces matching the typed path prefix/substring
    const lowerResolved = resolved.toLowerCase();
    for (const entry of opts.knownWorkspaces) {
      if (entry.path.toLowerCase().includes(lowerResolved)) {
        pushUnique(toKnownCandidate(entry));
      }
    }

    const canCreate = canCreateDirectoryAt(resolved);
    if (canCreate) {
      pushUnique({
        path: resolved,
        displayPath: formatTildePath(resolved, homeDir),
        label: "+ Create & start",
        kind: "create-dir",
        badge: "mkdir",
      });
    }

    const statusHint =
      candidates.length > 0 && candidates[0]!.kind !== "create-dir"
        ? `Tab to complete · Enter to open match · select [+ Create] to mkdir`
        : canCreate
          ? `Directory does not exist — Enter to create (mkdir -p) & start session`
          : `Invalid directory path (an ancestor is a file)`;

    return {
      candidates,
      statusHint,
      isPathMode: true,
      typedResolvedPath: resolved,
    };
  }

  // 3. Plain text filter: rank known workspaces + matching direct subdirectories of baseCwd
  const qLower = trimmed.toLowerCase();
  const terms = qLower.split(/\s+/).filter(Boolean);

  const scored: Array<{ score: number; cand: PickerCandidate }> = [];
  const seenPaths = new Set<string>();

  for (let i = 0; i < opts.knownWorkspaces.length; i++) {
    const entry = opts.knownWorkspaces[i]!;
    const lbl = folderLabel(entry.path, homeDir).toLowerCase();
    const display = formatTildePath(entry.path, homeDir).toLowerCase();
    const full = entry.path.toLowerCase();
    const hay = `${lbl} ${display} ${full}`;
    if (!terms.every((t) => hay.includes(t))) continue;

    let score = 100 + i;
    if (lbl === qLower) score = 0;
    else if (lbl.startsWith(qLower)) score = 10 + i * 0.01;
    else if (lbl.includes(qLower)) score = 30 + i * 0.01;
    else score = 60 + i * 0.01;

    seenPaths.add(entry.path);
    scored.push({ score, cand: toKnownCandidate(entry) });
  }

  scored.sort((a, b) => a.score - b.score);
  const candidates = scored.map((s) => s.cand);

  // Also include matching subdirectories of baseCwd not already in knownWorkspaces
  if (!trimmed.includes(" ") && safePathKind(baseCwd) === "dir") {
    for (const sub of listSubdirectories(baseCwd, trimmed, trimmed.startsWith("."), 20)) {
      const normSub = normalizeDirPath(sub);
      if (seenPaths.has(normSub)) continue;
      seenPaths.add(normSub);
      candidates.push({
        path: normSub,
        displayPath: formatTildePath(normSub, homeDir),
        label: `${basename(normSub)}/`,
        kind: "fs-dir",
        badge: "subdir",
      });
    }
  }

  const statusHint =
    candidates.length > 0
      ? `${candidates.length} match${candidates.length === 1 ? "" : "es"} — Enter to start, Tab to browse subfolders`
      : `No known match — type /path, ~/path, or ./${trimmed} to open or create any directory`;

  return {
    candidates,
    statusHint,
    isPathMode: false,
    typedResolvedPath: expandUserPath(trimmed, baseCwd, homeDir),
  };
}

function longestCommonPrefix(strings: string[]): string {
  if (strings.length === 0) return "";
  let prefix = strings[0]!;
  for (let i = 1; i < strings.length; i++) {
    const s = strings[i]!;
    let j = 0;
    while (j < prefix.length && j < s.length && prefix[j] === s[j]) {
      j++;
    }
    prefix = prefix.slice(0, j);
    if (!prefix) break;
  }
  return prefix;
}

/**
 * Shell-style Tab completion for the New Session path input.
 * - If user has not manually moved selection and multiple fs-dir candidates share
 *   a longer common prefix than the current input, completes to the common prefix.
 * - Otherwise completes to the highlighted existing directory with a trailing `/`
 *   so the user can immediately browse its subdirectories.
 */
export function computeTabCompletion(opts: {
  query: string;
  candidates: PickerCandidate[];
  selectedIndex: number;
  userNavigated: boolean;
  baseCwd?: string;
  homeDir?: string;
}): string | null {
  const homeDir = opts.homeDir ?? homedir();
  const baseCwd = opts.baseCwd ?? process.cwd();
  const { query, candidates, selectedIndex, userNavigated } = opts;

  if (candidates.length === 0) return null;

  const trimmed = query.trim();

  // Common-prefix completion when typing a non-exact path prefix without manual arrow navigation
  if (!userNavigated && isPathLikeQuery(trimmed)) {
    const resolved = expandUserPath(trimmed, baseCwd, homeDir);
    if (safePathKind(resolved) === "missing") {
      const dirMatches = candidates
        .filter((c) => c.kind === "fs-dir")
        .map((c) => c.path);
      if (dirMatches.length > 1) {
        const lcp = longestCommonPrefix(dirMatches);
        if (lcp.length > resolved.length) {
          return formatTildePath(lcp, homeDir);
        }
      }
    }
  }

  // Otherwise drill into the currently selected existing directory
  const selected = candidates[selectedIndex];
  if (!selected || selected.kind === "create-dir") return null;

  const formatTarget = (absPath: string): string => {
    const display = formatTildePath(absPath, homeDir);
    if (display === "/") return "/";
    return display.endsWith("/") ? display : `${display}/`;
  };

  const target = formatTarget(selected.path);
  if (target === trimmed && selected.kind === "open-exact") {
    const fsChildren = candidates.filter((c) => c.kind === "fs-dir");
    if (fsChildren.length === 1) {
      return formatTarget(fsChildren[0]!.path);
    }
    return null;
  }
  return target;
}

/**
 * Delete the trailing path segment (for Ctrl+W / Alt+Backspace in path input).
 */
export function deleteLastPathSegment(query: string): string {
  if (!query) return "";
  let s = query;
  // Strip trailing spaces
  s = s.replace(/\s+$/, "");
  if (!s) return "";
  if (s === "/") return "";
  // Strip trailing slash so we remove the folder name before it
  if (s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  const slashIdx = s.lastIndexOf("/");
  if (slashIdx === -1) return "";
  if (slashIdx === 0) return "/";
  return s.slice(0, slashIdx + 1);
}

/**
 * Ensure directory exists (creating recursively when `allowCreate` is true).
 */
export function ensureLaunchDirectory(
  absPath: string,
  allowCreate: boolean
): { ok: true; path: string; created: boolean } | { ok: false; error: string } {
  const norm = normalizeDirPath(absPath);
  const kind = safePathKind(norm);
  if (kind === "dir") {
    return { ok: true, path: norm, created: false };
  }
  if (kind === "file") {
    return { ok: false, error: `Not a directory: ${norm}` };
  }
  if (!allowCreate) {
    return { ok: false, error: `Directory not found: ${norm}` };
  }
  if (!canCreateDirectoryAt(norm)) {
    return { ok: false, error: `Cannot create directory: ${norm}` };
  }
  try {
    mkdirSync(norm, { recursive: true });
    return { ok: true, path: norm, created: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `mkdir failed: ${msg}` };
  }
}

/**
 * Update MRU list of custom recently launched directories (deduplicated, capped).
 */
export function recordRecentDir(
  recentDirs: string[] | undefined,
  dir: string,
  maxEntries = 20
): string[] {
  const norm = normalizeDirPath(dir);
  const next = [norm];
  for (const existing of recentDirs ?? []) {
    const eNorm = normalizeDirPath(existing);
    if (eNorm && eNorm !== norm) {
      next.push(eNorm);
    }
    if (next.length >= maxEntries) break;
  }
  return next;
}
