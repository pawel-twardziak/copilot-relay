// Scenario steps of the UI checks turned into the SDK events the Copilot runtime would send for them: the inverse of
// the tables in section 3 of docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, for the scripted runtime
// (scripted-runtime.mjs). A step { u: update } holds a session update of the app's contract (session-updates.mjs);
// the events made from it are what the SDK backend's translator turns back into that update, as far as the tables
// allow (the limits are named where they apply). A { perm: toolCall } step becomes a permission.requested of the
// matching kind (design section 5).
//
// An event here is { type, data, agentId?, ephemeral? }; the runtime adds id, timestamp and parentId, and the turn
// fields of root events (turnId, interactionId, originatingMessageId). Nothing here does I/O: the converter only keeps
// what the next steps need (the tools and sub-agents seen, the message and the thought being streamed).
//
// Shapes follow the recordings in fixtures/sdk/events (named where they matter):
// - every tool call is announced by an assistant.message whose toolRequests name it: the message being streamed, or
//   an empty one (mcp, subagents, tools-edit-claude). The real runtime puts the calls of one model answer in one
//   message; here each call that follows no text gets its own empty message (a known difference).
// - a thought rides on the message after it as reasoningText, and assistant.reasoning (ephemeral) follows that
//   message (tools-edit-claude 74-75, queue 191-193); a thought that nothing follows gets an empty message.
// - a sub-agent's events are framed as in fixture subagents (61-95): subagent.started, its own user.message with the
//   task's prompt, its turns, then assistant.turn_end and subagent.completed before the task's completion. A turn
//   ends after a tool round, and the next content opens the next turn (subagents 84-85).

const OWNER_KEY = "github.com/copilot";
const ownerOf = (u) => u?._meta?.[OWNER_KEY]?.agentId ?? null;
const lastWord = (text) => String(text ?? "").trim().split(/\s+/).at(-1) ?? "";
const slash = (p) => String(p).replaceAll("\\", "/");
const isTask = (input) => Boolean(input && typeof input === "object" && "agent_type" in input && "prompt" in input);
const BACKGROUND_ID = /agent_id: ([\w-]+)/;

/** The text of a tool update's content items and raw output, as the runtime puts it in `result.content`. */
function resultText(u) {
  const texts = (u.content ?? []).filter((c) => c?.type === "content" && c.content?.type === "text").map((c) => c.content.text);
  if (texts.length) return texts.join("");
  if (typeof u.rawOutput?.content === "string") return u.rawOutput.content;
  return "";
}

/** A `diff --git` text for one diff item, in the runtime's layout (fixture tools-edit): the paths with forward
 *  slashes, /dev/null for a file that did not exist, then one hunk of the removed and the added lines. `marker` adds
 *  the copilot:whole-file-v1 line a write permission's diff has (design section 5 strips it). */
