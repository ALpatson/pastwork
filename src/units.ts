/**
 * Split a session into work units: one request and the files, packages and
 * commands that came out of it. A session often holds several unrelated
 * tasks, so a new unit starts when the user asks for something new after the
 * agent has already changed files. Replies like "yes", "do it" or "now also
 * ..." continue the current unit, as do answers to questions and rejection
 * reasons. Units that changed no files are dropped: there is nothing to reuse.
 */
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";

import type { ParsedSession, SessionEvent, UserMessage } from "./adapters/types.js";
import { rebuildFiles, type FileState } from "./rebuild.js";

export interface UnitFile extends FileState {
  /** Why the file is listed but its content is not kept, if so. */
  skipped: string | null;
}

export interface WorkUnit {
  sessionId: string;
  agent: ParsedSession["agent"];
  /** 0-based position of the unit in its session. */
  index: number;
  title: string;
  /** The message that started the unit. */
  request: string;
  /** The user's other messages in the unit, in order. */
  followUps: string[];
  /** The assistant's last message in the unit. */
  reply: string;
  /** The assistant's message at the end of each turn, joined: its own account of the work. */
  summaries: string;
  startedAt: string;
  endedAt: string;
  cwd: string | null;
  gitBranch: string | null;
  files: UnitFile[];
  /** package.json as it was before the unit's first change to it, when known. */
  manifestsBefore: Map<string, string | null>;
  commands: { command: string; ok: boolean }[];
}

/** Openings that continue the current task rather than start a new one. */
const FOLLOW_UP =
  /^(?:yes|yeah|yep|yup|ya|ok|okay|k|sure|alright|go ahead|go on|do it|do that|do so|continue|proceed|carry on|keep going|looks good|lgtm|great|good|nice|perfect|cool|thanks|thank you|fix|now|also|and|but|wait|hold on|no|nope|not|don'?t|actually|instead|commit|push|try|retry|run|again|same|undo|revert|that|this|it|still|hmm|what|why|how about|can you also|please also)\b/i;

export function isFollowUp(text: string): boolean {
  return FOLLOW_UP.test(text.trim().replace(/^[^\p{L}\p{N}]+/u, ""));
}

const LOCKFILES = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock",
  "poetry.lock", "uv.lock", "Cargo.lock", "Gemfile.lock", "composer.lock", "go.sum",
]);
export const MAX_FILE_CHARS = 200_000;

/** Folders that hold the agent's own bookkeeping (plans, memory), not project code. */
function agentDirs(): string[] {
  const claude = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  return [claude, join(homedir(), ".codex")].map((d) => d + sep);
}

