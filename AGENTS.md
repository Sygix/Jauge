# AGENTS.md

## Overview
Monorepo, owner: Sygix. Each project is self-contained; run its commands from its own directory.
- `android/`: Gradle project, home screen widgets (Glance) tracking AI subscription usage
- `cli/`: Node.js usage thresholds for Claude Code, OpenCode and Codex CLI (`/jauge`), no build step and no runtime dependency
- `.claude-plugin/marketplace.json`: must stay at the root so Claude Code can install `cli/` from GitHub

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
- Quota readers and threshold decisions are shared (`limits.mjs`, `policy.mjs`); each client only has a thin integration: `hooks/` for Claude Code, `index.js` for OpenCode, `jauge.mjs` for the command and the Codex launcher
- No comments in code
- A counter that cannot be read must block, unless a reading under five minutes old can stand in for it
- Checks: `node --test`, and `claude plugin validate .` from the repository root
- Never read, store or log a token: sign-in belongs to the official CLIs. If Jauge ever needs its own credential, it goes in the system keyring, never in a file or in plugin storage
- User-facing change: bump `version` in both `.claude-plugin/plugin.json` and `package.json`, and keep the "Instructions for agents" section of `cli/README.md` accurate

## Git
- Conventional Commits in English; branches `feat/`, `fix/`, `chore/`; rebase only, signed commits
- `main` is protected: pull request with the `test` check, linear history, signatures
- Android releases: signed `vX.Y.Z` tag, built and signed by `release.yml` in the `production` environment

## Public repository
Never push secrets (keystore, tokens), local paths, account names or raw API responses. Release signing secrets live in the `production` environment only.
