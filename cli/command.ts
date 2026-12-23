export interface Thresholds {
  fiveHour?: number;
  week?: number;
}

type Command = { action: "status" | "on" | "off" | "resumeOn" | "resumeOff" } | { action: "set"; thresholds: Thresholds };
type Token = keyof Thresholds | number;

const actions: Record<string, Exclude<Command["action"], "set">> = {
  "": "status", status: "status", statut: "status", etat: "status",
  on: "on", activer: "on", reactive: "on", reactiver: "on",
  off: "off", desactive: "off", desactiver: "off",
  "reprise on": "resumeOn", "reprise off": "resumeOff",
};
const fillers = new Set(["a", "la", "le", "les", "de", "des", "du", "sur", "par", "pour", "et", "limite", "limites", "seuil", "seuils"]);
const units = ["", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix",
  "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix sept", "dix huit", "dix neuf"];
const tens = ["", "", "vingt", "trente", "quarante", "cinquante", "soixante", "soixante", "quatre vingt", "quatre vingt"];

function inWords(value: number): string {
  if (value === 100) return "cent";
  if (value < 20) return units[value]!;
  const ten = Math.floor(value / 10);
  const rest = value % 10 + (ten === 7 || ten === 9 ? 10 : 0);
  const link = ten < 8 && (rest === 1 || rest === 11) ? " et " : " ";
  return `${tens[ten]}${rest ? link + units[rest] : ""}`;
}

const numbers = new Map(Array.from({ length: 100 }, (_, index) => index + 1).flatMap(value => {
  const words = inWords(value);
  const joined = words.replace(" et ", " ");
  return [words, joined, joined.replace(/ (un|onze)$/, " et $1")].map((spelling): [string, number] => [spelling, value]);
}));

function normalize(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/%|\bpour[\s-]*(?:cents?|100)\b/g, " ")
    .replace(/(?<!\d)[.,;:!?]|[.,;:!?](?!\d)|(?<=[a-z])-(?=[a-z\d])|=/g, " ")
    .replace(/\b(?:5|cinq)\s*(?:heures?|hours?|h)(?![a-z])/g, " fiveHour ")
    .replace(/\b(?:semaine|hebdo(?:madaire)?|week(?:ly)?)\b/g, " week ")
    .replace(/\bvingts\b/g, "vingt")
    .trim().replace(/\s+/g, " ");
}

function tokenize(text: string): Token[] | undefined {
  const words = text.split(" ");
  const tokens: Token[] = [];
  for (let index = 0; index < words.length;) {
    const word = words[index]!;
    const length = [5, 4, 3, 2, 1].find(size => numbers.has(words.slice(index, index + size).join(" ")));
    if (word === "fiveHour" || word === "week") tokens.push(word);
    else if (/^\d+$/.test(word)) tokens.push(Number(word));
    else if (length) {
      tokens.push(numbers.get(words.slice(index, index + length).join(" "))!);
      index += length;
      continue;
    } else if (!fillers.has(word)) return undefined;
    index++;
  }
  return tokens;
}

export function parseCommand(args: string): Command | undefined {
  const text = normalize(args);
  const action = Object.hasOwn(actions, text) ? actions[text] : undefined;
  if (action) return { action };
  const tokens = tokenize(text);
  if (!tokens?.length) return undefined;
  const values = tokens.filter(token => typeof token === "number");
  if (values.some(value => value < 1 || value > 100)) return undefined;
  if (values.length === tokens.length) {
    const [fiveHour, week] = values;
    return values.length > 2 || values.length === 2 && /[a-z]/.test(text) ? undefined
      : { action: "set", thresholds: { fiveHour, ...(week === undefined ? {} : { week }) } };
  }
  const thresholds: Thresholds = {};
  for (let index = 0; index < tokens.length; index += 2) {
    const pair = tokens.slice(index, index + 2);
    const [name, value] = typeof tokens[0] === "number" ? pair.reverse() : pair;
    if (typeof name !== "string" || typeof value !== "number" || thresholds[name] !== undefined) return undefined;
    thresholds[name] = value;
  }
  return { action: "set", thresholds };
}

export function isAddressed(args: string): boolean {
  const command = parseCommand(args);
  return /^\s*\d/.test(args) || command !== undefined
    && (command.action !== "set" || /fiveHour|week/.test(normalize(args)));
}
