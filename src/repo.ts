/**
 * Which repository a file belongs to, as one stable key: `owner/name` from
 * the origin remote when there is one, otherwise the repo root path. The
 * main checkout, its worktrees and its subfolders all map to the same key.
 * The idea comes from clancey's canonicalRepo (github.com/divmgl/clancey,
 * MIT); this implementation reads .git directly instead of running git.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { toPosix } from "./paths.js";

export interface RepoInfo {
  /** Folder that holds .git (for a worktree, the worktree folder). */
  root: string;
  /** owner/name from the origin remote, or the root path when there is none. */
  key: string;
}

const cache = new Map<string, RepoInfo | null>();

/** The git repo containing `path`, walking up from the nearest folder that still exists. */
export function findRepo(path: string): RepoInfo | null {
  let dir = dirname(resolve(path));
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  const start = dir;
  if (cache.has(start)) return cache.get(start)!;

  let found: RepoInfo | null = null;
  for (; ; dir = dirname(dir)) {
    const git = join(dir, ".git");
    if (existsSync(git)) {
      const commonDir = gitCommonDir(git);
      found = { root: dir, key: (commonDir && originKey(commonDir)) ?? dir };
      break;
    }
    if (dirname(dir) === dir) break;
  }
  cache.set(start, found);
  return found;
}

/** The shared .git folder. In a worktree `.git` is a file pointing elsewhere. */
function gitCommonDir(git: string): string | null {
  try {
    if (statSync(git).isDirectory()) return git;
    const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"))?.[1]?.trim();
    if (!pointer) return null;
    const worktreeGitDir = isAbsolute(pointer) ? pointer : resolve(dirname(git), pointer);
    const commonFile = join(worktreeGitDir, "commondir");
    if (!existsSync(commonFile)) return worktreeGitDir;
    return resolve(worktreeGitDir, readFileSync(commonFile, "utf8").trim());
  } catch {
    return null;
  }
}

/** owner/name from the origin remote (or the first remote) in .git/config. */
function originKey(commonDir: string): string | null {
  let config: string;
  try {
    config = readFileSync(join(commonDir, "config"), "utf8");
  } catch {
    return null;
  }
  const urls = new Map<string, string>();
  let remote: string | null = null;
  for (const line of config.split("\n")) {
    const section = /^\s*\[remote\s+"([^"]+)"\]/.exec(line);
    if (section) {
      remote = section[1]!;
      continue;
    }
    if (/^\s*\[/.test(line)) remote = null;
    const url = /^\s*url\s*=\s*(\S+)/.exec(line);
    if (remote && url && !urls.has(remote)) urls.set(remote, url[1]!);
  }
  const url = urls.get("origin") ?? [...urls.values()][0];
  return url ? parseRemote(url) : null;
}

/** git@github.com:owner/name.git, https://github.com/owner/name(.git), ssh://... → owner/name */
export function parseRemote(url: string): string | null {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^:/]+(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i.exec(url.trim());
  const path = m?.[1];
  if (!path || !path.includes("/")) return null;
  return path.split("/").slice(-2).join("/");
}

/** `path` relative to `root`, with "/" separators, when it is inside it; otherwise unchanged. */
export function relativeTo(root: string | null, path: string): string {
  if (!root) return path;
  const rel = relative(root, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? toPosix(rel) : path;
}
