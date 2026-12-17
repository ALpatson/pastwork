#!/usr/bin/env node
/**
 * pastwork CLI. For now only `rebuild`, a development command that shows what
 * the adapter and the rebuilder recover from real session logs. The commands
 * in SPEC.md (setup, index, search, show) come in the next milestones.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";

import { claudeCode } from "./adapters/claude-code.js";
import { rebuildFiles, type FileState } from "./rebuild.js";

const USAGE = `Usage: pastwork rebuild [--session <id>] [--check]

  rebuild    Rebuild the final state of every file your Claude Code
             sessions changed, and list them.
  --session  Only the session whose id starts with this.
  --check    Compare each rebuilt file with the file on disk now.`;

function diskStatus(f: FileState): string {
  if (f.content === null) return "can't rebuild";
  if (!existsSync(f.path)) return "gone from disk";
  return readFileSync(f.path, "utf8") === f.content ? "matches disk" : "changed since";
}

function rebuild(sessionPrefix: string | undefined, check: boolean): void {
  let found = 0;
  for (const files of claudeCode.discover()) {
    const id = basename(files.main, ".jsonl");
    if (sessionPrefix && !id.startsWith(sessionPrefix)) continue;
    const session = claudeCode.parse(files);
    const rebuilt = rebuildFiles(session.events);
    if (rebuilt.length === 0) continue;
    found++;
    const requests = session.events.filter((e) => e.kind === "user_message").length;
    console.log(`\nsession ${session.sessionId}`);
    console.log(`  ${session.cwd ?? "?"}  branch: ${session.gitBranch ?? "-"}  ${session.startedAt ?? ""}`);
    console.log(`  ${requests} messages from you, ${rebuilt.length} files changed`);
    for (const f of rebuilt) {
      const size = f.content === null ? "?" : `${f.content.length} chars`;
      const flags = [f.created ? "new" : "edited", `${f.changes}x`, f.userModified ? "hand-edited" : ""]
        .filter(Boolean)
        .join(", ");
      const status = check ? `  [${diskStatus(f)}]` : f.complete ? "" : "  [incomplete]";
      console.log(`    ${f.path}  (${size}; ${flags})${status}`);
    }
  }
  if (found === 0) console.log("No sessions with file changes found.");
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      session: { type: "string" },
      check: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command] = positionals;
  if (values.help || command !== "rebuild") {
    console.log(USAGE);
    process.exitCode = command && command !== "rebuild" ? 1 : 0;
    return;
  }
  rebuild(values.session, values.check);
}

main();
