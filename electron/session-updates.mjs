// The session update vocabulary: what a backend tells main and the window about a session.
//
// The shapes are those of ACP's `session/update` notifications. They are the app's own contract (decision D3 of the
// ACP to SDK migration): the window, the cache keeper, the reply fallback and the changes tracker read these
// objects, whatever the backend speaks to Copilot. The fields each consumer reads, and the rules that belong to the
// contract, are in docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 1.

/**
 * @typedef {{ type: "text", text: string }} TextContent
 * @typedef {{ type: "diff", path: string, oldText: string | null, newText: string }
 *   | { type: "content", content: TextContent }} ToolContent
 * @typedef {"pending" | "in_progress" | "completed" | "failed"} ToolStatus
 * @typedef {"read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other"} ToolKind
 *
 * @typedef {{ "github.com/copilot"?: { agentId?: string } }} UpdateMeta  the sub-agent that owns an update
 *
 * @typedef {{ sessionUpdate: "user_message_chunk", content: TextContent }} UserMessageChunk
 * @typedef {{ sessionUpdate: "agent_message_chunk", content: TextContent, messageId?: string, _meta?: UpdateMeta }} AgentMessageChunk
 * @typedef {{ sessionUpdate: "agent_thought_chunk", content: TextContent, messageId?: string, _meta?: UpdateMeta }} AgentThoughtChunk
 * @typedef {{ sessionUpdate: "tool_call", toolCallId: string, title?: string, kind?: ToolKind, status?: ToolStatus,
 *   locations?: { path: string, line?: number }[], content?: ToolContent[], rawInput?: unknown, rawOutput?: unknown,
 *   _meta?: UpdateMeta }} ToolCall
 * @typedef {Omit<ToolCall, "sessionUpdate"> & { sessionUpdate: "tool_call_update" }} ToolCallUpdate
 *   each field optional except the id; a field that is present replaces the stored one
 * @typedef {{ sessionUpdate: "plan", entries: { content: string, status: string }[] }} Plan
 * @typedef {{ sessionUpdate: "session_info_update", title?: string }} SessionInfoUpdate
 * @typedef {{ sessionUpdate: "config_option_update", configOptions: object[] }} ConfigOptionUpdate
 * @typedef {{ sessionUpdate: "available_commands_update",
 *   availableCommands: { name: string, description?: string, input?: { hint?: string } }[] }} AvailableCommandsUpdate
 * @typedef {{ sessionUpdate: "usage_update", used: number, size: number }} UsageUpdate
 *
 * @typedef {UserMessageChunk | AgentMessageChunk | AgentThoughtChunk | ToolCall | ToolCallUpdate | Plan
 *   | SessionInfoUpdate | ConfigOptionUpdate | AvailableCommandsUpdate | UsageUpdate} SessionUpdate
 */

/** What a turn produces. */
export const TURN_CONTENT = new Set(["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);
/** Session state: not part of a turn, so it always reaches the window (also during a keeper turn or a replay). */
export const SESSION_STATE = new Set(["session_info_update", "config_option_update", "available_commands_update", "usage_update"]);
/** Every kind of the contract. */
export const UPDATE_KINDS = new Set([...TURN_CONTENT, ...SESSION_STATE]);

/** The sub-agent that owns an update or a tool call, or null for the main agent. */
export function ownerOf(update) {
  return update?._meta?.["github.com/copilot"]?.agentId ?? null;
}
