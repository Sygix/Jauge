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
  "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
  "--setting-sources", "", "--strict-mcp-config",
  "--settings", '{"disableAllHooks":true,"fastMode":false}',
  "--max-budget-usd", "0.000001",
];

export const claudeUsageRequest = `${JSON.stringify({
  type: "control_request", request_id: "jauge", request: { subtype: "get_usage", skip_behaviors: true },
})}\n`;

export const signOff = "Arrête le travail maintenant. N'utilise plus d'outil et ne lance aucune autre action. Réponds uniquement avec un bref état des lieux : ce qui a été fait, ce qui reste et comment reprendre.";

const renewedMs = 90_000;

interface ClaudeLimit {
  kind: string;
  percent: number;
  resets_at?: string;
  scope?: { model?: { display_name?: string } | null } | null;
}

export function resetTime(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : undefined;
}

function claudeWindow(row: ClaudeLimit | undefined, now: number): { percent?: number; resetsAt?: number } {
  const resetsAt = resetTime(Date.parse(row?.resets_at ?? ""));
  if (resetsAt === undefined) return { percent: row?.percent };
  const isRenewed = resetsAt <= now && now - resetsAt < renewedMs;
  return isRenewed ? { percent: 0 } : { percent: row?.percent, resetsAt };
}

export function parseClaudeUsage(stdout: string, now = Date.now()): Usage {
  const records = stdout.trim().split("\n").map(line => JSON.parse(line));
  const reply = records.find(record => record.type === "control_response")?.response;
  if (reply?.subtype !== "success") throw new Error("Claude n'a pas renvoyé un relevé de quota exploitable.");
  const report = reply.response?.rate_limits;
  const rows: ClaudeLimit[] = report?.limits ?? [];
  const fiveHour = claudeWindow(rows.find(row => row.kind === "session"), now);
  const week = claudeWindow(rows.find(row => row.kind === "weekly_all"), now);
  return {
    fiveHour: fiveHour.percent,
    week: week.percent,
    ...(fiveHour.resetsAt || week.resetsAt ? { resetsAt: { fiveHour: fiveHour.resetsAt, week: week.resetsAt } } : {}),
    models: rows.filter(row => row.kind === "weekly_scoped")
      .map(row => ({ name: row.scope?.model?.display_name, ...claudeWindow(row, now) })),
    credits: report?.extra_usage?.is_enabled,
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
