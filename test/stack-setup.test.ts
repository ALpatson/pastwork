import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { serverCommand, setup } from "../src/setup.js";
import { readStack } from "../src/stack.js";

describe("readStack", () => {
  it("reads npm dependencies, module type and TypeScript", () => {
    const dir = mkdtempSync(join(tmpdir(), "stack-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ type: "module", engines: { node: ">=22" }, dependencies: { react: "^19" }, devDependencies: { typescript: "^5" } }),
    );
    expect(readStack(dir)).toEqual({
      npm: { react: "^19", typescript: "^5" },
      pip: {},
      typescript: true,
      moduleType: "esm",
      node: ">=22",
    });
  });

  it("reads requirements.txt and pyproject.toml, normalizing names", () => {
    const dir = mkdtempSync(join(tmpdir(), "stack-"));
    writeFileSync(join(dir, "requirements.txt"), "# web\nFastAPI>=0.110\nuvicorn[standard]==0.30 ; python_version>'3.9'\n-r other.txt\n");
    writeFileSync(
      join(dir, "pyproject.toml"),
      '[project]\nname = "x"\ndependencies = [\n  "httpx>=0.27",\n  "Pydantic-Settings",\n]\n\n[tool.poetry.dependencies]\npython = "^3.12"\nsqlalchemy = { version = "^2.0", extras = ["asyncio"] }\n',
    );
    expect(readStack(dir)!.pip).toEqual({
      fastapi: ">=0.110",
      uvicorn: "==0.30",
      httpx: ">=0.27",
      pydantic_settings: "",
      sqlalchemy: "^2.0",
    });
  });

  it("lets the unit's own manifest win over the file on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "stack-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { old: "1" } }));
    const stack = readStack(dir, new Map([["package.json", JSON.stringify({ dependencies: { fresh: "2" } })]]));
    expect(stack!.npm).toEqual({ fresh: "2" });
  });

  it("is null for a folder with no manifest", () => {
    expect(readStack(mkdtempSync(join(tmpdir(), "stack-")))).toBeNull();
  });
});

describe("setup", () => {
  it("runs the MCP server with node and the CLI path, or npx when run from the npx cache", () => {
    expect(serverCommand("/home/me/pastwork/dist/cli.js")).toEqual([process.execPath, "/home/me/pastwork/dist/cli.js", "mcp"]);
    expect(serverCommand("/home/me/.npm/_npx/abc/node_modules/pastwork/dist/cli.js", "linux")).toEqual([
      "npx", "-y", expect.stringMatching(/^pastwork@\d/), "mcp",
    ]);
    expect(serverCommand("/home/me/.cache/pnpm/dlx/xyz/node_modules/pastwork/dist/cli.js", "linux")[0]).toBe("npx");
    expect(serverCommand("/home/me/.bun/install/cache/pastwork@0.1.0/dist/cli.js", "linux")[0]).toBe("npx");
  });

  it("installs the skill and warns about log retention, changing nothing on a dry run", () => {
    const claude = mkdtempSync(join(tmpdir(), "setup-claude-"));
    const pkg = mkdtempSync(join(tmpdir(), "setup-pkg-"));
    mkdirSync(join(pkg, "plugin", "skills", "pastwork"), { recursive: true });
    mkdirSync(join(pkg, "dist"));
    writeFileSync(join(pkg, "plugin", "skills", "pastwork", "SKILL.md"), "---\nname: pastwork\n---\nbody\n");
    const before = process.env.CLAUDE_CONFIG_DIR;
    const home = process.env.PASTWORK_HOME;
    const codexBefore = process.env.CODEX_HOME;
    const codexHome = join(claude, "codex");
    mkdirSync(codexHome); // Codex is installed
    process.env.CODEX_HOME = codexHome;
    process.env.CLAUDE_CONFIG_DIR = claude;
    process.env.PASTWORK_HOME = join(claude, "pw");
    const PATH = process.env.PATH;
    process.env.PATH = "/nonexistent"; // no claude or codex CLI
    try {
      const dry: string[] = [];
      setup({ dryRun: true, force: false, log: (l) => dry.push(l) }, join(pkg, "dist", "cli.js"));
      expect(dry.join("\n")).toContain("Skill: would write");
      expect(dry.join("\n")).toContain(`would index your session logs into ${join(claude, "pw")}.`);
      expect(() => readFileSync(join(claude, "skills", "pastwork", "SKILL.md"))).toThrow();

      const real: string[] = [];
      setup({ dryRun: false, force: false, log: (l) => real.push(l) }, join(pkg, "dist", "cli.js"));
      const out = real.join("\n");
      expect(readFileSync(join(claude, "skills", "pastwork", "SKILL.md"), "utf8")).toContain("name: pastwork");
      expect(readFileSync(join(codexHome, "skills", "pastwork", "SKILL.md"), "utf8")).toContain("name: pastwork");
      expect(out).toContain("Claude Code CLI (`claude`) not found on PATH");
      expect(out).toContain("claude mcp add --scope user pastwork --");
      expect(out).toContain('"cleanupPeriodDays": 3650');
    } finally {
      // Assigning undefined would set the string "undefined".
      const restore = (name: string, value: string | undefined) =>
        value === undefined ? delete process.env[name] : (process.env[name] = value);
      restore("CLAUDE_CONFIG_DIR", before);
      restore("PASTWORK_HOME", home);
      restore("CODEX_HOME", codexBefore);
      restore("PATH", PATH);
    }
  });
});
