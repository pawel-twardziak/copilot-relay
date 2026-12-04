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
 * @typedef {{ sessionUpdate: "user_message_chunk", content: TextContent, messageId?: string }} UserMessageChunk
 *   never owned; with a messageId (the SDK backend) each message is a block of its own in the window, without one
 *   (ACP) chunks continue the current user block
 * @typedef {{ sessionUpdate: "agent_message_chunk", content: TextContent, messageId?: string, _meta?: UpdateMeta }} AgentMessageChunk
 * @typedef {{ sessionUpdate: "agent_thought_chunk", content: TextContent, messageId?: string, _meta?: UpdateMeta }} AgentThoughtChunk
 * @typedef {{ sessionUpdate: "tool_call", toolCallId: string, title: string, kind?: ToolKind, status?: ToolStatus,
 *   locations?: { path: string, line?: number }[], content?: ToolContent[], rawInput?: unknown, rawOutput?: unknown,
 *   _meta?: UpdateMeta }} ToolCall
 *   the readers tolerate a call without a title (main stores a title only when there is one, the window shows "tool")
 * @typedef {Partial<Omit<ToolCall, "sessionUpdate" | "toolCallId">>
 *   & { sessionUpdate: "tool_call_update", toolCallId: string }} ToolCallUpdate
 *   every field but the id is optional; a field that is present replaces the stored one
 * @typedef {{ sessionUpdate: "plan", entries: { content: string, status: string }[] }} Plan
 * @typedef {{ sessionUpdate: "session_info_update", title?: string }} SessionInfoUpdate
 * @typedef {{ sessionUpdate: "config_option_update", configOptions: object[] }} ConfigOptionUpdate
 * @typedef {{ sessionUpdate: "available_commands_update",
 *   availableCommands: { name: string, description?: string, input?: { hint?: string } }[] }} AvailableCommandsUpdate
 * @typedef {{ sessionUpdate: "usage_update", used: number, size: number }} UsageUpdate
 * @typedef {{ sessionUpdate: "mcp_servers_update", servers: { name: string, status: string, error?: string,
 *   toolCount?: number, source?: string, displayName?: string, reconnect?: true, own?: true }[] }} McpServersUpdate
 *   the session's MCP servers as a whole (SDK backend only; ACP sends none): `status` is the runtime's
 *   (connected, failed, needs-auth, pending, disabled, stopped, not_configured), `own` marks the relay's server
 *
 * @typedef {UserMessageChunk | AgentMessageChunk | AgentThoughtChunk | ToolCall | ToolCallUpdate | Plan
 *   | SessionInfoUpdate | ConfigOptionUpdate | AvailableCommandsUpdate | UsageUpdate | McpServersUpdate} SessionUpdate
 */

/** What a turn produces. main holds these back during a keeper turn, and the replay filter drops those of a
 *  keep-alive turn. The window has its own copy of the list (renderer/ui-state.js, TURN_UPDATES: a plain script
 *  cannot import this module); test/session-updates.test.mjs keeps the two equal. */
export const TURN_CONTENT = new Set(["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);
/** Session state: not part of a turn. main passes on whatever is not turn content, so these reach the window also
 *  during a keeper turn or a replay; the set names the kinds of the contract, it is not what lets them through. */
export const SESSION_STATE = new Set(["session_info_update", "config_option_update", "available_commands_update", "usage_update", "mcp_servers_update"]);
/** Every kind of the contract. */
export const UPDATE_KINDS = new Set([...TURN_CONTENT, ...SESSION_STATE]);

/** The sub-agent that owns an update or a tool call, or null for the main agent. */
export function ownerOf(update) {
  return update?._meta?.["github.com/copilot"]?.agentId ?? null;
}
