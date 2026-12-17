/**
 * Pull the extras out of a work unit: packages it added, commands worth
 * repeating, names defined and imported in its code, and the commit that
 * holds it.
 */
import { execFileSync } from "node:child_process";
import { posix } from "node:path";

import { toPosix } from "./paths.js";

export interface Package {
  name: string;
  ecosystem: "npm" | "pip";
}

// ---------------------------------------------------------------- packages

/** Split a shell line into its simple commands. */
function segments(command: string): string[] {
  return command.split(/&&|\|\|?|;|\n/).map((s) => s.trim()).filter(Boolean);
}

/** Leading `NAME=value` settings and wrappers before the real command. */
const PREFIX = String.raw`(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo\s+)?(?:corepack\s+)?`;
const NPM_ADD = new RegExp(String.raw`^${PREFIX}(npm|pnpm|yarn|bun)(?:@\S+)?\s+(?:add|install|i)\b(.*)$`);
const PIP_ADD = new RegExp(String.raw`^${PREFIX}(?:python3?\s+-m\s+)?(?:pip3?|uv\s+pip|uv|poetry)\s+(?:install|add)\b(.*)$`);

/** npm package name from an install argument: "@a/b@^2" → "@a/b", "zod@3" → "zod". */
function npmName(arg: string): string | null {
  if (/^[./~]|:\/\/|^(?:git|file|link):/.test(arg)) return null;
  const at = arg.startsWith("@") ? arg.indexOf("@", 1) : arg.indexOf("@");
  const name = at > 0 ? arg.slice(0, at) : arg;
  return /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name) ? name : null;
}

