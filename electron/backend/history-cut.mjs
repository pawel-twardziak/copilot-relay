// Where fork and truncate cut a session on the SDK path (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// section 7). Pure: the backend reads the stored events with `sessions.readPersistedEvents` (the events of
// events.jsonl, in the file's order, with the file's ids) and this module turns the app's target
// { ordinal, text, where } into the id of the event the SDK cuts before.
//
// cutIndex and countFrom mirror the functions of the same names in ../history.mjs, which the ACP backend still
// uses until task 3.33. The rules are the same except for what a user message is: here only a root message of
// the user counts (no agentId, not a keep-alive, not injected by the runtime), so the ordinals match the bubbles
// the replay shows (section 3.1). history.mjs counts the prompt of a sub-agent's task too. One more difference: a
// cut before a message also removes the `skill.invoked` a slash command stored right before it (section 4.3).
//
// The list must be the whole stored history: completeSnapshot joins the pages of readPersistedEvents and refuses
// a snapshot that is not complete. A cut on a short list could name no event ("nothing to remove") and a fork
// would then copy everything.
import { isKeepAlive } from "../cache-keeper.mjs";

export const NOT_FOUND = "Could not find this message in the session history";
// history.mjs's errors for a list it cannot cut
const FORMAT_ERROR = "Unrecognized session history format";
const START_ERROR = "Refusing to remove the start of the session";
const WHERE = ["beforeUser", "beforeReply", "afterReply"];

const normalize = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const content = (e) => (typeof e?.data?.content === "string" ? e.data.content : "");

/** A root user.message: not a sub-agent's (the prompt of a task has an agentId). */
const isRootMessage = (e) => e?.type === "user.message" && !e.agentId;

/** A message the runtime put in by itself (a skill's hidden text, an autopilot continuation): no bubble. Any
 *  `source` counts: the fixtures have `agent-<uuid>` (the prompt of a sub-agent's task, which also has an
 *  agentId); the types call it a free string. */
const isInjected = (e) => Boolean(e?.data?.source) || Boolean(e?.data?.isAutopilotContinuation);

/** A message the user wrote (mirrors history.mjs's isUser): root, not the keeper's ping, not injected. */
export const isUserMessage = (e) => isRootMessage(e) && !isInjected(e) && !isKeepAlive(content(e));

/** Ends the reply to a user message: the next root message that is not injected, a keep-alive ping too (as in
 *  history.mjs: a cut "after the reply" removes the pings that follow it). An injected message belongs to the
 *  turn it continues, and a sub-agent's prompt to the task that sent it. */
const endsReply = (e) => isRootMessage(e) && !isInjected(e);

/** A skill a slash command invoked: stored right before the command's user.message (section 4.3). One the agent
 *  invoked, or one loaded with an agent, is part of a turn and stays with it. */
const isCommandSkill = (e) =>
  e?.type === "skill.invoked" && !e.agentId && e.data?.trigger !== "agent-invoked" && e.data?.trigger !== "context-load";

/** Where a cut before the user.message at `i` starts: before the skill.invoked events right in front of it. Told by
 *  adjacency in the stored list, not by parentId: parentId names the event emitted before, which may be an
 *  ephemeral one that is not stored. */
function messageStart(events, i) {
  let at = i;
  while (at > 0 && isCommandSkill(events[at - 1])) at--;
  return at;
}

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

/** The cut index and the target message's index. */
function locate(events, { ordinal, text, where } = {}) {
  if (!WHERE.includes(where)) throw new Error(`Unknown cut position: ${where}`);
  const list = Array.isArray(events) ? events : [];
  const u = userIndex(list, ordinal, text);
  if (where === "beforeUser") return { idx: messageStart(list, u), u };
  if (where === "beforeReply") return { idx: u + 1, u };
  const next = list.findIndex((e, i) => i > u && endsReply(e));
  return { idx: next === -1 ? list.length : messageStart(list, next), u };
}

/** Index in `events` where the history is cut (the SDK cuts before the event at it); events.length is the end.
 *  Throws NOT_FOUND when the bubble can't be matched. Mirrors history.mjs's cutIndex. */
export function cutIndex(events, target) {
  return locate(events, target).idx;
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
  // history.mjs's guards: readEvents refuses a file without session.start, truncateSession a cut at its start
  if (list.length && list[0]?.type !== "session.start") throw new Error(`${FORMAT_ERROR} (no session.start)`);
  const { idx, u } = locate(list, target);
  if (idx <= 0) throw new Error(START_ERROR);
  const at = list[idx];
  // an event the SDK cannot be told to cut before: never a silent "nothing to remove"
  if (idx < list.length && typeof at?.id !== "string") throw new Error("Unrecognized session history format (an event without an id)");
  return {
    eventId: idx < list.length ? at.id : null,
    removedUserMessages: countFrom(list, idx),
    removedEvents: list.length - idx,
    prefill: target?.where === "beforeUser" ? withoutFolderLine(content(list[u])) : "",
  };
}

/**
 * The stored events of a session from the pages of `client.rpc.sessions.readPersistedEvents` (EventsReadResult:
 * { events, cursor, hasMore, cursorStatus }), in the order they were read. A complete snapshot needs every page
 * with cursorStatus "ok" and the last one with hasMore false (rpc.d.ts): anything else throws, so a cut is never
 * made on part of a history. The pages must be read forward (the default direction): a backward read gives the
 * newest page first, and nothing here could tell. A page that says it is the last one before the last is refused.
 */
export function completeSnapshot(pages) {
  const list = Array.isArray(pages) ? pages : [];
  if (!list.length) throw new Error("The session history was not read: no page.");
  for (const [i, page] of list.entries()) {
    if (page?.cursorStatus !== "ok") throw new Error(`The session history could not be read completely (cursor ${page?.cursorStatus ?? "missing"}). Try again.`);
    if (!Array.isArray(page.events)) throw new Error(`${FORMAT_ERROR} (a page without events)`);
    if (i < list.length - 1 && page.hasMore === false) throw new Error(`${FORMAT_ERROR} (a page after the last one)`);
  }
  if (list.at(-1).hasMore !== false) throw new Error("The session history was not read to its end. Try again.");
  return list.flatMap((page) => page.events);
}
