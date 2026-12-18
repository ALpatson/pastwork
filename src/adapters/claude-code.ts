/**
 * Adapter for Claude Code session logs.
 *
 * Layout on disk (checked against Claude Code 2.1.351):
 *   ~/.claude/projects/<project-slug>/<session-id>.jsonl            main session
 *   ~/.claude/projects/<project-slug>/<session-id>/subagents/*.jsonl subagent sessions
 *
 * Each line is one JSON object. The ones that matter here have type "user" or
 * "assistant" and carry uuid, timestamp, sessionId, cwd, gitBranch and
 * isSidechain. Assistant lines hold tool_use blocks; the matching tool_result
 * comes on a later user line, together with a `toolUseResult` object. For
 * Write and Edit that object holds filePath, originalFile, structuredPatch,
 * userModified and (for Write) the full new content. A rejected or failed
 * call has `is_error: true` on its tool_result block.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { bufferLines } from "./lines.js";
import type {
  Adapter,
  FileChange,
  Hunk,
  ParsedSession,
  SessionEvent,
  SessionFiles,
} from "./types.js";

/** Tools whose successful result means a file on disk changed. */
const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);
/** Tools that run shell commands. */
const SHELL_TOOLS = new Set(["Bash"]);

/** Context Claude Code or the IDE adds to a user message; not typed by the user. */
const INJECTED_TAGS =
  /<(system-reminder|ide_[a-z_]+|local-command-[a-z]+|command-[a-z]+|user-prompt-submit-hook)>[\s\S]*?<\/\1>/g;
