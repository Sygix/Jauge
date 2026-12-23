#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { spawn } from "node:child_process";
import { mkdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCommand } from "./command.ts";
import { activeStatus, withAnsi, withoutSlash } from "./display.ts";
import { causeOf, claudeUsage, codexCommand, codexUsage, GuardError, localDateLocale, unavailable, usageStatus } from "./limits.ts";
import { commandPolicy, promptCommand } from "./policy.ts";
import type { Policy, Saved } from "./policy.ts";
import { unconfirmed } from "./resume.ts";
import { assess, isKnown, readingsOf, signOff } from "./usage.ts";
import type { Verdict } from "./usage.ts";

const [action, ...args] = process.argv.slice(2);
const hookFreshMs = 30_000;

async function readCodexPolicy(path: string): Promise<Saved> {
  const file = Bun.file(path);
  const stored: Saved | Policy | null = await file.exists() ? await file.json() : null;
  const saved: Saved = stored && "policy" in stored ? stored : { policy: stored };
  return saved;
}

async function writeState(path: string, value: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await Bun.write(temporary, value);
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function codexStatusCommand(path: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const script = fileURLToPath(import.meta.url);
  return `bun --no-env-file --config=/dev/null ${quote(script)} codex-status ${quote(path)}`;
}

async function codexHook() {
  const { hook_event_name: event, session_id: sessionID, prompt } = JSON.parse(await Bun.stdin.text());
  const folder = process.env.PLUGIN_DATA;
  if (!folder) throw new Error("ce hook doit être lancé par le plugin Codex.");
  const path = join(folder, `${sessionID}.json`);
  const pauseFile = Bun.file(`${path}.pause`);
  const clearPause = () => unlink(`${path}.pause`).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const saved = await readCodexPolicy(path);
  const { policy } = saved;
  const print = (output: object) => console.log(JSON.stringify(output));
  const command = event === "UserPromptSubmit" ? promptCommand(prompt) : undefined;
  if (command !== undefined) {
    const action = parseCommand(command)?.action;
    if (action === "resumeOn" || action === "resumeOff") {
      return print({ continue: false, systemMessage: "Jauge : reprise manuelle dans Codex CLI. Envoie un nouveau message après le reset ; Jauge vérifiera les quotas." });
    }
    const update = commandPolicy(command, saved);
    if (update.policy !== policy) {
      await mkdir(folder, { recursive: true });
      await writeState(path, JSON.stringify({ policy: update.policy, last: update.last }));
      if (!update.policy) await clearPause();
    }
    const text = policy && update.isStatus ? await usageStatus(() => codexUsage(hookFreshMs), policy) : update.text;
    return print({ continue: false, systemMessage: withAnsi(withoutSlash(text)) });
  }
  if (!policy) return;
  let verdict: Verdict;
  let snapshot: string | undefined;
  try {
    const manual = event === "UserPromptSubmit";
    const recorded = await pauseFile.text().catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    const paused = recorded !== undefined;
    const watched = recorded?.split("\n").filter(Boolean) ?? [];
    const usage = await codexUsage(manual && paused ? 0 : hookFreshMs);
    verdict = assess(usage, policy);
    if (manual && paused && (!verdict.stop || verdict.isMissing)) {
      const readings = readingsOf(usage, policy);
      if (usage.staleSeconds !== undefined || !watched.length ||
          !watched.every(label => readings.some(reading => reading.label === label && isKnown(reading.used)))) {
        verdict = { stop: unconfirmed };
      }
    }
    if (verdict.stop && !verdict.isMissing && verdict.blockers?.length && usage.staleSeconds === undefined) {
      const current = readingsOf(usage, policy).map(({ label }) => label);
      await writeState(`${path}.pause`, [...new Set([...watched, ...current])].join("\n"));
    } else if (manual && !verdict.stop) {
      if (paused) await clearPause();
      snapshot = activeStatus(usage, policy, { locale: localDateLocale, includeUTC: true });
    }
  } catch (error) {
    verdict = { stop: error instanceof GuardError ? `Jauge : ${error.message}` : withoutSlash(unavailable(error, policy)) };
  }
  const { stop, warning, notice } = verdict;
  const context = snapshot && `${snapshot}\nPour relire les quotas, les seuils et leurs heures de reset sans changer les réglages, utilise la commande : ${codexStatusCommand(path)}`;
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
      hookSpecificOutput: { hookEventName: event, additionalContext: [context, `${message} ${signOff}`].filter(Boolean).join("\n") },
    });
  } else if (event === "UserPromptSubmit" && (context || notice)) {
    print({ systemMessage: notice, hookSpecificOutput: { hookEventName: event, additionalContext: context } });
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
  if (action === "codex-status" && args.length === 1) {
    const saved = await readCodexPolicy(args[0]!);
    return console.log(saved.policy ? withoutSlash(await usageStatus(codexUsage, saved.policy, true)) : "Jauge désactivée pour cette session.");
  }
  if (action === "codex-login") return launch(codexCommand, ["login", ...args]);
  if (action === "usage") {
    const read = args[0] === "claude" ? claudeUsage : args[0] === "codex" ? codexUsage : undefined;
    if (!read) throw new Error("Usage : jauge usage claude|codex");
    const usage = await read();
    delete usage.accountTag;
    delete usage.workspaceTag;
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
