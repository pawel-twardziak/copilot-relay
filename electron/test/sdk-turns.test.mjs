// The turn rules of the SDK backend (backend/sdk-turns.mjs; docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// section 3.5): when each prompt settles and how. The fixtures are played event by event with the send() calls
// placed where the probe made them (scripts/sdk-probe/scenarios-*.mjs); the rules are then tested one by one with
// short event lists written by hand.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTurns } from "../backend/sdk-turns.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const load = (name) =>
  fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

/** The id of the root user message whose text starts with `text`. */
function userId(events, text) {
  const e = events.find((x) => x.type === "user.message" && !x.agentId && x.data.content.startsWith(text));
  assert.ok(e, `no user message "${text}"`);
  return e.data.messageId;
}

const show = (outcome) => (outcome.error ? { error: outcome.error.message } : { result: outcome.result });

/** A turns object that records what it reports, with the step at which it happened. */
function recorder() {
  const log = { settled: new Map(), notices: [], busy: [], step: null, twice: [] };
  const names = new Map();
  const turns = createTurns({
    onSettle: (p, outcome) => {
      const name = names.get(p) ?? p.messageId;
      if (log.settled.has(name)) log.twice.push(name);
      log.settled.set(name, { at: log.step, ...show(outcome) });
    },
    onNotice: (text) => log.notices.push({ at: log.step, text }),
    onBusy: (busy) => log.busy.push([log.step, busy]),
  });
  return { turns, log, names };
}

/**
 * Plays a fixture. `prompts`: `{ name, id, at, answerAt = at }`: the prompt's send() starts before event `at` and
 * answers with `id` before event `answerAt` (send() of the probe answered at once, so both are one point unless a
 * test moves the answer).
 */
function playFixture(events, prompts) {
  const { turns, log, names } = recorder();
  const tokens = {};
  const settledAt = (name) => log.settled.get(name);
  for (let i = 0; i <= events.length; i++) {
    log.step = i;
    for (const p of prompts) {
      if (p.at === i) {
        tokens[p.name] = turns.sending();
        names.set(tokens[p.name], p.name);
      }
      if ((p.answerAt ?? p.at) === i) turns.sent(tokens[p.name], p.id);
    }
    if (i < events.length) turns.event(events[i]);
  }
  assert.deepEqual(log.twice, [], "a prompt settled twice");
  return { turns, log, tokens, settledAt };
}

