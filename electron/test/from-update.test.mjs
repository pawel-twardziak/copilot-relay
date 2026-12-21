// Tests for the conversion of the scripted agent's steps into SDK events (electron/test/fixtures/sdk/from-update.mjs),
// which lets the scripted runtime play the scenario files of the scripted agent. The per-kind tests cover every update
// kind the scenario files use (listed in the first test), with the shapes of the recordings in fixtures/sdk/events.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { completedResult, createConverter, permissionData, toolOf } from "./fixtures/sdk/from-update.mjs";

const SCENARIOS = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "scenarios");
const load = (file, query = "") => import(pathToFileURL(path.join(SCENARIOS, file)).href + query);
// the step kinds the scripted runtime plays without a conversion
const PLAYED = ["end", "wait", "todosRead", "relay", "checkpoint", "credits", "error", "e", "ask", "planExit"];

/**
 * The scenarios whose prompts are a function: one prompt text per branch of the function, so that every branch is
 * walked. A branch no text can reach is named in `unreachable`. The keeper's ping wait is read from the environment
 * when the module loads: a second copy of the module is loaded with it set.
 */
async function branchTexts() {
  const comms = await load("comms-scenario.mjs");
  const fallback = await load("fallback-scenario.mjs");
  const limit = await load("limit-card-scenario.mjs");
  const { KEEPALIVE_MARKER } = await import("../cache-keeper.mjs");
  process.env.SCRIPTED_KEEPER_PING_WAIT_MS = "5";
  const keeperWait = await load("keeper-scenario.mjs", "?ping-wait");
  delete process.env.SCRIPTED_KEEPER_PING_WAIT_MS;
  return [
    { file: "action-scenario.mjs", texts: ["relay_json close_session {}", 'relay_json set_pinned {"pinned":true}'] },
    { file: "backend-scenario.mjs", texts: ["/rename New", "/compact nothing", "/compact now", "perm wait", "perm", "tier", "tier back", "wait", "hello"] },
    { file: "comms-scenario.mjs", texts: ["a\nwork", `the task ${comms.SLOW}`, `create_session x ${comms.SLOW}`, "send_message a hi"], same: [[2, 3]] },
    {
      file: "fallback-scenario.mjs",
      texts: ["send_message a hi", "[continue after queued messages]\ngo", "[queued message, delivered during your work]\nmore", fallback.TASK_WAIT, fallback.TASK, "a relay notice"],
    },
    { file: "keeper-scenario.mjs", texts: [`${KEEPALIVE_MARKER} ping`, "/compact", "hello"] },
    { file: "keeper-scenario.mjs", module: keeperWait, texts: [`${KEEPALIVE_MARKER} ping`] },
    { file: "limit-card-scenario.mjs", texts: ["send_message a hi", limit.CUT, limit.FINISHED, "Continue.", fallback.TASK, "hello"] },
    { file: "model-switch-scenario.mjs", texts: ["more"] }, // one branch: every turn reports 150k tokens
  ];
}
const unreachable = []; // every branch of the function scenarios is reached by a text above

