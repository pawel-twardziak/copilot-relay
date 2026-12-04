// Merging tool call updates (session-updates.mjs) into what the view shows for a tool (no DOM).
// Loaded as a classic <script> (sets globalThis.ToolCalls) and via require() in tests.
"use strict";

const RUNNING = new Set(["pending", "in_progress"]);

/** The tool's data after update u: the fields u carries (null/undefined ones are not updates) over prev.
 *  A finished tool is never set back to running (a rule of the update contract; ACP's replay sent a subagent's tool
 *  update (completed) before its tool_call (pending)). */
function merge(prev, u) {
  const next = { ...prev, ...Object.fromEntries(Object.entries(u).filter(([, v]) => v != null)) };
  if (prev.status && !RUNNING.has(prev.status) && RUNNING.has(next.status)) next.status = prev.status;
  return next;
}

/** The subagent that owns an update or tool call (Copilot's _meta), null for the main agent. */
function agentOf(u) {
  return u?._meta?.["github.com/copilot"]?.agentId ?? null;
}

/** At the end of the main turn, whether a permission card stays open: a subagent's question (a background subagent
 *  runs on, and main still holds the request), unless the turn ended with your Stop, which answers every open
 *  question as cancelled. */
function keepCardAtTurnEnd({ agentId, stopped }) {
  return !!agentId && !stopped;
}

/** "Reject with feedback" on a permission card (task 4.6): the answer for the text typed. It is sent with the card's
 *  reject option (kind reject_once), and the rejection carries the text, trimmed, to Copilot's model. A blank text
 *  is a plain reject under the option's own name. null when the card has no reject option: then it offers no such
 *  choice. `label` is what the answered card says. */
function rejectWithFeedback(options, text) {
  const reject = (Array.isArray(options) ? options : []).find((o) => o?.kind === "reject_once");
  if (!reject) return null;
  const name = reject.name ?? "Reject"; // the card's own word for it ("Deny" on an SDK card): one word on one card
  const feedback = typeof text === "string" ? text.trim() : "";
  if (!feedback) return { optionId: reject.optionId, feedback: null, label: name, name };
  return { optionId: reject.optionId, feedback, label: `${name} with feedback: ${feedback}`, name };
}

const ToolCalls = { merge, agentOf, keepCardAtTurnEnd, rejectWithFeedback };
globalThis.ToolCalls = ToolCalls;
if (typeof module !== "undefined") module.exports = ToolCalls;
