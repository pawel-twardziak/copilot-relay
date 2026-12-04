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

const NOT_RUN = "Copilot did not run this message.";
const NO_ECHO = "Copilot did not repeat the clientTurnId of a message; its turn was found by the message id.";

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
 * test moves the answer). The fixtures were made before the backend passed a clientTurnId to send(), so each
 * prompt gets a made-up one (`ct-<name>`), and it is put into the prompt's user.message before that event is fed,
 * as the runtime repeats it (section 3.5).
 */
function playFixture(events, prompts) {
  const { turns, log, names } = recorder();
  const tokens = {};
  const turnOf = new Map(prompts.map((p) => [p.id, `ct-${p.name}`]));
  const fed = events.map((e) =>
    e.type === "user.message" && !e.agentId && turnOf.has(e.data.messageId) ? { ...e, data: { ...e.data, clientTurnId: turnOf.get(e.data.messageId) } } : e,
  );
  for (let i = 0; i <= fed.length; i++) {
    log.step = i;
    for (const p of prompts) {
      if (p.at === i) {
        // prompt() makes the token, the send chain sends it (at once here: one send at a time held in every run)
        tokens[p.name] = turns.queued(`ct-${p.name}`);
        names.set(tokens[p.name], p.name);
        assert.equal(turns.sending(tokens[p.name]), true);
      }
      if ((p.answerAt ?? p.at) === i) turns.sent(tokens[p.name], p.id);
    }
    if (i < fed.length) turns.event(fed[i]);
  }
  assert.deepEqual(log.twice, [], "a prompt settled twice");
  return { turns, log, tokens };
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
    const { log } = playFixture(events, [{ name: "A", id: A, at: 2, answerAt: 25 }]);
    assert.deepEqual(log.settled.get("A"), { at: 50, result: "end_turn" });
    assert.deepEqual(log.busy, [], "the turn was the app's: not busy, also before the answer");
  });

  test("turn: the answer of send() arrives after the whole turn: the prompt settled at its idle already", () => {
    const events = load("turn");
    const A = userId(events, "Reply with exactly: PROBE-OK");
    const { log, turns } = playFixture(events, [{ name: "A", id: A, at: 2, answerAt: 54 }]);
    assert.deepEqual(log.settled.get("A"), { at: 50, result: "end_turn" });
    assert.equal(turns.unanswered, 0);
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
    const prompts = [
      { name: "A", id: A, at: 2 },
      { name: "B", id: B, at: 34 },
    ];
    const { turns, tokens, log } = playFixture(events.slice(0, 34), prompts);
    // the backend's mid-turn rule (section 4.2): B was sent while A ran, and A still runs when send() answered
    assert.equal(tokens.B.midTurn, true);
    assert.equal(turns.canInterrupt(tokens.B), true);
    assert.equal(log.settled.size, 0);

    const full = playFixture(events, prompts);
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
      // taken out of the queue, never ran: the session.idle says so
      Q2: { at: 260, error: NOT_RUN },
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
    // the background shell's notification (98) starts a turn nobody sent: a root assistant.message at 99, a tool
    // at 100, and only then the turn start at 104; it ends at the idle at 189
    assert.equal(events[98].type, "system.notification");
    assert.ok(events[99].type === "assistant.message" && !events[99].agentId);
    assert.equal(events[104].type, "assistant.turn_start");
    assert.deepEqual(log.busy, [
      [99, true],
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

  const ERROR_TEXT = 'Execution failed: Model "sdk-probe-no-such-model" is not available.';

  test("error: a prompt that cannot start rejects with the error at the assistant.idle after it", () => {
    const events = load("error");
    const A = events.find((e) => e.type === "session.error").data.originatingMessageId;
    // the probe's send() came after the switchTo (model_change at 2): the pending_messages.modified at 3
    const { log } = playFixture(events, [{ name: "A", id: A, at: 3 }]);
    assert.equal(events[11].type, "session.error");
    assert.equal(events[12].type, "assistant.idle");
    assert.deepEqual(Object.fromEntries(log.settled), { A: { at: 12, error: ERROR_TEXT } });
    assert.deepEqual(log.notices, []);
  });

  test("error: the error arrives before send() answers (held), the answer before the idle", () => {
    const events = load("error");
    const A = events.find((e) => e.type === "session.error").data.originatingMessageId;
    const { log } = playFixture(events, [{ name: "A", id: A, at: 3, answerAt: 12 }]);
    assert.deepEqual(log.settled.get("A"), { at: 12, error: ERROR_TEXT });
    assert.deepEqual(log.notices, []);
  });

  test("error: the answer comes after both idles: the prompt rejects at the answer", () => {
    const events = load("error");
    const A = events.find((e) => e.type === "session.error").data.originatingMessageId;
    const { log, turns } = playFixture(events, [{ name: "A", id: A, at: 3, answerAt: 14 }]);
    assert.deepEqual(log.settled.get("A"), { at: 14, error: ERROR_TEXT });
    assert.equal(turns.inFlight, 0);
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

// Hand-written events. A prompt named "A" is sent with clientTurnId "t-a"; um("a") is the user.message of message
// id "a" that repeats clientTurnId "t-a". um("x") for an id no prompt has is a message of another client.
const um = (id, delivery = "idle", extra = {}) => ({ type: "user.message", data: { messageId: id, clientTurnId: `t-${id}`, content: "text", delivery, ...extra } });
const old = (id, delivery = "idle") => um(id, delivery, { clientTurnId: undefined }); // an older runtime: no echo
const turnStart = () => ({ type: "assistant.turn_start", data: { turnId: "0" } });
const message = () => ({ type: "assistant.message", data: { messageId: "m", content: "text" } });
const toolStart = () => ({ type: "tool.execution_start", data: { toolCallId: "c", toolName: "view" } });
const idle = (aborted) => ({ type: "assistant.idle", data: aborted ? { aborted: true } : {} });
const sessionIdle = (aborted, mode = "interactive") => ({ type: "session.idle", data: aborted ? { aborted: true, mode } : { mode } });
const abort = (reason = "user_initiated") => ({ type: "abort", data: { reason } });
const error = (id, text = "it failed", extra = {}) => ({ type: "session.error", data: { errorType: "query", message: text, ...(id ? { originatingMessageId: id } : {}), ...extra } });
const sub = (e) => ({ ...e, agentId: "sub-agent-1" });

/**
 * Runs steps: an event object, or an operation: `["send", name, id]` (send() and the answer), `["sending", name]`,
 * `["sendingNoTurn", name]` (no clientTurnId), `["sent", name, id]`, `["fail", name, text]`, `["cancelling"]`,
 * `["clear"]`, `["close", text?]`, `["check", fn]`, `["queue", name]` (queued() only), `["chain", name]`
 * (sending() of a queued prompt; what it answered is in `log.chain[name]`). `["send"]` and `["sending"]` use
 * send(), queued and sending in one. Settles, notices and busy changes are recorded with the index
 * of the step.
 */
function run(steps) {
  const { turns, log, names } = recorder();
  const p = {};
  log.chain = {};
  steps.forEach((step, i) => {
    log.step = i;
    if (!Array.isArray(step)) return turns.event(step);
    const [op, a, b] = step;
    if (op === "queue") {
      p[a] = turns.queued(`t-${a.toLowerCase()}`);
      names.set(p[a], a);
    }
    if (op === "chain") log.chain[a] = turns.sending(p[a]);
    if (op === "sending" || op === "send" || op === "sendingNoTurn") {
      p[a] = turns.send(op === "sendingNoTurn" ? undefined : `t-${a.toLowerCase()}`);
      names.set(p[a], a);
    }
    if (op === "sent" || op === "send") turns.sent(p[a], b);
    if (op === "fail") turns.sendFailed(p[a], new Error(b));
    if (op === "cancelling") turns.cancelling();
    if (op === "clear") turns.queueCleared();
    if (op === "close") turns.closed(a === undefined ? undefined : new Error(a));
    if (op === "check") a(turns, p, log);
  });
  assert.deepEqual(log.twice, [], "a prompt settled twice");
  return { turns, p, log, settled: Object.fromEntries(log.settled) };
}

describe("the order of send()'s answer and the user.message (matched by clientTurnId)", () => {
  test("answer first", () => {
    const { settled, turns, p } = run([["send", "A", "a"], ["check", (t, p) => assert.equal(p.A.state, "waiting")], um("a"), turnStart(), message(), idle()]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" } });
    assert.equal(p.A.state, "settled");
    assert.equal(turns.inFlight, 0);
  });

  test("user.message first: the prompt runs at once and learns its message id", () => {
    const { settled } = run([
      ["sending", "A"],
      ["check", (t) => assert.equal(t.unanswered, 1)],
      um("a"),
      ["check", (t, p) => (assert.equal(p.A.state, "running"), assert.equal(p.A.messageId, "a"), assert.equal(t.running, p.A))],
      turnStart(),
      message(),
      ["check", (t) => assert.equal(t.busy, false)],
      ["sent", "A", "a"],
      ["check", (t) => assert.equal(t.unanswered, 0)],
      idle(),
    ]);
    assert.deepEqual(settled, { A: { at: 9, result: "end_turn" } });
  });

  test("user.message first and an abort before the answer: cancelled", () => {
    const { settled } = run([["sending", "A"], um("a"), abort(), ["sent", "A", "a"], idle(true)]);
    assert.deepEqual(settled, { A: { at: 4, result: "cancelled" } });
  });

  test("the whole turn before the answer: the prompt settles at its idle; the late answer changes nothing", () => {
    const { settled, turns } = run([["sending", "A"], um("a"), turnStart(), idle(), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
    assert.equal(turns.unanswered, 0);
  });

  test("review finding 2: an error after the user.message and before the answer is not lost", () => {
    const { settled, log } = run([["sending", "A"], um("a"), error("a", "no model"), ["sent", "A", "a"], idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "no model" } });
    assert.deepEqual(log.notices, []);
  });

  test("an error held before the user.message is taken by it", () => {
    const { settled, log } = run([["sending", "A"], error("a", "no model"), um("a"), ["sent", "A", "a"], idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "no model" } });
    assert.deepEqual(log.notices, []);
  });

  test("a promise for the backend: p.result resolves or rejects with the outcome", async () => {
    const { p } = run([["send", "A", "a"], ["send", "B", "b"], um("a"), abort(), idle(true), error("b", "no model"), sessionIdle()]);
    assert.ok(p.A.state === "settled" && p.B.state === "settled", "a pending promise would hang the test");
    assert.equal(await p.A.result, "cancelled");
    await assert.rejects(p.B.result, { message: "no model", errorType: "query" });
  });

  test("an older runtime without the echo: the user.message is matched by the id send() answered, with one notice", () => {
    const { settled, log } = run([["sendingNoTurn", "A"], ["sent", "A", "a"], old("a"), idle(), ["sendingNoTurn", "B"], ["sent", "B", "b"], old("b"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 7, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 2, text: NO_ECHO }], "one notice, the first time");
  });
});

describe("a runtime without the echo, the user.message before the answer", () => {
  test("the turn still runs at the answer: the prompt takes it over, busy ends", () => {
    const { settled, log } = run([
      ["sendingNoTurn", "A"],
      old("a"),
      message(),
      ["check", (t) => (assert.equal(t.busy, true), assert.equal(t.running, null))],
      ["sent", "A", "a"],
      ["check", (t, p) => (assert.equal(t.running, p.A), assert.equal(p.A.state, "running"))],
      idle(),
    ]);
    assert.deepEqual(log.busy, [[1, true], [4, false]]);
    assert.deepEqual(settled, { A: { at: 6, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 4, text: NO_ECHO }]);
  });

  test("the turn took an abort before the answer and still runs: the prompt takes it over stopped", () => {
    const { settled } = run([["sendingNoTurn", "A"], old("a"), abort(), ["sent", "A", "a"], idle()]);
    assert.deepEqual(settled, { A: { at: 4, result: "cancelled" } });
  });

  test("the turn ended before the answer: the prompt resolves at the answer", () => {
    const { settled } = run([["sendingNoTurn", "A"], old("a"), message(), idle(), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" } });
  });

  test("… cancelled when the turn was aborted", () => {
    const { settled } = run([["sendingNoTurn", "A"], old("a"), abort(), idle(true), sessionIdle(true), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 5, result: "cancelled" } });
  });

  test("C3b: an error held before the message came is the claimed prompt's", () => {
    const { settled, log } = run([["sendingNoTurn", "A"], error("x", "no model"), old("x"), turnStart(), idle(), ["sent", "A", "x"]]);
    assert.deepEqual(settled, { A: { at: 5, error: "no model" } });
    assert.deepEqual(log.notices, [{ at: 5, text: NO_ECHO }]);
  });

  test("C4: a claim that takes over the running turn keeps the error kept for it", () => {
    const { settled } = run([["sendingNoTurn", "A"], old("x"), error("x", "no model"), ["sent", "A", "x"], idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "no model" } });
  });

  test("C14: a claim records the message id: a later error naming it is the prompt's", () => {
    const { settled } = run([["sendingNoTurn", "A"], old("x"), ["sent", "A", "x"], error("x", "no model"), idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "no model" } });
  });

  test("C9: another client's message with a clientTurnId ends the remembered turn: the claim does not take over the new one", () => {
    const { settled, log } = run([
      ["sendingNoTurn", "A"],
      old("x"),
      um("y", "queued", { clientTurnId: "t-someone" }),
      ["sent", "A", "x"],
      ["check", (t) => (assert.equal(t.running, null), assert.equal(t.busy, true))],
      idle(),
    ]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
    assert.deepEqual(log.busy, [[1, true], [5, false]]);
  });

  test("on a runtime that has shown the echo, a plain message is simply foreign and its error a notice at once", () => {
    const { settled, log } = run([
      ["send", "A", "a"],
      um("a"),
      idle(),
      ["sending", "B"],
      old("x"),
      error("x", "theirs"),
      ["sent", "B", "x"],
      ["check", (t, p) => assert.equal(p.B.state, "waiting", "not claimed")],
      idle(),
      sessionIdle(),
    ]);
    assert.deepEqual(log.notices.filter((n) => n.text === "theirs"), [{ at: 5, text: "theirs" }]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" }, B: { at: 9, error: NOT_RUN } });
  });

  test("… while no echo has been seen, the same message is remembered and claimed", () => {
    const { settled } = run([["sending", "B"], old("x"), error("x", "theirs"), ["sent", "B", "x"], idle()]);
    assert.deepEqual(settled, { B: { at: 4, error: "theirs" } });
  });

  test("… cancelled when its idle said aborted, with no abort event", () => {
    const { settled } = run([["sendingNoTurn", "A"], old("a"), idle(true), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 3, result: "cancelled" } });
  });

  test("… ended because a prompt of ours started after it: the prompt resolves at the answer, ours keeps running", () => {
    const { settled } = run([
      ["sendingNoTurn", "A"],
      old("a"),
      ["send", "B", "b"],
      um("b", "queued"),
      ["sent", "A", "a"],
      ["check", (t, p) => assert.equal(t.running, p.B)],
      idle(),
    ]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" }, B: { at: 6, result: "end_turn" } });
  });

  test("… rejected with the error kept for that message id", () => {
    const { settled, log } = run([["sendingNoTurn", "A"], old("a"), error("a", "no model"), idle(), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 4, error: "no model" } });
    assert.deepEqual(log.notices, [{ at: 4, text: NO_ECHO }]);
  });

  test("a message that nobody claims: its kept error is a notice when the ids are dropped at session.idle", () => {
    const { settled, log } = run([["sendingNoTurn", "A"], old("x"), error("x", "theirs"), ["sent", "A", "a"], idle(), sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 5, error: NOT_RUN } });
    assert.deepEqual(log.notices, [{ at: 5, text: "theirs" }]);
  });

  test("the ids are dropped at a session.idle with no send unanswered, and kept while one is", () => {
    // kept: the session.idle comes while A's send() is unanswered
    const kept = run([["sendingNoTurn", "A"], old("a"), idle(), sessionIdle(), ["sent", "A", "a"]]);
    assert.deepEqual(kept.settled, { A: { at: 4, result: "end_turn" } });
    // dropped: B's message, then a session.idle with nothing unanswered; B's late id no longer claims it
    const dropped = run([["sendingNoTurn", "A"], old("b"), ["sent", "A", "a"], sessionIdle(), ["sendingNoTurn", "B"], ["sent", "B", "b"], sessionIdle()]);
    assert.deepEqual(dropped.settled, { A: { at: 3, error: NOT_RUN }, B: { at: 6, error: NOT_RUN } });
  });

  test("a message with a clientTurnId that is not ours is never claimed by message id", () => {
    const { settled } = run([["sendingNoTurn", "A"], um("a", "idle", { clientTurnId: "t-someone" }), idle(), ["sent", "A", "a"], sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 4, error: NOT_RUN } });
  });
});

describe("queued prompts (the backend's send chain)", () => {
  test("a queued prompt is in flight, has no send under way, and is sent by sending(p)", () => {
    const { settled } = run([
      ["queue", "A"],
      ["check", (t, p) => (assert.equal(p.A.state, "queued"), assert.equal(t.inFlight, 1), assert.equal(t.unanswered, 0))],
      um("a"),
      ["check", (t, p) => assert.equal(p.A.state, "queued", "a queued prompt has not been sent: its id is unknown to the runtime")],
      ["chain", "A"],
      ["check", (t, p, log) => (assert.equal(log.chain.A, true), assert.equal(p.A.state, "sending"), assert.equal(t.unanswered, 1))],
      ["sent", "A", "a"],
      um("a"),
      idle(),
    ]);
    assert.deepEqual(settled, { A: { at: 8, result: "end_turn" } });
  });

  test("midTurn is read when the chain sends, not when prompt() queued it", () => {
    run([
      ["queue", "B"],
      ["send", "A", "a"],
      um("a"),
      ["chain", "B"],
      ["check", (t, p) => assert.equal(p.B.midTurn, true)],
    ]);
    run([
      ["send", "A", "a"],
      um("a"),
      ["queue", "B"],
      idle(),
      ["chain", "B"],
      ["check", (t, p) => assert.equal(p.B.midTurn, false)],
    ]);
  });

  test("cancelling() settles every queued prompt cancelled at once; the chain then sends nothing", () => {
    const { settled, log, turns } = run([["send", "A", "a"], um("a"), ["queue", "B"], ["queue", "C"], ["cancelling"], ["chain", "B"], ["clear"], abort(), idle(true)]);
    assert.deepEqual(settled, { B: { at: 4, result: "cancelled" }, C: { at: 4, result: "cancelled" }, A: { at: 8, result: "cancelled" } });
    assert.equal(log.chain.B, false);
    assert.equal(turns.unanswered, 0);
  });

  test("closed() rejects queued prompts; sending(p) then answers false", () => {
    const { settled, log } = run([["queue", "A"], ["close", "gone"], ["chain", "A"]]);
    assert.deepEqual(settled, { A: { at: 1, error: "gone" } });
    assert.equal(log.chain.A, false);
  });

  test("sent() and sendFailed() of a queued prompt are ignored", () => {
    const { settled, turns } = run([["queue", "A"], ["sent", "A", "a"], ["fail", "A", "x"], ["check", (t, p) => assert.equal(p.A.state, "queued")]]);
    assert.deepEqual(settled, {});
    assert.equal(turns.unanswered, 0);
  });

  test("sending(p) twice: the second answers false", () => {
    const { log } = run([["queue", "A"], ["chain", "A"], ["check", (t, p) => assert.equal(t.sending(p.A), false)], ["check", (t) => assert.equal(t.unanswered, 1)]]);
    assert.equal(log.chain.A, true);
  });

  test("a clientTurnId in use already throws", () => {
    const turns = createTurns();
    turns.queued("t-1");
    assert.throws(() => turns.queued("t-1"), /in use/);
    assert.throws(() => turns.send("t-1"), /in use/);
    turns.send("t-2");
    assert.throws(() => turns.queued("t-2"), /in use/);
  });

  test("sending() takes only a prompt made by queued()", () => {
    const turns = createTurns();
    for (const x of ["t-1", undefined, {}, createTurns().queued("t-1")]) assert.throws(() => turns.sending(x), /queued\(\)/);
    assert.equal(turns.inFlight, 0);
  });

  test("P8: a prompt queued during a cancel is not cancelled by the clear", () => {
    const { settled } = run([["send", "A", "a"], ["cancelling"], ["queue", "B"], ["clear"], ["check", (t, p) => assert.equal(p.B.state, "queued")]]);
    assert.deepEqual(settled, { A: { at: 3, result: "cancelled" } });
  });

  test("P9: a prompt waiting in the chain is not taken as not run by a session.idle", () => {
    const { settled } = run([["queue", "B"], sessionIdle(), ["check", (t, p) => assert.equal(p.B.state, "queued")], ["chain", "B"], ["sent", "B", "b"], um("b"), idle()]);
    assert.deepEqual(settled, { B: { at: 6, result: "end_turn" } });
  });

  test("mutant N27: sent() twice does not count the answer twice", () => {
    const { settled, turns } = run([
      ["send", "A", "a"],
      ["sent", "A", "a"],
      ["check", (t) => assert.equal(t.unanswered, 0)],
      ["sending", "B"],
      error("x", "held for B"),
      ["sent", "B", "x"],
      idle(),
    ]);
    assert.deepEqual(settled, { B: { at: 6, error: "held for B" } });
    assert.equal(turns.inFlight, 1);
  });
});

describe("table: user.message of a prompt in flight", () => {
  test("not steering: the prompt runs; the one that ran before settles", () => {
    const { settled } = run([["send", "A", "a"], ["send", "B", "b"], um("a"), um("b", "queued"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 4, result: "end_turn" } });
  });

  test("a second prompt's user.message before its answer settles the first one", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["sending", "B"], um("b", "queued"), ["sent", "B", "b"], idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 5, result: "end_turn" } });
  });

  test("steering: joins the running prompt and settles with it", () => {
    const { settled } = run([["send", "A", "a"], um("a"), turnStart(), ["send", "S", "s"], um("s", "steering"), message(), idle()]);
    assert.deepEqual(settled, { A: { at: 6, result: "end_turn" }, S: { at: 6, result: "end_turn" } });
  });

  test("ran (task 4.7): true once the runtime took the message (a steering join, its own turn, a claim by id), false for one a clear or a failed send settled", () => {
    const ran = (name) => ["check", (t, p) => assert.equal(p[name].ran, true, `${name} ran`)];
    const notRan = (name) => ["check", (t, p) => assert.equal(p[name].ran, false, `${name} did not run`)];
    // a steering one joins; a queued one runs as its own turn
    run([["send", "A", "a"], notRan("A"), um("a"), ran("A"), ["send", "S", "s"], notRan("S"), um("s", "steering"), ran("S"), ["send", "Q", "q"], um("q", "queued"), ran("Q"), idle(), ran("S")]);
    // a Stop takes a waiting one out of the queue: it settles cancelled and never ran; a cut-off send neither
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "S", "s"], ["sending", "F"], ["cancelling"], ["clear"], notRan("S"), ["fail", "F", "cut off"], notRan("F"), abort(), idle(true), ran("A")]);
    assert.deepEqual(settled, { S: { at: 5, result: "cancelled" }, F: { at: 7, result: "cancelled" }, A: { at: 10, result: "cancelled" } });
    // a runtime without the echo: the message is claimed by send()'s answer
    run([["sendingNoTurn", "A"], { type: "user.message", data: { messageId: "a", content: "text" } }, ["sent", "A", "a"], ran("A"), idle()]);
  });

  test("steering before send() answered (mutant M30): it joins all the same", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["sending", "S"], um("s", "steering"), ["sent", "S", "s"], abort(), idle(true)]);
    assert.deepEqual(settled, { A: { at: 6, result: "cancelled" }, S: { at: 6, result: "cancelled" } });
  });

  test("steering: an error kept for the steering prompt fails the whole run", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "S", "s"], error("s"), um("s", "steering"), idle()]);
    assert.deepEqual(settled, { A: { at: 5, error: "it failed" }, S: { at: 5, error: "it failed" } });
  });

  test("steering with no prompt of the backend running: the prompt runs as its own (the spec is silent)", () => {
    const { settled, log } = run([turnStart(), ["send", "S", "s"], um("s", "steering"), ["check", (t, p) => assert.equal(t.running, p.S)], idle()]);
    assert.deepEqual(settled, { S: { at: 4, result: "end_turn" } });
    assert.deepEqual(log.busy, [[0, true], [2, false]]);
  });
});