test("every step of every scenario file converts; every branch of the function scenarios is walked", async () => {
  const files = readdirSync(SCENARIOS).filter((f) => f.endsWith("-scenario.mjs"));
  assert.ok(files.length >= 20, `only ${files.length} scenario files`);
  const lists = []; // [where, steps]
  const functions = new Set();
  for (const file of files) {
    const scenario = (await load(file)).default;
    if (Array.isArray(scenario.prompts)) scenario.prompts.forEach((steps, n) => lists.push([`${file} prompt ${n}`, steps]));
    else if (typeof scenario.prompts === "function") functions.add(file);
  }
  const walked = new Set();
  for (const { file, module, texts, same = [] } of await branchTexts()) {
    walked.add(file);
    const prompts = (module ?? (await load(file))).default.prompts;
    const results = texts.map((t, n) => prompts(t, n));
    // each text reaches a branch of its own: their step lists differ in shape (ids and texts aside)
    const shape = (steps) => JSON.stringify(steps.map((s) => Object.keys(s).concat(s.u ? [s.u.sessionUpdate, s.u.kind ?? "", s.u.status ?? ""] : [])));
    const shapes = results.map(shape);
    const twins = new Set(same.flat());
    for (let i = 0; i < shapes.length; i++) {
      for (let j = i + 1; j < shapes.length; j++) {
        if (twins.has(i) && twins.has(j)) continue; // two texts the same branch answers (named in `same`)
        if (shapes[i] === shapes[j] && JSON.stringify(results[i]) === JSON.stringify(results[j])) assert.fail(`${file}: "${texts[i]}" and "${texts[j]}" reach the same branch`);
      }
    }
    results.forEach((steps, n) => lists.push([`${file} "${texts[n]}"`, steps]));
  }
  assert.deepEqual([...walked].sort(), [...functions].sort(), "a function scenario has no branch texts");
  assert.deepEqual(unreachable, []);

  const kinds = new Set();
  let steps = 0;
  for (const [where, list] of lists) {
    const converter = createConverter({ newId: () => "id" });
    for (const step of list) {
      steps++;
      const at = `${where}: ${JSON.stringify(step)}`;
      if ("u" in step) {
        kinds.add(step.u.sessionUpdate);
        assert.doesNotThrow(() => converter.convert(step.u), at);
      } else if ("perm" in step) assert.equal(converter.permission(step.perm, "r1").type, "permission.requested", at);
      else assert.ok(PLAYED.some((k) => k in step), `a step of no known kind: ${at}`);
    }
    converter.flush();
  }
  assert.ok(steps > 100, `only ${steps} steps`);
  // the kinds the tests below cover one by one
  assert.deepEqual([...kinds].sort(), ["agent_message_chunk", "agent_thought_chunk", "config_option_update", "plan", "session_info_update", "tool_call", "tool_call_update", "usage_update"]);
});

const owned = (agentId) => ({ _meta: { "github.com/copilot": { agentId } } });
const chunk = (messageId, text, more = {}) => ({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text }, ...more });
const thought = (messageId, text) => ({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text } });
const call = (toolCallId, fields, more = {}) => ({ sessionUpdate: "tool_call", toolCallId, status: "pending", ...fields, ...more });
const update = (toolCallId, fields, more = {}) => ({ sessionUpdate: "tool_call_update", toolCallId, ...fields, ...more });
const result = (t) => ({ content: [{ type: "content", content: { type: "text", text: t } }], rawOutput: { content: t } });
const brief = (events) => events.map((e) => [e.type, ...(e.agentId ? [e.agentId] : [])]);
let ids = 0;
const converter = () => createConverter({ newId: () => `n${++ids}` });

test("chunks of one message: message_start, deltas, then one stored message when another message begins", () => {
  const c = converter();
  assert.deepEqual(c.convert(chunk("m1", "a")).map((e) => [e.type, e.ephemeral, e.data]), [
    ["assistant.message_start", true, { messageId: "m1" }],
    ["assistant.message_delta", true, { messageId: "m1", deltaContent: "a" }],
  ]);
  assert.deepEqual(brief(c.convert(chunk("m1", "b"))), [["assistant.message_delta"]]);
  const next = c.convert(chunk("m2", "c"));
  assert.deepEqual(brief(next), [["assistant.message"], ["assistant.message_start"], ["assistant.message_delta"]]);
  assert.deepEqual([next[0].data, next[0].ephemeral], [{ messageId: "m1", content: "ab", toolRequests: [] }, undefined]);
  assert.deepEqual(c.flush()[0].data.content, "c");
  assert.deepEqual(c.flush(), []);
});

test("a thought rides on the next message as reasoningText, and assistant.reasoning comes after it (fixture tools-edit-claude 74-75)", () => {
  const c = converter();
  assert.deepEqual(c.convert(thought("th1", "Think")).map((e) => [e.type, e.ephemeral, e.data]), [["assistant.reasoning_delta", true, { reasoningId: "th1", deltaContent: "Think" }]]);
  c.convert(thought("th1", "ing."));
  c.convert(chunk("m1", "Said."));
  const out = c.flush();
  assert.deepEqual(brief(out), [["assistant.message"], ["assistant.reasoning"]]);
  assert.deepEqual(out[0].data, { messageId: "m1", content: "Said.", toolRequests: [], reasoningText: "Thinking." });
  assert.deepEqual([out[1].data, out[1].ephemeral], [{ reasoningId: "th1", content: "Thinking." }, true]);

  // a thought after text: the text's message is complete without it; a thought nothing follows gets an empty message
  const d = converter();
  d.convert(chunk("m1", "First."));
  const closed = d.convert(thought("th2", "Then."));
  assert.deepEqual(brief(closed), [["assistant.message"], ["assistant.reasoning_delta"]]);
  assert.equal(closed[0].data.reasoningText, undefined);
  const carrier = d.flush();
  assert.deepEqual(brief(carrier), [["assistant.message"], ["assistant.reasoning"]]);
  assert.deepEqual([carrier[0].data.content, carrier[0].data.reasoningText], ["", "Then."]);
});

