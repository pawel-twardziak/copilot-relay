// Tests for cutting a session's view in place after a truncate that left the session open (electron/renderer/view-cut.js,
// task 4.3 of the ACP to SDK migration).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const VC = createRequire(import.meta.url)("../renderer/view-cut.js");

// a log as markTurn marks it: a system line, three turns (the second without a reply element), a card, a plan
const user = (turn) => ({ kind: "user", turn });
const reply = (turn) => ({ kind: "reply", turn });
const other = () => ({});
const LOG = [other(), user(1), reply(1), other(), user(2), other(), user(3), reply(3), other(), other()];
//          0        1        2         3        4        5        6        7         8        9

test("cutStart: before a message removes it and everything after it; before its reply keeps the message", () => {
  assert.equal(VC.cutStart(LOG, { ordinal: 1, where: "beforeUser" }), 1);
  assert.equal(VC.cutStart(LOG, { ordinal: 3, where: "beforeUser" }), 6);
  assert.equal(VC.cutStart(LOG, { ordinal: 1, where: "beforeReply" }), 2);
  // a turn whose reply is not a marked element (a plan, a line, an error came first): all after the message goes
  assert.equal(VC.cutStart(LOG, { ordinal: 2, where: "beforeReply" }), 5);
  assert.equal(VC.cutStart(LOG, { ordinal: 3, where: "beforeReply" }), 7);
});

test("cutStart: after a reply starts at the next message; after the last one nothing is removed", () => {
  assert.equal(VC.cutStart(LOG, { ordinal: 1, where: "afterReply" }), 4);
  assert.equal(VC.cutStart(LOG, { ordinal: 3, where: "afterReply" }), LOG.length);
});

test("cutStart: a message the view does not have, or a position it does not know, is -1 (the view is reloaded)", () => {
  assert.equal(VC.cutStart(LOG, { ordinal: 4, where: "beforeUser" }), -1);
  assert.equal(VC.cutStart(LOG, { ordinal: 0, where: "beforeUser" }), -1);
  assert.equal(VC.cutStart(LOG, { ordinal: 1, where: "somewhere" }), -1);
  assert.equal(VC.cutStart(LOG, {}), -1);
  assert.equal(VC.cutStart([], { ordinal: 1, where: "beforeUser" }), -1);
  // a reply's mark is not its message: the ordinal is found on the user message only
  assert.equal(VC.cutStart([other(), reply(1)], { ordinal: 1, where: "beforeReply" }), -1);
});

test("turnAfterCut: the marks count on from the last message kept, with its reply when it was kept", () => {
  assert.deepEqual(VC.turnAfterCut(LOG.slice(0, 6)), { turn: 2, user: 4, reply: -1 }, "before message 3: turn 2 had no reply element");
  assert.deepEqual(VC.turnAfterCut(LOG.slice(0, 4)), { turn: 1, user: 1, reply: 2 }, "before message 2: turn 1 keeps its reply");
  assert.deepEqual(VC.turnAfterCut(LOG.slice(0, 7)), { turn: 3, user: 6, reply: -1 }, "before the reply of 3: the next reply gets the actions");
  assert.deepEqual(VC.turnAfterCut(LOG.slice(0, 1)), { turn: 0, user: -1, reply: -1 }, "before message 1: no turn left");
  assert.deepEqual(VC.turnAfterCut([]), { turn: 0, user: -1, reply: -1 });
  // only the reply of the last turn counts; one of an earlier turn after it does not (a late answer)
  assert.deepEqual(VC.turnAfterCut([user(1), user(2), reply(1)]), { turn: 2, user: 1, reply: -1 });
});

