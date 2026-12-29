// Tests for the session's credit limit in backend/sdk-backend.mjs on the double: the limit the handle tracks and sets
// (options.update), what it says when the session is over it (`limitReached`), and the scripted runtime's refusals,
// which are worded as the probe measured them (docs/superpowers/specs/2026-12-21-credit-limit-design.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { created, record, scenarioFile, setup as setupWith, sleep, spyRpc, textOf, until } from "./sdk-backend-helper.mjs";

// The prompts by their text: "big" answers and then uses 47.26 credits (the call that crosses a limit of 30);
// "elsewhere" is a change of the limit the app did not make
const PROMPTS = `(text, n) => {
  const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
  if (text === "elsewhere") return [{ e: { type: "session.session_limits_changed", data: { sessionLimits: { maxAiCredits: 80 } } } }];
  if (text === "calls") return [{ e: { type: "assistant.usage", data: { model: "m" } } }, { e: { type: "assistant.usage", agentId: "sub", data: { model: "m" } } }, chunk("Counted."), { end: "end_turn" }];
  if (text === "half") return [chunk("Halfway."), { credits: 18.92 }, { end: "end_turn" }];
  if (text === "big") return [chunk("Done."), { credits: 47.26 }, { checkpoint: { ttlMs: 60000, model: "m" } }, { end: "end_turn" }];
  return [chunk("Answer to " + text + "."), { end: "end_turn" }];
}`;
const SCENARIO = scenarioFile(`{ prompts: ${PROMPTS} }`);
const NO_LIMITS = scenarioFile(`{ noLimits: true, prompts: ${PROMPTS} }`);
const setup = (t, options) => setupWith(t, { scenario: SCENARIO, ...options });
const say = (text) => [{ type: "text", text }];

/** The `creditLimit` and `limitReached` events of a handle, as they come. */
function limits(handle) {
  const told = [];
  const reached = [];
  handle.on("creditLimit", (p) => told.push(p));
  handle.on("limitReached", (p) => reached.push(p));
  return { told, reached };
}

test("a limit set on a session is tracked and told once; null removes it", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  const { told } = limits(handle);
  assert.equal(handle.creditLimit, null);
  assert.deepEqual(await handle.setCreditLimit(50), { limit: 50 });
  assert.equal(handle.creditLimit, 50);
  assert.deepEqual(await handle.setCreditLimit(null), { limit: null });
  assert.equal(handle.creditLimit, null);
  await sleep(50); // the runtime's own events of the two changes are in
  assert.deepEqual(told, [{ limit: 50 }, { limit: null }]);
});

test("a limit changed elsewhere (the CLI's /limit) is tracked and told", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  const { told } = limits(handle);
  await handle.prompt(say("elsewhere"));
  assert.equal(handle.creditLimit, 80);
  assert.deepEqual(told, [{ limit: 80 }]);
});

test("a refusal keeps the tracked limit", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  await handle.setCreditLimit(50);
  const { told } = limits(handle);
  await assert.rejects(handle.setCreditLimit(10), /Minimum session limit is 30 AI credits\./);
  assert.equal(handle.creditLimit, 50);
  await handle.prompt(say("big"));
  await assert.rejects(handle.setCreditLimit(40), /already used 47\.26 AI credits\. The session limit must be above 47\.26\./);
  assert.equal(handle.creditLimit, 50);
  assert.deepEqual(told, []);
});

test("each counted model call is told, also a sub-agent's, so main reads the credits again", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  let told = 0;
  handle.on("usage", () => told++);
  await handle.prompt(say("calls"));
  assert.equal(told, 2);
});

test("usageMetrics: the runtime's figures, also after a reopen; null once the handle is closed", async (t) => {
  const s = await setup(t);
  const params = s.params();
  const handle = await s.backend.createSession(params);
  await handle.start();
  await handle.prompt(say("big"));
  assert.equal((await handle.usageMetrics()).totalNanoAiu, 47.26e9);
  const { sessionId } = handle;
  await handle.close();
  assert.equal(await handle.usageMetrics(), null);
  const reopened = await s.backend.openSession({ ...params, sessionId });
  await reopened.start();
  assert.equal((await reopened.usageMetrics()).totalNanoAiu, 47.26e9);
});

test("a runtime without limits: the set fails and the session goes on", async (t) => {
  const s = await setup(t, { scenario: NO_LIMITS });
  const { handle } = await created(t, s);
  await assert.rejects(handle.setCreditLimit(50), /Unhandled method/);
  assert.equal(handle.creditLimit, null);
  assert.equal(await handle.prompt(say("hi")), "end_turn");
});