describe("fixtures", () => {
  test("turn: one prompt settles end_turn at its assistant.idle", () => {
    const events = load("turn");
    const A = userId(events, "Reply with exactly: PROBE-OK");
    // the probe's send() is the pending_messages.modified at 2
    const { log, turns } = playFixture(events, [{ name: "A", id: A, at: 2 }]);
    assert.equal(events[50].type, "assistant.idle");
    assert.deepEqual(Object.fromEntries(log.settled), { A: { at: 50, result: "end_turn" } });
    assert.deepEqual(log.busy, [], "a turn the app sent is never busy");
    assert.deepEqual(log.notices, []);
    assert.equal(turns.inFlight, 0);
  });

  test("turn: the answer of send() arrives after the user.message and after turn events", () => {
    const events = load("turn");
    const A = userId(events, "Reply with exactly: PROBE-OK");
    // answered after assistant.turn_start (22), so the turn started before the backend knew its id
    const { log } = playFixture(events, [{ name: "A", id: A, at: 2, answerAt: 25 }]);
    assert.deepEqual(log.settled.get("A"), { at: 50, result: "end_turn" });
    assert.deepEqual(log.busy, [], "the turn was the app's: not busy, also before the id was known");
  });

  test("turn: the answer of send() arrives after the whole turn: the prompt settles at the answer", () => {
    const events = load("turn");
    const A = userId(events, "Reply with exactly: PROBE-OK");
    const { log } = playFixture(events, [{ name: "A", id: A, at: 2, answerAt: 52 }]);
    assert.deepEqual(log.settled.get("A"), { at: 52, result: "end_turn" });
  });

  test("abort: Stop settles the first prompt cancelled at its idle; the next prompt ends normally", () => {
    const events = load("abort");
    const A = userId(events, "Write the numbers from 1 to 250");
    const B = userId(events, "Reply with exactly: AFTER-ABORT");
    // B is sent after A's idle (the probe waits for idle before its next turn); the pending_messages.modified at 66
    const { log } = playFixture(events, [
      { name: "A", id: A, at: 2 },
      { name: "B", id: B, at: 66 },
    ]);
    assert.equal(events[44].type, "abort");
    assert.equal(events[64].type, "assistant.idle");
    assert.deepEqual(Object.fromEntries(log.settled), {
      A: { at: 64, result: "cancelled" },
      B: { at: 99, result: "end_turn" },
    });
    assert.deepEqual(log.busy, []);
  });

  test("interrupt-queued: the interrupted prompt settles cancelled at the queued prompt's user.message", () => {
    const events = load("interrupt-queued");
    const A = userId(events, "Write the numbers from 1 to 250");
    const B = userId(events, "Reply with exactly: NEXT-TURN");
    const { turns, tokens, log } = playFixture(events.slice(0, 34), [
      { name: "A", id: A, at: 2 },
      { name: "B", id: B, at: 34 },
    ]);
    // the backend's mid-turn rule (section 4.2): B was sent while A ran, and A still runs when send() answered
    assert.equal(tokens.B.midTurn, true);
    assert.equal(turns.canInterrupt(tokens.B), true);
    assert.equal(log.settled.size, 0);

    const full = playFixture(events, [
      { name: "A", id: A, at: 2 },
      { name: "B", id: B, at: 34 },
    ]);
    assert.equal(events[62].type, "abort");
    assert.equal(events[62].data.reason, "user_abort");
    assert.equal(events[67].type, "user.message");
    assert.deepEqual(Object.fromEntries(full.log.settled), {
      A: { at: 67, result: "cancelled" },
      B: { at: 94, result: "end_turn" },
    });
    assert.deepEqual(full.log.busy, []);
  });

  test("queue: queued prompts run one after another without idles; each settles at the next one's user.message", () => {
    const events = load("queue");
    const A = userId(events, "Write the numbers from 1 to 250");
    const S = userId(events, "Stop counting now");
    const Q1 = userId(events, "Reply with exactly: QUEUED-ONE");
    // the probe: A; Q1 and Q2 enqueued (43, 44); Q2 withdrawn (45); S sent with "immediate" (46), delivered queued
    const { log } = playFixture(events, [
      { name: "A", id: A, at: 2 },
      { name: "Q1", id: Q1, at: 43 },
      { name: "Q2", id: "q2-withdrawn", at: 44 },
      { name: "S", id: S, at: 46 },
    ]);
    assert.deepEqual(Object.fromEntries(log.settled), {
      A: { at: 202, result: "end_turn" },
      S: { at: 231, result: "end_turn" },
      Q1: { at: 259, result: "end_turn" },
      // the parity backend never withdraws a message; were one lost, session.idle would resolve it end_turn
      Q2: { at: 260, result: "end_turn" },
    });
    assert.deepEqual(log.busy, []);
  });

  test("steering-immediate: the steering prompt joins the running one; then a turn nobody sent is busy", () => {
    const events = load("steering-immediate");
    const A = userId(events, "Run these three shell commands");
    const S = userId(events, "Additional instruction");
    // S was sent after the first tool.execution_start (41): the pending_messages.modified at 43
    const { log, tokens } = playFixture(events, [
      { name: "A", id: A, at: 2 },
      { name: "S", id: S, at: 43 },
    ]);
    assert.equal(tokens.S.midTurn, true);
    assert.equal(events[60].data.delivery, "steering");
    assert.equal(events[89].type, "assistant.idle");
    assert.deepEqual(Object.fromEntries(log.settled), {
      A: { at: 89, result: "end_turn" },
      S: { at: 89, result: "end_turn" },
    });
    // the background shell's notification starts a turn at 104 that nobody sent; it ends at the idle at 189
    assert.equal(events[98].type, "system.notification");
    assert.equal(events[104].type, "assistant.turn_start");
    assert.deepEqual(log.busy, [
      [104, true],
      [189, false],
    ]);
  });

  test("steering-immediate: a prompt sent during the turn nobody sent waits, and is not interrupting", () => {
    const events = load("steering-immediate");
    const A = userId(events, "Run these three shell commands");
    const S = userId(events, "Additional instruction");
    const { log, tokens, turns } = playFixture(events.slice(0, 110), [
      { name: "A", id: A, at: 2 },
      { name: "S", id: S, at: 43 },
      { name: "C", id: "c-during-busy", at: 108 },
    ]);
    assert.equal(turns.busy, true);
    assert.equal(tokens.C.midTurn, false, "nothing of the backend runs: a plain send()");
    assert.equal(turns.canInterrupt(tokens.C), false);
    assert.equal(tokens.C.state, "waiting");
    assert.equal(log.settled.has("C"), false);
  });

  test("permission-abort: Stop with an open permission request settles cancelled; the next prompt ends normally", () => {
    const events = load("permission-abort");
    const A = userId(events, "Run this exact shell command");
    const B = userId(events, "Reply with exactly: AFTER-PERM-ABORT");
    const { log } = playFixture(events, [
      { name: "A", id: A, at: 2 },
      { name: "B", id: B, at: 58 },
    ]);
    assert.equal(events[45].type, "abort");
    assert.deepEqual(Object.fromEntries(log.settled), {
      A: { at: 55, result: "cancelled" },
      B: { at: 92, result: "end_turn" },
    });
  });

  test("error: a prompt that cannot start rejects with the error, at session.idle", () => {
    const events = load("error");
    const A = events.find((e) => e.type === "session.error").data.originatingMessageId;
    // the probe's send() came after the switchTo (model_change at 2): the pending_messages.modified at 3
    const { log } = playFixture(events, [{ name: "A", id: A, at: 3 }]);
    assert.equal(events[11].type, "session.error");
    assert.equal(events[12].type, "assistant.idle");
    // the prompt never became a user.message, so it never ran: the assistant.idle at 12 has nobody to settle and
    // the session.idle at 13 does it (see "questionable results" for a session that has background work)
    assert.deepEqual(Object.fromEntries(log.settled), {
      A: { at: 13, error: 'Execution failed: Model "sdk-probe-no-such-model" is not available.' },
    });
    assert.deepEqual(log.notices, []);
  });

  test("error: the error arrives before send() answers", () => {
    const events = load("error");
    const A = events.find((e) => e.type === "session.error").data.originatingMessageId;
    const { log } = playFixture(events, [{ name: "A", id: A, at: 3, answerAt: 12 }]);
    assert.deepEqual(log.settled.get("A"), { at: 13, error: 'Execution failed: Model "sdk-probe-no-such-model" is not available.' });
    assert.deepEqual(log.notices, []);
  });

  test("subagents-failed: a sub-agent's user.message and session.error settle nothing", () => {
    const events = load("subagents-failed");
    const A = userId(events, "");
    const { log } = playFixture(events, [{ name: "A", id: A, at: 2 }]);
    assert.ok(events[59].agentId && events[59].type === "session.error");
    assert.ok(events[48].agentId && events[48].type === "user.message");
    assert.deepEqual(Object.fromEntries(log.settled), { A: { at: 336, result: "end_turn" } });
    assert.deepEqual(log.notices, [], "a sub-agent's error is not the session's");
    assert.deepEqual(log.busy, []);
  });

  test("subagents-background: the main turn with a background sub-agent settles at its own idle", () => {
    const events = load("subagents-background");
    const A = userId(events, "");
    const { log } = playFixture(events, [{ name: "A", id: A, at: 2 }]);
    assert.deepEqual(Object.fromEntries(log.settled), { A: { at: 129, result: "end_turn" } });
    assert.deepEqual(log.busy, []);
  });
});

