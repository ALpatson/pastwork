/**
 * A project's stack: its dependencies and a few setup facts. pastwork saves
 * the stack of a unit's project when it indexes the unit, so later it can
 * tell an agent what differs between that project and the one it is in now
 * ("past code used stripe 14, this project has no stripe; past project was
 * CommonJS, this one is ESM").
 */
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";

export interface Stack {
  /** npm dependencies (all kinds), name → version range. */
  npm: Record<string, string>;
  /** Python dependencies, normalized name → version spec ("" when none). */
  pip: Record<string, string>;
  typescript: boolean;
  /** From package.json "type". Null when there is no package.json. */
  moduleType: "esm" | "cjs" | null;
  /** package.json engines.node, if set. */
  node: string | null;
}

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/** Python names compare case-insensitively with - and _ treated alike. */
export const pyName = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "_");

function readText(root: string, name: string, override?: Map<string, string>): string | null {
  const fromUnit = override?.get(name);
  if (fromUnit !== undefined) return fromUnit;
  const path = join(root, name);
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

function parseRequirements(text: string, into: Record<string, string>): void {
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line || line.startsWith("-")) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/.exec(line);
    if (m) into[pyName(m[1]!)] = m[2]!.split(";")[0]!.trim();
  }
}

function parsePyproject(text: string, into: Record<string, string>): void {
  // [project] dependencies = ["fastapi>=0.110", ...]
  const list = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(text)?.[1];
  if (list) parseRequirements([...list.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]).join("\n"), into);
  // [tool.poetry.dependencies] name = "^1.2"
  const poetry = /\[tool\.poetry\.(?:group\.\w+\.)?dependencies\]([\s\S]*?)(?:\n\[|$)/g;
  for (const section of text.matchAll(poetry)) {
    for (const m of section[1]!.matchAll(/^\s*([A-Za-z0-9][\w.-]*)\s*=\s*(?:"([^"]*)"|\{[^}]*version\s*=\s*"([^"]*)")/gm)) {
      if (m[1]!.toLowerCase() !== "python") into[pyName(m[1]!)] = m[2] ?? m[3] ?? "";
    }
  }
}

/**
 * The stack of the project at `root`. Manifests in `override` (relative path
 * → content, from the unit's own files) win over what is on disk now.
 * Null when the project has no manifest at all.
 */
export function readStack(root: string, override?: Map<string, string>): Stack | null {
  const pkgText = readText(root, "package.json", override);
  const reqText = readText(root, "requirements.txt", override);
  const pyText = readText(root, "pyproject.toml", override);
  if (pkgText === null && reqText === null && pyText === null) return null;

  const stack: Stack = { npm: {}, pip: {}, typescript: false, moduleType: null, node: null };
  if (pkgText !== null) {
    try {
      const pkg = JSON.parse(pkgText) as Record<string, unknown>;
      for (const field of DEP_FIELDS) {
        const deps = pkg[field];
        if (deps && typeof deps === "object") {
          for (const [name, version] of Object.entries(deps)) stack.npm[name] = String(version);
        }
      }
      stack.moduleType = pkg.type === "module" ? "esm" : "cjs";
      const engines = pkg.engines as Record<string, unknown> | undefined;
      stack.node = typeof engines?.node === "string" ? engines.node : null;
    } catch {
      // unreadable package.json: leave npm empty
    }
  }
  if (reqText !== null) parseRequirements(reqText, stack.pip);
  if (pyText !== null) parsePyproject(pyText, stack.pip);
  stack.typescript = "typescript" in stack.npm || readText(root, "tsconfig.json", override) !== null;
  return stack;
}

/** The first number in a version range: "^14.2.0" → 14, ">=0.110" → 0. */
function major(range: string): number | null {
  const m = /(\d+)/.exec(range);
  return m ? Number(m[1]) : null;
}

const NODE_BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));
const PY_STDLIB = new Set(
  ("os sys re json time datetime math random typing pathlib subprocess logging collections functools itertools " +
    "asyncio dataclasses enum abc io csv hashlib uuid base64 tempfile shutil glob argparse unittest copy string " +
    "textwrap threading queue socket http urllib email sqlite3 decimal fractions statistics contextlib inspect").split(" "),
);

/**
 * What an agent should know before reusing code written in the `past` project
 * inside the `here` project, as Markdown. `imports` are the packages the
 * past code imports.
 */
export function compareStacks(past: Stack | null, here: Stack | null, imports: string[], herePath: string): string {
  const out: string[] = [];
  if (!past) out.push("No dependency information was saved for the past project.");
  if (!here) out.push(`No package.json, pyproject.toml or requirements.txt found in ${herePath}.`);
  if (!past || !here) return out.join("\n");

  const npmImports = imports.filter((i) => !NODE_BUILTINS.has(i) && (i in past.npm || i.startsWith("@") || !(pyName(i) in past.pip)));
  const pyImports = imports.filter((i) => pyName(i) in past.pip && !(i in past.npm));

  const rows: string[] = [];
  for (const name of npmImports) {
    if (NODE_BUILTINS.has(name)) continue;
    const was = past.npm[name];
    const now = here.npm[name];
    if (was === undefined && now === undefined) continue; // a local alias or a path we can't place
    if (now === undefined) rows.push(`- ${name}: past ${was}, **missing here** (install it)`);
    else if (was === undefined) rows.push(`- ${name}: here ${now}`);
    else if (major(was) !== major(now)) rows.push(`- ${name}: past ${was}, here ${now} (**different major version**: check the API)`);
    else rows.push(`- ${name}: past ${was}, here ${now} (same major version)`);
  }
  for (const name of pyImports) {
    if (PY_STDLIB.has(name)) continue;
    const key = pyName(name);
    const was = past.pip[key] ?? "";
    const now = here.pip[key];
    if (now === undefined) rows.push(`- ${name} (Python): past ${was || "any version"}, **missing here** (install it)`);
    else rows.push(`- ${name} (Python): past ${was || "any"}, here ${now || "any"}`);
  }
  out.push("## Packages the past code imports", rows.length ? rows.join("\n") : "- none outside the standard library");

  const importSet = new Set(imports);
  const shifted = Object.keys(past.npm)
    .filter((n) => !importSet.has(n) && n in here.npm && major(past.npm[n]!) !== major(here.npm[n]!))
    .slice(0, 15)
    .map((n) => `- ${n}: past ${past.npm[n]}, here ${here.npm[n]}`);
  if (shifted.length) out.push("", "## Other shared dependencies on a different major version", shifted.join("\n"));

  const setup: string[] = [];
  if (past.typescript !== here.typescript) {
    setup.push(`- Past project ${past.typescript ? "used" : "did not use"} TypeScript; this one ${here.typescript ? "does" : "does not"}.`);
  }
  if (past.moduleType && here.moduleType && past.moduleType !== here.moduleType) {
    setup.push(`- Past project was ${past.moduleType.toUpperCase()}, this one is ${here.moduleType.toUpperCase()}: adjust import/require and exports.`);
  }
  if (past.node && here.node && past.node !== here.node) setup.push(`- Node engines: past ${past.node}, here ${here.node}.`);
  if (setup.length) out.push("", "## Project setup", setup.join("\n"));
  return out.join("\n");
}
