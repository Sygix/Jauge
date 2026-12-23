import type { Policy } from "./policy.ts";
import { isKnown, readingsOf, warningBoundary } from "./usage.ts";
import type { Report, Usage } from "./usage.ts";

export type Tone = "success" | "warning" | "error";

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

export function activeStatus(usage: Usage, policy: Policy): string {
  const stale = usage.staleSeconds === undefined ? ""
    : ` · quotas illisibles, lecture d'il y a ${usage.staleSeconds} s`;
  const resets = readingsOf(usage, policy).map(({ label, resetsAt }) =>
    `${label} : ${resetsAt ? new Date(resetsAt).toISOString() : "inconnue"}`);
  const reading = usage.readAt === undefined ? "" : `Relevé : ${new Date(usage.readAt).toISOString()}`;
  return [`Jauge active${stale}`, usageTable(usage, policy), resets.length && `Resets (UTC) · ${resets.join(" · ")}`, reading]
    .filter(Boolean).join("\n");
}

export function unreadableStatus(cause: string, last: Report | undefined, policy: Policy, now: number): string {
  const title = `Jauge active · quotas illisibles (${cause}), travail bloqué`;
  return last ? `${title}\nDernière lecture ${describeAge(now - last.readAt)} :\n${usageTable(last.usage, policy)}`
    : `${title}\nAucune lecture précédente.`;
}

export function unreadableStop(cause: string, last: Report | undefined, policy: Policy, now: number): string {
  const reading = last ? `Dernière lecture ${describeAge(now - last.readAt)}, ${inlineUsage(last.usage, policy)}.`
    : "Aucune lecture précédente.";
  return `Jauge : quotas illisibles (${cause}), travail bloqué. ${reading} Réessaie, ou tape /jauge off pour désactiver.`;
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