// Hand-written events.
const um = (id, delivery = "idle", extra = {}) => ({ type: "user.message", data: { messageId: id, content: "text", delivery, ...extra } });
const turnStart = () => ({ type: "assistant.turn_start", data: { turnId: "0" } });
const message = () => ({ type: "assistant.message", data: { messageId: "m", content: "text" } });
const idle = (aborted) => ({ type: "assistant.idle", data: aborted ? { aborted: true } : {} });
const sessionIdle = (aborted) => ({ type: "session.idle", data: aborted ? { aborted: true, mode: "interactive" } : { mode: "interactive" } });
const abort = (reason = "user_initiated") => ({ type: "abort", data: { reason } });
const error = (id, text = "it failed") => ({ type: "session.error", data: { errorType: "query", message: text, ...(id ? { originatingMessageId: id } : {}) } });
const sub = (e) => ({ ...e, agentId: "sub-agent-1" });

/**
 * Runs steps: an event object, or an operation: `["send", name, id]` (sending and answer), `["sending", name]`,
 * `["sent", name, id]`, `["fail", name, text]`, `["clear"]`, `["close", text?]`, `["check", fn]`.
 * Settles, notices and busy changes are recorded with the index of the step.
 */
function run(steps) {
  const { turns, log, names } = recorder();
  const p = {};
  steps.forEach((step, i) => {
    log.step = i;
    if (!Array.isArray(step)) return turns.event(step);
    const [op, a, b] = step;
    if (op === "sending" || op === "send") {
      p[a] = turns.sending();
      names.set(p[a], a);
    }
    if (op === "sent" || op === "send") turns.sent(p[a], b);
    if (op === "fail") turns.sendFailed(p[a], new Error(b));
    if (op === "clear") turns.queueCleared();
    if (op === "close") turns.closed(a === undefined ? undefined : new Error(a));
    if (op === "check") a(turns, p, log);
  });
  assert.deepEqual(log.twice, [], "a prompt settled twice");
  return { turns, p, log, settled: Object.fromEntries(log.settled) };
}

