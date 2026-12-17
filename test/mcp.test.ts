import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import "../src/quiet.js";
import { CONTENT_BUDGET, createServer } from "../src/mcp.js";
import { Store, type StoredUnit } from "../src/store.js";

// Point the indexer at an empty Claude folder so tests never read real sessions.
const claudeDir = mkdtempSync(join(tmpdir(), "pastwork-claude-"));
process.env.CLAUDE_CONFIG_DIR = claudeDir;

const contactTs = `import { Resend } from "resend";\nimport { z } from "zod";\n\nexport async function sendContactEmail(input: unknown) {\n  const data = z.object({ email: z.string().email() }).parse(input);\n  return new Resend(process.env.RESEND_KEY).emails.send({ to: data.email });\n}\n`;

const unit: StoredUnit = {
  id: "aaaa1111-1",
  sessionId: "aaaa1111-full",
  agent: "claude-code",
  index: 0,
  title: "add a contact form that emails via Resend",
  request: "add a contact form that emails via Resend",
  followUps: ["yes, and validate the email"],
  reply: "Added the form.",
  startedAt: "2026-11-01T10:00:00.000Z",
  endedAt: "2026-11-01T11:00:00.000Z",
  repo: "ALpatson/shop",
  repoRoot: "/w/shop",
  branch: "feature/contact",
  packages: [{ name: "resend", ecosystem: "npm" }],
  commands: ["pnpm add resend"],
  commit: { hash: "abcdef1234567890", subject: "Add contact form" },
  stack: { npm: { resend: "^4.0.0", zod: "^3.23.0", next: "^14.2.0" }, pip: {}, typescript: true, moduleType: "cjs", node: null },
  files: [
    { path: "/w/shop/src/contact.ts", relPath: "src/contact.ts", created: true, complete: true, changes: 2, skipped: null, content: contactTs },
    { path: "/w/shop/src/big.json", relPath: "src/big.json", created: true, complete: true, changes: 1, skipped: null, content: `"${"x".repeat(CONTENT_BUDGET)}"` },
    { path: "/w/shop/.env", relPath: ".env", created: true, complete: true, changes: 1, skipped: "env file", content: null },
  ],
  summaries: "",
};

let client: Client;
const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content[0]!.text, isError: r.isError === true };
};

beforeAll(async () => {
  const store = new Store(":memory:");
  store.replaceSession(unit.sessionId, "claude-code", "sig", [unit]);
  const server = createServer(() => store);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
});

afterAll(async () => {
  await client.close();
});

describe("MCP server", () => {
  it("lists the three tools, all read-only, with instructions", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["compare_stack", "find_past_work", "get_past_work"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(client.getInstructions()).toMatch(/find_past_work/);
  });

  it("find_past_work finds a unit by a name in its code", async () => {
    const { text } = await call("find_past_work", { query: "send contact email" });
    expect(text).toContain("### aaaa1111-1: add a contact form that emails via Resend");
    expect(text).toContain("ALpatson/shop (branch feature/contact)");
    expect(text).toContain("Packages added: resend");
  });

  it("find_past_work leaves out the excluded repo and says when nothing matches", async () => {
    const { text } = await call("find_past_work", { query: "contact", exclude_repo: "shop" });
    expect(text).toMatch(/^No past work matches "contact"/);
  });

  it("get_past_work returns request, steps and code, within the size budget", async () => {
    const { text } = await call("get_past_work", { id: "aaaa1111-1" });
    expect(text).toContain("## What the user asked\nadd a contact form");
    expect(text).toContain("- yes, and validate the email");
    expect(text).toContain("- `pnpm add resend`");
    expect(text).toContain("```ts\nimport { Resend }");
    expect(text).toContain("- .env (created, content not kept: env file)");
    expect(text).toContain("Not included, to keep this answer small: src/big.json");
    expect(text.length).toBeLessThan(CONTENT_BUDGET + 5_000);
  });

  it("get_past_work returns only the files asked for", async () => {
    const { text } = await call("get_past_work", { id: "aaaa1111-1", files: ["big.json"] });
    expect(text).toContain("### src/big.json");
    expect(text).not.toContain("### src/contact.ts");
  });

  it("reports an unknown id as an error", async () => {
    const r = await call("get_past_work", { id: "nope" });
    expect(r.isError).toBe(true);
  });

  it("compare_stack shows what the current project lacks or has at another version", async () => {
    const here = mkdtempSync(join(tmpdir(), "pastwork-here-"));
    mkdirSync(join(here, ".git"));
    writeFileSync(
      join(here, "package.json"),
      JSON.stringify({ type: "module", dependencies: { zod: "^4.1.0", next: "^16.0.0" } }),
    );
    const { text } = await call("compare_stack", { id: "aaaa1111-1", path: here });
    expect(text).toContain("- resend: past ^4.0.0, **missing here** (install it)");
    expect(text).toContain("- zod: past ^3.23.0, here ^4.1.0 (**different major version**");
    expect(text).toContain("- next: past ^14.2.0, here ^16.0.0");
    expect(text).toContain("Past project used TypeScript; this one does not.");
    expect(text).toContain("Past project was CJS, this one is ESM");
  });
});