describe("table: a message of another client", () => {
  test("the running prompt settles; nothing runs and the handle is busy until the idle", () => {
    const { settled, log, turns } = run([["send", "A", "a"], um("a"), um("x", "queued"), ["check", (t) => assert.equal(t.running, null)], abort(), idle(true)]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" } });
    assert.deepEqual(log.busy, [[2, true], [5, false]]);
    assert.equal(turns.inFlight, 0);
  });

  test("review finding 3: the same with a send() of ours unanswered; our prompt does not take the foreign turn's outcome", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), ["sending", "B"], um("x", "queued"), ["sent", "B", "b"], abort(), idle(true), um("b", "queued"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 8, result: "end_turn" } });
    assert.deepEqual(log.busy, [[3, true], [6, false]]);
  });

  test("mutant M27: after a foreign user.message a new prompt is no mid-turn send and cannot interrupt", () => {
    run([
      ["send", "A", "a"],
      um("a"),
      um("x", "queued"),
      ["send", "B", "b"],
      ["check", (t, p) => (assert.equal(t.busy, true), assert.equal(p.B.midTurn, false), assert.equal(t.canInterrupt(p.B), false))],
    ]);
  });

  test("mutant M32: a foreign message while a send() is under way, then that send() fails: busy, no mid-turn send", () => {
    run([
      ["sending", "B"],
      um("x"),
      ["fail", "B", "lost"],
      ["send", "C", "c"],
      ["check", (t, p) => (assert.equal(t.busy, true), assert.equal(t.running, null), assert.equal(p.C.midTurn, false), assert.equal(t.canInterrupt(p.C), false))],
    ]);
  });

  test("an injected message (source, autopilot continuation) is no other client's: nothing settles", () => {
    const { settled, log } = run([
      ["send", "A", "a"],
      um("a"),
      um("skill", "queued", { source: "skill-pdf", clientTurnId: undefined }),
      um("auto", "queued", { isAutopilotContinuation: true, clientTurnId: undefined }),
      ["check", (t, p) => assert.equal(t.running, p.A)],
      idle(),
    ]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" } });
    assert.deepEqual(log.busy, []);
  });

  test("a steering message of another client joins the running turn: nothing settles", () => {
    const { settled } = run([["send", "A", "a"], um("a"), um("x", "steering"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
  });

  test("a prompt's own user.message is matched by its clientTurnId even with a source", () => {
    const { settled } = run([["send", "A", "a"], um("a", "idle", { source: "command" }), idle()]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" } });
  });
});

describe("table: abort and assistant.idle", () => {
  for (const reason of ["user_initiated", "user_abort", "remote_command", "autopilot_credit_limit"]) {
    test(`abort ${reason} marks the running prompt; nothing settles before the idle`, () => {
      const { settled } = run([["send", "A", "a"], um("a"), abort(reason), ["check", (t, p) => assert.equal(p.A.state, "running")], message(), idle()]);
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

  test("assistant.idle settles the running prompt; a waiting one without an error keeps waiting", () => {
    const { settled, turns } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
    assert.equal(turns.inFlight, 1);
  });

  test("assistant.idle rejects every waiting prompt that keeps an error (review must-fix 1)", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], ["send", "C", "c"], error("b", "b failed"), error("c", "c failed"), idle()]);
    assert.deepEqual(settled, { A: { at: 6, result: "end_turn" }, B: { at: 6, error: "b failed" }, C: { at: 6, error: "c failed" } });
  });

  test("… but not one whose error is eligible for an automatic model switch: it waits for the rows", () => {
    const { settled } = run([["send", "A", "a"], error("a", "rate limited", { eligibleForAutoSwitch: true }), idle(), ["check", (t, p) => assert.equal(p.A.state, "waiting")], sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "rate limited" } });
  });

  test("… and an eligible error is dropped when the prompt then runs and the turn goes on", () => {
    const { settled, log } = run([["send", "A", "a"], error("a", "rate limited", { eligibleForAutoSwitch: true }), idle(), um("a"), message(), idle()]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 4, text: "rate limited" }]);
  });
});

