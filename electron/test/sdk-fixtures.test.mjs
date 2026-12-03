// The SDK event fixtures (test/fixtures/sdk/events, see its README) hold the facts the migration design relies on
// (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 3). These tests pin those facts, so a fixture
// made again from a newer Copilot shows at once what changed, and they keep personal data out of the files.
// What must not be in a fixture is listed once, in scripts/sdk-probe/fixture-rules.mjs, for the script and for this test.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as rules from "../../scripts/sdk-probe/fixture-rules.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const names = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => f.replace(/\.jsonl$/, ""));
const load = (name) =>
  fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const of = (events, type) => events.filter((e) => e.type === type);
const root = (events) => events.filter((e) => !e.agentId);
/** Index of the first event after `from` that matches; it fails when there is none or when `from` itself was not found. */
const indexOf = (events, pred, from = 0) => {
  assert.ok(from >= 0, "the event to search from is missing");
  const at = events.findIndex((e, i) => i >= from && pred(e));
  assert.ok(at >= 0, `no event matches ${pred}`);
  return at;
};

describe("every fixture", () => {
  test("the fixtures the translator tasks name exist", () => {
    for (const name of ["turn", "permission-shell", "permission-pending", "permission-abort", "mcp", "abort", "queue", "history", "subagents", "tools-edit", "steering-immediate", "interrupt-queued", "compact", "compaction-history", "plan-mode", "models", "subagents-failed", "subagents-background", "error", "tools-edit-claude", "agent-discovered"])
      assert.ok(names.includes(name), `missing fixture ${name}`);
  });

  for (const name of names) {
    test(`${name}: event envelopes, and nothing personal`, () => {
      const text = fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8");
      const events = load(name);
      assert.ok(events.length > 0);
      for (const e of events) {
        assert.equal(typeof e.type, "string");
        assert.equal(typeof e.id, "string");
        assert.equal(typeof e.timestamp, "string");
        assert.ok(e.data && typeof e.data === "object", `${e.type} has no data object`);
      }
      assert.doesNotMatch(text, /[A-Za-z]:(?:\\\\|\/)+Users(?:\\\\|\/)/i, "a Windows home folder");
      assert.doesNotMatch(text, /\/(?:home|Users)\/[^/"\\ ]+\//i, "a home folder");
      for (const shape of [...rules.SECRETS, rules.SERVICE_ID, rules.REQUEST_ID_IN_TEXT]) assert.doesNotMatch(text, shape);
      assert.doesNotMatch(text, /"[A-Za-z0-9+/]{65,}={0,2}"/, "an opaque blob");
      // a text cut between two pieces of a stream shows in neither piece: the joined text is checked too
      for (const joined of rules.joinedStreams(events)) {
        assert.doesNotMatch(joined, /[A-Za-z]:(?:\\+|\/)+Users(?:\\+|\/)/i, "a Windows home folder in a streamed text");
        assert.doesNotMatch(joined, /\/(?:home|Users)\/[^/"\\ ]+\//i, "a home folder in a streamed text");
        for (const shape of [...rules.SECRETS, rules.SERVICE_ID, rules.REQUEST_ID_IN_TEXT]) assert.doesNotMatch(joined, shape);
      }
      assert.doesNotMatch(text, new RegExp(`"(?:${rules.DROP_KEYS.join("|")})"`), "a field the fixtures leave out");
      for (const e of events) {
        if (rules.dropsData(e.type)) assert.deepEqual(e.data, { _dropped: true }, e.type);
        for (const key of rules.SERVICE_ID_KEYS) if (key in e.data) assert.equal(e.data[key], rules.SERVICE_ID_TEXT);
        if (e.type === "session.compaction_complete" && "requestId" in e.data) assert.equal(e.data.requestId, rules.SERVICE_ID_TEXT);
        if ("reasoningId" in e.data) assert.ok(rules.UUID.test(e.data.reasoningId) || rules.OPAQUE_ID.test(e.data.reasoningId), "a reasoning id that is neither a UUID nor hashed");
        // where the session ran: placeholders only
        for (const [key, value] of Object.entries(e.data.context ?? {})) {
          if (typeof value !== "string" || rules.CONTEXT_KEPT.includes(key)) continue;
          assert.equal(value, rules.CONTEXT[key] ?? rules.CONTEXT_OTHER, `context.${key} of ${e.type}`);
        }
      }
    });
  }
});

describe("facts of the design", () => {
  test("turn: the deltas carry the id and the text of the stored message; the turn ends with one idle", () => {
    const events = load("turn");
    const [message] = of(events, "assistant.message");
    const deltas = of(events, "assistant.message_delta");
    assert.ok(deltas.length > 1);
    assert.ok(deltas.every((d) => d.data.messageId === message.data.messageId));
    assert.equal(deltas.map((d) => d.data.deltaContent).join(""), message.data.content);
    assert.ok(deltas.every((d) => d.ephemeral === true) && !message.ephemeral, "deltas are not stored, the message is");
    const idles = of(events, "session.idle");
    assert.equal(idles.length, 1);
    assert.equal(idles[0].data.aborted, undefined);
    const [user] = of(events, "user.message");
    assert.equal(typeof user.data.content, "string");
    assert.equal(typeof user.data.messageId, "string");
    const usage = of(events, "session.usage_info")[0].data;
    assert.ok(usage.currentTokens > 0 && usage.tokenLimit > usage.currentTokens);
    assert.equal(typeof of(events, "session.title_changed")[0].data.title, "string");
  });

  test("abort: Stop is abort, then an idle marked aborted", () => {
    const events = load("abort");
    const a = indexOf(events, (e) => e.type === "abort");
    assert.equal(events[a].data.reason, "user_initiated");
    const idle = indexOf(events, (e) => e.type === "session.idle", a);
    assert.equal(events[idle].data.aborted, true);
    assert.equal(of(events.slice(a, idle), "user.message").length, 0);
  });

  test("interrupt-queued: the queued prompt runs as the next turn, one idle at its end", () => {
    const events = load("interrupt-queued");
    const users = of(events, "user.message");
    assert.equal(users.length, 2);
    const a = indexOf(events, (e) => e.type === "abort");
    assert.equal(events[a].data.reason, "user_abort");
    const second = events.indexOf(users[1]);
    assert.ok(indexOf(events, (e) => e.type === "agent.interrupted") < a && a < second);
    const idles = of(events.slice(events.indexOf(users[0])), "session.idle");
    assert.equal(idles.length, 1);
    assert.equal(idles[0].data.aborted, undefined);
    assert.ok(events.indexOf(idles[0]) > second);
  });

  test("steering-immediate: a message sent during tool calls arrives as steering", () => {
    assert.ok(of(load("steering-immediate"), "user.message").some((e) => e.data.delivery === "steering"));
  });

  test("tools-edit: a patch is one string, its files are named at completion, a request sits between start and end", () => {
    const events = load("tools-edit");
    const starts = of(events, "tool.execution_start");
    const tools = new Set(starts.map((e) => e.data.toolName));
    for (const tool of ["view", "apply_patch"]) assert.ok(tools.has(tool), `no ${tool} call`);
    const kinds = new Set();
    for (const start of starts) {
      const id = start.data.toolCallId;
      const done = events.find((e) => e.type === "tool.execution_complete" && e.data.toolCallId === id);
      assert.ok(done, `${start.data.toolName} has no completion`);
      assert.equal(typeof done.data.success, "boolean");
      // in this run nothing was approved for the session, so every tool asked
      const asked = events.find((e) => e.type === "permission.requested" && e.data.permissionRequest.toolCallId === id);
      assert.ok(asked, `${start.data.toolName} has no permission request`);
      const settled = events.find((e) => e.type === "permission.completed" && e.data.requestId === asked.data.requestId);
      assert.ok(settled, `the request of ${start.data.toolName} was never settled`);
      assert.ok(events.indexOf(start) < events.indexOf(asked) && events.indexOf(asked) < events.indexOf(settled) && events.indexOf(settled) < events.indexOf(done));
      assert.equal(settled.data.result.kind, "approved");
      if (start.data.toolName !== "apply_patch") continue;
      assert.equal(typeof start.data.arguments, "string");
      assert.match(start.data.arguments, /^\*\*\* Begin Patch\n\*\*\* (Add|Update|Delete) File: /);
      assert.equal(asked.data.permissionRequest.kind, "write");
      assert.equal(typeof asked.data.permissionRequest.fileName, "string");
      assert.match(asked.data.permissionRequest.diff, /^\s*diff --git /);
      assert.match(done.data.result.detailedContent, /^\s*diff --git /);
      for (const edit of done.data.fileEdits) kinds.add(edit.kind);
    }
    assert.deepEqual([...kinds].sort(), ["create", "delete", "edit"]);
    const shell = starts.find((e) => e.data.shellToolInfo);
    assert.equal(typeof shell.data.arguments.command, "string");
    const request = events.find((e) => e.type === "permission.requested" && e.data.permissionRequest.toolCallId === shell.data.toolCallId).data.permissionRequest;
    assert.equal(request.kind, "shell");
    assert.equal(request.fullCommandText, shell.data.arguments.command);
    assert.ok(Array.isArray(request.commands) && typeof request.commands[0].identifier === "string");
    assert.equal(typeof request.canOfferSessionApproval, "boolean");
  });

  test("mcp: the tool name is <server>-<tool>, in the tool event and in the request", () => {
    const events = load("mcp");
    const start = of(events, "tool.execution_start").find((e) => e.data.mcpServerName === "relay");
    assert.equal(start.data.toolName, `relay-${start.data.mcpToolName}`);
    const request = of(events, "permission.requested")[0].data.permissionRequest;
    assert.equal(request.kind, "mcp");
    assert.equal(request.serverName, "relay");
    assert.equal(request.toolName, start.data.toolName);
    assert.equal(request.toolCallId, start.data.toolCallId);
  });

  test("permission-abort: an open request is cancelled by the abort itself", () => {
    const events = load("permission-abort");
    const asked = of(events, "permission.requested").at(-1);
    const settled = events.find((e) => e.type === "permission.completed" && e.data.requestId === asked.data.requestId);
    assert.equal(settled.data.result.kind, "cancelled");
    const a = indexOf(events, (e) => e.type === "abort", events.indexOf(asked));
    assert.ok(events.indexOf(settled) < a);
    assert.equal(events[indexOf(events, (e) => e.type === "session.idle", a)].data.aborted, true);
  });

  /** The task tool call of a fixture, its sub-agent's start event and the events that sub-agent owns. */
  const taskOf = (events) => {
    const task = of(root(events), "tool.execution_start").find((e) => e.data.toolName === "task");
    assert.ok(task, "no task tool call");
    assert.ok(task.data.arguments.agent_type && task.data.arguments.prompt, "a task has agent_type and prompt");
    const started = of(events, "subagent.started").find((e) => e.data.toolCallId === task.data.toolCallId);
    assert.ok(started, "no subagent.started for the task");
    assert.match(started.agentId, /^[0-9a-f-]{36}$/);
    const done = events.find((e) => e.type === "tool.execution_complete" && e.data.toolCallId === task.data.toolCallId);
    assert.ok(done && !done.agentId, "the task's completion is an event of the main agent");
    return { task, started, done, owned: events.filter((e) => e.agentId === started.agentId) };
  };

  test("subagents: a sync task; the sub-agent's events carry its id, also its prompt, its tools and their requests", () => {
    const events = load("subagents");
    const { task, started, done, owned } = taskOf(events);
    assert.equal(task.data.arguments.mode, undefined, "a sync task has no mode argument");
    assert.equal(started.data.executionMode, "sync");
    assert.ok(owned.some((e) => e.type === "assistant.turn_start" && e.data.parentToolCallId === task.data.toolCallId));
    // the prompt of the task is a stored user.message of the sub-agent: it must not be shown as a message of the user
    const prompt = owned.find((e) => e.type === "user.message");
    assert.ok(prompt && !prompt.ephemeral);
    const tool = owned.find((e) => e.type === "tool.execution_start");
    assert.ok(tool, "the sub-agent used a tool");
    const request = owned.find((e) => e.type === "permission.requested" && e.data.permissionRequest.toolCallId === tool.data.toolCallId);
    assert.ok(request, "the request for a sub-agent's tool carries the sub-agent's id");
    // session state of the sub-agent is not the session's
    assert.ok(owned.some((e) => e.type === "session.model_change"));
    assert.equal(owned.filter((e) => e.type === "assistant.idle" || e.type === "session.idle").length, 0);
    const completed = owned.find((e) => e.type === "subagent.completed");
    assert.ok(completed && events.indexOf(completed) < events.indexOf(done), "the sub-agent ends before its task's tool call");
    assert.equal(done.data.success, true);
    assert.equal(typeof done.data.result.content, "string");
    assert.equal(of(root(events), "session.error").length, 0);
  });

  test("subagents-failed: the error is the sub-agent's; the task's tool call fails after it and the main turn goes on", () => {
    const events = load("subagents-failed");
    taskOf(events);
    const failures = of(events, "subagent.failed");
    assert.ok(failures.length > 0, "no failed sub-agent in the fixture");
    for (const failed of failures) {
      assert.ok(failed.agentId);
      assert.equal(typeof failed.data.error, "string");
      const done = events.find((e) => e.type === "tool.execution_complete" && e.data.toolCallId === failed.data.toolCallId);
      assert.ok(events.indexOf(done) > events.indexOf(failed), "a sync task completes after its sub-agent failed");
      assert.equal(done.data.success, false);
      assert.equal(typeof done.data.error.message, "string");
    }
    assert.ok(of(events, "session.error").every((e) => e.agentId), "a sub-agent's session.error is not the session's");
    assert.equal(of(root(events), "session.idle").at(-1).data.aborted, undefined);
  });

  test("subagents-background: the task completes at once and names the sub-agent; read_agent answers with the line the app parses", () => {
    const events = load("subagents-background");
    const { task, started, done, owned } = taskOf(events);
    assert.equal(task.data.arguments.mode, "background");
    assert.equal(started.data.executionMode, "background");
    const ended = owned.find((e) => e.type === "subagent.completed");
    assert.ok(ended && events.indexOf(done) < events.indexOf(ended), "the task's tool call completes before the sub-agent ends");
    assert.ok(done.data.result.content.includes(`agent_id: ${started.agentId}`));
    const read = of(root(events), "tool.execution_start").find((e) => e.data.toolName === "read_agent");
    assert.equal(read.data.arguments.agent_id, started.agentId);
    assert.equal(read.data.toolTitle, undefined, "read_agent has no title of its own: the tool name is the title");
    const answer = events.find((e) => e.type === "tool.execution_complete" && e.data.toolCallId === read.data.toolCallId);
    // electron/renderer/activity.js, AGENT_ID
    assert.match(answer.data.result.content, new RegExp(`agent_id: ${started.agentId}\\b.*\\bstatus: \\w+`));
  });

  // The failure here is "the model is not available", reported before the prompt is recorded; a turn that fails later
  // may look different. That originatingMessageId is the id send() returned is a check of the probe scenario
  // (turn-error): the fixture holds events only, so here just its presence is pinned.
  test("error: a turn that cannot start is a stored session.error with an originatingMessageId, then a plain assistant.idle; no user.message", () => {
    const events = root(load("error"));
    const error = of(events, "session.error")[0];
    assert.ok(error && !error.ephemeral);
    assert.equal(typeof error.data.message, "string");
    assert.match(error.data.originatingMessageId, /^[0-9a-f-]{36}$/);
    assert.equal(of(events, "user.message").length, 0);
    assert.equal(of(events, "assistant.message").length, 0);
    const at = events.indexOf(error);
    const idle = indexOf(events, (e) => e.type === "assistant.idle", at);
    assert.equal(events[idle].data.aborted, undefined);
    indexOf(events, (e) => e.type === "session.idle", idle);
  });

  test("tools-edit-claude: create and edit name their file in the arguments, natively, and again at completion", () => {
    const events = root(load("tools-edit-claude"));
    const starts = of(events, "tool.execution_start");
    assert.equal(starts.filter((e) => e.data.toolName === "apply_patch").length, 0);
    for (const [toolName, keys, kind] of [["create", ["path", "file_text"], "create"], ["edit", ["path", "old_str", "new_str"], "edit"]]) {
      const start = starts.find((e) => e.data.toolName === toolName);
      assert.ok(start, `no ${toolName} call`);
      for (const key of keys) assert.equal(typeof start.data.arguments[key], "string", `${toolName}.${key}`);
      const done = events.find((e) => e.type === "tool.execution_complete" && e.data.toolCallId === start.data.toolCallId);
      assert.deepEqual(done.data.fileEdits, [{ path: start.data.arguments.path, kind }]);
      assert.match(done.data.result.detailedContent, /^\s*diff --git a\//);
      const request = events.find((e) => e.type === "permission.requested" && e.data.permissionRequest.toolCallId === start.data.toolCallId);
      assert.equal(request.data.permissionRequest.kind, "write");
      assert.equal(request.data.permissionRequest.fileName, start.data.arguments.path);
      assert.ok(events.indexOf(start) < events.indexOf(request) && events.indexOf(request) < events.indexOf(done));
    }
    // a title is a generic label, not the command or the file
    const edit = starts.find((e) => e.data.toolName === "edit");
    assert.equal(typeof edit.data.toolTitle, "string");
    assert.ok(edit.data.toolTitle.length > 0 && edit.data.toolTitle.length < 40);
    assert.ok(!edit.data.toolTitle.includes(path.basename(edit.data.arguments.path.replace(/\\/g, "/"))), "the title names the file");
  });

  test("agent-discovered: selecting an agent is a subagent.selected of the main agent, deselecting a subagent.deselected", () => {
    const events = load("agent-discovered");
    const selected = of(events, "subagent.selected")[0];
    assert.ok(selected && !selected.agentId);
    assert.equal(typeof selected.data.agentName, "string");
    const deselected = indexOf(events, (e) => e.type === "subagent.deselected", events.indexOf(selected));
    assert.equal(events[deselected].agentId, undefined);
    // a session that was given no model learns it at its first turn
    const change = of(root(events), "session.model_change")[0];
    assert.equal(change.data.source, "startup");
    assert.equal(change.data.previousModel, null);
    assert.equal(typeof change.data.newModel, "string");
    assert.ok(events.indexOf(change) < indexOf(events, (e) => e.type === "user.message"));
  });

  test("models: a tier change and an effort change are session.model_change events of the same model", () => {
    const changes = of(root(load("models")), "session.model_change");
    assert.deepEqual(changes.map((e) => e.data.contextTier).filter(Boolean), ["long_context", "default"]);
    assert.ok(changes.every((e) => e.data.newModel === e.data.previousModel));
    assert.ok(changes.some((e) => typeof e.data.reasoningEffort === "string"));
  });

  test("plan-mode: the mode event, the to-do signal without data, the exit request", () => {
    const events = load("plan-mode");
    assert.ok(of(events, "session.mode_changed").some((e) => e.data.newMode === "plan"));
    assert.deepEqual(of(events, "session.todos_changed")[0].data, {});
    const exit = of(events, "exit_plan_mode.requested")[0].data;
    assert.ok(Array.isArray(exit.actions) && typeof exit.summary === "string" && typeof exit.requestId === "string");
  });

  test("compact: start, complete with success, then the new context size", () => {
    const events = load("compact");
    const start = indexOf(events, (e) => e.type === "session.compaction_start");
    const done = indexOf(events, (e) => e.type === "session.compaction_complete", start);
    assert.equal(events[done].data.success, true);
    assert.equal(typeof events[done].data.tokensRemoved, "number");
    const usage = indexOf(events, (e) => e.type === "session.usage_info", done);
    assert.ok(usage > done);
  });

  test("reasoning: a final event either repeats the id of its deltas or has no text", () => {
    let withText = 0;
    for (const name of names) {
      const events = load(name);
      const streamed = new Set(of(events, "assistant.reasoning_delta").map((e) => e.data.reasoningId));
      for (const e of of(events, "assistant.reasoning")) {
        if (e.data.content) {
          withText++;
          assert.ok(streamed.has(e.data.reasoningId), `${name}: a reasoning text without deltas of the same id`);
        }
        assert.equal(e.ephemeral, true, "reasoning is not stored");
      }
    }
    assert.ok(withText > 0, "no fixture has a reasoning text");
  });
});
