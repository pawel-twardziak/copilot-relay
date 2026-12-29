// SDK session events to session updates (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 3).
//
// The translator is pure: it holds only the small state section 3 names, so the tests run it on the fixture files of
// test/fixtures/sdk/events. The updates are the app's own contract (session-updates.mjs); the signals are for the
// backend only (refresh a list, a turn event, a permission), never for the window.
import { isLimitReached, limitLine, limitNotice, observeLimit } from "./sdk-limits.mjs";
import { describeTool, toolResult } from "./sdk-tools.mjs";

/** The chunk a Stop shows and the switch point of a mid-turn send (renderer/message-queue.js, ABORT_TEXT). */
export const CANCELLED_TEXT = "Info: Operation cancelled by user";

const text = (t) => ({ type: "text", text: t });
const meta = (owner) => (owner ? { _meta: { "github.com/copilot": { agentId: owner } } } : {});
const chunk = (kind, t, messageId, owner) => ({ sessionUpdate: kind, content: text(t), ...(messageId != null ? { messageId } : {}), ...meta(owner) });

/** A user message the runtime injected (a skill's hidden text, an autopilot continuation): not the user's. */
const injected = (data) => !!data.source || !!data.isAutopilotContinuation;

/**
 * The events the backend acts on, by signal. A signal is `{ type, event }`; all but `permission`, `question`,
 * `planExit` and `usage` (ANYONE) are taken from root events only. None comes from a replay.
 * - `config`: rebuild the config options (section 6) and send them when they changed;
 * - `todos`: read `plan.readSqlTodos()` and send planUpdate(rows);
 * - `commands`: read `commands.list(...)` and send commandsUpdate(commands) (`commands.changed` carried an empty list in
 *   every run, so its data is not used);
 * - `turn`: the events the prompt rules of section 3.5 read;
 * - `permission`: a request or its end, also a sub-agent's (section 5);
 * - `question`: a question of the agent was asked (its tool call and owner) or ended, also a sub-agent's (section
 *   5.1); the question itself reaches the backend through the SDK's user-input handler, not as an event;
 * - `planExit`: a plan-mode exit request was made (its tool call and owner) or ended, also a sub-agent's (section
 *   5.2); the request itself reaches the backend through the SDK's exit-plan-mode handler;
 * - `session`: the start, a resume or the shutdown of the session (its tier and model, an exit; sections 4.5, 4.6);
 * - `mcp`: an MCP server's status, tools or removal, or the summary of all (section 3.7): the backend keeps the
 *   session's servers (sdk-mcp.mjs) and sends `mcp_servers_update` when they changed. Every MCP event is ephemeral, so
 *   a replay has none;
 * - `usage`: a model call was counted, also a sub-agent's: the session's credits include it (the call's own figures are
 *   not used);
 * - `limit`: the session is over its credit limit (a root `session.info` of type "session_limits" that says it is
 *   reached; the reports of the credits used have that type too and are only shown), with `kind`: "finished" when the
 *   root's last reply asked for no tools, else "cut". The translator decides it, not SIGNALS: the type of the event
 *   does not say it.
 * A thrown error in the translator becomes the signal `error` with the event, next to the event's own signals, and no
 * updates.
 */
const SIGNALS = {
  "session.model_change": "config",
  "session.mode_changed": "config",
  "session.permissions_changed": "config",
  "session.custom_agents_updated": "config",
  "subagent.selected": "config",
  "subagent.deselected": "config",
  "session.todos_changed": "todos",
  "commands.changed": "commands",
  "session.skills_loaded": "commands",
  "user.message": "turn",
  "assistant.turn_start": "turn",
  "assistant.message": "turn",
  abort: "turn",
  "assistant.idle": "turn",
  "assistant.usage": "usage",
  "session.error": "turn",
  "session.idle": "turn",
  "permission.requested": "permission",
  "permission.completed": "permission",
  "user_input.requested": "question",
  "user_input.completed": "question",
  "exit_plan_mode.requested": "planExit",
  "exit_plan_mode.completed": "planExit",
  "session.start": "session",
  "session.resume": "session",
  "session.shutdown": "session",
  "session.mcp_servers_loaded": "mcp",
  "session.mcp_server_status_changed": "mcp",
  "session.mcp_server_tools_loaded": "mcp",
  "session.mcp_server_removed": "mcp",
  "session.mcp_server_needs_reconnect": "mcp",
};

