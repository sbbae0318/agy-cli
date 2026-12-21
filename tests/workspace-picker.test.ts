import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadUiState, saveUiState } from "../src/store.ts";
import type { SessionRecord } from "../src/types.ts";
import {
  buildPickerCandidates,
  collectWorkspaceEntries,
  computeTabCompletion,
  deleteLastPathSegment,
  ensureLaunchDirectory,
  expandUserPath,
  formatTildePath,
  isPathLikeQuery,
  recordRecentDir,
} from "../src/workspace-picker.ts";

function makeSession(id: string, cwd: string): SessionRecord {
  return {
    id,
    rawTitle: "demo",
    title: "demo",
    preview: "",
    cwd,
    folder: "demo",
    updatedAtMs: Date.now(),
    lastReplyAtMs: Date.now(),
    lastReadAtMs: Date.now(),
    stepCount: 1,
    pinned: false,
    archived: false,
    starred: false,
    markedUnread: false,
    dbStatus: "",
    notFullyIdle: false,
    activeSubagentCount: 0,
    isInteractive: true,
  };
}

describe("workspace picker — arbitrary path & known projects", () => {
  test("recognizes path-like queries and expands ~, absolute, and relative paths", () => {
    const home = "/home/user";
    const base = "/home/user/projects/api-server";

    expect(isPathLikeQuery("api")).toBe(false);
    expect(isPathLikeQuery("web app")).toBe(false);
    expect(isPathLikeQuery("/tmp")).toBe(true);
    expect(isPathLikeQuery("~")).toBe(true);
    expect(isPathLikeQuery("~/work")).toBe(true);
    expect(isPathLikeQuery(".")).toBe(true);
    expect(isPathLikeQuery("..")).toBe(true);
    expect(isPathLikeQuery("./sub")).toBe(true);
    expect(isPathLikeQuery("foo/bar")).toBe(true);

    expect(expandUserPath("~", base, home)).toBe("/home/user");
    expect(expandUserPath("~/work/app/", base, home)).toBe("/home/user/work/app");
    expect(expandUserPath(".", base, home)).toBe("/home/user/projects/api-server");
    expect(expandUserPath("..", base, home)).toBe("/home/user/projects");
    expect(expandUserPath("../web-app", base, home)).toBe("/home/user/projects/web-app");
    expect(expandUserPath("/tmp/demo/", base, home)).toBe("/tmp/demo");

    expect(formatTildePath("/home/user", home)).toBe("~");
    expect(formatTildePath("/home/user/work", home)).toBe("~/work");
    expect(formatTildePath("/tmp/demo", home)).toBe("/tmp/demo");
  });

  test("prioritizes exact typed parent directory over child known projects", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-picker-"));
    try {
      const homeDir = join(root, "home");
      const projectsDir = join(homeDir, "projects");
      const apiDir = join(projectsDir, "api-server");
      const webDir = join(projectsDir, "web-app");
      const otherDir = join(root, "arbitrary-dir");
      mkdirSync(apiDir, { recursive: true });
      mkdirSync(webDir, { recursive: true });
      mkdirSync(otherDir, { recursive: true });

      const known = collectWorkspaceEntries({
        sessions: [makeSession("s1", apiDir), makeSession("s2", webDir)],
        baseCwd: apiDir,
        homeDir,
        agyDataDir: join(root, "no-agy"),
      });

      // Typing ~/projects (parent of known projects) MUST put ~/projects at index 0 as open-exact!
      const parentRes = buildPickerCandidates({
        query: "~/projects",
        knownWorkspaces: known,
        baseCwd: apiDir,
        homeDir,
      });
      expect(parentRes.isPathMode).toBe(true);
      expect(parentRes.candidates[0]?.kind).toBe("open-exact");
      expect(parentRes.candidates[0]?.path).toBe(projectsDir);
      expect(parentRes.candidates.some((c) => c.path === apiDir)).toBe(true);
      expect(parentRes.candidates.some((c) => c.path === webDir)).toBe(true);

      // Typing completely unrelated arbitrary path (/tmp/.../arbitrary-dir) works directly
      const arbRes = buildPickerCandidates({
        query: otherDir,
        knownWorkspaces: known,
        baseCwd: apiDir,
        homeDir,
      });
      expect(arbRes.candidates[0]?.kind).toBe("open-exact");
      expect(arbRes.candidates[0]?.path).toBe(otherDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("lists filesystem completions and offers mkdir -p for non-existent paths", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-picker-fs-"));
    try {
      const alphaDir = join(root, "alpha-one");
      const alphaTwo = join(root, "alpha-two");
      const hiddenDir = join(root, ".secret-dir");
      const regularFile = join(root, "README.txt");
      mkdirSync(alphaDir);
      mkdirSync(alphaTwo);
      mkdirSync(hiddenDir);
      writeFileSync(regularFile, "hello");

      // Partial prefix lists matching dirs first, then offers create-dir
      const partial = buildPickerCandidates({
        query: join(root, "alp"),
        knownWorkspaces: [],
        baseCwd: root,
        homeDir: root,
      });
      expect(partial.candidates[0]?.kind).toBe("fs-dir");
      expect(partial.candidates[0]?.path).toBe(alphaDir);
      expect(partial.candidates[1]?.path).toBe(alphaTwo);
      expect(partial.candidates.at(-1)?.kind).toBe("create-dir");
      expect(partial.candidates.at(-1)?.path).toBe(join(root, "alp"));

      // Hidden dotfiles stay hidden unless prefix starts with '.'
      const rootBrowse = buildPickerCandidates({
        query: `${root}/`,
        knownWorkspaces: [],
        baseCwd: root,
        homeDir: "/nonexistent-home",
      });
      expect(rootBrowse.candidates.some((c) => c.path === hiddenDir)).toBe(false);

      const dotBrowse = buildPickerCandidates({
        query: join(root, ".sec"),
        knownWorkspaces: [],
        baseCwd: root,
        homeDir: "/nonexistent-home",
      });
      expect(dotBrowse.candidates.some((c) => c.path === hiddenDir)).toBe(true);

      // Brand-new nested directory has create-dir at index 0 and creates cleanly
      const brandNew = join(root, "brand-new", "nested");
      const createRes = buildPickerCandidates({
        query: brandNew,
        knownWorkspaces: [],
        baseCwd: root,
        homeDir: "/nonexistent-home",
      });
      expect(createRes.candidates[0]?.kind).toBe("create-dir");
      expect(createRes.candidates[0]?.path).toBe(brandNew);

      const ensured = ensureLaunchDirectory(brandNew, true);
      expect(ensured.ok).toBe(true);
      if (ensured.ok) {
        expect(ensured.created).toBe(true);
        expect(existsSync(brandNew)).toBe(true);
      }

      // Regular file path never launches as cwd; offers parent dir and blocks mkdir under file
      const fileRes = buildPickerCandidates({
        query: regularFile,
        knownWorkspaces: [],
        baseCwd: root,
        homeDir: "/nonexistent-home",
      });
      expect(fileRes.candidates[0]?.kind).toBe("parent-of-file");
      expect(fileRes.candidates[0]?.path).toBe(root);
      expect(ensureLaunchDirectory(regularFile, true).ok).toBe(false);
      expect(ensureLaunchDirectory(join(regularFile, "child"), true).ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("supports shell-style Tab common prefix, directory drill-down, and Ctrl+W segment deletion", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-picker-tab-"));
    try {
      const homeDir = join(root, "home");
      const projOne = join(homeDir, "project-alpha");
      const projTwo = join(homeDir, "project-beta");
      const subDir = join(projOne, "backend");
      mkdirSync(subDir, { recursive: true });
      mkdirSync(projTwo, { recursive: true });

      // 1. Common prefix completion: ~/pro -> ~/project-
      const partial = buildPickerCandidates({
        query: "~/pro",
        knownWorkspaces: [],
        baseCwd: homeDir,
        homeDir,
      });
      const step1 = computeTabCompletion({
        query: "~/pro",
        candidates: partial.candidates,
        selectedIndex: 0,
        userNavigated: false,
        baseCwd: homeDir,
        homeDir,
      });
      expect(step1).toBe("~/project-");

      // 2. When user navigated to index 1 (project-beta), Tab drills into ~/project-beta/
      const step2 = computeTabCompletion({
        query: "~/project-",
        candidates: partial.candidates,
        selectedIndex: 1,
        userNavigated: true,
        baseCwd: homeDir,
        homeDir,
      });
      expect(step2).toBe("~/project-beta/");

      // 3. Single child auto-drill when query already ends with '/'
      const insideOne = buildPickerCandidates({
        query: "~/project-alpha/",
        knownWorkspaces: [],
        baseCwd: homeDir,
        homeDir,
      });
      const step3 = computeTabCompletion({
        query: "~/project-alpha/",
        candidates: insideOne.candidates,
        selectedIndex: 0,
        userNavigated: false,
        baseCwd: homeDir,
        homeDir,
      });
      expect(step3).toBe("~/project-alpha/backend/");

      // 4. Ctrl+W path segment deletion
      expect(deleteLastPathSegment("~/project-alpha/backend/")).toBe("~/project-alpha/");
      expect(deleteLastPathSegment("~/project-alpha/back")).toBe("~/project-alpha/");
      expect(deleteLastPathSegment("/tmp/demo/")).toBe("/tmp/");
      expect(deleteLastPathSegment("/tmp")).toBe("/");
      expect(deleteLastPathSegment("plain")).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ranks plain-text known workspace filter + baseCwd subdirectories and persists recentDirs", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-picker-recent-"));
    try {
      const homeDir = join(root, "home");
      const apiDir = join(homeDir, "api-server");
      const subExp = join(apiDir, "experiment");
      const customDir = join(root, "custom-sandbox");
      mkdirSync(subExp, { recursive: true });
      mkdirSync(customDir, { recursive: true });

      const recent = recordRecentDir([apiDir], customDir);
      expect(recent).toEqual([customDir, apiDir]);

      // Persist & reload recentDirs in state.json
      const statePath = join(root, "state.json");
      saveUiState(statePath, { sidebarWidth: 52, readTimes: {}, recentDirs: recent });
      expect(loadUiState(statePath).recentDirs).toEqual([customDir, apiDir]);

      const known = collectWorkspaceEntries({
        sessions: [makeSession("s1", apiDir)],
        recentDirs: recent,
        baseCwd: apiDir,
        homeDir,
        agyDataDir: join(root, "no-agy"),
      });
      expect(known.some((k) => k.path === customDir && k.badge === "recent")).toBe(true);

      // Plain text filter discovers direct subdirectory of baseCwd even if not in knownWorkspaces
      const subRes = buildPickerCandidates({
        query: "exper",
        knownWorkspaces: known,
        baseCwd: apiDir,
        homeDir,
      });
      expect(subRes.candidates.some((c) => c.path === subExp && c.badge === "subdir")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
