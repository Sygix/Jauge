import type { EngineInterface, Register, RenderElement } from "claude-code";
import { activeStatus, dateLocale, splitRow, unreadableStatus, unreadableStop } from "../display.ts";
import type { DateDisplay } from "../display.ts";
import { parseCommand } from "../command.ts";
import { agentPolicy, agentTool, commandPolicy } from "../policy.ts";
import type { Policy, Saved, Update } from "../policy.ts";
import { claudeAccount, hasWorkLeft, Resume, resumeSignOff, resumeText, unconfirmed } from "../resume.ts";
import { assess, claudeUsageArgs, parseClaudeUsage, resetTime, signOff } from "../usage.ts";
import type { Report, Usage, Verdict } from "../usage.ts";

const refreshMs = 60_000;
const maxAgeMs = 5 * 60_000;
const readFailure = "réseau ou serveur injoignable ?";
const failed = "Jauge : contrôle des quotas en erreur, travail bloqué. /jauge off pour désactiver.";

let report: Report | undefined;
let attemptedAt = -Infinity;
let pending: Promise<Report | undefined> | undefined;
const warnedTurns = new Set<string>();
const resume = new Resume();
const agents = new Map<string, Resume>();
const turns = new Map<string, {
  resume: Resume;
  account?: string;
  candidate?: { usage: Usage; policy: Policy; model: string; verdict: Verdict };
}>();
const autoPrompts = new Map<string, { recovery: Resume; message: string; agentId?: string }>();
let resumeGeneration = 0;

function resetResume(disable: boolean): void {
  resumeGeneration++;
  if (disable) resume.clear();
  else resume.finish();
  for (const agent of agents.values()) agent.clear();
  agents.clear();
  turns.clear();
  warnedTurns.clear();
}

async function savedFor($: EngineInterface): Promise<Saved> {
  const saved = await $.store.get(`session:${await $.session.id()}`) as Saved | undefined;
  return saved ?? { policy: JSON.parse((await $.env.get("JAUGE_POLICY")) ?? "null") };
}

async function policyFor($: EngineInterface): Promise<Policy | null> {
  return (await savedFor($)).policy;
}

async function localeFor($: EngineInterface): Promise<string | undefined> {
  const settings = await Promise.all([$.env.get("LC_ALL"), $.env.get("LC_TIME"), $.env.get("LANG")]).catch(() => []);
  return dateLocale(...settings);
}

async function apply($: EngineInterface, { policy, last, text: summary, isStatus }: Update, includeUTC = false): Promise<string> {
  if (isStatus) {
    if (!policy) return summary;
    const dates = { locale: await localeFor($), includeUTC };
    const paused = [...agents.values()].filter(agent => agent.pause);
    return [await status($, policy, dates), resume.status(dates),
      ...paused.map(agent => `Sous-agent · ${agent.status(dates)}`)].join("\n");
  }
  if (!policy) resetResume(true);
  await $.store.set(`session:${await $.session.id()}`, { policy, ...(last ? { last } : {}) });
  const { deny } = await $.env.set("JAUGE_POLICY", JSON.stringify(policy));
  return deny ? `${summary}\nLes processus claude lancés par cette session ne sont pas couverts : ${deny}` : summary;
}

async function refresh($: EngineInterface): Promise<Report | undefined> {
  attemptedAt = await $.clock.now();
  try {
    const { stdout } = await $.process.run(["claude", ...claudeUsageArgs], { stdin: "", timeoutMs: 10_000 });
    const fresh = { readAt: await $.clock.now(), usage: parseClaudeUsage(stdout) };
    report = fresh;
    await $.store.set("report", fresh).catch(() => {});
    return fresh;
  } catch {
    return;
  }
}

async function currentUsage($: EngineInterface, force = false): Promise<{ usage: Usage; isFresh: boolean }> {
  const { rateLimits } = await $.session.usage();
  const started = await $.clock.now();
  report ??= await $.store.get("report") as Report | undefined;
  const live = (kind: string) => rateLimits.find(limit =>
    limit.kind === kind && !(limit.resetsAt && Date.parse(limit.resetsAt) <= started));
  const fiveHour = live("five_hour");
  const week = live("seven_day");
  const isLive = fiveHour?.percentUsed !== undefined && week?.percentUsed !== undefined;
  const isDue = (age: number) => age >= refreshMs;
  let fresh: Report | undefined;
  if (force || pending || (isDue(started - (report?.readAt ?? -Infinity)) && (!isLive || isDue(started - attemptedAt)))) {
    fresh = await (pending ??= refresh($).finally(() => { pending = undefined; }));
  }
  const isUsable = report && await $.clock.now() - report.readAt <= maxAgeMs;
  const read = isUsable ? report!.usage : undefined;
  const staleSeconds = read && report!.readAt < attemptedAt
    ? Math.max(0, Math.round((started - report!.readAt) / 1000)) : undefined;
  if (force) return {
    usage: fresh ? { ...fresh.usage, readAt: fresh.readAt } : { ...read, staleSeconds: staleSeconds ?? 0 },
    isFresh: fresh !== undefined,
  };
  const highest = (...values: (number | undefined)[]) => {
    const known = values.filter(value => value !== undefined);
    return known.length ? Math.max(...known) : undefined;
  };
  return {
    usage: {
      fiveHour: highest(fiveHour?.percentUsed, read?.fiveHour),
      week: highest(week?.percentUsed, read?.week),
      resetsAt: {
        fiveHour: read?.resetsAt?.fiveHour ?? resetTime(Date.parse(fiveHour?.resetsAt ?? "")),
        week: read?.resetsAt?.week ?? resetTime(Date.parse(week?.resetsAt ?? "")),
      },
      models: read?.models,
      readAt: isUsable ? report!.readAt : undefined,
      staleSeconds,
    },
    isFresh: read !== undefined,
  };
}

