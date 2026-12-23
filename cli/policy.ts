import { isAddressed, parseCommand } from "./command.ts";
import type { Thresholds } from "./command.ts";

export interface Policy extends Thresholds {
  margin: number;
}

export interface Saved {
  policy: Policy | null;
  last?: Policy;
}

export interface Update extends Saved {
  text: string;
  isStatus?: boolean;
}

const defaultLimit = 95;
const examples = "/jauge 5h 90 semaine 80 · /jauge 5h 90 · /jauge semaine 80 · /jauge on · /jauge off";

export function commandPolicy(args: string, saved: Saved): Update {
  const command = parseCommand(args);
  const { policy } = saved;
  const last = policy ?? saved.last;
  switch (command?.action) {
    case "status":
      return { policy, last, text: describe(policy, last), isStatus: true };
    case "off":
      return { policy: null, last, text: describe(null, last) };
    case "on":
      return last ? { policy: last, last, text: describe(last) }
        : { policy, last, text: `Jauge : aucun seuil à reprendre dans cette session. Exemples : ${examples}` };
    case "set": {
      const next: Policy = { margin: 5, ...last, ...command.thresholds };
      return { policy: next, last: next, text: describe(next) };
    }
    default:
      return { policy, last, text: `Jauge : commande non comprise, rien n'a changé. Seuils de 1 à 100. Exemples : ${examples}` };
  }
}

export function agentPolicy(input: unknown, saved: Saved): Update {
  const { fiveHour, week } = (input ?? {}) as Record<string, unknown>;
  const { policy } = saved;
  const last = policy ?? saved.last;
  if (fiveHour === undefined && week === undefined) {
    const text = policy ? describe(policy) : "Jauge désactivée : aucun seuil actif. Tu peux en poser un avec fiveHour ou week si l'utilisateur le demande.";
    return { policy, last, text, isStatus: true };
  }
  const refuse = (text: string): Update => ({ policy, last, text: `Refusé, rien n'a changé. ${text}` });
  const isValid = (value: unknown): value is number | undefined =>
    value === undefined || Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 100;
  if (!isValid(fiveHour) || !isValid(week)) return refuse("Un seuil est un entier de 1 à 100.");
  const next: Policy = {
    margin: 5, ...last,
    ...(fiveHour === undefined ? {} : { fiveHour }),
    ...(week === undefined ? {} : { week }),
  };
  const isLooser = (key: keyof Thresholds) => (next[key] ?? defaultLimit) > (policy?.[key] ?? defaultLimit);
  if (policy && (isLooser("fiveHour") || isLooser("week"))) {
    const command = `/jauge 5h ${next.fiveHour ?? defaultLimit} semaine ${next.week ?? defaultLimit}`;
    return refuse(`Seul l'utilisateur peut augmenter un seuil. Propose-lui de taper : ${command}`);
  }
  return { policy: next, last: next, text: describe(next) };
}

export const agentTool = {
  name: "thresholds",
  description: "Read this session's usage, thresholds, blocking quotas and reset times, or set the percentages at which Jauge stops the work. Call it without input to read. Set or lower a threshold only when the user asks for it. This also works while Jauge is off: setting a threshold starts it. Only the user's jauge command can raise a threshold, turn Jauge off, or arm automatic resumption.",
  inputSchema: {
    type: "object",
    properties: {
      fiveHour: { type: "integer", minimum: 1, maximum: 100, description: "Stop at this percentage of the 5-hour limit. Left out: unchanged." },
      week: { type: "integer", minimum: 1, maximum: 100, description: "Stop at this percentage of the weekly limit. Left out: unchanged." },
    },
    additionalProperties: false,
  },
};

export function promptCommand(prompt: string): string | undefined {
  const [, slash, args] = /^(\/?)jauge(?=$|[\s:,.!?])(.*)$/is.exec(prompt.trim()) ?? [];
  if (args === undefined) return undefined;
  return slash || isAddressed(args) ? args : undefined;
}

function describeLimits(policy: Policy): string {
  const week = policy.week === undefined ? `${defaultLimit} % sur la semaine si disponible` : `${policy.week} % sur la semaine`;
  const fiveHour = policy.fiveHour === undefined ? `${defaultLimit} % sur 5 h si disponible` : `${policy.fiveHour} % sur 5 h`;
  return `${fiveHour} et ${week}`;
}

export function describe(policy: Policy | null, last?: Policy): string {
  if (policy) return `Jauge active · arrêt à ${describeLimits(policy)}`;
  return last ? `Jauge désactivée · seuils gardés : ${describeLimits(last)} (/jauge on pour les remettre)`
    : `Jauge désactivée pour cette session. Exemples : ${examples}`;
}
