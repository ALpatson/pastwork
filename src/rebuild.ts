/**
 * Rebuild what each file looked like after a series of agent changes.
 *
 * A change can carry the whole new file (`after`), a diff (`patch`) against
 * the file before it, or a plain text replacement (`replace`). We use them in
 * that order of trust. When none applies cleanly the file is marked
 * incomplete rather than guessed: handing an agent wrong code to reuse is
 * worse than handing it none.
 */
import type { FileChange, Hunk, SessionEvent } from "./adapters/types.js";

export interface FileState {
  path: string;
  /** Final content, or null when it could not be rebuilt. */
  content: string | null;
  /** False when some change in the chain could not be applied. */
  complete: boolean;
  /** The first change created the file. */
  created: boolean;
  /** Number of changes made to the file. */
  changes: number;
  firstTs: string;
  lastTs: string;
  /** Some change was edited by hand by the user before it was accepted. */
  userModified: boolean;
}

const NO_EOL = "\\ No newline at end of file";

/**
 * Apply unified-diff hunks (jsdiff's structuredPatch format, which Claude Code
 * stores) to `original`. Returns null if a context or removed line does not
 * match the original, so a stale or wrong base is never silently patched.
 */
export function applyPatch(original: string, hunks: Hunk[]): string | null {
  const hadEol = original.endsWith("\n");
  const body = original === "" ? [] : (hadEol ? original.slice(0, -1) : original).split("\n");
  const out: string[] = [];
  let pos = 0; // next unconsumed line of body
  let touchesEnd = false;
  let newNoEol = false;

  for (const hunk of hunks) {
    const start = Math.min(Math.max(hunk.oldStart - 1, pos), body.length);
    out.push(...body.slice(pos, start));
    pos = start;

    let lastSide: "old" | "new" | "both" | null = null;
    newNoEol = false;
    for (const line of hunk.lines) {
      if (line === NO_EOL) {
        if (lastSide === "new" || lastSide === "both") newNoEol = true;
        continue;
      }
      const mark = line[0];
      const text = line.slice(1);
      if (mark === " ") {
        if (body[pos] !== text) return null;
        out.push(text);
        pos++;
        lastSide = "both";
      } else if (mark === "-") {
        if (body[pos] !== text) return null;
        pos++;
        lastSide = "old";
      } else if (mark === "+") {
        out.push(text);
        lastSide = "new";
      } else {
        return null; // not a diff line
      }
    }
    touchesEnd = pos >= body.length;
  }

  out.push(...body.slice(pos));
  if (hunks.length === 0) return original;
  const eol = touchesEnd ? !newNoEol : hadEol;
  if (out.length === 0) return "";
  return out.join("\n") + (eol ? "\n" : "");
}

/** Apply an Edit-style replacement. Null if the old text is not in the file. */
export function applyReplace(text: string, r: NonNullable<FileChange["replace"]>): string | null {
  if (r.oldString === "") return null;
  const at = text.indexOf(r.oldString);
  if (at < 0) return null;
  if (r.replaceAll) return text.split(r.oldString).join(r.newString);
  return text.slice(0, at) + r.newString + text.slice(at + r.oldString.length);
}

/** The file's content after `change`, given what we know it was before. */
function nextContent(current: string | null, change: FileChange): string | null {
  if (change.after !== null) return change.after;
  const base = change.before ?? current;
  if (base === null) return null;
  if (change.patch) {
    const patched = applyPatch(base, change.patch);
    if (patched !== null) return patched;
    // git can hand back a file with LF endings that is CRLF on disk (Windows,
    // core.autocrlf), while the diff was taken from the CRLF file.
    const crlf = change.patch.some((h) => h.lines.some((l) => l.endsWith("\r")));
    if (crlf && !base.includes("\r\n")) {
      const again = applyPatch(base.replace(/\n/g, "\r\n"), change.patch);
      if (again !== null) return again;
    }
  }
  if (change.replace) {
    const replaced = applyReplace(base, change.replace);
    if (replaced !== null || !base.includes("\r\n")) return replaced;
    // The replacement's text has LF endings and the file CRLF.
    const toCrlf = (t: string) => t.replace(/\r?\n/g, "\r\n");
    return applyReplace(base, { ...change.replace, oldString: toCrlf(change.replace.oldString), newString: toCrlf(change.replace.newString) });
  }
  return null;
}

/** Final state of every file the events changed, sorted by path. */
export function rebuildFiles(events: SessionEvent[]): FileState[] {
  const files = new Map<string, FileState>();
  for (const e of events) {
    if (e.kind !== "file_change") continue;
    // A rename carries the old file's state over to the new path.
    const moved = e.movedFrom !== undefined && e.movedFrom !== e.path ? files.get(e.movedFrom) : undefined;
    if (moved) {
      files.delete(e.movedFrom!);
      files.set(e.path, { ...moved, path: e.path });
    }
    const prev = files.get(e.path);
    const content = nextContent(prev ? prev.content : null, e);
    if (!prev) {
      files.set(e.path, {
        path: e.path,
        content,
        complete: content !== null,
        created: e.before === null && e.after !== null,
        changes: 1,
        firstTs: e.ts,
        lastTs: e.ts,
        userModified: e.userModified,
      });
      continue;
    }
    // A change that carries the whole file (after) or the whole original
    // (before) makes the file known again even after a step that failed.
    prev.complete = content !== null && (prev.complete || e.after !== null || e.before !== null);
    prev.content = content;
    prev.changes++;
    prev.lastTs = e.ts;
    prev.userModified ||= e.userModified;
  }
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}
