// The local models hold check (scripts/ui-check/checks.mjs, local-hold): the scenario of ollama-scenario.mjs with
// Ollama down (scripted-runtime.mjs header: ollama.down), so a session pinned to gemma4:12b is held when it resumes.
import up from "./ollama-scenario.mjs";

const turn = [
  { u: { sessionUpdate: "agent_message_chunk", messageId: "a2", content: { type: "text", text: "Answer." } } },
  { end: "end_turn" },
];

export default { ...up, prompts: [turn, turn, turn], ollama: { ...up.ollama, down: true } };
