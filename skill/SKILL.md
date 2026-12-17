---
name: pastwork
description: Reuse code the user built with coding agents in earlier sessions, in any of their projects. Use when the user refers to something they built before ("like I did in", "reuse", "same as last time", "I already made this"), and before building a feature they may well have built before, such as auth, payments, file upload, email sending or a CSV import. Needs the pastwork MCP tools (find_past_work, get_past_work, compare_stack).
---

# Reusing past work with pastwork

pastwork indexes the user's past coding-agent sessions. Each piece of finished work is a unit: the user's request, the final content of every file it created or changed, the packages it added, its setup steps and, when found, its commit.

## When to look

- The user mentions earlier work, in this project or another one.
- You are about to build something common that the user has likely built before. A search costs one call; rebuilding from scratch costs much more.

Don't search for small edits, or when the user asks for a fresh approach.

## Steps

1. Call `find_past_work` with what the feature does and the names you would expect in its code: "stripe webhook signature", "csv import preview table". If you know the current repo, set `exclude_repo` to it to see work from other projects. Try a second wording if the first finds nothing.
2. Pick the unit that fits from the titles, files and packages. If two could fit, or none clearly does, ask the user which one they mean. Don't guess.
3. Call `get_past_work` with its id. When a unit is large, the answer lists the files it left out; call again with `files` set to the ones you need.
4. Call `compare_stack` with the id. It reports packages the past code imports that are missing here or on a different major version, and TypeScript or module-system differences.
5. Adapt the code to this project: its folder layout, naming, framework version and existing helpers. Install missing packages with this project's package manager. Repeat setup steps (migrations, generators) only where they apply.
6. Tell the user which unit you reused (its title and project) and what you changed.

## Things to keep in mind

- The files are the past session's final state, not necessarily what is in that repo today.
- `[redacted]` marks a secret that was removed. Never try to restore it; use this project's config or environment variables.
- A file marked "partial" or "could not be rebuilt" is incomplete. Read the request and the other files to fill the gap, or ask the user.
