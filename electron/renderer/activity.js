// Where each session update goes (session-updates.mjs): the log (main text), the main agent's work group or a subagent's group (no DOM).
// Loaded as a classic <script> (sets globalThis.Activity) and via require() in tests.
"use strict";

const toolCalls = globalThis.ToolCalls ?? require("./tool-calls.js");

const AGENT_ID = /agent_id:\s*([0-9a-f-]{36})/i;
const AGENT_DONE = /^(idle|completed)$/i;
const TASK_ENDS = new Set(["completed", "failed", "interrupted"]);
const ENDED = new Set(["completed", "failed"]);

function isTask(u) {
  const input = u.rawInput;
  return !!input && typeof input === "object" && !!input.agent_type && !!input.prompt;
}

/** The text of a task's result: the first text content item, else a string rawOutput.content. */
function resultText(u) {
  const item = Array.isArray(u.content) ? u.content.find((c) => typeof c?.content?.text === "string") : null;
  if (item) return item.content.text;
  const out = u.rawOutput?.content;
  return typeof out === "string" ? out : "";
}

/** A read_agent result's header: the agent_id and the status field that follows it on the same line (the agent's
 *  output below the header may say anything). */
function agentHeader(text) {
  const match = AGENT_ID.exec(text);
  if (!match) return null;
  const rest = text.slice(match.index + match[0].length).split("\n")[0];
  return { id: match[1], status: /\bstatus:\s*(\w+)/i.exec(rest)?.[1] ?? null };
}

