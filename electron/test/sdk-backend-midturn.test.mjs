// Tests for backend/sdk-backend.mjs on the double (fixtures/sdk/scripted-sdk.mjs and scripted-runtime.mjs, through the
// real createCopilotRuntime): the mid-turn send (task 3.30, design 4.2). A prompt sent while one of the backend's
// runs goes out with mode "enqueue", and then, inside its link of the send chain, interruptMainTurn({ flushQueued })
// ends the running turn. Where a test needs the runtime to answer otherwise (interrupted: false, a failure, no answer),
// the session's rpc is wrapped; the wrapping is named in the test. The helpers are in sdk-backend-helper.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { cutIndex } from "../backend/history-cut.mjs";
import { unreadText } from "../backend/sdk-backend.mjs";
import { CANCELLED_TEXT } from "../backend/sdk-events.mjs";
import { created, scenarioFile, settledState, setup as setupWith, sleep, spyRpc, textOf, until } from "./sdk-backend-helper.mjs";

// The prompts by their text (the n-th send of a session plays prompts(text, n)):
//   "wait"         a chunk, a long pause, a chunk (the turn a mid-turn send interrupts)
//   "short"        a chunk, a short pause, a chunk (a turn that ends by itself soon)
//   anything else  "Answer to <text>." in two chunks
const SCENARIO = scenarioFile(`{
  prompts: (text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
    if (text === "wait") return [chunk("Working"), { wait: 10000 }, chunk(" done."), { end: "end_turn" }];
    if (text === "short") return [chunk("Short"), { wait: 300 }, chunk(" done."), { end: "end_turn" }];
    return [chunk("Answer to "), chunk(text + "."), { end: "end_turn" }];
  },
}`);

const setup = (t, o = {}) => setupWith(t, { scenario: SCENARIO, ...o });
const text = (t) => [{ type: "text", text: t }];
/** The session's send() options, recorded, and its interrupts as [path, params]. */
function spy(s, impl = {}) {
  const sent = [];
  const calls = [];
  s.w.session.send = (target) => (o) => (sent.push(o), target.send(o));
  s.w.session.rpc = spyRpc(calls, impl);
  const interrupts = () => calls.filter(([at]) => at === "interruptMainTurn");
  return { sent, calls, interrupts };
}
const working = (rec) => rec.wait((k, u) => k === "update" && u.content?.text === "Working", 5000, "the first chunk");

test("a prompt while one of the backend's runs: sent with mode enqueue, the turn interrupted; the first cancelled, the second's turn after the line", async (t) => {
  const s = await setup(t);
  const { sent, interrupts } = spy(s);
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("wait"));
  await working(rec);
  const second = handle.prompt(text("second"));
  assert.equal(await first, "cancelled");
  assert.equal(await second, "end_turn");
  assert.equal(sent[0].mode, undefined, "a prompt with nothing running is a plain send");
  assert.equal(sent[1].mode, "enqueue", "never immediate");
  assert.deepEqual(interrupts(), [["interruptMainTurn", { flushQueued: true }]]);
  // the window's switch point: the cancellation line, then the second prompt's message and its answer
  const updates = rec.updates();
  const line = updates.findIndex((u) => u.content?.text === CANCELLED_TEXT);
  const message = updates.findIndex((u) => u.sessionUpdate === "user_message_chunk" && u.content?.text === "second");
  const answer = updates.findIndex((u) => u.content?.text === "Answer to ");
  assert.ok(line >= 0 && line < message && message < answer, `order: line ${line}, message ${message}, answer ${answer}`);
  assert.equal(updates.filter((u) => u.content?.text === CANCELLED_TEXT).length, 1);
  assert.doesNotMatch(textOf(updates), / done\./, "the first turn's rest is not played");
  assert.equal(handle.busy, false);
  assert.equal(await handle.prompt(text("after")), "end_turn", "a prompt with nothing running interrupts nothing");
  assert.equal(interrupts().length, 1);
});

