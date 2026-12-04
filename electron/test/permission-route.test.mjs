// Tests for permission-route.mjs: main's handling of a permission request, and of a question of the agent, before the
// window sees it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEEPER_PLAN_EXIT_ANSWER, KEEPER_QUESTION_ANSWER, routePermission, routePlanExit, routeQuestion } from "../permission-route.mjs";
import { decisionFor, planExitCard } from "../backend/sdk-plan-exit.mjs";

const OPTIONS = [
  { optionId: "allow_once", kind: "allow_once" },
  { optionId: "reject_once", kind: "reject_once" },
];
const card = (relay) => ({ options: OPTIONS, relay, toolCall: { toolCallId: "t1", title: "relay-send_message" } });

test("a keeper turn refuses first, also the relay's own tool", () => {
  assert.deepEqual(routePermission({ keeping: true, relayOn: true, card: card(true) }), { action: "refuse" });
});

test("a card is approved by its relay mark only, never by its tool's title", () => {
  assert.deepEqual(routePermission({ relayOn: true, card: card(true) }), { action: "approve", optionId: "allow_once" });
  assert.deepEqual(routePermission({ relayOn: true, card: card(false) }), { action: "show" });
  assert.deepEqual(routePermission({ relayOn: false, card: card(true) }), { action: "show" });
  assert.deepEqual(routePermission({ relayOn: true, card: { ...card(true), options: [OPTIONS[1]] } }), { action: "show" }, "no allow_once offered");
  // a card without the mark (the ACP backend's had none; its title rule went in task 3.33) is shown
  assert.deepEqual(routePermission({ relayOn: true, card: { options: OPTIONS, toolCall: { title: "relay-send_message" } } }), { action: "show" });
});

test("a question of the agent: refused in a keeper turn with the fixed words, shown otherwise (design 5.1)", () => {
  const refused = routeQuestion({ keeping: true });
  assert.equal(refused.action, "refuse");
  assert.deepEqual(refused.answer, { answer: KEEPER_QUESTION_ANSWER.answer, wasFreeform: true });
  assert.match(refused.answer.answer, /keep-alive turn and the user is away/);
  assert.notEqual(refused.answer, KEEPER_QUESTION_ANSWER, "a copy");
  assert.deepEqual(routeQuestion({ keeping: false }), { action: "show" });
  assert.deepEqual(routeQuestion(), { action: "show" });
});

test("a plan-mode exit request: the plan kept in a keeper turn with the fixed words, shown otherwise (design 5.2)", () => {
  const refused = routePlanExit({ keeping: true });
  assert.equal(refused.action, "refuse");
  assert.deepEqual(refused.answer, { approved: false, feedback: KEEPER_PLAN_EXIT_ANSWER.feedback });
  assert.match(refused.answer.feedback, /keep-alive turn and the user is away\. Stay in plan mode/);
  assert.notEqual(refused.answer, KEEPER_PLAN_EXIT_ANSWER, "a copy");
  assert.ok(Object.isFrozen(KEEPER_PLAN_EXIT_ANSWER));
  // a decision the backend takes as it is, for any card
  const card = planExitCard({ summary: "S", actions: ["interactive"], recommendedAction: "interactive" }, { reqId: "r" });
  assert.deepEqual(decisionFor(card, refused.answer), refused.answer);
  assert.deepEqual(routePlanExit({ keeping: false }), { action: "show" });
  assert.deepEqual(routePlanExit(), { action: "show" });
});
