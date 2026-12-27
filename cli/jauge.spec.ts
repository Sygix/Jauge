import { afterEach, beforeEach, setSystemTime, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeStatus, dateLocale, localDateTime, resetLabel, splitRow, usageTable, withAnsi, withDots } from "./display.ts";
import { parseCommand } from "./command.ts";
import openCodePlugin from "./index.ts";
import * as limits from "./limits.ts";
import { GuardError, localDateLocale, unavailable, usageStatus, withRecentFallback } from "./limits.ts";
import { agentPolicy, commandPolicy, promptCommand } from "./policy.ts";
import { causeOf, currentWindows, readQuota } from "./quota.ts";
import { hasWorkLeft, Resume, unconfirmed } from "./resume.ts";
import { assess, claudeUsageArgs, claudeUsageRequest, parseClaudeUsage } from "./usage.ts";

const policy = { fiveHour: 80, week: 40, margin: 5 };

test("reset times show a localized countdown and only the agent gets exact UTC timestamps", () => {
  const now = new Date(2026, 11, 23, 16, 29).getTime();
  const fiveHourReset = now + 15 * 60_000;
  const weekReset = new Date(2026, 11, 27, 8, 15).getTime();
  setSystemTime(now);
  assert.equal(dateLocale("", "fr_FR.UTF-8", "en_US.UTF-8"), "fr-FR");
  assert.equal(dateLocale("C.UTF-8", "fr_FR.UTF-8"), undefined);
  assert.equal(localDateTime(now, "fr-FR"), "16 h 29");
  assert.match(localDateTime(now, "en-US") ?? "", /^4:29\s*PM$/);
  const usage = { fiveHour: 20, week: 30, resetsAt: { fiveHour: fiveHourReset, week: weekReset }, readAt: now };
  const status = activeStatus(usage, policy, { locale: "fr-FR" });
  assert.match(status, /Resets · 5 h : dans 15 minutes \(16 h 44\) · semaine : dans 4 jours \(.*27 déc\..*8 h 15\)/);
  assert.match(status, /Relevé : 16 h 29/);
  assert.doesNotMatch(status, /UTC/);
  const agentStatus = activeStatus(usage, policy, { locale: "fr-FR", includeUTC: true });
  assert.ok(agentStatus.includes(`dans 15 minutes (16 h 44 · UTC ${new Date(fiveHourReset).toISOString()})`));
  assert.ok(agentStatus.includes(`Relevé : 16 h 29 · UTC ${new Date(now).toISOString()}`));
  assert.match(activeStatus(usage, policy, { locale: "en-US" }), /in 15 minutes \(4:44\s*PM\)/);
});

