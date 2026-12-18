# pastwork spec (v0.1 draft)

Working name: `pastwork`. It is free on npm as of 2026-12-17. `codecarry` and `liftwork` are also free if we want to switch. A few GitHub repos with these names exist, all with 0 stars.

## The problem

You build something good with a coding agent in one project: an auth flow, a Stripe webhook handler, a CSV import screen. A month later you need the same thing in another project. The agent there has no idea the first version exists. So you either explain it all again or go digging through the old repo yourself.

Session-search tools (clens, clancey, transcripts-mcp and others) let the agent find the old conversation. But a conversation is a poor thing to reuse. You want the code that came out of it, plus what was installed, configured and run to make it work.

## What pastwork does

pastwork reads your agents' local session logs and turns each piece of finished work into a reusable "work unit". A work unit holds:

- the request that started it, in your own words
- the final contents of every file it created or changed
- the packages it added
- the commands it ran, such as migrations and installs
- the repo, branch and date, plus the commit when one can be matched

An MCP server lets any agent search these units and pull one into the current project. The agent then adapts the code to the new project's stack instead of starting from scratch.

The pitch for the README: **don't search old chats, reuse old work.**

## Why the code can be recovered

This was checked on a real Claude Code log (`~/.claude/projects/<project>/<session>.jsonl`) on 2026-12-17:

- A `Write` tool call's `input.content` holds the full file. One held 4,612 characters, with no truncation.
- An `Edit` tool call's result (`toolUseResult`) holds `originalFile`, `structuredPatch`, `filePath` and `userModified`.
- Every line also records `cwd`, `gitBranch`, `timestamp` and `sessionId`.

That is enough to rebuild each file as it stood at the end of a session. clens keeps only the first 2 KB of each edit, and clancey keeps only the file path, so neither tool can do this today.

## Prior art and credits