test("interrupted: false (the turn ended in between): no line, the first ends by itself, the second runs after it", async (t) => {
  const s = await setup(t);
  // the runtime answers as if the turn had ended between the check and the interrupt, and does nothing
  const { sent, interrupts } = spy(s, { interruptMainTurn: async () => ({ interrupted: false }) });
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("short"));
  await rec.wait((k, u) => k === "update" && u.content?.text === "Short", 5000, "the first chunk");
  const second = handle.prompt(text("second"));
  assert.deepEqual(await Promise.all([first, second]), ["end_turn", "end_turn"]);
  assert.equal(sent[1].mode, "enqueue");
  assert.equal(interrupts().length, 1);
  assert.equal(rec.updates().some((u) => u.content?.text === CANCELLED_TEXT), false);
  assert.equal(textOf(rec.updates()), "Short done.Answer to second.");
});

test("no interrupt when the first turn is over by the time send() answers", async (t) => {
  const s = await setup(t);
  const { sent, interrupts } = spy(s);
  let first;
  // the second send() answers only once the first prompt has settled
  s.w.session.send = (target) => async (o) => {
    sent.push(o);
    const id = await target.send(o);
    if (o.mode === "enqueue") await first;
    return id;
  };
  const { handle, rec } = await created(t, s);
  first = handle.prompt(text("short"));
  await rec.wait((k, u) => k === "update" && u.content?.text === "Short", 5000, "the first chunk");
  const second = handle.prompt(text("second"));
  assert.deepEqual(await Promise.all([first, second]), ["end_turn", "end_turn"]);
  assert.equal(sent[1].mode, "enqueue", "it was sent mid-turn");
  assert.deepEqual(interrupts(), [], "nothing left to interrupt");
});

test("a failed interrupt only warns: the second prompt runs when the first turn ends", async (t) => {
  const s = await setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const { interrupts } = spy(s, { interruptMainTurn: () => Promise.reject(new Error("Request session.interruptMainTurn failed with message: nope")) });
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("short"));
  await rec.wait((k, u) => k === "update" && u.content?.text === "Short", 5000, "the first chunk");
  const second = handle.prompt(text("second"));
  assert.deepEqual(await Promise.all([first, second]), ["end_turn", "end_turn"]);
  assert.equal(interrupts().length, 1);
  assert.ok(warn.mock.calls.some((c) => /interruptMainTurn: .*nope/.test(c.arguments[0])));
  assert.equal(s.leases.some((l) => l.released), false, "an answer of the runtime is no lost connection");
});

test("Stop while the interrupt is under way: the Stop waits for it, then clears and aborts; both prompts cancelled", async (t) => {
  const s = await setup(t);
  let release;
  const held = new Promise((r) => (release = r));
  const order = [];
  // the interrupt answers when the test lets it
  const { calls } = spy(s, {
    interruptMainTurn: (p, original) => held.then(() => (order.push("interrupt"), original(p))),
    "queue.clear": (p, original) => (order.push("clear"), original(p)),
  });
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("wait"));
  await working(rec);
  // a long second turn: the interrupt starts it, the Stop's abort ends it (a short one could end before the abort)
  const second = handle.prompt(text("wait"));
  await until(() => calls.some(([at]) => at === "interruptMainTurn"), 5000, "the interrupt");
  const stopping = handle.cancel();
  await sleep(100);
  assert.deepEqual(order, [], "the clear waits for the interrupt under way");
  release();
  await stopping;
  assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
  assert.deepEqual(order, ["interrupt", "clear"]);
  assert.equal(await handle.prompt(text("after")), "end_turn");
});

test("Stop while the interrupt never answers: given up after the wait; both cancelled; the chain goes on", async (t) => {
  const s = await setup(t, { cancelWaitMs: 200 });
  // the interrupt never answers
  const { interrupts } = spy(s, { interruptMainTurn: () => new Promise(() => {}) });
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("wait"));
  await working(rec);
  const second = handle.prompt(text("second"));
  await until(() => interrupts().length === 1, 5000, "the interrupt");
  await handle.cancel();
  assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
  assert.equal(await handle.prompt(text("after")), "end_turn", "the link of the second prompt has ended");
});

