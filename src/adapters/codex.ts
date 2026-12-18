/**
 * Adapter for Codex CLI session logs ("rollouts").
 *
 * Layout on disk:
 *   $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl
 *   $CODEX_HOME/archived_sessions/rollout-*.jsonl
 * CODEX_HOME defaults to ~/.codex. Newer Codex versions compress old
 * rollouts to `.jsonl.zst`.
 *
 * Each line is {timestamp, type, payload, ordinal?}. The ones read here:
 *   session_meta    thread id, cwd, git {commit_hash, branch}
 *   turn_context    the turn's cwd
 *   event_msg       user_message / agent_message (older "legacy" rollouts),
 *                   patch_apply_end (legacy file changes),
 *                   item_completed with a UserMessage, AgentMessage or
 *                   FileChange item (newer "paginated" rollouts)
 *   response_item   function_call / custom_tool_call / local_shell_call and
 *                   their outputs: shell commands, and apply_patch calls for
 *                   rollouts that recorded no patch event
 *
 * A file change holds the whole file for a new file and a unified diff for an
 * edit, but never the file as it was before. For a file the session did not
 * create, the base is read from git at the commit the session started on;
 * the diff's context lines are checked against it, so a file with
 * uncommitted changes is marked partial instead of being rebuilt wrong.
 *
 * Sources: openai/codex (codex-rs/protocol, codex-rs/rollout/src/policy.rs),
 * and clens (github.com/wonwoo/clens, MIT) for how subagent rollouts copy
 * their parent's history and which tool outputs mean failure.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import * as zlib from "node:zlib";

import { bufferLines } from "./lines.js";
import type { Adapter, FileChange, Hunk, ParsedSession, SessionEvent, SessionFiles } from "./types.js";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function codexHome(): string {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

const ROLLOUT = /rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/i;

/** The thread id in a rollout's file name, or the name itself. */
export function codexSessionId(path: string): string {
  return ROLLOUT.exec(basename(path))?.[1]?.toLowerCase() ?? basename(path).replace(/\.jsonl(\.zst)?$/, "");
}

/** Context Codex adds to a user message; not typed by the user. */
const INJECTED_TAGS =
  /<(environment_context|user_instructions|user_shell_command|turn_aborted|subagent_notification|permissions instructions|collaboration_mode)>[\s\S]*?<\/\1>/g;

export function cleanCodexText(text: string): string {
  const cleaned = text.replace(INJECTED_TAGS, "").trim();
  return cleaned.startsWith("# AGENTS.md instructions") ? "" : cleaned;
}

interface Line {
  ts: string;
  type: string;
  payload: Json;
  ordinal: number | null;
}

function readRaw(path: string): Buffer {
  const raw = readFileSync(path);
  if (!path.endsWith(".zst")) return raw;
  const unzstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync;
  if (!unzstd) throw new Error("reading compressed Codex logs needs Node 22.15 or later");
  return unzstd(raw);
}

function readLines(path: string): Line[] {
  const out: Line[] = [];
  for (const text of bufferLines(readRaw(path))) {
    if (!text.trim()) continue;
    try {
      const obj: unknown = JSON.parse(text);
      if (!isObj(obj) || typeof obj.type !== "string" || !isObj(obj.payload)) continue;
      out.push({
        ts: str(obj.timestamp) ?? "",
        type: obj.type,
        payload: obj.payload,
        ordinal: typeof obj.ordinal === "number" ? obj.ordinal : null,
      });
    } catch {
      // A line still being written, or a corrupt one: skip it.
    }
  }
  return out;
}

/** Parse a unified diff (hunks only, or with ---/+++ headers) into hunks. */
export function parseUnifiedDiff(diff: string): Hunk[] | null {
  const hunks: Hunk[] = [];
  let cur: Hunk | null = null;
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (head) {
      cur = {
        oldStart: Number(head[1]),
        oldLines: head[2] === undefined ? 1 : Number(head[2]),
        newStart: Number(head[3]),
        newLines: head[4] === undefined ? 1 : Number(head[4]),
        lines: [],
      };
      hunks.push(cur);
      continue;
    }
    if (!cur) continue; // file headers before the first hunk
    if (line === "") cur.lines.push(" "); // an empty context line some writers trim
    else if (" -+\\".includes(line[0]!)) cur.lines.push(line);
    else return null;
  }
  return hunks.length ? hunks : null;
}

