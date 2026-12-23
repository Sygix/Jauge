import type { EngineInterface, Register, RenderElement } from "claude-code";
import { activeStatus, splitRow, unreadableStatus, unreadableStop } from "../display.ts";
import { agentPolicy, agentTool, commandPolicy } from "../policy.ts";
import type { Policy, Saved, Update } from "../policy.ts";
import { assess, claudeUsageArgs, parseClaudeUsage, signOff } from "../usage.ts";
import type { Report, Usage, Verdict } from "../usage.ts";

const refreshMs = 60_000;
const maxAgeMs = 5 * 60_000;
const readFailure = "réseau ou serveur injoignable ?";
const failed = "Jauge : contrôle des quotas en erreur, travail bloqué. /jauge off pour désactiver.";

let report: Report | undefined;
let attemptedAt = -Infinity;
let pending: Promise<void> | undefined;
const warnedTurns = new Set<string>();

async function savedFor($: EngineInterface): Promise<Saved> {
  const saved = await $.store.get(`session:${await $.session.id()}`) as Saved | undefined;
  return saved ?? { policy: JSON.parse((await $.env.get("JAUGE_POLICY")) ?? "null") };
}

async function policyFor($: EngineInterface): Promise<Policy | null> {
  return (await savedFor($)).policy;
}

async function apply($: EngineInterface, { policy, last, text: summary, isStatus }: Update): Promise<string> {
  await $.store.set(`session:${await $.session.id()}`, { policy, ...(last ? { last } : {}) });
  const { deny } = await $.env.set("JAUGE_POLICY", JSON.stringify(policy));
  const text = policy && isStatus ? await status($, policy) : summary;
  return deny ? `${text}\nLes processus claude lancés par cette session ne sont pas couverts : ${deny}` : text;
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

async function currentUsage($: EngineInterface): Promise<{ usage: Usage; isFresh: boolean }> {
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
  const highest = (...values: (number | undefined)[]) => {
    const known = values.filter(value => value !== undefined);
    return known.length ? Math.max(...known) : undefined;
  };
  return {
    usage: { fiveHour: highest(fiveHour, read?.fiveHour), week: highest(week, read?.week), models: read?.models },
    isFresh: read !== undefined,
  };
}

async function check($: EngineInterface, model?: string): Promise<Verdict> {
  const policy = await policyFor($);
  if (!policy) return {};
  const { usage, isFresh } = await currentUsage($);
  const verdict = assess(usage, policy, model);
  return isFresh || !isUnreadable(usage, verdict) ? verdict
    : { stop: unreadableStop(readFailure, report, policy, await $.clock.now()) };
}

function isUnreadable(usage: Usage, verdict: Verdict): boolean {
  return verdict.isMissing || (usage.fiveHour === undefined && usage.week === undefined);
}

async function status($: EngineInterface, policy: Policy): Promise<string> {
  const { usage, isFresh } = await currentUsage($);
  return isFresh || !isUnreadable(usage, assess(usage, policy)) ? activeStatus(usage, policy)
    : unreadableStatus(readFailure, report, policy, await $.clock.now());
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
      description: "Voir l'utilisation et régler les seuils d'arrêt de la session",
      argumentHint: "5h 90 semaine 80 | status | on | off",
      immediate: true,
    });
    await $.tool.register({ ...agentTool, title: "Jauge" });
    return next(e);
  });

  on("command.run", { command: "jauge" }, async ($, e) =>
    ({ text: await apply($, commandPolicy(e.args, await savedFor($))) }));

  on("tool.call", { tool: "mcp__jauge__thresholds" }, async ($, e) =>
    ({ result: await apply($, agentPolicy(e, await savedFor($))) }));

  on("ui.render", { component: "CommandOutput", props: { command: "jauge" } }, ($, e, next) => {
    const { Box, Text } = $.ui.resolve(e);
    const [title, ...rows] = e.props.text.replace(/^jauge: /, "").split("\n");
    if (e.props.isErrored || !rows.length) return next(e);
    return h(Box, { flexDirection: "column" },
      h(Text, { weight: "semibold" }, title),
      ...rows.map(row => {
        const parts = splitRow(row);
        return h(Text, parts.length > 1 ? { mono: true, wrap: "truncate-end" } : {},
          ...parts.map(({ text, tone }) => h(Text, tone ? { color: tone } : {}, text)));
      })) as RenderElement;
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
