# pastwork

[![CI](https://github.com/ALpatson/pastwork/actions/workflows/ci.yml/badge.svg)](https://github.com/ALpatson/pastwork/actions/workflows/ci.yml)

**Don't search old chats. Reuse old work.**

You built a contact form with Claude Code or Codex in one project last month. Now you need one in another project, and the agent there has no idea the first one exists. pastwork reads your local agent session logs and keeps the *code* each task produced: the final files, the packages it added, the setup commands and the commit. Any agent can then find that work over MCP and adapt it to the project you're in now.

```
$ pastwork search "contact form email" --not-repo blog
7c1f3a52-1  Add a contact form to the site that emails us through Resend. Validate the…
    dev/shop (feature/contact)  2026-11-04  claude-code
    2 files: src/components/ContactForm.tsx, src/lib/contact.ts
    packages: resend
```

Everything stays on your machine. pastwork makes no network calls and sends no telemetry.

## How it works

1. **Reads your session logs.** Claude Code stores every session in `~/.claude/projects/` and Codex in `~/.codex/sessions/`. The logs hold the full content of each file the agent created and the exact diff of each edit, so pastwork rebuilds every file as it stood when the task ended. Codex logs only the diff of an edit, not the file before it, so for a file the session didn't create pastwork reads the original from git at the commit the session started on.
2. **Splits sessions into work units.** A unit is one request and everything that came out of it. Follow-ups like "yes, and validate the email" stay in the same unit. So does a request that only changes files the unit already touched, such as "messages should be at least 10 characters".
3. **Indexes them** in a local SQLite file (`~/.pastwork/index.db`). Search covers your requests, the agent's summaries, file paths, and the function, class and package names in the code. A search for "stripe webhook" finds `handleStripeWebhook()` even if the chat called it "the payment callback".
4. **Serves them over MCP** to Claude Code, Codex or any other MCP client.

The index keeps the file contents, so work stays reusable after Claude Code deletes the original log, which it does after 30 days by default.

## Install

Requires Node.js 22.13 or newer, on Windows, macOS or Linux. Every push is tested on all three.

### Claude Code: install the plugin

In Claude Code, run:

```
/plugin install pastwork --marketplace ALpatson/pastwork
```

On a Claude Code older than 2.1.275, run `/plugin marketplace add ALpatson/pastwork` first, then `/plugin install pastwork@pastwork`.

The plugin brings the MCP server and the skill, and updates with `/plugin update pastwork`. The index builds itself the first time the agent searches, which can take a minute if you have months of sessions. To build it ahead of time, run `npx pastwork index`.

### Codex, or Claude Code without plugins

```
npx pastwork setup
```

`setup` indexes your existing sessions, registers the MCP server with Claude Code and Codex through their own CLIs (`claude mcp add`, `codex mcp add`), and installs a skill that tells the agent when to use pastwork (in `~/.claude/skills/`, and in `~/.codex/skills/` when Codex is installed). Run `npx pastwork setup --dry-run` first to see what it will do. If the `claude` command isn't on your PATH, `setup` prints the command to run instead.

Use the plugin or `setup` for Claude Code, not both: each registers its own copy of the server and the skill.

Then restart your agent.

## Using it

Ask your agent the way you'd ask a colleague:

> I built a contact form with email sending in my shop project. Reuse it here.

The agent calls three tools.

**`find_past_work`** searches all your projects. The agent can leave out the one you're in:

```
### 7c1f3a52-1: Add a contact form to the site that emails us through Resend. Validate the…
dev/shop (branch feature/contact), 2026-11-04, claude-code
Files (2): src/components/ContactForm.tsx, src/lib/contact.ts
Packages added: resend
```

**`get_past_work`** returns the recipe: what you asked for, your follow-ups, the packages, the setup steps and every file in full (up to 40,000 characters per answer; the agent can ask for the rest).

```
## What the user asked
Add a contact form to the site that emails us through Resend. Validate the input.

Later in the same task:
- messages should be at least 10 characters

## Packages it added
- resend (npm)

## Setup steps it ran
- `pnpm add resend`

## Files (2)
- src/components/ContactForm.tsx (created, 19 lines)
- src/lib/contact.ts (created, 30 lines)
...
```

**`compare_stack`** checks the past project against the current one, so the agent adapts the code instead of pasting it:

```
# 7c1f3a52-1 (dev/shop (branch feature/contact)) vs ~/dev/blog

## Packages the past code imports
- react: past ^18.3.0, here ^19.0.0 (**different major version**: check the API)
- resend: past ^4.0.0, **missing here** (install it)
- zod: past ^3.23.0, here ^4.1.0 (**different major version**: check the API)

## Project setup
- Past project used TypeScript; this one does not.
- Past project was CJS, this one is ESM: adjust import/require and exports.
```

## Command line

```
pastwork setup [--dry-run] [--force]   index, register the MCP server, install the skill
pastwork index                         update the index from your session logs
pastwork search <text>                 find past work
    --repo <name>  --not-repo <name>  --since <YYYY-MM-DD>  --limit <n>
pastwork show <id>                     print a unit with its files
pastwork show <id> --out <dir>         write a unit's files to a folder
pastwork mcp                           run the MCP server (agents start this)
```

Set `PASTWORK_HOME` to keep the index somewhere other than `~/.pastwork`.

## Privacy

- pastwork only reads files on your machine and writes only to `~/.pastwork` (and, during `setup`, the skill file and your agents' MCP settings).
- `.env` files and lockfiles are never stored. Strings that look like secrets are replaced with `[redacted]` before anything is stored: known key formats (AWS, Stripe, Paystack, OpenAI, Anthropic, GitHub, GitLab, Slack, Google, Resend, Hugging Face, npm, Supabase, JWTs, private keys), values assigned to names like `apiKey`, `DB_PASSWORD` or `STRIPE_SECRET` (quoted in code, unquoted in `.env` lines and shell commands), passwords in connection URLs, and `Bearer` tokens. In your messages and the agent's replies, any long random-looking string is removed as well, so a key pasted into a chat is caught even when its format is unknown.
- Redaction is pattern matching, not a guarantee. Upgrading pastwork re-applies the current rules to everything already in the index.
- Session logs also contain things pastwork never reads, such as system prompts and account details. It reads only your messages, the agent's replies, and file and shell tool calls.

## Keep your logs longer

Claude Code deletes session logs after 30 days. pastwork keeps what it has already indexed, but it can't recover sessions it never saw. To keep logs for about ten years, add this to `~/.claude/settings.json`:

```json
{ "cleanupPeriodDays": 3650 }
```

## Limits

- **Claude Code and Codex sessions only.** The MCP server works in any agent, but only these two agents' logs are indexed. Cursor is not supported yet.
- **Codex edits to files with uncommitted changes can come out partial.** pastwork rebuilds a Codex edit from the file at the session's starting commit. If the file had uncommitted changes at the time, the diff doesn't apply and the file is marked partial. The Codex adapter has been tested on synthetic logs and on sample logs from other projects, not yet on a large real history.
- **Only file tools are seen.** Files an agent changed with shell commands (`sed`, `cat > file`) aren't tracked.
- **Splitting sessions is a heuristic.** pastwork guesses where one task ends and the next begins. It has only been tried on a handful of sessions so far, and a long session that hops between topics can end up split or merged in the wrong place. Reports of bad splits are very welcome.

## Credits

pastwork builds on ideas from tools that index agent sessions for search:

- [clens](https://github.com/wonwoo/clens) finds the session that wrote a given line of code. Its careful handling of resumed and copied sessions shaped how pastwork reads logs.
- [clancey](https://github.com/divmgl/clancey) keeps one conversation index across five agents. pastwork's repo matching, where a worktree, a subfolder and a remote URL all map to one key, follows its `canonicalRepo` idea.
- [transcripts-mcp](https://github.com/Stormix/transcripts-mcp) searches Cursor, Claude Code and Codex transcripts. pastwork uses the same one-adapter-per-agent layout.

These tools search conversations. pastwork's job is the code that came out of them.

## Development

```
pnpm install
pnpm test        # vitest
pnpm typecheck
pnpm build       # tsup → dist/cli.js
```

[SPEC.md](SPEC.md) describes the design.

## License

MIT
