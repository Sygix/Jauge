import { afterEach, beforeEach, setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitRow, usageTable, withAnsi, withDots } from "./display.ts";
import { parseCommand } from "./command.ts";
import { GuardError, unavailable, usageStatus, withRecentFallback } from "./limits.ts";
import { agentPolicy, commandPolicy, promptCommand } from "./policy.ts";
import { assess, parseClaudeUsage } from "./usage.ts";

const policy = { fiveHour: 80, week: 40, margin: 5 };

test("thresholds can be written the way they are spoken", () => {
  const set = (fiveHour?: number, week?: number) => ({ action: "set",
    thresholds: { ...(fiveHour ? { fiveHour } : {}), ...(week ? { week } : {}) } });
  const cases: [string, object | undefined][] = [
    ["80 40", set(80, 40)], ["80", set(80)],
    ["5h 90 semaine 80", set(90, 80)], ["semaine 80 5h90", set(90, 80)],
    ["5 heures 90 %", set(90)], ["5 heures quatre-vingt-dix pour cent.", set(90)],
    ["Cinq heures : 90, semaine : quatre-vingts", set(90, 80)],
    ["90 % sur 5 heures et 80 % sur la semaine", set(90, 80)],
    ["semaine soixante et onze", set(undefined, 71)], ["week 100", set(undefined, 100)],
    ["", { action: "status" }], ["statut", { action: "status" }],
    ["on", { action: "on" }], ["Réactive", { action: "on" }], ["OFF", { action: "off" }],
    ["90 pour-cent", set(90)], ["quatre-vingt-dix pour  cent", set(90)], ["90 pour\u00a0cent", set(90)], ["90 pour 100", set(90)],
    ["soixante-onze", set(71)], ["vingt-un", set(21)], ["quatre-vingt-et-un", set(81)], ["quatre-vingt-onze", set(91)],
    ["5 heures 90 %. Semaine 80 %.", set(90, 80)],
    ...["cent dix", "80-90", "-5", "5h cent dix", "quatre-vingt-dix quatre-vingts", "active", "0", "101", "abc", "80 40 20", "80.5", "90,5", "5h", "5h 90 80", "5h 90 5h 80", "constructor"]
      .map((text): [string, undefined] => [text, undefined]),
  ];
  for (const [text, expected] of cases) assert.deepEqual(parseCommand(text), expected, text);
});

test("commands change only the named threshold, and on restores them", () => {
  const start = commandPolicy("5h 80 semaine 40", { policy: null });
  assert.deepEqual(start.policy, policy);
  assert.deepEqual(commandPolicy("5h 90", start).policy, { ...policy, fiveHour: 90 });
  const off = commandPolicy("off", start);
  assert.equal(off.policy, null);
  assert.deepEqual(commandPolicy("on", off).policy, policy);
  assert.deepEqual(commandPolicy("semaine 50", off).policy, { ...policy, week: 50 });
  assert.match(commandPolicy("on", { policy: null }).text, /aucun seuil à reprendre/);
  for (const text of ["status", "101", "on"]) assert.equal(commandPolicy(text, start).policy, start.policy, text);
});

test("the agent can set or lower thresholds, never loosen them", () => {
  const saved = { policy };
  assert.deepEqual(agentPolicy({ fiveHour: 90 }, { policy: null }).policy, { fiveHour: 90, margin: 5 });
  assert.deepEqual(agentPolicy({ week: 30 }, saved).policy, { ...policy, week: 30 });
  for (const input of [{ fiveHour: 81 }, { fiveHour: 70, week: 41 }, { fiveHour: 0 }, { week: "30" }, { week: NaN }]) {
    const update = agentPolicy(input, saved);
    assert.equal(update.policy, policy);
    assert.match(update.text, /^Refusé/);
  }
  const fiveHourOnly = { fiveHour: 80, margin: 5 };
  assert.equal(agentPolicy({ week: 96 }, { policy: fiveHourOnly }).policy, fiveHourOnly);
  assert.equal(agentPolicy({}, saved).isStatus, true);
  assert.match(agentPolicy({}, { policy: null }).text, /Tu peux en poser un/);
  assert.match(agentPolicy({ fiveHour: 90 }, saved).text, /taper : \/jauge 5h 90 semaine 40/);
});