describe("the order of send()'s answer and the user.message", () => {
  test("answer first", () => {
    const { settled, turns, p } = run([["send", "A", "a"], ["check", (t, p) => assert.equal(p.A.state, "waiting")], um("a"), turnStart(), message(), idle()]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" } });
    assert.equal(p.A.state, "settled");
    assert.equal(turns.inFlight, 0);
  });

  test("user.message first: the prompt runs as soon as its id is known", () => {
    const { settled } = run([
      ["sending", "A"],
      um("a"),
      turnStart(),
      ["check", (t) => assert.equal(t.busy, false, "the turn of a message seen during an unanswered send() is not busy")],
      ["sent", "A", "a"],
      ["check", (t, p) => (assert.equal(p.A.state, "running"), assert.equal(t.running, p.A))],
      idle(),
    ]);
    assert.deepEqual(settled, { A: { at: 6, result: "end_turn" } });
  });

  test("user.message first and an abort before the answer: cancelled", () => {
    const { settled } = run([["sending", "A"], um("a"), abort(), ["sent", "A", "a"], idle(true)]);
    assert.deepEqual(settled, { A: { at: 4, result: "cancelled" } });
  });

  test("the whole turn before the answer: the prompt settles when send() answers", () => {
    const { settled } = run([["sending", "A"], um("a"), turnStart(), idle(), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" } });
  });

  test("a second prompt's user.message before its answer settles the first one", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["sending", "B"], um("b", "queued"), ["sent", "B", "b"], idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 5, result: "end_turn" } });
  });

  test("a promise for the backend: p.result resolves or rejects with the outcome", async () => {
    const { p } = run([["send", "A", "a"], ["send", "B", "b"], um("a"), abort(), idle(true), error("b", "no model"), sessionIdle()]);
    assert.equal(await p.A.result, "cancelled");
    await assert.rejects(p.B.result, { message: "no model", errorType: "query" });
  });
});

describe("steering", () => {
  test("a steering user.message joins the running prompt and settles with it", () => {
    const { settled } = run([["send", "A", "a"], um("a"), turnStart(), ["send", "S", "s"], um("s", "steering"), message(), idle()]);
    assert.deepEqual(settled, { A: { at: 6, result: "end_turn" }, S: { at: 6, result: "end_turn" } });
  });

  test("a stopped turn settles the joined prompt cancelled too", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "S", "s"], um("s", "steering"), abort(), idle(true)]);
    assert.deepEqual(settled, { A: { at: 5, result: "cancelled" }, S: { at: 5, result: "cancelled" } });
  });

  test("an error kept for the steering prompt fails the whole run", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "S", "s"], error("s"), um("s", "steering"), idle()]);
    assert.deepEqual(settled, { A: { at: 5, error: "it failed" }, S: { at: 5, error: "it failed" } });
  });

  test("steering with no prompt of the backend running: the prompt runs as its own (the spec is silent)", () => {
    const { settled, log } = run([turnStart(), ["send", "S", "s"], um("s", "steering"), ["check", (t, p) => assert.equal(t.running, p.S)], idle()]);
    assert.deepEqual(settled, { S: { at: 4, result: "end_turn" } });
    assert.deepEqual(log.busy, [[0, true], [2, false]]);
  });
});

describe("abort and assistant.idle", () => {
  for (const reason of ["user_initiated", "user_abort", "remote_command", "autopilot_credit_limit"]) {
    test(`abort ${reason} marks the running prompt; nothing settles before the idle`, () => {
      const { settled } = run([
        ["send", "A", "a"],
        um("a"),
        abort(reason),
        ["check", (t, p) => assert.equal(p.A.state, "running")],
        message(),
        idle(),
      ]);
      assert.deepEqual(settled, { A: { at: 5, result: "cancelled" } });
    });
  }

  test("an abort with nothing running marks nothing", () => {
    const { settled } = run([abort(), ["send", "A", "a"], um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
  });

  test("assistant.idle with aborted: true and no abort event: cancelled", () => {
    const { settled } = run([["send", "A", "a"], um("a"), idle(true)]);
    assert.deepEqual(settled, { A: { at: 2, result: "cancelled" } });
  });

  test("an abort before the next prompt's user.message settles the interrupted one cancelled", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], abort("user_abort"), um("b", "queued"), idle()]);
    assert.deepEqual(settled, { A: { at: 4, result: "cancelled" }, B: { at: 5, result: "end_turn" } });
  });

  test("a non-steering user.message settles the running prompt end_turn when nothing stopped it", () => {
    const { settled } = run([["send", "A", "a"], ["send", "B", "b"], um("a"), um("b", "queued"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 4, result: "end_turn" } });
  });

  test("an assistant.idle settles only the running prompt; a waiting one keeps waiting", () => {
    const { settled, turns } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
    assert.equal(turns.inFlight, 1);
  });
});

