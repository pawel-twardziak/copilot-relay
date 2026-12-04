// Tests for the plan-mode exit requests in backend/sdk-backend.mjs (design 5.2, task 4.5) on the double: the scripted
// runtime's { planExit } step sends exitPlanMode.request to the fake SDK, whose handler is the backend's; the runtime
// records every decision it gets (scripted-runtime.json `answers`). Orders the double cannot be told to produce are
// tested in sdk-backend-orders.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { created, scenarioFile, setup as setupWith, textOf, until } from "./sdk-backend-helper.mjs";

// Every prompt asks to leave plan mode with the run's actions (fixture plan-mode), then says "Done (n)."
const SCENARIO = scenarioFile(`{
  prompts: (text, n) => [
    { planExit: { summary: "- Make hello.txt", planContent: "# Plan\\n\\n1. Make it.", toolCallId: "p" + n } },
    { u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: "Done (" + n + ")." } } },
    { end: "end_turn" },
  ],
}`);
const setup = (t) => setupWith(t, { scenario: SCENARIO });

/** The plan cards and their ends a handle emits, in order: [kind, payload]. */
function plans(handle) {
  const told = [];
  handle.on("planExit", (c) => told.push(["planExit", c]));
  handle.on("planExitDone", (d) => told.push(["planExitDone", d]));
  return told;
}
const modeOf = (options) => options.find((o) => o.id === "mode")?.currentValue;
const modes = (rec) => rec.updates().filter((u) => u.sessionUpdate === "config_option_update").map((u) => modeOf(u.configOptions));

/** A new session in plan mode, as the Mode select sets it. */
async function inPlanMode(t, s) {
  const c = await created(t, s);
  const options = await c.handle.setConfigOption("mode", "plan");
  assert.equal(modeOf(options), "plan");
  return c;
}

test("approved: the card shows the plan and the offered actions; the decision is Copilot's, and the Mode select follows the mode Copilot leaves plan mode for", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await inPlanMode(t, s);
  const told = plans(handle);
  const p = handle.prompt([{ type: "text", text: "plan" }]);
  await until(() => told.length === 1, 5000, "the card");
  const [, card] = told[0];
  assert.deepEqual(card, {
    reqId: card.reqId,
    summary: "- Make hello.txt",
    planContent: "# Plan\n\n1. Make it.",
    actions: ["autopilot", "interactive", "exit_only"],
    recommendedAction: "interactive",
    toolCall: { toolCallId: "p0" },
  });
  assert.equal(handle.pendingPlanExits, 1);
  assert.ok(rec.updates().some((u) => u.sessionUpdate === "tool_call" && u.toolCallId === "p0" && u.title === "Plan ready for review"), "the exit_plan_mode tool is shown as a tool call");
  assert.equal(handle.answerPlanExit(card.reqId, { approved: true, selectedAction: "interactive" }), true);
  assert.equal(await p, "end_turn");
  assert.equal(handle.pendingPlanExits, 0);
  assert.ok(textOf(rec.updates()).endsWith("Done (0)."));
  await until(() => modeOf(handle.configOptions) === "interactive", 5000, "the Mode select");
  assert.equal(modes(rec).at(-1), "interactive", "the window was told");
  assert.deepEqual(s.stored(handle.sessionId).answers, [{ requestId: card.reqId, summary: "- Make hello.txt", result: { approved: true, selectedAction: "interactive" } }]);
  assert.deepEqual(s.stored(handle.sessionId).starts[0].options.interaction, { requestUserInput: true, requestExitPlanMode: true });
  assert.deepEqual(told.filter(([k]) => k === "planExitDone"), []);
});

test("kept with feedback: the runtime's 'Plan not approved' with the words is the tool's result; the session stays in plan mode", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await inPlanMode(t, s);
  const told = plans(handle);
  const p = handle.prompt([{ type: "text", text: "plan" }]);
  await until(() => told.length === 1, 5000, "the card");
  assert.equal(handle.answerPlanExit(told[0][1].reqId, { approved: false, feedback: " Add a test step. " }), true);
  assert.equal(await p, "end_turn");
  const result = rec.updates().find((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "p0" && u.status === "completed");
  assert.equal(result.rawOutput.content, "Plan not approved. User feedback:\n\nAdd a test step.\n\nPlease update the plan based on this feedback and try again.");
  assert.equal(modeOf(handle.configOptions), "plan");
  assert.ok(!modes(rec).slice(1).some((m) => m !== "plan"), `the mode stayed: ${modes(rec)}`);
  assert.deepEqual(s.stored(handle.sessionId).answers.at(-1).result, { approved: false, feedback: "Add a test step." });
});

test("Stop during a plan exit: the card goes, Copilot gets the plan kept, the turn is cancelled; the session goes on in plan mode", async (t) => {
  const s = await setup(t);
  const { handle } = await inPlanMode(t, s);
  const told = plans(handle);
  const p = handle.prompt([{ type: "text", text: "plan" }]);
  await until(() => told.length === 1, 5000, "the card");
  const { reqId } = told[0][1];
  await handle.cancel();
  assert.equal(await p, "cancelled");
  assert.deepEqual(told[1], ["planExitDone", { reqId, reason: "cancelled" }]);
  assert.equal(handle.pendingPlanExits, 0);
  assert.equal(handle.answerPlanExit(reqId, { approved: true, selectedAction: "interactive" }), false, "too late");
  // the next prompt's card, answered: the runtime read the cancel answer before it (one socket, in order)
  const next = handle.prompt([{ type: "text", text: "again" }]);
  await until(() => told.length === 3, 5000, "the next card");
  assert.equal(handle.answerPlanExit(told[2][1].reqId, { approved: false }), true);
  assert.equal(await next, "end_turn");
  assert.deepEqual(s.stored(handle.sessionId).answers.map((a) => a.result), [{ approved: false }, { approved: false }]);
  assert.equal(modeOf(handle.configOptions), "plan");
});