function gitDiff({ path: file, oldText, newText }, marker = false) {
  const name = slash(file);
  const lines = (t) => (t ? t.replace(/\n$/, "").split("\n") : []);
  const removed = lines(oldText);
  const added = lines(newText);
  const from = removed.length ? `a/${name}` : "a/dev/null";
  const to = added.length || removed.length === 0 ? `b/${name}` : "b/dev/null";
  return [
    "",
    `diff --git a/${name} b/${name}`,
    ...(removed.length ? [] : ["create file mode 100644"]),
    "index 0000000..0000000 100644",
    `--- ${from}`,
    `+++ ${to}`,
    ...(marker ? ["copilot:whole-file-v1"] : []),
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n");
}

const editKind = (d) => (d.oldText == null || d.oldText === "" ? "create" : d.newText === "" ? "delete" : "edit");

/** apply_patch's argument (one string, fixture tools-edit) naming the files of a tool call: the translator takes
 *  the paths of an edit at its start from these lines (design 3.2). */
function patchText(kind, paths) {
  const head = kind === "delete" ? "*** Delete File: " : "*** Update File: ";
  const lines = kind === "move" && paths.length > 1 ? [`${head}${paths[0]}`, `*** Move to: ${paths[1]}`] : paths.map((p) => head + p);
  return ["*** Begin Patch", ...lines, "*** End Patch", ""].join("\n");
}

/** The MCP fields of a tool of the app's relay server, as the runtime gives them (fixture mcp, line 46): the server
 *  came from the session options, so its config source is "user" (design section 5). */
export function relayToolFields(tool) {
  return { toolTitle: tool, mcpServerName: "relay", mcpConfigServerName: "relay", mcpTransport: "http", mcpConfigSource: "user", mcpToolName: tool };
}

/**
 * The tool a tool_call update stands for: the tool name, arguments and the other start fields the translator reads
 * (design 3.2, the tool table read backwards). rawInput is always passed on as the arguments when present, as the
 * translator passes the arguments on as rawInput.
 */
export function toolOf(u) {
  const input = u.rawInput;
  const title = u.title ?? "";
  const paths = (u.locations ?? []).map((l) => l.path).filter(Boolean);
  if (isTask(input)) return { toolName: "task", arguments: input };
  // an MCP tool's name already is <server>-<tool> (design 3.2, [run])
  if (title.startsWith("relay-")) return { toolName: title, arguments: input ?? {}, ...relayToolFields(title.slice("relay-".length)) };
  switch (u.kind) {
    case "execute":
      // the translator titles a shell tool by its command; a call without rawInput gets its title as the command
      return { toolName: "bash", toolTitle: "Running command", arguments: input ?? { command: title }, shellToolInfo: { possiblePaths: [], hasWriteFileRedirection: false } };
    case "read": {
      // the translator titles a view "Viewing <path>": the path is the location, else the title's last word (a guess
      // for titles like "cat b.txt")
      const line = u.locations?.[0]?.line;
      return { toolName: "view", toolTitle: "Viewing file", arguments: input ?? { path: paths[0] ?? lastWord(title), ...(line != null ? { view_range: [line, line] } : {}) } };
    }
    case "search":
      return { toolName: "rg", toolTitle: title, arguments: input ?? { pattern: title } };
    case "edit":
    case "delete":
    case "move":
      if (title === "apply_patch" || u.kind !== "edit") return { toolName: "apply_patch", toolTitle: "Applying patch", arguments: input ?? patchText(u.kind, paths) };
      // a Claude model's edit tool (fixture tools-edit-claude); the translator titles it "Editing <path>"
      return { toolName: "edit", toolTitle: "Editing file", arguments: input ?? { path: paths[0] ?? lastWord(title) } };
    case "fetch":
      // no row of the tool table gives `fetch`: the translator will say `other` (a known limit)
      return { toolName: "web_fetch", toolTitle: title, arguments: input ?? { url: title } };
    default: {
      const toolName = /^[\w-]+$/.test(title) ? title : "tool";
      return { toolName, ...(toolName !== title ? { toolTitle: title } : {}), arguments: input ?? {} };
    }
  }
}

/** The toolRequests entry of a tool's start fields (fixture mcp, line 45). */
function toolRequest(toolCallId, tool) {
  const { toolName, arguments: args, ...rest } = tool;
  const mcp = rest.mcpServerName ? { mcpServerName: rest.mcpServerName, mcpToolName: rest.mcpToolName } : {};
  return { toolCallId, name: toolName, arguments: args, type: "function", ...(rest.toolTitle ? { toolTitle: rest.toolTitle } : {}), ...mcp };
}

/** The permission.requested data of a { perm: toolCall } step (design section 5 read backwards; shapes of the
 *  fixtures permission-shell, tools-edit and mcp). */
export function permissionData(toolCall, requestId) {
  const toolCallId = toolCall.toolCallId;
  const title = toolCall.title ?? "";
  const input = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : null;
  const path0 = toolCall.locations?.[0]?.path ?? input?.path ?? lastWord(title);
  let permissionRequest;
  let promptRequest;
  if (title.startsWith("relay-")) {
    const bare = title.slice("relay-".length);
    permissionRequest = { kind: "mcp", toolCallId, serverName: "relay", toolName: title, toolTitle: bare, args: input ?? {}, readOnly: false };
    promptRequest = { kind: "mcp", serverName: "relay", toolName: bare, toolTitle: bare, args: input ?? {}, toolCallId };
  } else if (toolCall.kind === "execute") {
    const command = typeof input?.command === "string" ? input.command : title;
    const identifier = command.trim().split(/\s+/)[0] ?? "";
    // the intention is the model's own words (fixture permission-shell); a description, else made from the command
    const intention = typeof input?.description === "string" ? input.description : `Run ${command}`;
    permissionRequest = {
      kind: "shell", toolCallId, fullCommandText: command, shellType: "bash", intention, commands: [{ identifier, readOnly: false, allowMatchIdentifier: null }],
      hasParseErrors: false, possiblePaths: [], canOfferSessionApproval: true, hasWriteFileRedirection: false, possibleUrls: [],
    };
    promptRequest = { kind: "commands", fullCommandText: command, intention, commandIdentifiers: [identifier], canOfferSessionApproval: true, toolCallId };
  } else if (toolCall.kind === "edit" || toolCall.kind === "delete" || toolCall.kind === "move") {
    const diffs = (toolCall.content ?? []).filter((c) => c?.type === "diff");
    const intention = toolCall.kind === "delete" ? "Delete file" : diffs[0] && editKind(diffs[0]) === "create" ? "Create file" : "Update file";
    const newFileContents = diffs[0]?.newText;
    permissionRequest = {
      kind: "write", toolCallId, intention, fileName: diffs[0]?.path ?? path0, diff: diffs.map((d) => gitDiff(d, true)).join(""),
      ...(newFileContents != null ? { newFileContents } : {}), canOfferSessionApproval: true,
      fileEdits: diffs.map((d) => ({ ...(d.oldText ? { before: { path: d.path, content: d.oldText } } : {}), after: { path: d.path, content: d.newText ?? "" } })),
    };
    promptRequest = { ...permissionRequest };
  } else if (toolCall.kind === "read") {
    permissionRequest = { kind: "read", toolCallId, intention: `Read file: ${path0}`, path: path0 };
    promptRequest = { ...permissionRequest };
  } else if (toolCall.kind === "fetch") {
    permissionRequest = { kind: "url", toolCallId, intention: title, url: input?.url ?? title };
    promptRequest = { ...permissionRequest };
  } else {
    permissionRequest = { kind: "custom-tool", toolCallId, toolName: title || "tool", toolDescription: title, ...(input ? { args: input } : {}) };
    promptRequest = { ...permissionRequest };
  }
  return { requestId, permissionRequest, promptRequest, permissionMode: "manual" };
}

/** permission.completed's result for a decision of handlePendingPermissionRequest. `approved` is [run]; the other
 *  kinds are the event's union in session-events.d.ts, matched to the decision by name. */
export function completedResult(decision) {
  switch (decision?.kind) {
    case "approve-for-session":
      return { kind: "approved-for-session", ...(decision.approval ? { approval: decision.approval } : {}) };
    case "approve-for-location":
      return { kind: "approved-for-location", ...(decision.approval ? { approval: decision.approval } : {}), ...(decision.locationKey ? { locationKey: decision.locationKey } : {}) };
    case "approve-read-only-for-session":
      return { kind: "approved-read-only-for-session", ...(decision.directories ? { directories: decision.directories } : {}) };
    case "reject":
      return { kind: "denied-interactively-by-user", ...(decision.feedback ? { feedback: decision.feedback } : {}) };
    case "user-not-available":
      return { kind: "denied-no-approval-rule-and-could-not-request-from-user" };
    case "cancelled":
      return { kind: "cancelled", ...(decision.reason ? { reason: decision.reason } : {}) }; // [run] spec2.log F
    default:
      return { kind: "approved" };
  }
}

/** Whether a decision lets the tool run. */
export const approves = (decision) => String(decision?.kind ?? "").startsWith("approve");

/** The to-do rows (plan.readSqlTodos) a plan update stands for: the translator maps a row's title and status back
 *  (design 3.4). */
export function todoRows(planUpdate) {
  const status = (s) => (s === "completed" ? "done" : s === "in_progress" ? "in_progress" : "pending");
  return (planUpdate.entries ?? []).map((e, i) => ({ id: `todo-${i + 1}`, title: e.content, description: "", status: status(e.status), createdAt: new Date(0).toISOString() }));
}

/** The commands (commands.list) an available_commands_update stands for. */
export function commandRows(update) {
  return (update.availableCommands ?? []).map((c) => ({
    name: c.name,
    description: c.description ?? "",
    kind: "skill",
    ...(c.input?.hint ? { input: { hint: c.input.hint } } : {}),
    allowDuringAgentExecution: false,
  }));
}

/** The events a change of the config options gives (the runtime's own events of a set; fixtures models, plan-mode,
 *  agent-discovered). Options the SDK has no event for (a context size select) give none. */
export function configEvents(before, after) {
  const current = (list, id) => list?.find((o) => o.id === id)?.currentValue;
  const events = [];
  for (const option of after ?? []) {
    const was = current(before, option.id);
    const now = option.currentValue;
    if (was === now) continue;
    if (option.id === "model") events.push({ type: "session.model_change", data: { source: "sdk", previousModel: was ?? null, newModel: now } });
    else if (option.id === "mode") events.push({ type: "session.mode_changed", data: { previousMode: was, newMode: now } });
    else if (option.id === "agent") events.push(agentEvent(option, now));
    else if (option.id === "allow_all") events.push({ type: "session.permissions_changed", data: { previousMode: PERMISSION_MODES[was] ?? "manual", mode: PERMISSION_MODES[now] ?? "manual" } });
  }
  return events;
}

/** The ACP Permissions select's values against the SDK's permission modes (design section 6). */
export const PERMISSION_MODES = { off: "manual", auto: "assisted", on: "allow-all" };

/** subagent.selected (root, no agentId: fixture agent-discovered) or subagent.deselected for "" . */
export function agentEvent(option, value, tools) {
  if (!value) return { type: "subagent.deselected", data: {} };
  const agentDisplayName = option?.options?.find((o) => o.value === value)?.name ?? value;
  return { type: "subagent.selected", data: { agentName: value, agentDisplayName, ...(tools ? { tools } : {}) } };
}

/**
 * A converter for one session's steps. convert(update) returns the events of a { u } step; permission(toolCall,
 * requestId) the permission.requested event of a { perm } step; flush() the events that close the message or thought
 * being streamed (call it before anything that is not a step of this converter: a turn's end, a permission request,
 * an event of an { e } step); discard() forgets them instead (a Stop or an interrupt: the runtime stores no partial
 * message, fixtures abort and interrupt-queued). It throws on an update it cannot express as SDK events.
 *
 * newId: ids for messages the scenario did not name.
 */
export function createConverter({ newId = () => globalThis.crypto.randomUUID() } = {}) {
  const tools = new Map(); // toolCallId -> { agentId, toolName, completed, task: rawInput of a task, agent: its agentId }
  const agents = new Map(); // agentId -> { taskId, opened, finished, turnId, toolRound, interactionId }
  let open = null; // the message being streamed: { id, agentId, text, reasoning }
  let thought = null; // a thought that waits for its message: { id, agentId, text }

  const envelope = (event, agentId) => (agentId ? { ...event, agentId } : event);

  function messageEvents({ id, agentId, text, reasoning }, requests = []) {
    const out = [envelope({ type: "assistant.message", data: { messageId: id, content: text, toolRequests: requests, ...(reasoning ? { reasoningText: reasoning.text } : {}) } }, agentId)];
    if (reasoning) out.push(envelope({ type: "assistant.reasoning", data: { reasoningId: reasoning.id, content: reasoning.text }, ephemeral: true }, agentId));
    return out;
  }

  /** Closes what is being streamed: the open message (with the tool requests that end it), and a thought nothing
   *  took (an empty message carries it, or the tool requests' message). owner: whose tool requests they are; their
   *  empty message is that agent's (fixture subagents 72), a root message only for a root tool. */
  function flush(requests = [], owner = null) {
    const out = [];
    if (open) {
      out.push(...messageEvents(open, requests));
      requests = [];
      open = null;
    }
    if (thought || requests.length) {
      const agentId = thought?.agentId ?? owner;
      out.push(...messageEvents({ id: newId(), agentId, text: "", reasoning: thought }, requests));
      thought = null;
    }
    return out;
  }
  function discard() {
    open = null;
    thought = null;
  }

  /** The sub-agent of an owned event: started when first seen (a sync task that is open and has none yet), its own
   *  user.message and first turn; a new turn after a tool round. */
  function agentTurn(agentId) {
    if (!agentId) return [];
    let agent = agents.get(agentId);
    const out = [];
    if (!agent) {
      const taskId = [...tools].find(([, t]) => t.task && !t.completed && !t.agent && t.task.mode !== "background")?.[0] ?? null;
      agent = { taskId, opened: false, finished: false, turnId: 0, toolRound: false, interactionId: newId() };
      agents.set(agentId, agent);
      if (taskId) {
        tools.get(taskId).agent = agentId;
        out.push(started(agentId, taskId, "sync"));
      }
      // an agent no task started (panel-scenario, prompt 3): its events come without the frame
    }
    if (!agent.taskId) return out;
    const parentToolCallId = agent.taskId;
    if (!agent.opened) {
      agent.opened = true;
      const prompt = tools.get(agent.taskId)?.task?.prompt ?? "";
      out.push(envelope({ type: "user.message", data: { content: prompt, messageId: newId(), interactionId: agent.interactionId } }, agentId));
      out.push(envelope({ type: "assistant.turn_start", data: { turnId: "0", interactionId: agent.interactionId, agentMode: "interactive", parentToolCallId } }, agentId));
    } else if (agent.toolRound) {
      agent.toolRound = false;
      out.push(envelope({ type: "assistant.turn_end", data: { turnId: String(agent.turnId), parentToolCallId } }, agentId));
      agent.turnId++;
      out.push(envelope({ type: "assistant.turn_start", data: { turnId: String(agent.turnId), interactionId: agent.interactionId, agentMode: "interactive", parentToolCallId } }, agentId));
    }
    return out;
  }
  function started(agentId, taskId, executionMode) {
    const task = tools.get(taskId)?.task ?? {};
    return envelope({ type: "subagent.started", data: { toolCallId: taskId, agentName: task.agent_type ?? "", agentDisplayName: task.description ?? task.name ?? "", agentDescription: task.description ?? "", executionMode } }, agentId);
  }
  /** The end of a sync sub-agent, before its task completes: its turn's end and subagent.completed. */
  function agentEnd(taskId) {
    const agentId = tools.get(taskId)?.agent;
    const agent = agentId && agents.get(agentId);
    if (!agent || agent.finished || tools.get(taskId).task.mode === "background") return [];
    agent.finished = true;
    const task = tools.get(taskId).task;
    return [
      ...(agent.opened ? [envelope({ type: "assistant.turn_end", data: { turnId: String(agent.turnId), parentToolCallId: taskId } }, agentId)] : []),
      envelope({ type: "subagent.completed", data: { toolCallId: taskId, agentName: task.agent_type ?? "", agentDisplayName: task.description ?? task.name ?? "" } }, agentId),
    ];
  }

  function text(kind, u) {
    const agentId = ownerOf(u);
    const chunk = u.content?.type === "text" ? u.content.text : "";
    if (kind === "message" && !u.messageId && agentId && chunk.startsWith("Error:")) return failed(agentId, chunk.replace(/^Error:\s*/, ""));
    const id = u.messageId ?? newId();
    const events = [];
    if ((open && open.agentId !== agentId) || (thought && thought.agentId !== agentId)) events.push(...flush());
    events.push(...agentTurn(agentId));
    if (kind === "reasoning") {
      // a thought after text: that text's message is complete, the thought goes with the next one
      if (open) events.push(...flush());
      if (thought && thought.id !== id) events.push(...flush());
      thought ??= { id, agentId, text: "" };
      thought.text += chunk;
      events.push(envelope({ type: "assistant.reasoning_delta", data: { reasoningId: id, deltaContent: chunk }, ephemeral: true }, agentId));
      return events;
    }
    if (open && open.id !== id) events.push(...flush());
    if (!open) {
      open = { id, agentId, text: "", reasoning: thought };
      thought = null;
      events.push(envelope({ type: "assistant.message_start", data: { messageId: id }, ephemeral: true }, agentId));
    }
    open.text += chunk;
    events.push(envelope({ type: "assistant.message_delta", data: { messageId: id, deltaContent: chunk }, ephemeral: true }, agentId));
    return events;
  }

  /** An owned "Error:" chunk: the sub-agent failed (design 1, 3.3). Its task is the one it was started for; an agent
   *  without one cannot say which task failed. Fixture subagents-failed: the agent's turn ends, its session.error,
   *  then subagent.failed. */
  function failed(agentId, error) {
    const agent = agents.get(agentId);
    if (!agent?.taskId) throw new Error(`from-update: a failed sub-agent (${agentId}) with no task it was started for`);
    agent.finished = true;
    const task = tools.get(agent.taskId)?.task ?? {};
    return [
      ...flush(),
      ...(agent.opened ? [envelope({ type: "assistant.turn_end", data: { turnId: String(agent.turnId), parentToolCallId: agent.taskId } }, agentId)] : []),
      envelope({ type: "session.error", data: { errorType: "query", message: `Execution failed: ${error}` } }, agentId),
      envelope({ type: "subagent.failed", data: { toolCallId: agent.taskId, agentName: task.agent_type ?? "", agentDisplayName: task.description ?? task.name ?? "", error } }, agentId),
    ];
  }

  function complete(u, agentId) {
    const known = tools.get(u.toolCallId);
    if (known) known.completed = true;
    if (agentId && agents.get(agentId)) agents.get(agentId).toolRound = true;
    const before = known?.task ? agentEnd(u.toolCallId) : [];
    if (u.status === "failed") {
      const message = typeof u.rawOutput?.message === "string" ? u.rawOutput.message : resultText(u) || "failed";
      const error = { message, ...(u.rawOutput?.code != null ? { code: u.rawOutput.code } : {}) };
      return [...before, envelope({ type: "tool.execution_complete", data: { toolCallId: u.toolCallId, success: false, error } }, agentId)];
    }
    const diffs = (u.content ?? []).filter((c) => c?.type === "diff");
    const content = resultText(u);
    const data = { toolCallId: u.toolCallId, success: true, result: { content } };
    if (diffs.length) {
      // the paths of an edit come from fileEdits at completion, the diff from detailedContent (design 3.2)
      data.fileEdits = diffs.map((d) => ({ path: d.path, kind: editKind(d) }));
      data.result.detailedContent = diffs.map((d) => gitDiff(d)).join("");
      if (!data.result.content) data.result.content = `Modified ${diffs.length} file(s): ${diffs.map((d) => d.path).join(", ")}`;
    }
    // a background task names its sub-agent in its result: the sub-agent starts as the task completes (design 3.3)
    const background = known?.task?.mode === "background" ? BACKGROUND_ID.exec(content)?.[1] : null;
    if (background && !agents.has(background)) {
      known.agent = background;
      agents.set(background, { taskId: u.toolCallId, opened: false, finished: false, turnId: 0, toolRound: false, interactionId: newId() });
      before.push(started(background, u.toolCallId, "background"));
    }
    return [...before, envelope({ type: "tool.execution_complete", data }, agentId)];
  }

  function toolCall(u) {
    const agentId = ownerOf(u);
    const tool = toolOf(u);
    const events = [];
    if ((open && open.agentId !== agentId) || (thought && thought.agentId !== agentId)) events.push(...flush());
    events.push(...agentTurn(agentId));
    events.push(...flush([toolRequest(u.toolCallId, tool)], agentId));
    tools.set(u.toolCallId, { agentId, toolName: tool.toolName, completed: false, task: isTask(u.rawInput) ? u.rawInput : null, agent: null });
    events.push(envelope({ type: "tool.execution_start", data: { toolCallId: u.toolCallId, ...tool } }, agentId));
    if (u.status === "in_progress") events.push(envelope({ type: "tool.execution_progress", data: { toolCallId: u.toolCallId, progressMessage: "" }, ephemeral: true }, agentId));
    if (u.status === "completed" || u.status === "failed") events.push(...complete(u, agentId));
    return events;
  }

  function toolUpdate(u) {
    // a sub-agent's tool events all carry its agentId, also when the update does not repeat the owner
    const agentId = ownerOf(u) ?? tools.get(u.toolCallId)?.agentId ?? null;
    if (u.status === "completed" || u.status === "failed") return [...flush(), ...complete(u, agentId)];
    if (u.status === "in_progress") return [envelope({ type: "tool.execution_progress", data: { toolCallId: u.toolCallId, progressMessage: "" }, ephemeral: true }, agentId)];
    throw new Error(`from-update: a tool_call_update without a new status has no SDK event (${JSON.stringify(u)})`);
  }

  function convert(u) {
    switch (u?.sessionUpdate) {
      case "agent_message_chunk":
        return text("message", u);
      case "agent_thought_chunk":
        return text("reasoning", u);
      case "user_message_chunk":
        // a message of the user that no prompt of the app sent (a turn the runtime queued itself)
        return [...flush(), { type: "user.message", data: { content: u.content?.text ?? "", messageId: newId(), delivery: "queued" } }];
      case "tool_call":
        return toolCall(u);
      case "tool_call_update":
        return toolUpdate(u);
      case "plan":
        // the plan comes from plan.readSqlTodos() after this event (design 3.4); the runtime stores todoRows(u)
        return [...flush(), { type: "session.todos_changed", data: {}, ephemeral: true }];
      case "session_info_update":
        return [...flush(), { type: "session.title_changed", data: { title: u.title ?? "" }, ephemeral: true }];
      case "usage_update":
        return [...flush(), { type: "session.usage_info", data: { currentTokens: u.used, tokenLimit: u.size, messagesLength: 0 }, ephemeral: true }];
      case "available_commands_update":
        // commands.changed carried an empty list in every run; the list is read with commands.list (design 3.4)
        return [...flush(), { type: "commands.changed", data: { commands: (u.availableCommands ?? []).map(({ name, description }) => ({ name, ...(description ? { description } : {}) })) }, ephemeral: true }];
      case "config_option_update":
        // the runtime applies the options and sends configEvents(before, after); nothing to send for the update itself
        return flush();
      default:
        throw new Error(`from-update: no SDK event for the update ${JSON.stringify(u)}`);
    }
  }

  function permission(toolCall, requestId) {
    const agentId = ownerOf(toolCall) ?? tools.get(toolCall.toolCallId)?.agentId ?? null;
    return envelope({ type: "permission.requested", data: permissionData(toolCall, requestId) }, agentId);
  }

  /** Whether an update is root content that a model answer brings (a new turn after a tool round, design 3.5). */
  const isRootContent = (u) => !ownerOf(u) && ["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(u?.sessionUpdate);

  return {
    convert, permission, flush: () => flush(), discard, isRootContent,
    ownerOf: (toolCallId) => tools.get(toolCallId)?.agentId ?? null,
    /** Starts a tool call the runtime makes itself (a relay tool): its announcing message and start event. */
    startTool(toolCallId, tool) {
      const events = flush([toolRequest(toolCallId, tool)]);
      tools.set(toolCallId, { agentId: null, toolName: tool.toolName, completed: false, task: null, agent: null });
      events.push({ type: "tool.execution_start", data: { toolCallId, ...tool } });
      return events;
    },
  };
}