| Tool | What it does | What pastwork takes from it |
|---|---|---|
| [clens](https://github.com/wonwoo/clens) (MIT) | Searches Claude Code and Codex sessions; finds the session that wrote a given line | Handling of resumed and copied sessions; parsing Codex `apply_patch` |
| [clancey](https://github.com/divmgl/clancey) (MIT) | Shared conversation index across 5 agents; maps sessions to branches | `canonicalRepo()` for matching worktrees and remotes to one repo; its Codex test fixture format |
| [transcripts-mcp](https://github.com/Stormix/transcripts-mcp) (MIT) | Searches Cursor, Claude Code and Codex transcripts | Adapter-per-agent layout |

The README will credit all three. Any code copied from them keeps its MIT notice in a comment at the top of the file.

## v1 scope

In:

- Claude Code logs only, behind an adapter interface so Codex can follow in v1.1
- a local index in SQLite with full-text search
- an MCP server with three tools (below)
- a CLI: `index`, `search`, `show`, `setup`
- a skill (SKILL.md) that tells the agent to check pastwork before building something non-trivial

Out of v1, planned:

- Codex adapter (v1.1). There are no Codex logs on this machine yet, so the first tests will run against clancey's fixture format.
- Cursor adapter (v1.2). Its storage format is different and needs research first.
- Semantic search with a local embedding model (v1.2)
- Team sharing (not planned)

## How it works

### 1. Ingest

The adapter reads each session file and outputs a flat list of events: user messages, assistant text and file changes. Rules:

- Deduplicate lines by `uuid`, because resumed sessions copy earlier lines.
- Fold subagent (sidechain) edits into the parent session.
- Skip edits whose tool result has `is_error: true`. A rejected edit looks the same, so it is skipped too.
- Besides typed messages, read the user's answers to the agent's questions (`toolUseResult.answers`), their reasons for rejecting a tool call, and messages sent while the agent was working (`queued_command` attachments).
- Record `userModified: true` on a change, since the user changed the file by hand during that step.

### 2. Rebuild files

For each session and file, take the last known state:

- After a `Write`: the content as written.
- After an `Edit`: apply `structuredPatch` to `originalFile`.

Keep only the final state per file per work unit, stored once per content hash so identical files take no extra space.

Skip lockfiles, binaries, `.env*` files, anything over 200 KB, and paths listed in `~/.pastwork/config.json` under `exclude`.

### 3. Group into work units

A session often covers several separate tasks, so one session does not equal one work unit. v1 rule:

- A new work unit starts at a user message that begins new work. In practice that means the first message of a session, plus any message after at least one file change that does not read as a follow-up ("yes", "do it", "fix that", "now also..."). v1 uses a simple word-list check for this; it gets refined once real sessions are tested.
- A request that only changes files the previous unit already changed is folded into that unit as a follow-up. Refinements like "messages should be at least 10 characters" don't start with a follow-up word, but a new feature almost always touches new files.
- A work unit with no file changes is dropped.

Each unit gets a title, taken from the first line of its starting request and cut to 80 characters. A request of one or two words ("done", "go on") makes a useless title, so then the first sentence of the agent's closing message is used instead.

### 4. Extract extras

- **Packages:** diff `package.json` (and `requirements.txt` / `pyproject.toml`) between their first and final state within the unit. Also parse `npm|pnpm|yarn|bun add/install` and `pip|uv add/install` from Bash calls.
- **Setup steps:** from Bash calls that ran without error, keep only the steps someone reusing the work would repeat: installs, scaffolding (`create`, `npx ...`), migrations, `git init`, `docker compose`. Each is kept as its single command, without the script around it. Agents run many one-off commands to look around or test, and those are not worth repeating.
- **Commit:** if the repo still exists, find commits on the session's branch made between the unit's start and one hour after its end that touch the unit's files. Store the hash. A missing repo is fine; the unit stands on its own.
- **Repo key:** `owner/name` from the git remote when there is one, otherwise the repo root path (the clancey approach).

### 5. Index

SQLite file at `~/.pastwork/index.db`. Full-text index (FTS5) over:

- the request text and the assistant's final reply in the unit
- file paths
- identifiers pulled from the code: exported function and class names, imported package names

The identifiers matter. "Stripe webhook" should find a unit containing `import Stripe from "stripe"` and `handleWebhook()` even if the chat called it "the payment callback".

Indexing is incremental: track each log file's size and mtime and only read new lines.

## MCP tools

**`find_past_work(query, repo?, exclude_repo?, since?, limit?)`**
Returns up to 10 units: id, title, repo, date, agent, file list with line counts, and packages. When the agent passes the current repo as `exclude_repo`, the results show only work from other projects.

**`get_past_work(id, files?)`**
Returns the full recipe: the original request, final file contents, packages, setup steps and commit. File content is capped at 40,000 characters per answer. Files that don't fit are listed, and the agent asks again with `files` set to the ones it needs; a file asked for by name always comes back, even past the cap.

**`compare_stack(id, path?)`**
Compares the unit's project with the current one (`path`, default the folder the agent runs in). The past project's dependencies come from a snapshot saved when the unit was indexed (`package.json`, `pyproject.toml`, `requirements.txt`), so the comparison still works after that project changes. It reports the packages the past code imports and whether this project has them at the same major version, other shared dependencies on a different major version, and TypeScript or module-system differences. That tells the agent what to adapt, such as "source used Next 14 pages router, this repo uses Next 16 app router". This one is cheap to build and is the part none of the other tools have.

## CLI

```
pastwork setup           index existing logs, register the MCP server through the
                         claude and codex CLIs when installed (otherwise print the
                         command and a .mcp.json snippet), install the skill
pastwork mcp             run the MCP server (agents start this)
pastwork index           update the index (also runs on MCP server start)
pastwork search <text>   same as find_past_work, printed as a table
pastwork show <id>       print a unit; --out <dir> writes its files to a folder
```

`setup` also warns when Claude Code's `cleanupPeriodDays` is left at the 30-day default. Raising it, or running `pastwork index` regularly, keeps work from disappearing. The index stores file contents, so units survive after the original log is deleted.

## Privacy

- Everything stays on the machine. No network calls, no telemetry.
- `.env*` files are never stored. Strings that look like secrets are replaced with `[redacted]` before storage, using the same kind of patterns as secret scanners (AWS keys, `sk-...`, `ghp_...`, private key blocks), plus assigned values, URL passwords and bearer tokens. Chat text also loses long random-looking strings (see `src/redact.ts`). Index version 4 re-applies the rules to units already stored.
- `pastwork forget <id|repo>` deletes units.

## Stack

- TypeScript, Node 22.13 or newer
- `node:sqlite`, which is built into Node, so users don't need a native build. Fall back to `better-sqlite3` if `node:sqlite` turns out to lack FTS5.
- `@modelcontextprotocol/sdk`, `commander`
- `vitest` for tests, `tsup` for builds

Layout:

```
src/adapters/claude-code.ts   log lines -> events
src/adapters/types.ts         adapter interface
src/rebuild.ts                final file states
src/units.ts                  grouping into work units
src/extract.ts                packages, commands, commits, identifiers
src/store.ts                  SQLite schema and queries
src/mcp.ts                    MCP server and the three tools
src/cli.ts
skill/SKILL.md
test/fixtures/                small hand-made .jsonl sessions
```

## Milestones

1. **Install tooling.** git, gh and Node 22+ are missing on this machine.
2. **Read and rebuild.** Claude Code adapter plus file rebuilding, tested on fixtures and on this machine's real logs.
3. **Units and index.** Grouping, extras, SQLite and `pastwork search`.
4. **MCP and skill.** The three tools, `setup`, and a first end-to-end run.
5. **Publish v0.1** to npm with a README and a short demo video.
6. **Codex adapter** (v0.2). Done. Notes:
   - Rollouts live in `$CODEX_HOME/sessions/YYYY/MM/DD/` and `archived_sessions/`, plain `.jsonl` or `.jsonl.zst`. The session id comes from the file name (the thread id), not the file's base name, so unit ids don't all start with "rollout-".
   - File changes come from `patch_apply_end` events (legacy rollouts) or `item_completed` FileChange items (paginated rollouts): full content for added files, a unified diff for updates, renames through `move_path`. Rollouts with neither fall back to the `apply_patch` call's own patch text, each chunk applied as a text replacement.
   - An edit's base is read with `git show <session commit>:<file>` the first time the session touches a file it didn't create. The patch applier checks context lines, so a wrong base gives a partial file, not a wrong one.
   - User text comes from `user_message` events or UserMessage items. Early rollouts with neither fall back to user `message` response items. Injected context (`<environment_context>`, AGENTS.md instructions) is dropped.
   - Subagent rollouts skip the parent history they start with (by ordinal, or by UUIDv7 turn ids in older files), as clens does.
   - `setup` installs the skill in `$CODEX_HOME/skills/pastwork/` when Codex is installed.

## How we know v1 works

1. In scratch project A, ask Claude Code to build a small feature, for example "add a contact form that emails via Resend".
2. Run `pastwork index`.
3. In scratch project B, a different folder with a slightly different stack, ask: "I built a contact form with email sending in another project, reuse it here."
4. It passes if the agent calls `find_past_work`, picks the right unit, gets the files and the `resend` package from `get_past_work`, and adapts them without being told where the old project is.

Unit tests cover: Write then Edit on the same file, two Edits in a row, a rejected edit, a resumed session with copied lines, a subagent edit, a session with no edits, and a `.env` file being skipped.

## Open questions

- Is the follow-up word list good enough to split work units, or do we need the agent to label units itself? Test on 20 real sessions first.
- Should `get_past_work` also return the assistant's explanation of the design, or just the code? Start with code plus the request, and add more if agents struggle to adapt the code.
- Final name.

## Platforms

Windows, macOS and Linux, tested in GitHub Actions on Node 22 and 24 (`.github/workflows/ci.yml`).
- Paths are compared with `path.relative` (`src/paths.ts`), never with "/" prefixes. Paths stored relative to a repo use "/", as git does, so commit matching works on Windows.
- On Windows, `setup` starts `claude` and `codex` through the shell, since npm installs them as `.cmd` scripts, and registers npx-based servers as `cmd /c npx ...`.
- Rebuilding retries with CRLF line endings when an LF base from git meets a CRLF diff, or the reverse for text replacements.
- iOS and Android are out of scope: coding agents don't keep session logs on phones.