type Change =
  | { op: "add"; content: string }
  | { op: "delete" }
  | { op: "update"; diff: string; movePath: string | null };

/** One entry of a `changes` map, tagged ({type: "add", ...}) or keyed ({add: {...}}). */
function asChange(v: unknown): Change | null {
  if (!isObj(v)) return null;
  const type = str(v.type) ?? Object.keys(v)[0] ?? "";
  const body = isObj(v[type]) ? (v[type] as Json) : v;
  if (type === "add") {
    const content = str(body.content);
    return content === null ? null : { op: "add", content };
  }
  if (type === "delete") return { op: "delete" };
  if (type === "update") {
    const diff = str(body.unified_diff);
    return diff === null ? null : { op: "update", diff, movePath: str(body.move_path) };
  }
  return null;
}

/** A patch in Codex's own apply_patch format, split by file. */
interface PatchFile {
  op: "add" | "update" | "delete";
  path: string;
  movePath: string | null;
  /** add: the new file. */
  content: string | null;
  /** update: each change as the lines it replaces and the lines it puts there. */
  chunks: { old: string[]; new: string[] }[];
}

export function parseApplyPatch(text: string): PatchFile[] {
  const files: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let chunk: { old: string[]; new: string[] } | null = null;
  const lines = text.split("\n");
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      const op = header[1]!.toLowerCase() as PatchFile["op"];
      cur = { op, path: header[2]!.trim(), movePath: null, content: op === "add" ? "" : null, chunks: [] };
      chunk = null;
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move) {
      cur.movePath = move[1]!.trim();
      continue;
    }
    if (line.startsWith("*** End Patch")) {
      cur = null;
      chunk = null;
      continue;
    }
    if (line.startsWith("*** ")) continue; // End of File
    if (cur.op === "add") {
      if (line.startsWith("+")) cur.content += `${line.slice(1)}\n`;
      continue;
    }
    if (cur.op !== "update") continue;
    if (line.startsWith("@@")) {
      chunk = { old: [], new: [] };
      cur.chunks.push(chunk);
      continue;
    }
    if (!chunk) {
      chunk = { old: [], new: [] };
      cur.chunks.push(chunk);
    }
    const mark = line[0];
    const body = line.slice(1);
    if (mark === "-") chunk.old.push(body);
    else if (mark === "+") chunk.new.push(body);
    else if (mark === " " || line === "") {
      chunk.old.push(body);
      chunk.new.push(body);
    }
  }
  return files;
}

/** Patch text an apply_patch call carries: freeform input, JSON {input}, or a shell argv. */
function patchText(name: string, args: unknown): string | null {
  if (typeof args === "string") {
    if (args.trimStart().startsWith("*** Begin Patch")) return args;
    try {
      return patchText(name, JSON.parse(args));
    } catch {
      return null;
    }
  }
  if (!isObj(args)) return null;
  const input = str(args.input) ?? str(args.patch);
  if (input?.includes("*** Begin Patch")) return input;
  const argv = Array.isArray(args.command) ? args.command : null;
  const last = argv ? str(argv.at(-1)) : str(args.cmd) ?? str(args.command);
  return last?.includes("*** Begin Patch") ? last.slice(last.indexOf("*** Begin Patch")) : null;
}

/** The shell command a tool call ran, as one line, or null. */
function commandOf(name: string, args: unknown): string | null {
  let a: unknown = args;
  if (typeof a === "string") {
    try {
      a = JSON.parse(a);
    } catch {
      return null;
    }
  }
  if (!isObj(a)) return null;
  const cmd = str(a.cmd) ?? str(a.command);
  if (cmd !== null) return cmd;
  const argv = Array.isArray(a.command) ? a.command.filter((x): x is string => typeof x === "string") : null;
  if (!argv?.length) return null;
  // ["bash", "-lc", "npm install x"] runs its last argument.
  if (argv.length >= 3 && /(^|\/)(ba|z)?sh$/.test(argv[0]!) && /^-\w*c$/.test(argv[1]!)) return argv.at(-1)!;
  return argv.join(" ");
}