test("a stored session opens with its limit", async (t) => {
  const s = await setup(t);
  const params = s.params();
  const handle = await s.backend.createSession(params);
  await handle.start();
  await handle.setCreditLimit(50);
  await handle.prompt(say("hi"));
  const { sessionId } = handle;
  await handle.close();
  const reopened = await s.backend.openSession({ ...params, sessionId });
  const { told } = limits(reopened);
  await reopened.start();
  await until(() => reopened.creditLimit === 50, 5000, "the limit of the resume");
  assert.deepEqual(told, [{ limit: 50 }]);
});

test("the limit crossed by a finished answer: told before the prompt settles, then with the credits used", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  await handle.setCreditLimit(30);
  const { reached } = limits(handle);
  const atSettle = await handle.prompt(say("big")).then((stop) => ({ stop, first: reached[0] }));
  assert.deepEqual(atSettle, { stop: "end_turn", first: { kind: "finished", limit: 30, used: null } });
  await until(() => reached.length === 2, 5000, "the credits used");
  assert.deepEqual(reached[1], { kind: "finished", limit: 30, used: 47.26 });
  // the double's usage checkpoint has the same figure, for what reads it from the history
  assert.equal(s.w.raw.find((e) => e.type === "session.usage_checkpoint").data.totalNanoAiu, 47.26e9);
});

test("a report of the credits used is shown and is not the limit reached", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  await handle.setCreditLimit(30);
  const { reached } = limits(handle);
  assert.equal(await handle.prompt(say("half")), "end_turn");
  assert.equal(textOf(rec.updates()), "Halfway.Info: Session limits: 18.92/30 AI credits used.");
  await sleep(50); // the figures of a wrong word would be in
  assert.deepEqual(reached, []);
});

test("a blocked turn has no reply and is told as cut", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  await handle.setCreditLimit(30);
  const { reached } = limits(handle);
  await handle.prompt(say("big"));
  await until(() => reached.length === 2, 5000, "the first turn's figures");
  const before = textOf(rec.updates());
  assert.equal(await handle.prompt(say("more")), "end_turn");
  assert.equal(textOf(rec.updates()), before);
  await until(() => reached.length === 4, 5000, "the blocked turn's figures");
  assert.deepEqual(reached[2], { kind: "cut", limit: 30, used: null });
  assert.deepEqual(reached[3], { kind: "cut", limit: 30, used: 47.26 });
  // the blocked turn used up no scenario entry: raised, the next prompt plays the one after the first
  await handle.setCreditLimit(100);
  await handle.prompt(say("again"));
  assert.ok(textOf(rec.updates()).endsWith("Answer to again."));
});

test("credits that cannot be read: only the first word comes, and nothing fails", async (t) => {
  const calls = [];
  const s = await setup(t, { wrap: { raw: [], session: { rpc: spyRpc(calls, { "usage.getMetrics": () => Promise.reject(new Error("no metrics")) }) } } });
  const { handle } = await created(t, s);
  await handle.setCreditLimit(30);
  const { reached } = limits(handle);
  assert.equal(await handle.prompt(say("big")), "end_turn");
  await until(() => calls.some(([path]) => path === "usage.getMetrics"), 5000, "the read");
  await sleep(50);
  assert.deepEqual(reached, [{ kind: "finished", limit: 30, used: null }]);
});

test("credits read after the limit changed are not told", async (t) => {
  let answer;
  const late = new Promise((r) => (answer = r));
  const s = await setup(t, { wrap: { raw: [], session: { rpc: spyRpc([], { "usage.getMetrics": () => late }) } } });
  const { handle } = await created(t, s);
  await handle.setCreditLimit(30);
  const { reached } = limits(handle);
  await handle.prompt(say("big"));
  await handle.setCreditLimit(100);
  answer({ totalNanoAiu: 47.26e9, modelMetrics: {} });
  await sleep(20);
  assert.deepEqual(reached, [{ kind: "finished", limit: 30, used: null }]);
});

for (const [name, metrics] of [
  ["no total", { totalNanoAiu: null, modelMetrics: {} }],
  ["a total that is only a part", { totalNanoAiu: 12e9, aiCreditsStatus: "partial", modelMetrics: {} }],
]) {
  test(`credits used with ${name} are not told`, async (t) => {
    const calls = [];
    const s = await setup(t, { wrap: { raw: [], session: { rpc: spyRpc(calls, { "usage.getMetrics": () => Promise.resolve(metrics) }) } } });
    const { handle } = await created(t, s);
    await handle.setCreditLimit(30);
    const { reached } = limits(handle);
    await handle.prompt(say("big"));
    await until(() => calls.some(([path]) => path === "usage.getMetrics"), 5000, "the read");
    await sleep(20);
    assert.deepEqual(reached, [{ kind: "finished", limit: 30, used: null }]);
  });
}

