// Tests for the SDK event translator (electron/backend/sdk-events.mjs): fixtures of real runs through the translator,
// compared with update lists written by hand for each fixture (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// sections 3 and 8), and the translated updates fed to the pure code of their consumers.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CANCELLED_TEXT, createTranslator } from "../backend/sdk-events.mjs";
import { createChainState } from "../fallback.mjs";
import { createRepoTracker, editPaths } from "../repo-track.mjs";
import { TURN_CONTENT, UPDATE_KINDS } from "../session-updates.mjs";

const require = createRequire(import.meta.url);
const MessageQueue = require("../renderer/message-queue.js");
require("../renderer/tool-calls.js");
const Activity = require("../renderer/activity.js");

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const load = (name) =>
  fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

/** Every update and signal the translator makes of the events, in order. */
function run(events, opts) {
  const t = createTranslator(opts);
  const updates = [];
  const signals = [];
  for (const e of events) {
    const out = t.push(e);
    updates.push(...out.updates);
    signals.push(...out.signals);
  }
  return { updates, signals, translator: t };
}
const turnContent = (updates) => updates.filter((u) => TURN_CONTENT.has(u.sessionUpdate));
const owner = (u) => u._meta?.["github.com/copilot"]?.agentId ?? null;
/** A chunk as [kind, text, messageId, owner]: the fields its readers use. */
const brief = (u) => [u.sessionUpdate, u.content?.text, u.messageId ?? null, owner(u)];

const USER = "user_message_chunk";
const AGENT = "agent_message_chunk";
const THOUGHT = "agent_thought_chunk";

