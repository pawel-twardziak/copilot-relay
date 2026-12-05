// The local models checks (scripts/ui-check/checks.mjs, local-model-in-select, local-settings): the scripted runtime's
// built-in Ollama adapter (scripted-runtime.mjs header: ollama) with one tool-capable model and one without; two
// Copilot models (the runtime's models.list is made from the model option, which a session keeps from its create on:
// ollama-down-scenario.mjs, local-hold, picks one of them).
export default {
  prompts: [
    [
      { u: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Answer." } } },
      { end: "end_turn" },
    ],
  ],
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "claude-sonnet-5.5",
      options: [
        { value: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
        { value: "gpt-5.5", name: "GPT-5.5" },
      ],
    },
  ],
  ollama: { models: [{ name: "gemma4:12b", toolCalls: true, contextWindow: 131072 }, { name: "tiny:1b", toolCalls: false, contextWindow: 8192 }] },
};
