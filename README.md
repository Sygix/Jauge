# Jauge

Keep an eye on your AI subscriptions, and stop your coding sessions before they run into extra usage.

| Project | What it does |
| --- | --- |
| [`android/`](android/README.md) | Home screen widgets for Claude, ChatGPT Codex, Nous Portal, OpenRouter and OpenCode usage |
| [`cli/`](cli/README.md) | Usage thresholds for Claude Code, OpenCode and Codex CLI sessions, set with `/jauge` |

## Android widgets

![Overview widget](android/docs/previews/overview-light-text.png)

Download the APK from the [latest release](https://github.com/Sygix/Jauge/releases/latest). Requires Android 12 or later. Sign-in, refresh and build details are in the [Android README](android/README.md).

## CLI usage thresholds

Paste this line into Claude Code, OpenCode or Codex CLI, and the agent installs Jauge for you, or updates it:

```text
Install or update Jauge for the coding CLI you are running in: read https://raw.githubusercontent.com/Sygix/Jauge/main/cli/README.md and follow its "Instructions for agents" section.
```

Then, in a Claude Code or OpenCode session, `/jauge 80 40` stops the work at 80 % of the 5-hour session or 40 % of the week, whichever comes first. Codex CLI takes its thresholds at launch. Manual installation and limitations are in the [CLI README](cli/README.md).

## Repository

Each project is self-contained: run its commands from its own directory. `v*` tags release the Android app only; the CLI is installed from the repository.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Disclaimer

Jauge is not affiliated with Anthropic, OpenAI, Nous Research, OpenRouter or OpenCode.

## License

AGPL-3.0-or-later, see [LICENSE](LICENSE).