function createActivity() {
  const tools = new Map(); // toolCallId -> { to, groupId?, task? }
  const groups = new Map(); // groupId -> group
  const byAgent = new Map(); // agentId -> groupId
  const messageOf = new Map(); // groupId -> messageId of the message lastText is built from
  let seq = 0; // bumped on every update a subagent owns: group.seq tells which group was updated last
  let made = 0; // groups made so far: a group's id is never given twice, also after `forget`

  function setStatus(group, status, changes) {
    if (group.status === status) return;
    group.status = status;
    changes.push({ type: "status", groupId: group.id, status });
  }

  function addText(group, u) {
    const text = u.content?.type === "text" ? u.content.text : "";
    if (!text) return;
    const continues = u.messageId != null && messageOf.get(group.id) === u.messageId;
    group.lastText = continues ? (group.lastText ?? "") + text : text;
    messageOf.set(group.id, u.messageId);
  }

  /** A task group finished: take over a standalone group (parallel sync) whose last message is the result. */
  function merge(taskGroup, update, changes) {
    const text = resultText(update).trim();
    if (!text || taskGroup.agentId) return;
    // identical results ("Done."): the task's result follows its own subagent's last chunk, so the latest one wins
    const matches = [...groups.values()].filter((g) => !g.anchored && !g.mergedInto && g.agentId && g.lastText?.trim() === text);
    const standalone = matches.reduce((best, g) => (!best || g.seq > best.seq ? g : best), null);
    if (!standalone) return;
    standalone.mergedInto = taskGroup.id;
    link(taskGroup, standalone.agentId);
    for (const dest of tools.values()) if (dest.groupId === standalone.id) dest.groupId = taskGroup.id; // its tools' later updates
    taskGroup.lastText = standalone.lastText;
    changes.push({ type: "merged", from: standalone.id, into: taskGroup.id });
  }

  /** What an update owned by `group` says about its status. */
  function ownedStatus(group, u, replaying, changes) {
    const failed = u.sessionUpdate === "agent_message_chunk" && !u.messageId && /^Error:/.test(u.content?.text ?? "");
    if (failed) return setStatus(group, "failed", changes);
    if (u.sessionUpdate === "agent_message_chunk") addText(group, u);
    if (group.mode !== "sync" && group.status !== "running" && !replaying) setStatus(group, "running", changes);
  }

  function readAgentResult(u, changes) {
    const header = agentHeader(resultText(u));
    const group = header && groups.get(byAgent.get(header.id));
    if (group && AGENT_DONE.test(header.status ?? "")) setStatus(group, "completed", changes);
  }

  function addGroup(fields, changes, replacesTool = null) {
    const group = {
      id: `g${++made}`,
      title: fields.title,
      prompt: fields.prompt,
      mode: fields.mode ?? null,
      anchored: fields.anchored,
      agentId: null,
      taskToolCallId: fields.taskToolCallId ?? null,
      status: "running",
      lastText: null,
      seq: 0,
    };
    groups.set(group.id, group);
    changes.push({ type: "created", groupId: group.id, title: group.title, prompt: group.prompt, anchored: group.anchored, replacesTool });
    return group;
  }

  function link(group, agentId) {
    group.agentId = agentId;
    byAgent.set(agentId, group.id);
  }

  function groupOwnedBy(agentId, changes) {
    const known = byAgent.get(agentId);
    if (known) return groups.get(known);
    const open = [...groups.values()].filter((g) => g.anchored && g.mode === "sync" && !g.agentId && !ENDED.has(g.status));
    const group = open.length === 1 ? open[0] : addGroup({ title: "subagent", prompt: null, anchored: false }, changes);
    link(group, agentId);
    return group;
  }

  function linkResult(update, dest, changes) {
    const match = AGENT_ID.exec(resultText(update));
    const group = groups.get(dest.groupId);
    if (match && !group.agentId) link(group, match[1]);
    if (group.mode === "sync" && TASK_ENDS.has(update.status)) {
      if (update.status === "completed") merge(group, update, changes);
      setStatus(group, update.status, changes);
    } else if (update.status === "failed") setStatus(group, "failed", changes); // a background task that could not start
    return { to: "group", groupId: dest.groupId, task: true, changes };
  }

  function routeTool(u, changes) {
    const id = u.toolCallId;
    const known = tools.get(id);
    if (isTask(u)) {
      if (known?.task) return linkResult(u, known, changes);
      if (known && known.to === "group") return { to: "group", groupId: known.groupId, changes }; // a subagent's own tool
      const group = addGroup({ title: u.title, prompt: u.rawInput.prompt, mode: u.rawInput.mode, anchored: true, taskToolCallId: id }, changes, known ? id : null);
      const dest = { to: "group", groupId: group.id, task: true };
      tools.set(id, dest);
      return linkResult(u, dest, changes);
    }
    if (known?.readsAgent) readAgentResult(u, changes);
    if (known) return known.task ? linkResult(u, known, changes) : routed(known, changes);
    const readsAgent = u.title === "read_agent";
    tools.set(id, { to: "work", readsAgent });
    if (readsAgent) readAgentResult(u, changes);
    return { to: "work", changes };
  }

  function routed(dest, changes) {
    return dest.to === "group" ? { to: "group", groupId: dest.groupId, changes } : { to: dest.to, changes };
  }

  return {
    route(u, { replaying = false } = {}) {
      const changes = [];
      const type = u.sessionUpdate;
      const isTool = type === "tool_call" || type === "tool_call_update";
      const owner = toolCalls.agentOf(u);
      if (owner) {
        const group = groupOwnedBy(owner, changes);
        group.seq = ++seq;
        ownedStatus(group, u, replaying, changes);
        if (isTool && !tools.has(u.toolCallId)) tools.set(u.toolCallId, { to: "group", groupId: group.id });
        return { to: "group", groupId: group.id, changes };
      }
      if (isTool) return routeTool(u, changes);
      if (type === "agent_thought_chunk") return { to: "work", changes };
      return { to: "main", changes };
    },
    /** A live SDK task can start and finish without sending text or being polled by read_agent. Sync tasks
     *  still take their result from their tool call, including the merge of parallel groups. */
    agentChanged({ agentId, toolCallId, status }) {
      const changes = [];
      const dest = tools.get(toolCallId);
      const task = dest?.task && groups.get(dest.groupId);
      if (status === "running" && task && task.mode !== "sync" && !task.agentId) link(task, agentId);
      const group = groups.get(byAgent.get(agentId));
      if (group && group.mode !== "sync") setStatus(group, status, changes);
      return changes;
    },
    settle(activeAgents) {
      const changes = [];
      for (const g of groups.values()) {
        if (g.mergedInto || g.status !== "running") continue;
        // Only background work outlives its prompt. Stop can end a sync task before its SDK end event.
        if (g.mode !== "sync" && activeAgents?.has(g.agentId)) continue;
        setStatus(g, g.mode === "sync" ? "interrupted" : "quiet", changes); // a sync task that never ended was stopped
      }
      return changes;
    },
    /** Running subagents, each once: an unlinked sync task's subagent may already run in a standalone group (parallel
     *  sync), so as many unlinked task groups as there are running standalone groups are left out. */
    running() {
      const live = [...groups.values()].filter((g) => !g.mergedInto && g.status === "running");
      const unlinked = live.filter((g) => g.anchored && g.mode === "sync" && !g.agentId);
      const standalone = live.filter((g) => !g.anchored).length;
      const counted = new Set(unlinked.slice(0, Math.min(unlinked.length, standalone)));
      return live.filter((g) => !counted.has(g)).map((g) => g.id);
    },
    group(groupId) {
      return groups.get(groupId) ?? null;
    },
    /** Groups and tool calls that left the view (a cut of the history): `groups` by id, with the groups merged into
     *  them and the tools that went to them, and `tools` by toolCallId (the work group's). They no longer count as
     *  running, and a task's result no longer merges into them. */
    forget({ groups: groupIds = [], tools: toolIds = [] } = {}) {
      const gone = new Set(groupIds);
      for (const g of groups.values()) if (g.mergedInto && gone.has(g.mergedInto)) gone.add(g.id);
      for (const id of gone) {
        groups.delete(id);
        messageOf.delete(id);
      }
      for (const [agentId, groupId] of byAgent) if (gone.has(groupId)) byAgent.delete(agentId);
      for (const [id, dest] of tools) if (gone.has(dest.groupId)) tools.delete(id);
      for (const id of toolIds) tools.delete(id);
    },
  };
}

