import { describe, expect, it } from "vitest";

import "../src/quiet.js";
import { ftsQuery, Store, type StoredUnit } from "../src/store.js";

function unit(p: Partial<StoredUnit> & { id: string; title: string }): StoredUnit {
  return {
    sessionId: `${p.id}-session`,
    agent: "claude-code",
    index: 0,
    request: p.title,
    followUps: [],
    reply: "",
    startedAt: "2026-12-01T10:00:00.000Z",
    endedAt: "2026-12-01T11:00:00.000Z",
    repo: null,
    repoRoot: null,
    branch: null,
    packages: [],
    commands: [],
    commit: null,
    files: [],
    codeWords: [],
    pathWords: [],
    ...p,
  };
}

function seeded(): Store {
  const store = new Store(":memory:");
  store.replaceSession("s-shop", "claude-code", "sig1", [
    unit({
      id: "shop-1",
      title: "add a contact form that emails via Resend",
      repo: "ALpatson/shop",
      repoRoot: "/w/shop",
      packages: [{ name: "resend", ecosystem: "npm" }],
      files: [
        { path: "/w/shop/src/contact.ts", relPath: "src/contact.ts", created: true, complete: true, changes: 1, skipped: null, content: "export function sendContactEmail() {}\n" },
        { path: "/w/shop/.env", relPath: ".env", created: true, complete: true, changes: 1, skipped: "env file", content: null },
      ],
      codeWords: ["sendContactEmail", "send", "contact", "email", "resend"],
      pathWords: ["src", "contact", "ts"],
    }),
  ]);
  store.replaceSession("s-blog", "claude-code", "sig2", [
    unit({
      id: "blog-1",
      title: "payment callback for subscriptions",
      repo: "ALpatson/blog",
      repoRoot: "/w/blog",
      endedAt: "2026-12-10T11:00:00.000Z",
      files: [{ path: "/w/blog/api/hook.ts", relPath: "api/hook.ts", created: true, complete: true, changes: 2, skipped: null, content: "import Stripe from 'stripe'\nexport function handleStripeWebhook() {}\n" }],
      codeWords: ["handleStripeWebhook", "stripe", "handle", "webhook"],
      pathWords: ["api", "hook", "ts"],
    }),
  ]);
  return store;
}

describe("ftsQuery", () => {
  it("drops filler words and makes prefix matches", () => {
    expect(ftsQuery("How did I build the Stripe webhook before?")).toBe('"build"* OR "stripe"* OR "webhook"*');
    expect(ftsQuery("the of and")).toBeNull();
  });
});

describe("Store", () => {
  it("finds a unit by words that only appear in its code", () => {
    const store = seeded();
    // The chat said "payment callback"; the code says Stripe webhook.
    expect(store.search("stripe webhook").map((u) => u.id)).toEqual(["blog-1"]);
  });

  it("ranks the best match first", () => {
    const store = seeded();
    expect(store.search("contact form email")[0]!.id).toBe("shop-1");
  });

  it("filters by repo, excluded repo and date", () => {
    const store = seeded();
    expect(store.search("", { repo: "shop" }).map((u) => u.id)).toEqual(["shop-1"]);
    expect(store.search("", { excludeRepo: "ALpatson/shop" }).map((u) => u.id)).toEqual(["blog-1"]);
    expect(store.search("", { since: "2026-12-05" }).map((u) => u.id)).toEqual(["blog-1"]);
  });

  it("returns a unit with file contents, by id or unique prefix", () => {
    const store = seeded();
    const u = store.getUnit("shop")!;
    expect(u.id).toBe("shop-1");
    expect(u.packages).toEqual([{ name: "resend", ecosystem: "npm" }]);
    expect(u.files.map((f) => [f.relPath, f.content, f.skipped])).toEqual([
      [".env", null, "env file"],
      ["src/contact.ts", "export function sendContactEmail() {}\n", null],
    ]);
  });

  it("replaces a session's units when it is indexed again", () => {
    const store = seeded();
    store.replaceSession("s-shop", "claude-code", "sig3", [unit({ id: "shop-1", title: "rewritten" })]);
    expect(store.getUnit("shop-1")!.title).toBe("rewritten");
    expect(store.search("contact").map((u) => u.id)).toEqual([]);
    expect(store.signature("s-shop")).toBe("sig3");
    expect(store.counts()).toEqual({ sessions: 2, units: 2, files: 1 });
  });
});
