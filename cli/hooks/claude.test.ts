import { expect, mock, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";
import type { On, SessionRateLimit } from "claude-code";

const policy = { fiveHour: 80, week: 40, margin: 5 };
const old = { readAt: Date.now() - 15 * 3_600_000, usage: { fiveHour: 13, week: 67 } };

function result(percent: number) {
  const limits = [{ kind: "session", percent }, { kind: "weekly_all", percent: 1 }];
  const stdout = [
    { type: "assistant", usage_report: { rate_limits: { limits } } },
    { type: "result", subtype: "success", num_turns: 0, total_cost_usd: 0 },
  ].map(row => JSON.stringify(row)).join("\n");
  return { value: { exitCode: 0, stdout, stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
}

function measured(rateLimits: SessionRateLimit[] = []) {
  return { value: { rateLimits, startedAt: Date.now(), context: { window: 200000 } } };
}

function session(on: On, report = old) {
  mock.store(on, { "session:test": { policy }, report });
  on("clock.now", () => ({ value: Date.now() }));
  on("session.id", () => ({ value: "test" }));
  on("turn.step", async function* ($, e) {
    return { turnId: e.turnId, index: e.index, answer: "ok", toolUses: [], stopReason: "end_turn", usage: null };
  });
}

async function firstStep($: Engine) {
  const stream = $.turn.step({ turnId: "t", index: 0, model: "claude-test", messageCount: 1 });
  let step = await stream.next();
  while (!step.done) step = await stream.next();
  return step.value.answer;
}

test("the first step after restart retries /usage without replaying the prompt", async ($, on) => {
  session(on);
  on("session.usage", () => measured());
  let calls = 0;
  on("process.run", () => ++calls === 1 ? { deny: "timeout" } : result(5));
  expect(await firstStep($)).toBe("ok");
  expect(calls).toBe(2);
});

test("a fresh reading at the threshold blocks the very first step", async ($, on) => {
  session(on);
  on("session.usage", () => ({ deny: "starting" }));
  on("process.run", () => result(81));
  expect(await firstStep($)).toContain("5 h à 81 %");
});

test("a failed refresh checks session counters again before rejecting a prompt", async ($, on) => {
  session(on);
  let calls = 0;
  const live = [{ kind: "five_hour", percentUsed: 5 }, { kind: "seven_day", percentUsed: 1 }];
  on("session.usage", () => measured(++calls === 1 ? [] : live));
  on("process.run", () => ({ deny: "timeout" }));
  expect(await firstStep($)).toBe("ok");
  expect(calls).toBe(2);
});

test("a persistent outage cannot admit work using yesterday's reading", async ($, on) => {
  session(on);
  on("session.usage", () => measured());
  on("process.run", () => ({ deny: "timeout" }));
  expect(await firstStep($)).toContain("non utilisée");
});

test("setting thresholds bypasses even a warm cache", async ($, on) => {
  session(on, { ...old, readAt: Date.now() });
  on("env.get", () => ({ value: undefined }));
  on("env.set", () => ({ value: {} }));
  on("session.usage", () => measured());
  on("process.run", () => result(22));
  const status = await $.command.run({ command: "jauge", args: "5h 90 semaine 80",
    origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 80 } });
  expect(status.text).toContain("22 %");
  expect(status.text).toContain("seuil 90 %");
});
