/**
 * The local index: one SQLite file (default ~/.pastwork/index.db) holding
 * work units, their files and a full-text index over them. File contents are
 * stored once per distinct content (by sha256) in `blobs`. Uses Node's
 * built-in node:sqlite, so there is no native module to build.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// Loaded on first use rather than imported, so quiet.ts has already hidden the
// "SQLite is experimental" warning by then (a bundled import would run first).
const require = createRequire(import.meta.url);
const loadSqlite = () => require("node:sqlite") as typeof import("node:sqlite");

import { codeNames, splitWords, type Package } from "./extract.js";
import { redact, redactProse } from "./redact.js";
import type { Stack } from "./stack.js";

export function pastworkHome(): string {
  return process.env.PASTWORK_HOME ?? join(homedir(), ".pastwork");
}

export interface StoredFile {
  path: string;
  /** Path relative to the repo root (or the session folder), else absolute. */
  relPath: string;
  created: boolean;
  complete: boolean;
  changes: number;
  /** Why the content was not kept, if so. */
  skipped: string | null;
  /** Null when not kept or not rebuildable. */
  content: string | null;
}

export interface StoredUnit {
  id: string;
  sessionId: string;
  agent: string;
  index: number;
  title: string;
  request: string;
  followUps: string[];
  reply: string;
  startedAt: string;
  endedAt: string;
  repo: string | null;
  repoRoot: string | null;
  branch: string | null;
  packages: Package[];
  commands: string[];
  commit: { hash: string; subject: string } | null;
  /** Dependencies of the unit's project when it was indexed. */
  stack: Stack | null;
  files: StoredFile[];
  /** The agent's message at the end of each turn of the unit: what it did, in its words. */
  summaries: string;
}

export type UnitSummary = Omit<StoredUnit, "files" | "summaries" | "followUps" | "reply"> & {
  files: Omit<StoredFile, "content">[];
};

