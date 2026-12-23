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
const quotaPauses = new Map<string, { usage: Usage; policy: Policy; model: string; verdict: Verdict }>();
let autoPrompt: string | undefined;
let taskAccount: string | undefined;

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
    return `${await status($, policy, dates)}\n${resume.status(dates)}`;
  }
  if (!policy) resume.clear();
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
  const policy = await policyFor($);
  if (!policy) return {};
  const { usage, isFresh } = await currentUsage($);
  const verdict = assess(usage, policy, model);
  if (turnId && model && resume.phase === "running" && verdict.blockers && !verdict.isMissing) {
    quotaPauses.set(turnId, { usage, policy, model, verdict });
  }
  return isFresh || !isUnreadable(usage, verdict) ? verdict
    : { stop: unreadableStop(readFailure, report, policy, await $.clock.now()) };
}

async function account($: EngineInterface): Promise<string | undefined> {
  const { stdout } = await $.process.run(["claude", "auth", "status", "--json"], { stdin: "", timeoutMs: 3000 });
  return claudeAccount(stdout);
}

async function watch($: EngineInterface): Promise<void> {
  resume.watch((delay, callback) => {
    const timer = $.clock.after(delay, callback);
    return () => { timer.cancel(); };
  }, async () => {
    const policy = await policyFor($);
    if (!policy) return;
    const model = await $.session.model();
    const before = await account($);
    const { usage } = await currentUsage($, true);
    const after = await account($);
    return { policy, model, usage, account: before === after ? after : undefined };
  }, async () => {
    const text = `${resumeText}\n(Jauge #${Math.random().toString(36).slice(2)})`;
    autoPrompt = text;
    try {
      const result = await $.prompt.submit({ text });
      const drop = "drop" in result ? result.drop : undefined;
      if (!drop) return "sent";
      return drop.includes("the session was stopped") || drop.includes("the host has ended")
        ? "cancel" : "defer";
    } finally {
      autoPrompt = undefined;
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
  const { warning } = await check($, model, agentId === undefined ? turnId : undefined);
  if (!warning) return;
  warnedTurns.add(turnId);
  $.ui.toast(warning);
  await $.session.append({
    message: { type: "user", content: [{ type: "text", text: `${warning} ${signOff}${resume.phase === "running" && !agentId ? ` ${resumeSignOff}` : ""}` }] },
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
      const locale = action === "resumeOn" && resume.pause ? await localeFor($) : undefined;
      return { text: resume.command(action, saved.policy, locale) };
    }
    return { text: await apply($, commandPolicy(e.args, saved)) };
  });

  on("prompt.submit", async ($, e, next) => {
    if (e.command?.name === "jauge") return next(e);
    const automatic = autoPrompt !== undefined && e.text === autoPrompt;
    if (automatic && (!resume.sending || !resume.pause || resume.manualChecks)) return { drop: unconfirmed };
    const key = resume.admissionKey;
    if (resume.pause) {
      const pause = resume.pause;
      resume.manualChecks++;
      try {
        const policy = await policyFor($);
        if (policy) {
          const model = await $.session.model();
          const before = automatic ? await account($) : undefined;
          const { usage } = await currentUsage($, true);
          if (automatic && (!before || before !== resume.pause?.account || before !== await account($) ||
              model !== resume.pause?.model)) return { drop: unconfirmed };
          const { stop, warning } = resume.manualVerdict({ model, usage, policy });
          if (automatic && (stop || warning)) return { drop: unconfirmed };
          if (stop) return { drop: stop };
        } else if (automatic) return { drop: unconfirmed };
        if (automatic && (!resume.sending || resume.pause !== pause || resume.manualChecks > 1)) return { drop: unconfirmed };
        const result = await next(automatic ? { ...e, text: resumeText } : e);
        if (!("drop" in result) || !result.drop) resume.admit(key);
        return result;
      } finally {
        resume.manualChecks--;
      }
    }
    const result = await next(e);
    if (resume.phase === "armed" && (!("drop" in result) || !result.drop)) resume.admit(key);
    return result;
  }).catch(($, e, next) => next.called || !resume.pause && e.text !== autoPrompt ? next(e) : { drop: failed });

  on("turn.start", async ($, e, next) => {
    if (e.agentId === undefined && resume.phase === "running" && !resume.pause) {
      taskAccount = await account($).catch(() => undefined);
    }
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
    const { stop } = await check($, e.model, e.agentId === undefined ? e.turnId : undefined);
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
    if (e.agentId !== undefined) return next(e);
    const candidate = quotaPauses.get(e.turnId);
    quotaPauses.delete(e.turnId);
    warnedTurns.delete(e.turnId);
    if (e.isAborted) resume.clear();
    else if (!resume.pause && resume.phase === "running") {
      if (candidate && (candidate.verdict.stop === e.answer || candidate.verdict.warning && hasWorkLeft(e.answer ?? "")) &&
          resume.hold({ ...candidate, account: taskAccount }, candidate.verdict)) {
        await watch($);
        $.ui.toast(resume.status({ locale: await localeFor($) }));
      } else resume.clear();
    }
    return next(e);
  });

  on("session.compact", async ($, e, next) => {
    const { stop } = await check($);
    return stop ? { skip: stop } : next(e);
  }).catch(($, e, next) => next.called ? next(e) : { skip: failed });
};
