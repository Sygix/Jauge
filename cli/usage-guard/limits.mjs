import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const windows = { fiveHour: "5 h", week: "semaine" };
const signOff = "Arrête le travail maintenant. N'utilise plus d'outil et ne lance aucune autre action. Réponds uniquement avec un bref état des lieux : ce qui a été fait, ce qui reste et comment reprendre.";
const localCodex = fileURLToPath(new URL("./node_modules/.bin/codex", import.meta.url));
export const codexCommand = existsSync(localCodex) ? localCodex : "codex";

export class GuardError extends Error {}

export async function claudeUsage(configDir) {
  const { stdout } = await exec("claude", [
    "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
    "--setting-sources", "", "--strict-mcp-config",
    "--settings", '{"disableAllHooks":true,"fastMode":false}',
    "--max-budget-usd", "0.000001", "/usage",
  ], {
    cwd: tmpdir(),
    env: { ...process.env, ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) },
    timeout: 22_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const records = stdout.trim().split("\n").map(line => JSON.parse(line));
  const result = records.findLast(record => record.type === "result");
  const report = records.find(record => record.usage_report)?.usage_report.rate_limits;
  if (result?.subtype !== "success" || result.num_turns !== 0 || result.total_cost_usd !== 0 ||
      !Array.isArray(report?.limits)) {
    throw new Error("Claude n'a pas renvoyé un relevé de quota exploitable.");
  }
  const meter = kind => report.limits.find(row => row.kind === kind)?.percent;
  return {
    fiveHour: meter("session"),
    week: meter("weekly_all"),
    scoped: report.limits.filter(row => row.kind === "weekly_scoped").map(row => row.percent),
    credits: report.extra_usage?.is_enabled,
  };
}

export async function codexUsage() {
  const child = spawn(codexCommand, ["app-server", "--listen", "stdio://"], {
    cwd: tmpdir(),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  let deadline;
  let accountTag;
  try {
    const snapshot = await new Promise((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("Codex n'a pas répondu.")), 12_000);
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Codex app-server s'est arrêté.")));
      child.stdin.on("error", reject);
      const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
      lines.on("line", line => {
        try {
          const message = JSON.parse(line);
          if (message.id !== 1 && message.id !== 2 && message.id !== 3) return;
          if (message.error) throw new GuardError("Codex ne fournit pas les quotas. Vérifie sa connexion au compte ChatGPT.");
          if (message.id === 1) {
            send({ method: "initialized" });
            send({ method: "account/read", id: 2, params: { refreshToken: false } });
          } else if (message.id === 2) {
            const account = message.result?.account;
            if (account?.type !== "chatgpt" || !account.email) {
              throw new GuardError("Connecte Codex avec ton abonnement ChatGPT, sans clé API.");
            }
            accountTag = createHash("sha256").update(account.email.toLowerCase()).digest("hex");
            send({ method: "account/rateLimits/read", id: 3 });
          } else {
            resolve(message.result);
          }
        } catch (error) {
          reject(error);
        }
      });
      send({
        method: "initialize", id: 1,
        params: { clientInfo: { name: "usage_guard", version: "0.1.0" } },
      });
    });
    const main = snapshot?.rateLimitsByLimitId?.codex ?? snapshot?.rateLimits;
    if (main?.limitId !== "codex") throw new GuardError("Quota Codex introuvable sur ce compte.");
    const meters = [main.primary, main.secondary];
    return {
      fiveHour: meters.find(meter => meter?.windowDurationMins === 300)?.usedPercent,
      week: meters.find(meter => meter?.windowDurationMins === 10_080)?.usedPercent,
      accountTag,
    };
  } finally {
    clearTimeout(deadline);
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
}

export function assess(usage, policy) {
  const readings = [];
  for (const [key, label] of Object.entries(windows)) {
    const used = usage[key];
    if (policy[key] === undefined && used === undefined) continue;
    readings.push({ label, used, limit: policy[key] ?? 95 });
  }
  for (const used of usage.scoped ?? []) {
    readings.push({ label: "semaine (quota spécifique Claude)", used, limit: policy.week ?? 95 });
  }
  for (const { label, used, limit } of readings) {
    if (!Number.isFinite(used) || used < 0) {
      return { stop: `Usage Guard : quota ${label} indisponible. Aucun nouveau travail autorisé.` };
    }
    if (used >= limit) {
      return { stop: `Usage Guard : ${label} à ${used} % (seuil ${limit} %). Travail mis en pause.` };
    }
  }
  const near = readings.find(({ used, limit }) => used >= limit - policy.margin);
  return near ? { warning: `Usage Guard : ${near.label} à ${near.used} %, arrêt à ${near.limit} %. ${signOff}` } : {};
}

export const unavailable = "Usage Guard : impossible de vérifier les quotas. Aucun nouveau travail autorisé.";