async function check($: EngineInterface, model?: string, turnId?: string): Promise<Verdict> {
  const turn = turnId ? turns.get(turnId) : undefined;
  const policy = await policyFor($);
  if (!policy) return {};
  const { usage, isFresh } = await currentUsage($);
  const verdict = assess(usage, policy, model);
  if (turn && model && verdict.blockers && !verdict.isMissing) {
    turn.candidate = { usage, policy, model, verdict };
  }
  return isFresh || !isUnreadable(usage, verdict) ? verdict
    : { stop: unreadableStop(readFailure, report, policy, await $.clock.now()) };
}

async function account($: EngineInterface): Promise<string | undefined> {
  const { stdout } = await $.process.run(["claude", "auth", "status", "--json"], { stdin: "", timeoutMs: 3000 });
  return claudeAccount(stdout);
}

function watch($: EngineInterface, recovery: Resume, agentId?: string): void {
  recovery.watch((delay, callback) => {
    const timer = $.clock.after(delay, callback);
    return () => { timer.cancel(); };
  }, async () => {
    const policy = await policyFor($);
    if (!policy) return;
    const model = agentId === undefined ? await $.session.model() : recovery.pause?.model;
    if (!model) return;
    const before = await account($);
    const { usage } = await currentUsage($, true);
    const after = await account($);
    return { policy, model, usage, account: before === after ? after : undefined };
  }, async () => {
    let message = resumeText;
    if (agentId !== undefined) {
      const pause = recovery.pause;
      const delivery = await $.session.send({ to: { agentId }, text: resumeText }).catch(() => undefined);
      if (!delivery) return "defer";
      if (delivery.isDelivered) return "sent";
      const { reason } = delivery;
      if (/was stopped|the session was stopped|cancelled|host has ended/i.test(reason)) return "cancel";
      if (!/cannot be continued|has no SendMessage tool|agent not found|unknown agent/i.test(reason)) return "defer";
      if (recovery.pause !== pause || resume.phase === "off") return "cancel";
      if (resume.pause) return "defer";
      const policy = await policyFor($);
      if (!policy) return "cancel";
      const model = await $.session.model();
      const { usage, isFresh } = await currentUsage($, true);
      const { stop, warning } = assess(usage, policy, model);
      if (!isFresh || stop || warning || resume.pause) return "defer";
      if (recovery.pause !== pause) return "cancel";
      message += `\nLe sous-agent ${agentId} a été interrompu par Jauge. Vérifie son état et reprends uniquement son travail restant.`;
    }
    const text = `${message}\n(Jauge #${Math.random().toString(36).slice(2)})`;
    autoPrompts.set(text, { recovery, message, agentId });
    try {
      const result = await $.prompt.submit({ text });
      const drop = "drop" in result ? result.drop : undefined;
      if (!drop) return "sent";
      return drop.includes("the session was stopped") || drop.includes("the host has ended")
        ? "cancel" : "defer";
    } finally {
      autoPrompts.delete(text);
    }
  }, text => { $.ui.toast(text); });
}

function isUnreadable(usage: Usage, verdict: Verdict): boolean {
  return verdict.isMissing || (usage.fiveHour === undefined && usage.week === undefined);
}

async function status($: EngineInterface, policy: Policy, dates: DateDisplay): Promise<string> {
  const { usage, isFresh } = await currentUsage($);
  return isFresh || !isUnreadable(usage, assess(usage, policy)) ? activeStatus(usage, policy, dates)
    : unreadableStatus(readFailure, report, policy, await $.clock.now(), dates);
}

async function warn($: EngineInterface, turnId: string, model: string, agentId?: string): Promise<void> {
  if (warnedTurns.has(turnId)) return;
  const { warning } = await check($, model, turnId);
  if (!warning) return;
  warnedTurns.add(turnId);
  $.ui.toast(warning);
  await $.session.append({
    message: { type: "user", content: [{ type: "text", text: `${warning} ${signOff}${turns.has(turnId) ? ` ${resumeSignOff}` : ""}` }] },
    ...(agentId ? { agentId } : {}),
  });
}