test("Stop while the mid-turn send() is under way: no interrupt after it; both cancelled", async (t) => {
  const s = await setup(t);
  const { sent, interrupts } = spy(s);
  // the mid-turn send answers late
  s.w.session.send = (target) => async (o) => {
    sent.push(o);
    if (o.mode === "enqueue") await sleep(300);
    return target.send(o);
  };
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("wait"));
  await working(rec);
  const second = handle.prompt(text("second"));
  await until(() => sent.length === 2, 5000, "the second send");
  await handle.cancel();
  assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
  assert.deepEqual(interrupts(), [], "the Stop stops both: nothing to interrupt");
});

test("close while the interrupt never answers: both prompts reject, the wait ends", async (t) => {
  const s = await setup(t);
  const { interrupts } = spy(s, { interruptMainTurn: () => new Promise(() => {}) });
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("wait"));
  await working(rec);
  const second = handle.prompt(text("second"));
  await until(() => interrupts().length === 1, 5000, "the interrupt");
  assert.equal(await settledState(second), "pending");
  await handle.close();
  await assert.rejects(first, /closed/);
  await assert.rejects(second, /closed/);
});

// ---- Copilot's own queue: prompt(blocks, { steer: true }) (the owner's option, design 4.2, task 4.7) ---------------

// The prompts by their text, besides "short" as above:
//   "tool"            a tool call, a pause, its end, then "Tool done." (the model call after the tool takes the lane)
//   "tool-long"       the same with a long pause in the tool (a Stop comes while the message waits in the lane)
//   "tool-then-wait"  "tool", then a long pause before the turn's end (a Stop comes after the lane was taken)
//   "steer…"          " Noted: <text>." with no end of its own: played inside the turn that takes it
//   "ok"              as "tool-long" (the history of the review's finding: "start the job", "ok", "ok then run the tests")
// Where a test runs a Stop while a steering message waits, it asserts the double's guess that queue.clear() takes it
// out of Copilot's queue (the types say "all pending queued items"; never run: backlog A1).
const STEER_SCENARIO = scenarioFile(`{
  prompts: (text, n) => {
    const chunk = (t, id = "a" + n) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: id, content: { type: "text", text: t } } });
    const call = { u: { sessionUpdate: "tool_call", toolCallId: "t" + n, title: "ls", kind: "execute", status: "pending" } };
    const done = { u: { sessionUpdate: "tool_call_update", toolCallId: "t" + n, status: "completed" } };
    if (text === "tool") return [call, { wait: 600 }, done, chunk("Tool done."), { end: "end_turn" }];
    if (text === "tool-long" || text === "ok") return [call, { wait: 10000 }, done, chunk("Tool done."), { end: "end_turn" }];
    if (text === "tool-then-wait") return [call, { wait: 600 }, done, chunk("Tool done."), { wait: 10000 }, chunk(" More."), { end: "end_turn" }];
    if (text === "short") return [chunk("Short"), { wait: 300 }, chunk(" done."), { end: "end_turn" }];
    if (text.startsWith("steer")) return [chunk(" Noted: " + text + ".", "s" + n)];
    return [chunk("Answer to "), chunk(text + "."), { end: "end_turn" }];
  },
}`);
const toolStarted = (rec) => rec.wait((k, u) => k === "update" && u.sessionUpdate === "tool_call", 5000, "the tool call");
const userChunk = (updates, t) => updates.findIndex((u) => u.sessionUpdate === "user_message_chunk" && u.content?.text === t);

