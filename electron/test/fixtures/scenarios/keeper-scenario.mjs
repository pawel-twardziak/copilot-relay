// The scenario of the cache keeper's UI checks (scripts/ui-check/checks.mjs: keeper-*). The session's model option is
// MODEL. Every prompt reports a context of 160000 tokens, writes a usage checkpoint whose cache for MODEL expires
// TTL_MS later (the keeper reads it from Copilot's history file), answers and ends. A keep-alive ping answers "."
// after $SCRIPTED_KEEPER_PING_WAIT_MS (0 without it), /compact answers as Copilot does, any other prompt
// "Answer to <prompt>.". The scripted runtime's history.compact (the SDK path's compaction) removes 4 messages.
import { KEEPALIVE_MARKER } from "../../../cache-keeper.mjs";

const MODEL = "claude-opus-5.5";
const TTL_MS = 9000;
const COMPACT_REPLY = "Compacted conversation history and removed 4 messages and 900 tokens.";
const pingWaitMs = Number(process.env.SCRIPTED_KEEPER_PING_WAIT_MS ?? 0);

const chunk = (n, text) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: `a${n}`, content: { type: "text", text } } });

// Both tasks outlast the prompt. The second runs past the ping and compaction deadlines in keeper-subagents-*.
const agent = (n) => `${n}2222222-2222-4222-8222-222222222222`;
const background = (type, n) => ({
  e: { type: "subagent." + type, agentId: agent(n), data: { toolCallId: "task" + n, executionMode: "background" } },
});
const backgroundTasks = [
  background("started", 1),
  background("started", 2),
  { end: "end_turn" },
  { wait: 1500 },
  background("completed", 1),
  { wait: 1300 },
  // This tool call would abort the session if it overlapped a slow ping.
  { e: { type: "tool.execution_start", agentId: agent(2), data: { toolCallId: "read", toolName: "view", arguments: { path: "a.txt" } } } },
  { e: { type: "tool.execution_complete", agentId: agent(2), data: { toolCallId: "read", success: true, result: { content: "ok" } } } },
  { wait: 1600 },
  background("completed", 2),
];

export default {
  messagesRemoved: 4,
  configOptions: [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: MODEL,
      options: [{ value: MODEL, name: MODEL }],
    },
  ],
  prompts: (text, n) => {
    const ping = text.startsWith(KEEPALIVE_MARKER);
    const answer = ping ? "." : text.startsWith("/compact") ? COMPACT_REPLY : `Answer to ${text}.`;
    return [
      ...(ping && pingWaitMs > 0 ? [{ wait: pingWaitMs }] : []),
      { u: { sessionUpdate: "usage_update", used: 160000, size: 200000 } },
      { checkpoint: { ttlMs: TTL_MS, model: MODEL } },
      chunk(n, answer),
      ...(text === "Run background tasks." ? backgroundTasks : [{ end: "end_turn" }]),
    ];
  },
};
