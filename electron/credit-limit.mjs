// Main's state of a session's credit limit (design 2026-12-21-credit-limit): the limit as the handle tracks it and the
// card of a reached one, kept until it is answered, so a view rebuilt after a switch or a reload shows it again. Pure:
// main feeds it the handle's events and the window's answers and sends its view() as `session:limit`.

/** The error of a cache keeper turn the limit stopped; main says it in a notice of its own. */
export const KEEPER_LIMIT_ERROR = "credit limit reached";

// one count for the app's run: the state of a session whose Copilot started again is newer than the one before it
let revisions = 0;

export function createLimitState() {
  let rev = ++revisions; // the view's: the window ignores one older than the last it applied
  let limit = null;
  let card = null; // { status, kind, limit, used, raised, from, chain }
  let reachedLimit = null; // the limit the card was opened for: `card.limit` follows the changes

  /** Whether `value` lets the session go on: above the credits used or, when those are not known, above the limit that
   *  was reached. */
  const lifts = (value) => value === null || value > (card.used ?? reachedLimit ?? 0);

  return {
    /** The session is over its limit. It comes twice (the handle's `limitReached`): at once with `used` null, then with
     *  the figure when it could be read. */
    reached({ kind, limit: at, used, from, chain }) {
      rev = ++revisions;
      if (used !== null && card?.status === "stopped") {
        card = { ...card, used }; // the late figure of a card answered meanwhile
        return;
      }
      // the last figure stays until the new one is read, unless the limit was raised since
      const known = card && !card.raised && card.limit === at ? card.used : null;
      limit = reachedLimit = at;
      card = { status: "open", kind, limit: at, used: used ?? known, raised: false, from, chain };
    },
    /** The limit is another one, whoever changed it. */
    changed(value) {
      rev = ++revisions;
      limit = value;
      if (!card) return;
      const lifted = lifts(value);
      // only a cut turn still waits for its `Continue.`
      if (lifted && (card.kind === "finished" || card.status === "stopped")) card = null;
      else card = { ...card, limit: value, raised: lifted };
    },
    /** The window's answer; false when there is no open card, or for "continue" before a raise. */
    answered(answer) {
      if (card?.status !== "open") return false;
      if (answer === "continue" && !card.raised) return false;
      rev = ++revisions;
      // stopped after a raise: nothing is left to hold
      card = answer === "stop" && !card.raised ? { ...card, status: "stopped" } : null;
      return true;
    },
    view: () => ({ rev, limit, card }),
    /** Whether the session waits for an answer or a raise: its queue and the cache keeper do nothing. */
    blocked: () => card !== null,
  };
}
