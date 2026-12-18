import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { VERSION } from "../src/version.js";

const json = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

describe("plugin", () => {
  it("runs the same pastwork version the package is released as", () => {
    // The plugin's launcher runs `npx pastwork@<plugin.json version>`.
    expect(json("plugin/.claude-plugin/plugin.json").version).toBe(json("package.json").version);
    expect(VERSION).toBe(json("package.json").version);
  });

  it("is listed in the marketplace from its own folder", () => {
    const entry = json(".claude-plugin/marketplace.json").plugins[0];
    expect(entry.name).toBe(json("plugin/.claude-plugin/plugin.json").name);
    expect(entry.source).toBe("./plugin");
  });

  it("ships the skill the npm package installs", () => {
    expect(json("package.json").files).toContain("plugin/skills");
  });
});
