import type { Policy } from "./policy.ts";

export interface Usage {
  fiveHour?: number;
  week?: number;
  models?: { name?: string; percent: number }[];
  credits?: boolean;
  accountTag?: string;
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
  scope?: { model?: { display_name?: string } | null } | null;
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
  const meter = (kind: string) => rows.find(row => row.kind === kind)?.percent;
  return {
    fiveHour: meter("session"),
    week: meter("weekly_all"),
    models: rows.filter(row => row.kind === "weekly_scoped")
      .map(row => ({ name: row.scope?.model?.display_name, percent: row.percent })),
    credits: report.extra_usage?.is_enabled,
  };
}

function appliesTo(name: string | undefined, model: string | undefined): boolean {
  if (!name) return true;
  const family = name.toLowerCase().split(/\s+/)[0]!;
  return model !== undefined && model.toLowerCase().includes(family);
}

interface Reading {
  label: string;
  used?: number;
  limit: number;
}

export function readingsOf(usage: Usage, policy: Policy, isWatched: (name?: string) => boolean = () => true): Reading[] {
  const readings: Reading[] = [];
  for (const [key, label] of [["fiveHour", "5 h"], ["week", "semaine"]] as const) {
    const used = usage[key];
    if (policy[key] === undefined && used === undefined) continue;
    readings.push({ label, used, limit: policy[key] ?? 95 });
  }
  for (const { name, percent } of usage.models ?? []) {
    if (!isWatched(name)) continue;
    readings.push({ label: `semaine (${name ?? "quota spécifique"})`, used: percent, limit: policy.week ?? 95 });
  }
  return readings;
}

export function isKnown(used: number | undefined): used is number {
  return used !== undefined && Number.isFinite(used) && used >= 0;
}

export function assess(usage: Usage, policy: Policy, model?: string): Verdict {
  const readings = readingsOf(usage, policy, name => appliesTo(name, model));
  for (const { label, used, limit } of readings) {
    if (!isKnown(used)) {
      return {
        stop: `Jauge : quota ${label} non communiqué (seuil ${limit} %), travail bloqué.`,
        isMissing: true,
      };
    }
    if (used >= limit) {
      return { stop: `Jauge : ${label} à ${used} % (seuil ${limit} %), travail en pause.` };
    }
  }
  const near = readings.find(({ used, limit }) => used! >= limit - policy.margin);
  if (near) return { warning: `Jauge : ${near.label} à ${near.used} %, arrêt à ${near.limit} %.` };
  return usage.staleSeconds === undefined ? {}
    : { notice: `Jauge : quotas illisibles pour l'instant, dernière lecture il y a ${usage.staleSeconds} s utilisée.` };
}