test("a tool call is announced by a message that names it: the open message, else an empty one; a thought goes with it", () => {
  const c = converter();
  c.convert(chunk("m1", "I'll look."));
  const first = c.convert(call("t1", { title: "ls", kind: "execute", rawInput: { command: "ls" } }));
  assert.deepEqual(brief(first), [["assistant.message"], ["tool.execution_start"]]);
  assert.deepEqual(first[0].data.toolRequests, [{ toolCallId: "t1", name: "bash", arguments: { command: "ls" }, type: "function", toolTitle: "Running command" }]);
  assert.equal(first[0].data.content, "I'll look.");
  c.convert(thought("th", "Now read."));
  const second = c.convert(call("t2", { title: "cat b.txt", kind: "read", status: "completed", ...result("hello") }));
  assert.deepEqual(brief(second), [["assistant.message"], ["assistant.reasoning"], ["tool.execution_start"], ["tool.execution_complete"]]);
  assert.deepEqual([second[0].data.content, second[0].data.reasoningText, second[0].data.toolRequests[0].name], ["", "Now read.", "view"]);
  assert.deepEqual(second.at(-1).data, { toolCallId: "t2", success: true, result: { content: "hello" } });
  const progress = c.convert(call("t3", { title: "ls", kind: "execute", status: "in_progress" }));
  assert.deepEqual(brief(progress), [["assistant.message"], ["tool.execution_start"], ["tool.execution_progress"]]);
  assert.deepEqual(brief(c.convert(update("t3", { status: "in_progress" }))), [["tool.execution_progress"]]);
});

test("tool kinds become the runtime's tools, with the start fields the translator reads", () => {
  assert.deepEqual(toolOf(call("t", { kind: "execute", title: "ls -la" })), {
    toolName: "bash", toolTitle: "Running command", arguments: { command: "ls -la" }, shellToolInfo: { possiblePaths: [], hasWriteFileRedirection: false },
  });
  assert.deepEqual(toolOf(call("t", { kind: "read", title: "cat b.txt" })), { toolName: "view", toolTitle: "Viewing file", arguments: { path: "b.txt" } });
  assert.deepEqual(toolOf(call("t", { kind: "read", title: "Read", locations: [{ path: "a.txt", line: 3 }] })).arguments, { path: "a.txt", view_range: [3, 3] });
  assert.deepEqual(toolOf(call("t", { kind: "search", title: "Find x" })), { toolName: "rg", toolTitle: "Find x", arguments: { pattern: "Find x" } });
  assert.equal(toolOf(call("t", { kind: "fetch", title: "Get it" })).toolName, "web_fetch");
  assert.deepEqual(toolOf(call("t", { kind: "edit", title: "Edit a.txt", locations: [{ path: "a.txt" }] })), { toolName: "edit", toolTitle: "Editing file", arguments: { path: "a.txt" } });
  assert.deepEqual(toolOf(call("t", { kind: "delete", title: "Delete", locations: [{ path: "a.txt" }] })).arguments, "*** Begin Patch\n*** Delete File: a.txt\n*** End Patch\n");
  assert.deepEqual(toolOf(call("t", { kind: "move", title: "apply_patch", locations: [{ path: "a" }, { path: "b" }] })).arguments, "*** Begin Patch\n*** Update File: a\n*** Move to: b\n*** End Patch\n");
  assert.deepEqual(toolOf(call("t", { kind: "think", title: "Explore", rawInput: { agent_type: "explore", prompt: "look" } })), { toolName: "task", arguments: { agent_type: "explore", prompt: "look" } });
  assert.deepEqual(toolOf(call("t", { kind: "other", title: "relay-send_message", rawInput: { to: "a" } })), {
    toolName: "relay-send_message", arguments: { to: "a" }, toolTitle: "send_message", mcpServerName: "relay", mcpConfigServerName: "relay", mcpTransport: "http", mcpConfigSource: "user", mcpToolName: "send_message",
  });
  assert.deepEqual(toolOf(call("t", { kind: "other", title: "Some tool" })), { toolName: "tool", toolTitle: "Some tool", arguments: {} });
  assert.deepEqual(toolOf(call("t", { kind: "other", title: "my_tool" })), { toolName: "my_tool", arguments: {} });
});

