import type { Policy } from "./policy.ts";

export interface Usage {
  fiveHour?: number;
  week?: number;
  resetsAt?: { fiveHour?: number; week?: number };
  models?: { name?: string; percent?: number; resetsAt?: number }[];
  credits?: boolean;
  accountTag?: string;
  workspaceTag?: string;
  readAt?: number;
  staleSeconds?: number;
}

export interface Report {
  readAt: number;
  usage: Usage;
}

export interface Verdict {
  stop?: string;
  isMissing?: boolean;
  warning?: string;
  notice?: string;
  blockers?: Reading[];
}

export const claudeUsageArgs = [
  "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
  "--setting-sources", "", "--strict-mcp-config",
  "--settings", '{"disableAllHooks":true,"fastMode":false}',
  "--max-budget-usd", "0.000001", "/usage",
];

export const signOff = "Arrête le travail maintenant. N'utilise plus d'outil et ne lance aucune autre action. Réponds uniquement avec un bref état des lieux : ce qui a été fait, ce qui reste et comment reprendre.";

interface ClaudeLimit {
  kind: string;
  percent: number;
  resets_at?: string;
  scope?: { model?: { display_name?: string } | null } | null;
}

export function resetTime(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : undefined;
}

export function parseClaudeUsage(stdout: string): Usage {
  const records = stdout.trim().split("\n").map(line => JSON.parse(line));
  const result = records.findLast(record => record.type === "result");
  const report = records.find(record => record.usage_report)?.usage_report.rate_limits;
  if (result?.subtype !== "success" || result.num_turns !== 0 || result.total_cost_usd !== 0 ||
      !Array.isArray(report?.limits)) {
    throw new Error("Claude n'a pas renvoyé un relevé de quota exploitable.");
  }
  const rows: ClaudeLimit[] = report.limits;
  const fiveHour = rows.find(row => row.kind === "session");
  const week = rows.find(row => row.kind === "weekly_all");
  const resetsAt = { fiveHour: resetTime(Date.parse(fiveHour?.resets_at ?? "")), week: resetTime(Date.parse(week?.resets_at ?? "")) };
  return {
    fiveHour: fiveHour?.percent,
    week: week?.percent,
    ...(resetsAt.fiveHour || resetsAt.week ? { resetsAt } : {}),
    models: rows.filter(row => row.kind === "weekly_scoped")
      .map(row => {
        const resetsAt = resetTime(Date.parse(row.resets_at ?? ""));
        return { name: row.scope?.model?.display_name, percent: row.percent, ...(resetsAt ? { resetsAt } : {}) };
      }),
    credits: report.extra_usage?.is_enabled,
  };
}

function appliesTo(name: string | undefined, model: string | undefined): boolean {
  if (!name) return true;
  const family = name.toLowerCase().split(/\s+/)[0]!;
  return model !== undefined && model.toLowerCase().includes(family);
}

export interface Reading {
  label: string;
  used?: number;
  limit: number;
  resetsAt?: number;
}

export function readingsOf(usage: Usage, policy: Policy, isWatched: (name?: string) => boolean = () => true): Reading[] {
  const readings: Reading[] = [];
  for (const [key, label] of [["fiveHour", "5 h"], ["week", "semaine"]] as const) {
    const used = usage[key];
    if (policy[key] === undefined && used === undefined && usage.resetsAt?.[key] === undefined) continue;
    readings.push({ label, used, limit: policy[key] ?? 95, resetsAt: usage.resetsAt?.[key] });
  }
  for (const { name, percent, resetsAt } of usage.models ?? []) {
    if (!isWatched(name)) continue;
    readings.push({ label: `semaine (${name ?? "quota spécifique"})`, used: percent, limit: policy.week ?? 95, resetsAt });
  }
  return readings;
}

export function isKnown(used: number | undefined): used is number {
  return used !== undefined && Number.isFinite(used) && used >= 0;
}

export function warningBoundary(limit: number, margin: number): number {
  return Math.max(1, limit - margin);
}

export function assess(usage: Usage, policy: Policy, model?: string): Verdict {
  const readings = modelReadings(usage, policy, model);
  const blockers = readings.filter(({ used, limit }) => isKnown(used) && used >= warningBoundary(limit, policy.margin));
  for (const { label, used, limit } of readings) {
    if (!isKnown(used)) {
      return {
        stop: `Jauge : quota ${label} non communiqué (seuil ${limit} %), travail bloqué.`,
        isMissing: true,
      };
    }
    if (used >= limit) {
      return { stop: `Jauge : ${label} à ${used} % (seuil ${limit} %), travail en pause.`, blockers };
    }
  }
  const near = blockers[0];
  if (near) return { warning: `Jauge : ${near.label} à ${near.used} %, arrêt à ${near.limit} %.`, blockers };
  return usage.staleSeconds === undefined ? {}
    : { notice: `Jauge : actualisation impossible, dernière lecture il y a ${usage.staleSeconds} s utilisée.` };
}

export function modelReadings(usage: Usage, policy: Policy, model?: string): Reading[] {
  return readingsOf(usage, policy, name => appliesTo(name, model));
}