/** User lines that are notices, not requests. */
const NOT_A_REQUEST = /^\[Request interrupted by user/;
/** What Claude Code puts before the reason a user gives for rejecting a tool call. */
const REJECTION_REASON = "The user provided the following reason for the rejection:";

/** The user's own words in a tool result: answers to questions, or a rejection reason. */
function userWordsInResult(result: unknown): { source: "answer" | "rejection"; text: string } | null {
  if (isObj(result) && isObj(result.answers)) {
    const lines = Object.entries(result.answers)
      .filter(([, a]) => typeof a === "string" && a.trim())
      .map(([q, a]) => `${q}: ${a as string}`);
    return lines.length ? { source: "answer", text: lines.join("\n") } : null;
  }
  if (typeof result === "string") {
    const at = result.indexOf(REJECTION_REASON);
    if (at >= 0) {
      const text = result.slice(at + REJECTION_REASON.length).trim();
      return text ? { source: "rejection", text } : null;
    }
  }
  return null;
}

export function claudeProjectsDir(): string {
  const base = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  return join(base, "projects");
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function cleanUserText(text: string): string {
  return text.replace(INJECTED_TAGS, "").trim();
}

function readLines(path: string): Json[] {
  const out: Json[] = [];
  for (const line of bufferLines(readFileSync(path))) {
    if (!line.trim()) continue;
    try {
      const obj: unknown = JSON.parse(line);
      if (isObj(obj)) out.push(obj);
    } catch {
      // A line still being written, or a corrupt one: skip it.
    }
  }
  return out;
}

function asHunks(v: unknown): Hunk[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const ok = v.every(
    (h) =>
      isObj(h) &&
      typeof h.oldStart === "number" &&
      typeof h.newStart === "number" &&
      Array.isArray(h.lines),
  );
  return ok ? (v as Hunk[]) : null;
}

interface PendingTool {
  name: string;
  input: Json;
}

function fileChange(
  base: { uuid: string; ts: string; sidechain: boolean },
  tool: PendingTool,
  result: unknown,
): FileChange | null {
  const r = isObj(result) ? result : {};
  const path = str(r.filePath) ?? str(tool.input.file_path);
  if (!path) return null;

  let after: string | null = null;
  if (tool.name === "Write") after = str(r.content) ?? str(tool.input.content);

  let replace: FileChange["replace"] = null;
  const oldString = str(tool.input.old_string);
  const newString = str(tool.input.new_string);
  if (tool.name === "Edit" && oldString !== null && newString !== null) {
    replace = { oldString, newString, replaceAll: tool.input.replace_all === true };
  }

  return {
    kind: "file_change",
    ...base,
    tool: tool.name,
    path,
    before: str(r.originalFile),
    after,
    patch: asHunks(r.structuredPatch),
    replace,
    userModified: r.userModified === true,
  };
}

export function parseClaudeSession(files: SessionFiles): ParsedSession {
  const seen = new Set<string>();
  const pending = new Map<string, PendingTool>();
  const events: SessionEvent[] = [];
  let sessionId: string | null = null;

  for (const file of [files.main, ...files.subagents]) {
    for (const line of readLines(file)) {
      const type = line.type;
      if (type !== "user" && type !== "assistant" && type !== "attachment") continue;
      const uuid = str(line.uuid);
      const ts = str(line.timestamp);
      if (!uuid || !ts) continue;
      // Resumed and forked sessions copy earlier lines with the same uuid.
      if (seen.has(uuid)) continue;
      seen.add(uuid);
      sessionId ??= str(line.sessionId);

      const sidechain = line.isSidechain === true;
      const base = { uuid, ts, sidechain };
      const place = { cwd: str(line.cwd), gitBranch: normalizeBranch(str(line.gitBranch)) };

      if (type === "attachment") {
        // A message the user sent while the agent was working.
        const a = isObj(line.attachment) ? line.attachment : {};
        if (a.type !== "queued_command" || a.humanTurn !== true || sidechain) continue;
        const parts = Array.isArray(a.prompt) ? a.prompt : [];
        const text = cleanUserText(
          parts.map((p) => (isObj(p) && typeof p.text === "string" ? p.text : "")).join("\n"),
        );
        if (text) events.push({ kind: "user_message", ...base, source: "queued", text, ...place });
        continue;
      }
      const message = isObj(line.message) ? line.message : {};
      const content = message.content;

      if (type === "assistant") {
        if (!Array.isArray(content)) continue;
        const texts: string[] = [];
        for (const block of content) {
          if (!isObj(block)) continue;
          if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
          if (block.type === "tool_use" && typeof block.id === "string") {
            pending.set(block.id, {
              name: str(block.name) ?? "?",
              input: isObj(block.input) ? block.input : {},
            });
          }
        }
        const text = texts.join("\n").trim();
        if (text && !sidechain) events.push({ kind: "assistant_text", ...base, text });
        continue;
      }

      // type === "user": either something typed, or tool results.
      const texts: string[] = [];
      if (typeof content === "string") texts.push(content);
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObj(block)) continue;
          if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
          if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;

          const tool = pending.get(block.tool_use_id);
          if (!tool) continue;
          pending.delete(block.tool_use_id);
          const failed = block.is_error === true;

          const words = sidechain ? null : userWordsInResult(line.toolUseResult);
          if (words) events.push({ kind: "user_message", ...base, ...words, ...place });

          if (SHELL_TOOLS.has(tool.name)) {
            const command = str(tool.input.command);
            if (command) events.push({ kind: "command", ...base, command, ok: !failed });
          } else if (FILE_TOOLS.has(tool.name) && !failed) {
            const change = fileChange(base, tool, line.toolUseResult);
            if (change) events.push(change);
          }
        }
      }

      // Text typed by the user. isMeta lines are injected by Claude Code, and
      // a subagent's "user" text is the prompt its parent wrote, not the user.
      if (texts.length && line.isMeta !== true && line.isCompactSummary !== true && !sidechain) {
        const text = cleanUserText(texts.join("\n"));
        if (text && !NOT_A_REQUEST.test(text)) {
          events.push({ kind: "user_message", ...base, source: "typed", text, ...place });
        }
      }
    }
  }

  // Subagent files are read after the main file; put everything in time order.
  // Array.prototype.sort is stable, so same-time events keep their file order.
  events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

  const firstUser = events.find((e) => e.kind === "user_message");
  return {
    agent: "claude-code",
    sessionId: sessionId ?? basename(files.main, ".jsonl"),
    sourceFiles: [files.main, ...files.subagents],
    cwd: firstUser?.kind === "user_message" ? firstUser.cwd : null,
    gitBranch: firstUser?.kind === "user_message" ? firstUser.gitBranch : null,
    startedAt: events[0]?.ts ?? null,
    endedAt: events.at(-1)?.ts ?? null,
    events,
  };
}

/** Claude Code writes "HEAD" outside a repo or on a detached head. */
function normalizeBranch(branch: string | null): string | null {
  return branch && branch !== "HEAD" ? branch : null;
}

export function discoverClaudeSessions(root = claudeProjectsDir()): SessionFiles[] {
  if (!existsSync(root)) return [];
  const out: SessionFiles[] = [];
  for (const project of readdirSync(root)) {
    const dir = join(root, project);
    if (!statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const subDir = join(dir, basename(name, ".jsonl"), "subagents");
      const subagents = existsSync(subDir)
        ? readdirSync(subDir)
            .filter((f) => f.endsWith(".jsonl"))
            .map((f) => join(subDir, f))
        : [];
      out.push({ main: join(dir, name), subagents });
    }
  }
  return out;
}

export const claudeCode: Adapter = {
  agent: "claude-code",
  discover: () => discoverClaudeSessions(),
  parse: parseClaudeSession,
  sessionIdOf: (files) => basename(files.main, ".jsonl"),
};
