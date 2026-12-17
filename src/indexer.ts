/**
 * Read every session the adapters know about and keep the index up to date.
 * A session is re-read only when one of its log files changed size or time,
 * and then all of its units are replaced. Units of sessions whose logs were
 * deleted (Claude Code removes them after 30 days by default) stay in the
 * index: that is the point of keeping the file contents.
 */
import { statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { claudeCode } from "./adapters/claude-code.js";
import { codex } from "./adapters/codex.js";
import type { Adapter, SessionFiles } from "./adapters/types.js";
import {
  findCommit,
  setupSteps,
  packagesFromCommands,
  packagesFromManifest,
  uniquePackages,
} from "./extract.js";
import { redact } from "./redact.js";
import { findRepo, relativeTo, type RepoInfo } from "./repo.js";
import { readStack } from "./stack.js";
import type { Store, StoredUnit } from "./store.js";
import { splitUnits, type WorkUnit } from "./units.js";

export const ADAPTERS: Adapter[] = [claudeCode, codex];

export interface IndexReport {
  sessions: number;
  updated: number;
  units: number;
  errors: { file: string; message: string }[];
}

/** Size and modification time of every log file of a session. */
export function signatureOf(files: SessionFiles): string {
  return [files.main, ...files.subagents]
    .map((f) => {
      try {
        const s = statSync(f);
        return `${f}:${s.size}:${Math.floor(s.mtimeMs)}`;
      } catch {
        return `${f}:gone`;
      }
    })
    .join("|");
}

/** The repo most of the unit's files are in, else the one around its folder. */
function unitRepo(unit: WorkUnit): RepoInfo | null {
  const votes = new Map<string, { info: RepoInfo; n: number }>();
  for (const f of unit.files) {
    const info = findRepo(f.path);
    if (!info) continue;
    const v = votes.get(info.root) ?? { info, n: 0 };
    v.n++;
    votes.set(info.root, v);
  }
  const best = [...votes.values()].sort((a, b) => b.n - a.n)[0];
  if (best) return best.info;
  // findRepo starts from the folder of the path it gets, so name a file inside cwd.
  return unit.cwd ? findRepo(join(unit.cwd, "_")) : null;
}

/** Deepest folder holding all the unit's files, for units outside any repo. */
function commonFolder(paths: string[]): string | null {
  if (paths.length === 0) return null;
  let common = dirname(paths[0]!);
  for (const p of paths) while (common !== "/" && !p.startsWith(`${common}/`)) common = dirname(common);
  return common;
}

/**
 * `sessionId` is the log file's own id. It can differ from the id inside the
 * log: a resumed or forked session starts with lines copied from the original.
 */
export function toStoredUnit(unit: WorkUnit, sessionId = unit.sessionId): StoredUnit {
  const repo = unitRepo(unit);
  const base = repo?.root ?? unit.cwd ?? commonFolder(unit.files.map((f) => f.path));
  const files = unit.files.map((f) => ({
    path: f.path,
    relPath: relativeTo(base, f.path),
    created: f.created,
    complete: f.complete,
    changes: f.changes,
    skipped: f.skipped,
    content: f.skipped || f.content === null ? null : redact(f.content),
  }));

  const manifestPackages = unit.files
    .filter((f) => basename(f.path) === "package.json")
    .flatMap((f) => packagesFromManifest(unit.manifestsBefore.get(f.path) ?? null, f.content));
  const packages = uniquePackages([
    ...packagesFromCommands(unit.commands.filter((c) => c.ok).map((c) => c.command)),
    ...manifestPackages,
  ]);

  // The project's stack, with the unit's own versions of the manifests
  // winning over what is on disk now.
  const manifests = new Map(
    files.flatMap((f) =>
      f.content !== null && ["package.json", "requirements.txt", "pyproject.toml", "tsconfig.json"].includes(f.relPath)
        ? [[f.relPath, f.content] as const]
        : [],
    ),
  );
  const stack = base ? readStack(base, manifests) : null;

  const commit = repo
    ? findCommit(repo.root, files.map((f) => f.relPath), unit.startedAt, unit.endedAt)
    : null;

  return {
    id: `${sessionId.slice(0, 8)}-${unit.index + 1}`,
    sessionId,
    agent: unit.agent,
    index: unit.index,
    title: redact(unit.title),
    request: redact(unit.request),
    followUps: unit.followUps.map(redact),
    reply: redact(unit.reply),
    startedAt: unit.startedAt,
    endedAt: unit.endedAt,
    repo: repo?.key ?? null,
    repoRoot: repo?.root ?? base,
    branch: unit.gitBranch,
    packages,
    commands: setupSteps(unit.commands).map(redact),
    commit,
    stack,
    files,
    summaries: redact(unit.summaries),
  };
}

export function indexAll(store: Store, adapters: Adapter[] = ADAPTERS): IndexReport {
  const report: IndexReport = { sessions: 0, updated: 0, units: 0, errors: [] };
  for (const adapter of adapters) {
    for (const files of adapter.discover()) {
      report.sessions++;
      const id = adapter.sessionIdOf(files);
      const signature = signatureOf(files);
      if (store.signature(id) === signature) continue;
      try {
        const session = adapter.parse(files);
        const units = splitUnits(session).map((u) => toStoredUnit(u, id));
        store.replaceSession(id, adapter.agent, signature, units);
        report.updated++;
        report.units += units.length;
      } catch (err) {
        report.errors.push({ file: files.main, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  store.pruneBlobs();
  return report;
}