test("showPlan: the rows after the cut are shown when they differ from the last plan kept; an empty list only clears one", () => {
  const a = [{ content: "Step one", status: "pending" }];
  const b = [{ content: "Step one", status: "completed" }];
  assert.equal(VC.showPlan(null, a), true, "no plan kept");
  assert.equal(VC.showPlan(a, a), false, "the same rows are shown already");
  assert.equal(VC.showPlan(a, b), true);
  assert.equal(VC.showPlan(a, []), true, "the kept plan is cleared");
  assert.equal(VC.showPlan(null, []), false, "nothing to clear");
  assert.equal(VC.showPlan([], []), false);
  assert.equal(VC.showPlan(a, null), false, "not read: the view keeps what it shows");
  assert.equal(VC.showPlan(null, undefined), false);
});

// ---- dropTurn: a user message the history does not have leaves the turn count (task 4.7) ---------------------------

/** The items after applying a plan of VC.dropTurn, as app.js dropTurn changes the elements. */
function applyDrop(items, plan) {
  return items.map((i, k) => {
    if (plan.strip.includes(k)) return {};
    if (k === plan.toPrevious) return { kind: "reply", turn: items[plan.prev].turn };
    return plan.renumber.includes(k) ? { ...i, turn: i.turn - 1 } : i;
  });
}

test("dropTurn: two steered messages a Stop left unread: the earlier drop keeps the latest turn's reply mark; the later one gives its reply back to the turn before only when that has none", () => {
  // A (1) with its reply, then S1 (2) and S2 (3) typed during A's turn; A's output after S2 was marked S2's reply
  const log = [user(1), reply(1), user(2), user(3), reply(3)];
  const first = VC.dropTurn(log, 2, { replyToPrevious: true });
  assert.deepEqual([first.strip, first.toPrevious, first.renumber], [[2], -1, [3, 4]]);
  assert.deepEqual(first.marks, { turn: 2, user: 3, reply: 4 }, "S2 (now 2) keeps its reply: its next output gets no second mark");
  const after = applyDrop(log, first);
  assert.deepEqual(after, [user(1), reply(1), {}, user(2), reply(2)]);
  // S2: A already has its reply, so S2's goes with it
  const second = VC.dropTurn(after, 3, { replyToPrevious: true });
  assert.deepEqual([second.strip, second.toPrevious, second.renumber], [[3, 4], -1, []]);
  assert.deepEqual(second.marks, { turn: 1, user: 0, reply: 1 });
});

test("dropTurn: the latest message dropped gives the turn before its marks back; with replyToPrevious the output after it becomes that turn's reply", () => {
  // S steered before A showed any reply: A's output after S was marked S's reply
  const log = [other(), user(1), user(2), reply(2), other()];
  const unread = VC.dropTurn(log, 2, { replyToPrevious: true });
  assert.deepEqual([unread.strip, unread.toPrevious, unread.prev, unread.renumber], [[2], 3, 1, []]);
  assert.deepEqual(unread.marks, { turn: 1, user: 1, reply: 3 });
  assert.deepEqual(applyDrop(log, unread), [other(), user(1), {}, reply(1), other()]);
  // a CLI command's output is its own (not in the history): stripped, and A's next reply block gets the mark
  const command = VC.dropTurn(log, 2);
  assert.deepEqual([command.strip, command.toPrevious], [[2, 3], -1]);
  assert.deepEqual(command.marks, { turn: 1, user: 1, reply: -1 });
  // a CLI command after a whole turn: the turn before keeps its reply, as before the change
  const after = VC.dropTurn([user(1), reply(1), user(2), reply(2)], 2);
  assert.deepEqual([after.strip, after.marks], [[2, 3], { turn: 1, user: 0, reply: 1 }]);
  // the first message of the view: nothing is left to count on from
  assert.deepEqual(VC.dropTurn([other(), user(1), reply(1)], 1, { replyToPrevious: true }).marks, { turn: 0, user: -1, reply: -1 });
});

test("dropTurn: anything but a user message changes nothing", () => {
  assert.equal(VC.dropTurn(LOG, 2), null);
  assert.equal(VC.dropTurn(LOG, 0), null);
  assert.equal(VC.dropTurn(LOG, 99), null);
});
