export function commandPolicy(args, current) {
  const text = args.trim();
  if (!text || text === "status") return { policy: current, text: describe(current) };
  if (text === "off") return { policy: null, text: describe(null) };
  const values = text.split(/\s+/).map(Number);
  if (values.length > 2 || values.some(value => !Number.isFinite(value) || value <= 0 || value > 100)) {
    return { policy: current, text: "Syntaxe : /jauge 80 [40], /jauge status, /jauge off." };
  }
  const [fiveHour, week] = values;
  const policy = { fiveHour, week, margin: 5 };
  return { policy, text: describe(policy) };
}

function describe(policy) {
  if (!policy) return "Jauge désactivée pour cette session.";
  const threshold = value => value === undefined ? "95 % si disponible" : `${value} %`;
  return `Jauge active : 5 h ${threshold(policy.fiveHour)}, semaine ${threshold(policy.week)}.`;
}
