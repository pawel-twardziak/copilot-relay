// The local models checks (scripts/ui-check/checks.mjs, local-model-in-select, local-settings): the scripted runtime's
// built-in Ollama adapter (scripted-runtime.mjs header: ollama) with one tool-capable model and one without.
export default {
  prompts: [
    [
      { u: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Answer." } } },
      { end: "end_turn" },
    ],
  ],
  ollama: { models: [{ name: "gemma4:12b", toolCalls: true, contextWindow: 131072 }, { name: "tiny:1b", toolCalls: false, contextWindow: 8192 }] },
};
