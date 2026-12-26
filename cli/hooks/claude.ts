import type { EngineInterface } from "claude-code";
import type { Policy } from "../policy.ts";
import { currentWindows, hasCounters, readQuota, recentUsage, withBackup } from "../quota.ts";
import { claudeUsageArgs, isKnown, parseClaudeUsage, resetTime } from "../usage.ts";
import type { Report, Usage } from "../usage.ts";

const refreshMs = 60_000;
let report: Report | undefined;
let pending: Promise<Report | undefined> | undefined;
let attemptedAt = -Infinity;

async function refresh($: EngineInterface, policy: Policy): Promise<Report | undefined> {
  attemptedAt = await $.clock.now();
  const usage = await readQuota(async () => {
    const result = await $.process.run(["claude", ...claudeUsageArgs], { stdin: "", timeoutMs: 10_000 });
    if (result.exitCode !== 0 || result.isStdoutTruncated) throw new Error("Échec de /usage.");
    return parseClaudeUsage(result.stdout);
  }, policy).catch(() => undefined);
  if (!usage) return;
  const fresh = { usage, readAt: await $.clock.now() };
  if (!hasCounters(usage, policy)) return fresh;
  report = fresh;
  await $.store.set("report", fresh).catch(() => {});
  return fresh;
}

async function sessionUsage($: EngineInterface): Promise<Usage> {
  const limits = await $.session.usage().then(session => session.rateLimits).catch(() => []);
  const now = await $.clock.now();
  const live = (kind: string) => limits.find(limit => limit.kind === kind && isKnown(limit.percentUsed) &&
    (!limit.resetsAt || Date.parse(limit.resetsAt) > now));
  const fiveHour = live("five_hour");
  const week = live("seven_day");
  return {
    fiveHour: fiveHour?.percentUsed,
    week: week?.percentUsed,
    resetsAt: {
      fiveHour: resetTime(Date.parse(fiveHour?.resetsAt ?? "")),
      week: resetTime(Date.parse(week?.resetsAt ?? "")),
    },
  };
}

function highest(a?: number, b?: number) {
  return isKnown(a) && isKnown(b) ? Math.max(a, b) : isKnown(a) ? a : b;
}

export async function currentUsage($: EngineInterface, policy: Policy, mode: "check" | "activate" | "resume" = "check") {
  let live: Usage = mode === "resume" ? {} : await sessionUsage($);
  report ??= await $.store.get("report").catch(() => undefined) as Report | undefined;
  const now = await $.clock.now();
  const cached = recentUsage(report, now, refreshMs);
  const due = now < attemptedAt || now - attemptedAt >= refreshMs;
  let fresh: Report | undefined;
  if (mode !== "check" || pending || (!cached || !hasCounters(cached, policy)) && (due || !hasCounters(live, policy))) {
    fresh = await (pending ??= refresh($, policy).finally(() => { pending = undefined; }));
    if (mode === "resume") {
      const usage = recentUsage(fresh, await $.clock.now());
      return { usage: usage ?? { staleSeconds: 0 }, isFresh: !!usage, report };
    }
    live = await sessionUsage($);
  }
  const end = await $.clock.now();
  live = currentWindows(live, end);
  const saved = recentUsage(report, end);
  const partial = recentUsage(fresh, end);
  const read = saved && (fresh && fresh !== report || saved.readAt! < attemptedAt)
    ? withBackup(partial, saved, end) : partial ?? saved;
  const usage: Usage = {
    fiveHour: highest(live.fiveHour, read?.fiveHour),
    week: highest(live.week, read?.week),
    resetsAt: {
      fiveHour: read?.resetsAt?.fiveHour ?? live.resetsAt?.fiveHour,
      week: read?.resetsAt?.week ?? live.resetsAt?.week,
    },
    models: read?.models,
    readAt: read?.readAt,
    staleSeconds: read?.staleSeconds,
  };
  return { usage, isFresh: !!read, report };
}
