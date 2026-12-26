#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { spawn } from "node:child_process";
import { mkdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCommand } from "./command.ts";
import { activeStatus, withAnsi, withoutSlash } from "./display.ts";
import { causeOf, claudeUsage, codexCommand, codexUsage, GuardError, localDateLocale, readCodexUsage, unavailable, usageStatus, withCodexDaemon } from "./limits.ts";
import type { CodexCall } from "./limits.ts";
import { commandPolicy, promptCommand } from "./policy.ts";
import type { Policy, Saved } from "./policy.ts";
import { hasWorkLeft, Resume, resumeSignOff, resumeText, unconfirmed } from "./resume.ts";
import type { QuotaCheck } from "./resume.ts";
import { assess, isKnown, readingsOf, signOff } from "./usage.ts";
import type { Verdict } from "./usage.ts";

const [action, ...args] = process.argv.slice(2);
const hookFreshMs = 30_000;
const resumeId = /^[a-zA-Z0-9_-]+$/;
const resumePrefix = "Jauge : reprise automatique #";

type CodexCandidate = { activation: string; thread: string; activity?: string; snapshot: QuotaCheck; verdict: Verdict };
type CodexThread = {
  id: string;
  sessionId: string;
  parentThreadId?: string;
  canAcceptDirectInput?: boolean;
  modelProvider: string;
  ephemeral?: boolean;
  status: { type: string };
};
type CodexDelivery = {
  source: string;
  destination: string;
  generation: string;
  destinationActivity?: string;
  account: string;
  watched: string[];
};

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

