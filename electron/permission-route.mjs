// What main does with a session's permission request (design section 5, rules 2 and 3), and with a question of the
// agent (section 5.1) or a plan-mode exit request (5.2), before the window sees it. Pure, so the order is tested
// without Electron.
import { isRelayTool } from "./delegation.mjs";

/** The answer a question of the agent gets in a keeper turn (design 5.1): nobody is there to answer it. Words, so the
 *  model reads them whatever the question offered. */
export const KEEPER_QUESTION_ANSWER = Object.freeze({
  answer: "Nobody can answer now: this is an automatic keep-alive turn and the user is away. Do not ask questions in it; end the turn.",
  wasFreeform: true,
});

/** The decision a plan-mode exit request gets in a keeper turn (design 5.2): the plan is kept, with words that say
 *  why, so the model stays in plan mode and ends the turn. */
export const KEEPER_PLAN_EXIT_ANSWER = Object.freeze({
  approved: false,
  feedback: "Nobody can answer now: this is an automatic keep-alive turn and the user is away. Stay in plan mode and end the turn.",
});

/** What the agent asks in a keeper turn is refused with `answer` (a copy); otherwise the window shows it. */
const keeperRoute = (keeping, answer) => (keeping ? { action: "refuse", answer: { ...answer } } : { action: "show" });

/**
 * `keeping`: a keeper turn runs (the user is away). Returns { action: "refuse", answer } (answered at once with
 * KEEPER_QUESTION_ANSWER, no card, and the keeper turn is stopped, as for a permission request) or { action: "show" }.
 */
export function routeQuestion({ keeping = false } = {}) {
  return keeperRoute(keeping, KEEPER_QUESTION_ANSWER);
}

/** A plan-mode exit request (design 5.2), as routeQuestion: refused in a keeper turn with KEEPER_PLAN_EXIT_ANSWER. */
export function routePlanExit({ keeping = false } = {}) {
  return keeperRoute(keeping, KEEPER_PLAN_EXIT_ANSWER);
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
