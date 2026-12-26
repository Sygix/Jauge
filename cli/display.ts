import type { Policy } from "./policy.ts";
import { isKnown, readingsOf, warningBoundary } from "./usage.ts";
import type { Report, Usage } from "./usage.ts";

export type Tone = "success" | "warning" | "error";

export interface DateDisplay {
  locale?: string;
  includeUTC?: boolean;
}

const tones: Record<string, Tone> = { "●": "success", "▲": "warning", "■": "error", "?": "error" };
const ansiColors: Record<Tone, number> = { success: 32, warning: 33, error: 31 };
const dots: Record<Tone, string> = { success: "🟢", warning: "🟠", error: "🔴" };
const barWidth = 10;

export function usageTable(usage: Usage, policy: Policy): string {
  const readings = readingsOf(usage, policy);
  const width = Math.max(...readings.map(({ label }) => label.length));
  return readings.map(({ label, used, limit }) => {
    const name = label.padEnd(width);
    if (!isKnown(used)) return `? ${name}  ${"░".repeat(barWidth)}  non communiqué · seuil ${limit} %`;
    const mark = used >= limit ? "■" : used >= warningBoundary(limit, policy.margin) ? "▲" : "●";
    const filled = Math.min(barWidth, Math.ceil(used / 100 * barWidth));
    const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
    return `${mark} ${name}  ${bar}  ${String(used).padStart(3)} % · seuil ${limit} %`;
  }).join("\n");
}

function inlineUsage(usage: Usage, policy: Policy): string {
  return readingsOf(usage, policy)
    .map(({ label, used, limit }) => `${label} : ${isKnown(used) ? `${used} %` : "non communiqué"} (seuil ${limit} %)`)
    .join(", ");
}

function describeAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "il y a moins d'une minute";
  return minutes < 60 ? `il y a ${minutes} min` : `il y a ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function dateLocale(...settings: (string | undefined)[]): string | undefined {
  const setting = settings.find(value => value?.trim());
  const language = setting?.trim().split(/[.@]/, 1)[0]?.replaceAll("_", "-");
  if (!language || language === "C" || language === "POSIX") return undefined;
  try {
    return Intl.getCanonicalLocales(language)[0];
  } catch {
    return undefined;
  }
}

export function localDateTime(timestamp: number | undefined, locale?: string, now = Date.now()): string | undefined {
  if (timestamp === undefined) return undefined;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  const today = new Date(now);
  const formatter = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(date.toDateString() !== today.toDateString() && {
      weekday: "short", day: "numeric", month: "short",
      ...(date.getFullYear() !== today.getFullYear() && { year: "numeric" }),
    }),
  });
  if (formatter.resolvedOptions().locale.split("-")[0] !== "fr") return formatter.format(date);
  return formatter.formatToParts(date).map(({ type, value }, i, parts) =>
    type === "literal" && parts[i - 1]?.type === "hour" && parts[i + 1]?.type === "minute" ? " h " : value,
  ).join("");
}

function dateLabel(timestamp: number, dates: DateDisplay, now: number): string | undefined {
  const local = localDateTime(timestamp, dates.locale, now);
  return local && dates.includeUTC ? `${local} · UTC ${new Date(timestamp).toISOString()}` : local;
}

export function resetLabel(timestamp: number | undefined, dates: DateDisplay = {}, now = Date.now()): string {
  if (timestamp === undefined) return "inconnu";
  const absolute = dateLabel(timestamp, dates, now);
  if (!absolute) return "inconnu";
  const distance = Math.abs(timestamp - now) / 1000;
  const seconds = Math.round(distance);
  const minutes = Math.round(distance / 60);
  const hours = Math.round(distance / 3600);
  const sign = timestamp < now ? -1 : 1;
  const relative = new Intl.RelativeTimeFormat(dates.locale, { numeric: seconds === 0 ? "auto" : "always" });
  let countdown: string;
  if (seconds < 60) countdown = relative.format(sign * seconds, "second");
  else if (minutes < 60) countdown = relative.format(sign * minutes, "minute");
  else if (hours < 24) countdown = relative.format(sign * hours, "hour");
  else countdown = relative.format(sign * Math.round(distance / 86_400), "day");
  return `${countdown} (${absolute})`;
}

function statusDetails(usage: Usage, policy: Policy, dates: DateDisplay, now: number): string[] {
  const resets = readingsOf(usage, policy).map(({ label, resetsAt }) =>
    `${label} : ${resetLabel(resetsAt, dates, now)}`);
  const reading = usage.readAt === undefined ? undefined : dateLabel(usage.readAt, dates, now);
  const details: string[] = [];
  if (resets.length) details.push(`Resets · ${resets.join(" · ")}`);
  if (reading) details.push(`Relevé : ${reading}`);
  return details;
}

export function activeStatus(usage: Usage, policy: Policy, dates: DateDisplay = {}): string {
  const stale = usage.staleSeconds === undefined ? ""
    : ` · lecture de secours d’il y a ${usage.staleSeconds} s (actualisation impossible)`;
  const missing = readingsOf(usage, policy).some(row => !isKnown(row.used) && (row.label === "5 h" || row.label === "semaine"));
  const title = `Jauge active${stale}${missing ? " · compteur requis manquant, travail bloqué" : ""}`;
  return [title, usageTable(usage, policy), ...statusDetails(usage, policy, dates, Date.now())]
    .filter(Boolean).join("\n");
}

export function unreadableStatus(cause: string, last: Report | undefined, policy: Policy, now: number, dates: DateDisplay = {}): string {
  const title = `Jauge active · quotas illisibles (${cause}), travail bloqué`;
  if (!last) return `${title}\nAucune lecture précédente.`;
  return [
    title, `Dernière lecture ${describeAge(now - last.readAt)} (non utilisée) :`, usageTable(last.usage, policy),
    ...statusDetails({ ...last.usage, readAt: last.readAt }, policy, dates, now),
  ].filter(Boolean).join("\n");
}

export function unreadableStop(cause: string, last: Report | undefined, policy: Policy, now: number): string {
  const reading = last ? `Dernière lecture ${describeAge(now - last.readAt)} (non utilisée), ${inlineUsage(last.usage, policy)}.`
    : "Aucune lecture précédente.";
  return `Jauge : quotas illisibles (${cause}), appel bloqué. ${reading} Réessaie, ou tape /jauge off pour désactiver.`;
}

export function splitRow(line: string): { text: string; tone?: Tone }[] {
  const [, mark, name, bar, rest] = /^([●▲■?])( .*?)([█░]+)(.*)$/.exec(line) ?? [];
  if (!mark) return [{ text: line }];
  const tone = tones[mark];
  return [{ text: mark, tone }, { text: name! }, { text: bar!, tone }, { text: rest! }];
}

function mapRows(text: string, map: (part: { text: string; tone?: Tone }, index: number) => string): string {
  return text.split("\n").map(line => splitRow(line).map(map).join("")).join("\n");
}

export function withAnsi(text: string): string {
  return mapRows(text, part => part.tone ? `\x1b[${ansiColors[part.tone]}m${part.text}\x1b[39m` : part.text);
}

export function withoutSlash(text: string): string {
  return text.replaceAll("/jauge ", "jauge ");
}

export function withDots(text: string): string {
  return mapRows(text, (part, index) => part.tone && index === 0 ? dots[part.tone] : part.text);
}
