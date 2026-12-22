import { afterEach, beforeEach, setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexEvents, codexOptions, codexProblem } from "./codex.ts";
import { GuardError, withRecentFallback } from "./limits.ts";
import { commandPolicy } from "./policy.ts";
import { assess, parseClaudeUsage } from "./usage.ts";

const policy = { fiveHour: 80, week: 40, margin: 5 };

test("commandPolicy sets, reads and clears thresholds", () => {
  assert.deepEqual(commandPolicy("80 40", null).policy, policy);
  assert.deepEqual(commandPolicy("80", null).policy, { fiveHour: 80, week: undefined, margin: 5 });
  assert.equal(commandPolicy("status", policy).policy, policy);
  assert.equal(commandPolicy("off", policy).policy, null);
});

test("commandPolicy keeps the current thresholds on invalid input", () => {
  for (const args of ["0", "101", "abc", "80 40 20"]) {
    assert.equal(commandPolicy(args, policy).policy, policy);
  }
});

test("assess allows, warns, then stops", () => {
  assert.deepEqual(assess({ fiveHour: 74, week: 10 }, policy), {});
  assert.match(assess({ fiveHour: 75, week: 10 }, policy).warning ?? "", /5 h à 75 %/);
  assert.match(assess({ fiveHour: 80, week: 10 }, policy).stop ?? "", /5 h à 80 %/);
  assert.match(assess({ fiveHour: 10, week: 40 }, policy).stop ?? "", /semaine à 40 %/);
});

test("assess stops on a missing requested counter", () => {
  assert.match(assess({ fiveHour: undefined, week: 10 }, policy).stop ?? "", /indisponible/);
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

test("codexOptions keeps configuration options and refuses unmonitored modes", () => {
  assert.deepEqual(
    codexOptions(["exec", "-c", "model=\"x\"", "--config=a=1", "-cb=2", "--enable", "memories", "--", "--oss"]),
    ["-c", "model=\"x\"", "--config", "a=1", "-c", "b=2", "--enable", "memories"]);
  for (const args of [["--oss"], ["--remote=ws://x"], ["-p", "work"], ["--profile=work"], ["--ignore-user-config"],
    ["-c", "hooks.PreToolUse=[]"], ["-cmodel_provider=x"], ["--config=features.hooks=false"], ["--disable", "hooks"],
    ["--disable=hooks"], ["--enable", "goals"]]) {
    assert.throws(() => codexOptions(args), /surveillance de Codex impossible/, args.join(" "));
  }
});

test("codexProblem requires loaded and approved hooks", () => {
  const hooks = (trustStatus: string) => codexEvents.map(event => (
    { eventName: event[0]!.toLowerCase() + event.slice(1), command: "jauge", enabled: true, trustStatus }));
  assert.deepEqual(codexProblem({ hooks: hooks("trusted") }, "jauge", ["exec"]), {});
  assert.ok(codexProblem({ hooks: hooks("untrusted") }, "jauge", []).notice);
  assert.ok(codexProblem({ hooks: hooks("modified") }, "jauge", ["exec", "hi"]).refusal);
  assert.ok(codexProblem({ hooks: hooks("trusted").slice(1) }, "jauge", []).refusal);
  assert.ok(codexProblem({ provider: "ollama", hooks: hooks("trusted") }, "jauge", []).refusal);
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
