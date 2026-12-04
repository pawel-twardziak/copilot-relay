// The card of a question from the agent (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 5.1), without
// the DOM: what the card shows of main's payload, the answers its buttons and its text box send, and the line a card
// shows when it is done. Loaded as a classic <script> (sets globalThis.QuestionCard) and via require() in tests.
"use strict";

const LABEL_MAX = 200; // the longest answer a done card repeats

/** What the card shows: the question, the choices (texts that are not blank, each once) and whether it takes words
 *  (a question without choices always does: nothing else could answer it). Everything is model-written: plain text. */
function view({ question, choices, allowFreeform } = {}) {
  const list = [...new Set((Array.isArray(choices) ? choices : []).filter((c) => typeof c === "string" && c.trim()))];
  return { question: typeof question === "string" ? question : String(question ?? ""), choices: list, allowFreeform: allowFreeform !== false || list.length === 0 };
}

/** The answer of a choice's button. */
function choiceAnswer(choice) {
  return { answer: String(choice), wasFreeform: false };
}

/** The answer of the text box: the text without the blanks at its ends; null while there is none (Send is off). */
function textAnswer(text) {
  const t = typeof text === "string" ? text.trim() : "";
  return t ? { answer: t, wasFreeform: true } : null;
}

/** The line of a card whose answer went: "→ <answer>" on one line, a long answer cut. */
function answeredLabel(answer) {
  const one = String(answer?.answer ?? "").replace(/\s+/g, " ").trim();
  return `→ ${one.length > LABEL_MAX ? `${one.slice(0, LABEL_MAX - 1)}…` : one}`;
}

/** The line of a card main took away: a Stop cancelled the question, or Copilot ended it (another window answered it,
 *  or the turn it belonged to ended). */
function doneLabel(reason) {
  return reason === "cancelled" ? "→ cancelled" : "→ no longer asked";
}

/** Whether a new card takes the focus (its text box, else its first choice): in the session shown, while the
 *  composer is empty and has the focus or nothing has (`focused`: "composer", "none" or "other"). A draft, a dialog
 *  or the find bar keep it. */
function takesFocus({ active, draft, focused }) {
  return Boolean(active) && !String(draft ?? "").trim() && (focused === "composer" || focused === "none");
}

/** What Esc does on the card: "none" while an input method composes, "clear" when the answer box it was pressed in
 *  has text (the words go, the turn goes on), else "stop" (the turn stops, as Esc in the composer). */
function escapeAction({ boxText, composing }) {
  if (composing) return "none";
  return boxText ? "clear" : "stop";
}

const QuestionCard = { view, choiceAnswer, textAnswer, answeredLabel, doneLabel, takesFocus, escapeAction };
globalThis.QuestionCard = QuestionCard;
if (typeof module !== "undefined") module.exports = QuestionCard;