describe("3.1 text", () => {
  test("turn: the user's message, then the streamed answer chunk by chunk; the final message adds nothing", () => {
    const m = "c02f502c-546a-4bb0-8cc5-d40bc6c2fcc4";
    const { updates } = run(load("turn"));
    assert.deepEqual(turnContent(updates).map(brief), [
      [USER, "Reply with exactly: PROBE-OK. Do not use any tools.", null, null],
      [AGENT, "PRO", m, null],
      [AGENT, "BE", m, null],
      [AGENT, "-", m, null],
      [AGENT, "OK", m, null],
      [AGENT, ".", m, null],
    ]);
    for (const u of updates) assert.ok(UPDATE_KINDS.has(u.sessionUpdate), u.sessionUpdate);
    // a user message has no owner and no message id (neither is read)
    assert.deepEqual(Object.keys(updates.find((u) => u.sessionUpdate === USER)).sort(), ["content", "sessionUpdate"]);
  });

  test("abort: the deltas go on after the Stop; the cancellation line sits where the abort came; the aborted message has no final event", () => {
    const m1 = "dbd83f99-462e-44c0-bacc-3f5c6dc1e84e";
    const m2 = "0c760028-87ca-4748-aae9-d23435de02b1";
    const { updates } = run(load("abort"));
    const before = ["1", "\n", "2", "\n", "3", "\n", "4", "\n", "5", "\n", "6", "\n", "7"];
    const after = ["\n", "8", "\n", "9\n", "10\n", "11\n", "12\n", "13\n"];
    assert.deepEqual(turnContent(updates).map(brief), [
      [USER, "Write the numbers from 1 to 250, one per line, and nothing else. Do not use any tools.", null, null],
      ...before.map((t) => [AGENT, t, m1, null]),
      [AGENT, CANCELLED_TEXT, null, null],
      ...after.map((t) => [AGENT, t, m1, null]),
      [USER, "Reply with exactly: AFTER-ABORT. Do not use any tools.", null, null],
      ...["AF", "TER", "-", "AB", "ORT", "."].map((t) => [AGENT, t, m2, null]),
    ]);
  });

  test("the cancellation line is the text the window's queue and the reply fallback know", () => {
    assert.equal(CANCELLED_TEXT, MessageQueue.ABORT_TEXT);
    assert.ok(MessageQueue.isAbortChunk(CANCELLED_TEXT));
  });

  test("a message without deltas is one chunk with its id; an empty one (it only calls tools) is nothing", () => {
    const { updates } = run([
      { type: "assistant.message", data: { messageId: "m1", content: "whole" } },
      { type: "assistant.message", data: { messageId: "m2", content: "" } },
      { type: "assistant.message", data: { messageId: "m3", content: "late", reasoningText: "why" } },
    ]);
    // live, reasoningText is not shown: the reasoning deltas or the reasoning event showed it
    assert.deepEqual(updates.map(brief), [
      [AGENT, "whole", "m1", null],
      [AGENT, "late", "m3", null],
    ]);
  });

  test("reasoning: deltas carry the reasoning id; the final event adds nothing after deltas, and nothing without text", () => {
    const { updates } = run([
      { type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "think" } },
      { type: "assistant.reasoning", data: { reasoningId: "r1", content: "think" } },
      { type: "assistant.reasoning", data: { reasoningId: "opaque-1", content: "" } },
      { type: "assistant.reasoning", data: { reasoningId: "r2", content: "no deltas came" } },
    ]);
    assert.deepEqual(updates.map(brief), [
      [THOUGHT, "think", "r1", null],
      [THOUGHT, "no deltas came", "r2", null],
    ]);
  });

  test("tools-edit-claude: the Claude model's thoughts come as reasoning deltas; their final events add nothing", () => {
    const events = load("tools-edit-claude");
    const thoughts = run(events).updates.filter((u) => u.sessionUpdate === THOUGHT);
    const ids = [...new Set(thoughts.map((u) => u.messageId))];
    const finals = events.filter((e) => e.type === "assistant.reasoning");
    assert.deepEqual(ids, finals.map((e) => e.data.reasoningId));
    // the joined deltas end with a blank line that the final text does not have
    for (const e of finals) {
      assert.equal(thoughts.filter((u) => u.messageId === e.data.reasoningId).map((u) => u.content.text).join("").trimEnd(), e.data.content);
    }
  });

  test("user messages: a sub-agent's (the prompt of its task) and injected ones are not the user's", () => {
    const { updates } = run([
      { type: "user.message", data: { content: "typed", messageId: "u1" } },
      { type: "user.message", agentId: "a1", data: { content: "task prompt", source: "agent-s1" } },
      { type: "user.message", data: { content: "skill text", source: "skill-x" } },
      { type: "user.message", data: { content: "go on", isAutopilotContinuation: true } },
    ]);
    assert.deepEqual(updates.map(brief), [[USER, "typed", null, null]]);
  });

  test("subagents: the task's prompt, a stored user.message of the sub-agent, is not shown", () => {
    const users = run(load("subagents")).updates.filter((u) => u.sessionUpdate === USER);
    assert.deepEqual(users.map((u) => u.content.text), [
      "Delegate this to a sub-agent with the task tool (use the explore agent): count the .txt files in the current directory. Then reply with the number only.",
    ]);
  });

  test("a sub-agent's text and thoughts carry its id as the owner", () => {
    const { updates } = run([
      { type: "assistant.message_delta", agentId: "a1", data: { messageId: "m1", deltaContent: "x" } },
      { type: "assistant.reasoning_delta", agentId: "a1", data: { reasoningId: "r1", deltaContent: "y" } },
      { type: "session.info", agentId: "a1", data: { infoType: "cancellation", message: "Operation cancelled by user" } },
    ]);
    assert.deepEqual(updates.map(brief), [
      [AGENT, "x", "m1", "a1"],
      [THOUGHT, "y", "r1", "a1"],
    ]);
  });

  test("other session.info types are not shown", () => {
    const { updates } = run([{ type: "session.info", data: { infoType: "search_subagent_exploration_guidance", message: "disabled" } }]);
    assert.deepEqual(updates, []);
  });

  test("unknown and broken events give nothing and do not throw", () => {
    const t = createTranslator();
    for (const e of [null, undefined, {}, { type: 5 }, { type: "brand.new_event", data: { x: 1 } }, { type: "assistant.message" }, { type: "user.message", data: { content: 3 } }, { type: "assistant.message_delta", data: null }]) {
      assert.deepEqual(t.push(e), { updates: [], signals: [] });
    }
  });

  test("consumers: the reply fallback collects the answer and leaves the cancellation line out", () => {
    for (const [name, expected] of [["turn", "PROBE-OK."], ["abort", "AFTER-ABORT."]]) {
      const chain = createChainState();
      chain.start({ seq: 1, origin: { kind: "owner" } });
      for (const u of run(load(name)).updates) {
        if (u.sessionUpdate === USER) chain.prompt(); // a new prompt of the chain: what is shown after it is a new reply
        chain.update(u);
      }
      assert.equal(chain.snapshot().text, expected, name);
    }
  });

  test("consumers: the cancellation line is the switch point of a pending mid-turn send", () => {
    const chain = MessageQueue.createChain();
    chain.start();
    chain.start({ midTurn: true, delivery: "d1" });
    const marker = run(load("abort")).updates.find((u) => u.content?.text === CANCELLED_TEXT);
    assert.equal(chain.marker(marker.content.text)?.record.delivery, "d1");
  });
});