async function optionalText(path: string): Promise<string | undefined> {
  return Bun.file(path).text().catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

function forget(path: string): Promise<void> {
  return unlink(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

function activityPath(path: string, thread: string): string {
  return `${path}.${thread}.resume-activity`;
}

async function codexGeneration(path: string, thread: string): Promise<string | undefined> {
  const activation = await optionalText(`${path}.resume`);
  if (activation) return `${activation}:${await optionalText(activityPath(path, thread)) ?? ""}`;
}

function deliveryPath(path: string, id: string): string {
  return `${path}.${id}.resume-delivery`;
}

async function claimDelivery(path: string): Promise<boolean> {
  return unlink(path).then(() => true, error => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
}

function codexAccount(usage: QuotaCheck["usage"]): string | undefined {
  return usage.accountTag && usage.workspaceTag && `${usage.accountTag}:${usage.workspaceTag}`;
}

async function codexTarget(call: CodexCall, sessionID: string, agentID = sessionID): Promise<CodexThread | undefined> {
  const visited = new Set<string>();
  while (agentID !== sessionID && !visited.has(agentID)) {
    visited.add(agentID);
    const { thread }: { thread?: CodexThread } = await call("thread/read", { threadId: agentID }).catch(error => {
      if (/thread (?:not found|does not exist)/i.test(String(error))) return {};
      throw error;
    });
    if (!thread || thread.sessionId !== sessionID) break;
    if (thread.canAcceptDirectInput && thread.modelProvider === "openai" && !thread.ephemeral &&
        (thread.status.type === "idle" || thread.status.type === "active")) return thread;
    if (!thread.parentThreadId) break;
    agentID = thread.parentThreadId;
  }
  const { thread }: { thread: CodexThread } = await call("thread/read", { threadId: sessionID });
  if (thread.modelProvider === "openai" && (thread.status.type === "idle" || thread.status.type === "active")) return thread;
}

async function findQueued(call: CodexCall, threadId: string, clientUserMessageId: string): Promise<string | undefined> {
  let cursor: string | undefined;
  do {
    const result = await call("thread/queue/list", { threadId, cursor, limit: 50 });
    const item = result.data.find((entry: { clientUserMessageId: string }) => entry.clientUserMessageId === clientUserMessageId);
    if (item) return item.id;
    cursor = result.nextCursor ?? undefined;
  } while (cursor);
}

async function stillAdmissible(path: string, delivery: CodexDelivery): Promise<boolean> {
  return delivery.generation === await codexGeneration(path, delivery.source) &&
    delivery.destinationActivity === await optionalText(activityPath(path, delivery.destination));
}

function queueCodexResume(path: string, sessionID: string, candidate: CodexCandidate, resume: Resume) {
  const { thread: source, activation, activity, snapshot } = candidate;
  const generation = `${activation}:${activity ?? ""}`;
  const clientUserMessageId = crypto.randomUUID();
  const permit = deliveryPath(path, clientUserMessageId);
  let delivery: CodexDelivery | undefined;
  let queuedID: string | undefined;
  let addAttempted = false;
  let startAttempted = false;
  let sent = false;
  return {
    enabled: () => codexGeneration(path, source).then(current => current === generation),
    submit: () => withCodexDaemon<"sent" | "defer" | "cancel">(async call => {
      const { policy } = await readCodexPolicy(path);
      if (!policy || await codexGeneration(path, source) !== generation) return "cancel";
      const target = await codexTarget(call, sessionID, source);
      if (!target) return "cancel";
      if (target.status.type !== "idle") return "defer";
      const threadId = target.id;
      if (delivery && delivery.destination !== threadId) return "cancel";
      const usage = await readCodexUsage(call);
      const check = { usage, policy, account: codexAccount(usage), model: snapshot.model };
      const { stop, warning } = resume.manualVerdict(check);
      if (stop || warning || !check.account || check.account !== snapshot.account) return "defer";
      const pause = resume.pause;
      if (!pause) return "cancel";
      if (!delivery) {
        const pending = { source, destination: threadId, generation, account: check.account, watched: pause.watched,
          destinationActivity: await optionalText(activityPath(path, threadId)) };
        if (!await stillAdmissible(path, pending)) return "cancel";
        await writeState(permit, JSON.stringify(pending));
        delivery = pending;
      }
      if (!await stillAdmissible(path, delivery)) return "cancel";
      if (!await Bun.file(permit).exists()) {
        sent = true;
        return "sent";
      }
      if (addAttempted) {
        queuedID = await findQueued(call, threadId, clientUserMessageId);
        if (!queuedID && startAttempted) {
          sent = true;
          return "sent";
        }
      }
      if (!queuedID) {
        addAttempted = true;
        const message = source !== threadId
          ? `${resumeText}\nLe sous-agent ${source} a été interrompu par Jauge. Reprends son travail avec le même agent si possible.`
          : resumeText;
        const { queuedSubmission } = await call("thread/queue/add", {
          threadId, clientUserMessageId,
          input: [{ type: "text", text: `${resumePrefix}${clientUserMessageId}\n${message}`, text_elements: [] }],
        });
        queuedID = queuedSubmission.id;
      }
      if (!await stillAdmissible(path, delivery)) return "cancel";
      startAttempted = true;
      await call("thread/queue/start", { threadId, queuedSubmissionId: queuedID });
      sent = true;
      return "sent";
    }).catch(() => "defer" as const),
    cleanUp: async () => {
      if (!delivery || sent) return;
      await forget(permit);
      if (!addAttempted) return;
      const threadId = delivery.destination;
      await withCodexDaemon(async call => {
        const queuedSubmissionId = queuedID ?? await findQueued(call, threadId, clientUserMessageId);
        if (queuedSubmissionId) await call("thread/queue/delete", { threadId, queuedSubmissionId });
      }).catch(() => {});
    },
  };
}

async function codexOwner(folder: string, sessionID: string, lookup: boolean): Promise<string> {
  const path = join(folder, `${sessionID}.json`);
  if (await Bun.file(path).exists()) return sessionID;
  const owner = await optionalText(`${path}.resume-owner`);
  if (owner && resumeId.test(owner)) return owner;
  if (!lookup) return sessionID;
  return withCodexDaemon(async call => {
    const { thread } = await call("thread/read", { threadId: sessionID });
    const root = thread.sessionId;
    if (!thread.parentThreadId || typeof root !== "string" || !resumeId.test(root)) return sessionID;
    if (await Bun.file(join(folder, `${root}.json`)).exists()) await writeState(`${path}.resume-owner`, root);
    return root;
  }).catch(() => sessionID);
}

async function watchCodex(path: string, sessionID: string, candidate: CodexCandidate) {
  const { snapshot, verdict } = candidate;
  const resume = new Resume();
  resume.command("resumeOn", snapshot.policy);
  resume.admit(resume.admissionKey);
  if (!resume.hold(snapshot, verdict)) return;
  const { enabled, submit, cleanUp } = queueCodexResume(path, sessionID, candidate, resume);
  await new Promise<void>(resolve => {
    const done = () => {
      clearInterval(cancelCheck);
      resolve();
    };
    const cancelCheck = setInterval(async () => {
      if (await enabled().catch(() => false)) return;
      resume.clear();
      done();
    }, hookFreshMs);
    resume.watch((delay, callback) => {
      const timer = setTimeout(() => { void callback().finally(() => { if (!resume.pause) done(); }); }, delay);
      return () => clearTimeout(timer);
    }, async () => {
      const { policy } = await readCodexPolicy(path);
      if (!policy || !await enabled()) {
        resume.clear();
        return;
      }
      return withCodexDaemon(async call => {
        const thread = await codexTarget(call, sessionID, candidate.thread);
        if (!thread) {
          resume.clear();
          return;
        }
        if (thread.status.type !== "idle") return;
        const usage = await readCodexUsage(call);
        return { usage, policy, account: codexAccount(usage), model: snapshot.model };
      });
    }, submit, () => {});
  }).finally(cleanUp);
}

async function codexHook() {
  const { hook_event_name: event, session_id: hookSessionID, turn_id: turnID, agent_id: agentID, prompt, last_assistant_message: answer } =
    JSON.parse(await Bun.stdin.text());
  const folder = process.env.PLUGIN_DATA;
  if (!folder) throw new Error("ce hook doit être lancé par le plugin Codex.");
  if (typeof hookSessionID !== "string" || !resumeId.test(hookSessionID)) throw new Error("identifiant de session Codex invalide.");
  const manual = event === "UserPromptSubmit";
  const automatic = manual && typeof prompt === "string" && prompt.startsWith(resumePrefix);
  const sessionID = await codexOwner(folder, hookSessionID, !!agentID || automatic);
  const thread = typeof agentID === "string" && resumeId.test(agentID) ? agentID : hookSessionID;
  const path = join(folder, `${sessionID}.json`);
  const deliveryID = automatic ? prompt.slice(resumePrefix.length).split("\n", 1)[0] : undefined;
  const permit = deliveryID && resumeId.test(deliveryID) ? deliveryPath(path, deliveryID) : undefined;
  const encoded = permit ? await optionalText(permit) : undefined;
  const delivery: CodexDelivery | undefined = encoded ? JSON.parse(encoded) : undefined;
  const resumeFile = `${path}.resume`;
  const turnFile = typeof turnID === "string" && resumeId.test(turnID) ? `${path}.${turnID}.resume` : undefined;
  const clearPause = () => forget(`${path}.pause`);
  const saved = await readCodexPolicy(path);
  const { policy } = saved;
  const print = (output: object) => console.log(JSON.stringify(output));
  const activation = policy ? await optionalText(resumeFile) : undefined;
  const activity = activation ? await optionalText(activityPath(path, thread)) : undefined;
  if (event === "SessionEnd") return forget(resumeFile);
  if (event === "Interrupt") {
    if (turnFile) await forget(turnFile);
    if (activation) await writeState(activityPath(path, thread), crypto.randomUUID());
    return;
  }
  if (event === "Stop" || event === "SubagentStop") {
    if (!turnFile) return;
    const claimed = `${turnFile}.${process.pid}`;
    try {
      await rename(turnFile, claimed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const candidate: CodexCandidate = await Bun.file(claimed).json().finally(() => forget(claimed));
    if (candidate.activation === activation && hasWorkLeft(answer ?? "") &&
        (candidate.thread === thread ? candidate.activity === activity : event === "SubagentStop" && candidate.thread === sessionID)) {
      await watchCodex(path, sessionID, { ...candidate, thread, activity });
    }
    return;
  }
  const command = event === "UserPromptSubmit" ? promptCommand(prompt) : undefined;
  if (command !== undefined) {
    const action = parseCommand(command)?.action;
    if (action === "resumeOff") {
      await forget(resumeFile);
      return print({ continue: false, systemMessage: "Jauge : reprise automatique désactivée." });
    }
    if (action === "resumeOn") {
      if (!policy) return print({ continue: false, systemMessage: "Jauge : définis d’abord un seuil pour cette session." });
      const available = await withCodexDaemon(async call => {
        if (!await codexTarget(call, sessionID)) return false;
        await call("thread/queue/list", { threadId: sessionID, limit: 1 });
        return !!codexAccount(await readCodexUsage(call));
      }).catch(() => false);
      if (!available) {
        return print({ continue: false, systemMessage: "Jauge : reprise automatique indisponible. Codex doit utiliser le serveur local et communiquer l’espace ChatGPT actif." });
      }
      if (!activation) await writeState(resumeFile, crypto.randomUUID());
      return print({ continue: false, systemMessage: "Jauge : reprise automatique active pour cette session." });
    }
    const update = commandPolicy(command, saved);
    if (update.policy !== policy) {
      await mkdir(folder, { recursive: true });
      await writeState(path, JSON.stringify({ policy: update.policy, last: update.last }));
      if (!update.policy) {
        await clearPause();
        await forget(resumeFile);
      }
    }
    const active = update.policy;
    let text = update.text;
    if (active && (update.isStatus || active !== policy)) {
      text = await usageStatus(() => codexUsage(update.isStatus ? hookFreshMs : 0, active), active);
      if (update.isStatus) text += `\nReprise automatique ${activation ? "active pour cette session" : "désactivée"}.`;
    }
    return print({ continue: false, systemMessage: withAnsi(withoutSlash(text)) });
  }
  if (automatic && (!policy || !delivery || hookSessionID !== sessionID && hookSessionID !== delivery.destination ||
      !await stillAdmissible(path, delivery))) {
    return print({ decision: "block", reason: "Jauge : cette relance a été remplacée ou annulée." });
  }
  if (!policy) return;
  let verdict: Verdict;
  let snapshot: string | undefined;
  try {
    const recorded = await optionalText(`${path}.pause`);
    const paused = recorded !== undefined;
    const watched = recorded?.split("\n").filter(Boolean) ?? [];
    const usage = automatic ? await withCodexDaemon(readCodexUsage) : await codexUsage(manual && paused ? 0 : hookFreshMs, policy);
    verdict = assess(usage, policy);
    if (manual && paused && (!verdict.stop || verdict.isMissing)) {
      const readings = readingsOf(usage, policy);
      if (usage.staleSeconds !== undefined || !watched.length ||
          !watched.every(label => readings.some(reading => reading.label === label && isKnown(reading.used)))) {
        verdict = { stop: unconfirmed };
      }
    }
    if (delivery) {
      const readings = readingsOf(usage, policy);
      if (verdict.stop || verdict.warning || usage.staleSeconds !== undefined || codexAccount(usage) !== delivery.account ||
          !delivery.watched.every(label => readings.some(reading => reading.label === label && isKnown(reading.used))) ||
          !await stillAdmissible(path, delivery) || !await claimDelivery(permit!)) {
        return print({ decision: "block", reason: verdict.stop ?? unconfirmed });
      }
    }
    const account = codexAccount(usage);
    const blockedTool = verdict.stop && event === "PreToolUse";
    const warned = event === "PostToolUse" && (verdict.stop || verdict.warning);
    if (activation && turnFile && account && verdict.blockers?.length && usage.staleSeconds === undefined &&
        !verdict.isMissing && (blockedTool || warned)) {
      const candidate: CodexCandidate = { activation, thread, activity, snapshot: { usage, policy, model: "codex", account }, verdict };
      await writeState(turnFile, JSON.stringify(candidate));
    }
    if (verdict.stop && !verdict.isMissing && verdict.blockers?.length && usage.staleSeconds === undefined) {
      const current = readingsOf(usage, policy).map(({ label }) => label);
      await writeState(`${path}.pause`, [...new Set([...watched, ...current])].join("\n"));
    } else if (manual && !verdict.stop) {
      if (paused) await clearPause();
      if (!automatic && activation) await writeState(activityPath(path, thread), crypto.randomUUID());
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
    print({ decision: "block", reason: activation ? `${stop} ${resumeSignOff}` : stop });
  } else if (stop && event === "PreCompact") {
    print({ continue: false, stopReason: stop });
  } else if (stop && event === "UserPromptSubmit") {
    print({ continue: false, stopReason: stop, decision: "block", reason: stop });
  } else if ((stop || warning) && event !== "PreToolUse" && event !== "PreCompact") {
    const message = (stop ?? warning)!;
    print({
      systemMessage: message,
      hookSpecificOutput: { hookEventName: event,
        additionalContext: [context, `${message} ${signOff}`, activation && event === "PostToolUse" && resumeSignOff].filter(Boolean).join("\n") },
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
