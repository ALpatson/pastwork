import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as zlib from "node:zlib";
import { describe, expect, it } from "vitest";

import "../src/quiet.js";
import {
  codex,
  codexSessionId,
  discoverCodexSessions,
  parseApplyPatch,
  parseCodexSession,
  parseUnifiedDiff,
} from "../src/adapters/codex.js";
import { indexAll } from "../src/indexer.js";
import { rebuildFiles } from "../src/rebuild.js";
import { Store } from "../src/store.js";
import { splitUnits } from "../src/units.js";

// Absolute on every platform (on Windows, on the current drive).
const BLOG = resolve("/home/dev/blog");
const CALC = resolve("/home/dev/calc");

const TID = "019a1b2c-3d4e-7f00-8a9b-0c1d2e3f4a5b";
let n = 0;
const at = () => `2026-12-01T10:00:${String(n++).padStart(2, "0")}.000Z`;
const ln = (type: string, payload: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ timestamp: at(), type, payload, ...extra });
const ev = (payload: Record<string, unknown>) => ln("event_msg", payload);

/** A git repo with one committed file, as a project Codex worked in. */
function repo(): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), "pastwork-codex-repo-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "app.ts"), "import express from 'express';\nconst app = express();\napp.listen(3000);\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, commit: git("rev-parse", "HEAD") };
}

function writeRollout(lines: string[], name = `rollout-2026-12-01T10-00-00-${TID}.jsonl`): string {
  const home = mkdtempSync(join(tmpdir(), "pastwork-codex-home-"));
  const day = join(home, "sessions", "2026", "12", "01");
  mkdirSync(day, { recursive: true });
  const path = join(day, name);
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

const meta = (cwd: string, commit: string | null, extra: Record<string, unknown> = {}) =>
  ln("session_meta", {
    id: TID,
    cwd,
    cli_version: "0.130.0",
    source: "cli",
    ...(commit ? { git: { commit_hash: commit, branch: "feature/health" } } : {}),
    ...extra,
  });

describe("codex adapter: legacy rollouts", () => {
  it("reads messages, commands and patch events, with the git base for edited files", () => {
    n = 0;
    const { dir, commit } = repo();
    const app = join(dir, "src", "app.ts");
    const health = join(dir, "src", "health.ts");
    const path = writeRollout([
      meta(dir, commit),
      ln("response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/x</cwd>\n</environment_context>" }],
      }),
      ev({ type: "user_message", message: "add a /health endpoint to the express app" }),
      ln("response_item", {
        type: "function_call",
        name: "exec_command",
        call_id: "c1",
        arguments: JSON.stringify({ cmd: "npm install express-healthcheck" }),
      }),
      ln("response_item", {
        type: "function_call_output",
        call_id: "c1",
        output: "Chunk ID: 1\nWall time: 1.2s\nProcess exited with code 0\nOutput:\nadded 1 package",
      }),
      ln("response_item", { type: "custom_tool_call", name: "apply_patch", call_id: "c2", input: "*** Begin Patch\n..." }),
      ev({
        type: "patch_apply_end",
        call_id: "c2",
        success: true,
        stdout: "",
        stderr: "",
        changes: {
          [health]: { type: "add", content: "export const health = () => ({ ok: true });\n" },
          [app]: {
            type: "update",
            unified_diff:
              "@@ -1,3 +1,5 @@\n import express from 'express';\n+import { health } from './health';\n const app = express();\n+app.get('/health', (_q, r) => r.json(health()));\n app.listen(3000);\n",
            move_path: null,
          },
        },
      }),
      ln("response_item", { type: "custom_tool_call_output", call_id: "c2", output: "Success. Updated the following files" }),
      ev({ type: "agent_message", message: "Added GET /health, backed by src/health.ts." }),
    ]);

    const s = parseCodexSession({ main: path, subagents: [] });
    expect(s.agent).toBe("codex");
    expect(s.sessionId).toBe(TID);
    expect(s.cwd).toBe(dir);
    expect(s.gitBranch).toBe("feature/health");

    const users = s.events.filter((e) => e.kind === "user_message");
    expect(users.map((u) => u.kind === "user_message" && u.text)).toEqual(["add a /health endpoint to the express app"]);
    expect(s.events.find((e) => e.kind === "command")).toMatchObject({ command: "npm install express-healthcheck", ok: true });

    const files = rebuildFiles(s.events);
    const byPath = new Map(files.map((f) => [f.path, f]));
    expect(byPath.get(health)).toMatchObject({ complete: true, created: true, content: "export const health = () => ({ ok: true });\n" });
    expect(byPath.get(app)?.complete).toBe(true);
    expect(byPath.get(app)?.content).toBe(
      "import express from 'express';\nimport { health } from './health';\nconst app = express();\napp.get('/health', (_q, r) => r.json(health()));\napp.listen(3000);\n",
    );
  });

  it("marks an edit partial when the file on record does not match the diff", () => {
    n = 0;
    const { dir, commit } = repo();
    const app = join(dir, "src", "app.ts");
    const path = writeRollout([
      meta(dir, commit),
      ev({ type: "user_message", message: "change the port" }),
      ev({
        type: "patch_apply_end",
        call_id: "c1",
        success: true,
        changes: { [app]: { type: "update", unified_diff: "@@ -1,1 +1,1 @@\n-app.listen(8080);\n+app.listen(9090);\n" } },
      }),
    ]);
    const [f] = rebuildFiles(parseCodexSession({ main: path, subagents: [] }).events);
    expect(f).toMatchObject({ path: app, complete: false, content: null });
  });

  it("skips failed patches and failed commands are not ok", () => {
    n = 0;
    const path = writeRollout([
      meta("/home/dev/x", null),
      ev({ type: "user_message", message: "try it" }),
      ev({ type: "patch_apply_end", call_id: "p", success: false, changes: { "/home/dev/x/a.ts": { type: "add", content: "x\n" } } }),
      ln("response_item", { type: "function_call", name: "shell", call_id: "s", arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"] }) }),
      ln("response_item", { type: "function_call_output", call_id: "s", output: JSON.stringify({ output: "1 failed", metadata: { exit_code: 1 } }) }),
    ]);
    const s = parseCodexSession({ main: path, subagents: [] });
    expect(s.events.some((e) => e.kind === "file_change")).toBe(false);
    expect(s.events.find((e) => e.kind === "command")).toMatchObject({ command: "npm test", ok: false });
  });
});