const isTool = (u) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update";
/** A tool update without rawInput (compared on its own against the start's arguments). */
const withoutInput = ({ rawInput, ...rest }) => rest;
const textItem = (t) => ({ type: "content", content: { type: "text", text: t } });
const started = (toolCallId, title, kind, locations = []) => ({ sessionUpdate: "tool_call", toolCallId, title, kind, status: "pending", locations });
const inProgress = (toolCallId) => ({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
const done = (toolCallId, result, fields = {}) => ({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [textItem(result)], rawOutput: { content: result }, ...fields });
const diffDone = (toolCallId, path, oldText, newText, result) => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  status: "completed",
  content: [{ type: "diff", path, oldText, newText }],
  locations: [{ path }],
  rawOutput: { content: result },
});

/** The tool updates of a fixture, and a check that every tool_call's rawInput is its start's arguments unchanged. */
function toolUpdates(events) {
  const { updates } = run(events);
  const tools = updates.filter(isTool);
  for (const u of tools.filter((t) => t.sessionUpdate === "tool_call")) {
    const start = events.find((e) => e.type === "tool.execution_start" && e.data.toolCallId === u.toolCallId);
    assert.deepEqual(u.rawInput, start.data.arguments, u.toolCallId);
  }
  return tools;
}

describe("3.2 tools", () => {
  // the folders of the probe runs, as the fixtures write them (~ is the home folder)
  const P = "~\\AppData\\Local\\Temp\\copilot-sdk-probe-PYF7F2\\tools-bxpC6m\\";
  const Q = "~\\AppData\\Local\\Temp\\copilot-sdk-probe-JjdKOB\\tools-cNTCas\\";

  test("tools-edit (apply_patch, rg): every tool starts pending, runs when its request is approved, completes with its text or diff", () => {
    const view = "call_GURR1XkiAa9ynfqnIoU4UXeZ";
    const add = "custom_call_mc0uOxivM1udnt5MC6fAJuWR";
    const update = "custom_call_qgrNFCGGBPBRaPkzDzmAFIE3";
    const rg = "call_6Pe2fVYMkS7LbhIUwDurhzjm";
    const shell = "call_Zwi5GquHjMJrl4jsjeFHONgZ";
    const del = "custom_call_LvJiKeQdBfixfzEcUMap8eUg";
    assert.deepEqual(toolUpdates(load("tools-edit")).map(withoutInput), [
      started(view, `Viewing ${P}notes.txt`, "read", [{ path: `${P}notes.txt` }]),
      inProgress(view),
      done(view, "first line\nthe old value\nlast line\n"),
      started(add, "apply_patch", "edit", [{ path: `${P}new.txt` }]),
      inProgress(add),
      diffDone(add, `${P}new.txt`, null, "hello", `Added 1 file(s): ${P}new.txt`),
      started(update, "apply_patch", "edit", [{ path: `${P}notes.txt` }]),
      inProgress(update),
      diffDone(update, `${P}notes.txt`, "the old value", "the new value", `Modified 1 file(s): ${P}notes.txt`),
      started(rg, "Searching files", "search"),
      inProgress(rg),
      done(rg, `${P}new.txt:1:hello`),
      started(shell, "node --version", "execute"),
      inProgress(shell), // the approval; its shell output adds nothing
      done(shell, "v24.23.0\n<shellId: 0 completed with exit code 0>"),
      started(del, "apply_patch", "delete", [{ path: `${P}new.txt` }]),
      inProgress(del),
      diffDone(del, `${P}new.txt`, "hello", "", `Deleted 1 file(s): ${P}new.txt`),
    ]);
  });

  test("tools-edit-claude (create, edit, grep, a delete by shell): the file tools name their file", () => {
    const view = "toolu_011jurYQtniZwZMMw8gTQ5za";
    const create = "toolu_01Fid9nRpmGi2WTz4yKMW3BC";
    const edit = "toolu_01QqRoGhFcQ8z3bnJgRbmo5h";
    const grep = "toolu_018oAfuDWssbi2LtKJxZNX9C";
    const shell = "toolu_012KfeA5Jk5itRjZzPUQ5Ynz";
    const del = "toolu_017GziBo7qVk2gHfkEYTFb8o";
    assert.deepEqual(toolUpdates(load("tools-edit-claude")).map(withoutInput), [
      started(view, `Viewing ${Q}notes.txt`, "read", [{ path: `${Q}notes.txt` }]),
      inProgress(view),
      done(view, "first line\nthe old value\nlast line\n"),
      started(create, `Creating ${Q}new.txt`, "edit", [{ path: `${Q}new.txt` }]),
      inProgress(create),
      diffDone(create, `${Q}new.txt`, null, "hello", `Created file ${Q}new.txt with 5 characters`),
      started(edit, `Editing ${Q}notes.txt`, "edit", [{ path: `${Q}notes.txt` }]),
      inProgress(edit),
      diffDone(edit, `${Q}notes.txt`, "the old value", "the new value", `File ${Q}notes.txt updated with changes.`),
      started(grep, "Searching files", "search"),
      inProgress(grep),
      done(grep, `${Q}new.txt:1:hello`),
      started(shell, "node --version", "execute"),
      inProgress(shell),
      done(shell, "v24.23.0\n<shellId: 0 completed with exit code 0>"),
      // the Claude models delete with a shell command: an execute card, no paths
      started(del, `Remove-Item -LiteralPath '${Q}new.txt'`, "execute"),
      inProgress(del),
      done(del, "\n<shellId: 1 completed with exit code 0>"),
    ]);
  });

  test("mcp: the tool is titled <server>-<tool>, so the relay rules know it; the translator keeps its MCP source", () => {
    const id = "call_9128de05ff104b1fa7b71b1c030525a1";
    const { updates, translator } = run(load("mcp"));
    assert.deepEqual(updates.filter(isTool).map(withoutInput), [started(id, "relay-probe_echo", "other"), inProgress(id), done(id, "pong:ping-123:Nycowk8")]);
    assert.deepEqual(updates.find((u) => u.sessionUpdate === "tool_call").rawInput, { text: "ping-123" });
    const known = translator.tool(id);
    assert.deepEqual([known.toolName, known.mcpServerName, known.mcpConfigSource, known.owner, known.completed], ["relay-probe_echo", "relay", "user", null, true]);
    assert.equal(translator.tool("nope"), null);
  });

  test("permission-shell: a shell command approved once", () => {
    const id = "call_AskVhBfuH5zhSHDtbB8GSYkj";
    assert.deepEqual(toolUpdates(load("permission-shell")).map(withoutInput), [
      started(id, "node --version", "execute"),
      inProgress(id),
      done(id, "v24.23.0\n<shellId: 1 completed with exit code 0>"),
    ]);
  });

  test("in_progress: once, from an approval, progress or the first shell output; never after the end, never for a refusal", () => {
    const start = (id) => ({ type: "tool.execution_start", data: { toolCallId: id, toolName: "powershell", arguments: { command: "ls" }, shellToolInfo: {} } });
    const { updates } = run([
      start("a"),
      { type: "permission.completed", data: { requestId: "r", toolCallId: "a", result: { kind: "denied-interactively-by-user" } } },
      { type: "tool.execution_progress", data: { toolCallId: "a", progressMessage: "…" } },
      { type: "tool.shell_output", data: { toolCallId: "a", text: "x", sequence: 0 } },
      start("b"),
      { type: "permission.completed", data: { requestId: "s", toolCallId: "b", result: { kind: "approved-for-session" } } },
      { type: "tool.execution_complete", data: { toolCallId: "b", success: false, error: { message: "boom", code: "failure" } } },
      { type: "tool.shell_output", data: { toolCallId: "b", text: "late", sequence: 1 } },
      { type: "permission.completed", data: { requestId: "t", toolCallId: "unknown", result: { kind: "approved" } } },
    ]);
    assert.deepEqual(updates.map((u) => [u.sessionUpdate, u.toolCallId, u.status]), [
      ["tool_call", "a", "pending"],
      ["tool_call_update", "a", "in_progress"],
      ["tool_call", "b", "pending"],
      ["tool_call_update", "b", "in_progress"],
      ["tool_call_update", "b", "failed"],
    ]);
    assert.deepEqual(updates.at(-1).rawOutput, { message: "boom", code: "failure" });
  });

  test("permission-abort: a tool whose request was cancelled gets no completion and stays pending", () => {
    const events = load("permission-abort");
    const asked = events.filter((e) => e.type === "permission.requested").at(-1).data.permissionRequest.toolCallId;
    const mine = run(events).updates.filter((u) => isTool(u) && u.toolCallId === asked);
    assert.deepEqual(mine.map((u) => [u.sessionUpdate, u.status]), [["tool_call", "pending"]]);
  });

  test("a tool the table does not know, and a completion without a start, do not throw", () => {
    const { updates } = run([
      { type: "tool.execution_start", data: { toolCallId: "x", toolName: "brand_new", arguments: [1, 2] } },
      { type: "tool.execution_complete", data: { toolCallId: "x", success: true, result: { content: "ok" } } },
      { type: "tool.execution_complete", agentId: "a1", data: { toolCallId: "y", success: true } },
      { type: "tool.execution_start", data: {} },
    ]);
    assert.deepEqual(updates.map(withoutInput), [
      started("x", "brand_new", "other"),
      done("x", "ok"),
      { sessionUpdate: "tool_call_update", toolCallId: "y", status: "completed", content: [], _meta: { "github.com/copilot": { agentId: "a1" } } },
    ]);
  });

  test("consumers: the changes tracker gets the paths of an edit at its start, and never a name from a diff text", async () => {
    for (const [name, folder, expected] of [["tools-edit", P, ["new.txt", "notes.txt"]], ["tools-edit-claude", Q, ["new.txt", "notes.txt"]]]) {
      const updates = run(load(name)).updates.filter(isTool);
      // a tool_call of an edit names its files before the file changes
      for (const u of updates.filter((t) => t.sessionUpdate === "tool_call" && ["edit", "delete", "move"].includes(t.kind))) {
        assert.ok(editPaths(u).length > 0, `${name}: ${u.title} has no paths at its start`);
      }
      const all = updates.flatMap((u) => editPaths(u));
      assert.ok(all.every((p) => p.startsWith(folder)), `${name}: a path that is not a native one: ${all.find((p) => !p.startsWith(folder))}`);
      assert.deepEqual([...new Set(all)].map((p) => p.slice(folder.length)).sort(), expected);
      // through the tracker itself: one repository record, both files touched
      const cwd = path.resolve("/w/session");
      const touched = [];
      const records = new Map();
      const store = {
        repo: (s, root) => records.get(root) ?? null,
        addRepo: (s, record) => records.set(record.root, record),
        touch: (s, root, rel) => touched.push(rel),
        addLoose: () => assert.fail("a loose file"),
      };
      const root = path.resolve(cwd, folder);
      const git = { where: async () => ({ root, prefix: "" }), head: async () => "h1", status: async () => [] };
      const tracker = createRepoTracker({ store, git, allow: async () => true, nearestDir: async (abs) => path.dirname(abs) });
      for (const u of updates) await tracker.update("s1", cwd, u);
      assert.deepEqual([...new Set(touched)].sort(), expected, name);
    }
  });

  test("consumers: main tools go to the work group; the queue's tool tracker sees each tool end", () => {
    const activity = Activity.create();
    const tracker = MessageQueue.createToolTracker();
    let boundaries = 0;
    for (const u of run(load("tools-edit")).updates) {
      const to = activity.route(u).to;
      if (isTool(u)) assert.equal(to, "work", u.toolCallId);
      if (u.sessionUpdate === AGENT) assert.equal(to, "main");
      if (tracker.update(u)) boundaries++;
    }
    assert.equal(boundaries, 6, "each of the six tools ended with none other in flight");
    assert.equal(tracker.size(), 0);
  });
});