describe("session.idle", () => {
  test("settles every prompt in flight, the waiting ones too", () => {
    const { settled, turns } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], ["send", "C", "c"], sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" }, B: { at: 4, result: "end_turn" }, C: { at: 4, result: "end_turn" } });
    assert.equal(turns.inFlight, 0);
  });

  test("a prompt whose send() has not answered stays in flight (it may have been sent after the idle)", () => {
    const { settled, turns } = run([["sending", "A"], sessionIdle(), ["check", (t) => assert.equal(t.inFlight, 1)], ["sent", "A", "a"], um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" } });
    assert.equal(turns.inFlight, 0);
  });

  test("session.idle with aborted: true settles the running prompt cancelled (the spec names only assistant.idle)", () => {
    const { settled } = run([["send", "A", "a"], um("a"), sessionIdle(true)]);
    assert.deepEqual(settled, { A: { at: 2, result: "cancelled" } });
  });

  test("ends a busy turn", () => {
    const { log } = run([turnStart(), sessionIdle()]);
    assert.deepEqual(log.busy, [[0, true], [1, false]]);
  });
});

describe("cancel: queue.clear() answered", () => {
  test("one running and two waiting: the waiting ones settle cancelled at once, the running one by the abort", () => {
    const { settled } = run([
      ["send", "A", "a"],
      um("a"),
      ["send", "B", "b"],
      ["send", "C", "c"],
      ["clear"],
      ["check", (t, p) => assert.equal(p.A.state, "running")],
      abort(),
      idle(true),
      sessionIdle(true),
    ]);
    assert.deepEqual(settled, {
      B: { at: 4, result: "cancelled" },
      C: { at: 4, result: "cancelled" },
      A: { at: 7, result: "cancelled" },
    });
  });

  test("nothing running: the waiting prompts settle cancelled, nothing else is left", () => {
    const { settled, turns } = run([["send", "B", "b"], ["send", "C", "c"], ["clear"]]);
    assert.deepEqual(settled, { B: { at: 2, result: "cancelled" }, C: { at: 2, result: "cancelled" } });
    assert.equal(turns.inFlight, 0);
  });

  test("a prompt whose send() is unanswered is not taken: the runtime took it after the clear (V22)", () => {
    const { settled } = run([["send", "B", "b"], ["sending", "C"], ["clear"], ["sent", "C", "c"], um("c"), idle()]);
    assert.deepEqual(settled, { B: { at: 2, result: "cancelled" }, C: { at: 5, result: "end_turn" } });
  });

  test("a waiting prompt with a kept error rejects with it rather than cancelled", () => {
    const { settled } = run([["send", "B", "b"], error("b"), ["clear"]]);
    assert.deepEqual(settled, { B: { at: 2, error: "it failed" } });
  });

  test("nothing in flight: nothing happens", () => {
    const { settled } = run([["clear"]]);
    assert.deepEqual(settled, {});
  });
});

describe("errors", () => {
  test("naming a waiting prompt: kept, the prompt rejects when it settles", () => {
    const { settled } = run([["send", "A", "a"], error("a"), idle(), ["check", (t, p) => assert.equal(p.A.state, "waiting")], sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "it failed" } });
  });

  test("naming a waiting prompt that then runs: it rejects at the end of its turn", () => {
    const { settled } = run([["send", "A", "a"], error("a"), um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, error: "it failed" } });
  });

  test("naming the running prompt: it rejects at its idle, also when it was stopped", () => {
    const { settled } = run([["send", "A", "a"], um("a"), error("a"), abort(), idle(true)]);
    assert.deepEqual(settled, { A: { at: 4, error: "it failed" } });
  });

  test("naming a settled prompt: kept for the running prompt (the first message of a chain of turns)", () => {
    const { settled, log } = run([["send", "A", "a"], ["send", "B", "b"], um("a"), um("b", "queued"), error("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 5, error: "it failed" } });
    assert.deepEqual(log.notices, []);
  });

  test("naming a settled prompt while nothing runs: a notice", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), idle(), error("a"), ["send", "B", "b"], um("b"), idle()]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" }, B: { at: 6, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 3, text: "it failed" }]);
  });

  test("an id that names no prompt, with nothing in flight: a notice", () => {
    const { log } = run([error("nobody")]);
    assert.deepEqual(log.notices, [{ at: 0, text: "it failed" }]);
  });

  test("an id that names no prompt while one runs: kept for the running prompt (as for a settled one)", () => {
    const { settled } = run([["send", "A", "a"], um("a"), error("nobody"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, error: "it failed" } });
  });

  test("no id: session-wide, a notice; the running prompt ends normally", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), error(null, "the service is down"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 2, text: "the service is down" }]);
  });

  test("a second error for the same prompt is a notice; the first one is kept", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), error("a", "first"), error("a", "second"), idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "first" } });
    assert.deepEqual(log.notices, [{ at: 3, text: "second" }]);
  });

  test("an error for an unanswered send() that answers with another id: kept for the running prompt", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["sending", "B"], error("x"), ["sent", "B", "b"], idle(), sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 5, error: "it failed" }, B: { at: 6, result: "end_turn" } });
  });

  test("the turn went on after the error: a root assistant.message drops it, and it becomes a notice", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), error("a", "rate limited"), message(), idle()]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 3, text: "rate limited" }]);
  });

  test("… a sub-agent's assistant.message does not drop it", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), error("a"), sub(message()), idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "it failed" } });
    assert.deepEqual(log.notices, []);
  });

  test("… an assistant.message while the prompt with the error is only waiting does not drop it", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], error("b"), message(), idle(), sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" }, B: { at: 6, error: "it failed" } });
  });

  test("… an assistant.message before the error does not drop it", () => {
    const { settled } = run([["send", "A", "a"], um("a"), message(), error("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "it failed" } });
  });
});

describe("send() fails", () => {
  test("the prompt rejects with send()'s error at once; others go on", () => {
    const { settled, turns } = run([["send", "A", "a"], um("a"), ["sending", "B"], ["fail", "B", "connection lost"], idle()]);
    assert.deepEqual(settled, { B: { at: 3, error: "connection lost" }, A: { at: 4, result: "end_turn" } });
    assert.equal(turns.inFlight, 0);
  });

  test("a later answer for the failed prompt is ignored", () => {
    const { settled } = run([["sending", "A"], ["fail", "A", "x"], ["sent", "A", "a"], um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 1, error: "x" } });
  });
});

