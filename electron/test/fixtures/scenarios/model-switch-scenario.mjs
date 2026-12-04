// The model switch dialog (scripts/ui-check/checks.mjs, model-switch-dialog; task 4.1, design 4.5): the scripted
// runtime's conversation is 150k tokens (its default before a turn, and what every turn reports), which the 128k
// windows of two models do not hold (overflow.limits: their switch asks to confirm); one of them offers its long
// context window (1M). A compaction leaves 22k tokens (the double's default), which they hold; it takes compactMs,
// long enough to see the view busy and to press Stop (scripted-runtime.mjs header: overflow).
const select = (id, name, category, currentValue, options) => ({ id, name, category, type: "select", currentValue, options: options.map(([value, n]) => ({ value, name: n })) });

export default {
  prompts: (text, n) => [
    { u: { sessionUpdate: "usage_update", used: 150000, size: 200000 } },
    { u: { sessionUpdate: "agent_message_chunk", messageId: `a${n}`, content: { type: "text", text: `Answer to ${text}.` } } },
    { end: "end_turn" },
  ],
  configOptions: [
    select("model", "Model", "model", "claude-sonnet-5.5", [
      ["claude-sonnet-5.5", "Claude Sonnet 5.5"],
      ["gpt-5.5", "GPT-5.5"],
      ["small-128k", "Small 128K"],
      ["long-128k", "Long 128K"],
    ]),
    select("allow_all", "Permissions", "permissions", "off", [["off", "Ask"], ["on", "Allow all"]]),
  ],
  overflow: { limits: { "small-128k": 128000, "long-128k": 128000 }, longContext: { "long-128k": 1000000 }, compactMs: 2500 },
};