describe("table: session.idle", () => {
  test("settles the running prompt; a waiting, answered prompt rejects: Copilot did not run it", () => {
    const { settled, turns } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], ["send", "C", "c"], sessionIdle()]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" }, B: { at: 4, error: NOT_RUN }, C: { at: 4, error: NOT_RUN } });
    assert.equal(turns.inFlight, 0);
  });

  test("a waiting prompt with a kept eligible error rejects with that error", () => {
    const { settled } = run([["send", "B", "b"], error("b", "rate limited", { eligibleForAutoSwitch: true }), sessionIdle()]);
    assert.deepEqual(settled, { B: { at: 2, error: "rate limited" } });
  });

  test("a prompt whose send() has not answered stays in flight (it may have been sent after the idle)", () => {
    const { settled, turns } = run([["sending", "A"], sessionIdle(), ["check", (t) => assert.equal(t.inFlight, 1)], ["sent", "A", "a"], um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" } });
    assert.equal(turns.inFlight, 0);
  });

  test("aborted: true marks the running prompt first", () => {
    const { settled } = run([["send", "A", "a"], um("a"), sessionIdle(true)]);
    assert.deepEqual(settled, { A: { at: 2, result: "cancelled" } });
  });

  test("mode autopilot: the running prompt settles, waiting prompts stay", () => {
    const { settled, turns } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], sessionIdle(false, "autopilot"), um("b", "queued"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 5, result: "end_turn" } });
    assert.equal(turns.inFlight, 0);
  });

  test("ends a busy turn", () => {
    const { log } = run([turnStart(), sessionIdle()]);
    assert.deepEqual(log.busy, [[0, true], [1, false]]);
  });

  test("review must-fix 1, the sequence that hung: sending, error, idle, session.idle, then the answer", () => {
    const { settled, turns } = run([["sending", "A"], error("a", "no model"), idle(), sessionIdle(), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 4, error: "no model" } });
    assert.equal(turns.inFlight, 0);
  });

  test("a held error whose idle has not passed waits for it after the answer", () => {
    const { settled } = run([["sending", "A"], error("a", "no model"), ["sent", "A", "a"], ["check", (t, p) => assert.equal(p.A.state, "waiting")], idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "no model" } });
  });
});

