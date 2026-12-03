// The scenario of electron/test/acp-backend.test.mjs (the ACP backend against the scripted agent). Config options with
// Copilot's own context option (as header-scenario.mjs), an early update before session/new answers, and prompts by
// their text:
//   "/rename <name>"  Copilot's reply line, then the new title
//   "/compact …"      Copilot's reply to a compaction it did
//   "perm"            a tool call that asks for permission, then its result and a reply
//   "tier"            Copilot changes the model and its own context option by itself
//   "wait"            a reply, then a long pause (for cancel)
//   anything else     "Answer to <text>." in two chunks
const select = (id, name, category, currentValue, options) => ({ id, name, category, type: "select", currentValue, options: options.map(([value, n]) => ({ value, name: n })) });
const chunk = (n, text) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: `a${n}`, content: { type: "text", text } } });

export default {
  early: [{ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact the history" }] }],
  configOptions: [
    select("model", "Model", "model", "claude-sonnet-5.5", [["claude-sonnet-5.5", "Claude Sonnet 5.5"], ["gpt-5.5", "GPT-5.5"]]),
    select("context_size", "Context size", "context", "default", [["default", "200K"], ["long_context", "1M"]]),
  ],
  prompts: (text, n) => {
    if (text.startsWith("/rename ")) {
      const name = text.slice("/rename ".length);
      return [chunk(n, `Session renamed to: ${name}`), { u: { sessionUpdate: "session_info_update", title: name } }, { end: "end_turn" }];
    }
    if (text.startsWith("/compact ")) return [chunk(n, "Compacted conversation history and removed 4 messages and 900 tokens."), { end: "end_turn" }];
    if (text === "perm") {
      const call = { toolCallId: `t${n}`, title: "rm x", kind: "execute", status: "pending" };
      return [{ u: { sessionUpdate: "tool_call", ...call } }, { perm: call }, { u: { sessionUpdate: "tool_call_update", toolCallId: `t${n}`, status: "completed" } }, chunk(n, "Removed."), { end: "end_turn" }];
    }
    if (text === "tier") {
      const options = [
        select("model", "Model", "model", "gpt-5.5", [["claude-sonnet-5.5", "Claude Sonnet 5.5"], ["gpt-5.5", "GPT-5.5"]]),
        select("context_size", "Context size", "context", "long_context", [["default", "200K"], ["long_context", "1M"]]),
      ];
      return [{ u: { sessionUpdate: "config_option_update", configOptions: options } }, { end: "end_turn" }];
    }
    if (text === "wait") return [chunk(n, "Working"), { wait: 10_000 }, chunk(n, " done."), { end: "end_turn" }];
    return [chunk(n, "Answer to "), chunk(n, `${text}.`), { end: "end_turn" }];
  },
};
