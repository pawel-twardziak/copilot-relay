// A scenario for the UI checks of the session's credit limit (docs/superpowers/specs/2026-12-21-credit-limit-design.md;
// scripts/ui-check/checks.mjs, limit-*): the first turn costs 8.42 credits and writes them to a usage checkpoint, which
// the app's figure comes from; the second costs 30 more and writes none, so only the runtime knows of them.
const text = (i, t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: `m${i}`, content: { type: "text", text: t } } });

export default {
  prompts: [
    [text(1, "First answer."), { credits: 8.42 }, { checkpoint: { ttlMs: 3600000, model: "claude-haiku-5.5" } }, { end: "end_turn" }],
    [text(2, "Second answer."), { credits: 30 }, { end: "end_turn" }],
  ],
};
