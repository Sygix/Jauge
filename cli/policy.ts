export interface Policy {
  fiveHour?: number;
  week?: number;
  margin: number;
}

export function isStatus(args: string): boolean {
  return ["", "status"].includes(args.trim());
}

export function commandPolicy(args: string, current: Policy | null): { policy: Policy | null; text: string } {
  const text = args.trim();
  if (isStatus(args)) return { policy: current, text: describe(current) };
  if (text === "off") return { policy: null, text: describe(null) };
  const values = text.split(/\s+/).map(Number);
  if (values.length > 2 || values.some(value => !Number.isFinite(value) || value <= 0 || value > 100)) {
    return { policy: current, text: "Syntaxe : /jauge 80 [40], /jauge status, /jauge off." };
  }
  const [fiveHour, week] = values;
  const policy: Policy = { fiveHour, week, margin: 5 };
  return { policy, text: describe(policy) };
}

export function promptCommand(prompt: string): string | undefined {
  return /^(?:\/jauge(?!\S)|jauge(?=$|\s+(?:status|off|\d+)(?!\S)))(.*)$/is.exec(prompt.trim())?.[1];
}

function describe(policy: Policy | null): string {
  if (!policy) return "Jauge désactivée pour cette session.";
  const threshold = (value?: number) => value === undefined ? "95 % si disponible" : `${value} %`;
  return `Jauge active · seuils : 5 h ${threshold(policy.fiveHour)}, semaine ${threshold(policy.week)}`;
}
