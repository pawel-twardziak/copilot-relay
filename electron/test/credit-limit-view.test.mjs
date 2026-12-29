// Tests for renderer/credit-limit.js: the pure part of the header's credit limit field, its tooltip and the card of a
// reached limit (docs/superpowers/specs/2026-12-21-credit-limit-design.md).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { cardView, CONTINUE, doneLine, figure, isCurrent, parse, tooltip, withoutChain } = require("../renderer/credit-limit.js");

test("a figure has at most two decimals and no trailing zeros; the continue message", () => {
  assert.deepEqual([47.2649, 50, 50.5, 8.4].map(figure), ["47.26", "50", "50.5", "8.4"]);
  assert.equal(CONTINUE, "Continue.");
});
test("parse accepts a decimal comma, blanks around it and an empty field", () => {
  assert.deepEqual(parse(" 50,5 ", 8.42), { value: 50.5 });
  assert.deepEqual(parse("  ", 8.42), { value: null });
  assert.deepEqual(parse("50", null), { value: 50 });
});
test("parse refuses with the reason", () => {
  assert.deepEqual(parse("abc", 0), { error: "Enter a number of AI credits." });
  assert.deepEqual(parse("-5", 0), { error: "Enter a number of AI credits." });
  assert.deepEqual(parse("29.9", 0), { error: "The minimum is 30 AI credits." });
  assert.deepEqual(parse("47.26", 47.26), { error: "Already used 47.26 AI credits: enter more." });
});
test("tooltip", () => {
  const rules = ["Minimum 30, above what is used", "Soft cap: one model call can go over it", "Empty: no limit"];
  assert.deepEqual(tooltip({ limit: 50, used: 8.4216, error: null }), ["Limit 50 AI credits · used 8.42", "From 45 (90%) Copilot turns the agent's tools off", ...rules]);
  assert.equal(tooltip({ limit: 3500, used: null, error: null })[1], "From 3150 (90%) Copilot turns the agent's tools off");
  assert.deepEqual(tooltip({ limit: null, used: null, error: "The minimum is 30 AI credits." }), ["The minimum is 30 AI credits.", "No limit", ...rules]);
});
test("card view", () => {
  const card = { status: "open", kind: "cut", limit: 30, used: 47.26, raised: false, from: "Anna", chain: null };
  assert.deepEqual(cardView(card), {
    title: "Credit limit reached", line: "Limit 30 AI credits · used 47.26", note: "Soft cap: one model call can go over it.",
    waiting: "A message from Anna is waiting for this reply.", field: { value: "78" }, primary: "Raise and continue", stop: "Stop here",
  });
  // a finished reply went its way: nobody waits for it
  const finished = cardView({ ...card, kind: "finished" });
  assert.deepEqual([finished.primary, finished.waiting], ["Raise limit", null]);
  const raised = cardView({ ...card, raised: true, limit: 80 });
  assert.deepEqual([raised.field, raised.primary, raised.line], [null, "Continue", "Limit is now 80 AI credits · used 47.26"]);
  assert.equal(cardView({ ...card, raised: true, limit: null }).line, "No limit now · used 47.26");
});
test("card view without used", () => {
  const v = cardView({ status: "open", kind: "cut", limit: 30, used: null, raised: false, from: null, chain: null });
  assert.deepEqual([v.line, v.field.value, v.waiting], ["Limit 30 AI credits", "60", null]); // twice the limit
});
test("a view older than the last one applied is ignored: answers overtake events", () => {
  // the window's rule over a run of arrivals: what it shows at the end
  const show = (views) => views.reduce((at, view) => (isCurrent(view, at.rev) ? view : at), { rev: 0, card: null });
  const reached = { rev: 4, limit: 30, card: { status: "open", raised: false } };
  const raised = { rev: 5, limit: 80, card: { status: "open", raised: true } };
  const continued = { rev: 6, limit: 80, card: null };
  assert.equal(show([reached, continued, raised]), continued, "a late raise does not open the card again");
  assert.equal(show([reached, raised, continued]), continued);
  assert.equal(show([reached, { ...reached }]).rev, 4); // an answer with what an event brought
});
test("a card whose reply chain has ended waits for nobody", () => {
  const card = { status: "open", kind: "cut", limit: 30, used: 47.26, raised: false, from: "Bob", chain: { id: "c1", origin: {} } };
  assert.deepEqual(withoutChain(card, "c1"), { ...card, from: null, chain: null });
  assert.equal(cardView(withoutChain(card, "c1")).waiting, null);
  assert.equal(withoutChain(card, "c0"), card);
  assert.equal(withoutChain(card, null), card);
  const alone = { ...card, from: null, chain: null };
  assert.equal(withoutChain(alone, null), alone);
  assert.equal(withoutChain(null, "c1"), null);
});
test("done lines", () => {
  assert.equal(doneLine({ action: "raised", limit: 80 }), "Limit raised to 80 AI credits.");
  assert.equal(doneLine({ action: "removed" }), "Credit limit removed.");
  assert.equal(doneLine({ action: "continued", limit: 80 }), "Limit raised to 80 AI credits. Continuing.");
  assert.equal(doneLine({ action: "continued", limit: null }), "Credit limit removed. Continuing.");
  assert.equal(doneLine({ action: "stopped", limit: 30, from: null }), "Stopped at the credit limit (30 AI credits).");
  assert.equal(doneLine({ action: "stopped", limit: 30, from: "Anna" }), "Stopped at the credit limit (30 AI credits). No reply was sent to Anna.");
  assert.equal(doneLine({ action: "reopened" }), "The session was reopened.");
});