test("credits used with a complete total are told", async (t) => {
  const metrics = { totalNanoAiu: 47.26e9, aiCreditsStatus: "complete", modelMetrics: {} };
  const s = await setup(t, { wrap: { raw: [], session: { rpc: spyRpc([], { "usage.getMetrics": () => Promise.resolve(metrics) }) } } });
  const { handle } = await created(t, s);
  await handle.setCreditLimit(30);
  const { reached } = limits(handle);
  await handle.prompt(say("big"));
  await until(() => reached.length === 2, 5000, "the credits used");
  assert.deepEqual(reached[1], { kind: "finished", limit: 30, used: 47.26 });
});

test("credits read late for an older word are not told after a newer one", async (t) => {
  const answers = [];
  const read = () => new Promise((r) => answers.push(r));
  const s = await setup(t, { wrap: { raw: [], session: { rpc: spyRpc([], { "usage.getMetrics": read }) } } });
  const { handle } = await created(t, s);
  await handle.setCreditLimit(30);
  const { reached } = limits(handle);
  await handle.prompt(say("big"));
  await handle.prompt(say("more"));
  await until(() => answers.length === 2, 5000, "both reads");
  answers[1]({ totalNanoAiu: 47.26e9, modelMetrics: {} });
  await until(() => reached.length === 3, 5000, "the newer word's figure");
  answers[0]({ totalNanoAiu: 40e9, modelMetrics: {} });
  await sleep(20);
  assert.deepEqual(reached, [
    { kind: "finished", limit: 30, used: null },
    { kind: "cut", limit: 30, used: null },
    { kind: "cut", limit: 30, used: 47.26 },
  ]);
});

test("a compaction over the limit is refused and told", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  await handle.setCreditLimit(30);
  const { reached } = limits(handle);
  await handle.prompt(say("big"));
  await until(() => reached.length === 2, 5000, "the turn's figures");
  reached.length = 0;
  await assert.rejects(handle.compact(""), /Session limit reached/);
  assert.deepEqual(reached[0], { kind: "finished", limit: 30, used: null });
});

test("a limit set before the first turn survives a close and reopen", async (t) => {
  const s = await setup(t);
  const params = s.params();
  const handle = await s.backend.createSession(params);
  await handle.start();
  await handle.setCreditLimit(50);
  const { sessionId } = handle;
  await handle.close();
  const again = await s.backend.openSession({ ...params, sessionId });
  const rec = record(again);
  const { told } = limits(again);
  await again.start();
  assert.equal(again.creditLimit, 50);
  assert.deepEqual(told, [{ limit: 50 }]);
  assert.deepEqual(rec.of("notice"), []);
});

test("a limit that cannot be set again after a reopen is a notice", async (t) => {
  let refuse = false;
  const s = await setup(t, {
    wrap: { raw: [], session: { rpc: spyRpc([], { "options.update": (p, original) => (refuse && p.execution ? Promise.reject(new Error("nope")) : original(p)) }) } },
  });
  const params = s.params();
  const handle = await s.backend.createSession(params);
  await handle.start();
  await handle.setCreditLimit(50);
  const { sessionId } = handle;
  await handle.close();
  refuse = true;
  const again = await s.backend.openSession({ ...params, sessionId });
  const rec = record(again);
  await again.start();
  assert.equal(again.creditLimit, null);
  assert.deepEqual(rec.of("notice"), [{ text: "Copilot did not set the credit limit of 50 AI credits again after the restart: nope" }]);
});

test("a limit cleared after it could not be set again is not carried to the next reopen", async (t) => {
  let refuse = false;
  const s = await setup(t, {
    wrap: { raw: [], session: { rpc: spyRpc([], { "options.update": (p, original) => (refuse && p.execution ? Promise.reject(new Error("nope")) : original(p)) }) } },
  });
  const params = s.params();
  const handle = await s.backend.createSession(params);
  await handle.start();
  await handle.setCreditLimit(50);
  const { sessionId } = handle;
  await handle.close();
  refuse = true;
  const again = await s.backend.openSession({ ...params, sessionId });
  await again.start();
  refuse = false;
  await again.setCreditLimit(null);
  await again.close();
  const last = await s.backend.openSession({ ...params, sessionId });
  await last.start();
  assert.equal(last.creditLimit, null);
});