// the signals of a sub-agent's events too: a sub-agent's tool may ask the user, and its model calls use the session's
// credits
const ANYONE = new Set(["permission", "question", "planExit", "usage"]);

const TODO_STATUS = { done: "completed", completed: "completed", in_progress: "in_progress" };

/** The `plan` update from the rows of `plan.readSqlTodos()`: one entry per row, its title (its id when the title is
 *  empty) and its status as the window knows it. The statuses beyond a fresh row are known from the types only. */
export function planUpdate(rows) {
  const entries = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r === "object").map((r) => ({
    content: String(r.title || r.id || ""),
    status: TODO_STATUS[r.status] ?? "pending",
  }));
  return { sessionUpdate: "plan", entries };
}

/** The `available_commands_update` from `commands.list(...)`: name, description, the input hint, and the aliases
 *  main matches a typed command against (the renderer ignores them). */
export function commandsUpdate(commands) {
  const availableCommands = [];
  for (const c of Array.isArray(commands) ? commands : []) {
    if (typeof c?.name !== "string" || !c.name) continue;
    const entry = { name: c.name, description: typeof c.description === "string" ? c.description : "" };
    if (typeof c.input?.hint === "string" && c.input.hint) entry.input = { hint: c.input.hint };
    const aliases = Array.isArray(c.aliases) ? c.aliases.filter((a) => typeof a === "string" && a) : [];
    if (aliases.length) entry.aliases = aliases;
    availableCommands.push(entry);
  }
  return { sessionUpdate: "available_commands_update", availableCommands };
}

/** A task's arguments as rawInput. The window links a sub-agent to its sync task by `mode === "sync"`, and the model
 *  leaves the mode of a sync task out in some calls: the translator writes it then. Anything else stays unchanged. */
const isTaskInput = (args) => !!(args && typeof args === "object" && !Array.isArray(args) && args.agent_type && args.prompt);
function taskInput(args) {
  return isTaskInput(args) && args.mode == null ? { ...args, mode: "sync" } : args;
}

/** How many ended message, reasoning and tool ids are remembered, so that a late delta or a repeated final event of
 *  one of them does no harm. Older ones are forgotten: the state stays small in a session that runs for days. */
const RECENT = 256;

/**
 * One translator per session handle. It starts live; `replaying(true)` while the stored history (`session.getEvents()`
 * after a resume, section 3.6) goes through it, then `replaying(false)`, so what the replay taught it (the owner of a
 * tool, whether a task completed) serves the live events that follow. `replaying(true)` may only wrap one synchronous
 * loop over the stored events: a live event pushed while it is on is taken for history and loses its signals.
 *
 * A replay follows the same rules, in the history's order; it differs only where the history does: a message's
 * reasoningText is its thought, a stored root `abort` of a Stop is the cancellation line (the session.info that
 * followed it live is not stored, nor is the answer it cut), no tool is marked running, and it gives no session state
 * and no signals (the backend sends the current state once after it). A tool without an end in the history stays
 * pending for the window to settle.
 *
 * Every user message chunk carries the message's id, so the window starts a bubble per message: two prompts stay two
 * messages also when nothing shown lies between them (a turn that failed, was killed or only called tools).
 *
 * `push(event)` returns `{ updates, signals }`; an event the translator does not know gives neither.
 *
 * State, and when it shrinks:
 * - the credit limit and whether the root's last reply asked for tools; a new root user message forgets the reply, and
 *   so does a root `assistant.idle` (the runtime also starts turns with no user message);
 * - message and reasoning ids whose deltas were translated, with their owner, until their final event;
 * - per tool call: its name, kind, owner and MCP source, until its completion (a permission may name it until then);
 *   after it only a task whose sub-agent still runs is kept, as `{ owner, task, completed, subagent }`, until the
 *   sub-agent ends (a background task's failure comes after its completion);
 * - what never gets its end (a message cut by Stop, a tool whose request was cancelled, a reasoning whose final event
 *   has another id) goes when its agent is done: the root's at a root `session.idle`, a sub-agent's when its task's
 *   sub-agent ends. A task whose sub-agent still runs stays. Their ids join the recent ones, so late events for them
 *   are still dropped;
 * - the last RECENT ended ids.
 * A cut in place (`cut()`) drops the message and reasoning state and the ended ids.
 */
