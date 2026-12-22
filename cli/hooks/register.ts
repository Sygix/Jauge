import type { EngineInterface, Register } from "claude-code";
import { commandPolicy } from "../policy.ts";
import type { Policy } from "../policy.ts";
import { assess, claudeUsageArgs, parseClaudeUsage, signOff } from "../usage.ts";
import type { Usage, Verdict } from "../usage.ts";

const refreshMs = 60_000;
const maxAgeMs = 5 * 60_000;
const failed = "Jauge : contrôle des quotas en erreur. Aucun nouveau travail autorisé. Tape /jauge off pour désactiver la jauge.";

interface Report {
  readAt: number;
  usage: Usage;
}

let report: Report | undefined;
let attemptedAt = -Infinity;
let pending: Promise<void> | undefined;
const warnedTurns = new Set<string>();

async function policyFor($: EngineInterface): Promise<Policy | null> {
  const saved = await $.store.get(`session:${await $.session.id()}`) as { policy: Policy | null } | undefined;
  if (saved) return saved.policy;
  return JSON.parse((await $.env.get("JAUGE_POLICY")) ?? "null");
}

async function refresh($: EngineInterface): Promise<void> {
  attemptedAt = await $.clock.now();
  try {
    const { stdout } = await $.process.run(["claude", ...claudeUsageArgs], { stdin: "", timeoutMs: 10_000 });
    report = { readAt: await $.clock.now(), usage: parseClaudeUsage(stdout) };
    await $.store.set("report", report);
  } catch {
    return;
  }
}

async function currentUsage($: EngineInterface): Promise<Usage | undefined> {
  const { rateLimits } = await $.session.usage();
  const started = await $.clock.now();
  report ??= await $.store.get("report") as Report | undefined;
  const live = (kind: string) => rateLimits.find(limit =>
    limit.kind === kind && !(limit.resetsAt && Date.parse(limit.resetsAt) <= started))?.percentUsed;
  const fiveHour = live("five_hour");
  const week = live("seven_day");
  const isLive = fiveHour !== undefined && week !== undefined;
  const isDue = (age: number) => age >= refreshMs;
  if (pending || (isDue(started - (report?.readAt ?? -Infinity)) && (!isLive || isDue(started - attemptedAt)))) {
    await (pending ??= refresh($).finally(() => { pending = undefined; }));
  }
  const isUsable = report && await $.clock.now() - report.readAt <= maxAgeMs;
  const read = isUsable ? report!.usage : undefined;
  if (!read && fiveHour === undefined && week === undefined) return undefined;
  const highest = (...values: (number | undefined)[]) => {
    const known = values.filter(value => value !== undefined);
    return known.length ? Math.max(...known) : undefined;
  };
  return { fiveHour: highest(fiveHour, read?.fiveHour), week: highest(week, read?.week), models: read?.models };
}

async function check($: EngineInterface, model?: string): Promise<Verdict> {
  const policy = await policyFor($);
  if (!policy) return {};
  const usage = await currentUsage($);
  if (usage) return assess(usage, policy, model);
  return { stop: "Jauge : impossible de lire les quotas. Aucun nouveau travail autorisé. Réessaie dans un instant ou tape /jauge off." };
}

async function warn($: EngineInterface, turnId: string, model: string, agentId?: string): Promise<void> {
  if (warnedTurns.has(turnId)) return;
  const { warning } = await check($, model);
  if (!warning) return;
  warnedTurns.add(turnId);
  $.ui.toast(warning);
  await $.session.append({
    message: { type: "user", content: [{ type: "text", text: `${warning} ${signOff}` }] },
    ...(agentId ? { agentId } : {}),
  });
}

export const register: Register = on => {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "jauge",
      description: "Régler ou désactiver les seuils de la session",
      argumentHint: "80 [40] | status | off",
      immediate: true,
    });
    return next(e);
  });

  on("command.run", { command: "jauge" }, async ($, e) => {
    const { policy, text } = commandPolicy(e.args, await policyFor($));
    await $.store.set(`session:${await $.session.id()}`, { policy });
    const { deny } = await $.env.set("JAUGE_POLICY", JSON.stringify(policy));
    return { text: deny ? `${text} Les processus claude lancés par cette session ne sont pas couverts : ${deny}` : text };
  });

  on("turn.step", async function* ($, e, next) {
    const { stop } = await check($, e.model);
    if (!stop) {
      const result = yield* next(e);
      if (result.toolUses.length) await warn($, e.turnId, e.model, e.agentId).catch(() => {});
      return result;
    }
    yield { kind: "text", index: 0, text: stop };
    yield { kind: "stop", stopReason: "end_turn", usage: null };
    return { turnId: e.turnId, index: e.index, answer: stop, toolUses: [], stopReason: "end_turn", usage: null };
  }).catch(async function* ($, e, next) {
    if (next.called) return yield* next(e);
    yield { kind: "text", index: 0, text: failed };
    yield { kind: "stop", stopReason: "end_turn", usage: null };
    return { turnId: e.turnId, index: e.index, answer: failed, toolUses: [], stopReason: "end_turn", usage: null };
  });

  on("session.compact", async ($, e, next) => {
    const { stop } = await check($);
    return stop ? { skip: stop } : next(e);
  }).catch(($, e, next) => next.called ? next(e) : { skip: failed });
};
