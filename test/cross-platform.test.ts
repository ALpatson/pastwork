import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { findCommit } from "../src/extract.js";
import { commonFolder, isInside, toPosix } from "../src/paths.js";
import { applyPatch, rebuildFiles } from "../src/rebuild.js";
import { commandLine, serverCommand } from "../src/setup.js";

const { win32, posix } = path;

describe("paths on Windows and POSIX", () => {
  it("knows what is inside a folder", () => {
    expect(isInside("C:\\work\\out", "C:\\work\\out\\src\\a.ts", win32)).toBe(true);
    expect(isInside("C:\\work\\out", "c:\\WORK\\out\\a.ts", win32)).toBe(true);
    expect(isInside("C:\\work\\out", "C:\\work\\outside\\a.ts", win32)).toBe(false);
    expect(isInside("C:\\work\\out", "D:\\work\\out\\a.ts", win32)).toBe(false);
    expect(isInside("C:\\work\\out", "C:\\work\\out", win32)).toBe(false);
    expect(isInside("/work/out", "/work/out/a.ts", posix)).toBe(true);
    expect(isInside("/work/out", "/work/outside/a.ts", posix)).toBe(false);
  });

  it("finds the common folder", () => {
    expect(commonFolder(["C:\\dev\\shop\\src\\a.ts", "C:\\dev\\shop\\lib\\b.ts"], win32)).toBe("C:\\dev\\shop");
    expect(commonFolder(["C:\\a\\x.ts", "D:\\b\\y.ts"], win32)).toBe("C:\\");
    expect(commonFolder(["/dev/shop/src/a.ts", "/dev/shop/b.ts"], posix)).toBe("/dev/shop");
    expect(commonFolder([], posix)).toBeNull();
  });

  it("writes relative paths with forward slashes", () => {
    expect(toPosix("src\\lib\\a.ts")).toBe("src/lib/a.ts");
  });
});

describe("setup commands on Windows", () => {
  it("wraps npx in cmd /c and quotes for cmd.exe", () => {
    const npxPath = "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\pastwork\\dist\\cli.js";
    expect(serverCommand(npxPath, "win32").slice(0, 4)).toEqual(["cmd", "/c", "npx", "-y"]);
    expect(serverCommand("/home/me/.npm/_npx/abc/node_modules/pastwork/dist/cli.js", "linux")[0]).toBe("npx");
    expect(commandLine(["claude", "mcp", "add", "--", "C:\\Program Files\\nodejs\\node.exe", "C:\\x\\cli.js"], "win32")).toBe(
      'claude mcp add -- "C:\\Program Files\\nodejs\\node.exe" C:\\x\\cli.js',
    );
    expect(commandLine(["node", "/opt/my tools/cli.js"], "linux")).toBe("node '/opt/my tools/cli.js'");
  });
});

describe("CRLF files", () => {
  it("applies a CRLF diff to an LF base from git", () => {
    const hunks = [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" a\r", "-b\r", "+c\r"] }];
    expect(applyPatch("a\nb\n", hunks)).toBeNull();
    const files = rebuildFiles([
      { kind: "file_change", uuid: "1", ts: "t", sidechain: false, tool: "apply_patch", path: "/x/f.txt", before: "a\nb\n", after: null, patch: hunks, replace: null, userModified: false },
    ]);
    expect(files[0]).toMatchObject({ content: "a\r\nc\r\n", complete: true });
  });

  it("applies an LF replacement to a CRLF file", () => {
    const files = rebuildFiles([
      { kind: "file_change", uuid: "1", ts: "t", sidechain: false, tool: "apply_patch", path: "/x/f.txt", before: "one\r\ntwo\r\n", after: null, patch: null, replace: { oldString: "one\ntwo", newString: "one\n2", replaceAll: false }, userModified: false },
    ]);
    expect(files[0]).toMatchObject({ content: "one\r\n2\r\n", complete: true });
  });
});

describe("commit matching", () => {
  it("matches files given with backslashes against git's paths", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pastwork-xp-"));
    const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    const sub = path.join(dir, "src");
    mkdirSync(sub);
    writeFileSync(path.join(sub, "a.ts"), "x\n");
    git("add", ".");
    git("commit", "-q", "-m", "add a");
    const now = new Date().toISOString();
    expect(findCommit(dir, ["src\\a.ts"], now, now)?.subject).toBe("add a");
  });
});