describe("codex adapter: early rollouts", () => {
  it("reads chat from response items when there are no message events", () => {
    n = 0;
    const path = writeRollout([
      meta("/repo", null),
      ln("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>x" }] }),
      ln("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Refactor the state API" }] }),
      ln("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done: no more casts." }] }),
    ]);
    const s = parseCodexSession({ main: path, subagents: [] });
    expect(s.events.map((e) => e.kind !== "command" && e.kind !== "file_change" && e.text)).toEqual(["Refactor the state API", "Done: no more casts."]);
  });
});

describe("codex adapter: paginated rollouts", () => {
  it("reads UserMessage, AgentMessage and FileChange items, including renames", () => {
    n = 0;
    const path = writeRollout([
      meta(BLOG, null),
      ev({ type: "item_completed", turn_id: "t1", item: { type: "UserMessage", id: "m1", content: [{ type: "text", text: "write a slug helper" }] } }),
      ev({
        type: "item_completed",
        item: { type: "FileChange", id: "f1", status: "completed", changes: { "src/slug.ts": { type: "add", content: "export const slug = (s: string) => s;\n" } } },
      }),
      ev({
        type: "item_completed",
        item: {
          type: "FileChange",
          id: "f2",
          status: "completed",
          changes: {
            [join(BLOG, "src", "slug.ts")]: {
              type: "update",
              unified_diff: "@@ -1 +1 @@\n-export const slug = (s: string) => s;\n+export const slug = (s: string) => s.toLowerCase();\n",
              move_path: join(BLOG, "src", "lib", "slug.ts"),
            },
          },
        },
      }),
      ev({ type: "item_completed", item: { type: "FileChange", id: "f3", status: "declined", changes: { [join(BLOG, "x.ts")]: { type: "add", content: "no\n" } } } }),
      ev({ type: "item_completed", item: { type: "AgentMessage", id: "a1", content: [{ type: "Text", text: "Added slug() in src/lib/slug.ts." }] } }),
    ]);
    const s = parseCodexSession({ main: path, subagents: [] });
    const files = rebuildFiles(s.events);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      path: join(BLOG, "src", "lib", "slug.ts"),
      complete: true,
      created: true,
      content: "export const slug = (s: string) => s.toLowerCase();\n",
    });
    const units = splitUnits(s);
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ agent: "codex", request: "write a slug helper", reply: "Added slug() in src/lib/slug.ts." });
  });
});