describe("cancel", () => {
  test("one running and two waiting: the waiting ones settle cancelled at the clear, the running one by the abort", () => {
    const { settled } = run([
      ["send", "A", "a"],
      um("a"),
      ["send", "B", "b"],
      ["send", "C", "c"],
      ["cancelling"],
      ["clear"],
      ["check", (t, p) => assert.equal(p.A.state, "running")],
      abort(),
      idle(true),
      sessionIdle(true),
    ]);
    assert.deepEqual(settled, { B: { at: 5, result: "cancelled" }, C: { at: 5, result: "cancelled" }, A: { at: 8, result: "cancelled" } });
  });

  test("nothing running: the waiting prompts settle cancelled, nothing else is left", () => {
    const { settled, turns } = run([["send", "B", "b"], ["send", "C", "c"], ["cancelling"], ["clear"]]);
    assert.deepEqual(settled, { B: { at: 3, result: "cancelled" }, C: { at: 3, result: "cancelled" } });
    assert.equal(turns.inFlight, 0);
  });

  test("the measured order: a send() under way is cut off after the clear answered: cancelled, not an error", () => {
    // spec4.log, part B: send B1 runs; send B2, queue.clear, abort; clear answers, B2 fails, abort event, idles
    const { settled, log } = run([
      ["send", "B1", "b1"],
      um("b1"),
      turnStart(),
      ["sending", "B2"],
      ["cancelling"],
      ["check", (t) => assert.equal(t.unanswered, 1)],
      ["clear"],
      ["fail", "B2", "Request session.send failed with message: Plugin admission was canceled"],
      abort(),
      idle(true),
      sessionIdle(true),
    ]);
    assert.deepEqual(settled, { B2: { at: 7, result: "cancelled" }, B1: { at: 9, result: "cancelled" } });
    assert.deepEqual(log.notices, []);
  });

  test("a send() started after the cancel is not that cancel's: its failure rejects", () => {
    const { settled } = run([["cancelling"], ["sending", "A"], ["fail", "A", "lost"]]);
    assert.deepEqual(settled, { A: { at: 2, error: "lost" } });
  });

  test("a prompt whose send() is unanswered is not taken by the clear: the runtime took it after (V22)", () => {
    const { settled } = run([["send", "B", "b"], ["sending", "C"], ["clear"], ["sent", "C", "c"], um("c"), idle()]);
    assert.deepEqual(settled, { B: { at: 2, result: "cancelled" }, C: { at: 5, result: "end_turn" } });
  });

  test("a waiting prompt with a kept error rejects with it rather than cancelled", () => {
    const { settled } = run([["send", "B", "b"], error("b"), ["clear"]]);
    assert.deepEqual(settled, { B: { at: 2, error: "it failed" } });
  });

  test("nothing in flight: nothing happens", () => {
    const { settled } = run([["cancelling"], ["clear"]]);
    assert.deepEqual(settled, {});
  });
});

