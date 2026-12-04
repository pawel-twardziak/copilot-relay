// A scenario for a UI check of the questions of the agent (design 5.1, task 4.4), on the SDK double (its
// { ask } step): every prompt asks a question with two choices and a text box, and waits for its answer
// before it answers. A Stop while the card is open cancels it. The question and a choice carry markup the card must
// show as plain text (model-written). Used by the UI check question-card (scripts/ui-check/checks.mjs).
export const QUESTION = "Which file should I change: <b>a.ts</b>, **b.ts** or <img src=x>?";
export const CHOICES = ["src/a.ts", "<i>src/b.ts</i>"];
export const DONE = (i) => `Changed it (${i}).`;

const turn = (i) => [
  { ask: { question: QUESTION, choices: CHOICES, allowFreeform: true, toolCallId: `ask${i}` } },
  { u: { sessionUpdate: "agent_message_chunk", messageId: `m${i}`, content: { type: "text", text: DONE(i) } } },
  { end: "end_turn" },
];

export default { prompts: Array.from({ length: 20 }, (_, i) => turn(i + 1)) };