/** Why a file's content should not be kept, or null to keep it. */
export function skipReason(path: string, content: string | null): string | null {
  const name = basename(path);
  if (name === ".env" || name.startsWith(".env.")) return "env file";
  if (LOCKFILES.has(name)) return "lockfile";
  if (content !== null && content.length > MAX_FILE_CHARS) return "too large";
  if (content !== null && content.includes("\u0000")) return "binary";
  return null;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** First line of the request, at most 80 characters, cut at a word. */
export function titleOf(request: string): string {
  const first = request.split("\n").find((l) => l.trim())?.trim() ?? "(no request)";
  if (first.length <= 80) return first;
  const at = first.lastIndexOf(" ", 79);
  return `${first.slice(0, at > 40 ? at : 79)}…`;
}

/**
 * A request of a few words ("done", "go on") makes a useless title. Then
 * the first sentence of the agent's closing message usually says what was
 * done; fall back to it.
 */
export function unitTitle(request: string, reply: string): string {
  const words = request.trim().split(/\s+/).filter(Boolean).length;
  if (words >= 3 || !reply.trim()) return titleOf(request);
  const firstSentence = reply.trim().split("\n")[0]!.replace(/[*_`#>]/g, "").split(/(?<=[.!?:])\s/)[0]!;
  return titleOf(firstSentence.replace(/[.:]$/, ""));
}

export interface Draft {
  start: UserMessage | null;
  events: SessionEvent[];
  changed: boolean;
}

const changedPaths = (d: Draft) => new Set(d.events.flatMap((e) => (e.kind === "file_change" ? [e.path] : [])));

/**
 * A request that only changes files the previous unit already changed is
 * almost always a refinement of that work ("messages should be at least 10
 * characters"), not new work: a new feature usually touches new files. Fold
 * it, and any talk before it, into that unit; its request becomes a follow-up.
 */
export function mergeRefinements(drafts: Draft[]): Draft[] {
  const out: Draft[] = [];
  let last: Draft | null = null;
  let talk: Draft[] = []; // drafts with no file changes since `last`
  for (const d of drafts) {
    if (!d.changed) {
      talk.push(d);
      continue;
    }
    const lastPaths = last ? changedPaths(last) : null;
    if (last && lastPaths && [...changedPaths(d)].every((p) => lastPaths.has(p))) {
      for (const t of [...talk, d]) last.events.push(...t.events);
    } else {
      out.push(...talk, d);
      last = d;
    }
    talk = [];
  }
  out.push(...talk);
  return out;
}

/**
 * Talk before any file change is planning for the work that follows ("let's
 * plan auth", "use sessions, not JWT"), up to this many user messages. A
 * longer chat that changed nothing is something else, and the next request
 * starts its own unit instead of joining it.
 */
const PLANNING_MESSAGES = 3;
const userMessages = (d: Draft) => d.events.filter((e) => e.kind === "user_message").length;

export function splitUnits(session: ParsedSession): WorkUnit[] {
  const ignored = agentDirs();
  // Windows paths are not case-sensitive.
  const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const isAgentFile = (p: string) => ignored.some((d) => fold(p).startsWith(fold(d)));

  const drafts: Draft[] = [];
  let current: Draft | null = null;
  for (const e of session.events) {
    if (e.kind === "file_change" && isAgentFile(e.path)) continue;
    const startsNew =
      e.kind === "user_message" &&
      (e.source === "typed" || e.source === "queued") &&
      (current === null ||
        current.start === null ||
        (!isFollowUp(e.text) && (current.changed || userMessages(current) >= PLANNING_MESSAGES)));
    if (startsNew) {
      current = { start: e as UserMessage, events: [], changed: false };
      drafts.push(current);
    } else if (current === null) {
      current = { start: null, events: [], changed: false };
      drafts.push(current);
    }
    current.events.push(e);
    if (e.kind === "file_change") current.changed = true;
  }

  // Files are rebuilt over the whole session so far, so an edit in a later
  // unit can build on a file an earlier unit wrote.
  const units: WorkUnit[] = [];
  const history: SessionEvent[] = [];
  for (const draft of mergeRefinements(drafts)) {
    const earlier = draft.changed ? new Map(rebuildFiles(history).map((f) => [f.path, f.content])) : null;
    history.push(...draft.events);
    if (!draft.changed || !earlier) continue;

    const own = rebuildFiles(draft.events);
    const cumulative = new Map(rebuildFiles(history).map((f) => [f.path, f]));
    const files: UnitFile[] = own.map((f) => {
      const total = cumulative.get(f.path)!;
      const content = total.content;
      return { ...f, content, complete: total.complete, skipped: skipReason(f.path, content) };
    });

    const manifestsBefore = new Map<string, string | null>();
    for (const e of draft.events) {
      if (e.kind !== "file_change" || basename(e.path) !== "package.json" || manifestsBefore.has(e.path)) continue;
      // Before the change: its own record of the original, else what earlier
      // units left, else nothing (a new file).
      manifestsBefore.set(e.path, e.before ?? earlier.get(e.path) ?? null);
    }

    const messages = draft.events.filter((e): e is UserMessage => e.kind === "user_message");
    const request = draft.start?.text ?? messages[0]?.text ?? "";
    const replies = draft.events.filter((e) => e.kind === "assistant_text");
    // A turn ends where the user speaks next (or the unit ends); the agent's
    // last text before that is usually its summary of the turn.
    const turnEnds = draft.events.flatMap((e, i) => {
      if (e.kind !== "assistant_text") return [];
      const next = draft.events.slice(i + 1).find((n) => n.kind === "assistant_text" || n.kind === "user_message");
      return next === undefined || next.kind === "user_message" ? [e.text] : [];
    });
    const last = replies.at(-1);
    const reply = last?.kind === "assistant_text" ? last.text : "";
    units.push({
      sessionId: session.sessionId,
      agent: session.agent,
      index: units.length,
      title: unitTitle(request, reply),
      request: cut(request, 4000),
      followUps: messages.filter((m) => m !== draft.start).map((m) => cut(m.text, 1000)),
      reply: cut(reply, 4000),
      summaries: cut(turnEnds.join("\n\n"), 8000),
      startedAt: draft.events[0]!.ts,
      endedAt: draft.events.at(-1)!.ts,
      cwd: draft.start?.cwd ?? session.cwd,
      gitBranch: draft.start?.gitBranch ?? session.gitBranch,
      files,
      manifestsBefore,
      commands: draft.events.flatMap((e) => (e.kind === "command" ? [{ command: e.command, ok: e.ok }] : [])),
    });
  }
  return units;
}
