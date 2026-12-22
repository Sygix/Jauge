import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { claudeUsageArgs, parseClaudeUsage } from "./usage.ts";
import type { Usage } from "./usage.ts";

const exec = promisify(execFile);
const localCodex = fileURLToPath(new URL("./node_modules/.bin/codex", import.meta.url));
export const codexCommand = existsSync(localCodex) ? localCodex : "codex";

const maxStaleMs = 5 * 60_000;

export class GuardError extends Error {}

export async function withRecentFallback(name: string, read: () => Promise<Usage>): Promise<Usage> {
  const directory = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "jauge");
  const file = join(directory, `${createHash("sha256").update(name).digest("hex").slice(0, 16)}.json`);
  try {
    const usage = await read();
    const temporary = `${file}.${process.pid}.${Date.now()}`;
    await mkdir(directory, { recursive: true, mode: 0o700 })
      .then(() => writeFile(temporary, JSON.stringify({ readAt: Date.now(), usage }), { mode: 0o600 }))
      .then(() => rename(temporary, file))
      .catch(() => {});
    return usage;
  } catch (error) {
    if (error instanceof GuardError) throw error;
    const saved = await readFile(file, "utf8").then(JSON.parse).catch(() => null);
    const age = Date.now() - saved?.readAt;
    if (!(age >= 0 && age <= maxStaleMs)) throw error;
    return { ...saved.usage, staleSeconds: Math.round(age / 1000) };
  }
}

export function claudeUsage(configDir?: string): Promise<Usage> {
  const account = configDir ?? process.env.CLAUDE_CONFIG_DIR ?? "";
  return withRecentFallback(`claude:${account}`, () =>
    readClaude(configDir).catch(() => readClaude(configDir)));
}

async function readClaude(configDir?: string): Promise<Usage> {
  const isDefaultFolder = configDir === join(homedir(), ".claude");
  const reading = exec("claude", claudeUsageArgs, {
    cwd: tmpdir(),
    env: { ...process.env, ...(configDir && !isDefaultFolder ? { CLAUDE_CONFIG_DIR: configDir } : {}) },
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  reading.child.stdin?.on("error", () => {});
  reading.child.stdin?.end();
  return parseClaudeUsage((await reading).stdout);
}

export function codexUsage(): Promise<Usage> {
  return withRecentFallback(`codex:${process.env.CODEX_HOME ?? ""}`, readCodex);
}

type CodexCall = (method: string, params: object) => Promise<any>;

async function withCodexServer<T>(cwd: string, options: string[], use: (call: CodexCall) => Promise<T>): Promise<T> {
  const child = spawn(codexCommand, [...options, "app-server", "--listen", "stdio://"], {
    cwd,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const call: CodexCall = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    send({ method, id, params });
  });
  const failure = new Promise<never>((_, reject) => {
    deadline = setTimeout(
      () => reject(Object.assign(new Error("Codex n'a pas répondu."), { killed: true })), 12_000);
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Codex app-server s'est arrêté.")));
    child.stdin.on("error", reject);
    lines.on("line", line => {
      try {
        const message = JSON.parse(line);
        const request = pending.get(message.id);
        if (!request || message.method) return;
        pending.delete(message.id);
        if (message.error) request.reject(new Error(`Codex a refusé la requête : ${message.error.message}`));
        else request.resolve(message.result);
      } catch (error) {
        reject(error);
      }
    });
  });
  const session = async () => {
    await call("initialize", { clientInfo: { name: "jauge", version: "1" } });
    send({ method: "initialized" });
    return use(call);
  };
  try {
    return await Promise.race([session(), failure]);
  } finally {
    clearTimeout(deadline);
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
}

export function readCodex(): Promise<Usage> {
  return withCodexServer(tmpdir(), [], async call => {
    const { account } = await call("account/read", { refreshToken: false });
    if (account?.type !== "chatgpt") {
      throw new GuardError("Connecte Codex avec ton abonnement ChatGPT, sans clé API.");
    }
    if (!account.email) throw new GuardError("Codex n'indique pas l'email de ce compte ChatGPT.");
    const snapshot = await call("account/rateLimits/read", {});
    const main = snapshot?.rateLimitsByLimitId?.codex ?? snapshot?.rateLimits;
    if (main?.limitId !== "codex") throw new GuardError("Quota Codex introuvable sur ce compte.");
    const meters: ({ windowDurationMins: number; usedPercent: number } | null | undefined)[] = [main.primary, main.secondary];
    return {
      fiveHour: meters.find(meter => meter?.windowDurationMins === 300)?.usedPercent,
      week: meters.find(meter => meter?.windowDurationMins === 10_080)?.usedPercent,
      accountTag: createHash("sha256").update(account.email.toLowerCase()).digest("hex"),
    };
  });
}

export interface CodexSetup {
  provider?: string | null;
  hooks: { eventName: string; command?: string | null; enabled: boolean; trustStatus: string }[];
}

export function codexSetup(options: string[]): Promise<CodexSetup> {
  const cwd = process.cwd();
  return withCodexServer(cwd, options, async call => {
    const [listed, settings] = await Promise.all([
      call("hooks/list", { cwds: [cwd] }),
      call("config/read", { includeLayers: false, cwd }),
    ]);
    return {
      provider: settings.config.model_provider,
      hooks: listed.data.flatMap((entry: { hooks: CodexSetup["hooks"] }) => entry.hooks),
    };
  });
}

export function unavailable(error: unknown): string {
  const { code, killed } = (error ?? {}) as { code?: unknown; killed?: boolean };
  const cause = killed ? "délai dépassé"
    : code === "ENOENT" ? "commande claude ou codex introuvable"
    : "réponse inattendue";
  return `Jauge : impossible de vérifier les quotas (${cause}). Aucun nouveau travail autorisé. Réessaie dans un instant ou désactive la jauge.`;
}
