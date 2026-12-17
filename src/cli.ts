#!/usr/bin/env node
import "./quiet.js";

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { ADAPTERS, indexAll } from "./indexer.js";
import { isInside } from "./paths.js";
import { rebuildFiles, type FileState } from "./rebuild.js";
import { runServer } from "./mcp.js";
import { setup } from "./setup.js";
import { Store, type UnitSummary } from "./store.js";
import { VERSION } from "./version.js";

const USAGE = `pastwork: reuse the code from your past coding-agent sessions

Usage:
  pastwork setup [--dry-run] [--force]
                                    Index your sessions, add the MCP server to
                                    Claude Code / Codex, install the skill
  pastwork mcp                      Run the MCP server (agents start this)
  pastwork index                    Update the index from your session logs
  pastwork search <text> [options]  Find past work
      --repo <name>        only this repo (owner/name, name or path)
      --not-repo <name>    leave this repo out
      --since <date>       only work finished on or after this date
      --limit <n>          number of results (default 10)
  pastwork show <id> [--out <dir>] [--force]
                                    Print a unit, or write its files to <dir>
  pastwork rebuild [--session <id>] [--check]
                                    Developer check: rebuild files straight
                                    from the logs, compare with disk

The index lives in ~/.pastwork (set PASTWORK_HOME to move it).`;

function day(ts: string): string {
  return ts.slice(0, 10);
}

function printSummary(u: UnitSummary): void {
  const where = [u.repo ?? u.repoRoot ?? "?", u.branch ? `(${u.branch})` : ""].filter(Boolean).join(" ");
  console.log(`${u.id}  ${u.title}`);
  console.log(`    ${where}  ${day(u.endedAt)}  ${u.agent}`);
  const names = u.files.map((f) => f.relPath);
  const shown = names.slice(0, 5).join(", ") + (names.length > 5 ? `, +${names.length - 5} more` : "");
  console.log(`    ${names.length} file${names.length === 1 ? "" : "s"}: ${shown}`);
  if (u.packages.length) console.log(`    packages: ${u.packages.map((p) => p.name).join(", ")}`);
}

function cmdIndex(): void {
  const store = new Store();
  const started = Date.now();
  const r = indexAll(store);
  const c = store.counts();
  console.log(
    `Checked ${r.sessions} session${r.sessions === 1 ? "" : "s"}, re-read ${r.updated} (${r.units} work units) in ${Date.now() - started} ms.`,
  );
  console.log(`Index: ${c.units} work units, ${c.files} files, from ${c.sessions} sessions.`);
  for (const e of r.errors) console.error(`  could not read ${e.file}: ${e.message}`);
  store.close();
}

function cmdSearch(text: string, opts: { repo?: string; notRepo?: string; since?: string; limit?: string }): void {
  const store = new Store();
  indexAll(store);
  const results = store.search(text, {
    repo: opts.repo,
    excludeRepo: opts.notRepo,
    since: opts.since,
    limit: opts.limit ? Number(opts.limit) : undefined,
  });
  if (results.length === 0) console.log("Nothing found.");
  results.forEach((u, i) => {
    if (i) console.log("");
    printSummary(u);
  });
  store.close();
}

function cmdShow(id: string, out: string | undefined, force: boolean): void {
  const store = new Store();
  const unit = store.getUnit(id);
  store.close();
  if (!unit) {
    console.error(`No work unit "${id}". Run "pastwork search" to find ids.`);
    process.exitCode = 1;
    return;
  }

  if (out) {
    const target = resolve(out);
    let written = 0;
    for (const f of unit.files) {
      if (f.content === null) continue;
      const dest = isAbsolute(f.relPath) ? join(target, basename(f.relPath)) : join(target, f.relPath);
      if (!isInside(target, dest)) continue; // never write outside the folder
      if (existsSync(dest) && !force) {
        console.error(`${dest} exists; pass --force to overwrite.`);
        process.exitCode = 1;
        return;
      }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, f.content);
      written++;
    }
    console.log(`Wrote ${written} file${written === 1 ? "" : "s"} to ${target}`);
    return;
  }

  printSummary(unit);
  console.log(`\nRequest:\n${unit.request}`);
  if (unit.followUps.length) console.log(`\nFollow-ups:\n${unit.followUps.map((m) => `- ${m}`).join("\n")}`);
  if (unit.commit) console.log(`\nCommit: ${unit.commit.hash.slice(0, 10)} ${unit.commit.subject}`);
  if (unit.commands.length) console.log(`\nCommands:\n${unit.commands.map((c) => `  $ ${c}`).join("\n")}`);
  for (const f of unit.files) {
    const note = f.skipped ? `not kept: ${f.skipped}` : f.content === null ? "could not rebuild" : f.complete ? "" : "partial";
    console.log(`\n──── ${f.relPath}${note ? `  [${note}]` : ""}`);
    if (f.content !== null) console.log(f.content.replace(/\n$/, ""));
  }
}

function diskStatus(f: FileState): string {
  if (f.content === null) return "can't rebuild";
  if (!existsSync(f.path)) return "gone from disk";
  return readFileSync(f.path, "utf8") === f.content ? "matches disk" : "changed since";
}

function cmdRebuild(sessionPrefix: string | undefined, check: boolean): void {
  let found = 0;
  for (const adapter of ADAPTERS) for (const files of adapter.discover()) {
    const id = adapter.sessionIdOf(files);
    if (sessionPrefix && !id.startsWith(sessionPrefix)) continue;
    const session = adapter.parse(files);
    const rebuilt = rebuildFiles(session.events);
    if (rebuilt.length === 0) continue;
    found++;
    console.log(`\nsession ${session.sessionId}  ${session.cwd ?? "?"}`);
    for (const f of rebuilt) {
      const status = check ? `  [${diskStatus(f)}]` : f.complete ? "" : "  [incomplete]";
      console.log(`  ${f.path}  (${f.content?.length ?? "?"} chars, ${f.changes}x)${status}`);
    }
  }
  if (found === 0) console.log("No sessions with file changes found.");
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      "not-repo": { type: "string" },
      since: { type: "string" },
      limit: { type: "string" },
      out: { type: "string" },
      force: { type: "boolean", default: false },
      session: { type: "string" },
      check: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (values.version) {
    console.log(VERSION);
    return;
  }
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  switch (command) {
    case "setup":
      return setup({ dryRun: values["dry-run"], force: values.force, log: (l) => console.log(l) });
    case "mcp":
      runServer().catch((err: unknown) => {
        console.error(err);
        process.exit(1);
      });
      return;
    case "index":
      return cmdIndex();
    case "search":
      return cmdSearch(rest.join(" "), { ...values, notRepo: values["not-repo"] });
    case "show":
      if (!rest[0]) break;
      return cmdShow(rest[0], values.out, values.force);
    case "rebuild":
      return cmdRebuild(values.session, values.check);
  }
  console.log(USAGE);
  process.exitCode = 1;
}

main();
