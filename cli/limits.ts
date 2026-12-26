import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { activeStatus, dateLocale, unreadableStatus, unreadableStop } from "./display.ts";
import { describe } from "./policy.ts";
import { currentWindows, GuardError, hasCounters, readQuota, recentUsage, withBackup } from "./quota.ts";
import { claudeAccount } from "./resume.ts";
import type { Policy } from "./policy.ts";
import { claudeUsageArgs, parseClaudeUsage, resetTime } from "./usage.ts";
import type { Report, Usage } from "./usage.ts";

const exec = promisify(execFile);
const localCodex = fileURLToPath(new URL("./node_modules/.bin/codex", import.meta.url));
export const codexCommand = existsSync(localCodex) ? localCodex : "codex";
export const localDateLocale = dateLocale(process.env.LC_ALL, process.env.LC_TIME, process.env.LANG);

export { GuardError };

class ReadError extends Error {
  last?: Report;

  constructor(cause: unknown, last?: Report) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.last = last;
  }
}

export async function withRecentFallback(name: string, read: () => Promise<Usage>, freshMs = 0, policy?: Policy): Promise<Usage> {
  const directory = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "jauge");
  const file = join(directory, `${createHash("sha256").update(name).digest("hex").slice(0, 16)}.json`);
  const saved: Report | undefined = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined);
  const cached = recentUsage(saved, Date.now(), freshMs);
  if (cached && hasCounters(cached, policy)) return cached;
  try {
    const usage = await read();
    const readAt = Date.now();
    if (!hasCounters(usage, policy)) {
      const backup = recentUsage(saved, readAt);
      return backup ? withBackup(usage, backup, readAt) : usage;
    }
    const temporary = `${file}.${process.pid}.${crypto.randomUUID()}`;
    await mkdir(directory, { recursive: true, mode: 0o700 })
      .then(() => writeFile(temporary, JSON.stringify({ readAt, usage }), { mode: 0o600 }))
      .then(() => rename(temporary, file))
      .catch(() => {});
    return { ...usage, readAt };
  } catch (error) {
    if (error instanceof GuardError) throw error;
    const now = Date.now();
    const backup = recentUsage(saved, now);
    if (!backup || !hasCounters(backup, policy)) throw new ReadError(error, saved);
    return withBackup(undefined, backup, now);
  }
}

export function claudeUsage(configDir?: string, policy?: Policy): Promise<Usage> {
  const account = configDir ?? process.env.CLAUDE_CONFIG_DIR ?? "";
  return withRecentFallback(`claude:${account}`, () => readQuota(() => readClaude(configDir), policy), 0, policy);
}

export async function claudeAccountAt(configDir?: string): Promise<string | undefined> {
  const { stdout } = await exec("claude", ["auth", "status", "--json"], {
    cwd: tmpdir(), timeout: 3000,
    env: { ...process.env, ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) },
  });
  return claudeAccount(stdout);
}

async function readClaude(configDir?: string): Promise<Usage> {
  const reading = exec("claude", claudeUsageArgs, {
    cwd: tmpdir(),
    env: { ...process.env, ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) },
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  reading.child.stdin?.on("error", () => {});
  reading.child.stdin?.end();
  return parseClaudeUsage((await reading).stdout);
}

export function codexUsage(freshMs?: number, policy?: Policy): Promise<Usage> {
  return withRecentFallback(`codex:${process.env.CODEX_HOME ?? ""}`, () => readCodex(policy), freshMs, policy);
}

export type CodexCall = (method: string, params: object) => Promise<any>;

async function withCodexServer<T>(use: (call: CodexCall) => Promise<T>, transport = ["--listen", "stdio://"]): Promise<T> {
  const child = spawn(codexCommand, ["app-server", ...transport], {
    cwd: tmpdir(),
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
    await call("initialize", { clientInfo: { name: "jauge", version: "1" }, capabilities: { experimentalApi: true } });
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

export function withCodexDaemon<T>(use: (call: CodexCall) => Promise<T>): Promise<T> {
  return withCodexServer(use, ["proxy"]);
}

export async function readCodexUsage(call: CodexCall): Promise<Usage> {
  const { account, workspaceRouting } = await call("account/read", { refreshToken: false });
  if (account?.type !== "chatgpt") {
    throw new GuardError("Connecte Codex avec ton abonnement ChatGPT, sans clé API.");
  }
  if (!account.email) throw new GuardError("Codex n'indique pas l'email de ce compte ChatGPT.");
  const snapshot = await call("account/rateLimits/read", {});
  const main = snapshot?.rateLimitsByLimitId?.codex ?? snapshot?.rateLimits;
  if (!main) throw new Error("Codex n’a renvoyé aucun relevé.");
  if (main?.limitId !== "codex") throw new GuardError("Quota Codex introuvable sur ce compte.");
  const meters: ({ windowDurationMins: number; usedPercent: number; resetsAt?: number } | null | undefined)[] = [main.primary, main.secondary];
  const fiveHour = meters.find(meter => meter?.windowDurationMins === 300);
  const week = meters.find(meter => meter?.windowDurationMins === 10_080);
  const workspace = workspaceRouting?.chatgptAccountId;
  return currentWindows({
    fiveHour: fiveHour?.usedPercent,
    week: week?.usedPercent,
    resetsAt: {
      fiveHour: resetTime((fiveHour?.resetsAt ?? 0) * 1000),
      week: resetTime((week?.resetsAt ?? 0) * 1000),
    },
    accountTag: createHash("sha256").update(account.email.toLowerCase()).digest("hex"),
    ...(typeof workspace === "string" && workspace ? {
      workspaceTag: createHash("sha256").update(workspace).digest("hex"),
    } : {}),
  });
}

export function readCodex(policy?: Policy): Promise<Usage> {
  return readQuota(() => withCodexServer(readCodexUsage), policy);
}

export async function usageStatus(read: () => Promise<Usage>, policy: Policy, includeUTC = false): Promise<string> {
  const dates = { locale: localDateLocale, includeUTC };
  try {
    return activeStatus(await read(), policy, dates);
  } catch (error) {
    if (error instanceof GuardError) return `${describe(policy)}\nTravail bloqué : ${error.message}`;
    return unreadableStatus(causeOf(error), lastReport(error), policy, Date.now(), dates);
  }
}

function lastReport(error: unknown): Report | undefined {
  return error instanceof ReadError ? error.last : undefined;
}

export function causeOf(error: unknown): string {
  const source = error instanceof ReadError ? error.cause : error;
  const { code, killed } = (source ?? {}) as { code?: unknown; killed?: boolean };
  return killed ? "délai dépassé"
    : code === "ENOENT" ? "commande claude ou codex introuvable"
    : "réponse inattendue";
}

export function unavailable(error: unknown, policy: Policy): string {
  return unreadableStop(causeOf(error), lastReport(error), policy, Date.now());
}