test("steer: a message sent during a tool turn goes with mode immediate, joins the turn at its next model call and settles with it; nothing is interrupted", async (t) => {
  const s = await setupWith(t, { scenario: STEER_SCENARIO });
  const { sent, interrupts } = spy(s);
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("tool"));
  await toolStarted(rec);
  const second = handle.prompt(text("steer me"), { steer: true });
  assert.deepEqual(await Promise.all([first, second]), ["end_turn", "end_turn"]);
  assert.equal(sent[0].mode, undefined);
  assert.equal(sent[1].mode, "immediate");
  assert.deepEqual(interrupts(), [], "no interruptMainTurn");
  const updates = rec.updates();
  const done = updates.findIndex((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed");
  const message = userChunk(updates, "steer me");
  assert.ok(done >= 0 && done < message, `the steering message after the tool's end: ${done}, ${message}`);
  assert.equal(textOf(updates), "Tool done. Noted: steer me.");
  assert.equal(updates.some((u) => u.content?.text === CANCELLED_TEXT), false, "no cancellation line");
  assert.equal(handle.busy, false);
  assert.deepEqual(rec.of("notice"), []);
});

test("steer: in a text-only turn Copilot runs it right after the turn, as a turn of its own; nothing is interrupted", async (t) => {
  const s = await setupWith(t, { scenario: STEER_SCENARIO });
  const { sent, interrupts } = spy(s);
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("short"));
  await rec.wait((k, u) => k === "update" && u.content?.text === "Short", 5000, "the first chunk");
  const second = handle.prompt(text("steer late"), { steer: true });
  assert.deepEqual(await Promise.all([first, second]), ["end_turn", "end_turn"]);
  assert.equal(sent[1].mode, "immediate");
  assert.deepEqual(interrupts(), []);
  assert.equal(textOf(rec.updates()), "Short done. Noted: steer late.", "the first turn's rest is played, then the message's turn");
  assert.equal(rec.updates().some((u) => u.content?.text === CANCELLED_TEXT), false);
});

test("steer + Stop while the message waits for the next model call: both cancelled, the clear takes it (the double's guess), the window is told it is unread", async (t) => {
  const s = await setupWith(t, { scenario: STEER_SCENARIO });
  const { sent, calls } = spy(s);
  const { handle, rec } = await created(t, s);
  const unread = [];
  const first = handle.prompt(text("tool-long"), { onUnread: () => unread.push("first") });
  await toolStarted(rec);
  const second = handle.prompt(text("steer never"), { steer: true, onUnread: () => unread.push("second") });
  await until(() => sent.length === 2, 5000, "the steering send");
  await sleep(50); // its send() has answered: it waits in Copilot's steering lane
  await handle.cancel();
  assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
  assert.deepEqual(unread, ["second"], "told before the prompt resolved; the running one was read");
  assert.ok(calls.some(([at]) => at === "queue.clear"));
  await until(() => rec.of("notice").length > 0, 5000, "the notice");
  assert.deepEqual(rec.of("notice").map((n) => n.text), [unreadText("steer never")]);
  assert.equal(userChunk(rec.updates(), "steer never"), -1, "Copilot never took it");
  assert.equal(await handle.prompt(text("after")), "end_turn", "the session goes on");
});

test("steer + Stop after the turn took the message: both cancelled, no unread notice", async (t) => {
  const s = await setupWith(t, { scenario: STEER_SCENARIO });
  spy(s);
  const { handle, rec } = await created(t, s);
  const unread = [];
  const first = handle.prompt(text("tool-then-wait"), { onUnread: () => unread.push("first") });
  await toolStarted(rec);
  const second = handle.prompt(text("steer read"), { steer: true, onUnread: () => unread.push("second") });
  await rec.wait((k, u) => k === "update" && u.content?.text === " Noted: steer read.", 5000, "the steered answer");
  await handle.cancel();
  assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
  await sleep(50);
  assert.deepEqual(unread, []);
  assert.deepEqual(rec.of("notice"), []);
  assert.ok(userChunk(rec.updates(), "steer read") >= 0);
});

const MQ = createRequire(import.meta.url)("../renderer/message-queue.js");