describe("closed()", () => {
  const states = {
    "nothing in flight": [],
    sending: [["sending", "A"]],
    waiting: [["send", "A", "a"]],
    running: [["send", "A", "a"], um("a")],
    "running and stopped": [["send", "A", "a"], um("a"), abort()],
    "running with a kept error": [["send", "A", "a"], um("a"), error("a")],
    "one of each": [["send", "R", "r"], um("r"), ["send", "W", "w"], ["sending", "S"]],
  };
  for (const [name, steps] of Object.entries(states)) {
    test(`${name}: every prompt in flight rejects with the close error`, () => {
      const { settled, turns, log } = run([...steps, ["close", "Copilot exited"]]);
      for (const outcome of Object.values(settled)) assert.deepEqual(outcome, { at: steps.length, error: "Copilot exited" });
      const names = steps.filter((s) => Array.isArray(s) && (s[0] === "send" || s[0] === "sending")).map((s) => s[1]);
      assert.deepEqual(Object.keys(settled).sort(), names.sort());
      assert.equal(turns.inFlight, 0);
      assert.equal(turns.running, null);
      assert.equal(log.twice.length, 0);
    });
  }

  test("a settled prompt is not settled again; events, answers and a second close after it change nothing", () => {
    const { settled, turns, log } = run([
      ["send", "A", "a"],
      um("a"),
      idle(),
      ["sending", "B"],
      ["close"],
      ["sent", "B", "b"],
      um("b"),
      error("b"),
      turnStart(),
      idle(),
      sessionIdle(),
      ["clear"],
      ["close", "again"],
    ]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" }, B: { at: 4, error: "The session was closed." } });
    assert.equal(turns.busy, false);
    assert.deepEqual(log.notices, []);
  });

  test("busy ends with the close", () => {
    const { log } = run([turnStart(), ["close"]]);
    assert.deepEqual(log.busy, [[0, true], [1, false]]);
  });

  test("a prompt sent after the close rejects at once", async () => {
    const { turns } = run([["close", "gone"]]);
    const p = turns.sending();
    assert.equal(p.state, "settled");
    await assert.rejects(p.result, { message: "gone" });
  });
});

describe("events that settle nothing", () => {
  test("a user.message with an unknown id while no send() is unanswered", () => {
    const { settled, turns } = run([["send", "A", "a"], um("a"), um("someone-else", "queued"), ["check", (t, p) => assert.equal(t.running, p.A)], idle()]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" } });
    assert.equal(turns.inFlight, 0);
  });

  test("sub-agent events: user.message (even with a prompt's id), idles, abort, error, turn start", () => {
    const { settled, log, turns } = run([
      ["send", "A", "a"],
      ["send", "B", "b"],
      um("a"),
      sub(um("b")),
      sub(turnStart()),
      sub(abort()),
      sub(error("a")),
      sub(error(null)),
      sub(idle(true)),
      sub(sessionIdle()),
      ["check", (t, p) => (assert.equal(p.A.state, "running"), assert.equal(p.B.state, "waiting"))],
      idle(),
    ]);
    assert.deepEqual(settled, { A: { at: 11, result: "end_turn" } });
    assert.deepEqual(log.notices, []);
    assert.equal(turns.inFlight, 1);
  });

  test("a sub-agent's turn start does not make the session busy", () => {
    const { log } = run([sub(turnStart()), sub(idle())]);
    assert.deepEqual(log.busy, []);
  });

  test("the same events again for a settled prompt", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), idle(), um("a"), abort(), idle(true), error(null), sessionIdle(), um("a", "steering"), idle()]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 6, text: "it failed" }]);
  });

  test("the same user.message twice for the running prompt", () => {
    const { settled } = run([["send", "A", "a"], um("a"), um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
  });

  test("a user.message the runtime injected (source, autopilot) is never taken for an unanswered send()", () => {
    const { settled } = run([
      ["send", "A", "a"],
      um("a"),
      ["sending", "B"],
      um("skill", "queued", { source: "skill-pdf" }),
      um("auto", "queued", { isAutopilotContinuation: true }),
      ["check", (t, p) => assert.equal(t.running, p.A)],
      ["sent", "B", "b"],
      idle(),
      sessionIdle(),
    ]);
    assert.deepEqual(settled, { A: { at: 7, result: "end_turn" }, B: { at: 8, result: "end_turn" } });
  });

  test("a prompt's own user.message is matched by its id even with a source", () => {
    const { settled } = run([["send", "A", "a"], um("a", "idle", { source: "command" }), idle()]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" } });
  });

  test("events without data or with types nobody reads", () => {
    const { settled } = run([["send", "A", "a"], { type: "user.message" }, { type: "tool.execution_start", data: {} }, um("a"), { type: "assistant.idle" }]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" } });
  });
});

describe("busy", () => {
  test("from a root assistant.turn_start to the next root assistant.idle while nothing of the backend runs", () => {
    const { log } = run([turnStart(), message(), idle(), turnStart(), idle()]);
    assert.deepEqual(log.busy, [[0, true], [2, false], [3, true], [4, false]]);
  });

  test("never while a prompt of the backend runs", () => {
    const { log } = run([["send", "A", "a"], um("a"), turnStart(), turnStart(), idle()]);
    assert.deepEqual(log.busy, []);
  });

  test("a prompt queued during a turn nobody sent: busy until the prompt's user.message, then the prompt runs", () => {
    const { log, settled } = run([turnStart(), ["send", "A", "a"], um("a", "queued"), turnStart(), idle()]);
    assert.deepEqual(log.busy, [[0, true], [2, false]]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" } });
  });

  test("an abort of a turn nobody sent marks no prompt", () => {
    const { log, settled } = run([turnStart(), ["send", "A", "a"], abort(), idle(true), um("a"), idle()]);
    assert.deepEqual(log.busy, [[0, true], [3, false]]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" } });
  });

  test("busy covers a turn that starts before the next prompt's idle-delivered message (steering-immediate's shape)", () => {
    const { log } = run([["send", "A", "a"], um("a"), turnStart(), idle(), { type: "system.notification", data: {} }, turnStart(), idle(), sessionIdle()]);
    assert.deepEqual(log.busy, [[5, true], [6, false]]);
  });
});

describe("mid-turn send (section 4.2)", () => {
  test("canInterrupt: the first prompt still runs and the new one still waits", () => {
    run([
      ["send", "A", "a"],
      um("a"),
      ["sending", "B"],
      ["check", (t, p) => (assert.equal(p.B.midTurn, true), assert.equal(t.canInterrupt(p.B), false, "not before send() answered"))],
      ["sent", "B", "b"],
      ["check", (t, p) => assert.equal(t.canInterrupt(p.B), true)],
      idle(),
      ["check", (t, p) => assert.equal(t.canInterrupt(p.B), false, "the first turn ended in between")],
    ]);
  });

  test("canInterrupt is false when the new prompt already runs", () => {
    run([["send", "A", "a"], um("a"), ["sending", "B"], um("b", "queued"), ["sent", "B", "b"], ["check", (t, p) => assert.equal(t.canInterrupt(p.B), false)]]);
  });

  test("canInterrupt is false when another prompt runs now than when the new one was sent", () => {
    run([
      ["send", "A", "a"],
      ["send", "X", "x"],
      um("a"),
      ["sending", "B"],
      um("x", "queued"),
      ["sent", "B", "b"],
      ["check", (t, p) => (assert.equal(p.B.state, "waiting"), assert.equal(t.canInterrupt(p.B), false))],
    ]);
  });

  test("a prompt sent while another only waits is no mid-turn send", () => {
    run([["send", "A", "a"], ["send", "B", "b"], ["check", (t, p) => (assert.equal(p.B.midTurn, false), assert.equal(t.canInterrupt(p.B), false))]]);
  });

  test("interrupted: abort user_abort, then the second prompt's user.message: the first is cancelled", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], abort("user_abort"), um("b", "queued"), message(), idle()]);
    assert.deepEqual(settled, { A: { at: 4, result: "cancelled" }, B: { at: 6, result: "end_turn" } });
  });
});

