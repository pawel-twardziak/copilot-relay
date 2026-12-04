// Tests for renderer/question-card.js: the pure part of the card of a question from the agent (design section 5.1).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { answerFor, questionCard } from "../backend/sdk-questions.mjs";

const require = createRequire(import.meta.url);
const QuestionCard = require("../renderer/question-card.js");

test("what the card shows: the question, the choices that are text (each once), a text box as main says", () => {
  assert.deepEqual(QuestionCard.view({ question: "Which?", choices: ["a", " ", "b", "a", 3], allowFreeform: false }), { question: "Which?", choices: ["a", "b"], allowFreeform: false });
  assert.deepEqual(QuestionCard.view({ question: "Which?", choices: ["a"] }), { question: "Which?", choices: ["a"], allowFreeform: true });
  // a question without choices takes words: nothing else could answer it
  assert.deepEqual(QuestionCard.view({ question: "Name?", choices: [], allowFreeform: false }), { question: "Name?", choices: [], allowFreeform: true });
  assert.deepEqual(QuestionCard.view(), { question: "", choices: [], allowFreeform: true });
});

test("answers: a choice as it reads, words without the blanks at their ends; no words, no answer", () => {
  assert.deepEqual(QuestionCard.choiceAnswer("b.ts"), { answer: "b.ts", wasFreeform: false });
  assert.deepEqual(QuestionCard.textAnswer("  only src/app.ts \n"), { answer: "only src/app.ts", wasFreeform: true });
  for (const none of ["", "   ", "\n", null, undefined, 5]) assert.equal(QuestionCard.textAnswer(none), null, JSON.stringify(none));
});

test("the card's answers are answers the backend takes, for the card main sent", () => {
  const card = questionCard({ question: "Which?", choices: ["a", "b"], allowFreeform: true }, { reqId: "r" });
  const shown = QuestionCard.view(card);
  for (const c of shown.choices) assert.deepEqual(answerFor(card, QuestionCard.choiceAnswer(c)), { answer: c, wasFreeform: false });
  assert.deepEqual(answerFor(card, QuestionCard.textAnswer(" neither ")), { answer: "neither", wasFreeform: true });
});

test("the line of a done card: the answer on one line, a long one cut; why main took it away", () => {
  assert.equal(QuestionCard.answeredLabel({ answer: "yes", wasFreeform: false }), "→ yes");
  assert.equal(QuestionCard.answeredLabel({ answer: "two\nlines", wasFreeform: true }), "→ two lines");
  const long = QuestionCard.answeredLabel({ answer: "x".repeat(500), wasFreeform: true });
  assert.equal(long, `→ ${"x".repeat(199)}…`);
  assert.equal(QuestionCard.doneLabel("cancelled"), "→ cancelled");
  assert.equal(QuestionCard.doneLabel("ended"), "→ no longer asked");
  assert.equal(QuestionCard.doneLabel(undefined), "→ no longer asked");
});