describe("errors", () => {
  test("naming a waiting prompt: kept; it rejects at the next assistant.idle", () => {
    const { settled } = run([["send", "A", "a"], error("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 2, error: "it failed" } });
  });

  test("naming a waiting prompt that then runs: it rejects at the end of its turn", () => {
    const { settled } = run([["send", "A", "a"], error("a"), um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, error: "it failed" } });
  });

  test("naming the running prompt: it rejects at its idle, also when it was stopped", () => {
    const { settled } = run([["send", "A", "a"], um("a"), error("a"), abort(), idle(true)]);
    assert.deepEqual(settled, { A: { at: 4, error: "it failed" } });
  });

  test("naming a settled prompt of ours: kept for the running prompt (the first message of a chain of turns)", () => {
    const { settled, log } = run([["send", "A", "a"], ["send", "B", "b"], um("a"), um("b", "queued"), error("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 5, error: "it failed" } });
    assert.deepEqual(log.notices, []);
  });

  test("naming a settled prompt of ours while nothing runs: a notice", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), idle(), error("a"), ["send", "B", "b"], um("b"), idle()]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" }, B: { at: 6, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 3, text: "it failed" }]);
  });

  test("an id that was never ours, with nothing in flight: a notice", () => {
    const { log } = run([error("nobody")]);
    assert.deepEqual(log.notices, [{ at: 0, text: "it failed" }]);
  });

  test("an id that was never ours while a prompt runs: a notice; the prompt ends normally", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), error("nobody"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 2, text: "it failed" }]);
  });

  test("no id: session-wide, a notice; the running prompt ends normally", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), error(null, "the service is down"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 2, text: "the service is down" }]);
  });

  test("a second error for a prompt that keeps one is a notice; the first one is kept", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), error("a", "first"), error("a", "second"), idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "first" } });
    assert.deepEqual(log.notices, [{ at: 3, text: "second" }]);
  });

  test("a second error for a waiting prompt is a notice too", () => {
    const { settled, log } = run([["send", "A", "a"], error("a", "first"), error("a", "second"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, error: "first" } });
    assert.deepEqual(log.notices, [{ at: 2, text: "second" }]);
  });

  test("held while a send() is unanswered; the answer names another id: a notice at the answer", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), ["sending", "B"], error("x"), ["sent", "B", "b"], idle(), sessionIdle()]);
    assert.deepEqual(log.notices, [{ at: 4, text: "it failed" }]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" }, B: { at: 6, error: NOT_RUN } });
  });

  test("held while a send() is unanswered; that send() fails: a notice", () => {
    const { log } = run([["sending", "A"], error("a"), ["fail", "A", "lost"]]);
    assert.deepEqual(log.notices, [{ at: 2, text: "it failed" }]);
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

  test("… an assistant.message while the prompt with the error only waits does not drop it", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], error("b"), message(), idle()]);
    assert.deepEqual(settled, { A: { at: 5, result: "end_turn" }, B: { at: 5, error: "it failed" } });
  });

  test("… an assistant.message before the error does not drop it", () => {
    const { settled } = run([["send", "A", "a"], um("a"), message(), error("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "it failed" } });
  });

  test("a rejection carries errorType", async () => {
    const { p } = run([["send", "A", "a"], error("a", "no", { errorType: "quota" }), idle()]);
    assert.equal(p.A.state, "settled", "a pending promise would hang the test");
    await assert.rejects(p.A.result, { message: "no", errorType: "quota" });
  });
});

describe("send() fails", () => {
  test("the prompt rejects with send()'s error at once; others go on", () => {
    const { settled, turns } = run([["send", "A", "a"], um("a"), ["sending", "B"], ["fail", "B", "connection lost"], idle()]);
    assert.deepEqual(settled, { B: { at: 3, error: "connection lost" }, A: { at: 4, result: "end_turn" } });
    assert.equal(turns.inFlight, 0);
    assert.equal(turns.unanswered, 0);
  });

  test("a later answer for the failed prompt is ignored; its user.message is another client's turn", () => {
    const { settled, log } = run([["sending", "A"], ["fail", "A", "x"], ["sent", "A", "a"], um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 1, error: "x" } });
    assert.deepEqual(log.busy, [[3, true], [4, false]]);
  });

  test("a failure after the runtime took the message: the prompt runs on (the spec is silent)", () => {
    const { settled } = run([["sending", "A"], um("a"), ["fail", "A", "x"], idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
  });
});

describe("closed()", () => {
  const states = {
    "nothing in flight": [],
    sending: [["sending", "A"]],
    waiting: [["send", "A", "a"]],
    running: [["send", "A", "a"], um("a")],
    "running before the answer": [["sending", "A"], um("a")],
    "running and stopped": [["send", "A", "a"], um("a"), abort()],
    "running with a kept error": [["send", "A", "a"], um("a"), error("a")],
    queued: [["queue", "Q"]],
    "one of each": [["send", "R", "r"], um("r"), ["send", "W", "w"], ["sending", "S"], ["queue", "Q"]],
  };
  for (const [name, steps] of Object.entries(states)) {
    test(`${name}: every prompt in flight rejects with the close error`, () => {
      const { settled, turns } = run([...steps, ["close", "Copilot exited"]]);
      for (const outcome of Object.values(settled)) assert.deepEqual(outcome, { at: steps.length, error: "Copilot exited" });
      const names = steps.filter((s) => Array.isArray(s) && ["send", "sending", "queue"].includes(s[0])).map((s) => s[1]);
      assert.deepEqual(Object.keys(settled).sort(), names.sort());
      assert.equal(turns.inFlight, 0);
      assert.equal(turns.running, null);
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

  test("mutant N32: an error held for an unanswered send() is dropped by the close, not shown after it", () => {
    const { log } = run([["sending", "A"], error("x"), ["close"], ["sent", "A", "a"]]);
    assert.deepEqual(log.notices, []);
  });

  test("the ids kept for a runtime without the echo are dropped by the close", () => {
    const { log, settled } = run([["sendingNoTurn", "A"], old("a"), error("a", "theirs"), ["close"], ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 3, error: "The session was closed." } });
    assert.deepEqual(log.notices, []);
  });

  test("busy ends with the close", () => {
    const { log } = run([turnStart(), ["close"]]);
    assert.deepEqual(log.busy, [[0, true], [1, false]]);
  });

  test("a prompt sent after the close rejects at once", async () => {
    const { turns } = run([["close", "gone"]]);
    const p = turns.send("t-late");
    assert.equal(p.state, "settled");
    assert.equal(turns.unanswered, 0);
    await assert.rejects(p.result, { message: "gone" });
  });
});

describe("events that settle nothing", () => {
  test("sub-agent events: user.message (even with a prompt's ids), idles, abort, error, turn start", () => {
    const { settled, log, turns } = run([
      ["send", "A", "a"],
      ["send", "B", "b"],
      um("a"),
      sub(um("b")),
      sub(um("x")),
      sub(turnStart()),
      sub(abort()),
      sub(error("a")),
      sub(error(null)),
      sub(idle(true)),
      sub(sessionIdle()),
      ["check", (t, p) => (assert.equal(p.A.state, "running"), assert.equal(p.B.state, "waiting"))],
      idle(),
    ]);
    assert.deepEqual(settled, { A: { at: 12, result: "end_turn" } });
    assert.deepEqual(log.notices, []);
    assert.equal(turns.inFlight, 1);
  });

  test("a sub-agent's turn, message or tool does not make the session busy", () => {
    const { log } = run([sub(turnStart()), sub(message()), sub(toolStart()), sub(idle())]);
    assert.deepEqual(log.busy, []);
  });

  test("the same events again for a settled prompt: settled once; its user.message again is a turn of nobody's", () => {
    const { settled, log } = run([["send", "A", "a"], um("a"), idle(), um("a"), abort(), idle(true), error(null), sessionIdle(), um("a", "steering"), idle()]);
    assert.deepEqual(settled, { A: { at: 2, result: "end_turn" } });
    assert.deepEqual(log.notices, [{ at: 6, text: "it failed" }]);
    assert.deepEqual(log.busy, [[3, true], [5, false]]);
  });

  test("the same user.message twice for the running prompt", () => {
    const { settled } = run([["send", "A", "a"], um("a"), um("a"), idle()]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" } });
  });

  test("types nobody reads, and an event without data", () => {
    const { settled } = run([["send", "A", "a"], { type: "assistant.turn_end" }, { type: "session.info", data: {} }, um("a"), { type: "assistant.idle" }]);
    assert.deepEqual(settled, { A: { at: 4, result: "end_turn" } });
  });
});

describe("busy", () => {
  test("from a root assistant.turn_start to the next root assistant.idle while nothing of the backend runs", () => {
    const { log } = run([turnStart(), message(), idle(), turnStart(), idle()]);
    assert.deepEqual(log.busy, [[0, true], [2, false], [3, true], [4, false]]);
  });

  test("a root assistant.message or tool.execution_start starts it too", () => {
    assert.deepEqual(run([message(), idle()]).log.busy, [[0, true], [1, false]]);
    assert.deepEqual(run([toolStart(), sessionIdle()]).log.busy, [[0, true], [1, false]]);
  });

  test("never while a prompt of the backend runs", () => {
    const { log } = run([["send", "A", "a"], um("a"), turnStart(), message(), toolStart(), turnStart(), idle()]);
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

  test("steering-immediate's shape: after the prompt's idle, a message and a tool before the turn start", () => {
    const { log } = run([["send", "A", "a"], um("a"), turnStart(), idle(), { type: "system.notification", data: {} }, message(), toolStart(), turnStart(), idle(), sessionIdle()]);
    assert.deepEqual(log.busy, [[5, true], [8, false]]);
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

describe("review findings 1 to 4 as sequences", () => {
  test("1: a waiting prompt with a kept error does not wait for a session.idle that background work holds back", () => {
    const { settled, turns } = run([["send", "A", "a"], error("a", "model not available"), idle()]);
    assert.deepEqual(settled, { A: { at: 2, error: "model not available" } });
    assert.equal(turns.inFlight, 0);
  });

  test("2: an error between the user.message and the answer is kept (see also the order tests)", () => {
    const { settled } = run([["sending", "A"], um("a"), error("a"), ["sent", "A", "a"], idle()]);
    assert.deepEqual(settled, { A: { at: 4, error: "it failed" } });
  });

  test("3: a foreign message settles our prompt end_turn, with or without a send() unanswered", () => {
    for (const extra of [[], [["sending", "B"]]]) {
      const { settled } = run([["send", "A", "a"], um("a"), ...extra, um("x", "queued"), abort(), idle(true)]);
      assert.deepEqual(settled.A, { at: 2 + extra.length, result: "end_turn" });
    }
  });

  test("4: a waiting prompt the runtime never ran rejects at session.idle, it does not resolve end_turn", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], idle(), sessionIdle()]);
    assert.deepEqual(settled.B, { at: 4, error: NOT_RUN });
  });
});

describe("questionable results of the rules (implemented as the spec says; see the task report)", () => {
  test("the interrupt race of section 4.2: an interrupt that hits the second prompt's own turn shows it cancelled", () => {
    const { settled } = run([["send", "A", "a"], um("a"), ["send", "B", "b"], um("b", "queued"), abort("user_abort"), idle(true)]);
    assert.deepEqual(settled, { A: { at: 3, result: "end_turn" }, B: { at: 5, result: "cancelled" } });
  });

  test("a waiting prompt with an eligible error waits for session.idle, which background work may hold back", () => {
    const { turns } = run([["send", "A", "a"], error("a", "rate limited", { eligibleForAutoSwitch: true }), idle()]);
    assert.equal(turns.inFlight, 1);
  });

  test("a runtime without the echo: until send() answers, the prompt's own turn is shown busy", () => {
    const { log } = run([["sendingNoTurn", "A"], old("a"), message(), ["sent", "A", "a"], idle()]);
    assert.deepEqual(log.busy, [[1, true], [3, false]]);
  });
});

describe("a user.message of a prompt that has settled is another client's", () => {
  test("Q1b: B's send() failed, the runtime ran B anyway: A settles at B's message, B's turn is busy, B's error a notice", () => {
    const { settled, log } = run([
      ["send", "A", "a"],
      um("a"),
      ["sending", "B"],
      ["fail", "B", "lost"],
      um("b", "queued"),
      turnStart(),
      error("b", "b failed"),
      idle(),
    ]);
    assert.deepEqual(settled, { B: { at: 3, error: "lost" }, A: { at: 4, result: "end_turn" } });
    assert.deepEqual(log.busy, [[4, true], [7, false]]);
    assert.deepEqual(log.notices, [{ at: 6, text: "b failed" }]);
  });

  test("Q1: a clear cancelled B, B's message comes after all: A does not take the abort of B's turn", () => {
    const { settled, log } = run([
      ["send", "A", "a"],
      um("a"),
      ["send", "B", "b"],
      ["cancelling"],
      ["clear"],
      um("b", "queued"),
      turnStart(),
      abort(),
      idle(true),
    ]);
    assert.deepEqual(settled, { B: { at: 4, result: "cancelled" }, A: { at: 5, result: "end_turn" } });
    assert.deepEqual(log.busy, [[5, true], [8, false]]);
  });

  test("a steering message of a settled prompt joins the turn that runs: nothing settles", () => {
    const { settled } = run([["send", "B", "b"], ["clear"], ["send", "A", "a"], um("a"), um("b", "steering"), idle()]);
    assert.deepEqual(settled, { B: { at: 1, result: "cancelled" }, A: { at: 5, result: "end_turn" } });
  });
});

describe("liveness without session.idle (mutants N19, N23)", () => {
  test("a held error, a root assistant.idle, then the answer: the prompt rejects at the answer", () => {
    const { settled, turns } = run([["sending", "A"], error("a", "no model"), idle(), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 3, error: "no model" } });
    assert.equal(turns.inFlight, 0);
  });

  test("a held error, a session.idle alone, then the answer: the prompt rejects at the answer", () => {
    const { settled } = run([["sending", "A"], error("a", "no model"), sessionIdle(), ["sent", "A", "a"]]);
    assert.deepEqual(settled, { A: { at: 3, error: "no model" } });
  });
});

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

describe("exactly once, and no hang", () => {
  test("random interleavings: never settled twice; no hang after every send() answered and an idle", () => {
    for (let seed = 1; seed <= 4000; seed++) {
      const rnd = random(seed);
      const pick = (list) => list[Math.floor(rnd() * list.length)];
      const counts = new Map();
      const outcomes = new Map();
      const turns = createTurns({
        onSettle: (p, o) => {
          counts.set(p, (counts.get(p) ?? 0) + 1);
          outcomes.set(p, show(o));
        },
      });
      const tokens = [];
      const trace = [];
      const note = (s) => trace.push(s);
      // prompt i is sent with clientTurnId t<i> and answered with message id m<i>
      const ofToken = () => {
        const i = Math.floor(rnd() * (tokens.length + 1));
        return i < tokens.length ? i : "x";
      };
      const userOf = (i, delivery) => ({ type: "user.message", data: { messageId: `m${i}`, clientTurnId: `t${i}`, content: "", delivery } });
      const open = () => tokens.filter((t) => t.sendingOk && !t.done);
      const answerOne = (fail) => {
        if (!open().length) return;
        const t = pick(open());
        t.done = true;
        if (fail) turns.sendFailed(t, new Error("failed"));
        else turns.sent(t, `m${t.i}`);
      };
      const chainOne = (t) => {
        const wasQueued = t.state === "queued";
        const ok = turns.sending(t);
        assert.equal(ok, wasQueued, `seed ${seed}: sending() of a ${wasQueued ? "queued" : "settled"} prompt`);
        if (ok) t.sendingOk = true;
      };
      const end = pick(["close", "sessionIdle", "sessionIdle", "assistantIdle", "assistantIdle", "answers", "answers"]);
      // A small model of the rule "a prompt that could not start does not wait": the first error that names a
      // sending or waiting prompt, and whether a root assistant.idle or interactive session.idle came after it.
      // An error that came while the prompt was only queued may or may not be held: such a prompt is not judged.
      const firstError = new Map(); // token -> { eligible, idleAfter, unknown }
      const errorFor = (i, eligible) => {
        const t = tokens[i];
        if (!t || t.state === "settled" || t.state === "running" || firstError.has(t)) return;
        firstError.set(t, { eligible, idleAfter: false, unknown: t.state === "queued" });
      };
      const idleSeen = () => {
        for (const f of firstError.values()) f.idleAfter = true;
      };
      for (let step = 0; step < 40; step++) {
        const kind = pick(["sending", "queue", "chain", "sent", "sent", "fail", "um", "um", "steer", "abort", "idle", "idleAborted", "message", "turn", "tool", "error", "errorNoId", "eligible", "cancelling", "clear", "sub", "sessionIdle", "autopilotIdle"]);
        note(kind);
        switch (kind) {
          case "sending":
          case "queue":
            if (tokens.length < 6) {
              const t = kind === "queue" ? turns.queued(`t${tokens.length}`) : turns.send(`t${tokens.length}`);
              t.i = tokens.length;
              t.sendingOk = kind === "sending";
              tokens.push(t);
            }
            break;
          case "chain": {
            const t = pick([...tokens.filter((x) => !x.sendingOk), null]);
            if (t) chainOne(t);
            break;
          }
          case "sent":
            answerOne(false);
            break;
          case "fail":
            answerOne(true);
            break;
          case "um":
            turns.event(userOf(ofToken(), pick(["idle", "queued"])));
            break;
          case "steer":
            turns.event(userOf(ofToken(), "steering"));
            break;
          case "abort":
            turns.event(abort(pick(["user_initiated", "user_abort"])));
            break;
          case "idle":
            turns.event(idle());
            idleSeen();
            break;
          case "idleAborted":
            turns.event(idle(true));
            idleSeen();
            break;
          case "message":
            turns.event(message());
            break;
          case "turn":
            turns.event(turnStart());
            break;
          case "tool":
            turns.event(toolStart());
            break;
          case "error":
          case "eligible": {
            const i = ofToken();
            errorFor(i, kind === "eligible");
            turns.event(kind === "eligible" ? error(`m${i}`, "rate", { eligibleForAutoSwitch: true }) : error(`m${i}`));
            break;
          }
          case "errorNoId":
            turns.event(error(null));
            break;
          case "cancelling":
            turns.cancelling();
            break;
          case "clear":
            turns.queueCleared();
            break;
          case "sub":
            turns.event(sub(pick([userOf(ofToken(), "idle"), idle(), abort(), error(`m${ofToken()}`), sessionIdle(), turnStart()])));
            break;
          case "sessionIdle":
            turns.event(sessionIdle(rnd() < 0.3));
            idleSeen();
            for (const t of tokens) assert.ok(["settled", "queued"].includes(t.state) || !t.done, `seed ${seed}: an answered prompt ${t.state} after session.idle (${trace.join(" ")})`);
            break;
          case "autopilotIdle":
            turns.event(sessionIdle(false, "autopilot"));
            break;
        }
        for (const [, n] of counts) assert.equal(n, 1, `seed ${seed}: settled ${n} times (${trace.join(" ")})`);
        assert.equal(turns.inFlight, tokens.filter((t) => t.state !== "settled").length, `seed ${seed}`);
        assert.equal(turns.unanswered, open().length, `seed ${seed}`);
        assert.ok(!(turns.busy && turns.running), `seed ${seed}: busy while a prompt runs`);
      }
      const why = () => `seed ${seed}, end ${end}: ${trace.join(" ")}`;
      if (end === "close") {
        turns.closed();
        assert.equal(turns.inFlight, 0, why());
      } else {
        // the chain sends what is queued, every send() answers, then one idle
        for (const t of tokens) if (!t.sendingOk) chainOne(t);
        while (open().length) answerOne(rnd() < 0.2);
        note("answer all");
        // no event after the answers: a prompt whose error was followed by an idle must not wait for one more
        for (const [t, f] of firstError)
          if (t.state === "waiting" && !f.unknown && !f.eligible) assert.ok(!f.idleAfter, `a prompt that could not start waits after its idle (${why()})`);
        if (end === "answers") {
          // nothing more comes: what is left may still run (it waits without an error that stops it)
          for (const t of tokens) assert.ok(["settled", "waiting", "running"].includes(t.state), why());
        } else if (end === "sessionIdle") {
          // the runtime says it has nothing left to do: nothing may hang
          turns.event(sessionIdle(false));
          assert.equal(turns.inFlight, 0, `a prompt hangs (${why()})`);
        } else {
          // no session.idle (background work holds it back): after the turn's idle only prompts the runtime may
          // still run are in flight: waiting, without a kept error, or with one that allows an automatic switch
          turns.event(idle());
          note("idle");
          const left = tokens.filter((t) => t.state !== "settled");
          for (const t of left) assert.equal(t.state, "waiting", `a prompt ${t.state} after the idle (${why()})`);
          turns.event(sessionIdle(false));
          for (const t of left) assert.ok([NOT_RUN, "rate"].includes(outcomes.get(t)?.error), `a prompt that could not start was left waiting: ${JSON.stringify(outcomes.get(t))} (${why()})`);
          assert.equal(turns.inFlight, 0, why());
        }
      }
      if (end === "answers") turns.closed();
      for (const t of tokens) assert.equal(counts.get(t), 1, `seed ${seed}: a prompt never settled`);
    }
  });

  test("one prompt against an oracle: user.message, then a plain idle; with an abort, an error, a message in any order", () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const rnd = random(seed);
      // the events before the final idle, in a random order; "sent" and "um" always happen
      const items = ["sent", "um"];
      if (rnd() < 0.5) items.push("abort");
      if (rnd() < 0.5) items.push("error");
      if (rnd() < 0.5) items.push("message");
      for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
      }
      const idleAborted = rnd() < 0.2;
      const at = (x) => items.indexOf(x);
      const has = (x) => at(x) >= 0;
      // the oracle, written from the spec, not from the module
      const dropped = has("error") && has("message") && at("message") > at("error") && at("message") > at("um");
      const stopped = (has("abort") && at("abort") > at("um")) || idleAborted;
      const expected = has("error") && !dropped ? { error: "it failed" } : { result: stopped ? "cancelled" : "end_turn" };

      let got = null;
      const turns = createTurns({ onSettle: (p, o) => (got = show(o)) });
      const A = turns.send("t-a");
      for (const x of items) {
        if (x === "sent") turns.sent(A, "a");
        if (x === "um") turns.event(um("a"));
        if (x === "abort") turns.event(abort());
        if (x === "error") turns.event(error("a"));
        if (x === "message") turns.event(message());
      }
      turns.event(idle(idleAborted));
      assert.deepEqual(got, expected, `seed ${seed}: ${items.join(" ")} idle${idleAborted ? "(aborted)" : ""}`);
    }
  });
});
