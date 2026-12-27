# AGENTS.md

## Overview
Monorepo, owner: Sygix. Each project is self-contained; run its commands from its own directory.
- `android/`: Gradle project, home screen widgets (Glance) tracking AI subscription usage
- `cli/`: TypeScript usage thresholds for Claude Code, OpenCode and Codex CLI (`/jauge`, or `jauge` without a slash in Codex), run by Bun, no build step and no runtime dependency
- `.claude-plugin/marketplace.json`: must stay at the root so Claude Code and Codex can install `cli/` from GitHub

## Android (`android/`)
UI languages: English (fallback), French, German, Spanish and Italian; follows the system language.

- Kotlin, Compose for the app, Glance for widgets; minSdk 31
- No comments in code or tests, except the license header of each file
- Every `.kt` / `.kts` file starts with this header, then a blank line:
  ```
  /*
   * Copyright (C) 2026 Sygix
   * SPDX-License-Identifier: AGPL-3.0-or-later
   */
  ```
- No user-facing text in Kotlin: strings go to `values/strings.xml` (English fallback) and `values-{fr,de,es,it}/strings.xml`; stored data (snapshots, errors) stays language-neutral (enums, codes)
- Widget classes must stay distinct after R8 (`-keep` rule in `proguard-rules.pro`): Glance finds widgets by class name
- Any widget layout change: run `./gradlew testDebugUnitTest` and check `app/build/widget-previews/*-matrix.png` for clipped content

## CLI (`cli/`)
- Quota readers and threshold decisions are shared (`quota.ts`, `usage.ts`, `command.ts`, `policy.ts`, `limits.ts`), and so is the display (`display.ts`); client integrations: `hooks/hooks.json`, `hooks/claude.ts` and `hooks/register.ts` for Claude Code, `index.ts` for OpenCode, `hooks/codex.json` and `jauge.ts` for Codex. `jauge.ts` is also the `jauge` command
- TypeScript only, no `.js`, `.mjs` or `.cjs`. `hooks/register.ts`, `usage.ts`, `command.ts`, `policy.ts` and `display.ts` run inside Claude Code, which has neither Node nor Bun APIs: only `$`. `index.ts` and `limits.ts` run inside OpenCode: `node:` APIs only. `Bun` APIs only in `jauge.ts`
- Always start Bun with `--no-env-file --config=/dev/null`: hooks run in the user's project, whose `bunfig.toml` could run code
- No comments in code
- A counter that cannot be read must block, unless a reading under five minutes old can stand in for it
- Read Claude quotas with the `get_usage` control request and `skip_behaviors`, never with `/usage`: that command scans every recent transcript before it answers. The request is experimental: check it when updating the Claude Code version in `test.yml`
- One reading, retry included, stays under 25 seconds: Codex kills the hooks after 40
- Checks from `cli/`: `bun --no-env-file --config=/dev/null install --frozen-lockfile`, `bun --no-env-file --config=/dev/null run check`, `bun --no-env-file --config=/dev/null run check:claude`. Bun tests use `.spec.ts`; the Claude Code test runner owns `.test.ts`
- The agent tool may set or lower a threshold, never raise one or turn Jauge off
- Never read, store or log a token: sign-in belongs to the official CLIs. If Jauge ever needs its own credential, it goes in the system keyring, never in a file or in plugin storage
- For CLI changes, bump the shared SemVer in `package.json` and both `plugin.json` files with `bun --no-env-file --config=/dev/null run version:set X.Y.Z`. Keep the marketplace entry unversioned. A version bump merged to `main` publishes `jauge--vX.Y.Z` via `test.yml`
- Keep the "Instructions for agents" section of `cli/README.md` accurate, for installing and updating

## Git
- Conventional Commits in English; branches `feat/`, `fix/`, `chore/`; rebase only, signed commits
- `main` is protected: pull request with the `test` check, linear history, signatures
- Android releases: signed `vX.Y.Z` tag, built and signed by `release.yml` in the `production` environment

## Public repository
Never push secrets (keystore, tokens), local paths, account names or raw API responses. Release signing secrets live in the `production` environment only.