test("steer with the app's queue on too (review 4.7, finding 1): while a steering message is pending the window delivers nothing of its queue mid-turn; the relay item goes after the turn and nothing is cut", async (t) => {
  const s = await setupWith(t, { scenario: STEER_SCENARIO });
  const { sent, interrupts } = spy(s);
  const { handle, rec } = await created(t, s);
  // the window's rules (app.js toolBoundary), both options on: its chain of prompts, a relay item R at the queue's head
  const chain = MQ.createChain();
  const recA = chain.start();
  const first = handle.prompt(text("tool"));
  await toolStarted(rec);
  const recS = chain.start({ steer: true });
  const second = handle.prompt(text("steer me"), { steer: true });
  await until(() => sent.length === 2, 5000, "the steering send");
  await sleep(50); // it waits in Copilot's steering lane
  // a tool boundary of the chain: the tool ends (the window sees its tool_call, then its end)
  const call = rec.updates().find((u) => u.sessionUpdate === "tool_call");
  chain.toolUpdate(call);
  const boundary = chain.toolUpdate({ sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "completed" });
  assert.equal(boundary, true);
  const s0 = { enabled: true, paused: false, prompting: chain.active(), edit: null, historyOp: null, holdInbox: false, deleting: false, dead: false, asking: false };
  const deliver = !chain.midTurnBlocked() && MQ.canDeliverMidTurn({ ...s0, inFlight: chain.inFlight(), head: { kind: "relay", command: false } });
  let early = null;
  if (deliver) {
    chain.start({ midTurn: true });
    early = handle.prompt(text("relay R"));
    early.catch(() => {});
  }
  assert.equal(deliver, false, "nothing of the app's queue goes out mid-turn while a steering message is pending");
  // the turn ends by itself, with the steering message in it; then the window sends R as a prompt of its own
  const ends = await Promise.all([first, second]);
  assert.deepEqual(ends, ["end_turn", "end_turn"]);
  assert.equal(chain.returned(recA, ends[0]).ended, false);
  const last = chain.returned(recS, ends[1]);
  assert.deepEqual([last.ended, last.showStopped, last.steerStopped], [true, false, false]);
  assert.equal(chain.midTurnBlocked(), false, "the chain is over");
  assert.equal(await handle.prompt(text("relay R")), "end_turn");
  assert.deepEqual(interrupts(), [], "no interruptMainTurn");
  assert.equal(textOf(rec.updates()), "Tool done. Noted: steer me.Answer to relay R.");
  assert.equal(rec.updates().some((u) => u.content?.text === CANCELLED_TEXT), false);
});

test("an unread steering message is no turn of the history (review 4.7, finding 2): the window drops it from its count and every bubble's cut names its own message", async (t) => {
  const s = await setupWith(t, { scenario: STEER_SCENARIO });
  const { sent } = spy(s);
  const { handle, rec } = await created(t, s);
  const bubbles = []; // the window's user bubbles, in order: { text, unread }
  const prompt = (x, how = {}) => {
    const b = { text: x, unread: false };
    bubbles.push(b);
    return handle.prompt(text(x), { ...how, onUnread: () => (b.unread = true) });
  };
  assert.equal(await prompt("start the job"), "end_turn");
  const a = prompt("ok");
  await toolStarted(rec);
  const steered = prompt("ok", { steer: true });
  await until(() => sent.length === 3, 5000, "the steering send");
  await sleep(50);
  await handle.cancel();
  assert.deepEqual(await Promise.all([a, steered]), ["cancelled", "cancelled"]);
  assert.equal(await prompt("ok then run the tests"), "end_turn");
  assert.deepEqual(bubbles.map((b) => b.unread), [false, false, true, false]);
  // the stored history (the double's guess: the clear took the steering message out)
  const events = readFileSync(path.join(s.home, "session-state", handle.sessionId, "events.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const users = events.filter((e) => e.type === "user.message").map((e) => e.data.content);
  assert.deepEqual(users, ["start the job", "ok", "ok then run the tests"]);
  const at = (target) => events[cutIndex(events, { ...target, where: "beforeUser" })]?.data?.content;
  // the window's numbering after the drop (app.js markTurn/dropTurn): each bubble's cut is its own message
  const numbered = bubbles.filter((b) => !b.unread).map((b, i) => ({ ordinal: i + 1, text: b.text }));
  for (const b of numbered) assert.equal(at(b), b.text, `ordinal ${b.ordinal}`);
  // why: kept in the count, the unread "ok" would be ordinal 3, and its Delete would cut the next message
  assert.equal(at({ ordinal: 3, text: "ok" }), "ok then run the tests");
});