export function createTranslator() {
  let replay = false;
  const streamedMessages = new Map(); // message id -> owner: its deltas were translated, its final event has not come
  const streamedReasoning = new Map(); // the same for reasoning ids
  const tools = new Map(); // toolCallId -> { toolName, kind, owner, mcpServerName, mcpConfigSource, mcpToolName, task, subagent, running, completed }
  const recent = new Set(); // "m:<id>", "r:<id>", "t:<id>" of what ended lately
  let limit = null; // the session's credit limit (sdk-limits.mjs), null: none known
  let reply = null; // the root's last reply since its user message or idle: null (none), "tools" or "answer"

  // an event without an id is never remembered: it cannot be told from another one
  const key = (prefix, id) => (id == null ? null : `${prefix}:${id}`);
  const isRecent = (prefix, id) => recent.has(key(prefix, id)); // never null: ended() skips it
  const ended = (prefix, id) => {
    if (id == null) return;
    recent.add(key(prefix, id));
    if (recent.size > RECENT) recent.delete(recent.values().next().value);
  };

  /** A message or reasoning's final event: nothing after deltas, else its whole text once; never twice. */
  function final(prefix, streamed, id, kind, content, owner, out) {
    if (isRecent(prefix, id)) return;
    ended(prefix, id);
    if (streamed.delete(id)) return;
    if (typeof content === "string" && content) out.updates.push(chunk(kind, content, id, owner));
  }

  function delta(prefix, streamed, id, kind, t, owner, out) {
    // empty text shows nothing and does not stand for the final text; a delta after the final event is late
    if (typeof t !== "string" || !t || isRecent(prefix, id)) return;
    if (id != null) streamed.set(id, owner);
    out.updates.push(chunk(kind, t, id, owner));
  }

  /** A task's sub-agent ended, or its tool call did: the entry goes once both are over. */
  function forgetTask(id, tool) {
    if (tool.completed && tool.subagent !== "running") tools.delete(id);
  }

  /** An agent (null: the root) has nothing left to do: what it left open never ends. Its streamed messages and
   *  thoughts and its tools go, all but a task whose sub-agent still runs; their ids count as ended. */
  function settle(who) {
    for (const [prefix, streamed] of [["m", streamedMessages], ["r", streamedReasoning]]) {
      for (const [id, o] of streamed) {
        if (o !== who) continue;
        streamed.delete(id);
        ended(prefix, id);
      }
    }
    for (const [id, tool] of tools) {
      if (tool.owner !== who || (tool.task && tool.subagent === "running")) continue;
      tools.delete(id);
      ended("t", id);
    }
  }

  function translate(e, out) {
    const d = e.data ?? {};
    const owner = typeof e.agentId === "string" && e.agentId ? e.agentId : null;
    limit = observeLimit(limit, e); // also in a replay: its limit lines say the limit of then
    switch (e.type) {
      case "assistant.message_delta":
        delta("m", streamedMessages, d.messageId, "agent_message_chunk", d.deltaContent, owner, out);
        return;
      case "assistant.message":
        if (isRecent("m", d.messageId)) return;
        if (!owner) reply = d.toolRequests?.length ? "tools" : "answer";
        // the stored history has no reasoning events: the thought of a message is its reasoningText there
        if (replay && typeof d.reasoningText === "string" && d.reasoningText) {
          out.updates.push(chunk("agent_thought_chunk", d.reasoningText, `${d.messageId}:reasoning`, owner));
        }
        final("m", streamedMessages, d.messageId, "agent_message_chunk", d.content, owner, out);
        return;
      case "assistant.reasoning_delta":
        delta("r", streamedReasoning, d.reasoningId, "agent_thought_chunk", d.deltaContent, owner, out);
        return;
      case "assistant.reasoning":
        final("r", streamedReasoning, d.reasoningId, "agent_thought_chunk", d.content, owner, out);
        return;
      case "user.message":
        if (!owner) reply = null;
        // a sub-agent's user message is the prompt of its task; an injected one was never typed
        if (owner || injected(d) || typeof d.content !== "string") return;
        // its id keeps it a bubble of its own in the window (the event's id when the message has none)
        out.updates.push(chunk("user_message_chunk", d.content, d.messageId ?? e.id, null));
        return;
      case "session.info":
        // every abort is followed by one: the line a Stop shows, and the marker of a mid-turn send (section 4.2)
        if (!owner && d.infoType === "cancellation") out.updates.push(chunk("agent_message_chunk", CANCELLED_TEXT, null, null));
        if (owner || d.infoType !== "session_limits" || !d.message) return;
        // a report of the credits used: a line of its own, and the session goes on
        if (!isLimitReached(d.message)) out.updates.push(chunk("agent_message_chunk", limitNotice(d.message), e.id, null));
        // over the credit limit: live the backend shows its card, a history gets a line, a bubble of its own
        else if (replay) out.updates.push(chunk("agent_message_chunk", limitLine(limit), e.id, null));
        else out.signals.push({ type: "limit", kind: reply === "answer" ? "finished" : "cut", event: e });
        return;
      case "abort":
        // live the session.info above shows it; a history has only the abort. Its line is drawn for every reason but
        // "user_abort" (the reason of a Stop is "user_initiated"): "user_abort" is what session.rpc.interruptMainTurn
        // gives, the app's own switch of a mid-turn send, whose line the live window takes as the switch point and
        // never shows. An interrupt by another client or by an MCP server has that reason too: live its line is
        // shown, in a replay it is not (backlog)
        if (replay && !owner && d.reason !== "user_abort") out.updates.push(chunk("agent_message_chunk", CANCELLED_TEXT, null, null));
        return;
      case "assistant.idle":
        if (!owner) reply = null;
        return;
      case "session.idle":
        // the runtime has nothing left to do for the root
        if (!owner) settle(null);
        return;
      case "tool.execution_start": {
        const id = d.toolCallId;
        if (typeof id !== "string" || tools.has(id) || isRecent("t", id)) return; // a repeated start
        const { title, kind, locations } = describeTool(d);
        tools.set(id, {
          toolName: d.toolName,
          kind,
          owner,
          mcpServerName: d.mcpServerName ?? null,
          mcpConfigSource: d.mcpConfigSource ?? null,
          mcpToolName: d.mcpToolName ?? null,
          task: isTaskInput(d.arguments),
          subagent: null,
          running: false,
          completed: false,
        });
        out.updates.push({ sessionUpdate: "tool_call", toolCallId: id, title, kind, status: "pending", rawInput: taskInput(d.arguments), locations, ...meta(owner) });
        return;
      }
      case "subagent.started": {
        const task = tools.get(d.toolCallId);
        if (owner && task) task.subagent = "running";
        return;
      }
      case "subagent.completed":
      case "subagent.failed": {
        // the sub-agent is done: what it left open never ends
        if (owner) settle(owner);
        const task = tools.get(d.toolCallId);
        if (!owner || !task) return;
        // a background task completed long ago: the window learns of the failure from this line. A sync task's own
        // failed completion follows, and the error is shown once, there.
        if (e.type === "subagent.failed" && task.completed) out.updates.push(chunk("agent_message_chunk", `Error: ${d.error ?? "the sub-agent failed"}`, null, owner));
        task.subagent = "ended";
        forgetTask(d.toolCallId, task);
        return;
      }
      case "permission.completed":
        if (String(d.result?.kind ?? "").startsWith("approved")) running(d.toolCallId, out);
        return;
      case "tool.execution_progress":
      case "tool.shell_output":
        running(d.toolCallId, out);
        return;
      case "tool.execution_complete": {
        const id = d.toolCallId;
        if (typeof id !== "string" || isRecent("t", id)) return; // a repeated completion
        const tool = tools.get(id);
        const fields = toolResult(tool ?? null, d);
        out.updates.push({ sessionUpdate: "tool_call_update", toolCallId: id, ...fields, ...meta(tool ? tool.owner : owner) });
        ended("t", id);
        if (!tool) return;
        // what later events still need: a task whose sub-agent runs on (its failure may come later)
        if (tool.task && tool.subagent === "running") tools.set(id, { owner: tool.owner, task: true, subagent: "running", completed: true });
        else tools.delete(id);
        return;
      }
      // session state: the root's only (a sub-agent has its own usage and model), and live only: a stored history's
      // state events are old, and the backend sends the current state once after a replay
      case "session.title_changed":
        if (!owner && !replay && typeof d.title === "string" && d.title) out.updates.push({ sessionUpdate: "session_info_update", title: d.title });
        return;
      case "session.usage_info":
        if (!owner && !replay && Number.isFinite(d.currentTokens) && Number.isFinite(d.tokenLimit)) {
          out.updates.push({ sessionUpdate: "usage_update", used: d.currentTokens, size: d.tokenLimit });
        }
        return;
      default:
        return; // most events are nobody's business here (model.*, system.message, …); MCP events are signals only
    }
  }

  /** The signals of an event: they depend on its type and envelope only, so a translation that throws keeps them. */
  function signals(e) {
    if (replay) return [];
    if (!Object.hasOwn(SIGNALS, e.type)) return []; // "constructor" is no event of ours
    const type = SIGNALS[e.type];
    const owned = typeof e.agentId === "string" && e.agentId;
    return ANYONE.has(type) || !owned ? [{ type, event: e }] : [];
  }

  /** A known tool runs: `in_progress` once, never after it finished. A stored history has no use for it. */
  function running(toolCallId, out) {
    const tool = tools.get(toolCallId);
    if (replay || !tool || tool.running || tool.completed) return;
    tool.running = true;
    out.updates.push({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", ...meta(tool.owner) });
  }

  const translator = {
    /** Whether the events pushed from now on are a stored history. Returns the translator. */
    replaying(on) {
      replay = !!on;
      return translator;
    },
    push(event) {
      if (!event || typeof event.type !== "string") return { updates: [], signals: [] };
      const out = { updates: [], signals: signals(event) };
      try {
        translate(event, out);
      } catch (error) {
        // an event of a shape nobody expected must not end the session: the backend logs it
        return { updates: [], signals: [...out.signals, { type: "error", error, event }] };
      }
      return out;
    },
    /** What the translator knows of a tool call (the permission decisions of section 5 need the owner and the MCP
     *  source): a copy, or null once it ended (a task whose sub-agent runs on keeps its owner). */
    tool(toolCallId) {
      const tool = tools.get(toolCallId);
      return tool ? { ...tool } : null;
    },
    /** The start of a tool call in the shape sdk-permissions.mjs `decide` reads as `context.start` (the
     *  tool.execution_start event's envelope and the fields it compares), made from this state: never its arguments.
     *  null once the tool ended. */
    start(toolCallId) {
      const tool = tools.get(toolCallId);
      if (!tool || tool.completed) return null;
      const data = { toolCallId, toolName: tool.toolName, mcpServerName: tool.mcpServerName, mcpConfigSource: tool.mcpConfigSource, mcpToolName: tool.mcpToolName };
      for (const k of Object.keys(data)) if (data[k] == null) delete data[k];
      return { ...(tool.owner ? { agentId: tool.owner } : {}), data };
    },
    /** The history was cut in place (the backend's truncate, design 7): the per-message state goes (the streamed
     *  messages and thoughts, the ended ids), so a reply after the cut whose id the cut-off part used is shown. The
     *  tools stay: a cut is refused while a turn runs, and a task whose sub-agent runs on still names its owner. */
    cut() {
      streamedMessages.clear();
      streamedReasoning.clear();
      recent.clear();
    },
    /** The sizes of the state, for tests. */
    stats: () => ({ messages: streamedMessages.size, reasoning: streamedReasoning.size, tools: tools.size, recent: recent.size }),
  };
  return translator;
}