test("countdowns show elapsed units rather than calendar days and promote round units", () => {
  const now = new Date(2026, 11, 23, 23, 30).getTime();
  const afterMidnight = new Date(2026, 11, 25, 0, 0).getTime();
  const dates = { locale: "fr-FR" };
  assert.match(resetLabel(afterMidnight, dates, now), /^dans 1 jour \(.*25 déc\./);
  assert.match(resetLabel(now, dates, afterMidnight), /^il y a 1 jour \(.*23 déc\./);
  assert.match(resetLabel(now + 3_599_000, dates, now), /^dans 1 heure /);
  assert.match(resetLabel(now + 86_399_000, dates, now), /^dans 1 jour /);
});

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
    ["reprise on", { action: "resumeOn" }], ["reprise off", { action: "resumeOff" }],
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

test("Claude quotas are read without scanning transcripts or running a model turn", () => {
  assert.equal(claudeUsageArgs.includes("/usage"), false);
  assert.deepEqual(JSON.parse(claudeUsageRequest).request, { subtype: "get_usage", skip_behaviors: true });
  const reset = "2026-10-10T16:29:59.777506+00:00";
  const limits = [{ kind: "session", percent: 11, resets_at: reset }, { kind: "weekly_all", percent: 35, resets_at: "invalid" },
    { kind: "weekly_scoped", percent: 39, resets_at: reset, scope: { model: { display_name: "Fable" } } }];
  const output = (response: object) => [{ type: "system", subtype: "init" }, { type: "control_response", response }]
    .map(line => JSON.stringify(line)).join("\n");
  const reply = (rate_limits: object | null) => output({ subtype: "success", request_id: "jauge", response: { rate_limits } });
  assert.deepEqual(parseClaudeUsage(reply({ limits }), Date.parse(reset) - 1),
    { fiveHour: 11, week: 35, resetsAt: { fiveHour: Date.parse(reset), week: undefined },
      models: [{ name: "Fable", percent: 39, resetsAt: Date.parse(reset) }], credits: undefined });
  for (const empty of [null, {}, { limits: [] }]) {
    const usage = parseClaudeUsage(reply(empty));
    assert.equal(usage.fiveHour ?? usage.week, undefined);
  }
  const expired = Date.parse(reset);
  for (const [age, percent] of [[-1, 11], [0, 0], [89_999, 0], [90_000, undefined]] as const) {
    const usage = currentWindows(parseClaudeUsage(reply({ limits }), expired + age), expired + age);
    assert.equal(usage.fiveHour, percent, `5 h window expired for ${age} ms`);
    assert.equal(usage.models?.[0]?.percent, percent === 11 ? 39 : percent);
    assert.equal(usage.week, 35);
  }
  assert.throws(() => parseClaudeUsage(output({ subtype: "error", error: "Unsupported control request subtype: get_usage" })));
});

test("promptCommand only catches Jauge commands", () => {
  assert.equal(promptCommand(" /jauge 80 40")?.trim(), "80 40");
  assert.equal(promptCommand("jauge status")?.trim(), "status");
  assert.equal(promptCommand("jauge"), "");
  assert.equal(promptCommand("/jauge typo")?.trim(), "typo");
  assert.equal(promptCommand("Jauge 5 heures 90 %")?.trim(), "5 heures 90 %");
  assert.equal(promptCommand("jauge on")?.trim(), "on");
  assert.equal(promptCommand("jauge reprise on")?.trim(), "reprise on");
  for (const prompt of ["Jauge les deux.", "jauge un", "jauge trois", "jauge sur 10", "jauge active ?", "jauge semaine de tests", "jauge les performances", "jauge offre", "/jaugeage", "explique jauge 80"]) {
    assert.equal(promptCommand(prompt), undefined, prompt);
  }
});

test("resumption waits for both windows and re-arms when the same task hits a later threshold", async () => {
  const now = 1_798_000_000_000;
  const quota = (fiveHour: number, week: number) => ({
    usage: { fiveHour, week, resetsAt: { fiveHour: now + 3_600_000, week: now + 86_400_000 } },
    account: "same-account", policy, model: "test",
  });
  const resume = new Resume();
  assert.match(resume.command("resumeOn", policy), /active pour cette session/);
  resume.admit(resume.admissionKey);
  let reading = quota(80, 40);
  assert.equal(resume.hold(reading, assess(reading.usage, policy)), true);
  assert.match(resume.status(), /5 h .*semaine/);

  let tick: (() => Promise<void>) | undefined;
  let scheduledDelay = 0;
  let submitted = 0;
  resume.watch((delay, callback) => {
    scheduledDelay = delay;
    tick = callback;
    return () => { tick = undefined; };
  }, async () => reading, async () => {
    submitted++;
    resume.admit(resume.admissionKey);
    return "sent";
  }, () => {}, () => now);
  assert.equal(scheduledDelay, 86_401_000);

  reading = quota(1, 40);
  assert.match(resume.manualVerdict(reading).stop ?? "", /semaine/);
  await tick!();
  assert.equal(submitted, 0);
  reading = quota(1, 36);
  await tick!();
  assert.equal(submitted, 0);
  reading = quota(1, 2);
  await tick!();
  assert.equal(submitted, 1);
  assert.equal(resume.phase, "running");
  assert.equal(resume.pause, undefined);
  reading = quota(80, 3);
  assert.equal(resume.hold(reading, assess(reading.usage, policy)), true);
  assert.match(resume.manualVerdict(reading).stop ?? "", /5 h/);
});

test("manual progress cancels an in-flight resumption check; stale or missing readings never lift the pause", async () => {
  const resume = new Resume();
  const blocked = {
    usage: { fiveHour: 90, week: 50 }, account: "account", model: "test", policy: { fiveHour: 80, margin: 5 },
  };
  assert.match(resume.command("resumeOn", null), /définis/);
  resume.command("resumeOn", blocked.policy);
  resume.admit(resume.admissionKey);
  resume.hold(blocked, assess(blocked.usage, blocked.policy));
  assert.equal(resume.manualVerdict({ ...blocked, usage: { fiveHour: 10 } }).stop, unconfirmed);
  assert.equal(resume.manualVerdict({ ...blocked, usage: { fiveHour: 10, week: 5, staleSeconds: 0 } }).stop, unconfirmed);

  const fresh = { ...blocked, usage: { fiveHour: 10, week: 5 } };
  const pending = Promise.withResolvers<typeof fresh>();
  let tick: (() => Promise<void>) | undefined;
  let submitted = false;
  resume.watch((_, callback) => { tick = callback; return () => {}; }, () => pending.promise,
    async () => { submitted = true; return "sent"; }, () => {});
  const checking = tick!();
  assert.equal(resume.manualVerdict(fresh).stop, undefined);
  resume.admit(resume.admissionKey);
  pending.resolve(fresh);
  await checking;
  assert.equal(submitted, false);
  assert.equal(resume.phase, "running");
  assert.equal(hasWorkLeft("Tests à finir.\n[JAUGE: TRAVAIL RESTANT]\n"), true);
  assert.equal(hasWorkLeft("[JAUGE: TRAVAIL RESTANT]\nTâche terminée."), false);
});

test("a change of account cancels a paused task", async () => {
  const resume = new Resume();
  const check = { usage: { fiveHour: 81, week: 10 }, account: "original", policy, model: "test" };
  resume.command("resumeOn", policy);
  resume.admit(resume.admissionKey);
  resume.hold(check, assess(check.usage, policy));
  let tick: (() => Promise<void>) | undefined;
  let notice = "";
  resume.watch((_, callback) => { tick = callback; return () => {}; },
    async () => ({ ...check, account: "different", usage: { fiveHour: 0, week: 0 } }),
    async () => { throw new Error("should not submit"); }, text => { notice = text; });
  await tick!();
  assert.equal(resume.phase, "armed");
  assert.equal(resume.pause, undefined);
  assert.match(notice, /compte ou le modèle a changé/);
  resume.admit(resume.admissionKey);
  assert.equal(resume.hold({ ...check, account: "different" }, assess(check.usage, policy)), true);
});

test("a terminal delivery failure ends only the paused task", async () => {
  const resume = new Resume();
  const check = { usage: { fiveHour: 81, week: 10 }, account: "original", policy, model: "test" };
  resume.command("resumeOn", policy);
  resume.admit(resume.admissionKey);
  resume.hold(check, assess(check.usage, policy));
  let tick: (() => Promise<void>) | undefined;
  resume.watch((_, callback) => { tick = callback; return () => {}; },
    async () => ({ ...check, usage: { fiveHour: 0, week: 0 } }), async () => "cancel", () => {});
  await tick!();
  assert.equal(resume.phase, "armed");
  assert.equal(resume.pause, undefined);
});

test("OpenCode keeps monitoring after an idle turn and pauses both nested workers independently", async () => {
  const model = { providerID: "claude-agent", id: "claude-sonnet" };
  const parents: Record<string, string> = { child: "root", grandchild: "child", sibling: "root" };
  const usage = spyOn(limits, "claudeUsage").mockResolvedValue({ fiveHour: 1, week: 2 });
  const account = spyOn(limits, "claudeAccountAt").mockResolvedValue("same-account");
  type Hook = (event: unknown) => Promise<void>;
  const hooks = new Map<string, Hook>();
  const messages: { sessionID: string; text: string }[] = [];
  let command!: (event: { sessionID: string; prompt: { text: string } }) => Promise<void>;
  const ctx = {
    command: {
      transform: async (register: (editor: { add(value: { execute: typeof command }): void }) => void) =>
        register({ add: value => { command = value.execute; } }),
    },
    tool: { transform: async () => {}, hook: async () => {} },
    storage: { get: async (key: string) => key === "session:root" ? { policy } : undefined, set: async () => {} },
    event: { async *subscribe() {} },
    provider: { get: async () => ({ data: { settings: {} } }) },
    model: { list: async () => ({ data: [] }) },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ model, parentID: parents[sessionID] }),
      context: async () => [],
      synthetic: async (message: typeof messages[number]) => { messages.push(message); },
      hook: async (name: string, handler: Hook, filter?: { providerID: string }) => {
        if (!filter || filter.providerID === model.providerID) hooks.set(name, handler);
      },
    },
  };
  const dispose = await openCodePlugin.setup(ctx as unknown as Parameters<typeof openCodePlugin.setup>[0]);
  const request = (sessionID: string) => hooks.get("context")!({ sessionID, model, messages: [] });
  const run = (text: string) => command({ sessionID: "root", prompt: { text } });
  try {
    await run("5h 80 semaine 40");
    assert.match(messages.at(-1)!.text, /1 % · seuil 80 %/);
    assert.equal(usage.mock.calls.length, 1);
    await run("reprise on");
    await request("root");
    await hooks.get("experimental.idle")!({ sessionID: "root", background: [] });
    await run("status");
    assert.match(messages.at(-1)!.text, /active pour cette session/);

    usage.mockResolvedValue({ fiveHour: 80, week: 2 });
    for (const id of ["grandchild", "sibling"]) await assert.rejects(request(id), /travail en pause/);
    await run("status");
    assert.match(messages.at(-1)!.text, /Sous-session grandchild · Reprise automatique en attente/);
    assert.match(messages.at(-1)!.text, /Sous-session sibling · Reprise automatique en attente/);
    assert.doesNotMatch(messages.at(-1)!.text, /Sous-session child ·/);
    await run("reprise off");
    await run("status");
    assert.match(messages.at(-1)!.text, /Reprise automatique désactivée/);
    assert.doesNotMatch(messages.at(-1)!.text, /en attente/);
  } finally {
    if (typeof dispose === "function") dispose();
    usage.mockRestore();
    account.mockRestore();
  }
});