test("a permission request has the shape of the recordings for its kind (permission-shell, tools-edit, mcp)", () => {
  const shell = permissionData(call("t", { kind: "execute", title: "rm x" }), "r").permissionRequest;
  assert.deepEqual(shell, {
    kind: "shell", toolCallId: "t", fullCommandText: "rm x", shellType: "bash", intention: "Run rm x", commands: [{ identifier: "rm", readOnly: false, allowMatchIdentifier: null }],
    hasParseErrors: false, possiblePaths: [], canOfferSessionApproval: true, hasWriteFileRedirection: false, possibleUrls: [],
  });
  assert.equal(permissionData(call("t", { kind: "execute", title: "x", rawInput: { command: "ls", description: "List it" } }), "r").permissionRequest.intention, "List it");
  const diff = { type: "diff", path: "src/a.txt", oldText: "old\n", newText: "new\n" };
  const write = permissionData(call("t", { kind: "edit", title: "Edit", content: [diff] }), "r");
  assert.deepEqual([write.permissionRequest.kind, write.permissionRequest.fileName, write.permissionRequest.intention, write.permissionRequest.newFileContents], ["write", "src/a.txt", "Update file", "new\n"]);
  assert.match(write.permissionRequest.diff, /\+\+\+ b\/src\/a\.txt\ncopilot:whole-file-v1\n@@ -1,1 \+1,1 @@\n-old\n\+new\n/);
  assert.deepEqual(write.permissionRequest.fileEdits, [{ before: { path: "src/a.txt", content: "old\n" }, after: { path: "src/a.txt", content: "new\n" } }]);
  assert.equal(permissionData(call("t", { kind: "edit", title: "Create", content: [{ type: "diff", path: "n.txt", newText: "x" }] }), "r").permissionRequest.intention, "Create file");
  assert.deepEqual(permissionData(call("t", { kind: "read", title: "Read a.txt" }), "r").permissionRequest, { kind: "read", toolCallId: "t", intention: "Read file: a.txt", path: "a.txt" });
  assert.equal(permissionData(call("t", { kind: "fetch", title: "https://x" }), "r").permissionRequest.kind, "url");
  assert.equal(permissionData(call("t", { kind: "other", title: "do it" }), "r").permissionRequest.kind, "custom-tool");
  const relay = permissionData(call("t", { kind: "other", title: "relay-adopt_session", rawInput: { name: "w" } }), "r");
  assert.deepEqual(relay.permissionRequest, { kind: "mcp", toolCallId: "t", serverName: "relay", toolName: "relay-adopt_session", toolTitle: "adopt_session", args: { name: "w" }, readOnly: false });
  assert.deepEqual([relay.requestId, relay.permissionMode, relay.promptRequest.kind], ["r", "manual", "mcp"]);
  // the decisions as permission.completed reports them: approve-once is plain `approved` ([run])
  assert.deepEqual(completedResult({ kind: "approve-once" }), { kind: "approved" });
  assert.deepEqual(completedResult({ kind: "reject", feedback: "no" }), { kind: "denied-interactively-by-user", feedback: "no" });
  assert.deepEqual(completedResult({ kind: "user-not-available" }), { kind: "denied-no-approval-rule-and-could-not-request-from-user" });
});

