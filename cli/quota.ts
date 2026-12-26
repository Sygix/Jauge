import type { Policy } from "./policy.ts";
import { isKnown } from "./usage.ts";
import type { Report, Usage } from "./usage.ts";

export class GuardError extends Error {}

const maxAgeMs = 5 * 60_000;

export function currentWindows(usage: Usage, now = Date.now()): Usage {
  const { resetsAt, models } = usage;
  const result = { ...usage };
  if (resetsAt?.fiveHour !== undefined && resetsAt.fiveHour <= now) delete result.fiveHour;
  if (resetsAt?.week !== undefined && resetsAt.week <= now) delete result.week;
  if (models) result.models = models.map(row =>
    row.resetsAt !== undefined && row.resetsAt <= now ? { ...row, percent: undefined } : row);
  return result;
}

type DatedUsage = Usage & { readAt: number };

export function recentUsage(report: Report | undefined, now: number, lifetime = maxAgeMs): DatedUsage | undefined {
  if (!report?.usage || !Number.isFinite(report.readAt)) return;
  const age = now - report.readAt;
  if (age < 0 || age >= Math.min(lifetime, maxAgeMs)) return;
  return { ...currentWindows(report.usage, now), readAt: report.readAt };
}

export function hasCounters(usage: Usage, policy?: Policy): boolean {
  return (isKnown(usage.fiveHour) || isKnown(usage.week)) &&
    (["fiveHour", "week"] as const).every(key => isKnown(usage[key]) ||
      policy?.[key] === undefined && usage.resetsAt?.[key] === undefined);
}

export function fallback(backup: DatedUsage, now: number): DatedUsage {
  return { ...backup, staleSeconds: Math.round((now - backup.readAt) / 1000) };
}

export function reconcile(usage: Usage, previous: Report | undefined, now: number): DatedUsage {
  const fresh = { ...usage, readAt: now };
  const backup = recentUsage(previous, now);
  if (!backup || usage.accountTag !== backup.accountTag || usage.workspaceTag !== backup.workspaceTag) return fresh;
  const missing = (["fiveHour", "week"] as const).filter(key => !isKnown(usage[key]) && isKnown(backup[key]));
  if (!missing.length) return fresh;
  const mixed = fallback(backup, now);
  for (const key of ["fiveHour", "week"] as const) {
    if (missing.includes(key)) continue;
    mixed[key] = usage[key];
    mixed.resetsAt = { ...mixed.resetsAt, [key]: usage.resetsAt?.[key] };
  }
  if (usage.models?.length) mixed.models = usage.models;
  return mixed;
}

export async function readQuota(read: () => Promise<Usage>, policy?: Policy): Promise<Usage> {
  let partial: Usage | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const usage = currentWindows(await read());
      if (hasCounters(usage, policy)) return usage;
      if (isKnown(usage.fiveHour) || isKnown(usage.week)) partial = usage;
    } catch (error) {
      if (error instanceof GuardError || (error as { code?: string })?.code === "ENOENT") throw error;
      if (attempt && !partial) throw error;
    }
  }
  if (partial) return partial;
  throw new Error("Aucun compteur de quota disponible.");
}
