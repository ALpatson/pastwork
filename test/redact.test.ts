import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import "../src/quiet.js";
import { redact, redactProse } from "../src/redact.js";
import { Store, type StoredUnit } from "../src/store.js";

// Built at run time so no secret-shaped literal sits in the repo for scanners to flag.
const KEY = ["Zx9Qw8Er", "7Ty6Ui5O", "p4As3Df2", "Gh1Jk0Lm"].join("");

describe("redact", () => {
  it.each([
    ["an unquoted .env line", `SUPABASE_SERVICE_ROLE_KEY=${KEY}`],
    ["a shell export", `export PAYSTACK_SECRET=${KEY} && node server.js`],
    ["a password in a connection URL", `DATABASE_URL=postgres://admin:${KEY}@db.example.com:5432/shop`],
    ["a URL password in code", `const url = "redis://:${KEY}@cache:6379";`],
    ["a bearer token", `curl -H "Authorization: Bearer ${KEY}" https://api.example.com`],
    ["a Hugging Face token", `hf_${KEY}`],
    ["an npm token", `npm_${KEY}abcd`],
    ["a GitLab token", `glpat-${KEY}`],
    ["a Supabase secret key", `sb_secret_${KEY}`],
    ["a Paystack secret key", `sk_live_${KEY}`],
    ["an OpenRouter key", `sk-or-v1-${KEY}`],
  ])("removes %s", (_name, text) => {
    const out = redact(text);
    expect(out).not.toContain(KEY);
    expect(out).toContain("[redacted]");
  });

  it.each([
    ["an env reference in code", "const apiKey = process.env.API_KEY;"],
    ["a shell variable reference", "export DB_PASSWORD=$DB_PASSWORD_FROM_VAULT"],
    ["a template reference", "PASSWORD=${POSTGRES_PASSWORD}"],
    ["a URL without a password", "fetch('https://user@example.com/api')"],
    ["a bearer header built from a variable", "headers: { Authorization: `Bearer ${token}` }"],
    ["a short placeholder", "API_KEY=xxx"],
    ["a non-secret setting", "NODE_ENV=production"],
  ])("leaves %s alone", (_name, text) => {
    expect(redact(text)).toBe(text);
  });
});

describe("redactProse", () => {
  it("removes a key pasted into a message with no known shape", () => {
    expect(redactProse(`here is my key ${KEY}, use it`)).toBe("here is my key [redacted], use it");
  });

  it.each([
    ["a commit hash", "the fix is in 3f9c2a7b8e1d4c6f0a5b9e2d7c1f4a8b6e3d0c9a"],
    ["a uuid", "session 7c1f3a52-9e4b-4d2a-8f6c-1b3e5d7a9c0e"],
    ["a long camelCase name", "rename handleStripeWebhookV2Response please"],
    ["a file path", "see src/components/ContactFormSubmission2.tsx"],
  ])("keeps %s", (_name, text) => {
    expect(redactProse(text)).toBe(text);
  });
});

describe("upgrading an index made before v4", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("redacts secrets already stored, in units, files and search", () => {
    dir = mkdtempSync(join(tmpdir(), "pastwork-"));
    const path = join(dir, "index.db");
    const old = new Store(path);
    const unit: StoredUnit = {
      id: "s1-1", sessionId: "s1", agent: "claude-code", index: 0,
      title: "Connect the database", request: `use this key ${KEY}`, followUps: [`export DB_PASSWORD=${KEY}`],
      reply: "", startedAt: "2026-12-01T10:00:00.000Z", endedAt: "2026-12-01T11:00:00.000Z",
      repo: null, repoRoot: null, branch: null, packages: [], commands: [`export DB_PASSWORD=${KEY}`],
      commit: null, stack: null, summaries: "",
      files: [{ path: "/w/db.ts", relPath: "db.ts", created: true, complete: true, changes: 1, skipped: null,
        content: `const url = "postgres://app:${KEY}@db:5432/app";\n` }],
    };
    old.replaceSession("s1", "claude-code", "sig", [unit]); // stores the secrets as an old version would have
    old.db.exec("PRAGMA user_version = 3");
    old.close();

    const store = new Store(path); // migrates on open
    const got = store.getUnit("s1-1")!;
    const everything = JSON.stringify(got);
    expect(everything).not.toContain(KEY);
    expect(got.files[0]!.content).toBe('const url = "postgres://app:[redacted]@db:5432/app";\n');
    expect(store.search(KEY)).toEqual([]);
    const blobs = store.db.prepare("SELECT content FROM blobs").all() as { content: string }[];
    expect(blobs.some((b) => b.content.includes(KEY))).toBe(false);
    store.close();
  });
});
