// What a test fixture of SDK events must not hold. Shared by make-fixtures.mjs (which removes it) and
// electron/test/sdk-fixtures.test.mjs (which checks that it is gone). No imports: the test loads this file alone.

/** Event types whose data the app never reads: Copilot's prompts and definitions, policy and routing details. Their
 *  data becomes { _dropped: true }, like that of every `model.*` and `prompt_cache_*` event. */
export const DROP_TYPES = [
  "system.message",
  "instruction.update",
  "session.skills_loaded",
  "session.tools_updated",
  "session.custom_agents_updated",
  "session.managed_settings_resolved",
  "session.auto_mode_resolved",
];
export const dropsData = (type) => /^(model\.|prompt_cache_)/.test(type) || DROP_TYPES.includes(type);

/** Keys removed wherever they stand. */
export const DROP_KEYS = [
  "toolTelemetry",
  "telemetry",
  "restrictedProperties",
  // Copilot's wrapping of a user message (date, reminders) and an MCP server's own instructions
  "transformedContent",
  "serverMetadata",
  // the model's opaque state
  "reasoningBlocks",
  "reasoningOpaque",
  "encrypted_content",
  // the service's ids for one request
  "apiCallId",
  "usageId",
  "model_call_id",
  "serviceRequestId",
  "logicalRequestId",
  "clientRequestId",
  // the account's quota and the runtime's prompt-cache bookkeeping
  "quotaSnapshots",
  "promptCacheBreakState",
];
/** Keys whose value is one of the service's ids and is replaced by SERVICE_ID_TEXT (the key stays). */
export const SERVICE_ID_KEYS = ["providerCallId"];
export const SERVICE_ID_TEXT = "service-request-id";
/** A request id of the GitHub service by its shape: five groups of upper-case hex digits, the last of eight. */
export const SERVICE_ID = /\b[0-9A-F]{4}(?::[0-9A-F]{4,8}){3}:[0-9A-F]{8}\b/;
/** The id an error text names. */
export const REQUEST_ID_IN_TEXT = /(Request ID:\s*)(?!service-request-id)[^\s)"\\,;]+/i;

/** Where a session ran (`context` of session.start and session.resume): every text field becomes a placeholder. */
export const CONTEXT = { cwd: "~/repo", gitRoot: "~/repo", repository: "owner/repo", branch: "branch", headCommit: "0".repeat(40), repositoryHost: "github.com" };
export const CONTEXT_KEPT = ["hostType"];
export const CONTEXT_OTHER = "placeholder";

/** An opaque reasoning id is written as this. */
export const OPAQUE_ID = /^opaque-[0-9a-f]{12}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Secrets by shape. */
export const SECRETS = [/gh[opsur]_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /Bearer\s+[A-Za-z0-9._-]{20,}/, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/];

/** Texts that arrive in pieces: event type -> [the key that names the stream, the key of the piece]. A text cut
 *  between two pieces is seen by no pattern in either piece, so the script cleans, and the test checks, the joined
 *  text of a stream (the pieces of one type, one agent and one id). */
export const STREAMS = {
  "assistant.message_delta": ["messageId", "deltaContent"],
  "assistant.reasoning_delta": ["reasoningId", "deltaContent"],
  "assistant.tool_call_delta": ["toolCallId", "inputDelta"],
};
/** The stream an event is a piece of (one type, one agent, one id), or null when it is not a piece of a stream. */
export function streamOf(e) {
  const keys = STREAMS[e?.type];
  if (!keys || typeof e.data?.[keys[1]] !== "string") return null;
  return `${e.type} ${e.agentId ?? ""} ${e.data[keys[0]] ?? ""}`;
}
/** The joined texts of the streams of a list of events. */
export function joinedStreams(events) {
  const groups = new Map();
  for (const e of events) {
    const id = streamOf(e);
    if (id !== null) groups.set(id, (groups.get(id) ?? "") + e.data[STREAMS[e.type][1]]);
  }
  return [...groups.values()];
}