describe("questionable results of the rules (implemented as the spec says; see the task report)", () => {
  test("a prompt that cannot start while background work runs hangs until session.idle", () => {
    // the error fixture's order without its session.idle: a background shell or sub-agent holds it back
    const { settled, turns } = run([["send", "A", "a"], error("a", "model not available"), idle()]);
    assert.deepEqual(settled, {});
    assert.equal(turns.inFlight, 1);
  });

  test("a waiting prompt the runtime never ran resolves end_turn at session.idle", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], idle(), sessionIdle()]);
    assert.deepEqual(settled.B, { at: 4, result: "end_turn" });
  });

  test("the interrupt race of section 4.2: an interrupt that hits the second prompt's own turn shows it cancelled", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], um("b", "queued"), abort("user_abort"), idle(true)]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 5, result: "cancelled" } });
  });

  test("a message of someone else's (another client) after the prompt's turn: the prompt settles at that turn's idle, with its outcome", () => {
    const { settled } = run([["send", "A", "a"], um("a"), um("other", "queued"), abort(), idle(true)]);
    assert.deepEqual(settled, { A: { at: 4, result: "cancelled" } });
  });

  test("a plain message of someone else's while a send() is unanswered is taken as a new run: the running prompt settles there", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["sending", "B"], um("other", "queued"), ["sent", "B", "b"], idle(), sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 6, result: "end_turn" } });
  });
});