export interface SearchOptions {
  /** Only this repo: owner/name, a name, or a root path. */
  repo?: string;
  /** Leave out this repo (the one the agent is working in now). */
  excludeRepo?: string;
  /** Only units that ended at or after this ISO date. */
  since?: string;
  limit?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  agent      TEXT NOT NULL,
  signature  TEXT NOT NULL,
  indexed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS units (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL,
  agent          TEXT NOT NULL,
  idx            INTEGER NOT NULL,
  title          TEXT NOT NULL,
  request        TEXT NOT NULL,
  follow_ups     TEXT NOT NULL,
  reply          TEXT NOT NULL,
  started_at     TEXT NOT NULL,
  ended_at       TEXT NOT NULL,
  repo           TEXT,
  repo_root      TEXT,
  branch         TEXT,
  packages       TEXT NOT NULL,
  commands       TEXT NOT NULL,
  commit_hash    TEXT,
  commit_subject TEXT,
  stack          TEXT,
  summaries      TEXT
);
CREATE INDEX IF NOT EXISTS units_session ON units(session_id);
CREATE INDEX IF NOT EXISTS units_ended ON units(ended_at);
CREATE TABLE IF NOT EXISTS unit_files (
  unit_id  TEXT NOT NULL,
  path     TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  hash     TEXT,
  created  INTEGER NOT NULL,
  complete INTEGER NOT NULL,
  changes  INTEGER NOT NULL,
  skipped  TEXT
);
CREATE INDEX IF NOT EXISTS unit_files_unit ON unit_files(unit_id);
CREATE TABLE IF NOT EXISTS blobs (
  hash    TEXT PRIMARY KEY,
  content TEXT NOT NULL
);
`;

/**
 * Full-text index. Every column is derived from the units and blobs tables,
 * so it can be rebuilt at any time without the original session logs.
 */
const FTS = `CREATE VIRTUAL TABLE IF NOT EXISTS units_fts USING fts5(
  unit_id UNINDEXED, title, request, followups, summaries, paths, code
)`;
/** bm25 weights, in column order. Follow-ups are long and mostly chatter. */
const FTS_WEIGHTS = "0, 4, 3, 0.5, 1.5, 2, 3";

/** Common words that would match almost every unit. */
const STOP_WORDS = new Set(
  ("a an and are as at be before but by can could did do does for from had has have how i if in into is it its " +
    "me my of on or our previous previously so that the their them then there this to us was we were what when " +
    "where which while who why will with would you your").split(" "),
);

/** Turn free text into an FTS5 query: each word as a prefix match, any may match. */
export function ftsQuery(text: string): string | null {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(
    (w) => w.length > 1 && !STOP_WORDS.has(w),
  );
  if (words.length === 0) return null;
  return [...new Set(words)].map((w) => `"${w}"*`).join(" OR ");
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

type Row = Record<string, unknown>;

export class Store {
  readonly db: DatabaseSync;

  constructor(path = join(pastworkHome(), "index.db")) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new (loadSqlite().DatabaseSync)(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;");
    this.db.exec(SCHEMA);
    this.db.exec(FTS);
    this.migrate();
  }

  /**
   * Bring an index made by an older version up to date. user_version counts
   * the migrations applied; version 1 is the milestone 3 schema.
   */
  private migrate(): void {
    const version = Number((this.db.prepare("PRAGMA user_version").get() as Row).user_version);
    const columns = (this.db.prepare("PRAGMA table_info(units)").all() as Row[]).map((c) => String(c.name));
    if (version < 2 && !columns.includes("stack")) this.db.exec("ALTER TABLE units ADD COLUMN stack TEXT");
    if (version < 2) this.db.exec("PRAGMA user_version = 2");
    if (version < 3) {
      // v3: summaries column, and a search index with more columns.
      if (!columns.includes("summaries")) this.db.exec("ALTER TABLE units ADD COLUMN summaries TEXT");
      this.db.exec("DROP TABLE IF EXISTS units_fts");
      this.db.exec(FTS);
      for (const { id } of this.db.prepare("SELECT id FROM units").all() as Row[]) this.writeSearchRow(String(id));
      this.db.exec("PRAGMA user_version = 3");
    }
    if (version < 4) this.reRedact();
  }

  /**
   * v4: secret patterns were widened. Units whose logs are gone can't be
   * re-indexed, so apply the current rules to everything already stored.
   * A changed blob moves to the hash of its new content.
   */
  private reRedact(): void {
    const db = this.db;
    db.exec("BEGIN");
    try {
      const prose = (v: unknown) => (v === null ? null : redactProse(String(v)));
      const list = (v: unknown, f: (s: string) => string) => JSON.stringify((JSON.parse(String(v)) as string[]).map(f));
      const update = db.prepare(
        "UPDATE units SET title = ?, request = ?, follow_ups = ?, reply = ?, commands = ?, summaries = ? WHERE id = ?",
      );
      for (const u of db.prepare("SELECT * FROM units").all() as Row[]) {
        update.run(
          prose(u.title), prose(u.request), list(u.follow_ups, redactProse), prose(u.reply),
          list(u.commands, redact), prose(u.summaries), String(u.id),
        );
      }
      for (const { hash, content } of db.prepare("SELECT hash, content FROM blobs").all() as Row[]) {
        const clean = redact(String(content));
        if (clean === content) continue;
        const next = sha256(clean);
        db.prepare("INSERT OR IGNORE INTO blobs VALUES (?,?)").run(next, clean);
        db.prepare("UPDATE unit_files SET hash = ? WHERE hash = ?").run(next, String(hash));
        db.prepare("DELETE FROM blobs WHERE hash = ?").run(String(hash));
      }
      for (const { id } of db.prepare("SELECT id FROM units").all() as Row[]) this.writeSearchRow(String(id));
      db.exec("PRAGMA user_version = 4");
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  /** (Re)build the search row of one unit from what is stored about it. */
  private writeSearchRow(id: string): void {
    const u = this.db.prepare("SELECT * FROM units WHERE id = ?").get(id) as Row | undefined;
    if (!u) return;
    const files = this.db
      .prepare("SELECT f.rel_path, b.content FROM unit_files f LEFT JOIN blobs b ON b.hash = f.hash WHERE f.unit_id = ?")
      .all(id) as Row[];
    const paths = files.map((f) => String(f.rel_path));
    const names = codeNames(files.flatMap((f) => (f.content === null ? [] : [String(f.content)])));
    const packages = (JSON.parse(String(u.packages)) as Package[]).map((p) => p.name);
    this.db.prepare("DELETE FROM units_fts WHERE unit_id = ?").run(id);
    this.db.prepare("INSERT INTO units_fts VALUES (?,?,?,?,?,?,?)").run(
      id,
      String(u.title),
      String(u.request),
      (JSON.parse(String(u.follow_ups)) as string[]).join("\n"),
      String(u.summaries ?? u.reply),
      [...paths, ...splitWords(...paths)].join(" "),
      [...names.defined, ...splitWords(...names.defined), ...names.imported, ...packages].join(" "),
    );
  }

  close(): void {
    this.db.close();
  }

  signature(sessionId: string): string | null {
    const row = this.db.prepare("SELECT signature FROM sessions WHERE session_id = ?").get(sessionId) as Row | undefined;
    return row ? String(row.signature) : null;
  }

  /** Replace everything stored for a session with `units`, in one transaction. */
  replaceSession(sessionId: string, agent: string, signature: string, units: StoredUnit[]): void {
    const db = this.db;
    db.exec("BEGIN");
    try {
      const old = db.prepare("SELECT id FROM units WHERE session_id = ?").all(sessionId) as Row[];
      for (const { id } of old) {
        db.prepare("DELETE FROM unit_files WHERE unit_id = ?").run(String(id));
        db.prepare("DELETE FROM units_fts WHERE unit_id = ?").run(String(id));
      }
      db.prepare("DELETE FROM units WHERE session_id = ?").run(sessionId);

      const insertUnit = db.prepare(`INSERT INTO units VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      const insertFile = db.prepare(`INSERT INTO unit_files VALUES (?,?,?,?,?,?,?,?)`);
      const insertBlob = db.prepare(`INSERT OR IGNORE INTO blobs VALUES (?,?)`);
      for (const u of units) {
        insertUnit.run(
          u.id, sessionId, u.agent, u.index, u.title, u.request, JSON.stringify(u.followUps), u.reply,
          u.startedAt, u.endedAt, u.repo, u.repoRoot, u.branch, JSON.stringify(u.packages),
          JSON.stringify(u.commands), u.commit?.hash ?? null, u.commit?.subject ?? null,
          u.stack ? JSON.stringify(u.stack) : null, u.summaries,
        );
        for (const f of u.files) {
          let hash: string | null = null;
          if (f.content !== null) {
            hash = sha256(f.content);
            insertBlob.run(hash, f.content);
          }
          insertFile.run(u.id, f.path, f.relPath, hash, Number(f.created), Number(f.complete), f.changes, f.skipped);
        }
        this.writeSearchRow(u.id);
      }
      db.prepare(
        `INSERT INTO sessions VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
           signature = excluded.signature, indexed_at = excluded.indexed_at, agent = excluded.agent`,
      ).run(sessionId, agent, signature, new Date().toISOString());
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Delete file contents no unit points to any more. */
  pruneBlobs(): number {
    const r = this.db.prepare("DELETE FROM blobs WHERE hash NOT IN (SELECT hash FROM unit_files WHERE hash IS NOT NULL)").run();
    return Number(r.changes);
  }

