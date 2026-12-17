import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { discoverClaudeSessions, parseClaudeSession } from "../src/adapters/claude-code.js";
import { rebuildFiles } from "../src/rebuild.js";

const SID = "11111111-2222-3333-4444-555555555555";
let n = 0;
const at = () => `2026-12-01T10:00:${String(n).padStart(2, "0")}.000Z`;

/** A log line in the shape Claude Code 2.1.x writes. */
function line(type: "user" | "assistant", content: unknown, extra: Record<string, unknown> = {}) {
  n++;
  return {
    type,
    uuid: `u-${n}`,
    parentUuid: n > 1 ? `u-${n - 1}` : null,
    timestamp: at(),
    sessionId: SID,
    cwd: "/home/dev/shop",
    gitBranch: "feature/contact",
    isSidechain: false,
    message: { role: type, content },
    ...extra,
  };
}
const toolUse = (id: string, name: string, input: unknown, extra = {}) =>
  line("assistant", [{ type: "tool_use", id, name, input }], extra);
const toolResult = (id: string, result: unknown, isError = false, extra = {}) =>
  line("user", [{ type: "tool_result", tool_use_id: id, content: "ok", ...(isError ? { is_error: true } : {}) }], {
    toolUseResult: result,
    ...extra,
  });

function writeSession(): { root: string; main: string } {
  n = 0;
  const root = mkdtempSync(join(tmpdir(), "pastwork-"));
  const project = join(root, "-home-dev-shop");
  mkdirSync(join(project, SID, "subagents"), { recursive: true });

  const userMsg = line(
    "user",
    "add a contact form<system-reminder>injected stuff</system-reminder>",
  );
  const lines = [
    { type: "queue-operation", operation: "enqueue", sessionId: SID },
    userMsg,
    line("assistant", [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "On it." }]),
    toolUse("t1", "Write", { file_path: "/home/dev/shop/form.ts", content: "export const x = 1;\n" }),
    toolResult("t1", {
      type: "create",
      filePath: "/home/dev/shop/form.ts",
      content: "export const x = 1;\n",
      structuredPatch: [],
      originalFile: null,
      userModified: false,
    }),
    toolUse("t2", "Edit", { file_path: "/home/dev/shop/form.ts", old_string: "1", new_string: "2" }),
    toolResult("t2", {
      filePath: "/home/dev/shop/form.ts",
      originalFile: "export const x = 1;\n",
      structuredPatch: [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-export const x = 1;", "+export const x = 2;"] },
      ],
      userModified: false,
    }),
    // Rejected by the user: must not count.
    toolUse("t3", "Edit", { file_path: "/home/dev/shop/form.ts", old_string: "2", new_string: "999" }),
    toolResult("t3", "Error: The user doesn't want to proceed with this tool use.", true),
    toolUse("t4", "Bash", { command: "pnpm add resend" }),
    toolResult("t4", { stdout: "done", stderr: "" }),
    toolUse("t5", "AskUserQuestion", { questions: [] }),
    toolResult("t5", { questions: [], answers: { "Which email provider?": "Resend" } }),
    toolUse("t6", "Edit", { file_path: "/home/dev/shop/form.ts", old_string: "2", new_string: "3" }),
    toolResult(
      "t6",
      "Error: The user doesn't want to proceed with this tool use. The user provided the following reason for the rejection:  keep it at 2",
      true,
    ),
    // Sent while the agent was working.
    {
      type: "attachment",
      uuid: "queued-1",
      timestamp: at(),
      sessionId: SID,
      isSidechain: false,
      attachment: { type: "queued_command", prompt: [{ type: "text", text: "also add a captcha" }], humanTurn: true },
    },
    line("user", "Caveat: injected", { isMeta: true }),
    line("user", "This session is being continued from a previous conversation that ran out of context.", { isCompactSummary: true }),
    line("user", "[Request interrupted by user]"),
  ];
  // A resumed session copies an earlier line with the same uuid.
  lines.push({ ...userMsg });
  const main = join(project, `${SID}.jsonl`);
  writeFileSync(main, lines.map((l) => JSON.stringify(l)).join("\n") + "\n{not json\n");

  const side = { isSidechain: true, agentId: "a1" };
  const sub = [
    line("user", "Write the mailer helper", side),
    toolUse("s1", "Write", { file_path: "/home/dev/shop/mail.ts", content: "send();\n" }, side),
    toolResult("s1", { type: "create", filePath: "/home/dev/shop/mail.ts", content: "send();\n", originalFile: null }, false, side),
  ];
  writeFileSync(join(project, SID, "subagents", "agent-a1.jsonl"), sub.map((l) => JSON.stringify(l)).join("\n"));
  return { root, main };
}

describe("Claude Code adapter", () => {
  const { root, main } = writeSession();
  const [files] = discoverClaudeSessions(root);
  const session = parseClaudeSession(files!);

  it("finds the main log and its subagent log", () => {
    expect(files!.main).toBe(main);
    expect(files!.subagents).toHaveLength(1);
  });

  it("reads session metadata", () => {
    expect(session).toMatchObject({
      sessionId: SID,
      cwd: "/home/dev/shop",
      gitBranch: "feature/contact",
    });
  });

  it("keeps every message the user wrote, cleaned, once", () => {
    const msgs = session.events.filter((e) => e.kind === "user_message");
    expect(msgs.map((m) => m.kind === "user_message" && [m.source, m.text])).toEqual([
      ["typed", "add a contact form"],
      ["answer", "Which email provider?: Resend"],
      ["rejection", "keep it at 2"],
      ["queued", "also add a captcha"],
    ]);
  });

  it("skips rejected edits and keeps subagent edits", () => {
    const changes = session.events.filter((e) => e.kind === "file_change");
    expect(changes.map((c) => c.kind === "file_change" && [c.tool, c.path, c.sidechain])).toEqual([
      ["Write", "/home/dev/shop/form.ts", false],
      ["Edit", "/home/dev/shop/form.ts", false],
      ["Write", "/home/dev/shop/mail.ts", true],
    ]);
  });

  it("records shell commands", () => {
    const cmds = session.events.filter((e) => e.kind === "command");
    expect(cmds).toMatchObject([{ command: "pnpm add resend", ok: true }]);
  });

  it("rebuilds the final files", () => {
    const rebuilt = rebuildFiles(session.events);
    expect(rebuilt.map((f) => [f.path, f.content, f.complete])).toEqual([
      ["/home/dev/shop/form.ts", "export const x = 2;\n", true],
      ["/home/dev/shop/mail.ts", "send();\n", true],
    ]);
  });
});