test("a deferred submission keeps its pause and a 1% threshold can resume at zero", async () => {
  const resume = new Resume();
  const policy = { fiveHour: 1, margin: 5 };
  const check = { usage: { fiveHour: 1 }, account: "account", policy, model: "test" };
  resume.command("resumeOn", policy);
  resume.admit(resume.admissionKey);
  assert.equal(resume.hold(check, assess(check.usage, policy)), true);
  const key = resume.admissionKey;
  let tick: (() => Promise<void>) | undefined;
  let attempts = 0;
  resume.watch((_, callback) => { tick = callback; return () => {}; },
    async () => ({ ...check, usage: { fiveHour: 0 } }),
    async () => ++attempts === 1 ? "defer" : "sent", () => {});
  await tick!();
  assert.equal(resume.admissionKey, key);
  assert.ok(resume.pause);
  await tick!();
  assert.equal(attempts, 2);
  assert.equal(resume.pause, undefined);
  assert.equal(resume.phase, "running");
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

test("the same check retries timeouts and missing counters, never a guard refusal", async () => {
  for (const first of [async () => { throw Object.assign(new Error("timeout"), { killed: true }); },
    async () => ({}), async () => ({ fiveHour: 5 })]) {
    let calls = 0;
    const usage = await readQuota(async () => ++calls === 1 ? first() : { fiveHour: 0, week: 1 }, policy);
    assert.equal(calls, 2);
    assert.deepEqual(usage, { fiveHour: 0, week: 1 });
  }
  let calls = 0;
  await assert.rejects(readQuota(async () => { calls++; throw new GuardError("account"); }), GuardError);
  assert.equal(calls, 1);
});

test("a slow read keeps the whole time budget instead of being cut and started again", async () => {
  const start = Date.now();
  setSystemTime(start);
  const budgets: number[] = [];
  const slow = (ms: number) => async (timeoutMs: number) => {
    budgets.push(timeoutMs);
    setSystemTime(Date.now() + Math.min(ms, timeoutMs));
    if (ms > timeoutMs) throw new Error("still running");
    return { fiveHour: 1, week: 2 };
  };
  assert.deepEqual(await readQuota(slow(20_000), policy), { fiveHour: 1, week: 2 });
  assert.equal(causeOf(await readQuota(slow(60_000), policy).catch(error => error)), "délai dépassé");
  assert.deepEqual(budgets, [25_000, 25_000]);
  assert.equal(causeOf(await readQuota(async () => ({}), policy).catch(error => error)), "réseau ou serveur injoignable ?");
  assert.equal(causeOf(await readQuota(async () => { throw new Error("?"); }, policy).catch(error => error)), "réponse inattendue");
});

test("a partial response preserves valid backup counters and cannot hide a new block", async () => {
  const start = Date.now();
  setSystemTime(start);
  await withRecentFallback("partial", async () => ({ fiveHour: 1, week: 2 }));
  setSystemTime(start + 90_000);
  const partial = await withRecentFallback("partial", async () => ({ fiveHour: 81 }), 0, policy);
  assert.equal(partial.week, 2);
  assert.equal(partial.staleSeconds, 90);
  assert.match(assess(partial, policy).stop!, /81 %/);
  const other = await withRecentFallback("partial", async () => ({ fiveHour: 1, accountTag: "other" }), 0, policy);
  assert.equal(assess(other, policy).isMissing, true);
  setSystemTime(start + 300_000);
  await assert.rejects(withRecentFallback("partial", async () => { throw new Error("offline"); }));
});

test("counters expire separately and the cache cannot cross a reset or clock rollback", async () => {
  const now = Date.now();
  setSystemTime(now);
  const usage = { fiveHour: 3, week: 2, resetsAt: { fiveHour: now + 1000 },
    models: [{ name: "Sonnet", percent: 5, resetsAt: now + 500 }] };
  await withRecentFallback("reset", async () => usage);
  const offline = async () => { throw new Error("offline"); };
  setSystemTime(now + 500);
  const backup = await withRecentFallback("reset", offline, 0, policy);
  assert.equal(assess(backup, policy, "claude-sonnet").isMissing, true);
  assert.equal(assess(backup, policy, "claude-opus").stop, undefined);
  setSystemTime(now + 1000);
  await assert.rejects(withRecentFallback("reset", offline, 30_000, policy));
  assert.equal(assess(currentWindows(usage), policy).isMissing, true);
  assert.equal(assess(currentWindows(usage), { week: 80, margin: 5 }).isMissing, true);
  setSystemTime(now - 1);
  await assert.rejects(withRecentFallback("reset", offline, 30_000, policy));
});

test("a session with only a 5 h threshold preserves shared weekly readings without extending their life", async () => {
  const start = Date.now();
  setSystemTime(start);
  await withRecentFallback("shared", async () => ({ fiveHour: 1, week: 42 }));
  setSystemTime(start + 60_000);
  const mixed = await withRecentFallback("shared", async () => ({ fiveHour: 2 }), 0, { fiveHour: 80, margin: 5 });
  assert.equal(mixed.staleSeconds, 60);
  const offline = async () => { throw new Error("offline"); };
  const backup = await withRecentFallback("shared", offline, 0, policy);
  assert.match(assess(backup, policy).stop!, /semaine à 42 %/);
  assert.equal(backup.fiveHour, 2);
  setSystemTime(start + 300_000);
  await assert.rejects(withRecentFallback("shared", offline, 0, policy));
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
    "Jauge : quotas illisibles (délai dépassé), appel bloqué. Dernière lecture il y a 1 h 5 min (non utilisée), 5 h : 23 % (seuil 80 %), semaine : 10 % (seuil 40 %). Réessaie, ou tape /jauge off pour désactiver.");
  assert.equal(await usageStatus(async () => { throw failure; }, policy), [
    "Jauge active · quotas illisibles (délai dépassé), travail bloqué",
    "Dernière lecture il y a 1 h 5 min (non utilisée) :",
    "● 5 h      ███░░░░░░░   23 % · seuil 80 %",
    "● semaine  █░░░░░░░░░   10 % · seuil 40 %",
    "Resets · 5 h : inconnu · semaine : inconnu",
    `Relevé : ${localDateTime(start, localDateLocale)}`,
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
      { stdin: new Blob([input]), env: { ...process.env, PATH: directory, PLUGIN_DATA: directory } });
    return JSON.parse(await new Response(child.stdout).text());
  };
  const off = await send("jauge off");
  assert.equal(off.continue, false);
  assert.match(off.systemMessage, /seuils gardés : 80 % sur 5 h et 40 % sur la semaine \(jauge on/);
  assert.equal((await Bun.file(file).json()).policy, null);
  assert.match((await send("jauge on")).systemMessage, /quotas illisibles/);
  assert.deepEqual((await Bun.file(file).json()).policy, policy);
});

test("Codex retries a cold server in the same prompt and refreshes on activation", async () => {
  const executable = join(directory, "codex");
  const server = join(directory, "server.ts");
  const log = join(directory, "reads");
  await Bun.write(executable, `#!/bin/sh\nexec "${process.execPath}" --no-env-file --config=/dev/null "${server}"\n`);
  await chmod(executable, 0o700);
  await Bun.write(server, `
    import { createInterface } from "node:readline";
    import { appendFile } from "node:fs/promises";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (!id) continue;
      let result = {};
      if (method === "account/read") result = { account: { type: "chatgpt", email: "fixture@example.test" } };
      if (method === "account/rateLimits/read") {
        const path = ${JSON.stringify(log)};
        const ready = await Bun.file(path).exists();
        await appendFile(path, "read\\n");
        if (ready) result = { rateLimits: { limitId: "codex",
          primary: { windowDurationMins: 300, usedPercent: Number(process.env.USED) },
          secondary: { windowDurationMins: 10080, usedPercent: 1 } } };
      }
      console.log(JSON.stringify({ id, result }));
    }
  `);
  await Bun.write(join(directory, "session.json"), JSON.stringify({ policy }));
  const send = async (prompt: string, used: number) => {
    const input = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "session", prompt });
    const child = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", join(import.meta.dir, "jauge.ts"), "hook"], {
      stdin: new Blob([input]), stdout: "pipe",
      env: { ...process.env, PATH: directory, PLUGIN_DATA: directory, USED: String(used) },
    });
    const reply = await new Response(child.stdout).json();
    assert.equal(await child.exited, 0);
    return reply;
  };
  const first = await send("Continue", 5);
  assert.equal(first.decision, undefined);
  assert.match(first.hookSpecificOutput.additionalContext, /5 % · seuil 80 %/);
  assert.equal(await Bun.file(log).text(), "read\nread\n");
  const activation = await send("jauge 5h 80", 85);
  assert.match(activation.systemMessage, /85 % · seuil 80 %/);
  assert.equal((await send("Continue", 5)).decision, "block");
  assert.equal(await Bun.file(log).text(), "read\nread\nread\n");
});

