// Where fork and truncate cut a session on the SDK path (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// section 7). Pure: the backend reads the stored events with `sessions.readPersistedEvents` (the events of
// events.jsonl, in the file's order, with the file's ids) and this module turns the app's target
// { ordinal, text, where } into the id of the event the SDK cuts before.
//
// cutIndex and countFrom mirror the functions of the same names in ../history.mjs, which the ACP backend still
// uses until task 3.33. The rules are the same except for what a user message is: here only a root message of
// the user counts (no agentId, not a keep-alive, not injected by the runtime), so the ordinals match the bubbles
// the replay shows (section 3.1). history.mjs counts the prompt of a sub-agent's task too.
import { isKeepAlive } from "../cache-keeper.mjs";

export const NOT_FOUND = "Could not find this message in the session history";
const WHERE = ["beforeUser", "beforeReply", "afterReply"];

const normalize = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const content = (e) => (typeof e?.data?.content === "string" ? e.data.content : "");

/** A root user.message: not a sub-agent's (the prompt of a task has an agentId). */
const isRootMessage = (e) => e?.type === "user.message" && !e.agentId;

/** A message the runtime put in by itself (a skill's hidden text, an autopilot continuation): no bubble. */
const isInjected = (e) => Boolean(e?.data?.source) || Boolean(e?.data?.isAutopilotContinuation);

/** A message the user wrote (mirrors history.mjs's isUser): root, not the keeper's ping, not injected. */
export const isUserMessage = (e) => isRootMessage(e) && !isInjected(e) && !isKeepAlive(content(e));

/** Ends the reply to a user message: the next root message that is not injected, a keep-alive ping too (as in
 *  history.mjs: a cut "after the reply" removes the pings that follow it). An injected message belongs to the
 *  turn it continues, and a sub-agent's prompt to the task that sent it. */
const endsReply = (e) => isRootMessage(e) && !isInjected(e);

function notFound() {
  return Object.assign(new Error(NOT_FOUND), { code: "ECUTNOTFOUND" });
}

/** Index of the user message the bubble refers to: the ordinal-th if its text matches, else the only match.
 *  Mirrors history.mjs's userIndex. */
function userIndex(events, ordinal, text) {
  const users = events.flatMap((e, i) => (isUserMessage(e) ? [i] : []));
  const want = normalize(text);
  const matches = (i) => normalize(content(events[i])).includes(want);
  const atOrdinal = users[ordinal - 1];
  if (atOrdinal !== undefined && (!want || matches(atOrdinal))) return atOrdinal;
  const found = want ? users.filter(matches) : [];
  if (found.length !== 1) throw notFound();
  return found[0];
}

/** Index in `events` where the history is cut (the SDK cuts before the event at it); events.length is the end.
 *  Throws NOT_FOUND when the bubble can't be matched. Mirrors history.mjs's cutIndex. */
export function cutIndex(events, { ordinal, text, where } = {}) {
  if (!WHERE.includes(where)) throw new Error(`Unknown cut position: ${where}`);
  const list = Array.isArray(events) ? events : [];
  const u = userIndex(list, ordinal, text);
  if (where === "beforeUser") return u;
  if (where === "beforeReply") return u + 1;
  const next = list.findIndex((e, i) => i > u && endsReply(e));
  return next === -1 ? list.length : next;
}

/** Number of user messages at or after `idx` (the ones a cut there removes). Mirrors history.mjs's countFrom. */
export function countFrom(events, idx) {
  return (Array.isArray(events) ? events : []).slice(idx).filter(isUserMessage).length;
}

/** A relay message without its second-line `[folder "…"]` (kept in the history, not in an input box). */
const withoutFolderLine = (s) => s.replace(/^(\[from [^\]\n]*\]\n)\[folder "(?:[^"\\\n]|\\.)*"\]\n/, "$1");

/**
 * The cut of the stored `events` at `target`: { eventId, removedUserMessages, removedEvents, prefill }.
 * `eventId` is the id of the event the SDK cuts before, null when the cut is the end of the list (nothing to
 * remove: a fork copies everything, a truncate does nothing). `prefill` is the cut message's text for the input
 * box of a fork "before the message", else "". Throws NOT_FOUND (code ECUTNOTFOUND) when the target is not in the
 * list.
 */
export function cutAt(events, target) {
  const list = Array.isArray(events) ? events : [];
  const idx = cutIndex(list, target);
  const at = list[idx];
  // an event the SDK cannot be told to cut before: never a silent "nothing to remove"
  if (idx < list.length && typeof at?.id !== "string") throw new Error("Unrecognized session history format (an event without an id)");
  return {
    eventId: idx < list.length ? at.id : null,
    removedUserMessages: countFrom(list, idx),
    removedEvents: list.length - idx,
    prefill: target?.where === "beforeUser" ? withoutFolderLine(content(at)) : "",
  };
}
