// A scenario for a UI check of the plan-mode exit requests (design 5.2, task 4.5), on the SDK double (its
// { planExit } step): every prompt asks to leave plan mode with the run's actions (autopilot,
// interactive, exit_only; interactive recommended) and a short plan in Markdown, and waits for the decision before it
// answers. Set the Mode select to Plan first: the step does not check the mode, but an approval changes it (from plan
// to the mode the action names), which is what the check looks at. A Stop while the card is open cancels it. The
// summary is shown as plain text (its Markdown and markup stay as written); the plan is rendered. Used by the UI check
// plan-exit-card (scripts/ui-check/checks.mjs).
export const SUMMARY = "- Create `hello.txt` with the word <b>hi</b>.\n- Check its content.";
export const PLAN = "# Plan: hello.txt\n\n1. Create `hello.txt`.\n2. Write `hi` into it.\n3. Check that it holds exactly `hi`.\n";
export const DONE = (i) => `Plan step done (${i}).`;

const turn = (i) => [
  { planExit: { summary: SUMMARY, planContent: PLAN, toolCallId: `plan${i}` } },
  { u: { sessionUpdate: "agent_message_chunk", messageId: `m${i}`, content: { type: "text", text: DONE(i) } } },
  { end: "end_turn" },
];

export default { prompts: Array.from({ length: 20 }, (_, i) => turn(i + 1)) };
