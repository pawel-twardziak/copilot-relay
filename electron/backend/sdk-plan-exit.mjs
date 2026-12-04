// Plan-mode exit requests (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 5.2, task 4.5): the SDK's
// exit-plan-mode request (`interaction.onExitPlanModeRequest`, the model's `exit_plan_mode` tool) as the card the
// window shows, and the SDK's decision for what the window sends back. Pure: no SDK, no I/O.
//
// The request is `{ summary, planContent?, actions, recommendedAction, requestId? }` and the decision `{ approved,
// selectedAction?, feedback? }` (types.d.ts ExitPlanModeRequest, ExitPlanModeResult) [types]. One run had a request
// (fixture plan-mode, answered with a rejection and feedback); no run approved one.
import { feedbackText } from "./sdk-permissions.mjs";
import { askToolCall, text, texts } from "./sdk-questions.mjs";

/**
 * What a cancel answers: a Stop, the close, the runtime's end, Copilot's own end of the request, a card that went
 * unanswered. The decision has no cancel; a plan not approved, without words, is the closest: the session stays in
 * plan mode. What the model is told for it was never run (backlog); with feedback it is "Plan not approved. User
 * feedback: …" (fixture plan-mode).
 */
export const CANCELLED = Object.freeze({ approved: false });

/**
 * The card of a request: `{ reqId, summary, planContent, actions, recommendedAction, toolCall }`. `actions` are the
 * request's texts that are not blank, each once, in order: what an approval may select (`exit_only`, `interactive`,
 * `autopilot`, `autopilot_fleet` in the types; ["autopilot", "interactive", "exit_only"] in the run).
 * `recommendedAction` is the request's when it is one of them, else null. `toolCall` as a question's card: the tool
 * call and owner from the request's `exit_plan_mode.requested` event, when it came before the request (the request
 * names neither).
 */
export function planExitCard(request, { reqId, toolCallId = null, owner = null } = {}) {
  const r = request && typeof request === "object" ? request : {};
  const actions = texts(r.actions);
  return {
    reqId,
    summary: text(r.summary),
    planContent: text(r.planContent),
    actions,
    recommendedAction: actions.includes(r.recommendedAction) ? r.recommendedAction : null,
    toolCall: askToolCall(toolCallId, owner),
  };
}

/**
 * The SDK's decision for what the window (or main) sends for `card`, in the shapes ExitPlanModeResult allows:
 * - null or undefined cancels (CANCELLED);
 * - `{ approved: true, selectedAction }`: the action must be one the card offers; a card that offers none takes
 *   `{ approved: true }` without one (and nothing else);
 * - `{ approved: false, feedback? }`: the plan is kept, with the words for the model (feedbackText: trimmed, at most
 *   FEEDBACK_MAX characters; blank words are none).
 * An approval carries no feedback (the card has no field for it). Returns null for anything else: no decision the
 * request can take, so it stays open.
 */
export function decisionFor(card, decision) {
  if (decision == null) return { ...CANCELLED };
  if (typeof decision !== "object" || typeof decision.approved !== "boolean") return null;
  if (!decision.approved) {
    const why = feedbackText(decision.feedback);
    return why ? { approved: false, feedback: why } : { approved: false };
  }
  const actions = Array.isArray(card?.actions) ? card.actions : [];
  if (decision.selectedAction == null) return actions.length ? null : { approved: true };
  return actions.includes(decision.selectedAction) ? { approved: true, selectedAction: decision.selectedAction } : null;
}
