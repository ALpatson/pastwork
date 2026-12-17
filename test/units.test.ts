import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { FileChange, ParsedSession, SessionEvent, UserMessage } from "../src/adapters/types.js";
import { isFollowUp, skipReason, splitUnits, titleOf, unitTitle } from "../src/units.js";

let t = 0;
const ts = () => `2026-12-01T10:${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t++ % 60).padStart(2, "0")}.000Z`;

const say = (text: string, source: UserMessage["source"] = "typed"): UserMessage => ({
  kind: "user_message", uuid: `m${t}`, ts: ts(), sidechain: false, source, text, cwd: "/w/app", gitBranch: "main",
});
const write = (path: string, after: string): FileChange => ({
  kind: "file_change", uuid: `f${t}`, ts: ts(), sidechain: false, tool: "Write", path,
  before: null, after, patch: null, replace: null, userModified: false,
});
const edit = (path: string, oldString: string, newString: string): FileChange => ({
  kind: "file_change", uuid: `e${t}`, ts: ts(), sidechain: false, tool: "Edit", path,
  before: null, after: null, patch: null, replace: { oldString, newString, replaceAll: false }, userModified: false,
});
const reply = (text: string): SessionEvent => ({ kind: "assistant_text", uuid: `a${t}`, ts: ts(), sidechain: false, text });

function session(events: SessionEvent[]): ParsedSession {
  return { agent: "claude-code", sessionId: "s1", sourceFiles: [], cwd: "/w/app", gitBranch: "main", startedAt: null, endedAt: null, events };
}

describe("isFollowUp", () => {
  it.each(["yes", "Yes, do it", "ok go ahead", "now also add tests", "no, use pnpm", "- fix the import", "That's wrong"])(
    "%s continues the task",
    (text) => expect(isFollowUp(text)).toBe(true),
  );
  it.each(["add a contact form", "Build a CSV import screen", "start milestone 3", "Yesterday's bug: login fails"])(
    "%s starts new work",
    (text) => expect(isFollowUp(text)).toBe(false),
  );
});

describe("splitUnits", () => {
  it("starts a new unit at a new request after files changed", () => {
    const units = splitUnits(
      session([
        say("add a contact form"),
        write("/w/app/form.ts", "form v1\n"),
        reply("Added the form."),
        say("yes, and validate the email"),
        edit("/w/app/form.ts", "v1", "v2"),
        say("Build a CSV import screen"),
        write("/w/app/csv.ts", "csv\n"),
      ]),
    );
    expect(units.map((u) => [u.title, u.files.map((f) => f.path)])).toEqual([
      ["add a contact form", ["/w/app/form.ts"]],
      ["Build a CSV import screen", ["/w/app/csv.ts"]],
    ]);
    expect(units[0]!.followUps).toEqual(["yes, and validate the email"]);
    expect(units[0]!.files[0]!.content).toBe("form v2\n");
    expect(units[0]!.reply).toBe("Added the form.");
  });

  it("folds a refinement that only touches the previous unit's files into it", () => {
    const units = splitUnits(
      session([
        say("add a contact form"),
        write("/w/app/form.ts", "min 1\n"),
        say("messages should be at least 10 characters"),
        edit("/w/app/form.ts", "1", "10"),
        say("Build a CSV import screen"),
        write("/w/app/csv.ts", "csv\n"),
        edit("/w/app/form.ts", "10", "12"), // touches an old file too, but also a new one
      ]),
    );
    expect(units.map((u) => u.title)).toEqual(["add a contact form", "Build a CSV import screen"]);
    expect(units[0]!.followUps).toEqual(["messages should be at least 10 characters"]);
    expect(units[0]!.files[0]!.content).toBe("min 10\n");
  });

  it("keeps talk before any file change in the same unit", () => {
    const units = splitUnits(
      session([say("let's plan auth"), reply("Here is a plan"), say("Use sessions, not JWT"), write("/w/app/auth.ts", "x")]),
    );
    expect(units).toHaveLength(1);
    expect(units[0]!.title).toBe("let's plan auth");
  });

  it("starts a new unit after a long chat that changed nothing", () => {
    const units = splitUnits(
      session([
        say("how do I log in to npm?"),
        reply("Run npm login"),
        say("what do I do next?"),
        say("it says login failed"),
        say("start milestone 6"),
        write("/w/app/codex.ts", "x"),
      ]),
    );
    expect(units).toHaveLength(1);
    expect(units[0]!.request).toBe("start milestone 6");
    expect(units[0]!.followUps).toEqual([]);
  });

  it("never starts a unit at an answer or a rejection reason", () => {
    const units = splitUnits(
      session([
        say("add billing"),
        write("/w/app/billing.ts", "b"),
        say("Which provider?: Stripe", "answer"),
        say("I don't want that file name", "rejection"),
        edit("/w/app/billing.ts", "b", "c"),
      ]),
    );
    expect(units).toHaveLength(1);
    expect(units[0]!.followUps).toHaveLength(2);
  });

  it("drops units that changed no files", () => {
    const units = splitUnits(session([say("explain this code"), reply("It does X"), say("Build a cache layer"), write("/w/app/c.ts", "c")]));
    // "Build a cache layer" comes before any change, so it joins the first unit.
    expect(units).toHaveLength(1);
  });

  it("rebuilds a later edit on a file an earlier unit wrote", () => {
    const units = splitUnits(
      session([
        say("add a logger"),
        write("/w/app/log.ts", "level=1\n"),
        say("Make a settings page"),
        edit("/w/app/log.ts", "1", "2"),
        write("/w/app/settings.ts", "s"),
      ]),
    );
    expect(units[1]!.files.find((f) => f.path === "/w/app/log.ts")).toMatchObject({ content: "level=2\n", complete: true, created: false });
  });

  it("leaves out the agent's own files", () => {
    const plan = join(homedir(), ".claude", "plans", "p.md");
    const units = splitUnits(session([say("plan it"), write(plan, "plan"), write("/w/app/a.ts", "a")]));
    expect(units[0]!.files.map((f) => f.path)).toEqual(["/w/app/a.ts"]);
  });
});

describe("skipReason", () => {
  it("skips env files, lockfiles, binaries and huge files", () => {
    expect(skipReason("/a/.env", "X=1")).toBe("env file");
    expect(skipReason("/a/.env.local", "X=1")).toBe("env file");
    expect(skipReason("/a/pnpm-lock.yaml", "")).toBe("lockfile");
    expect(skipReason("/a/img.png", "\u0000\u0001")).toBe("binary");
    expect(skipReason("/a/big.json", "x".repeat(200_001))).toBe("too large");
    expect(skipReason("/a/app.ts", "ok")).toBeNull();
  });
});

describe("unitTitle", () => {
  it("keeps a real request as the title", () => {
    expect(unitTitle("add a contact form please", "Done. I added it.")).toBe("add a contact form please");
  });
  it("uses the agent's summary when the request is a few words", () => {
    expect(unitTitle("done", "**pastwork is set up**, and milestone 2 is done. More here.")).toBe(
      "pastwork is set up, and milestone 2 is done",
    );
    expect(unitTitle("go on", "")).toBe("go on");
  });
});

describe("titleOf", () => {
  it("uses the first line and cuts long ones at a word", () => {
    expect(titleOf("\n  add a form\nmore")).toBe("add a form");
    const long = "word ".repeat(30);
    expect(titleOf(long).length).toBeLessThanOrEqual(81);
    expect(titleOf(long).endsWith("…")).toBe(true);
  });
});
