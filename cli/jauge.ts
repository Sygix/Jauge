#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { codexEvents, codexOptions, codexProblem } from "./codex.ts";
import { assess, claudeUsage, codexCommand, codexSetup, codexUsage, GuardError, unavailable } from "./limits.ts";
import type { Verdict } from "./limits.ts";
import type { Policy } from "./policy.ts";

const [action, ...args] = process.argv.slice(2);
const script = fileURLToPath(import.meta.url);

async function hook(policy: Policy | null, client?: string) {
  if (!policy) return;
  const input = JSON.parse(await Bun.stdin.text());
  const event = input.hook_event_name;
  let verdict: Verdict;
  try {
    verdict = assess(await (client === "codex" ? codexUsage() : claudeUsage()), policy);
  } catch (error) {
    verdict = { stop: error instanceof GuardError ? `Jauge : ${error.message}` : unavailable(error) };
  }
  if (client === "codex" && event === "SubagentStart" && verdict.stop) {
    console.error(verdict.stop);
    process.exitCode = 1;
    return;
  }
  if (client === "codex" && event === "PostToolUse") {
    const notice = verdict.warning ?? verdict.stop;
    if (notice) {
      console.log(JSON.stringify({
        systemMessage: notice,
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: verdict.warning ?? `${notice} Arrête le travail et résume sans appeler d'outil.`,
        },
      }));
    }
    return;
  }
  if (client === "codex" && event === "PreToolUse") {
    if (verdict.stop) console.log(JSON.stringify({ decision: "block", reason: verdict.stop }));
    return;
  }
  if (verdict.stop) {
    console.log(JSON.stringify(client === "codex" && event === "PreCompact"
      ? { continue: false, stopReason: verdict.stop }
      : { continue: false, stopReason: verdict.stop, decision: "block", reason: verdict.stop }));
  } else if (verdict.warning && event !== "PreCompact") {
    console.log(JSON.stringify({
      systemMessage: verdict.warning,
      hookSpecificOutput: { hookEventName: event, additionalContext: verdict.warning },
    }));
  } else if (verdict.notice) {
    console.log(JSON.stringify({ systemMessage: verdict.notice }));
  }
}

function launch(command: string, args: string[], env = process.env) {
  const child = spawn(command, args, { stdio: "inherit", env });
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

function percent(value: string, name: string) {
  const number = Number(value);
  if (!value.trim() || !Number.isFinite(number) || number <= 0 || number > 100) {
    throw new Error(`${name} doit être un pourcentage entre 0 (exclu) et 100.`);
  }
  return number;
}

async function main() {
  if (action === "hook") return hook(JSON.parse(process.env.JAUGE_POLICY ?? "null"), args[0]);
  if (action === "codex-login") return launch(codexCommand, ["login", ...args]);
  if (action === "usage") {
    const read = args[0] === "claude" ? claudeUsage : args[0] === "codex" ? codexUsage : undefined;
    if (!read) throw new Error("Usage : jauge usage claude|codex");
    const usage = await read();
    delete usage.accountTag;
    console.log(JSON.stringify(usage, null, 2));
    return;
  }
  if (action !== "codex") {
    throw new Error("Usage : jauge codex [--five-hour 80] [--week 40] [--margin 5] -- [arguments de Codex]\n"
      + "Pour OpenCode ou Claude Code, démarre le client normalement et tape /jauge.");
  }
  const boundary = args.indexOf("--");
  const agentArgs = boundary < 0 ? [] : args.slice(boundary + 1);
  const { values } = parseArgs({
    args: boundary < 0 ? args : args.slice(0, boundary),
    options: {
      "five-hour": { type: "string" },
      week: { type: "string" },
      margin: { type: "string", default: "5" },
    },
  });
  const policy: Policy = { margin: percent(values.margin, "--margin") };
  if (values["five-hour"] !== undefined || values.week === undefined) {
    policy.fiveHour = percent(values["five-hour"] ?? "80", "--five-hour");
  }
  if (values.week !== undefined) policy.week = percent(values.week, "--week");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = `bun --no-env-file --config=/dev/null ${quote(script)} hook codex`;
  const entry = `[{ hooks = [{ type = "command", command = ${JSON.stringify(command)}, timeout = 16, onFailure = "block" }] }]`;
  const overrides = [...codexEvents.flatMap(event => ["-c", `hooks.${event}=${entry}`]), "-c", "features.goals=false"];
  const setup = await codexSetup([...codexOptions(agentArgs), ...overrides]);
  const { refusal, notice } = codexProblem(setup, command, agentArgs);
  if (refusal) throw new Error(refusal);
  if (notice) console.error(notice);
  launch(codexCommand, ["--no-daemon", ...overrides, ...agentArgs], {
    ...process.env, JAUGE_POLICY: JSON.stringify(policy),
  });
}

main().catch(error => {
  console.error(error.code || error.killed ? unavailable(error) : `Jauge : ${error.message}`);
  process.exitCode = 1;
});
