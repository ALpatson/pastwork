/**
 * The common shape every agent adapter produces. An adapter reads one agent's
 * log format and turns it into a flat, time-ordered list of events; everything
 * after that (rebuilding files, grouping into work units, indexing) works on
 * these events only and never sees the agent's raw format.
 */

export type AgentName = "claude-code" | "codex";

/** One hunk of a unified diff, as Claude Code stores it in `structuredPatch`. */
export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Each line starts with " " (context), "-" (removed) or "+" (added). */
  lines: string[];
}

interface EventBase {
  /** Unique id of the log line the event came from. */
  uuid: string;
  /** ISO timestamp. */
  ts: string;
  /** True when a subagent did it; it still belongs to the parent session. */
  sidechain: boolean;
}

/**
 * Something the user wrote. Injected context is not included.
 * - typed: a normal message
 * - queued: a message sent while the agent was still working
 * - answer: answers to a question the agent asked (as "question: answer" lines)
 * - rejection: the reason the user gave when turning down a tool call
 */
export interface UserMessage extends EventBase {
  kind: "user_message";
  source: "typed" | "queued" | "answer" | "rejection";
  text: string;
  cwd: string | null;
  gitBranch: string | null;
}

/** Text the assistant showed the user (not thinking, not tool calls). */
export interface AssistantText extends EventBase {
  kind: "assistant_text";
  text: string;
}

/** A file change that the agent made and that succeeded. */
export interface FileChange extends EventBase {
  kind: "file_change";
  /** Tool that made it, such as Write or Edit. */
  tool: string;
  /** Absolute path of the file. */
  path: string;
  /** The file before the change; null when the file was new or unknown. */
  before: string | null;
  /** The whole file after the change, when the log has it directly. */
  after: string | null;
  /** The change as diff hunks, when the log has them. */
  patch: Hunk[] | null;
  /** The edit as a text replacement, the fallback when there is no patch. */
  replace: { oldString: string; newString: string; replaceAll: boolean } | null;
  /** The user changed the proposed edit by hand before accepting it. */
  userModified: boolean;
  /** The file was renamed from this path by the change. */
  movedFrom?: string;
}

/** A shell command the agent ran. */
export interface Command extends EventBase {
  kind: "command";
  command: string;
  ok: boolean;
}

export type SessionEvent = UserMessage | AssistantText | FileChange | Command;

export interface ParsedSession {
  agent: AgentName;
  sessionId: string;
  /** Log files the session was read from (main file plus subagent files). */
  sourceFiles: string[];
  /** Working directory at the first user message, if known. */
  cwd: string | null;
  gitBranch: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** Ordered by timestamp. */
  events: SessionEvent[];
}

export interface Adapter {
  agent: AgentName;
  /** Every session the agent has stored on this machine, as groups of log files. */
  discover(): SessionFiles[];
  parse(files: SessionFiles): ParsedSession;
  /** The session's id, known without parsing (from the file name). */
  sessionIdOf(files: SessionFiles): string;
}

export interface SessionFiles {
  /** The main log file of the session. */
  main: string;
  /** Logs of subagents the session started. */
  subagents: string[];
}