  counts(): { sessions: number; units: number; files: number } {
    const n = (sql: string) => Number((this.db.prepare(sql).get() as Row).n);
    return {
      sessions: n("SELECT count(*) AS n FROM sessions"),
      units: n("SELECT count(*) AS n FROM units"),
      files: n("SELECT count(*) AS n FROM unit_files"),
    };
  }

  search(text: string, opts: SearchOptions = {}): UnitSummary[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    // Match a repo by owner/name, by bare name, or by root path. coalesce keeps
    // units with no repo from turning NOT (...) into NULL and vanishing.
    const repoMatch =
      "(coalesce(u.repo,'') = ? OR coalesce(u.repo_root,'') = ? OR coalesce(u.repo,'') LIKE ? OR coalesce(u.repo_root,'') LIKE ?)";
    const repoArgs = (r: string) => [r, r, `%/${r}`, `%/${r}`];
    if (opts.repo) {
      where.push(repoMatch);
      args.push(...repoArgs(opts.repo));
    }
    if (opts.excludeRepo) {
      where.push(`NOT ${repoMatch}`);
      args.push(...repoArgs(opts.excludeRepo));
    }
    if (opts.since) {
      where.push("u.ended_at >= ?");
      args.push(opts.since);
    }
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
    const query = ftsQuery(text);
    const filter = where.length ? `AND ${where.join(" AND ")}` : "";

    const rows = query
      ? (this.db
          .prepare(
            `SELECT u.*, bm25(units_fts, ${FTS_WEIGHTS}) AS score
             FROM units_fts JOIN units u ON u.id = units_fts.unit_id
             WHERE units_fts MATCH ? ${filter}
             ORDER BY score LIMIT ?`,
          )
          .all(query, ...args, limit) as Row[])
      : (this.db
          .prepare(`SELECT u.* FROM units u WHERE 1 ${filter} ORDER BY u.ended_at DESC LIMIT ?`)
          .all(...args, limit) as Row[]);
    return rows.map((r) => this.summary(r));
  }