const SHELL_TOOLS = new Set(["exec_command", "shell", "shell_command", "local_shell", "container.exec"]);

const FAILED_PREFIXES = [
  "aborted by user",
  "patch rejected by user",
  "exec_command failed",
  "apply_patch verification failed",
  "Command blocked by PreToolUse hook",
  "Tool call blocked by PreToolUse hook",
];

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (isObj(output)) return outputText(output.content ?? output.output ?? "");
  if (!Array.isArray(output)) return "";
  return output.map((p) => (isObj(p) && typeof p.text === "string" ? p.text : "")).join("");
}

/** Whether a tool output says the call failed. Codex puts no error flag on outputs. */
export function outputFailed(output: unknown): boolean {
  if (isObj(output) && output.success === false) return true;
  const text = outputText(output);
  if (FAILED_PREFIXES.some((p) => text.startsWith(p))) return true;
  const exit = /^Exit code: (-?\d+)/.exec(text) ?? /Process exited with code (-?\d+)/.exec(text.split("\nOutput:")[0]!);
  if (exit && Number(exit[1]) !== 0) return true;
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const code = (JSON.parse(trimmed) as { metadata?: { exit_code?: unknown } }).metadata?.exit_code;
      if (typeof code === "number" && code !== 0) return true;
    } catch {
      // Not JSON.
    }
  }
  return false;
}

