import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import "../src/quiet.js";
import type { ParsedSession, SessionEvent } from "../src/adapters/types.js";
import { findCommit } from "../src/extract.js";
import { Store } from "../src/store.js";
import { splitUnits } from "../src/units.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

describe("index upgrade", () => {
  it("rebuilds the search index of a version 2 index from stored data alone", () => {
    const path = join(mkdtempSync(join(tmpdir(), "pw-upgrade-")), "index.db");
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE units (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, agent TEXT NOT NULL, idx INTEGER NOT NULL,
        title TEXT NOT NULL, request TEXT NOT NULL, follow_ups TEXT NOT NULL, reply TEXT NOT NULL,
        started_at TEXT NOT NULL, ended_at TEXT NOT NULL, repo TEXT, repo_root TEXT, branch TEXT,
        packages TEXT NOT NULL, commands TEXT NOT NULL, commit_hash TEXT, commit_subject TEXT, stack TEXT);
      CREATE TABLE unit_files (unit_id TEXT NOT NULL, path TEXT NOT NULL, rel_path TEXT NOT NULL, hash TEXT,
        created INTEGER NOT NULL, complete INTEGER NOT NULL, changes INTEGER NOT NULL, skipped TEXT);
      CREATE TABLE blobs (hash TEXT PRIMARY KEY, content TEXT NOT NULL);
      CREATE VIRTUAL TABLE units_fts USING fts5(unit_id UNINDEXED, title, request, reply, paths, code);
      INSERT INTO units VALUES ('old-1','s','claude-code',0,'payment callback','payment callback','[]','done',
        '2026-01-01','2026-01-01',NULL,NULL,NULL,'[]','[]',NULL,NULL,NULL);
      INSERT INTO unit_files VALUES ('old-1','/r/hook.ts','hook.ts','h1',1,1,1,NULL);
      INSERT INTO blobs VALUES ('h1','export function handleStripeWebhook() {}');
      PRAGMA user_version = 2;
    `);
    old.close();

    const store = new Store(path);
    // "webhook" is only in the code, which the old index never searched by word parts.
    expect(store.search("stripe webhook").map((u) => u.id)).toEqual(["old-1"]);
    expect(Number((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(4);
    store.close();
  });
});

describe("findCommit", () => {
  const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...env },
    });

  it("matches by author date, so a rewritten commit still matches its unit", () => {
    const repo = mkdtempSync(join(tmpdir(), "pw-git-"));
    git(repo, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "form.ts"), "x");
    const when = "2026-12-01T10:30:00Z";
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "Add form"], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when });
    // Rewrite the message much later: the committer date moves, the author date stays.
    git(repo, ["commit", "-q", "--amend", "-m", "Add contact form"], { GIT_COMMITTER_DATE: "2026-12-20T09:00:00Z" });

    const hit = findCommit(repo, ["form.ts"], "2026-12-01T10:00:00Z", "2026-12-01T10:20:00Z");
    expect(hit?.subject).toBe("Add contact form");
    // A later commit touching the same file ties on files; the earlier one wins.
    writeFileSync(join(repo, "form.ts"), "y");
    git(repo, ["commit", "-q", "-am", "Tweak form"], { GIT_AUTHOR_DATE: "2026-12-01T10:50:00Z", GIT_COMMITTER_DATE: "2026-12-01T10:50:00Z" });
    expect(findCommit(repo, ["form.ts"], "2026-12-01T10:00:00Z", "2026-12-01T10:20:00Z")?.subject).toBe("Add contact form");
    // A unit from another day does not claim it.
    expect(findCommit(repo, ["form.ts"], "2026-12-05T10:00:00Z", "2026-12-05T10:20:00Z")).toBeNull();
  });
});

describe("unit summaries", () => {
  it("joins the agent's last message of each turn", () => {
    let n = 0;
    const base = () => ({ uuid: `x${n}`, ts: `2026-12-01T10:00:${String(n++).padStart(2, "0")}Z`, sidechain: false });
    const events: SessionEvent[] = [
      { kind: "user_message", ...base(), source: "typed", text: "add a parser for logs", cwd: null, gitBranch: null },
      { kind: "assistant_text", ...base(), text: "Looking at the format." },
      { kind: "file_change", ...base(), tool: "Write", path: "/r/p.ts", before: null, after: "p", patch: null, replace: null, userModified: false },
      { kind: "assistant_text", ...base(), text: "Wrote the log parser." },
      { kind: "user_message", ...base(), source: "typed", text: "yes, now add tests", cwd: null, gitBranch: null },
      { kind: "assistant_text", ...base(), text: "Added 5 tests." },
    ];
    const session: ParsedSession = { agent: "claude-code", sessionId: "s", sourceFiles: [], cwd: null, gitBranch: null, startedAt: null, endedAt: null, events };
    expect(splitUnits(session)[0]!.summaries).toBe("Wrote the log parser.\n\nAdded 5 tests.");
  });
});
