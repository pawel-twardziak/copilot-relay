// Tests for main's state of a session's credit limit and its card (electron/credit-limit.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLimitState } from "../credit-limit.mjs";

const REACHED = { kind: "cut", limit: 30, used: null, from: null, chain: null };
const CARD = { status: "open", kind: "cut", limit: 30, used: null, raised: false, from: null, chain: null };

/** A state with an open card at 30, 47.26 used (as main feeds it: the word, then the figure). */
function reachedState(extra = {}) {
  const s = createLimitState();
  s.changed(30);
  s.reached({ ...REACHED, ...extra });
  s.reached({ ...REACHED, used: 47.26, ...extra });
  return s;
}
const card = (s) => s.view().card;

test("without a reached limit there is no card, only the limit", () => {
  const s = createLimitState();
  assert.deepEqual(s.view(), { limit: null, card: null });
  s.changed(50);
  assert.deepEqual(s.view(), { limit: 50, card: null });
  assert.equal(s.blocked(), false);
});

test("reached opens a card; the figure replaces it, a word without one keeps the known figure", () => {
  const s = createLimitState();
  s.changed(30);
  s.reached(REACHED);
  assert.deepEqual(s.view(), { limit: 30, card: CARD });
  assert.equal(s.blocked(), true);
  s.reached({ ...REACHED, used: 47.26 });
  assert.deepEqual(card(s), { ...CARD, used: 47.26 });
  s.reached(REACHED);
  assert.deepEqual(card(s), { ...CARD, used: 47.26 });
});

test("the card says who waits and which chain", () => {
  const chain = { id: "s-1", origin: { kind: "relay", fromKey: "cli:x", fromName: "Bob" } };
  assert.deepEqual(card(reachedState({ from: "Bob", chain })), { ...CARD, used: 47.26, from: "Bob", chain });
});

test("a raise from elsewhere: a cut card waits for Continue, and follows the limit", () => {
  const s = reachedState();
  s.changed(80);
  assert.deepEqual(s.view(), { limit: 80, card: { ...CARD, used: 47.26, raised: true, limit: 80 } });
  assert.equal(s.blocked(), true, "until it is answered");
  s.changed(null);
  assert.deepEqual(s.view(), { limit: null, card: { ...CARD, used: 47.26, raised: true, limit: null } });
  s.changed(40); // not above the credits used
  assert.deepEqual(s.view(), { limit: 40, card: { ...CARD, used: 47.26, raised: false, limit: 40 } });
});

test("a raise from elsewhere ends a finished card", () => {
  const s = reachedState({ kind: "finished" });
  s.changed(40);
  assert.deepEqual(card(s), { ...CARD, kind: "finished", used: 47.26, limit: 40 });
  s.changed(80);
  assert.deepEqual(s.view(), { limit: 80, card: null });
  assert.equal(s.blocked(), false);
});

test("used unknown: a limit above the reached one counts as raised, also when it is lowered again after that", () => {
  const s = createLimitState();
  s.reached(REACHED);
  s.changed(80);
  assert.deepEqual(card(s), { ...CARD, raised: true, limit: 80 });
  s.changed(60);
  assert.deepEqual(card(s), { ...CARD, raised: true, limit: 60 });
});

test("Stop here keeps a stopped card, which holds until the limit is raised", () => {
  const s = reachedState();
  assert.equal(s.answered("stop"), true);
  assert.deepEqual(card(s), { ...CARD, used: 47.26, status: "stopped" });
  assert.equal(s.blocked(), true);
  assert.equal(s.answered("stop"), false, "answered already");
  s.changed(80);
  assert.deepEqual(s.view(), { limit: 80, card: null });
  assert.equal(s.blocked(), false);
});

test("Stop here on a card whose limit was raised already holds nothing", () => {
  const s = reachedState();
  s.changed(80);
  assert.equal(s.answered("stop"), true);
  assert.deepEqual(s.view(), { limit: 80, card: null });
});

test("Continue needs the raise", () => {
  const s = reachedState();
  assert.equal(s.answered("continue"), false);
  assert.deepEqual(card(s), { ...CARD, used: 47.26 });
  s.changed(80);
  assert.equal(s.answered("continue"), true);
  assert.deepEqual(s.view(), { limit: 80, card: null });
  assert.equal(s.blocked(), false);
});

test("a stopped card opens again when the limit is reached again; the late figure of the stopped one does not open it", () => {
  const s = createLimitState();
  s.reached(REACHED);
  s.answered("stop");
  s.reached({ ...REACHED, used: 47.26 });
  assert.deepEqual(card(s), { ...CARD, used: 47.26, status: "stopped" });
  s.reached(REACHED);
  assert.deepEqual(card(s), { ...CARD, used: 47.26 });
});

test("the figure of an earlier limit is not shown for a new one", () => {
  const s = reachedState();
  s.changed(80);
  s.reached({ ...REACHED, limit: 80 });
  assert.deepEqual(card(s), { ...CARD, limit: 80 });
});

test("an answer without a card is false", () => {
  const s = createLimitState();
  assert.equal(s.answered("stop"), false);
  assert.equal(s.answered("continue"), false);
});
