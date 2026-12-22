import type { CodexSetup } from "./limits.ts";

export const codexEvents = ["UserPromptSubmit", "SubagentStart", "PreCompact", "PreToolUse", "PostToolUse"];

const refusedFlag = /^(--(remote|remote-auth-token-env|cloud|oss|local-provider|profile|ignore-user-config)(=.*)?|-p.*)$/;
const refusedSetting = /^\s*(hooks|features\.hooks|features\.goals|features\s*=|profile|model_provider|openai_base_url|chatgpt_base_url)/;

export function codexOptions(args: string[]): string[] {
  const options: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (refusedFlag.test(arg)) throw new Error(`surveillance de Codex impossible avec ${arg.split("=")[0]}.`);
    const inline = /^(?:(--config|--enable|--disable)=|(-c)=?(?=.))(.*)$/s.exec(arg);
    const flag = inline ? inline[1] ?? inline[2]! : arg;
    if (!["-c", "--config", "--enable", "--disable"].includes(flag)) continue;
    const value = inline ? inline[3]! : args[++index] ?? "";
    const isRefused = flag === "--enable" || flag === "--disable"
      ? value === "hooks" || value === "goals"
      : refusedSetting.test(value);
    if (isRefused) throw new Error(`surveillance de Codex impossible avec ${flag} ${value}.`);
    options.push(flag, value);
  }
  return options;
}

export function codexProblem(setup: CodexSetup, command: string, args: string[]): { refusal?: string; notice?: string } {
  if (setup.provider && setup.provider !== "openai") {
    return { refusal: `Codex est configuré avec le fournisseur ${setup.provider}, pas avec ton abonnement ChatGPT.` };
  }
  const hooks = setup.hooks.filter(hook => hook.command === command && hook.enabled);
  const names = new Set(hooks.map(hook => hook.eventName.toLowerCase()));
  if (codexEvents.some(event => !names.has(event.toLowerCase()))) {
    return { refusal: "Codex n'a pas chargé tous les hooks de Jauge." };
  }
  if (hooks.every(hook => hook.trustStatus === "trusted" || hook.trustStatus === "managed")) return {};
  return args.some(arg => ["exec", "e", "review"].includes(arg))
    ? { refusal: "Les hooks de Jauge ne sont pas approuvés. Lance d'abord `jauge codex` seul et approuve-les." }
    : { notice: "Jauge : approuve les hooks de Jauge à l'ouverture de Codex. Sans cela, aucun seuil n'est appliqué." };
}
