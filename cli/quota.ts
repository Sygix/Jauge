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

export function recentUsage(report: Report | undefined, now: number, lifetime = maxAgeMs): Usage | undefined {
  if (!report?.usage || !Number.isFinite(report.readAt)) return;
  const age = now - report.readAt;
  if (age < 0 || age >= Math.min(lifetime, maxAgeMs)) return;
  return { ...currentWindows(report.usage, now), readAt: report.readAt };
}

export function hasCounters(usage: Usage, policy?: Policy): boolean {
  return (isKnown(usage.fiveHour) || isKnown(usage.week)) &&
    (policy?.fiveHour === undefined || isKnown(usage.fiveHour)) &&
    (policy?.week === undefined || isKnown(usage.week));
}

export function withBackup(usage: Usage | undefined, backup: Usage, now: number): Usage {
  if (usage && (usage.accountTag !== backup.accountTag || usage.workspaceTag !== backup.workspaceTag)) return usage;
  const combined = { ...backup, staleSeconds: Math.round((now - backup.readAt!) / 1000) };
  if (!usage) return combined;
  for (const key of ["fiveHour", "week"] as const) {
    if (!isKnown(usage[key])) continue;
    combined[key] = usage[key];
    combined.resetsAt = { ...combined.resetsAt, [key]: usage.resetsAt?.[key] };
  }
  if (usage.models?.length) combined.models = usage.models;
  return combined;
}

export async function readQuota(read: () => Promise<Usage>, policy?: Policy): Promise<Usage> {
  let partial: Usage | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const usage = currentWindows(await read());
      if (hasCounters(usage, policy)) return usage;
      if (hasCounters(usage)) partial = usage;
    } catch (error) {
      if (error instanceof GuardError || (error as { code?: string })?.code === "ENOENT") throw error;
      if (attempt && !partial) throw error;
    }
  }
  if (partial) return partial;
  throw new Error("Aucun compteur de quota disponible.");
}