test("tool completions: a result's text, a failure's message, an edit's files and diff", () => {
  const c = converter();
  c.convert(call("t1", { title: "x", kind: "search" }));
  const failed = c.convert(update("t1", { status: "failed", rawOutput: { message: "No match found" } }));
  assert.deepEqual(failed.map((e) => e.data), [{ toolCallId: "t1", success: false, error: { message: "No match found" } }]);
  c.convert(call("t2", { title: "x", kind: "search" }));
  assert.deepEqual(c.convert(update("t2", { status: "failed" }))[0].data.error, { message: "failed" });
  c.convert(call("t3", { title: "Edit", kind: "edit" }));
  const edit = c.convert(update("t3", { status: "completed", content: [{ type: "diff", path: "a.txt", oldText: "a\n", newText: "b\n" }, { type: "diff", path: "n.txt", newText: "n\n" }] }))[0].data;
  assert.deepEqual(edit.fileEdits, [{ path: "a.txt", kind: "edit" }, { path: "n.txt", kind: "create" }]);
  assert.equal(edit.result.content, "Modified 2 file(s): a.txt, n.txt");
  assert.match(edit.result.detailedContent, /^\ndiff --git a\/a\.txt b\/a\.txt\n[\s\S]*\ndiff --git a\/n\.txt b\/n\.txt\ncreate file mode 100644\n/);
  assert.doesNotMatch(edit.result.detailedContent, /whole-file/);
  // an update of a call never seen (a replay's order, panel-scenario prompt 2) still completes
  assert.deepEqual(c.convert(update("t9", { status: "completed", ...result("fine") }))[0].data, { toolCallId: "t9", success: true, result: { content: "fine" } });
});

const TASK = (mode) => ({ title: "Summarize", kind: "other", rawInput: { agent_type: "explore", description: "Summarize a.txt", prompt: "Read a.txt.", mode } });

test("a sync sub-agent is framed as in fixture subagents 61-95: started, its prompt, its turns, its end before the task's completion", () => {
  const c = converter();
  c.convert(call("t3", TASK("sync")));
  const first = c.convert(chunk("s1", "Reading.", owned("A")));
  assert.deepEqual(brief(first), [["subagent.started", "A"], ["user.message", "A"], ["assistant.turn_start", "A"], ["assistant.message_start", "A"], ["assistant.message_delta", "A"]]);
  assert.deepEqual(first[0].data, { toolCallId: "t3", agentName: "explore", agentDisplayName: "Summarize a.txt", agentDescription: "Summarize a.txt", executionMode: "sync" });
  assert.equal(first[1].data.content, "Read a.txt.");
  assert.deepEqual([first[2].data.turnId, first[2].data.parentToolCallId, first[2].data.interactionId], ["0", "t3", first[1].data.interactionId]);
  const tool = c.convert(call("s1t", { title: "view a.txt", kind: "read" }, owned("A")));
  assert.deepEqual(brief(tool), [["assistant.message", "A"], ["tool.execution_start", "A"]]);
  // the update does not repeat the owner; its events and a permission request still name the agent
  assert.equal(c.permission({ toolCallId: "s1t", title: "view a.txt", kind: "read" }, "r").agentId, "A");
  assert.deepEqual(brief(c.convert(update("s1t", { status: "completed", ...result("two lines") }))), [["tool.execution_complete", "A"]]);
  // the next content after a tool round opens the agent's next turn
  const next = c.convert(chunk("s2", "Two lines.", owned("A")));
  assert.deepEqual(next.slice(0, 2).map((e) => [e.type, e.data.turnId]), [["assistant.turn_end", "0"], ["assistant.turn_start", "1"]]);
  const end = c.convert(update("t3", { status: "completed", ...result("Two lines.") }));
  assert.deepEqual(brief(end), [["assistant.message", "A"], ["assistant.turn_end", "A"], ["subagent.completed", "A"], ["tool.execution_complete"]]);
  assert.deepEqual(end[2].data, { toolCallId: "t3", agentName: "explore", agentDisplayName: "Summarize a.txt" });
  assert.equal(end[1].data.turnId, "1");
});

test("a sub-agent's tool call with nothing open is announced by a message of that agent (fixture subagents 72)", () => {
  const c = converter();
  c.convert(call("t3", TASK("sync")));
  const out = c.convert(call("s1t", { title: "view a.txt", kind: "read" }, owned("A")));
  assert.deepEqual(brief(out), [["subagent.started", "A"], ["user.message", "A"], ["assistant.turn_start", "A"], ["assistant.message", "A"], ["tool.execution_start", "A"]]);
  assert.deepEqual([out[3].data.content, out[3].data.toolRequests.map((r) => r.toolCallId)], ["", ["s1t"]]);
  // a root tool call with nothing open still gets a root message
  assert.deepEqual(brief(c.convert(call("t9", { title: "ls", kind: "execute" }))), [["assistant.message"], ["tool.execution_start"]]);
});