describe("exactly once", () => {
  /** A small seeded generator, so a failing sequence can be found again. */
  function random(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test("random interleavings never settle a prompt twice, and leave nothing in flight after session.idle or closed()", () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const rnd = random(seed);
      const pick = (list) => list[Math.floor(rnd() * list.length)];
      const counts = new Map();
      const outcomes = [];
      const turns = createTurns({
        onSettle: (p, outcome) => {
          counts.set(p, (counts.get(p) ?? 0) + 1);
          outcomes.push(outcome);
        },
      });
      const tokens = [];
      const ids = ["a", "b", "c", "d", "e", "f", "unknown"];
      let next = 0;
      const trace = [];
      for (let step = 0; step < 40; step++) {
        const kind = pick(["sending", "sending", "sent", "sent", "fail", "um", "um", "steer", "abort", "idle", "idleAborted", "message", "turn", "error", "errorNoId", "clear", "sub", "sessionIdle", "close"]);
        trace.push(kind);
        const unanswered = tokens.filter((t) => t.state === "sending" && !t.answered);
        switch (kind) {
          case "sending":
            if (tokens.length < 6) tokens.push(turns.sending());
            break;
          case "sent": {
            const t = pick(unanswered.length ? unanswered : [null]);
            if (t) {
              t.answered = true;
              turns.sent(t, ids[next++]);
            }
            break;
          }
          case "fail": {
            const t = pick(unanswered.length ? unanswered : [null]);
            if (t) {
              t.answered = true;
              turns.sendFailed(t, new Error("failed"));
            }
            break;
          }
          case "um":
            turns.event(um(pick(ids), pick(["idle", "queued"])));
            break;
          case "steer":
            turns.event(um(pick(ids), "steering"));
            break;
          case "abort":
            turns.event(abort(pick(["user_initiated", "user_abort"])));
            break;
          case "idle":
            turns.event(idle());
            break;
          case "idleAborted":
            turns.event(idle(true));
            break;
          case "message":
            turns.event(message());
            break;
          case "turn":
            turns.event(turnStart());
            break;
          case "error":
            turns.event(error(pick(ids)));
            break;
          case "errorNoId":
            turns.event(error(null));
            break;
          case "clear":
            turns.queueCleared();
            break;
          case "sub":
            turns.event(sub(pick([um(pick(ids)), idle(), abort(), error(pick(ids)), sessionIdle()])));
            break;
          case "sessionIdle":
            turns.event(sessionIdle(rnd() < 0.3));
            for (const t of tokens) assert.ok(t.state === "settled" || t.state === "sending", `seed ${seed}: ${t.state} after session.idle (${trace.join(" ")})`);
            break;
          case "close":
            turns.closed();
            assert.equal(turns.inFlight, 0, `seed ${seed}`);
            break;
        }
        for (const [t, n] of counts) assert.equal(n, 1, `seed ${seed}: settled ${n} times (${trace.join(" ")}) ${t.messageId}`);
        assert.equal(turns.inFlight, tokens.filter((t) => t.state !== "settled").length, `seed ${seed}`);
        assert.ok(!(turns.busy && turns.running), `seed ${seed}: busy while a prompt runs`);
      }
      turns.closed();
      for (const t of tokens) assert.equal(counts.get(t), 1, `seed ${seed}: a prompt never settled`);
      for (const o of outcomes) assert.ok(o.error instanceof Error || o.result === "end_turn" || o.result === "cancelled");
    }
  });
});
