// The SDK event fixtures (test/fixtures/sdk/events, see its README) hold the facts the migration design relies on
// (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 3). These tests pin those facts, so a fixture
// made again from a newer Copilot shows at once what changed, and they keep personal data out of the files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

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
// what make-fixtures.mjs leaves out (its DROP_KEYS and DROP_TYPES)
const REMOVED_KEYS = ["toolTelemetry", "telemetry", "restrictedProperties", "transformedContent", "serverMetadata", "reasoningBlocks", "reasoningOpaque", "encrypted_content", "apiCallId", "usageId", "model_call_id", "serviceRequestId", "logicalRequestId", "clientRequestId", "quotaSnapshots", "promptCacheBreakState"];
const EMPTIED = ["system.message", "instruction.update", "session.skills_loaded", "session.tools_updated", "session.custom_agents_updated", "session.managed_settings_resolved", "session.auto_mode_resolved"];

describe("every fixture", () => {
  test("the fixtures the translator tasks name exist", () => {
    for (const name of ["turn", "permission-shell", "permission-pending", "permission-abort", "mcp", "abort", "queue", "history", "subagents", "tools-edit", "steering-immediate", "interrupt-queued", "compact", "compaction-history", "plan-mode", "models"])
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
      assert.doesNotMatch(text, /gh[opsur]_[A-Za-z0-9]{20,}|github_pat_/, "a token");
      assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/, "an e-mail address");
      assert.doesNotMatch(text, /\b[0-9A-F]{4}(?::[0-9A-F]{4,8}){3,5}\b/, "a request id of the service");
      assert.doesNotMatch(text, /"[A-Za-z0-9+/]{200,}={0,2}"/, "an opaque blob");
      assert.doesNotMatch(text, new RegExp(`"(?:${REMOVED_KEYS.join("|")})"`), "a field the fixtures leave out");
      for (const e of events) {
        if (e.type.startsWith("model.") || e.type.startsWith("prompt_cache_") || EMPTIED.includes(e.type)) assert.deepEqual(e.data, { _dropped: true }, e.type);
        if (typeof e.data.providerCallId === "string") assert.equal(e.data.providerCallId, "service-request-id");
        if (e.data.context?.cwd) assert.deepEqual([e.data.context.cwd, e.data.context.repository ?? "owner/repo"], ["~/repo", "owner/repo"]);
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

  test("subagents: a task's arguments, the owner id on the sub-agent's events, its error not on the main agent", () => {
    const events = load("subagents");
    const task = of(root(events), "tool.execution_start").find((e) => e.data.toolName === "task");
    assert.ok(task.data.arguments.agent_type && task.data.arguments.prompt);
    const started = of(events, "subagent.started").find((e) => e.data.toolCallId === task.data.toolCallId);
    assert.match(started.agentId, /^[0-9a-f-]{36}$/);
    const owned = events.filter((e) => e.agentId === started.agentId);
    assert.ok(owned.some((e) => e.type === "assistant.turn_start" && e.data.parentToolCallId === task.data.toolCallId));
    assert.equal(of(root(events), "session.error").length, 0);
    // on the account the fixture comes from every sub-agent fails: the error is the sub-agent's, the main turn goes on
    for (const failed of of(events, "subagent.failed")) {
      assert.ok(failed.agentId);
      assert.equal(typeof failed.data.error, "string");
      const done = events.find((e) => e.type === "tool.execution_complete" && e.data.toolCallId === failed.data.toolCallId);
      assert.equal(done.data.success, false);
      assert.equal(typeof done.data.error.message, "string");
    }
    assert.equal(of(root(events), "session.idle").at(-1).data.aborted, undefined);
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
