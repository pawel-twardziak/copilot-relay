// A scenario for a UI check of the questions of the agent (design 5.1, task 4.4), on the SDK double only (the ACP
// agent has no { ask } step): every prompt asks a question with two choices and a text box, and waits for its answer
// before it answers. A Stop while the card is open cancels it. Not used by a check yet: the check is to be added after
// task 3.31 (docs/superpowers/backlog/2026-12-04-sdk-user-input-deferred.md, D).
export const QUESTION = "Which file should I change?";
export const CHOICES = ["src/a.ts", "src/b.ts"];
export const DONE = (i) => `Changed it (${i}).`;

const turn = (i) => [
  { ask: { question: QUESTION, choices: CHOICES, allowFreeform: true, toolCallId: `ask${i}` } },
  { u: { sessionUpdate: "agent_message_chunk", messageId: `m${i}`, content: { type: "text", text: DONE(i) } } },
  { end: "end_turn" },
];

export default { prompts: Array.from({ length: 20 }, (_, i) => turn(i + 1)) };