test("assess allows, warns, then stops", () => {
  assert.deepEqual(assess({ fiveHour: 74, week: 10 }, policy), {});
  assert.match(assess({ fiveHour: 75, week: 10 }, policy).warning ?? "", /5 h à 75 %/);
  assert.match(assess({ fiveHour: 80, week: 10 }, policy).stop ?? "", /5 h à 80 %/);
  assert.match(assess({ fiveHour: 10, week: 40 }, policy).stop ?? "", /semaine à 40 %/);
});

test("assess stops on a missing requested counter", () => {
  assert.match(assess({ fiveHour: undefined, week: 10 }, policy).stop ?? "", /5 h non communiqué \(seuil 80 %\)/);
});

test("assess watches an unset weekly counter at 95 %", () => {
  const fiveHourOnly = { fiveHour: 80, margin: 5 };
  assert.deepEqual(assess({ fiveHour: 10 }, fiveHourOnly), {});
  assert.match(assess({ fiveHour: 10, week: 95 }, fiveHourOnly).stop ?? "", /semaine/);
});

test("a model-specific weekly limit only applies to that model", () => {
  const usage = { fiveHour: 10, week: 10, models: [{ name: "Fable", percent: 41 }] };
  assert.match(assess(usage, policy, "claude-fable-5-2").stop ?? "", /semaine \(Fable\)/);
  assert.deepEqual(assess(usage, policy, "claude-haiku-5-5"), {});
  assert.match(assess({ ...usage, models: [{ percent: 41 }] }, policy).stop ?? "", /spécifique/);
});

test("parseClaudeUsage reads the usage report and rejects a model turn", () => {
  const limits = [{ kind: "session", percent: 11 }, { kind: "weekly_all", percent: 35 },
    { kind: "weekly_scoped", percent: 39, scope: { model: { display_name: "Fable" } } }];
  const output = (turns: number) => [{ type: "assistant", usage_report: { rate_limits: { limits } } },
    { type: "result", subtype: "success", num_turns: turns, total_cost_usd: 0 }].map(line => JSON.stringify(line)).join("\n");
  assert.deepEqual(parseClaudeUsage(output(0)),
    { fiveHour: 11, week: 35, models: [{ name: "Fable", percent: 39 }], credits: undefined });
  assert.throws(() => parseClaudeUsage(output(1)));
});

test("promptCommand only catches Jauge commands", () => {
  assert.equal(promptCommand(" /jauge 80 40")?.trim(), "80 40");
  assert.equal(promptCommand("jauge status")?.trim(), "status");
  assert.equal(promptCommand("jauge"), "");
  assert.equal(promptCommand("/jauge typo")?.trim(), "typo");
  assert.equal(promptCommand("Jauge 5 heures 90 %")?.trim(), "5 heures 90 %");
  assert.equal(promptCommand("jauge on")?.trim(), "on");
  for (const prompt of ["Jauge les deux.", "jauge un", "jauge trois", "jauge sur 10", "jauge active ?", "jauge semaine de tests", "jauge les performances", "jauge offre", "/jaugeage", "explique jauge 80"]) {
    assert.equal(promptCommand(prompt), undefined, prompt);
  }
});

const previousCache = process.env.XDG_CACHE_HOME;
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "jauge-"));
  process.env.XDG_CACHE_HOME = directory;
});
afterEach(async () => {
  setSystemTime();
  if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = previousCache;
  await rm(directory, { recursive: true });
});

