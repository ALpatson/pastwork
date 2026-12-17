import { describe, expect, it } from "vitest";

import {
  codeNames,
  packagesFromCommands,
  packagesFromManifest,
  setupSteps,
  splitWords,
} from "../src/extract.js";
import { redact } from "../src/redact.js";
import { parseRemote } from "../src/repo.js";

describe("packagesFromCommands", () => {
  it("reads npm-style installs, with versions, scopes and flags", () => {
    const pkgs = packagesFromCommands([
      "cd app && pnpm add zod@3 @tanstack/react-query -D 2>&1 | tail -8",
      "COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm@10.18.0 add resend",
      "npm install",
      "npm i ./local-pkg",
    ]);
    expect(pkgs.map((p) => p.name)).toEqual(["zod", "@tanstack/react-query", "resend"]);
  });

  it("reads pip and uv installs but not requirement files", () => {
    const pkgs = packagesFromCommands(["pip install fastapi==0.110 'uvicorn[standard]'", "uv add httpx", "pip install -r requirements.txt"]);
    expect(pkgs.map((p) => [p.name, p.ecosystem])).toEqual([
      ["fastapi", "pip"],
      ["uvicorn", "pip"],
      ["httpx", "pip"],
    ]);
  });
});

describe("packagesFromManifest", () => {
  it("lists dependencies added between two package.json versions", () => {
    const before = JSON.stringify({ dependencies: { react: "19" } });
    const after = JSON.stringify({ dependencies: { react: "19", stripe: "17" }, devDependencies: { vitest: "5" } });
    expect(packagesFromManifest(before, after).map((p) => p.name)).toEqual(["stripe", "vitest"]);
    expect(packagesFromManifest(null, after).map((p) => p.name)).toEqual(["react", "stripe", "vitest"]);
  });
});

describe("setupSteps", () => {
  it("keeps only setup steps, as single commands, once", () => {
    expect(
      setupSteps([
        { command: "ls -la", ok: true },
        { command: "git status", ok: true },
        { command: "cd web && pnpm add zod 2>&1 | tail -3", ok: true },
        { command: "pnpm add zod", ok: true },
        { command: "pnpm add left-pad", ok: false },
        { command: "pnpm test", ok: true },
        { command: "DATABASE_URL=x npx prisma migrate dev --name init", ok: true },
        { command: "S=/tmp; cat > $S/probe.py <<'EOF'\nprint(1)\nEOF\npython3 $S/probe.py", ok: true },
        { command: "git init -b main && docker compose up -d", ok: true },
      ]),
    ).toEqual(["pnpm add zod", "DATABASE_URL=x npx prisma migrate dev --name init", "git init -b main", "docker compose up -d"]);
  });
});

describe("codeNames and splitWords", () => {
  it("finds definitions and imports across languages", () => {
    const names = codeNames([
      `import Stripe from "stripe";\nimport { z } from "zod/v4";\nimport x from "./local";\nexport async function handleStripeWebhook() {}\nexport const MAX_RETRIES = 3;`,
      `from fastapi import FastAPI\nimport os\ndef create_app():\n  pass\nclass UserStore:\n  pass`,
    ]);
    expect(names.defined).toEqual(expect.arrayContaining(["handleStripeWebhook", "MAX_RETRIES", "create_app", "UserStore"]));
    expect(names.imported).toEqual(expect.arrayContaining(["stripe", "zod", "fastapi", "os"]));
    expect(names.imported).not.toContain("local");
  });

  it("splits camelCase, snake_case and paths into words", () => {
    expect(splitWords("handleStripeWebhook", "user_profile-card.tsx", "HTTPServer")).toEqual([
      "handle", "stripe", "webhook", "user", "profile", "card", "tsx", "http", "server",
    ]);
  });
});

describe("redact", () => {
  it("removes well-known token shapes and assigned secrets", () => {
    const text = [
      'const stripe = new Stripe("sk_live_abcdefghijklmnop1234");',
      "OPENAI=sk-proj-abcdefghijklmnopqrstuvwxyz",
      'apiKey: "hunter2hunter2"',
      "token = 'short'",
      "ghp_" + "a".repeat(36),
    ].join("\n");
    const out = redact(text);
    expect(out).not.toMatch(/sk_live_|sk-proj-|hunter2|ghp_a/);
    expect(out).toContain("token = 'short'"); // too short to be a secret
    expect(out.match(/\[redacted\]/g)).toHaveLength(4);
  });
});

describe("parseRemote", () => {
  it.each([
    ["git@github.com:ALpatson/pastwork.git", "ALpatson/pastwork"],
    ["https://github.com/ALpatson/pastwork", "ALpatson/pastwork"],
    ["https://github.com/ALpatson/pastwork.git/", "ALpatson/pastwork"],
    ["ssh://git@gitlab.com:2222/group/sub/proj.git", "sub/proj"],
  ])("%s → %s", (url, key) => expect(parseRemote(url)).toBe(key));
});
