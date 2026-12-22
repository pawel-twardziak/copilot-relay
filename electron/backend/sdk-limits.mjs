// The session's AI-credit limit (`maxAiCredits`, enforced by the runtime). Pure: what the root session events say the
// limit is, the SDK patch that sets it, how a refusal for it reads and the lines the conversation shows.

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
  return isLimitReached(error?.message);
}

/** Whether a text of the runtime says the limit is reached. A `session.info` of type "session_limits" also reports the
 *  credits used, near 50, 75 and 90% of the limit ("Session limits: 15/30 AI credits used."): the session goes on. */
export function isLimitReached(message) {
  return /session limit reached/i.test(String(message ?? ""));
}

const NOTICE = "Info: ";

/** The line of such a report in the conversation. */
export function limitNotice(message) {
  return `${NOTICE}${message}`;
}

/** Whether a chunk is that line: the runtime's words, not the agent's. */
export function isLimitNotice(text) {
  return String(text ?? "").startsWith(`${NOTICE}Session limits: `);
}

/** The line of a reached limit in the conversation. */
export function limitLine(limit) {
  return limit == null ? "Credit limit reached." : `Credit limit reached (${limit} AI credits).`;
}
