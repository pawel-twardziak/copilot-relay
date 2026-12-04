// Cutting a session's view in place after its history was cut and the session stayed open (the SDK's truncate, task
// 4.3 of the ACP to SDK migration): which of the log's elements the cut removes, the turn marks the view counts on
// from, and whether the to-do rows are shown again (no DOM).
// Loaded as a classic <script> (sets globalThis.ViewCut) and via require() in tests.
"use strict";
(function () {

/**
 * Where a cut at `target` (the history cut's { ordinal, where }) starts among the log's elements, given in log order
 * as their turn marks ({ kind, turn }: markTurn's "user" with its ordinal, "reply" with its turn's, else none).
 * beforeUser: at that user message; beforeReply: right after it (the message stays, its reply goes); afterReply: at
 * the next user message, or at the end when there is none. -1 when the view has no user message of that ordinal or
 * the position is none of these three: the view does not match the history, and the window reloads it instead.
 */
function cutStart(items, { ordinal, where } = {}) {
  const user = items.findIndex((i) => i?.kind === "user" && i.turn === ordinal);
  if (user === -1) return -1;
  if (where === "beforeUser") return user;
  if (where === "beforeReply") return user + 1;
  if (where !== "afterReply") return -1;
  const next = items.findIndex((i, k) => k > user && i?.kind === "user");
  return next === -1 ? items.length : next;
}

/**
 * The turn marks after the cut, from the elements it kept (in log order, as for cutStart): the ordinal of the last
 * user message (0 when none is left), its index (-1: none), and the index of its turn's reply (-1: none, so the next
 * reply of that turn gets the fork and delete actions, as markTurn gives them).
 */
function turnAfterCut(items) {
  let user = -1;
  for (let k = items.length - 1; k >= 0; k--) {
    if (items[k]?.kind === "user") {
      user = k;
      break;
    }
  }
  if (user === -1) return { turn: 0, user: -1, reply: -1 };
  const turn = items[user].turn;
  const reply = items.findIndex((i, k) => k > user && i?.kind === "reply" && i.turn === turn);
  return { turn, user, reply };
}

/**
 * Whether the to-do rows the runtime has after the cut (`entries`, as a plan update carries them; null: not read)
 * are shown: when they differ from the last plan the kept part of the view shows (`shown`; null: none). An empty
 * list only clears a plan that is shown, as the backend's plan updates do.
 */
function showPlan(shown, entries) {
  if (!Array.isArray(entries)) return false;
  return JSON.stringify(Array.isArray(shown) ? shown : []) !== JSON.stringify(entries);
}

const ViewCut = { cutStart, turnAfterCut, showPlan };
globalThis.ViewCut = ViewCut;
if (typeof module !== "undefined") module.exports = ViewCut;
})();
