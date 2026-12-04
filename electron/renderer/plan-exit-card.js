// The card of a plan-mode exit request (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 5.2), without
// the DOM: what the card shows of main's payload, the decisions its buttons and its feedback field send, the lines of
// a done card and what Esc does. The focus rule and the lines of a card main took away are the question card's
// (question-card.js). Loaded as a classic <script> after question-card.js (sets globalThis.PlanExitCard) and via
// require() in tests.
"use strict";

(() => {
  const Asked = globalThis.QuestionCard ?? require("./question-card.js");

  /** The buttons of the actions Copilot offers (ExitPlanModeAction of the SDK's types), in the Mode select's words. */
  const ACTIONS = {
    interactive: { label: "Implement in Agent mode", title: "Leave plan mode and implement the plan in Agent mode" },
    autopilot: { label: "Implement on Autopilot", title: "Leave plan mode and implement the plan on Autopilot" },
    autopilot_fleet: { label: "Implement on Autopilot, in parallel", title: "Leave plan mode and implement the plan on Autopilot with parallel workers" },
    exit_only: { label: "Leave plan mode only", title: "Leave plan mode without starting to implement the plan" },
  };

  const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));

  /**
   * What the card shows: the summary (plain text), the plan (Markdown, for the app's sanitized rendering) and a
   * button per action Copilot offers (texts that are not blank, each once, in order), the recommended one marked; an
   * action this window has no words for is named as it is. A request that offers none gets one "Approve" button
   * (action null). Everything is model-written.
   */
  function view({ summary, planContent, actions, recommendedAction } = {}) {
    const list = [...new Set((Array.isArray(actions) ? actions : []).filter((a) => typeof a === "string" && a.trim()))];
    const buttons = list.map((action) => ({
      action,
      label: ACTIONS[action]?.label ?? `Approve: ${action}`,
      title: ACTIONS[action]?.title ?? `Leave plan mode (${action})`,
      recommended: action === recommendedAction,
    }));
    if (!buttons.length) buttons.push({ action: null, label: "Approve", title: "Leave plan mode", recommended: true });
    return { summary: str(summary), planContent: str(planContent), buttons };
  }

  /** The decision of an action's button: an approval that selects it (none for the "Approve" of a request without
   *  actions). */
  function approval(action) {
    return action == null ? { approved: true } : { approved: true, selectedAction: String(action) };
  }

  /** The line of a card approved with `button`. */
  function approvedLabel(button) {
    return `→ ${button?.label ?? "Approve"}`;
  }

  /** "Keep planning with feedback…": the decision for the text typed (the plan is kept, Copilot's model reads the text,
   *  trimmed) and the line of the done card, the text on one line, a long one cut. A blank text keeps the plan
   *  without words. */
  function keepPlanning(text) {
    const feedback = typeof text === "string" ? text.trim() : "";
    if (!feedback) return { decision: { approved: false }, label: "→ Keep planning" };
    return { decision: { approved: false, feedback }, label: Asked.answeredLabel({ answer: `Keep planning with feedback: ${feedback}` }) };
  }

  /**
   * What Esc does on the card. While the feedback row is open (`feedbackOpen`): "clear" when the field it was pressed
   * in has text (the words go), else "back" (the choices again, as the permission card's feedback field). Otherwise
   * "stop" (the turn stops, as Esc in the composer). "none" while an input method composes.
   */
  function escapeAction({ feedbackOpen, fieldText, composing }) {
    const act = Asked.escapeAction({ boxText: feedbackOpen ? fieldText : "", composing });
    return act === "stop" && feedbackOpen ? "back" : act;
  }

  const PlanExitCard = { view, approval, approvedLabel, keepPlanning, escapeAction, doneLabel: Asked.doneLabel, takesFocus: Asked.takesFocus };
  globalThis.PlanExitCard = PlanExitCard;
  if (typeof module !== "undefined") module.exports = PlanExitCard;
})();
