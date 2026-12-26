# Jauge

Keep an eye on your AI subscriptions, and stop your coding sessions before they use up your quota.

Jauge has two independent parts:

| | What it does | Works with |
| --- | --- | --- |
| **[Usage thresholds](cli/README.md)** | Stops a coding session at the usage percentage you choose | Claude Code, Codex CLI, OpenCode |
| **[Android widgets](android/README.md)** | Shows your subscription usage on your home screen | Claude, ChatGPT Codex, Nous Portal, OpenRouter, OpenCode |

## Usage thresholds

Paste this line into Claude Code, Codex CLI or OpenCode. The agent installs Jauge, or updates it:

```text
Install or update Jauge for the coding CLI you are running in: read https://raw.githubusercontent.com/Sygix/Jauge/main/cli/README.md and follow its "Instructions for agents" section.
```

Then set your thresholds in a session:

| Client | Type |
| --- | --- |
| Claude Code, OpenCode | `/jauge 5h 80 semaine 40` |
| Codex CLI | `jauge 5h 80 semaine 40` |

Work stops at 80 % of the 5-hour limit or 40 % of the weekly limit, whichever comes first.

You can also [install manually](cli/README.md#manually) or download a [versioned CLI archive](cli/README.md#from-a-release). See the [CLI README](cli/README.md) for credentials and limitations.

## Android widgets

<img src="android/docs/previews/overview-light-text.png" alt="Overview widget at several sizes, with usage bars and rings for Claude, Codex and Nous" width="320">

Download the APK from the [latest release](https://github.com/Sygix/Jauge/releases/latest). Android 12 or later is required.

Sign-in, refresh and build details: [Android README](android/README.md).

## Repository

Each part is self-contained: run its commands from its own directory. The [Releases page](https://github.com/Sygix/Jauge/releases) lists two independent version series:

| Product | Git tag | Files |
| --- | --- | --- |
| Android | `vX.Y.Z` | Signed `Jauge-vX.Y.Z.apk` (GitHub Latest) |
| Claude Code, Codex CLI and OpenCode | `jauge--vX.Y.Z` | `Jauge-CLI-vX.Y.Z.tar.gz` and SHA-256 checksum |

See [Releasing Jauge](CONTRIBUTING.md#releasing-jauge) for the CI workflow.

See [CONTRIBUTING.md](CONTRIBUTING.md) to report a bug or suggest an idea, and [SECURITY.md](SECURITY.md) to report a vulnerability.

## Disclaimer

Jauge is not affiliated with Anthropic, OpenAI, Nous Research, OpenRouter or OpenCode.

## License

AGPL-3.0-or-later, see [LICENSE](LICENSE).