function pipName(arg: string): string | null {
  if (/^[./~]|:\/\/|\.(?:txt|toml|whl)$/.test(arg)) return null;
  const name = arg.split(/[<>=!~\[;]/)[0]!.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ? name : null;
}

/** Packages installed by shell commands such as `pnpm add zod resend`. */
export function packagesFromCommands(commands: string[]): Package[] {
  const out: Package[] = [];
  for (const command of commands) {
    for (const seg of segments(command)) {
      const npm = NPM_ADD.exec(seg);
      const pip = npm ? null : PIP_ADD.exec(seg);
      const rest = npm?.[2] ?? pip?.[1];
      if (rest === undefined) continue;
      const args = rest
        .split(/\s+/)
        .map((a) => a.replace(/^["']|["']$/g, ""))
        .filter((a) => a && !a.startsWith("-"));
      // `pip install -r requirements.txt` and bare `npm install` add nothing new.
      if (pip && /\s-r\s/.test(` ${rest} `)) continue;
      for (const arg of args) {
        const name = npm ? npmName(arg) : pipName(arg);
        if (name) out.push({ name, ecosystem: npm ? "npm" : "pip" });
      }
    }
  }
  return out;
}

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

function npmDeps(json: string | null): Set<string> {
  const names = new Set<string>();
  if (!json) return names;
  try {
    const pkg = JSON.parse(json) as Record<string, unknown>;
    for (const field of DEP_FIELDS) {
      const deps = pkg[field];
      if (deps && typeof deps === "object") for (const n of Object.keys(deps)) names.add(n);
    }
  } catch {
    // not valid JSON (yet); nothing to read
  }
  return names;
}

/** Dependencies present in package.json after the unit but not before it. */
export function packagesFromManifest(before: string | null, after: string | null): Package[] {
  const had = npmDeps(before);
  return [...npmDeps(after)].filter((n) => !had.has(n)).map((name) => ({ name, ecosystem: "npm" }));
}

export function uniquePackages(pkgs: Package[]): Package[] {
  const seen = new Map<string, Package>();
  for (const p of pkgs) seen.set(`${p.ecosystem}:${p.name}`, p);
  return [...seen.values()];
}

// ---------------------------------------------------------------- commands

/**
 * Steps someone reusing the work would have to repeat: installing, scaffolding,
 * generating, migrating, starting services. Agents also run many one-off
 * commands to look around or test; those are not worth repeating.
 */
const SETUP_STEP = new RegExp(
  String.raw`^${PREFIX}(?:` +
    [
      String.raw`(?:npm|pnpm|yarn|bun)(?:@\S+)?\s+(?:add|install|i|init|create|dlx)\b`,
      String.raw`(?:npx|bunx|pnpx)\s+\S`,
      String.raw`(?:python3?\s+-m\s+)?(?:pip3?|uv\s+pip|uv|poetry)\s+(?:install|add|init)\b`,
      String.raw`(?:cargo\s+(?:add|new|init|install)|go\s+(?:get|mod\s+init|install))\b`,
      String.raw`(?:brew|apt|apt-get|dnf|pacman)\s+(?:install|-S)\b`,
      String.raw`docker(?:-compose|\s+compose)?\s+(?:run|compose|up|build|pull)\b`,
      String.raw`git\s+(?:init|clone|submodule\s+add)\b`,
      String.raw`(?:prisma|drizzle-kit|alembic|rails|php\s+artisan|dotnet\s+(?:new|add)|flutter\s+(?:create|pub\s+add)|dart\s+pub\s+add)\b`,
    ].join("|") +
    ")",
);

/** Setup steps that ran fine, each as its own simple command, deduplicated. */
export function setupSteps(commands: { command: string; ok: boolean }[], limit = 40): string[] {
  const out: string[] = [];
  for (const { command, ok } of commands) {
    if (!ok) continue;
    for (const seg of segments(command)) {
      // Drop output plumbing such as 2>&1; it is not part of the step.
      const step = seg.replace(/\s+\d?>&?\d?\s*\S*$/, "").trim();
      if (!SETUP_STEP.test(step) || step.length > 300 || out.includes(step)) continue;
      out.push(step);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------- identifiers

const DEFINITIONS: RegExp[] = [
  /\b(?:function\*?|class|interface|enum|struct|trait|def|fn)\s+([A-Za-z_$][\w$]*)/g,
  /\bexport\s+(?:default\s+)?(?:async\s+)?(?:const|let|var|type)\s+([A-Za-z_$][\w$]*)/g,
  /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/g, // Go
];
const IMPORTS: RegExp[] = [
  /\bfrom\s+["']([^"'./][^"']*)["']/g,
  /\brequire\(\s*["']([^"'./][^"']*)["']\s*\)/g,
  /\bimport\s+["']([^"'./][^"']*)["']/g,
  /^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/gm, // Python
  /^\s*import\s+([A-Za-z_][\w.]*)\s*$/gm, // Python
];

/** "@scope/pkg/sub" → "@scope/pkg", "node:fs" → "fs", "os.path" → "os" */
function importRoot(spec: string): string {
  const s = spec.replace(/^node:/, "");
  if (s.startsWith("@")) return s.split("/").slice(0, 2).join("/");
  return s.split(/[/.]/)[0]!;
}

export interface CodeNames {
  /** Names the code defines: functions, classes, types, exported constants. */
  defined: string[];
  /** Packages and modules the code imports. */
  imported: string[];
}

export function codeNames(contents: string[]): CodeNames {
  const defined = new Set<string>();
  const imported = new Set<string>();
  for (const text of contents) {
    for (const re of DEFINITIONS) for (const m of text.matchAll(re)) if (m[1]!.length > 2) defined.add(m[1]!);
    for (const re of IMPORTS) for (const m of text.matchAll(re)) imported.add(importRoot(m[1]!));
  }
  return { defined: [...defined], imported: [...imported] };
}

/** handleStripeWebhook → handle stripe webhook; user_profile-card.tsx → user profile card tsx */
export function splitWords(...names: string[]): string[] {
  const words = new Set<string>();
  for (const name of names) {
    const parts = name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[^A-Za-z0-9]+/);
    for (const p of parts) if (p.length > 1) words.add(p.toLowerCase());
  }
  return [...words];
}

// ---------------------------------------------------------------- commit

export interface Commit {
  hash: string;
  subject: string;
}

const HOUR = 3600_000;

/**
 * The commit that best holds the unit: among commits authored between the
 * unit's start and an hour after its end, on any branch, the one touching the
 * most of the unit's files. `files` are relative to `root`.
 *
 * Author dates are used because they survive rebases and message rewrites;
 * committer dates change. git's --since filters on the committer date, which
 * is never earlier than the author date, so it is safe as a first cut.
 */
export function findCommit(root: string, files: string[], startedAt: string, endedAt: string): Commit | null {
  if (files.length === 0) return null;
  const since = new Date(Date.parse(startedAt) - 60_000).toISOString();
  const from = Date.parse(startedAt) - 60_000;
  const to = Date.parse(endedAt) + HOUR;
  let log: string;
  try {
    log = execFileSync(
      "git",
      ["-C", root, "log", "--all", `--since=${since}`, "--format=%x1e%H%x1f%aI%x1f%s", "--name-only"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
    );
  } catch {
    return null;
  }
  // git prints paths with "/" on every platform.
  const wanted = new Set(files.map(toPosix));
  const wantedNames = new Set([...wanted].map((f) => posix.basename(f)));
  // Most matching files wins; on a tie the earliest commit, where the work first landed.
  let best: (Commit & { hits: number; at: number }) | null = null;
  for (const record of log.split("\x1e")) {
    const [head, ...rest] = record.trim().split("\n");
    if (!head) continue;
    const [hash, authored = "", subject = ""] = head.split("\x1f");
    const at = Date.parse(authored);
    if (!(at >= from && at <= to)) continue;
    const changed = rest.map((l) => l.trim()).filter(Boolean);
    const hits = changed.filter((f) => wanted.has(f)).length || (changed.some((f) => wantedNames.has(posix.basename(f))) ? 0.5 : 0);
    if (hash && hits > 0 && (!best || hits > best.hits || (hits === best.hits && at < best.at))) {
      best = { hash, subject, hits, at };
    }
  }
  return best ? { hash: best.hash, subject: best.subject } : null;
}
