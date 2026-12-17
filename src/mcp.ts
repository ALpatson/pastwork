/**
 * The MCP server: three tools an agent uses to find past work, read it, and
 * see what differs between that project and the one it is in now.
 * Runs over stdio, so nothing here may write to stdout except the protocol.
 */
import { extname, join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { codeNames } from "./extract.js";
import { indexAll } from "./indexer.js";
import { findRepo } from "./repo.js";
import { compareStacks, readStack } from "./stack.js";
import { Store, type StoredUnit, type UnitSummary } from "./store.js";
import { VERSION } from "./version.js";

/** Most characters of file content get_past_work returns in one call. */
export const CONTENT_BUDGET = 40_000;

const INSTRUCTIONS = `pastwork holds the code the user built with coding agents in past sessions, across all their projects.
Before building something non-trivial, or when the user mentions something they built before ("like I did in", "reuse", "same as last time"), call find_past_work. If a unit fits, read it with get_past_work and check compare_stack, then adapt the code to this project. Do not paste it unchanged: paths, versions and conventions may differ.`;

const LANG: Record<string, string> = {
  ".ts": "ts", ".tsx": "tsx", ".js": "js", ".jsx": "jsx", ".mjs": "js", ".cjs": "js", ".py": "python",
  ".go": "go", ".rs": "rust", ".rb": "ruby", ".java": "java", ".kt": "kotlin", ".swift": "swift",
  ".dart": "dart", ".php": "php", ".cs": "csharp", ".css": "css", ".scss": "scss", ".html": "html",
  ".vue": "vue", ".svelte": "svelte", ".json": "json", ".yaml": "yaml", ".yml": "yaml", ".toml": "toml",
  ".md": "markdown", ".sql": "sql", ".sh": "bash", ".prisma": "prisma",
};

const day = (ts: string) => ts.slice(0, 10);

function where(u: UnitSummary): string {
  return `${u.repo ?? u.repoRoot ?? "unknown project"}${u.branch ? ` (branch ${u.branch})` : ""}`;
}

export function formatResults(results: UnitSummary[], query: string): string {
  if (results.length === 0) {
    return `No past work matches "${query}". Try other words: the names of functions, packages or files you would expect, or what the feature does.`;
  }
  const blocks = results.map((u) => {
    const files = u.files.map((f) => f.relPath);
    const lines = [
      `### ${u.id}: ${u.title}`,
      `${where(u)}, ${day(u.endedAt)}, ${u.agent}${u.commit ? `, commit ${u.commit.hash.slice(0, 10)}` : ""}`,
      `Files (${files.length}): ${files.slice(0, 12).join(", ")}${files.length > 12 ? `, +${files.length - 12} more` : ""}`,
    ];
    if (u.packages.length) lines.push(`Packages added: ${u.packages.map((p) => p.name).join(", ")}`);
    return lines.join("\n");
  });
  return `${blocks.join("\n\n")}\n\nRead one with get_past_work(id).`;
}

export function formatUnit(unit: StoredUnit, only?: string[]): string {
  const out: string[] = [
    `# ${unit.title}`,
    `id ${unit.id} | ${where(unit)} | ${day(unit.startedAt)} | ${unit.agent}` +
      (unit.commit ? ` | commit ${unit.commit.hash.slice(0, 10)} "${unit.commit.subject}"` : ""),
    "",
    "## What the user asked",
    unit.request,
  ];
  if (unit.followUps.length) out.push("", "Later in the same task:", ...unit.followUps.map((m) => `- ${m.replace(/\n/g, " ")}`));
  if (unit.packages.length) out.push("", "## Packages it added", unit.packages.map((p) => `- ${p.name} (${p.ecosystem})`).join("\n"));
  if (unit.commands.length) out.push("", "## Setup steps it ran", unit.commands.map((c) => `- \`${c}\``).join("\n"));

  const wanted = only?.length ? unit.files.filter((f) => only.some((o) => f.relPath === o || f.relPath.endsWith(`/${o}`) || f.path === o)) : unit.files;
  out.push("", `## Files (${unit.files.length})`);
  for (const f of unit.files) {
    const notes = [
      f.created ? "created" : "edited",
      f.skipped ? `content not kept: ${f.skipped}` : f.content === null ? "could not be rebuilt" : "",
      !f.skipped && f.content !== null && !f.complete ? "partial" : "",
      f.content !== null ? `${f.content.split("\n").length} lines` : "",
    ].filter(Boolean);
    out.push(`- ${f.relPath} (${notes.join(", ")})`);
  }

  let budget = CONTENT_BUDGET;
  let included = 0;
  const left: string[] = [];
  for (const f of wanted) {
    if (f.content === null) continue;
    // A file the agent asked for by name always comes back, even past the
    // budget; otherwise a file over the budget could never be read.
    const askedFirst = Boolean(only?.length) && included === 0;
    if (f.content.length > budget && !askedFirst) {
      left.push(f.relPath);
      continue;
    }
    budget -= f.content.length;
    included++;
    const fence = f.content.includes("```") ? "````" : "```";
    out.push("", `### ${f.relPath}`, `${fence}${LANG[extname(f.relPath).toLowerCase()] ?? ""}`, f.content.replace(/\n$/, ""), fence);
  }
  if (left.length) {
    out.push(
      "",
      `Not included, to keep this answer small: ${left.join(", ")}. Call get_past_work again with files set to the ones you need.`,
    );
  }
  out.push(
    "",
    "Notes: this is the code as the past session left it. Secrets were replaced with [redacted]. Adapt it to this project rather than copying it as is; compare_stack shows what differs.",
  );
  return out.join("\n");
}

export function createServer(openStore: () => Store = () => new Store()): McpServer {
  let store: Store | null = null;
  const db = () => (store ??= openStore());

  const server = new McpServer({ name: "pastwork", version: VERSION }, { instructions: INSTRUCTIONS });
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const missing = (id: string) => ({ ...text(`No past work with id "${id}". Use find_past_work to get ids.`), isError: true });

  server.registerTool(
    "find_past_work",
    {
      title: "Find past work",
      description:
        "Search the code the user built with coding agents in past sessions, across all their projects. " +
        "Matches the user's requests, the agent's summaries, file paths, and the function, class and package names in the code. " +
        "Use before building something the user may have built before. Set exclude_repo to the current repo to see only work from other projects.",
      inputSchema: {
        query: z.string().describe("What was built, in plain words or code names, e.g. 'stripe webhook handler' or 'csv import'"),
        repo: z.string().optional().describe("Only this project: owner/name, a folder name, or a path"),
        exclude_repo: z.string().optional().describe("Leave out this project, usually the current one"),
        since: z.string().optional().describe("Only work finished on or after this date, YYYY-MM-DD"),
        limit: z.number().int().min(1).max(20).optional().describe("Number of results, default 8"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, repo, exclude_repo, since, limit }) => {
      indexAll(db());
      const results = db().search(query, { repo, excludeRepo: exclude_repo, since, limit: limit ?? 8 });
      return text(formatResults(results, query));
    },
  );

  server.registerTool(
    "get_past_work",
    {
      title: "Get past work",
      description:
        "Get one past work unit: what the user asked, the packages and setup steps, and the final content of every file it created or changed. " +
        `Returns up to ${CONTENT_BUDGET / 1000}k characters of file content; for more, call again with files.`,
      inputSchema: {
        id: z.string().describe("Unit id from find_past_work, e.g. 93efa957-2"),
        files: z.array(z.string()).optional().describe("Only these files (paths as listed in the unit)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id, files }) => {
      const unit = db().getUnit(id);
      return unit ? text(formatUnit(unit, files)) : missing(id);
    },
  );

  server.registerTool(
    "compare_stack",
    {
      title: "Compare stacks",
      description:
        "Compare the project a past work unit was built in with the current project: packages the past code imports and whether they are installed here (and at which major version), " +
        "other dependency version gaps, TypeScript and module-system differences. Use before adapting past code.",
      inputSchema: {
        id: z.string().describe("Unit id from find_past_work"),
        path: z.string().optional().describe("Folder of the current project; defaults to the folder the agent runs in"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id, path }) => {
      const unit = db().getUnit(id);
      if (!unit) return missing(id);
      const herePath = path ?? process.cwd();
      const hereRoot = findRepo(join(herePath, "_"))?.root ?? herePath;
      const imports = codeNames(unit.files.flatMap((f) => (f.content === null ? [] : [f.content]))).imported;
      const report = compareStacks(unit.stack, readStack(hereRoot), imports, hereRoot);
      return text(`# ${unit.id} (${where(unit)}) vs ${hereRoot}\n\n${report}`);
    },
  );

  return server;
}

export async function runServer(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
