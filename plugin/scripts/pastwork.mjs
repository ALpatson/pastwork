#!/usr/bin/env node
/**
 * Runs the pastwork CLI at the version this plugin was released with, so the
 * plugin and the package can't drift apart. Goes through node rather than
 * npx directly because .mcp.json can't vary by platform: on Windows npx is a
 * .cmd script, which can only be started through cmd.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"));
const npx = ["npx", "-y", `pastwork@${version}`, ...process.argv.slice(2)];
const [command, ...args] = process.platform === "win32" ? ["cmd", "/c", ...npx] : npx;

const child = spawn(command, args, { stdio: "inherit", windowsHide: true });
child.on("error", (err) => {
  console.error(`pastwork: could not start npx (${err.message}). pastwork needs Node.js 22.13 or newer.`);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