test("Codex scopes recovery to each worker and reconciles an ambiguous queue start", async () => {
  const executable = join(directory, "codex");
  const mockHost = join(directory, "codex.ts");
  const clock = join(directory, "clock.ts");
  const submitted = join(directory, "submitted");
  const activityLog = join(directory, "queue-activity");
  const hookScript = join(import.meta.dir, "jauge.ts");
  await Bun.write(executable, `#!/bin/sh\nexec "${process.execPath}" --no-env-file --config=/dev/null "${mockHost}" "$@"\n`);
  await chmod(executable, 0o700);
  await Bun.write(mockHost, `
    import { appendFile } from "node:fs/promises";
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (!id) continue;
      const replies = {
        initialize: {},
        "thread/read": { thread: { id: params.threadId, sessionId: "root",
          parentThreadId: { child: "root", grandchild: "child" }[params.threadId] ?? null,
          modelProvider: "openai", canAcceptDirectInput: params.threadId !== "grandchild", status: { type: "idle" } } },
        "thread/queue/list": { data: [] },
        "account/read": { account: { type: "chatgpt", email: "fixture@example.test" }, workspaceRouting: { chatgptAccountId: "workspace" } },
        "account/rateLimits/read": { rateLimits: { limitId: "codex",
          primary: { windowDurationMins: 300, usedPercent: Number(process.env.USED) },
          secondary: { windowDurationMins: 10080, usedPercent: 0 } } },
        "thread/queue/add": { queuedSubmission: { id: "queued" } },
        "thread/queue/start": { turn: { id: "new-turn" } },
      };
      if (method === "thread/queue/add") {
        await appendFile(${JSON.stringify(activityLog)}, "add\\n");
        await Bun.write(${JSON.stringify(submitted)}, JSON.stringify(params));
        if (process.env.LOST_REPLY === "add") {
          const prompt = params.input[0].text;
          const hook = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", ${JSON.stringify(hookScript)}, "hook"], {
            stdin: new Blob([JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: params.threadId, prompt })]),
            stdout: "pipe",
          });
          const reply = await new Response(hook.stdout).json();
          if (await hook.exited !== 0 || reply.decision === "block") throw Error("The wake did not admit its continuation.");
          await appendFile(${JSON.stringify(activityLog)}, "wake\\n");
          process.exit(0);
        }
      }
      if (method === "thread/queue/start") {
        await appendFile(${JSON.stringify(activityLog)}, "start\\n");
        if (process.env.LOST_REPLY === "start") process.exit(0);
      }
      console.log(JSON.stringify({ id, result: replies[method] }));
    }
  `);
  await Bun.write(clock, `
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...args) => timer(callback, delay >= 60000 ? 1 : delay, ...args);
  `);
  const send = async (event: Record<string, unknown>, used = 0, lostReply = "") => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", "--preload", clock, hookScript, "hook"], {
      stdin: new Blob([JSON.stringify({ session_id: "root", ...event })]),
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, PLUGIN_DATA: directory, USED: String(used),
        CODEX_HOME: join(directory, String(used)), LOST_REPLY: lostReply },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    assert.equal(code, 0, stderr);
    return stdout ? JSON.parse(stdout) : undefined;
  };
  await Bun.write(join(directory, "root.json"), JSON.stringify({ policy }));
  const prompt = (text: string, session_id = "root") => send({ hook_event_name: "UserPromptSubmit", prompt: text, session_id });
  assert.match((await prompt("jauge 5h 80 semaine 40")).systemMessage, /0 % · seuil 80 %/);
  assert.match((await prompt("jauge reprise on")).systemMessage, /active pour cette session/);

  const worker = { session_id: "child", agent_id: "child", turn_id: "child-turn" };
  assert.equal((await send({ ...worker, hook_event_name: "PreToolUse" }, 80)).decision, "block");
  await send({ ...worker, hook_event_name: "SubagentStop", last_assistant_message: "Tâche terminée sans cet outil." });
  assert.equal(await Bun.file(submitted).exists(), false);
  worker.turn_id = "child-next-turn";
  await send({ ...worker, hook_event_name: "PreToolUse" }, 80);
  await prompt("Un nouveau message dans la session principale.");
  await send({ ...worker, hook_event_name: "SubagentStop", last_assistant_message: "Travail inachevé.\n[JAUGE: TRAVAIL RESTANT]" });
  let queued = await Bun.file(submitted).json();
  assert.equal(queued.threadId, "child");
  assert.match(queued.input[0].text, /historique de la session/);
  assert.equal((await prompt(queued.input[0].text, "child")).decision, undefined);
  assert.equal((await prompt(queued.input[0].text, "child")).decision, "block");

  const nested = { session_id: "grandchild", agent_id: "grandchild", turn_id: "nested-turn" };
  await send({ ...nested, hook_event_name: "PreToolUse" }, 80);
  const stop = { hook_event_name: "SubagentStop", last_assistant_message: "[JAUGE: TRAVAIL RESTANT]" };
  await send({ ...nested, ...stop }, 0, "start");
  queued = await Bun.file(submitted).json();
  assert.equal(queued.threadId, "child");
  assert.match(queued.input[0].text, /sous-agent grandchild/);
  assert.equal(await Bun.file(activityLog).text(), "add\nstart\nadd\nstart\n");

  worker.turn_id = "child-wake-turn";
  await send({ ...worker, hook_event_name: "PreToolUse" }, 80);
  await send({ ...worker, ...stop }, 0, "add");
  assert.equal(await Bun.file(activityLog).text(), "add\nstart\nadd\nstart\nadd\nwake\n");

  await prompt("jauge reprise off");
  assert.equal((await prompt(queued.input[0].text, "child")).decision, "block");
});
