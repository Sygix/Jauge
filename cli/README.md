# Jauge CLI

Stop a coding session before it uses up your subscription. Jauge adds usage thresholds to Claude Code, Codex CLI and OpenCode V2.

```text
/jauge 5h 80 semaine 40
```

This stops the work at **80 % used** of the 5-hour limit or **40 % used** of the weekly limit, whichever comes first. In Codex CLI, type it without the slash.

- **Five points before a threshold**, the agent is told to stop and sum up its work.
- **At the threshold**, new work is blocked, subagents included.
- **Everything runs locally.** Jauge never changes your account, credit or billing settings.

Jauge's messages are in French for now.

**Contents:** [Install](#install) · [Use](#use) · [Update](#update) · [Instructions for agents](#instructions-for-agents) · [Limitations](#limitations) · [How it works](#how-it-works) · [Credentials](#credentials) · [Development](#development)

## Install

### With your agent

Paste this line into Claude Code, Codex CLI or OpenCode. Paste it again later to update.

```text
Install or update Jauge for the coding CLI you are running in: read https://raw.githubusercontent.com/Sygix/Jauge/main/cli/README.md and follow its "Instructions for agents" section.
```

### Manually

| | Claude Code | Codex CLI | OpenCode |
| --- | --- | --- | --- |
| Installed as | Plugin | Plugin | Plugin from a git clone |
| [Bun](https://bun.sh) 1.3 or later | Not needed | Required on the `PATH` | Required for the `jauge` command |
| Subscription | Claude | ChatGPT, not an API key | ChatGPT, or Claude through Claude Agent |

#### Claude Code

```bash
claude plugin marketplace add Sygix/Jauge
claude plugin install jauge@jauge --scope user
```

In a session that is already open, run `/reload-plugins`.

#### Codex CLI

```bash
codex plugin marketplace add Sygix/Jauge
codex plugin add jauge@jauge
```

Then start `codex` as usual and approve the hooks named "Jauge : contrôle des quotas" in `/hooks`. **Until you approve them, no threshold applies.**

#### OpenCode

1. Clone the repository and link the `jauge` command. There is nothing to build.

   ```bash
   git clone https://github.com/Sygix/Jauge.git ~/.local/share/jauge
   mkdir -p ~/.local/bin
   ln -s ~/.local/share/jauge/cli/jauge.ts ~/.local/bin/jauge
   ```

   `~/.local/bin` must be on your `PATH`.

2. Add the absolute path of the `cli/` directory to `~/.config/opencode/opencode.json(c)`:

   ```jsonc
   {
     "plugins": ["/home/you/.local/share/jauge/cli"]
   }
   ```

3. Run `/reload` in OpenCode.
4. If you use "Sign in with ChatGPT", [link your ChatGPT account](#opencode-with-sign-in-with-chatgpt) once.

### From a release

For a fixed version without an agent or a Git clone, download `Jauge-CLI-vX.Y.Z.tar.gz` and its `.sha256` file from the same **Jauge CLI** entry in [Releases](https://github.com/Sygix/Jauge/releases). The Latest link is reserved for Android. In a new directory containing both files, substitute the release version:

```bash
version=0.1.0
sha256sum -c "Jauge-CLI-v$version.tar.gz.sha256"
tar -xzf "Jauge-CLI-v$version.tar.gz"
cd "Jauge-CLI-v$version"
```

Keep the extracted directory in a permanent location. For Claude Code or Codex, follow the manual commands above, replacing `Sygix/Jauge` in `marketplace add` with the absolute path of this extracted directory. For OpenCode, use the extracted `cli/` directory for the plugin path and link its executable `jauge.ts` as `jauge`. Follow the same hook approval and account setup steps as above.

Local archives stay on the selected version. To upgrade one, verify and extract the next archive separately and switch the local marketplace or OpenCode path and command link to the new directory. Keep the old directory until you verify the new one.

## Use

Start your client as usual, then type in the session:

| | Claude Code, OpenCode | Codex CLI |
| --- | --- | --- |
| Set both thresholds | `/jauge 5h 90 semaine 80` | `jauge 5h 90 semaine 80` |
| Change one, keep the other | `/jauge 5h 90` or `/jauge semaine 80` | `jauge 5h 90` or `jauge semaine 80` |
| Show usage and thresholds | `/jauge` or `/jauge status` | `jauge` or `jauge status` |
| Turn them off | `/jauge off` | `jauge off` |
| Turn them on again, with the same values | `/jauge on` | `jauge on` |

- **Write it as you say it:** `/jauge 5 heures 90 %`, `/jauge 90 % sur 5 heures et 80 % sur la semaine` and `/jauge cinq heures quatre-vingt-dix pour cent` also work, and so does `week`. In digits, the short form `/jauge 90 80` means 5-hour, then weekly. The reply always spells out both thresholds; anything Jauge does not understand changes nothing.
- **Ask your agent**: "how much have I used, and when do my limits reset?" With an active threshold, agents can read usage, thresholds and reported reset times. In Claude Code and OpenCode, agents can also set or lower a threshold when asked. Only you can raise a threshold, turn Jauge off or arm auto-resume.
- **Status:** one line per limit, with a green, orange or red mark for usage below, near or at the threshold. In OpenCode, only the mark is colored.
- **Activation:** setting or restoring thresholds requests a new reading immediately. When you reopen a session, Jauge retries a failed or incomplete reading once within the same check. It never resends your prompt. A reading marked `non utilisée` is shown only to explain a blocked call. Work already in flight can still finish.

  ```text
  Jauge active
  ● 5 h      █░░░░░░░░░    6 % · seuil 90 %
  ▲ semaine  █████████░   86 % · seuil 90 %
  ```

- **Warning margin:** a threshold of 80 warns from 75 %. At very low thresholds, the warning starts at 1 % so work can resume after the counter returns to 0 %.
- **Weekly limit:** if you only set the 5-hour threshold, it is still watched, at 95 %, when your subscription reports one.
- **Scope:** thresholds belong to one session. A resumed session keeps them, and subagents share them. An OpenCode fork inherits them; a Codex fork starts without any.

### Resume after a quota reset

Enter `/jauge reprise on` (`jauge reprise on` in Codex CLI) in the main session with active thresholds. It stays enabled for later tasks in that session. Jauge tracks work paused by quotas in the main conversation and in its agents and subagents. When the CLI can address a paused agent directly, Jauge continues in its existing conversation. If Claude Code or Codex cannot address the paused subagent, Jauge asks an owning conversation to pick up that subagent’s remaining work.

Jauge waits for a fresh reading that puts all relevant quotas below the warning margin. If both the 5-hour and weekly counters are too high, the reset of just one is not enough. An early warning only schedules a continuation if the agent indicates there is still work to do. If no reset time is available, Jauge checks periodically.

- If you send a message to a paused conversation, Jauge checks immediately. A blocked message is not queued. An accepted message supersedes the pending automatic continuation. An interrupted task is not automatically restarted.
- `/jauge status` (`jauge status` in Codex) shows whether resumption is active and the quota reset times. In Claude Code and OpenCode it also lists waits for paused subagents. Agent-readable quota reports include the exact UTC reset timestamp.
- `/jauge reprise off` (`jauge reprise off` in Codex) cancels pending automatic continuations and keeps the thresholds active.
- Leave the Claude Code session or OpenCode server running. Closing it or reloading the plugin cancels pending continuations. Codex CLI needs a live session on the local Codex daemon with queue support. Codex and OpenCode with ChatGPT require a Codex version that reports the selected workspace.

### Codex CLI: no leading slash

Codex rejects slash commands it does not know before plugins see them, so type `jauge 5h 90 semaine 80` as a plain message. A space followed by `/jauge 5h 90 semaine 80` also works. Jauge catches the message, and no model call is made. Without a slash, start with a number, `5h`, `semaine`, `status`, `on`, `off` or `reprise`: other sentences go to the model.

You should see "Jauge active". If the model answers instead, the hooks are not approved: open `/hooks`.

### OpenCode with "Sign in with ChatGPT"

OpenCode does not give plugins your ChatGPT usage, so Jauge reads it through the official Codex CLI. You need `codex` on your `PATH`; install it with the package manager you already use, for example `brew install --cask codex` or `mise use --global codex`.

Then, once:

1. In another terminal, run `jauge codex-login` and sign in with the **same ChatGPT account and workspace** as in OpenCode.
2. In OpenCode, run `/jauge setup confirm`. It shows the percentages it read and links them to the active OpenAI connection.

Jauge cannot check that the workspace is the same: that part is up to you. If you change the OpenCode connection or the Codex account, run the setup again.

With **Claude Agent** in OpenCode, there is no setup: Jauge uses your local Claude subscription.

## Update

The three plugins share one CLI version. GitHub [Releases](https://github.com/Sygix/Jauge/releases) lists these as `jauge--vX.Y.Z`, independently of Android. For Git-based installations:

| Client | Command | Then |
| --- | --- | --- |
| Claude Code | `claude plugin marketplace update jauge && claude plugin update jauge@jauge` | `/reload-plugins` |
| Codex CLI | `codex plugin marketplace upgrade jauge` | Restart `codex`, approve the hooks again in `/hooks` |
| OpenCode | `git -C ~/.local/share/jauge pull --ff-only` | `/reload` |

Claude Code can also update Jauge by itself: open `/plugin`, select `jauge` under **Marketplaces** and turn on auto-update.

## Instructions for agents

Read this whole section before running anything.

### Safety limits

- Never sign in, read credential files, handle tokens, change billing settings, approve hooks or choose thresholds on the user's behalf. Setting the exact values the user gives you is fine.
- Do not use `sudo`. If a command needs it, stop and explain.
- Ask before installing or upgrading Bun or Codex CLI.
- Never overwrite, reset, stash or delete something you did not create. If a path listed below exists but is not Jauge, stop and ask.
- Before the user signs in to Codex, recommend the keyring setting from [Credentials](#credentials). Change it only if they agree.

### 1. Find out what is there

Identify the client you are running in: Claude Code, Codex CLI or OpenCode. Work on that client only, unless the user asked for more. If you cannot tell, ask.

Check **each client you work on** separately. Jauge may be installed for one and missing for another.

| Client | Jauge is installed if |
| --- | --- |
| Claude Code | `claude plugin list` shows `jauge@jauge` |
| Codex CLI | `codex plugin list --marketplace jauge` shows `jauge@jauge` as installed |
| OpenCode | `plugins` in the OpenCode configuration contains the path of a Jauge `cli/` directory |

Keep `--marketplace jauge`: without it, `codex plugin list` also queries remote catalogs and can take minutes. "No plugins found" means that Jauge is not installed.

Then follow **Install** or **Update** for that client. In a partial state, do only the missing steps:

- **Marketplace present, plugin missing:** update the marketplace with the command from [Update](#update), then install the plugin.
- **Clone present, `jauge` link or OpenCode entry missing:** keep the clone, update it, then add what is missing. The clone may be somewhere other than `~/.local/share/jauge`: the OpenCode entry or the target of the `jauge` link gives its path.
- **Clone present, Codex plugin missing:** install the plugin. Codex CLI no longer uses the clone, and the former `jauge codex` launcher no longer exists. Leave the clone in place, since OpenCode may use it.

### 2. Install

1. Check the requirements:
   - Codex CLI and OpenCode: `bun --version` is 1.3 or later.
   - Codex CLI, and OpenCode with a ChatGPT sign-in: `command -v codex` finds the command and `codex --version` works. If Codex is missing, propose the package manager that already manages the user's other tools. `bun add --global @openai/codex` is a last resort.
   - A tool can be installed but missing from the `PATH`, in particular in Bun's global folder (`bun pm bin --global`). Check there before installing it again, and tell the user which folder to add to the `PATH`.
2. Run the commands for the client from [Manually](#manually).
3. For OpenCode, edit the existing user configuration: keep its comments and other entries, write the absolute path without `~`, and do not add a duplicate.
4. [Verify](#4-verify).
5. Write the final report, in the user's language. It **must** contain these three parts, in this order:
   1. What you changed, and what you could not verify.
   2. The limits. State them in the report itself; a link is not enough. Give every point of [Limits for all clients](#limits-for-all-clients), plus every point for each client you installed Jauge for: [Claude Code](#claude-code-limits), [Codex CLI](#codex-cli-limits) or [OpenCode](#opencode-limits).
   3. The steps that are up to the user:

| Client | Steps for the user |
| --- | --- |
| Claude Code | `/reload-plugins`, then `/jauge 5h 80 semaine 40` |
| Codex CLI | `codex login` if not signed in with ChatGPT. Restart `codex`, approve "Jauge : contrôle des quotas" in `/hooks`, then type `jauge 5h 80 semaine 40` without a slash |
| OpenCode | `/reload`. With a ChatGPT sign-in, `jauge codex-login` in another terminal, then `/jauge setup confirm`. Then `/jauge 5h 80 semaine 40` |

Present the values as an example: the user chooses them. Also say whether the agent can change thresholds in their client: yes in Claude Code and OpenCode, within the limits you just stated; no in Codex CLI.

For Codex CLI, explain that automatic resumption requires a live session on the local Codex daemon with queue support. In other sessions, send another message after the reset; Jauge checks the quotas before admitting it. Do not start the daemon or enable resumption as part of installing Jauge.

### 3. Update

1. Find the local copy of the repository, `<repo>`, and note `version` in `<repo>/cli/package.json` and the commit with `git -C <repo> rev-parse --short HEAD`. Older installations may only have a commit. If the path is an extracted archive, follow [From a release](#from-a-release) and respect the user's version choice. Never run `git pull` in an extracted archive.
   - Claude Code: `installLocation` of `jauge` in `claude plugin marketplace list --json`. Also note the version in `claude plugin list`.
    - Codex CLI: `root` of `jauge` in `codex plugin marketplace list --json`. If `codex plugin list --marketplace jauge` reports `local`, check `cli/.codex-plugin/plugin.json`.
   - OpenCode: the clone.
2. Run the command for the client from [Update](#update). If the clone has local changes or `git pull --ff-only` fails, stop and show the user why.
3. Compare the CLI versions again. A new Android tag or a documentation-only commit does not change the plugin version. If nothing changed, say that Jauge was already up to date.
4. Otherwise, summarize `git -C <repo> log --oneline <old>..HEAD -- cli`, and look for changes to the limits in `git -C <repo> diff <old> HEAD -- cli/README.md`. If the [limits for all clients](#limits-for-all-clients) or those of the user's client changed, state them again as in step 5 of Install. If the old commit is no longer available, skip the summary and state the limits.
5. [Verify](#4-verify), then give the user the step from the "Then" column of [Update](#update). They can check the result with `/jauge status`, or `jauge status` in Codex CLI.

### 4. Verify

| Client | Installation | Usage reading |
| --- | --- | --- |
| Claude Code | `claude plugin list` shows `jauge@jauge` enabled | Nothing to run: Jauge reads usage inside the session |
| Codex CLI | `codex plugin list --marketplace jauge` shows `jauge@jauge` as `installed, enabled` | `bun --no-env-file --config=/dev/null <repo>/cli/jauge.ts usage codex`, with `<repo>` from `codex plugin marketplace list --json` (`root`) |
| OpenCode | The configured path contains `index.ts`, and `command -v jauge` finds the command | `jauge usage codex` with a ChatGPT sign-in, `jauge usage claude` with Claude Agent |

The usage command must print percentages. A `staleSeconds` field means that the read **failed** and that an older one was used: wait a moment and try again. If Codex is not signed in yet, leave this check to the user.

You cannot check that the user approved the Codex hooks.

## Limitations

### Limits for all clients

- Jauge does not reserve quota. A request already in flight, another active session or a counter that lags can take usage past the threshold.
- The agent is told to stop five points before each threshold, so work usually ends a little early: with 80, from 75 %.
- Thresholds apply to one session. A new session has none until you set them.
- If usage cannot be read and the last reading is more than five minutes old, new work is blocked until a read succeeds or you turn Jauge off. The same applies if your subscription does not report a limit you set a threshold for.
- Tasks hosted by the provider, `claude.ai` and `chatgpt.com` are not covered.

### Claude Code limits

- The agent can set or lower a threshold when you ask, but it cannot raise one or turn Jauge off. You do that with `/jauge`.
- Modes that draw directly on credits, such as `/fast`, can spend past the threshold.
- Sessions started with `--bare` skip plugins, so no threshold applies.
- The folder must be trusted, and your organization must allow plugins with hooks modules. Otherwise Jauge does not run.

### Codex CLI limits

- The agent can read usage, reset times and active thresholds with the read-only status command Jauge provides when a threshold is active. Only you can change thresholds, with `jauge` commands.
- Automatic resumption is available for live sessions on the local Codex daemon with queue support and a verifiable ChatGPT workspace. The agent must report that work remains: a blocked tool call alone does not mean the task is unfinished. Jauge does not start the daemon or reopen an unloaded session. If the hook cannot address a subagent directly, the nearest addressable parent receives the continuation. Outside a supported session, send another message after the reset; Jauge checks the quotas before admitting it.
- No threshold applies until you approve the Jauge hooks in `/hooks`, and again after each update.
- No threshold applies if Bun is not on the `PATH`. Codex shows a message in that case.
- A turn that is already running cannot be cut: its next supported tools are blocked, but the model may still answer.
- Goals (`/goal`) can keep starting turns past a threshold.
- `codex exec` cannot set a threshold for its own run.
- A forked session starts without thresholds.
- Codex limits that cover a single model are not watched.
- Hosted web search and messages sent to a subagent that is already running are not checked.

### OpenCode limits

- The agent can set or lower a threshold when you ask, but it cannot raise one or turn Jauge off. You do that with `/jauge`.
- Only "Sign in with ChatGPT" and Claude Agent are watched. Other providers have no threshold.
- With Claude Agent, gateways, API keys and account rotation are not supported: requests are blocked while a threshold is set.
- With OpenAI models, requests are blocked while a threshold is set until you link your ChatGPT account with `/jauge setup confirm`. OpenAI API keys are not supported.
- Prompts sent to another existing session and direct calls to the generation API are not covered.
- If the plugin fails to load, OpenCode continues without it, and no threshold applies. Check `/jauge status` after an update.

## How it works

| | Claude Code | Codex CLI | OpenCode |
| --- | --- | --- | --- |
| Checked before | Every model request and compaction | Prompts, supported tools, new subagents and compaction; also after tools | Every model step and compaction |
| Usage comes from | The session's last response and the local `claude` command | The local Codex server | The local Codex server, or the local `claude` command for Claude Agent |
| Routine reads | `claude` every minute | Every 30 seconds | At each check |

Reading usage runs no model turn. Jauge asks `claude` for the quotas alone: typing `/usage` also scans every transcript of the last seven days, which can take minutes after a restart. `claude` can reuse its own reading for up to a minute. A window that ended less than 90 seconds ago in that reading counts as empty.

Activation, retries and checks after a pause can read sooner. A read can take up to 25 seconds, retry included. If it fails, a counter can serve as a backup while it is under five minutes old and its window has not reset. A missing required counter blocks new calls. Automatic continuation requires a fresh reading. `off` always lifts the block.

A weekly limit that covers a single Claude model only stops requests to that model.

### The `jauge` command

It is installed with the OpenCode steps:

```bash
jauge usage claude
jauge usage codex
jauge codex-login
```

`jauge usage` prints what Jauge reads. `jauge codex-login` runs the sign-in of the official Codex CLI.

## Credentials

Jauge never reads, stores or sends a token. Claude Code and Codex CLI sign in and keep their own credentials; Jauge only asks them for usage counters.

| Stored on your computer | Where |
| --- | --- |
| Thresholds of each session | Plugin storage of each client |
| Last usage counters | `~/.cache/jauge`, readable only by you; plugin storage for Claude Code |
| SHA-256 fingerprint of the Codex account email | `~/.cache/jauge`, and OpenCode's plugin storage |

<details>
<summary>Keep Codex tokens in the system keyring</summary>

Codex CLI may keep its tokens in a plaintext file, `~/.codex/auth.json`. To use the system keyring instead, add this line at the top level of `~/.codex/config.toml` **before** signing in:

```toml
cli_auth_credentials_store = "keyring"
```

If you were already signed in, run `codex logout` first, add the line, then run `codex login`.

Codex fails if no keyring is available, for example on a server without a desktop session. In that case, protect `auth.json` like a password.

</details>

## Development

From this directory:

```bash
bun --no-env-file --config=/dev/null install --frozen-lockfile
bun --no-env-file --config=/dev/null run check
bun --no-env-file --config=/dev/null run check:claude
```

There is no build step. Claude Code and OpenCode load the TypeScript sources themselves; Bun runs the `jauge` command and the Codex hooks. Dependencies are only used for type checking and tests.

Every Bun command that Jauge starts passes `--no-env-file --config=/dev/null`. Without these options, Bun would load the `.env` and `bunfig.toml` of the project the user has open, and a `bunfig.toml` can run code.

<details>
<summary>References</summary>

- [Claude Code hooks](https://code.claude.com/docs/en/hooks)
- [Claude Code mod commands](https://code.claude.com/docs/en/plugins/mods/api#add-a-command)
- [Codex hooks](https://developers.openai.com/codex/hooks)
- [Codex App Server](https://developers.openai.com/codex/app-server/#6-rate-limits-chatgpt)
- [OpenCode plugins](https://opencode.ai/docs/build/plugins/server)
- [Sign in with ChatGPT limitations](https://github.com/openai/codex/issues/54219)

</details>

## License

AGPL-3.0-or-later, see [LICENSE](../LICENSE).
