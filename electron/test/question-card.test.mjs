// Tests for renderer/question-card.js: the pure part of the card of a question from the agent (design section 5.1),
// and the card's wiring in renderer/app.js, read from its text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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

test("the card takes the focus in the session shown, when the composer is empty and has it or nothing has", () => {
  assert.equal(QuestionCard.takesFocus({ active: true, draft: "", focused: "composer" }), true);
  assert.equal(QuestionCard.takesFocus({ active: true, draft: "  \n", focused: "none" }), true);
  assert.equal(QuestionCard.takesFocus({ active: false, draft: "", focused: "composer" }), false, "another session is shown");
  assert.equal(QuestionCard.takesFocus({ active: true, draft: "half a sentence", focused: "composer" }), false, "a draft");
  assert.equal(QuestionCard.takesFocus({ active: true, draft: "", focused: "other" }), false, "a dialog or the find bar");
});

test("Esc on the card: clears the words of the answer box, else stops; nothing while an input method composes", () => {
  assert.equal(QuestionCard.escapeAction({ boxText: "src/c.ts", composing: false }), "clear");
  assert.equal(QuestionCard.escapeAction({ boxText: " ", composing: false }), "clear", "what the box shows goes first");
  assert.equal(QuestionCard.escapeAction({ boxText: "", composing: false }), "stop");
  assert.equal(QuestionCard.escapeAction({ boxText: "src/c.ts", composing: true }), "none");
  assert.equal(QuestionCard.escapeAction({ boxText: "", composing: true }), "none");
});

// ---- the card in app.js (no DOM harness: its wiring is read from the text, as main-sdk-backend.test.mjs reads main)

const appJs = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "renderer", "app.js"), "utf8").replace(/\r\n/g, "\n");
/** The text of a method of a class in app.js: from its first line to its closing brace at the same indentation. */
function method(start) {
  const at = appJs.indexOf(`\n  ${start}`);
  assert.notEqual(at, -1, `not found: ${start}`);
  const end = appJs.indexOf("\n  }\n", at);
  return appJs.slice(at, end + 4);
}

test("app.js: a question card that goes unanswered cancels its question; main's end of it takes it away", () => {
  const q = method("question({ reqId, question, choices, allowFreeform, toolCall }) {");
  // a Stop, the end of the turn, a mid-turn switch, a dead session: main still holds the question open
  assert.match(q, /card\._dismiss = \(label = "→ turn ended"\) => \{\n\s+if \(!settled\) api\.answerQuestion\(this\.sessionId, reqId, null\)\.catch\(\(\) => \{\}\);/);
  assert.match(q, /card\._done = \(reason\) => finish\(QuestionCard\.doneLabel\(reason\)\);/);
  assert.match(q, /card\._pending = \{ kind: "question", id: reqId \};\n\s+card\._reqId = reqId;/);
  assert.match(q, /taken = await api\.answerQuestion\(this\.sessionId, reqId, answer\);/);
  assert.doesNotMatch(q, /answerPermission/);
  assert.match(method("questionDone({ reqId, reason }) {"), /for \(const card of \[\.\.\.this\.openCards\]\) if \(card\._pending\?\.kind === "question" && card\._reqId === reqId\) card\._done\?\.\(reason\);/);
});

test("app.js: the card's focus and Esc", () => {
  const q = method("question({ reqId, question, choices, allowFreeform, toolCall }) {");
  // Esc: escapeAction decides; words in the box go without stopping the turn and without reaching other handlers
  assert.match(
    q,
    /if \(ev\.key !== "Escape" \|\| ev\.repeat\) return;\n\s+const act = QuestionCard\.escapeAction\(\{ boxText: ev\.target === input \? input\.value : "", composing: ev\.isComposing \}\);\n\s+if \(act === "none"\) return;\n\s+ev\.preventDefault\(\);\n\s+if \(act === "clear"\) \{\n\s+ev\.stopPropagation\(\);\n\s+input\.value = "";\n\s+sendBtn\.disabled = true;\n\s+\} else if \(this\.busy\) this\.cancel\(\);/,
  );
  // the focus as takesFocus says: the text box, else the card itself (never a choice a stray key would press), and a
  // log scrolled up is not scrolled
  assert.match(q, /h\("div", \{ class: "perm question", tabindex: "-1" \},/);
  assert.match(q, /if \(QuestionCard\.takesFocus\(\{ active: activeId === this\.sessionId, draft: this\.input\.value, focused \}\)\) \(input \?\? card\)\.focus\(\{ preventScroll: !this\.follow \}\);/);
  assert.doesNotMatch(q, /buttons\[\d\]\)?\??\.focus/);
  // a card that closes with the focus in it gives it back to the composer of the session shown
  assert.match(q, /const hadFocus = card\.contains\(document\.activeElement\);[^\n]*\n(?:.*\n){1,4}\s+if \(hadFocus && activeId === this\.sessionId && !this\.dead\) this\.input\.focus\(\);\n\s+\};/);
});

test("app.js: a mid-turn switch answers only permission cards as permissions; a question card cancels its own", () => {
  const sw = method("switchPoint(");
  assert.match(sw, /if \(card\._pending\?\.kind === "permission"\) api\.answerPermission\(this\.sessionId, card\._reqId, null\)\.catch\(\(\) => \{\}\);\n\s+card\._dismiss\("→ interrupted"\);/);
  assert.equal(sw.match(/answerPermission/g).length, 1);
  // a subagent's card stays (the interruption is the main agent's), and so does a card of a tool the switch kept
  assert.match(sw, /if \(!card\._dismiss \|\| card\._agentId \|\| \(card\._toolCallId != null && !dropped\.has\(card\._toolCallId\)\)\) continue;/);
});

test("app.js: nothing queued goes out mid-turn while a question card is open", () => {
  const boundary = method("toolBoundary(u) {");
  // a subagent's card kept from an earlier turn does not hold the queue of later turns
  // and a plan-mode exit request's card (design 5.2) holds it as a question's does
  assert.match(boundary, /const asking = \[\.\.\.this\.openCards\]\.some\(\(c\) => \(c\._pending\?\.kind === "question" \|\| c\._pending\?\.kind === "planExit"\) && !c\._agentId\);/);
  assert.match(boundary, /const s = \{ [^}]*\basking, [^}]*\};\n\s+if \(MessageQueue\.canDeliverMidTurn\(s\)\) this\.deliverMidTurn\(\);/);
});
