// The session's credit limit (docs/superpowers/specs/2026-12-21-credit-limit-design.md), without the DOM: what the
// header's field accepts, its tooltip, what the card of a reached limit shows and the line it becomes. Loaded as a
// classic <script> (sets globalThis.CreditLimit) and via require() in tests.
// Inside a function: classic scripts share their top-level names, and `figure` and `parse` are other files' too.
"use strict";

(function () {
  const MIN = 30; // the runtime refuses less
  const NO_TOOLS_FROM = 0.9; // of the limit: from there Copilot lets the agent only sum up (`copilot help limits`)
  const CONTINUE = "Continue."; // the message a raised limit goes on with

  const FIELD = { placeholder: "limit", label: "Session limit in AI credits" }; // the header's field

  const known = (n) => typeof n === "number" && Number.isFinite(n);

  /** Credits as shown: at most two decimals, no trailing zeros. */
  function figure(n) {
    return String(Number(n.toFixed(2)));
  }

  /** The typed limit: { value } (null for an empty field: no limit) or { error }, why it is not sent. A decimal comma
   *  is a point; `used`: the credits used, null while not known. */
  function parse(text, used) {
    const t = text.trim().replace(",", ".");
    if (!t) return { value: null };
    const value = /^\d+(\.\d*)?$/.test(t) ? Number(t) : NaN;
    if (!known(value)) return { error: "Enter a number of AI credits." };
    if (value < MIN) return { error: `The minimum is ${MIN} AI credits.` };
    if (known(used) && value <= used) return { error: `Already used ${figure(used)} AI credits: enter more.` };
    return { value };
  }

  /** `text` with the credits used, when known. */
  const withUsed = (text, used) => (known(used) ? `${text} · used ${figure(used)}` : text);

  /** The field's tooltip, one entry per line; `error`: why the last value was refused, or null. */
  function tooltip({ limit, used, error }) {
    return [
      ...(error ? [error] : []),
      withUsed(known(limit) ? `Limit ${figure(limit)} AI credits` : "No limit", used),
      ...(known(limit) ? [`From ${figure(limit * NO_TOOLS_FROM)} (90%) Copilot turns the agent's tools off`] : []),
      `Minimum ${MIN}, above what is used`,
      "Soft cap: one model call can go over it",
      "Empty: no limit",
    ];
  }

  /** The new limit an open card offers: as much again as the limit was, above what is used. */
  function offered({ limit, used }) {
    const spent = known(used) ? used : (limit ?? 0);
    return Math.max(Math.ceil(spent + (limit ?? 0)), MIN, Math.floor(spent) + 1);
  }

  /** What the open card (main's `card` of session:limit) shows. `field`: the new limit's field, null once the limit was
   *  raised (only `Continue.` is left to send). */
  function cardView(card) {
    const { kind, limit, used, raised, from } = card;
    const now = known(limit) ? `Limit is now ${figure(limit)} AI credits` : "No limit now";
    const reached = known(limit) ? `Limit ${figure(limit)} AI credits` : "Limit reached";
    return {
      title: "Credit limit reached",
      line: withUsed(raised ? now : reached, used),
      note: "Soft cap: one model call can go over it.",
      waiting: from && kind === "cut" ? `A message from ${from} is waiting for this reply.` : null,
      field: raised ? null : { value: String(offered(card)) },
      primary: raised ? "Continue" : kind === "finished" ? "Raise limit" : "Raise and continue",
      stop: "Stop here",
    };
  }

  /** The line an answered card becomes. */
  function doneLine({ action, limit, from }) {
    const raised = known(limit) ? `Limit raised to ${figure(limit)} AI credits.` : "Credit limit removed.";
    if (action === "raised" || action === "removed") return raised;
    if (action === "continued") return `${raised} Continuing.`;
    if (action === "stopped") return `Stopped at the credit limit${known(limit) ? ` (${figure(limit)} AI credits)` : ""}.${from ? ` No reply was sent to ${from}.` : ""}`;
    return "The session was reopened.";
  }

  const NEW_LIMIT = "New limit"; // the card's field
  const NOT_CONTINUED = "Not continued: the session is still over its limit."; // on a card whose Continue main refused

  /** Whether main's view of the limit may be applied after the one of revision `rev`: not an older one, as an answer
   *  can overtake the events sent before it. */
  const isCurrent = (view, rev) => view.rev >= rev;

  /** Main's card, without the sender who waits and the chain once that chain (`ended`: its id) is over in the window. */
  const withoutChain = (card, ended) => (card?.chain && card.chain.id === ended ? { ...card, from: null, chain: null } : card);

  const CreditLimit = { CONTINUE, NEW_LIMIT, NOT_CONTINUED, FIELD, parse, figure, tooltip, cardView, doneLine, isCurrent, withoutChain };
  globalThis.CreditLimit = CreditLimit;
  if (typeof module !== "undefined") module.exports = CreditLimit;
})();
