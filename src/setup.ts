/**
 * `pastwork setup`: index existing sessions, register the MCP server with
 * the agents installed here, install the skill, and check that Claude Code
 * keeps its logs long enough. Every step can be previewed with --dry-run.
 *
 * Agent configuration is changed only through the agents' own CLIs
 * (`claude mcp add`, `codex mcp add`). Their config files are never edited
 * directly: Claude Code rewrites ~/.claude.json all the time.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { codexHome } from "./adapters/codex.js";
import { indexAll } from "./indexer.js";
import { pastworkHome, Store } from "./store.js";
import { VERSION } from "./version.js";

export interface SetupOptions {
  dryRun: boolean;
  force: boolean;
  log: (line: string) => void;
}

const isWindows = (platform: NodeJS.Platform) => platform === "win32";

/** The command an agent should run to start the pastwork MCP server. */
export function serverCommand(cliPath = fileURLToPath(import.meta.url), platform = process.platform): string[] {
  // Run through npx, pnpm dlx or bunx: those caches can be cleared, so register
  // a pinned npx command instead of a path inside them. On Windows npx is a
  // .cmd script, which agents can only start through cmd.
  if (/[/\\](?:_npx|dlx|\.bun[/\\]install[/\\]cache)[/\\]/.test(cliPath)) {
    const npx = ["npx", "-y", `pastwork@${VERSION}`, "mcp"];
    return isWindows(platform) ? ["cmd", "/c", ...npx] : npx;
  }
  return [process.execPath, cliPath, "mcp"];
}

/** One argument quoted for a POSIX shell. */
const shQuote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
/** One argument quoted for cmd.exe. */
export const cmdQuote = (a: string) => (/^[\w@+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`);
/** A command line as the user would type it on this platform. */
export const commandLine = (argv: string[], platform = process.platform) =>
  argv.map(isWindows(platform) ? cmdQuote : shQuote).join(" ");

function onPath(bin: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function run(bin: string, args: string[]): { ok: boolean; output: string } {
  try {
    const options = { encoding: "utf8" as const, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], timeout: 30_000 };
    // On Windows, CLIs installed with npm are .cmd scripts, which Node starts
    // only through a shell.
    const output = isWindows(process.platform)
      ? execFileSync(commandLine([bin, ...args]), { ...options, shell: true })
      : execFileSync(bin, args, options);
    return { ok: true, output };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` || e.message };
  }
}

function registerWith(agent: "claude" | "codex", cmd: string[], opts: SetupOptions): void {
  const { log } = opts;
  const addArgs =
    agent === "claude" ? ["mcp", "add", "--scope", "user", "pastwork", "--", ...cmd] : ["mcp", "add", "pastwork", "--", ...cmd];
  const shown = commandLine([agent, ...addArgs]);

  if (!onPath(agent)) {
    if (agent === "claude") {
      log("Claude Code CLI (`claude`) not found on PATH. To add pastwork to Claude Code, run:");
      log(`    ${shown}`);
      log("  or add this under \"mcpServers\" in a project's .mcp.json:");
      log(`    "pastwork": ${JSON.stringify({ command: cmd[0], args: cmd.slice(1) })}`);
    }
    return; // Codex not installed: nothing to do
  }

  const getArgs = ["mcp", "get", "pastwork"];
  const exists = run(agent, getArgs).ok;
  if (exists && !opts.force) {
    log(`${agent}: pastwork MCP server already registered (pass --force to register it again).`);
    return;
  }
  if (opts.dryRun) {
    log(`${agent}: would run: ${exists ? `${agent} mcp remove pastwork && ` : ""}${shown}`);
    return;
  }
  if (exists) run(agent, agent === "claude" ? ["mcp", "remove", "pastwork", "--scope", "user"] : ["mcp", "remove", "pastwork"]);
  const r = run(agent, addArgs);
  log(r.ok ? `${agent}: registered the pastwork MCP server.` : `${agent}: could not register pastwork:\n${r.output.trim()}`);
}

/** Skill folders of the agents on this machine: Claude Code's always, Codex's when Codex is installed. */
function skillTargets(): string[] {
  const claude = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const targets = [join(claude, "skills", "pastwork", "SKILL.md")];
  if (existsSync(codexHome())) targets.push(join(codexHome(), "skills", "pastwork", "SKILL.md"));
  return targets;
}

function installSkill(opts: SetupOptions, cliPath: string): void {
  const source = join(dirname(cliPath), "..", "plugin", "skills", "pastwork", "SKILL.md");
  if (!existsSync(source)) {
    opts.log(`Skill: ${source} is missing from this install; skipped.`);
    return;
  }
  for (const target of skillTargets()) installSkillAt(opts, source, target);
}

function installSkillAt(opts: SetupOptions, source: string, target: string): void {
  const text = readFileSync(source, "utf8");
  if (existsSync(target)) {
    if (readFileSync(target, "utf8") === text) {
      opts.log(`Skill: already installed at ${target}.`);
      return;
    }
    if (!opts.force) {
      opts.log(`Skill: ${target} exists and differs (edited by you?). Pass --force to replace it.`);
      return;
    }
  }
  if (opts.dryRun) {
    opts.log(`Skill: would write ${target}.`);
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  opts.log(`Skill: installed at ${target}.`);
}

/** Claude Code deletes session logs after cleanupPeriodDays (default 30). */
function checkLogRetention(log: (l: string) => void): void {
  const base = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const settingsPath = join(base, "settings.json");
  let days: unknown;
  try {
    days = (JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>).cleanupPeriodDays;
  } catch {
    days = undefined;
  }
  const n = typeof days === "number" ? days : 30;
  if (n > 90) return;
  log(
    `Log retention: Claude Code deletes session logs after ${n} days${days === undefined ? " (the default)" : ""}. ` +
      "pastwork keeps what it has indexed, but work from sessions it never saw is lost. To keep logs longer, add this to " +
      `${settingsPath}:\n    "cleanupPeriodDays": 3650`,
  );
}

export function setup(opts: SetupOptions, cliPath = fileURLToPath(import.meta.url)): void {
  const { log } = opts;
  if (opts.dryRun) log("Dry run: nothing will be changed.\n");

  if (opts.dryRun) {
    log(`Index: would index your session logs into ${pastworkHome()}.`);
  } else {
    const store = new Store();
    const r = indexAll(store);
    const c = store.counts();
    store.close();
    log(`Index: ${c.units} work units from ${r.sessions} sessions.`);
  }

  const cmd = serverCommand(cliPath);
  registerWith("claude", cmd, opts);
  registerWith("codex", cmd, opts);
  installSkill(opts, cliPath);
  checkLogRetention(log);
  if (!opts.dryRun) log("\nDone. Restart your agent so it picks up the MCP server and the skill.");
}
