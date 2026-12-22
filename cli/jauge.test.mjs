import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assess, GuardError, withRecentFallback } from "./limits.mjs";
import { commandPolicy } from "./policy.mjs";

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
  assert.match(assess({ fiveHour: 75, week: 10 }, policy).warning, /5 h à 75 %/);
  assert.match(assess({ fiveHour: 80, week: 10 }, policy).stop, /5 h à 80 %/);
  assert.match(assess({ fiveHour: 10, week: 40 }, policy).stop, /semaine à 40 %/);
});

test("assess stops on a missing requested counter", () => {
  assert.match(assess({ fiveHour: undefined, week: 10 }, policy).stop, /indisponible/);
});

test("assess watches an unset weekly counter at 95 %", () => {
  const fiveHourOnly = { fiveHour: 80, margin: 5 };
  assert.deepEqual(assess({ fiveHour: 10 }, fiveHourOnly), {});
  assert.match(assess({ fiveHour: 10, week: 95 }, fiveHourOnly).stop, /semaine/);
});

test("assess includes Claude model-specific weekly counters", () => {
  assert.match(assess({ fiveHour: 10, week: 10, scoped: [41] }, policy).stop, /spécifique/);
});

test("a failed read uses a recent reading, then blocks", async t => {
  const previous = process.env.XDG_CACHE_HOME;
  const directory = await mkdtemp(join(tmpdir(), "jauge-"));
  process.env.XDG_CACHE_HOME = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
    await rm(directory, { recursive: true });
  });
  const fail = async () => { throw new Error("offline"); };
  await assert.rejects(withRecentFallback("claude", fail), /offline/);
  await withRecentFallback("claude", async () => ({ fiveHour: 10, week: 10 }));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  const stale = await withRecentFallback("claude", fail);
  assert.ok(stale.staleSeconds >= 59);
  assert.match(assess(stale, policy).notice, /dernière lecture/);
  assert.match(assess({ ...stale, fiveHour: 80 }, policy).stop, /80 %/);
  await assert.rejects(withRecentFallback("other", fail), /offline/);
  await assert.rejects(withRecentFallback("claude", async () => { throw new GuardError("compte"); }), /compte/);
  t.mock.timers.tick(5 * 60_000);
  await assert.rejects(withRecentFallback("claude", fail), /offline/);
});