  /** A unit with its file contents. `id` may be given in full or as a unique prefix. */
  getUnit(id: string): StoredUnit | null {
    const rows = this.db.prepare("SELECT * FROM units WHERE id = ? OR id LIKE ? LIMIT 2").all(id, `${id}%`) as Row[];
    const row = rows.find((r) => r.id === id) ?? (rows.length === 1 ? rows[0] : undefined);
    if (!row) return null;
    const files = this.db
      .prepare(
        `SELECT f.*, b.content FROM unit_files f LEFT JOIN blobs b ON b.hash = f.hash
         WHERE f.unit_id = ? ORDER BY f.rel_path`,
      )
      .all(String(row.id)) as Row[];
    return {
      ...this.summary(row),
      followUps: JSON.parse(String(row.follow_ups)) as string[],
      reply: String(row.reply),
      files: files.map((f) => ({ ...fileOf(f), content: f.content === null ? null : String(f.content) })),
      summaries: String(row.summaries ?? row.reply),
    };
  }

  private summary(r: Row): UnitSummary {
    const files = this.db
      .prepare("SELECT * FROM unit_files WHERE unit_id = ? ORDER BY rel_path")
      .all(String(r.id)) as Row[];
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      agent: String(r.agent),
      index: Number(r.idx),
      title: String(r.title),
      request: String(r.request),
      startedAt: String(r.started_at),
      endedAt: String(r.ended_at),
      repo: r.repo === null ? null : String(r.repo),
      repoRoot: r.repo_root === null ? null : String(r.repo_root),
      branch: r.branch === null ? null : String(r.branch),
      packages: JSON.parse(String(r.packages)) as Package[],
      commands: JSON.parse(String(r.commands)) as string[],
      commit: r.commit_hash ? { hash: String(r.commit_hash), subject: String(r.commit_subject ?? "") } : null,
      stack: r.stack ? (JSON.parse(String(r.stack)) as Stack) : null,
      files: files.map(fileOf),
    };
  }
}

function fileOf(f: Row): Omit<StoredFile, "content"> {
  return {
    path: String(f.path),
    relPath: String(f.rel_path),
    created: f.created === 1,
    complete: f.complete === 1,
    changes: Number(f.changes),
    skipped: f.skipped === null ? null : String(f.skipped),
  };
}
