// The prompt ends before its background task does. Copilot then continues on its own, without a new prompt.
const agentId = "22222222-2222-4222-8222-222222222222";
const nested = "33333333-3333-4333-8333-333333333333";
const task = { agent_type: "explore", prompt: "Check the build.", description: "Build", mode: "background" };

export default {
  prompts: [[
    { e: { type: "tool.execution_start", data: { toolCallId: "t", toolName: "task", arguments: task } } },
    { e: { type: "subagent.started", agentId, data: { toolCallId: "t", executionMode: "background" } } },
    { e: { type: "tool.execution_complete", data: { toolCallId: "t", success: true, result: { content: `Agent started in background with agent_id: ${agentId}.` } } } },
    // This agent is already working before there is any output to give it a group of its own.
    { e: { type: "tool.execution_start", agentId, data: { toolCallId: "inner", toolName: "task", arguments: { ...task, mode: "sync" } } } },
    { e: { type: "subagent.started", agentId: nested, data: { toolCallId: "inner", executionMode: "sync" } } },
    { end: "end_turn" },
    { wait: 4000 }, // time for a window reload before either agent ends
    { e: { type: "subagent.completed", agentId: nested, data: { toolCallId: "inner" } } },
    { e: { type: "tool.execution_complete", agentId, data: { toolCallId: "inner", success: true, result: { content: "Done." } } } },
    { wait: 2200 },
    { e: { type: "subagent.completed", agentId, data: { toolCallId: "t" } } },
    { u: { sessionUpdate: "agent_message_chunk", messageId: "next", content: { type: "text", text: "Checking the result." } } },
    { wait: 2200 },
    { end: "end_turn" },
  ]],
};
