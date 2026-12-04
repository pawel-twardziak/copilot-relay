// Tests for backend/sdk-backend.mjs on the double (fixtures/sdk/scripted-sdk.mjs and scripted-runtime.mjs, through the
// real createCopilotRuntime): the mid-turn send (task 3.30, design 4.2). A prompt sent while one of the backend's
// runs goes out with mode "enqueue", and then, inside its link of the send chain, interruptMainTurn({ flushQueued })
// ends the running turn. Where a test needs the runtime to answer otherwise (interrupted: false, a failure, no answer),
// the session's rpc is wrapped; the wrapping is named in the test. The helpers are in sdk-backend-helper.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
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
const STEER_SCENARIO = scenarioFile(`{
  prompts: (text, n) => {
    const chunk = (t, id = "a" + n) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: id, content: { type: "text", text: t } } });
    const call = { u: { sessionUpdate: "tool_call", toolCallId: "t" + n, title: "ls", kind: "execute", status: "pending" } };
    const done = { u: { sessionUpdate: "tool_call_update", toolCallId: "t" + n, status: "completed" } };
    if (text === "tool") return [call, { wait: 600 }, done, chunk("Tool done."), { end: "end_turn" }];
    if (text === "tool-long") return [call, { wait: 10000 }, done, chunk("Tool done."), { end: "end_turn" }];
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

test("steer + Stop while the message waits for the next model call: both cancelled, the clear takes it, the window is told Copilot did not read it", async (t) => {
  const s = await setupWith(t, { scenario: STEER_SCENARIO });
  const { sent, calls } = spy(s);
  const { handle, rec } = await created(t, s);
  const first = handle.prompt(text("tool-long"));
  await toolStarted(rec);
  const second = handle.prompt(text("steer never"), { steer: true });
  await until(() => sent.length === 2, 5000, "the steering send");
  await sleep(50); // its send() has answered: it waits in Copilot's steering lane
  await handle.cancel();
  assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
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
  const first = handle.prompt(text("tool-then-wait"));
  await toolStarted(rec);
  const second = handle.prompt(text("steer read"), { steer: true });
  await rec.wait((k, u) => k === "update" && u.content?.text === " Noted: steer read.", 5000, "the steered answer");
  await handle.cancel();
  assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
  await sleep(50);
  assert.deepEqual(rec.of("notice"), []);
  assert.ok(userChunk(rec.updates(), "steer read") >= 0);
});
