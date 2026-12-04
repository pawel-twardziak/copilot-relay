// Tests for backend/sdk-questions.mjs: a question of the agent as the window's card, and the SDK's answer for what the
// window sends (design section 5.1, task 4.4).
import assert from "node:assert/strict";
import { test } from "node:test";
import { answerFor, CANCELLED, questionCard } from "../backend/sdk-questions.mjs";

test("the card: the question, the choices that are text (each once, in order), free text as the request says", () => {
  const card = questionCard({ question: "Which file?", choices: ["a.ts", "", "  ", 7, "b.ts", "a.ts"], allowFreeform: false, requestId: "r1" }, { reqId: "r1" });
  assert.deepEqual(card, { reqId: "r1", question: "Which file?", choices: ["a.ts", "b.ts"], allowFreeform: false, toolCall: { toolCallId: null } });
  // the SDK's default is true
  assert.equal(questionCard({ question: "q", choices: ["x"] }, { reqId: "r" }).allowFreeform, true);
  assert.equal(questionCard({ question: "q", choices: ["x"], allowFreeform: true }, { reqId: "r" }).allowFreeform, true);
});

test("a question without choices takes words, whatever the request says; a request of no shape is an empty question", () => {
  assert.equal(questionCard({ question: "Name?", allowFreeform: false }, { reqId: "r" }).allowFreeform, true);
  assert.equal(questionCard({ question: "Name?", choices: [""], allowFreeform: false }, { reqId: "r" }).allowFreeform, true);
  assert.deepEqual(questionCard(null, { reqId: "r" }), { reqId: "r", question: "", choices: [], allowFreeform: true, toolCall: { toolCallId: null } });
  assert.equal(questionCard({ question: 42 }, { reqId: "r" }).question, "42");
});

test("the tool call and its owner, when the backend knows them, in a permission card's shape", () => {
  const card = questionCard({ question: "q" }, { reqId: "r", toolCallId: "call_1", owner: "agent-7" });
  assert.deepEqual(card.toolCall, { toolCallId: "call_1", _meta: { "github.com/copilot": { agentId: "agent-7" } } });
  assert.deepEqual(questionCard({ question: "q" }, { reqId: "r", toolCallId: "" }).toolCall, { toolCallId: null });
});

test("answers: a choice of the card, any words that are not blank, null cancels; anything else is no answer", () => {
  const card = questionCard({ question: "q", choices: ["yes", "no"], allowFreeform: false }, { reqId: "r" });
  assert.deepEqual(answerFor(card, { answer: "yes", wasFreeform: false }), { answer: "yes", wasFreeform: false });
  assert.equal(answerFor(card, { answer: "maybe", wasFreeform: false }), null, "not a choice of the card");
  // words also where the card shows no box: the keeper's refusal, and the model reads words for any question
  assert.deepEqual(answerFor(card, { answer: "  Neither, stop.  ", wasFreeform: true }), { answer: "  Neither, stop.  ", wasFreeform: true });
  assert.equal(answerFor(card, { answer: "   ", wasFreeform: true }), null, "blank words would read as a dismissal");
  assert.deepEqual(answerFor(card, null), { answer: "", wasFreeform: false });
  assert.deepEqual(answerFor(card, undefined), CANCELLED);
  for (const bad of ["yes", 1, { answer: "yes" }, { answer: 1, wasFreeform: false }, { answer: "yes", wasFreeform: "no" }]) assert.equal(answerFor(card, bad), null, JSON.stringify(bad));
  // a fresh object each time: the frozen constant is never handed out
  assert.notEqual(answerFor(card, null), CANCELLED);
  assert.ok(Object.isFrozen(CANCELLED));
});
