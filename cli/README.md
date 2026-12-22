# Jauge CLI

Usage thresholds for Claude Code, OpenCode V2 and Codex CLI. Near the threshold, the agent is told to stop and sum up its work; at the threshold, new work is blocked. Jauge runs locally and never changes your account, credit or billing settings. Its messages are in French for now.

## Install with your agent

Paste this line into Claude Code, OpenCode or Codex CLI:

```text
Install or update Jauge for the coding CLI you are running in: read https://raw.githubusercontent.com/Sygix/Jauge/main/cli/README.md and follow its "Instructions for agents" section.
```

Paste the same line again later to update.

## Install manually

[Bun](https://bun.sh) 1.3 or later is required, on the `PATH` that starts your coding CLI.

### Claude Code

```bash
claude plugin marketplace add Sygix/Jauge
claude plugin install jauge@jauge --scope user
```

In a session that is already open, run `/reload-plugins`.

### OpenCode and Codex CLI

Both need a local copy and the `jauge` command:

```bash
git clone https://github.com/Sygix/Jauge.git ~/.local/share/jauge
mkdir -p ~/.local/bin && ln -s ~/.local/share/jauge/cli/jauge.ts ~/.local/bin/jauge
```

`~/.local/bin` must be on your `PATH`. There is nothing to build and no dependency to install.

For OpenCode, add the absolute path of that `cli/` directory to `plugins` in `~/.config/opencode/opencode.json(c)`, then run `/reload`:

```jsonc
{
  "plugins": ["/home/you/.local/share/jauge/cli"]
}
```

ChatGPT usage, in Codex CLI or in OpenCode, is read through the official Codex CLI: `bun add --global @openai/codex` if `codex` is not on your `PATH`.

## Update

Every commit on `main` counts as a new version.

- **Claude Code**: `claude plugin marketplace update jauge && claude plugin update jauge@jauge`, then `/reload-plugins`. To update automatically, open `/plugin`, select `jauge` under **Marketplaces** and turn on auto-update.
- **OpenCode and Codex CLI**: `git -C ~/.local/share/jauge pull --ff-only`, then `/reload` in OpenCode. Codex CLI uses the new version at its next launch.

## Instructions for agents

Read this whole section first. Then follow **Install** or **Update**, depending on what you find.

1. Identify the client you are running in: Claude Code, OpenCode or Codex CLI. Work on that client only, unless the user asked for more. If you cannot tell, ask.
2. Look for an existing installation: `claude plugin list` for Claude Code, `~/.local/share/jauge` for the others. An OpenCode user may keep the clone elsewhere: the `plugins` entry in the OpenCode configuration gives its path.

### Install

1. Check that `bun --version` is 1.3 or later. If not, stop, and ask the user before installing or upgrading Bun.
2. Run the matching commands from [Install manually](#install-manually). If `~/.local/share/jauge` or `~/.local/bin/jauge` exists but is not Jauge, stop and ask.
3. For OpenCode, edit the existing user configuration: keep its comments and other entries, write the absolute path (no `~`), and do not add a duplicate. For OpenCode or Codex CLI, check that `codex --version` works; if it does not, ask the user before installing it.
4. Verify. Claude Code: `claude plugin list` shows `jauge@jauge` enabled. OpenCode: the configured path contains `index.ts`. OpenCode and Codex CLI: `command -v jauge` finds the command.
5. Report what you changed, then give the user the steps you must not do for them:
   - Claude Code: `/reload-plugins`, then `/jauge 80 40`.
   - OpenCode: `/reload`; with a ChatGPT sign-in, `jauge codex-login` in another terminal, then `/jauge setup confirm`; then `/jauge 80 40`.
   - Codex CLI: `jauge codex-login` if Codex is not signed in, then `jauge codex --five-hour 80 --week 40`, and approve the hooks in `/hooks`.

### Update

1. Note the current version: the one `claude plugin list` shows, or `git -C <clone> rev-parse --short HEAD`.
2. Run the matching commands from [Update](#update). If the clone has local changes or `git pull --ff-only` fails, stop and show the user why: never reset, stash or delete anything there.
3. Compare the version again. If it did not change, tell the user Jauge was already up to date.
4. For a clone, summarize what changed with `git -C <clone> log --oneline <old>..HEAD -- cli`.
5. Tell the user to run `/reload-plugins` or `/reload`. In Claude Code, they should then check `/jauge status`.

### Limits

Before the user signs in to Codex, recommend the keyring setting from [Credentials](#credentials); change it only if they agree.

Never sign in, read credential files, handle tokens, change billing settings, approve hooks or choose thresholds on the user's behalf. Do not use `sudo`: if a command needs it, stop and explain.

## Use

Start `claude` or `opencode` as usual, then in the session:

```text
/jauge 80 40
/jauge status
/jauge off
```

`80 40` means 80 % **used** of the 5-hour session or 40 % of the week, whichever comes first. With `/jauge 80`, the weekly counter is still watched at 95 % when it is published.

The agent is told to stop five points before each threshold: `/jauge 80` warns from 75 %. A threshold of 5 % or less therefore stops the work right away.

Thresholds belong to the session, and a new session starts without any. When you resume a Claude Code session, enter the command again. OpenCode keeps the thresholds of each session.

### OpenCode with "Sign in with ChatGPT"

OpenCode keeps its own connection for the model, but that connection gives plugins no documented access to subscription percentages. Jauge reads them through Codex CLI instead. Once:

1. In another terminal, run `jauge codex-login` and sign in with the **same ChatGPT account and workspace** as in OpenCode.
2. In OpenCode, run `/jauge setup confirm`. It shows the percentages it read and links them to the active OpenAI connection.

Jauge stores a fingerprint of the Codex identity, never a token. It cannot check the workspace, so that part is up to you. Changing the OpenCode connection or the Codex account voids the link.

With **Claude Agent** in OpenCode, Jauge uses your local Claude subscription: no setup, and no support for gateways or account rotation.

### Codex CLI

```bash
jauge codex --five-hour 80 --week 40
```

Codex CLI has no equivalent custom slash command, so thresholds are chosen at launch. Open `/hooks` to review and approve the launcher's hooks before the first prompt. They block new prompts and supported tools at the threshold. Within a turn that is already running, they ask the agent to stop, but Codex may still make model calls.

## When usage is read

- **Claude Code**: structured `/usage`, before a prompt, after a batch of tools and before compaction. Reading it runs no model turn. The folder must be trusted, and your organization must allow local hooks and plugins.
- **OpenCode**: before each covered model step, read again each time. OpenAI usage comes from the local Codex server (`account/rateLimits/read`), Claude Agent usage from `/usage`.
- **Codex CLI**: the same Codex call, at its hook checkpoints.

If a read fails, Jauge uses the last successful one for up to five minutes. After that, or if a requested counter is missing, work is blocked wherever the client allows it. Claude reads are tried twice. To see what Jauge reads, run `jauge usage claude` or `jauge usage codex`.

## Credentials

Jauge never reads, stores or sends a token. Claude Code and Codex CLI sign in and keep their own credentials; Jauge only asks them for usage counters. It writes the last counters and a SHA-256 fingerprint of the Codex account email to `~/.cache/jauge`, readable only by you, and OpenCode's plugin storage keeps the thresholds and that same fingerprint.

Codex CLI may keep its tokens in a plaintext file, `~/.codex/auth.json`. To keep them in the system keyring instead, add this line at the top level of `~/.codex/config.toml` **before** signing in:

```toml
cli_auth_credentials_store = "keyring"
```

If you were already signed in, run `codex logout` first, add the line, then `jauge codex-login`. Codex fails if no keyring is available, for example on a server without a desktop session. In that case, protect `auth.json` like a password.

## Limitations

Jauge does not reserve quota. A call already in flight, a delayed counter, a mode that draws directly on credits (such as `/fast` in Claude Code) or another active session can exceed the threshold. Hosted tasks, `claude.ai` and `chatgpt.com` are not covered.

## Development

```bash
bun install
bun run check
claude plugin validate ..
```

Bun runs the TypeScript sources directly. Dependencies are only used for type checking and tests. Every Bun command that Jauge starts passes `--no-env-file --config=/dev/null`: without these options, Bun would load the `.env` and `bunfig.toml` of the project the user has open, and a `bunfig.toml` can run code.

References: [Claude Code hooks](https://code.claude.com/docs/en/hooks), [Claude Code mod commands](https://code.claude.com/docs/en/plugins/mods/api#add-a-command), [OpenCode plugins](https://opencode.ai/docs/build/plugins/server), [Sign in with ChatGPT limitations](https://github.com/openai/codex/issues/54219), [Codex App Server](https://developers.openai.com/codex/app-server/#6-rate-limits-chatgpt), [Codex hooks](https://developers.openai.com/codex/hooks).

## License

AGPL-3.0-or-later, see [LICENSE](../LICENSE).
