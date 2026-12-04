// Tests for the questions of the agent in backend/sdk-backend.mjs (design 5.1, task 4.4) on the double: the scripted
// runtime's { ask } step sends userInput.request to the fake SDK, whose handler is the backend's; the runtime records
// every answer it gets (scripted-runtime.json `answers`). Orders the double cannot be told to produce are tested in
// sdk-backend-orders.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { created, scenarioFile, setup as setupWith, textOf, until } from "./sdk-backend-helper.mjs";

// The prompts by their text:
//   "ask"        the model asks which file (two choices and words), then thanks when it has the answer
//   "ask ended"  the model asks, does not wait; Copilot ends the question itself (an { e } step), then a reply
const SCENARIO = scenarioFile(`{
  prompts: (text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
    if (text === "ask") return [{ ask: { question: "Which file?", choices: ["a.ts", "b.ts"], allowFreeform: true, toolCallId: "q" + n } }, chunk("Thanks."), { end: "end_turn" }];
    if (text === "ask ended") {
      return [
        { ask: { question: "Still there?", requestId: "fixed-" + n, wait: false } },
        { wait: 150 },
        { e: { type: "user_input.completed", ephemeral: true, data: { requestId: "fixed-" + n } } },
        chunk("Never mind."),
        { end: "end_turn" },
      ];
    }
    return [chunk("Answer to " + text + "."), { end: "end_turn" }];
  },
}`);
const setup = (t) => setupWith(t, { scenario: SCENARIO });
const CANCELLED = { answer: "", wasFreeform: false };

/** The question cards and their ends a handle emits, in order: [kind, payload]. */
function questions(handle) {
  const told = [];
  handle.on("question", (c) => told.push(["question", c]));
  handle.on("questionDone", (d) => told.push(["questionDone", d]));
  return told;
}
const requested = (s) => s.w.raw.filter((e) => e.type === "user_input.requested");

test("a question of the agent: a card with its choices and words, its tool call named; the answer is Copilot's answer and the turn goes on", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const told = questions(handle);
  const p = handle.prompt([{ type: "text", text: "ask" }]);
  await until(() => told.length === 1, 5000, "the card");
  const [, card] = told[0];
  const { requestId } = requested(s)[0].data;
  assert.deepEqual(card, { reqId: requestId, question: "Which file?", choices: ["a.ts", "b.ts"], allowFreeform: true, toolCall: { toolCallId: "q0" } });
  assert.equal(handle.pendingQuestions, 1);
  assert.ok(rec.updates().some((u) => u.sessionUpdate === "tool_call" && u.toolCallId === "q0"), "the ask_user tool is shown as a tool call");
  assert.equal(handle.answerQuestion(card.reqId, { answer: "b.ts", wasFreeform: false }), true);
  assert.equal(await p, "end_turn");
  assert.equal(handle.pendingQuestions, 0);
  assert.ok(textOf(rec.updates()).endsWith("Thanks."));
  assert.deepEqual(s.stored(handle.sessionId).answers, [{ requestId, question: "Which file?", result: { answer: "b.ts", wasFreeform: false } }]);
  // the plan-mode exit handler is given too (design 5.2)
  assert.deepEqual(s.stored(handle.sessionId).starts[0].options.interaction, { requestUserInput: true, requestExitPlanMode: true });
  assert.deepEqual(told.filter(([k]) => k === "questionDone"), []);
  // words, the next time
  const again = handle.prompt([{ type: "text", text: "ask" }]);
  await until(() => told.length === 2, 5000, "the second card");
  assert.equal(handle.answerQuestion(told[1][1].reqId, { answer: "neither, c.ts", wasFreeform: true }), true);
  assert.equal(await again, "end_turn");
  assert.deepEqual(s.stored(handle.sessionId).answers.at(-1).result, { answer: "neither, c.ts", wasFreeform: true });
});

test("Stop during a question: the card goes, Copilot gets the cancel answer, the turn is cancelled; the session goes on", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  const told = questions(handle);
  const p = handle.prompt([{ type: "text", text: "ask" }]);
  await until(() => told.length === 1, 5000, "the card");
  const { reqId } = told[0][1];
  await handle.cancel();
  assert.equal(await p, "cancelled");
  assert.deepEqual(told[1], ["questionDone", { reqId, reason: "cancelled" }]);
  assert.equal(handle.pendingQuestions, 0);
  assert.equal(handle.answerQuestion(reqId, { answer: "a.ts", wasFreeform: false }), false, "too late");
  assert.equal(await handle.prompt([{ type: "text", text: "next" }]), "end_turn");
  // the runtime read the answer before the next prompt (one socket, in order); read once the turn is over: a read
  // while the runtime replaces the file would make its rename fail on Windows
  assert.deepEqual(s.stored(handle.sessionId).answers.map((a) => a.result), [CANCELLED]);
});

test("Copilot ends a question itself (an { e } scenario): the card goes, the handler answers cancelled, the turn goes on", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const told = questions(handle);
  assert.equal(await handle.prompt([{ type: "text", text: "ask ended" }]), "end_turn");
  assert.deepEqual(told.map(([k, p]) => [k, p.reqId, p.reason]), [["question", "fixed-0", undefined], ["questionDone", "fixed-0", "ended"]]);
  assert.equal(handle.pendingQuestions, 0);
  assert.ok(textOf(rec.updates()).endsWith("Never mind."));
  // the answer may reach the runtime after the turn's end: a prompt after it orders the read (see the Stop test)
  assert.equal(await handle.prompt([{ type: "text", text: "next" }]), "end_turn");
  assert.deepEqual(s.stored(handle.sessionId).answers, [{ requestId: "fixed-0", question: "Still there?", result: CANCELLED }]);
});

test("close during a question: the handler answers cancelled, the session's lease is given back", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  const told = questions(handle);
  const p = handle.prompt([{ type: "text", text: "ask" }]);
  p.catch(() => {});
  await until(() => told.length === 1, 5000, "the card");
  await handle.close();
  assert.equal(handle.pendingQuestions, 0);
  assert.equal(handle.answerQuestion(told[0][1].reqId, { answer: "a.ts", wasFreeform: false }), false);
  assert.equal(s.leases.every((l) => l.released), true);
});