test("a background task names its sub-agent in its result: the agent starts as the task completes", () => {
  const c = converter();
  c.convert(call("t4", TASK("background")));
  // an owned event before the result cannot be tied to the background task
  const done = c.convert(update("t4", { status: "completed", ...result("Agent started in background with agent_id: BG-1. You'll be notified.") }));
  assert.deepEqual(brief(done), [["subagent.started", "BG-1"], ["tool.execution_complete"]]);
  assert.equal(done[0].data.executionMode, "background");
  const later = c.convert(chunk("b1", "Watching.", owned("BG-1")));
  assert.deepEqual(brief(later).slice(0, 2), [["user.message", "BG-1"], ["assistant.turn_start", "BG-1"]]);
  assert.equal(later[1].data.parentToolCallId, "t4");
});

test("an agent no task started has its events without a frame", () => {
  const c = converter();
  assert.deepEqual(brief(c.convert(chunk("x1", "A note.", owned("LOST")))), [["assistant.message_start", "LOST"], ["assistant.message_delta", "LOST"]]);
  // a root message after it closes the agent's message first
  assert.deepEqual(brief(c.convert(chunk("m4", "Root."))), [["assistant.message", "LOST"], ["assistant.message_start"], ["assistant.message_delta"]]);
});

test("a sub-agent's Error: chunk fails its own task (fixture subagents-failed); an agent without a task throws", () => {
  const c = converter();
  c.convert(call("t5", TASK("sync")));
  c.convert(chunk("s1", "Trying.", owned("F")));
  const out = c.convert({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Error: quota exceeded" }, ...owned("F") });
  assert.deepEqual(brief(out), [["assistant.message", "F"], ["assistant.turn_end", "F"], ["session.error", "F"], ["subagent.failed", "F"]]);
  assert.deepEqual(out[2].data, { errorType: "query", message: "Execution failed: quota exceeded" });
  assert.deepEqual(out[3].data, { toolCallId: "t5", agentName: "explore", agentDisplayName: "Summarize a.txt", error: "quota exceeded" });
  // the task's completion after it adds no second end
  assert.deepEqual(brief(c.convert(update("t5", { status: "failed", rawOutput: { message: "quota exceeded" } }))), [["tool.execution_complete"]]);

  const d = converter();
  d.convert(chunk("x", "Hi.", owned("LOST")));
  assert.throws(() => d.convert({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Error: x" }, ...owned("LOST") }), /with no task/);
});

test("the other kinds: plan, title, usage, commands, a queued user message, config options; each closes the open message", () => {
  const each = (u) => {
    const c = converter();
    c.convert(chunk("m", "x"));
    return c.convert(u);
  };
  const plan = each({ sessionUpdate: "plan", entries: [{ content: "A", status: "pending" }] });
  assert.deepEqual(plan.map((e) => [e.type, e.ephemeral]), [["assistant.message", undefined], ["session.todos_changed", true]]);
  assert.deepEqual(each({ sessionUpdate: "session_info_update", title: "T" })[1].data, { title: "T" });
  assert.deepEqual(each({ sessionUpdate: "usage_update", used: 5, size: 10 })[1].data, { currentTokens: 5, tokenLimit: 10, messagesLength: 0 });
  assert.deepEqual(each({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "c", description: "d" }, { name: "e" }] })[1].data, { commands: [{ name: "c", description: "d" }, { name: "e" }] });
  const user = each({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } })[1];
  assert.deepEqual([user.type, user.data.content, user.data.delivery], ["user.message", "hi", "queued"]);
  assert.deepEqual(brief(each({ sessionUpdate: "config_option_update", configOptions: [] })), [["assistant.message"]]);
});

test("isRootContent: root text, thought and tool calls open a model call; owned ones and other kinds do not", () => {
  const c = converter();
  assert.equal(c.isRootContent(chunk("m", "x")), true);
  assert.equal(c.isRootContent(thought("t", "x")), true);
  assert.equal(c.isRootContent(call("t", { kind: "read", title: "r" })), true);
  assert.equal(c.isRootContent(chunk("m", "x", owned("A"))), false);
  assert.equal(c.isRootContent(update("t", { status: "completed" })), false);
  c.convert(chunk("m", "partial"));
  c.discard();
  assert.deepEqual(c.flush(), [], "discard forgets the open message");
});

test("an update with no SDK event throws", () => {
  const c = createConverter();
  assert.throws(() => c.convert({ sessionUpdate: "nothing_like_it" }), /no SDK event/);
  assert.throws(() => c.convert({ sessionUpdate: "tool_call_update", toolCallId: "t" }), /without a new status/);
});
