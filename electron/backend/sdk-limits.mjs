// The session's AI-credit limit (`maxAiCredits`, enforced by the runtime). Pure: what the root session events say the
// limit is, the SDK patch that sets it, how a refusal for it reads and the line the conversation shows.

// events that say the whole state (a missing limit is no limit) and the one that says a change
const LIMIT_STATE = new Set(["session.start", "session.resume", "session.session_limits_changed"]);

/** The limit after a session event (null: no limit, or none known yet). Root only; a replay's checkpoint events are
 *  old state and are skipped. */
export function observeLimit(limit, event) {
  if (!event || event.agentId || event.checkpoint === true || !LIMIT_STATE.has(event.type)) return limit;
  return event.data?.sessionLimits?.maxAiCredits ?? null;
}

/** The patch that sets the limit, or removes it (null). */
export function limitPatch(value) {
  return { execution: { limits: value == null ? null : { maxAiCredits: value } } };
}

/** Whether a call failed because the session is over its limit. */
export function isLimitError(error) {
  return /session limit reached/i.test(String(error?.message ?? ""));
}

/** The line of a reached limit in the conversation. */
export function limitLine(limit) {
  return limit == null ? "Credit limit reached." : `Credit limit reached (${limit} AI credits).`;
}