/** The text parts of a chat item's content. */
function itemText(item: Json): string {
  if (!Array.isArray(item.content)) return "";
  return item.content
    .map((p) => (isObj(p) && (p.type === "text" || p.type === "Text") && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** The time a UUIDv7 carries, in ms; null for any other id. */
function uuidV7Ms(id: unknown): number | null {
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(id)) return null;
  return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/** A file as it was at `commit`, read with git; null when git can't give it. */
function fileAtCommit(path: string, commit: string): string | null {
  const dir = dirname(path);
  if (!existsSync(dir)) return null;
  try {
    return execFileSync("git", ["-C", dir, "show", `${commit}:./${basename(path)}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15_000, // git starts slowly on some Windows machines
    });
  } catch {
    return null;
  }
}

interface Call {
  name: string;
  args: unknown;
  uuid: string;
  ts: string;
  cwd: string | null;
  output?: unknown;
}

export function parseCodexSession(files: SessionFiles): ParsedSession {
  const lines = readLines(files.main);
  const fileId = codexSessionId(files.main);

  let sessionId: string | null = null;
  let commit: string | null = null;
  let branch: string | null = null;
  let cwd: string | null = null;
  let firstCwd: string | null = null;
  let historyStart: number | null = null;
  let inParentCopy = false;
  let createdMs: number | null = null;
  let subagent = false;
  let inParentTurn = false;

  const events: SessionEvent[] = [];
  /** Chat messages as response items: read only from rollouts that recorded no message events. */
  const responseUser: SessionEvent[] = [];
  const responseAssistant: SessionEvent[] = [];
  const calls = new Map<string, Call>();
  const callOrder: string[] = [];
  /** Call ids whose file changes came from a patch event, so the call itself is not read again. */
  const patched = new Set<string>();
  /** Paths the session has written, in order, with each change. */
  const known = new Set<string>();

  const abs = (p: string, base: string | null) => (isAbsolute(p) || !base ? p : resolve(base, p));

  const addChange = (uuid: string, ts: string, path: string, c: Change, from: string | null = null) => {
    if (c.op === "delete") return;
    const target = c.op === "update" && c.movePath ? abs(c.movePath, cwd) : path;
    const source = c.op === "update" && c.movePath ? path : null;
    let before: string | null = null;
    if (c.op === "update" && !known.has(path) && commit) before = fileAtCommit(path, commit);
    const change: FileChange = {
      kind: "file_change",
      uuid,
      ts,
      sidechain: false,
      tool: from ?? "apply_patch",
      path: target,
      before,
      after: c.op === "add" ? c.content : null,
      patch: c.op === "update" ? parseUnifiedDiff(c.diff) : null,
      replace: null,
      userModified: false,
      ...(source ? { movedFrom: source } : {}),
    };
    known.add(path);
    known.add(target);
    events.push(change);
  };

  const addChanges = (uuid: string, ts: string, changes: unknown) => {
    if (!isObj(changes)) return;
    for (const [p, v] of Object.entries(changes)) {
      const c = asChange(v);
      if (c) addChange(uuid, ts, abs(p, cwd), c);
    }
  };

  lines.forEach((line, i) => {
    const { payload: p, ts } = line;
    const uuid = `${fileId}:${i + 1}`;

    if (line.type === "session_meta") {
      if (sessionId === null) {
        sessionId = str(p.id);
        createdMs = uuidV7Ms(p.id);
        if (typeof p.subagent_history_start_ordinal === "number") historyStart = p.subagent_history_start_ordinal;
        subagent = p.thread_source === "subagent" || (isObj(p.source) && "subagent" in p.source);
        cwd = str(p.cwd) ?? cwd;
        firstCwd ??= cwd;
        if (isObj(p.git)) {
          commit = str(p.git.commit_hash);
          branch = str(p.git.branch);
        }
      } else if (p.id !== sessionId && historyStart !== null) {
        // A subagent rollout starts with a copy of its parent's history.
        inParentCopy = true;
      }
      return;
    }
    // Skip the parent's copied history: by ordinal in newer rollouts, by turn
    // id (UUIDv7, older than this thread) in older ones.
    if (inParentCopy && line.ordinal !== null && historyStart !== null && line.ordinal < historyStart) return;
    if (subagent && createdMs !== null) {
      const turn = uuidV7Ms(p.turn_id);
      if (turn !== null) inParentTurn = turn < createdMs;
      if (inParentTurn) return;
    }

    if (line.type === "turn_context") {
      cwd = str(p.cwd) ?? cwd;
      firstCwd ??= cwd;
      return;
    }

    if (line.type === "response_item") {
      const t = str(p.type);
      if (t === "function_call" || t === "custom_tool_call" || t === "local_shell_call") {
        const id = str(p.call_id) ?? str(p.id) ?? uuid;
        const name = t === "local_shell_call" ? "local_shell" : (str(p.name) ?? "");
        const args = t === "local_shell_call" ? p.action : t === "custom_tool_call" ? p.input : p.arguments;
        calls.set(id, { name, args, uuid, ts, cwd });
        callOrder.push(id);
      } else if (t === "message" && (p.role === "user" || p.role === "assistant") && Array.isArray(p.content)) {
        const body = p.content
          .map((c) => (isObj(c) && typeof c.text === "string" ? c.text : ""))
          .join("\n");
        if (p.role === "user") {
          const clean = cleanCodexText(body);
          if (clean) responseUser.push({ kind: "user_message", uuid, ts, sidechain: false, source: "typed", text: clean, cwd, gitBranch: branch });
        } else if (body.trim()) {
          responseAssistant.push({ kind: "assistant_text", uuid, ts, sidechain: false, text: body.trim() });
        }
      } else if (t === "function_call_output" || t === "custom_tool_call_output") {
        const call = calls.get(str(p.call_id) ?? "");
        if (call) call.output = p.output;
      }
      return;
    }

    if (line.type !== "event_msg") return;
    const t = str(p.type);
    const text = (s: string, source: "typed") =>
      s && events.push({ kind: "user_message", uuid, ts, sidechain: false, source, text: s, cwd, gitBranch: branch });

    if (t === "user_message") {
      text(cleanCodexText(str(p.message) ?? ""), "typed");
    } else if (t === "agent_message") {
      const m = (str(p.message) ?? "").trim();
      if (m) events.push({ kind: "assistant_text", uuid, ts, sidechain: false, text: m });
    } else if (t === "patch_apply_end") {
      const id = str(p.call_id);
      if (id) patched.add(id);
      const ok = p.success !== false && (p.status === undefined || p.status === "completed");
      if (ok) addChanges(uuid, ts, p.changes);
    } else if (t === "item_completed" && isObj(p.item)) {
      const item = p.item;
      if (item.type === "UserMessage") text(cleanCodexText(itemText(item)), "typed");
      else if (item.type === "AgentMessage") {
        const m = itemText(item).trim();
        if (m) events.push({ kind: "assistant_text", uuid, ts, sidechain: false, text: m });
      } else if (item.type === "FileChange") {
        const id = str(item.id);
        if (id) {
          if (patched.has(id)) return;
          patched.add(id);
        }
        if (item.status === undefined || item.status === "completed") addChanges(uuid, ts, item.changes);
      }
    }
  });

  // Tool calls: shell commands, and apply_patch calls no patch event covered
  // (rollouts from Codex versions that did not record one).
  for (const id of callOrder) {
    const call = calls.get(id)!;
    const ok = call.output !== undefined && !outputFailed(call.output);
    const patch = patchText(call.name, call.args);
    if (patch !== null) {
      if (patched.has(id) || !ok) continue;
      for (const f of parseApplyPatch(patch)) {
        const path = abs(f.path, call.cwd);
        if (f.op === "add") {
          addChange(call.uuid, call.ts, path, { op: "add", content: f.content ?? "" });
          continue;
        }
        if (f.op !== "update") continue;
        // Each chunk becomes a text replacement of the lines it names.
        const target = f.movePath ? abs(f.movePath, call.cwd) : path;
        let before: string | null = null;
        if (!known.has(path) && commit) before = fileAtCommit(path, commit);
        known.add(path);
        known.add(target);
        f.chunks.forEach((c, k) => {
          events.push({
            kind: "file_change",
            uuid: `${call.uuid}:${k}`,
            ts: call.ts,
            sidechain: false,
            tool: "apply_patch",
            path: target,
            before: k === 0 ? before : null,
            after: null,
            patch: null,
            replace: { oldString: c.old.join("\n"), newString: c.new.join("\n"), replaceAll: false },
            userModified: false,
            ...(k === 0 && target !== path ? { movedFrom: path } : {}),
          });
        });
      }
      continue;
    }
    if (SHELL_TOOLS.has(call.name) || call.name.endsWith("shell")) {
      const command = commandOf(call.name, call.args);
      if (command) events.push({ kind: "command", uuid: call.uuid, ts: call.ts, sidechain: false, command, ok });
    }
  }

  if (!events.some((e) => e.kind === "user_message")) events.push(...responseUser);
  if (!events.some((e) => e.kind === "assistant_text")) events.push(...responseAssistant);
  events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return {
    agent: "codex",
    sessionId: sessionId ?? fileId,
    sourceFiles: [files.main],
    cwd: firstCwd,
    gitBranch: branch,
    startedAt: events[0]?.ts ?? null,
    endedAt: events.at(-1)?.ts ?? null,
    events,
  };
}

function walk(dir: string, out: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(dir, name);
    if (ROLLOUT.test(name)) out.push(p);
    else if (!name.includes(".")) {
      try {
        if (statSync(p).isDirectory()) walk(p, out);
      } catch {
        // Gone while we looked.
      }
    }
  }
}

export function discoverCodexSessions(home = codexHome()): SessionFiles[] {
  const found: string[] = [];
  for (const sub of ["sessions", "archived_sessions"]) walk(join(home, sub), found);
  // While Codex compresses a rollout both files can exist; read the plain one.
  const byId = new Map<string, string>();
  for (const p of found.sort()) {
    const id = codexSessionId(p);
    const had = byId.get(id);
    if (!had || (had.endsWith(".zst") && !p.endsWith(".zst"))) byId.set(id, p);
  }
  return [...byId.values()].map((main) => ({ main, subagents: [] }));
}

export const codex: Adapter = {
  agent: "codex",
  discover: () => discoverCodexSessions(),
  parse: parseCodexSession,
  sessionIdOf: (files) => codexSessionId(files.main),
};
