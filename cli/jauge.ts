#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withAnsi, withoutSlash } from "./display.ts";
import { causeOf, claudeUsage, codexCommand, codexUsage, GuardError, unavailable, usageStatus } from "./limits.ts";
import { commandPolicy, promptCommand } from "./policy.ts";
import type { Policy, Saved } from "./policy.ts";
import { assess, signOff } from "./usage.ts";
import type { Verdict } from "./usage.ts";

const [action, ...args] = process.argv.slice(2);
const hookFreshMs = 30_000;

async function codexHook() {
  const { hook_event_name: event, session_id: sessionID, prompt } = JSON.parse(await Bun.stdin.text());
  const folder = process.env.PLUGIN_DATA;
  if (!folder) throw new Error("ce hook doit être lancé par le plugin Codex.");
  const file = Bun.file(join(folder, `${sessionID}.json`));
  const stored: Saved | Policy | null = await file.exists() ? await file.json() : null;
  const saved: Saved = stored && "policy" in stored ? stored : { policy: stored };
  const { policy } = saved;
  const print = (output: object) => console.log(JSON.stringify(output));
  const command = event === "UserPromptSubmit" ? promptCommand(prompt) : undefined;
  if (command !== undefined) {
    const update = commandPolicy(command, saved);
    if (update.policy !== policy) {
      await mkdir(folder, { recursive: true });
      await Bun.write(file, JSON.stringify({ policy: update.policy, last: update.last }));
    }
    const text = policy && update.isStatus ? await usageStatus(() => codexUsage(hookFreshMs), policy) : update.text;
    return print({ continue: false, systemMessage: withAnsi(withoutSlash(text)) });
  }
  if (!policy) return;
  let verdict: Verdict;
  try {
    verdict = assess(await codexUsage(hookFreshMs), policy);
  } catch (error) {
    verdict = { stop: error instanceof GuardError ? `Jauge : ${error.message}` : withoutSlash(unavailable(error, policy)) };
  }
  const { stop, warning, notice } = verdict;
  if (stop && event === "SubagentStart") {
    console.error(stop);
    process.exitCode = 1;
  } else if (stop && event === "PreToolUse") {
    print({ decision: "block", reason: stop });
  } else if (stop && event === "PreCompact") {
    print({ continue: false, stopReason: stop });
  } else if (stop && event === "UserPromptSubmit") {
    print({ continue: false, stopReason: stop, decision: "block", reason: stop });
  } else if ((stop || warning) && event !== "PreToolUse" && event !== "PreCompact") {
    const message = (stop ?? warning)!;
    print({
      systemMessage: message,
      hookSpecificOutput: { hookEventName: event, additionalContext: `${message} ${signOff}` },
    });
  } else if (notice && event === "UserPromptSubmit") {
    print({ systemMessage: notice });
  }
}

function launch(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: "inherit" });
  child.on("error", error => {
    console.error(`Jauge : ${error.message}`);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  });
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
}

async function main() {
  if (action === "hook") return codexHook();
  if (action === "codex-login") return launch(codexCommand, ["login", ...args]);
  if (action === "usage") {
    const read = args[0] === "claude" ? claudeUsage : args[0] === "codex" ? codexUsage : undefined;
    if (!read) throw new Error("Usage : jauge usage claude|codex");
    const usage = await read();
    delete usage.accountTag;
    console.log(JSON.stringify(usage, null, 2));
    return;
  }
  throw new Error("Usage : jauge usage claude|codex, jauge codex-login");
}

main().catch(error => {
  const { code, killed } = error.cause ?? error;
  console.error(code || killed ? `Jauge : quotas illisibles (${causeOf(error)}).` : `Jauge : ${error.message}`);
  process.exitCode = 1;
});