describe("codex adapter: apply_patch calls without patch events", () => {
  it("rebuilds files from the patch text of successful calls", () => {
    n = 0;
    const patch = [
      "*** Begin Patch",
      "*** Add File: src/math.ts",
      "+export function add(a: number, b: number) {",
      "+  return a + b;",
      "+}",
      "*** End Patch",
    ].join("\n");
    const patch2 = [
      "*** Begin Patch",
      "*** Update File: src/math.ts",
      "@@",
      " export function add(a: number, b: number) {",
      "-  return a + b;",
      "+  return Number(a) + Number(b);",
      " }",
      "*** End Patch",
      "",
    ].join("\n");
    const path = writeRollout([
      meta(CALC, null),
      ev({ type: "user_message", message: "add an add() function" }),
      ln("response_item", { type: "custom_tool_call", name: "apply_patch", call_id: "a", input: patch }),
      ln("response_item", { type: "custom_tool_call_output", call_id: "a", output: "Success. Updated the following files:\nA src/math.ts" }),
      ln("response_item", { type: "function_call", name: "shell", call_id: "b", arguments: JSON.stringify({ command: ["apply_patch", patch2] }) }),
      ln("response_item", { type: "function_call_output", call_id: "b", output: JSON.stringify({ output: "Success.", metadata: { exit_code: 0 } }) }),
      ln("response_item", { type: "custom_tool_call", name: "apply_patch", call_id: "c", input: patch.replace("math.ts", "nope.ts") }),
      ln("response_item", { type: "custom_tool_call_output", call_id: "c", output: "patch rejected by user" }),
    ]);
    const s = parseCodexSession({ main: path, subagents: [] });
    expect(s.events.some((e) => e.kind === "command")).toBe(false);
    const files = rebuildFiles(s.events);
    expect(files.map((f) => f.path)).toEqual([join(CALC, "src", "math.ts")]);
    expect(files[0]).toMatchObject({
      complete: true,
      content: "export function add(a: number, b: number) {\n  return Number(a) + Number(b);\n}\n",
    });
  });

  it("parses Codex's patch format", () => {
    const files = parseApplyPatch(
      "*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@ fn\n x\n-y\n+z\n*** Delete File: c.ts\n*** End Patch\n",
    );
    expect(files).toEqual([
      { op: "update", path: "a.ts", movePath: "b.ts", content: null, chunks: [{ old: ["x", "y"], new: ["x", "z"] }] },
      { op: "delete", path: "c.ts", movePath: null, content: null, chunks: [] },
    ]);
  });
});

describe("codex adapter: subagents and discovery", () => {
  it("skips the parent history a subagent rollout starts with", () => {
    n = 0;
    const path = writeRollout([
      ln("session_meta", { id: TID, cwd: "/home/dev/x", subagent_history_start_ordinal: 3, thread_source: "subagent" }, { ordinal: 0 }),
      ln("session_meta", { id: "019a0000-0000-7000-8000-000000000000", cwd: "/home/dev/x" }, { ordinal: 1 }),
      ln("event_msg", { type: "user_message", message: "the parent's request" }, { ordinal: 2 }),
      ln("event_msg", { type: "user_message", message: "write the tests for the parser" }, { ordinal: 3 }),
    ]);
    const s = parseCodexSession({ main: path, subagents: [] });
    expect(s.sessionId).toBe(TID);
    expect(s.events.map((e) => e.kind === "user_message" && e.text)).toEqual(["write the tests for the parser"]);
  });

  it("finds rollouts in dated folders, prefers plain over compressed, and reads .zst", () => {
    const home = mkdtempSync(join(tmpdir(), "pastwork-codex-home-"));
    const day = join(home, "sessions", "2026", "12", "01");
    mkdirSync(day, { recursive: true });
    mkdirSync(join(home, "archived_sessions"));
    const body = [meta("/home/dev/z", null), ev({ type: "user_message", message: "hello" })].join("\n") + "\n";
    const a = `rollout-2026-12-01T10-00-00-${TID}.jsonl`;
    writeFileSync(join(day, a), body);
    writeFileSync(join(day, `${a}.zst`), body);
    const other = "019a9999-0000-7000-8000-000000000001";
    const zstd = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
    if (zstd) writeFileSync(join(home, "archived_sessions", `rollout-2026-11-01T10-00-00-${other}.jsonl.zst`), zstd(Buffer.from(body)));
    writeFileSync(join(day, "notes.txt"), "not a rollout");

    const found = discoverCodexSessions(home);
    const ids = found.map((f) => codexSessionId(f.main)).sort();
    expect(ids).toEqual(zstd ? [other, TID].sort() : [TID]);
    expect(found.find((f) => codexSessionId(f.main) === TID)!.main.endsWith(".jsonl")).toBe(true);
    if (zstd) {
      const z = found.find((f) => f.main.endsWith(".zst"))!;
      expect(codex.parse(z).events).toHaveLength(1);
    }
  });

  it("indexes Codex sessions under the thread id", () => {
    n = 0;
    const path = writeRollout([
      meta("/home/dev/blog", null),
      ev({ type: "user_message", message: "write a slug helper" }),
      ev({ type: "patch_apply_end", call_id: "c", success: true, changes: { "/home/dev/blog/slug.ts": { type: "add", content: "export const slug = 1;\n" } } }),
    ]);
    const store = new Store(":memory:");
    const adapter = { ...codex, discover: () => [{ main: path, subagents: [] }] };
    const report = indexAll(store, [adapter]);
    expect(report).toMatchObject({ updated: 1, units: 1, errors: [] });
    const [hit] = store.search("slug helper", {});
    expect(hit).toMatchObject({ id: `${TID.slice(0, 8)}-1`, agent: "codex" });
    expect(indexAll(store, [adapter]).updated).toBe(0);
  });
});

describe("parseUnifiedDiff", () => {
  it("reads hunks with and without counts and skips file headers", () => {
    expect(parseUnifiedDiff("--- a/x\n+++ b/x\n@@ -2 +2,2 @@\n-a\n+b\n+c\n\\ No newline at end of file\n")).toEqual([
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 2, lines: ["-a", "+b", "+c", "\\ No newline at end of file"] },
    ]);
    expect(parseUnifiedDiff("not a diff")).toBeNull();
  });
});
