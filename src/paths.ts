/**
 * Path helpers that behave the same on Windows, macOS and Linux. Paths are
 * compared with path.relative instead of string prefixes with "/", and paths
 * pastwork stores relative to a repo use "/" everywhere, as git does.
 */
import path from "node:path";

type PathModule = typeof path.posix;

/** `p` with "/" as the separator. */
export const toPosix = (p: string): string => p.replace(/\\/g, "/");

/** Whether `child` is inside the folder `parent` (not equal to it). */
export function isInside(parent: string, child: string, p: PathModule = path): boolean {
  const rel = p.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !p.isAbsolute(rel);
}

/** Deepest folder holding all `paths`, or null for none. */
export function commonFolder(paths: string[], p: PathModule = path): string | null {
  if (paths.length === 0) return null;
  let common = p.dirname(paths[0]!);
  for (const f of paths) {
    while (p.dirname(common) !== common && !isInside(common, f, p)) common = p.dirname(common);
  }
  return common;
}