test("a failed read uses a recent reading, then blocks", async () => {
  const fail = async () => { throw new Error("offline"); };
  await assert.rejects(withRecentFallback("claude", fail), /offline/);
  const start = Date.now();
  setSystemTime(start);
  await withRecentFallback("claude", async () => ({ fiveHour: 10, week: 10 }));
  setSystemTime(start + 60_000);
  const stale = await withRecentFallback("claude", fail);
  assert.equal(stale.staleSeconds, 60);
  assert.match(assess(stale, policy).notice ?? "", /dernière lecture/);
  assert.match(assess({ ...stale, fiveHour: 80 }, policy).stop ?? "", /80 %/);
  await assert.rejects(withRecentFallback("other", fail), /offline/);
  await assert.rejects(withRecentFallback("claude", async () => { throw new GuardError("compte"); }), /compte/);
  setSystemTime(start + 5 * 60_000 + 1);
  await assert.rejects(withRecentFallback("claude", fail), /offline/);
});

test("a block on unreadable usage shows the last reading and the thresholds", async () => {
  const fail = async () => { throw Object.assign(new Error("offline"), { killed: true }); };
  const start = Date.now();
  setSystemTime(start);
  const first = await withRecentFallback("claude", fail).catch(error => unavailable(error, policy));
  assert.match(String(first), /délai dépassé.*Aucune lecture précédente/);
  await withRecentFallback("claude", async () => ({ fiveHour: 23, week: 10 }));
  setSystemTime(start + 65 * 60_000);
  const failure = await withRecentFallback("claude", fail).catch(error => error);
  assert.equal(unavailable(failure, policy),
    "Jauge : quotas illisibles (délai dépassé), travail bloqué. Dernière lecture il y a 1 h 5 min, 5 h : 23 % (seuil 80 %), semaine : 10 % (seuil 40 %). Réessaie, ou tape /jauge off pour désactiver.");
  assert.equal(await usageStatus(async () => { throw failure; }, policy), [
    "Jauge active · quotas illisibles (délai dépassé), travail bloqué",
    "Dernière lecture il y a 1 h 5 min :",
    "● 5 h      ███░░░░░░░   23 % · seuil 80 %",
    "● semaine  █░░░░░░░░░   10 % · seuil 40 %",
  ].join("\n"));
});

test("the usage table marks each level", () => {
  assert.equal(usageTable({ fiveHour: 76, week: 40, models: [{ name: "Fable", percent: 0 }] }, policy), [
    "▲ 5 h              ████████░░   76 % · seuil 80 %",
    "■ semaine          ████░░░░░░   40 % · seuil 40 %",
    "● semaine (Fable)  ░░░░░░░░░░    0 % · seuil 40 %",
  ].join("\n"));
  assert.match(usageTable({ week: 100 }, policy), /^\? 5 h .*non communiqué · seuil 80 %\n■ semaine  █{10}  100 %/);
});

test("colors only touch the mark and the bar", () => {
  const row = "▲ 5 h  ████████░░   76 % · seuil 80 %";
  assert.equal(withAnsi(`Jauge active\n${row}`),
    "Jauge active\n\x1b[33m▲\x1b[39m 5 h  \x1b[33m████████░░\x1b[39m   76 % · seuil 80 %");
  assert.equal(withDots(row), row.replace("▲", "🟠"));
  assert.equal(splitRow(row).map(({ text }) => text).join(""), row);
});

test("a sign-in problem keeps the thresholds visible", async () => {
  const text = await usageStatus(async () => { throw new GuardError("Connecte Codex."); }, policy);
  assert.equal(text, "Jauge active · arrêt à 80 % sur 5 h et 40 % sur la semaine\nTravail bloqué : Connecte Codex.");
});

test("the Codex hook keeps thresholds saved by an earlier version", async () => {
  const file = join(directory, "s1.json");
  await Bun.write(file, JSON.stringify(policy));
  const send = async (prompt: string) => {
    const input = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", prompt });
    const child = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", join(import.meta.dir, "jauge.ts"), "hook"],
      { stdin: new Blob([input]), env: { ...process.env, PLUGIN_DATA: directory } });
    return JSON.parse(await new Response(child.stdout).text());
  };
  const off = await send("jauge off");
  assert.equal(off.continue, false);
  assert.match(off.systemMessage, /seuils gardés : 80 % sur 5 h et 40 % sur la semaine \(jauge on/);
  assert.equal((await Bun.file(file).json()).policy, null);
  await send("jauge on");
  assert.deepEqual((await Bun.file(file).json()).policy, policy);
});