export const register: Register = on => {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "jauge",
      description: "Voir l'utilisation et régler les seuils d'arrêt de la session",
      argumentHint: "5h 90 semaine 80 | status | on | off | reprise on/off",
      immediate: true,
    });
    await $.tool.register({ ...agentTool, title: "Jauge" });
    return next(e);
  });

  on("command.run", { command: "jauge" }, async ($, e) => {
    const saved = await savedFor($);
    const action = parseCommand(e.args)?.action;
    if (action === "resumeOn" || action === "resumeOff") {
      if (action === "resumeOff") resetResume(true);
      const locale = action === "resumeOn" && resume.pause ? await localeFor($) : undefined;
      return { text: resume.command(action, saved.policy, locale) };
    }
    return { text: await apply($, commandPolicy(e.args, saved)) };
  });

  on("prompt.submit", async ($, e, next) => {
    if (e.command?.name === "jauge") return next(e);
    const automatic = autoPrompts.get(e.text);
    const recovery = automatic?.recovery ?? resume;
    if (automatic && (!recovery.sending || !recovery.pause || recovery.manualChecks ||
        automatic.agentId !== undefined && resume.pause)) return { drop: unconfirmed };
    const key = recovery.admissionKey;
    if (recovery.pause) {
      const pause = recovery.pause;
      recovery.manualChecks++;
      try {
        const policy = await policyFor($);
        if (policy) {
          const model = await $.session.model();
          const before = automatic ? await account($) : undefined;
          const { usage } = await currentUsage($, true);
          if (automatic && (!before || before !== pause.account || before !== await account($) ||
              automatic.agentId === undefined && model !== pause.model)) return { drop: unconfirmed };
          const { stop, warning } = recovery.manualVerdict({ model: automatic ? pause.model : model, usage, policy });
          const destination = automatic?.agentId !== undefined ? assess(usage, policy, model) : undefined;
          if (automatic && (stop || warning || destination?.stop || destination?.warning)) return { drop: unconfirmed };
          if (stop) return { drop: stop };
        } else if (automatic) return { drop: unconfirmed };
        if (automatic && (!recovery.sending || recovery.pause !== pause || recovery.manualChecks > 1)) return { drop: unconfirmed };
        const result = await next(automatic ? { ...e, text: automatic.message } : e);
        if (!("drop" in result) || !result.drop) recovery.admit(key);
        return result;
      } finally {
        recovery.manualChecks--;
      }
    }
    const result = await next(e);
    if (resume.phase === "armed" && (!("drop" in result) || !result.drop)) resume.admit(key);
    return result;
  }).catch(($, e, next) => next.called || !resume.pause && !autoPrompts.has(e.text) ? next(e) : { drop: failed });

  on("turn.start", async ($, e, next) => {
    if (resume.phase === "off") return next(e);
    const generation = resumeGeneration;
    let recovery = resume;
    if (e.agentId !== undefined) {
      recovery = agents.get(e.agentId) ?? new Resume();
      if (recovery.phase === "off") {
        const policy = await policyFor($);
        if (!policy || generation !== resumeGeneration) return next(e);
        recovery.command("resumeOn", policy);
        agents.set(e.agentId, recovery);
      }
    }
    recovery.admit(recovery.admissionKey);
    const admission = recovery.admissionKey;
    const turn = { resume: recovery, account: await account($).catch(() => undefined) };
    if (recovery.admissionKey === admission) turns.set(e.turnId, turn);
    return next(e);
  });

  on("tool.call", { tool: "mcp__jauge__thresholds" }, async ($, e) =>
    ({ result: await apply($, agentPolicy(e, await savedFor($)), true) }));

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
    const { stop } = await check($, e.model, e.turnId);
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

  on("turn.complete", async ($, e, next) => {
    const turn = turns.get(e.turnId);
    turns.delete(e.turnId);
    warnedTurns.delete(e.turnId);
    if (e.isAborted && e.agentId === undefined) resetResume(false);
    if (!turn) return next(e);
    const { resume: recovery, account, candidate } = turn;
    if (!e.isAborted && candidate && (candidate.verdict.stop === e.answer || candidate.verdict.warning && hasWorkLeft(e.answer ?? "")) &&
        recovery.hold({ ...candidate, account }, candidate.verdict)) {
      watch($, recovery, e.agentId);
      const label = e.agentId === undefined ? "" : `Sous-agent ${e.agentId} · `;
      $.ui.toast(`${label}${recovery.status({ locale: await localeFor($) })}`);
    } else {
      recovery.finish();
      if (e.agentId !== undefined) agents.delete(e.agentId);
    }
    return next(e);
  });

  on("session.compact", async ($, e, next) => {
    const { stop } = await check($);
    return stop ? { skip: stop } : next(e);
  }).catch(($, e, next) => next.called ? next(e) : { skip: failed });
};