const MARKS = { running: "●", completed: "✓", failed: "✗", interrupted: "⊘", quiet: "○" };

/** A finished work group's tools by outcome, when the outcomes differ: [["completed", 25], ["failed", 1], ["quiet", 1]]
 *  (in this order, zero counts left out). null while a tool runs and when all of them ended the same way: the header
 *  then shows one mark and "N tools". */
function toolSplit({ tools = 0, running = 0, failed = 0, leftover = 0 }) {
  if (running) return null;
  const parts = [["completed", tools - failed - leftover], ["failed", failed], ["quiet", leftover]].filter(([, n]) => n > 0);
  return parts.length > 1 && tools >= failed + leftover ? parts : null;
}

/** The one-line header of a group: `3 tools · 1 thought · <running tool>`, or `subagent · <title> · N tools · <last line>`.
 *  A work group with a split (toolSplit) lists its counts in place of "N tools": `25 · ✗ 1 · 5 thoughts` (the first
 *  count's mark is the header's own mark). */
function headerText({ kind, title = "", tools = 0, thoughts = 0, runningTitle = "", lastLine = "", waiting = false, split = null }) {
  const plural = (n, w) => (n ? `${n} ${w}${n === 1 ? "" : "s"}` : "");
  if (kind === "work") {
    const counts = split ? split.map(([status, n], k) => (k ? `${MARKS[status]} ${n}` : `${n}`)).join(" · ") : plural(tools, "tool");
    return [counts, plural(thoughts, "thought"), waiting ? "⏸ permission" : runningTitle].filter(Boolean).join(" · ");
  }
  const tail = waiting ? "⏸ permission" : lastLine;
  return ["subagent", title === "subagent" ? "" : title, plural(tools, "tool"), tail].filter(Boolean).join(" · ");
}

/** Whether a group of this kind opens in the side panel under the setting: all takes both kinds, subagents only the
 *  subagent groups, off (or anything else) none. */
function inPanel(mode, kind) {
  return mode === "all" || (mode === "subagents" && kind === "subagent");
}

const Activity = { create: createActivity, inPanel, headerText, toolSplit, MARKS };
globalThis.Activity = Activity;
if (typeof module !== "undefined") module.exports = Activity;
