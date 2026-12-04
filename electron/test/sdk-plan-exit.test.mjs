// Tests for backend/sdk-plan-exit.mjs: a plan-mode exit request as the window's card, and the SDK's decision for what
// the window sends (design section 5.2, task 4.5).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CANCELLED, decisionFor, planExitCard } from "../backend/sdk-plan-exit.mjs";
import { FEEDBACK_MAX } from "../backend/sdk-permissions.mjs";

const EVENTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
/** The request the SDK hands the handler for the fixture's exit_plan_mode.requested (client.js
 *  handleExitPlanModeRequest takes these five fields of the runtime's request). */
function fixtureRequest() {
  const line = readFileSync(path.join(EVENTS, "plan-mode.jsonl"), "utf8").split("\n").find((l) => l.includes('"exit_plan_mode.requested"'));
  const { summary, planContent, actions, recommendedAction, requestId } = JSON.parse(line).data;
  return { summary, planContent, actions, recommendedAction, requestId };
}

test("the card of the run's request (fixture plan-mode): summary, plan, the offered actions in order, the recommended one", () => {
  const request = fixtureRequest();
  const card = planExitCard(request, { reqId: request.requestId });
  assert.deepEqual(card, {
    reqId: request.requestId,
    summary: request.summary,
    planContent: request.planContent,
    actions: ["autopilot", "interactive", "exit_only"],
    recommendedAction: "interactive",
    toolCall: { toolCallId: null },
  });
});

test("the card: actions that are text (each once), a recommendation only among them, no plan is empty text; the tool call and owner as a question's", () => {
  const card = planExitCard({ summary: "S", actions: ["interactive", "", " ", 7, "autopilot", "interactive"], recommendedAction: "autopilot_fleet" }, { reqId: "r", toolCallId: "call_1", owner: "agent-7" });
  assert.deepEqual(card, {
    reqId: "r",
    summary: "S",
    planContent: "",
    actions: ["interactive", "autopilot"],
    recommendedAction: null,
    toolCall: { toolCallId: "call_1", _meta: { "github.com/copilot": { agentId: "agent-7" } } },
  });
  assert.deepEqual(planExitCard(null, { reqId: "r" }), { reqId: "r", summary: "", planContent: "", actions: [], recommendedAction: null, toolCall: { toolCallId: null } });
  assert.equal(planExitCard({ summary: 42 }, { reqId: "r" }).summary, "42");
});

test("decisions: an approval selects an offered action; keep planning with words or without; null cancels; anything else is none", () => {
  const card = planExitCard(fixtureRequest(), { reqId: "r" });
  for (const action of card.actions) assert.deepEqual(decisionFor(card, { approved: true, selectedAction: action }), { approved: true, selectedAction: action });
  assert.equal(decisionFor(card, { approved: true, selectedAction: "autopilot_fleet" }), null, "not offered");
  assert.equal(decisionFor(card, { approved: true }), null, "the card offers actions: an approval picks one");
  // an approval carries no words (the card has no field for them)
  assert.deepEqual(decisionFor(card, { approved: true, selectedAction: "interactive", feedback: "go" }), { approved: true, selectedAction: "interactive" });
  assert.deepEqual(decisionFor(card, { approved: false, feedback: "  Add a test step.  " }), { approved: false, feedback: "Add a test step." });
  assert.deepEqual(decisionFor(card, { approved: false, feedback: "   " }), { approved: false });
  assert.deepEqual(decisionFor(card, { approved: false, feedback: 5 }), { approved: false });
  assert.deepEqual(decisionFor(card, { approved: false }), { approved: false });
  // a selected action on a plan kept means nothing: not sent
  assert.deepEqual(decisionFor(card, { approved: false, selectedAction: "interactive" }), { approved: false });
  assert.deepEqual(decisionFor(card, null), { approved: false });
  assert.deepEqual(decisionFor(card, undefined), CANCELLED);
  for (const bad of ["yes", 1, true, {}, { approved: "yes" }, { selectedAction: "interactive" }]) assert.equal(decisionFor(card, bad), null, JSON.stringify(bad));
  // a fresh object each time: the frozen constant is never handed out
  assert.notEqual(decisionFor(card, null), CANCELLED);
  assert.ok(Object.isFrozen(CANCELLED));
});

test("a request that offers no action is approved without one, and only so", () => {
  const card = planExitCard({ summary: "S", actions: [], recommendedAction: "" }, { reqId: "r" });
  assert.deepEqual(decisionFor(card, { approved: true }), { approved: true });
  assert.deepEqual(decisionFor(card, { approved: true, selectedAction: null }), { approved: true });
  assert.equal(decisionFor(card, { approved: true, selectedAction: "interactive" }), null);
  assert.equal(decisionFor(null, { approved: true, selectedAction: "interactive" }), null);
});

test("the feedback is cut as the permission card's (FEEDBACK_MAX code points, a pair never split)", () => {
  const card = planExitCard({ summary: "S", actions: ["interactive"] }, { reqId: "r" });
  const long = decisionFor(card, { approved: false, feedback: "x".repeat(FEEDBACK_MAX + 50) });
  assert.equal(long.feedback.length, FEEDBACK_MAX);
  const pairs = decisionFor(card, { approved: false, feedback: "😀".repeat(FEEDBACK_MAX + 1) });
  assert.equal([...pairs.feedback].length, FEEDBACK_MAX);
  assert.equal(pairs.feedback, "😀".repeat(FEEDBACK_MAX));
});
