// What main does with a session's permission request (design section 5, rules 2 and 3), and with a question of the
// agent (section 5.1), before the window sees it. Pure, so the order is tested without Electron.
import { isRelayTool } from "./delegation.mjs";

/** The answer a question of the agent gets in a keeper turn (design 5.1): nobody is there to answer it. Words, so the
 *  model reads them whatever the question offered. */
export const KEEPER_QUESTION_ANSWER = Object.freeze({
  answer: "Nobody can answer now: this is an automatic keep-alive turn and the user is away. Do not ask questions in it; end the turn.",
  wasFreeform: true,
});

/**
 * `keeping`: a keeper turn runs (the user is away). Returns { action: "refuse", answer } (answered at once with
 * KEEPER_QUESTION_ANSWER, no card, and the keeper turn is stopped, as for a permission request) or { action: "show" }.
 */
export function routeQuestion({ keeping = false } = {}) {
  return keeping ? { action: "refuse", answer: { ...KEEPER_QUESTION_ANSWER } } : { action: "show" };
}

/**
 * `keeping`: a keeper turn runs (the user is away). `relayOn`: the session is connected to the relay. `card`: the
 * handle's `permission` event. `title`: the tool's title as main knows it (the tool_call update's, else the card's).
 * Returns { action: "refuse" } (the keeper turn: answered as dismissed and stopped), { action: "approve", optionId }
 * (the relay's own tool, run without asking, as with the terminal extension) or { action: "show" }.
 *
 * An SDK card says itself whether it is the relay's (`relay`, checked by server, tool and config source): its title
 * approves nothing, since a repository's own server named "relay" gets the same title. An ACP card has no `relay`
 * field and keeps today's title rule (it goes with the ACP backend, task 3.33).
 */
export function routePermission({ keeping = false, relayOn = false, card, title }) {
  if (keeping) return { action: "refuse" };
  const relayTool = typeof card?.relay === "boolean" ? card.relay : isRelayTool(title);
  if (relayOn && relayTool) {
    const opt = card?.options?.find((o) => o.kind === "allow_once");
    if (opt) return { action: "approve", optionId: opt.optionId };
  }
  return { action: "show" };
}
