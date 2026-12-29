// Tests for the SDK event translator (electron/backend/sdk-events.mjs): fixtures of real runs through the translator,
// compared with update lists written by hand for each fixture (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// sections 3 and 8), and the translated updates fed to the pure code of their consumers.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CANCELLED_TEXT, commandsUpdate, createTranslator, planUpdate } from "../backend/sdk-events.mjs";
import { createReplayFilter, isKeepAlive, keepAliveText } from "../cache-keeper.mjs";
import { createChainState } from "../fallback.mjs";
import { createRepoTracker, editPaths } from "../repo-track.mjs";
import { TURN_CONTENT, UPDATE_KINDS } from "../session-updates.mjs";

const require = createRequire(import.meta.url);
const MessageQueue = require("../renderer/message-queue.js");
require("../renderer/tool-calls.js");
const Activity = require("../renderer/activity.js");
const StreamRuns = require("../renderer/stream-runs.js");

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const load = (name) =>
  fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

/** Every update and signal the translator makes of the events, in order. */
function run(events, { replay = false } = {}) {
  const t = createTranslator().replaying(replay);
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
      [USER, "Reply with exactly: PROBE-OK. Do not use any tools.", "435c4349-bf6a-444b-a0de-461de10538dd", null],
      [AGENT, "PRO", m, null],
      [AGENT, "BE", m, null],
      [AGENT, "-", m, null],
      [AGENT, "OK", m, null],
      [AGENT, ".", m, null],
    ]);
    for (const u of updates) assert.ok(UPDATE_KINDS.has(u.sessionUpdate), u.sessionUpdate);
    // a user message has no owner; its message id keeps it a bubble of its own in the window
    assert.deepEqual(Object.keys(updates.find((u) => u.sessionUpdate === USER)).sort(), ["content", "messageId", "sessionUpdate"]);
  });

  test("abort: the deltas go on after the Stop; the cancellation line sits where the abort came; the aborted message has no final event", () => {
    const m1 = "dbd83f99-462e-44c0-bacc-3f5c6dc1e84e";
    const m2 = "0c760028-87ca-4748-aae9-d23435de02b1";
    const { updates } = run(load("abort"));
    const before = ["1", "\n", "2", "\n", "3", "\n", "4", "\n", "5", "\n", "6", "\n", "7"];
    const after = ["\n", "8", "\n", "9\n", "10\n", "11\n", "12\n", "13\n"];
    assert.deepEqual(turnContent(updates).map(brief), [
      [USER, "Write the numbers from 1 to 250, one per line, and nothing else. Do not use any tools.", "fc7d9cf8-b054-442a-8c0b-e5fa9359009c", null],
      ...before.map((t) => [AGENT, t, m1, null]),
      [AGENT, CANCELLED_TEXT, null, null],
      ...after.map((t) => [AGENT, t, m1, null]),
      [USER, "Reply with exactly: AFTER-ABORT. Do not use any tools.", "824c75dd-828a-4a4c-9ccf-cab8200909fb", null],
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
    assert.deepEqual(updates.map(brief), [[USER, "typed", "u1", null]]);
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
    for (const e of [null, undefined, {}, { type: 5 }, { type: "brand.new_event", data: { x: 1 } }, { type: "assistant.message_delta", data: null }]) {
      assert.deepEqual(t.push(e), { updates: [], signals: [] });
    }
    // a broken event of a known type: no update (its turn signal is the backend's to judge)
    for (const e of [{ type: "assistant.message" }, { type: "user.message", data: { content: 3 } }]) assert.deepEqual(t.push(e).updates, []);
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
    // until its completion (a permission may name it until then); after it, nothing is kept of a tool that is no task
    const events = load("mcp");
    const t = createTranslator();
    const end = events.findIndex((e) => e.type === "tool.execution_complete" && e.data.toolCallId === id);
    for (const e of events.slice(0, end)) t.push(e);
    const known = t.tool(id);
    assert.deepEqual([known.toolName, known.mcpServerName, known.mcpConfigSource, known.owner, known.completed], ["relay-probe_echo", "relay", "user", null, false]);
    t.push(events[end]);
    assert.equal(t.tool(id), null);
    assert.equal(translator.tool(id), null);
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
      // through the tracker itself: one repository record, both files touched. The fixtures were recorded on Windows
      // and the tracker uses the platform's path module: on POSIX a Windows path is one file name (Linux CI)
      if (process.platform !== "win32") continue;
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

/** Turn content with the chunks of one message joined ([kind, text, messageId, owner]) and tool updates without
 *  rawInput: the chunk boundaries of a stream are left out of the comparison. */
function joined(updates) {
  const out = [];
  for (const u of turnContent(updates)) {
    if (isTool(u)) {
      out.push(withoutInput(u));
      continue;
    }
    const b = brief(u);
    const last = out.at(-1);
    if (Array.isArray(last) && b[2] != null && last[0] === b[0] && last[2] === b[2] && last[3] === b[3]) last[1] += b[1];
    else out.push(b);
  }
  return out;
}
const meta = (agentId) => ({ _meta: { "github.com/copilot": { agentId } } });
/** Routes every update through activity.js as the window does; returns the groups by id. */
function routeAll(updates, opts) {
  const activity = Activity.create();
  const routes = updates.map((u) => activity.route(u, opts));
  const groups = [];
  for (let i = 1; activity.group(`g${i}`); i++) groups.push(activity.group(`g${i}`));
  return { activity, routes, groups };
}

describe("3.3 sub-agents", () => {
  test("subagents: a sync task without a mode argument gets mode sync; the sub-agent's tool and text carry its owner", () => {
    const A = "03984f13-54bd-4eab-8005-2a166ebef086";
    const task = "toolu_01WvwjXsq91aLhqerpEiV431";
    const shell = "call_810b5a0395c1413b8f66f03417ae882a";
    const events = load("subagents");
    const { updates } = run(events);
    assert.deepEqual(joined(updates), [
      [USER, "Delegate this to a sub-agent with the task tool (use the explore agent): count the .txt files in the current directory. Then reply with the number only.", "284ddfa0-a602-4b3b-8202-88e15d7fbb87", null],
      [THOUGHT, "I'm going to hand this off to the explore agent via the task tool. The sandbox reminder came in a user turn, so I'll treat it as coming from the harness and follow it, though it doesn't change much here. Next I'm calling the task tool with the explore agent.\n\n", "9e761dad-2cdb-405b-94ee-95837619d4c0", null],
      started(task, "Count txt files in cwd", "other"),
      { ...started(shell, "(Get-ChildItem -LiteralPath '~\\AppData\\Local\\Temp\\copilot-sdk-probe-JjdKOB\\sub-cz3Nvp' -File -Filter '*.txt' | Measure-Object).Count", "execute"), ...meta(A) },
      { ...inProgress(shell), ...meta(A) },
      { ...done(shell, "3\n<shellId: 2 completed with exit code 0>"), ...meta(A) },
      [AGENT, "3", "9c2f5dd2-b707-441e-82b7-2e1594340045", A],
      done(task, "3"),
      [AGENT, "3", "d2117f0f-a1e4-4816-9f6a-d469b9763f69", null],
    ]);
    const args = events.find((e) => e.type === "tool.execution_start" && e.data.toolCallId === task).data.arguments;
    assert.equal(args.mode, undefined);
    assert.deepEqual(updates.find((u) => u.toolCallId === task).rawInput, { ...args, mode: "sync" });
  });

  test("subagents: groups in activity as a sync task does: the task's group takes the sub-agent and completes with its result", () => {
    const A = "03984f13-54bd-4eab-8005-2a166ebef086";
    const { updates } = run(load("subagents"));
    const { routes, groups } = routeAll(updates);
    assert.equal(groups.length, 1, "no standalone group: the sub-agent joined its task");
    const [g] = groups;
    assert.deepEqual([g.title, g.mode, g.anchored, g.agentId, g.status, g.lastText], ["Count txt files in cwd", "sync", true, A, "completed", "3"]);
    updates.forEach((u, i) => {
      if (owner(u) === A || u.toolCallId === "toolu_01WvwjXsq91aLhqerpEiV431") assert.equal(routes[i].groupId, "g1");
    });
    updates.forEach((u, i) => {
      if (!owner(u) && [USER, AGENT].includes(u.sessionUpdate)) assert.equal(routes[i].to, "main");
    });
  });

  test("subagents-failed: two sync tasks fail by their completions, the error shown once; the sub-agents' own errors add nothing", () => {
    const first = "call_5c4d6864c7b6451d985820d534636598";
    const second = "call_c4d2cc155fa945d581635f1316265dc9";
    const shell = "call_589d6ab6ed17411a946c3239f9fe38e9";
    const failed = (id) => ({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", rawOutput: { message: "400 The requested model is not supported.", code: "failure" } });
    const events = load("subagents-failed");
    const { updates } = run(events);
    assert.deepEqual(joined(updates), [
      [USER, "Delegate this to a sub-agent with the task tool (use the explore agent): count the .txt files in the current directory. Then reply with the number only.", "da1dd0b3-ce4f-4b4b-b7ba-f77c941b21b0", null],
      started(first, "Count current-directory text files", "other"),
      failed(first),
      [THOUGHT, events.find((e) => e.type === "assistant.reasoning" && e.data.reasoningId === "e0087f5f-fa7a-421f-8000-aed9f10dc63d").data.content, "e0087f5f-fa7a-421f-8000-aed9f10dc63d", null],
      started(second, "Count .txt files", "other"),
      failed(second),
      [THOUGHT, events.find((e) => e.type === "assistant.reasoning" && e.data.reasoningId === "425becd8-6117-4a98-8543-fafef8fdb559").data.content, "425becd8-6117-4a98-8543-fafef8fdb559", null],
      started(shell, "(Get-ChildItem -File -Filter *.txt | Measure-Object).Count", "execute"),
      inProgress(shell),
      done(shell, "3\n<shellId: 15 completed with exit code 0>"),
      [AGENT, "3", "0e26da92-14ed-4894-9f8f-02c40fceda7a", null],
    ]);
    // one with the mode argument, one without it: both are sync for the window
    assert.deepEqual(updates.filter((u) => u.sessionUpdate === "tool_call" && u.rawInput?.agent_type).map((u) => u.rawInput.mode), ["sync", "sync"]);
    assert.ok(!updates.some((u) => /^Error:/.test(u.content?.text ?? "")), "no Error: chunk for a sync task");
    const { groups } = routeAll(updates);
    assert.deepEqual(groups.map((g) => [g.title, g.mode, g.status]), [["Count current-directory text files", "sync", "failed"], ["Count .txt files", "sync", "failed"]]);
  });

  test("subagents-background: the task completes at once with the agent's id; read_agent's answer ends the group", () => {
    const B = "2265b289-c9cc-4654-afe8-a6e76e558ea5";
    const task = "toolu_01CgcYXtAnpvSfvA7NzP51NM";
    const read = "toolu_01VjRVfWKkyNzd38sAJnb9Ek";
    const events = load("subagents-background");
    const resultOf = (id) => events.find((e) => e.type === "tool.execution_complete" && e.data.toolCallId === id).data.result.content;
    assert.match(resultOf(task), new RegExp(`^Agent started in background with agent_id: ${B}\\. `));
    assert.match(resultOf(read), new RegExp(`^Agent is idle \\(waiting for messages\\)\\. agent_id: ${B}, agent_type: explore, status: idle, .*\\n\\n\\[Turn 0\\]\\n3$`));
    const { updates } = run(events);
    assert.deepEqual(joined(updates), [
      [USER, "Start a sub-agent with the task tool in background mode (agent_type explore, mode background): it must count the .txt files in the current directory. After starting it, fetch its result with read_agent (wait for it). Then reply with the number only.", "34d8f587-005c-40e0-b634-d98d088ee4f4", null],
      [THOUGHT, "I'm checking the system reminder about the sandbox; it sits after the user message, so it comes from the harness and needs no change in approach. Next I'm starting an explore task agent in the background.\n\n", "3f687891-b834-4f30-8dee-6946cc23ae9c", null],
      started(task, "Count txt files in cwd", "other"),
      done(task, resultOf(task)),
      [AGENT, "I'm waiting for the sub-agent to finish.", "6c693d58-a01b-43cc-9872-9256efa76f4c", null],
      started(read, "read_agent", "other"),
      [AGENT, "3", "c32a6085-5891-43c8-a50b-465372bb7885", B],
      done(read, resultOf(read)),
      [AGENT, "3", "2b531bf9-3860-430f-a3e6-145d2cf4a90b", null],
    ]);
    assert.equal(updates.find((u) => u.toolCallId === task).rawInput.mode, "background");
    const { groups } = routeAll(updates);
    assert.deepEqual(groups.map((g) => [g.mode, g.agentId, g.status, g.lastText]), [["background", B, "completed", "3"]]);
  });

  // no fixture: a background sub-agent that fails cannot be provoked on purpose (spec, section 8, missing fixtures)
  test("a background sub-agent that fails after its task completed: an owned Error: chunk without a message id; activity marks its group failed", () => {
    const B = "5b1f0a6e-0000-4000-8000-000000000001";
    const events = [
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "explore", prompt: "p", mode: "background", description: "Look" } } },
      { type: "subagent.started", agentId: B, data: { toolCallId: "t1", executionMode: "background" } },
      { type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: `Agent started in background with agent_id: ${B}. You'll be notified.` } } },
      { type: "assistant.message_delta", agentId: B, data: { messageId: "s1", deltaContent: "working" } },
      { type: "session.error", agentId: B, data: { errorType: "query", message: "Execution failed: 500" } },
      { type: "subagent.failed", agentId: B, data: { toolCallId: "t1", error: "500 Internal error" } },
    ];
    const { updates } = run(events);
    assert.deepEqual(updates.at(-1), { sessionUpdate: AGENT, content: { type: "text", text: "Error: 500 Internal error" }, ...meta(B) });
    assert.equal(updates.filter((u) => /^Error:/.test(u.content?.text ?? "")).length, 1);
    const { groups } = routeAll(updates);
    assert.deepEqual(groups.map((g) => [g.agentId, g.status]), [[B, "failed"]]);
  });

  test("subagent.failed while its task is open, or for a task never seen, adds nothing; lifecycle events add nothing", () => {
    const { updates } = run([
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "explore", prompt: "p" } } },
      { type: "subagent.started", agentId: "A", data: { toolCallId: "t1", executionMode: "sync" } },
      { type: "subagent.configured", agentId: "A", data: { model: "m" } },
      { type: "subagent.selected", agentId: "A", data: { tools: [] } },
      { type: "session.model_change", agentId: "A", data: { newModel: "m" } },
      { type: "session.usage_info", agentId: "A", data: { currentTokens: 1, tokenLimit: 2 } },
      { type: "subagent.failed", agentId: "A", data: { toolCallId: "t1", error: "boom" } },
      { type: "subagent.failed", agentId: "C", data: { toolCallId: "never-seen", error: "boom" } },
      { type: "subagent.completed", agentId: "A", data: { toolCallId: "t1" } },
      { type: "tool.execution_complete", data: { toolCallId: "t1", success: false, error: { message: "boom", code: "failure" } } },
    ]);
    assert.deepEqual(updates.map((u) => [u.sessionUpdate, u.status]), [["tool_call", "pending"], ["tool_call_update", "failed"]]);
  });
});

const stateUpdates = (updates) => updates.filter((u) => !TURN_CONTENT.has(u.sessionUpdate));
/** The list and config signals as [type, event type, line of the event in the fixture]. */
const listSignals = (signals, events) =>
  signals.filter((s) => ["config", "todos", "commands"].includes(s.type)).map((s) => [s.type, s.event.type, events.indexOf(s.event) + 1]);
const usage = (used, size) => ({ sessionUpdate: "usage_update", used, size });
const title = (t) => ({ sessionUpdate: "session_info_update", title: t });

describe("3.4 session state", () => {
  test("plan-mode: title and usage as updates; the mode change, the command lists and the to-do signal for the backend", () => {
    const events = load("plan-mode");
    const { updates, signals } = run(events);
    assert.deepEqual(stateUpdates(updates), [
      title("Plan how to create a file hello.txt that contains the word hi, in three steps. Write the plan and a to-do list with your planning tools. Then ask to leave plan mode so that you can implement the plan."),
      usage(15839, 272000),
      usage(14858, 272000),
      usage(14949, 272000),
      usage(15067, 272000),
    ]);
    assert.deepEqual(listSignals(signals, events), [
      ["config", "session.mode_changed", 3],
      ["commands", "commands.changed", 9],
      ["config", "session.model_change", 10],
      ["commands", "session.skills_loaded", 12],
      ["todos", "session.todos_changed", 69],
    ]);
    // the plan file and the exit request are not shown in parity scope
    assert.ok(!updates.some((u) => u.sessionUpdate === "plan"));
  });

  test("planUpdate: one entry per to-do row (fixture plan-mode wrote one), statuses as the window knows them", () => {
    assert.deepEqual(planUpdate([{ id: "create-hello-txt", title: "Creating hello.txt", description: "Create hello.txt in the workspace", status: "pending" }]), {
      sessionUpdate: "plan",
      entries: [{ content: "Creating hello.txt", status: "pending" }],
    });
    assert.deepEqual(
      planUpdate([
        { id: "a", title: "A", status: "in_progress" },
        { id: "b", title: "B", status: "done" },
        { id: "c", title: "C", status: "completed" },
        { id: "d", title: "", status: "blocked" },
        { id: "e" },
        null,
      ]).entries,
      [
        { content: "A", status: "in_progress" },
        { content: "B", status: "completed" },
        { content: "C", status: "completed" },
        { content: "d", status: "pending" },
        { content: "e", status: "pending" },
      ],
    );
    assert.deepEqual(planUpdate(undefined), { sessionUpdate: "plan", entries: [] });
  });

  test("compact: the usage after each compaction is an update; the compaction itself is nothing", () => {
    const events = load("compact");
    const { updates, signals } = run(events);
    assert.deepEqual(stateUpdates(updates), [
      title("Remember the code word PLUM-3. Reply with exactly: STORED. Do not use any tools."),
      usage(16358, 922000),
      usage(21555, 922000),
      usage(22216, 922000), // after the first compaction (line 93)
      usage(23344, 922000),
      usage(22088, 922000),
      usage(22586, 922000), // after the second (line 239)
    ]);
    assert.deepEqual(listSignals(signals, events), [
      ["commands", "commands.changed", 8],
      ["config", "session.model_change", 9],
      ["commands", "session.skills_loaded", 11],
      ["commands", "commands.changed", 16],
      ["config", "session.custom_agents_updated", 84],
    ]);
  });

  test("models: a tier change and an effort change are config signals carrying their event", () => {
    const events = load("models");
    const { updates, signals } = run(events);
    assert.deepEqual(updates, []);
    assert.deepEqual(listSignals(signals, events), [
      ["config", "session.custom_agents_updated", 3],
      ["commands", "session.skills_loaded", 4],
      ["config", "session.model_change", 5],
      ["config", "session.model_change", 8],
      ["config", "session.model_change", 9],
    ]);
    // the backend reads the tier from the event itself (section 4.5)
    assert.deepEqual(signals.filter((s) => s.event.type === "session.model_change").map((s) => s.event.data.contextTier), ["long_context", "default", undefined]);
  });

  test("agent-discovered: selecting and deselecting an agent of the repository are config signals", () => {
    const events = load("agent-discovered");
    const { updates, signals } = run(events);
    assert.deepEqual(stateUpdates(updates), [title("In one short sentence: which agent or role are you acting as right now? Do not use any tools."), usage(23889, 200000)]);
    assert.deepEqual(listSignals(signals, events), [
      ["config", "session.custom_agents_updated", 1],
      ["config", "subagent.selected", 4],
      ["config", "session.model_change", 8],
      ["commands", "session.skills_loaded", 9],
      ["config", "subagent.deselected", 46],
    ]);
  });

  test("root only: a sub-agent's model, usage, title and selection are not the session's", () => {
    const events = load("subagents");
    const { updates, signals } = run(events);
    assert.ok(stateUpdates(updates).every((u) => u.sessionUpdate !== "usage_update" || u.size === 872000), "a sub-agent's usage (272000) leaked");
    assert.ok(signals.every((s) => ["permission", "usage"].includes(s.type) || !s.event.agentId), "a signal from a sub-agent's state");
    // its permission requests are signals: a sub-agent's tool needs a card too
    assert.ok(signals.some((s) => s.type === "permission" && s.event.agentId));
  });

  test("usage signals: every counted model call, also a sub-agent's; none in a replay", () => {
    const calls = [{ type: "assistant.usage", data: {} }, { type: "assistant.usage", agentId: "a1", data: {} }];
    assert.deepEqual(run(calls).signals.map((s) => [s.type, s.event.agentId ?? null]), [["usage", null], ["usage", "a1"]]);
    const recorded = run(load("subagents")).signals.filter((s) => s.type === "usage");
    assert.deepEqual([recorded.length, recorded.filter((s) => s.event.agentId).length], [4, 2]);
    const replay = createTranslator().replaying(true);
    assert.deepEqual(calls.flatMap((e) => replay.push(e).signals), []);
  });

  test("turn signals: the events of a turn, root only; permission signals: requests and their ends", () => {
    const turnEvents = (name) => run(load(name)).signals.filter((s) => s.type === "turn").map((s) => s.event.type);
    assert.deepEqual(turnEvents("turn"), ["user.message", "assistant.turn_start", "assistant.message", "assistant.idle", "session.idle"]);
    assert.deepEqual(turnEvents("error"), ["session.error", "assistant.idle", "session.idle"]);
    assert.deepEqual(turnEvents("abort"), [
      "user.message", "assistant.turn_start", "abort", "assistant.idle", "session.idle",
      "user.message", "assistant.turn_start", "assistant.message", "assistant.idle", "session.idle",
    ]);
    const permissions = run(load("permission-shell")).signals.filter((s) => s.type === "permission").map((s) => s.event.type);
    assert.deepEqual(permissions, ["permission.requested", "permission.completed"]);
  });

  test("question signals (design 5.1): a question asked and ended, also a sub-agent's; no update, nothing in a replay", () => {
    // hand-written: no run asked a question (it needs a model turn); the shapes are session-events.d.ts's
    const events = [
      { id: "q1", type: "user_input.requested", ephemeral: true, data: { requestId: "r1", question: "Which?", choices: ["a", "b"], toolCallId: "call_1" } },
      { id: "q2", type: "user_input.completed", ephemeral: true, data: { requestId: "r1", answer: "a", wasFreeform: false } },
      { id: "q3", type: "user_input.requested", agentId: "sub-1", ephemeral: true, data: { requestId: "r2", question: "Name?" } },
      { id: "q4", type: "user_input.completed", agentId: "sub-1", ephemeral: true, data: { requestId: "r2" } },
    ];
    const live = run(events);
    assert.deepEqual(live.updates, []);
    assert.deepEqual(live.signals.map((s) => [s.type, s.event.id]), [["question", "q1"], ["question", "q2"], ["question", "q3"], ["question", "q4"]]);
    assert.deepEqual(run(events, { replay: true }).signals, []);
  });

  test("plan-exit signals (design 5.2): the run's request and its end (fixture plan-mode), also a sub-agent's; no update, nothing in a replay", () => {
    const events = load("plan-mode");
    const live = run(events);
    const planExits = live.signals.filter((s) => s.type === "planExit").map((s) => [s.event.type, s.event.data.requestId]);
    assert.deepEqual(planExits, [
      ["exit_plan_mode.requested", "ade29da7-135f-4d5f-a1f6-3245963cc4de"],
      ["exit_plan_mode.completed", "ade29da7-135f-4d5f-a1f6-3245963cc4de"],
    ]);
    // the request names its tool call (not in the types, in the run)
    assert.equal(live.signals.find((s) => s.type === "planExit").event.data.toolCallId, "call_a5a2612b16284255a32887d7915277ed");
    // hand-written: a sub-agent's request gives its signals too, and the events no update
    const sub = [
      { id: "p1", type: "exit_plan_mode.requested", agentId: "sub-1", ephemeral: true, data: { requestId: "r2", summary: "S", actions: [], recommendedAction: "interactive", planContent: "" } },
      { id: "p2", type: "exit_plan_mode.completed", agentId: "sub-1", ephemeral: true, data: { requestId: "r2", approved: true } },
    ];
    const subRun = run(sub);
    assert.deepEqual(subRun.updates, []);
    assert.deepEqual(subRun.signals.map((s) => [s.type, s.event.id]), [["planExit", "p1"], ["planExit", "p2"]]);
    assert.deepEqual(run(sub, { replay: true }).signals, []);
  });

  test("commandsUpdate: name, description, the input hint and the aliases; the rest is left out", () => {
    const list = [
      { name: "compact", aliases: ["c"], description: "Compact the conversation", kind: "builtin", allowDuringAgentExecution: false },
      { name: "probe-greet", description: "Greets", kind: "skill", source: "project", input: { hint: "<name>", required: false }, allowDuringAgentExecution: true },
      { name: "usage", description: "Show usage", kind: "builtin", aliases: [], allowDuringAgentExecution: true },
      { description: "no name" },
      null,
    ];
    assert.deepEqual(commandsUpdate(list), {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "compact", description: "Compact the conversation", aliases: ["c"] },
        { name: "probe-greet", description: "Greets", input: { hint: "<name>" } },
        { name: "usage", description: "Show usage" },
      ],
    });
    assert.deepEqual(commandsUpdate(undefined).availableCommands, []);
  });

  test("hand-written: a title or usage without its fields gives nothing; a replay gives no state and no signals", () => {
    const live = run([
      { type: "session.title_changed", data: {} },
      { type: "session.usage_info", data: { currentTokens: "x", tokenLimit: 10 } },
    ]);
    assert.deepEqual(live.updates, []);
    const replayed = run(load("plan-mode").map((e) => ({ ...e })), { replay: true });
    assert.deepEqual(stateUpdates(replayed.updates), []);
    assert.deepEqual(replayed.signals, []);
  });
});

describe("3.7 MCP servers", () => {
  test("mcp: every MCP event of the load is an `mcp` signal carrying it, and no update (the backend keeps the servers)", () => {
    const events = load("mcp");
    const { updates, signals } = run(events);
    const mcp = signals.filter((s) => s.type === "mcp").map((s) => [s.event.type, events.indexOf(s.event) + 1]);
    assert.deepEqual(mcp, [
      ["session.mcp_server_status_changed", 7],
      ["session.mcp_server_status_changed", 8],
      ["session.mcp_server_tools_loaded", 9],
      ["session.mcp_server_status_changed", 16],
      ["session.mcp_servers_loaded", 17],
      ["session.mcp_server_status_changed", 18],
      ["session.mcp_server_tools_loaded", 19],
    ]);
    const fromMcp = new Set(signals.filter((s) => s.type === "mcp").map((s) => s.event));
    assert.deepEqual(run([...fromMcp]).updates, []);
    assert.ok(updates.length > 0);
  });

  test("the removed and needs-reconnect events are signals too; a sub-agent's and a replayed one are not", () => {
    const removed = { type: "session.mcp_server_removed", data: { serverName: "a" }, ephemeral: true };
    const reconnect = { type: "session.mcp_server_needs_reconnect", data: { serverName: "a" }, ephemeral: true };
    assert.deepEqual(run([removed, reconnect]).signals.map((s) => [s.type, s.event]), [["mcp", removed], ["mcp", reconnect]]);
    assert.deepEqual(run([{ ...removed, agentId: "a1" }]).signals, []);
    assert.deepEqual(run([removed, reconnect], { replay: true }).signals, []);
  });
});

test("an event that makes the translator throw becomes an error signal, and the next event is translated as usual", () => {
  const t = createTranslator();
  const bad = {
    type: "assistant.message",
    get data() {
      throw new Error("odd shape");
    },
  };
  const out = t.push(bad);
  assert.deepEqual(out.updates, []);
  // the event's own signal survives: the turn rules still see the message
  assert.deepEqual(out.signals.map((s) => [s.type, s.error?.message, s.event === bad]), [["turn", undefined, true], ["error", "odd shape", true]]);
  assert.deepEqual(t.push({ type: "assistant.message", data: { messageId: "m", content: "ok" } }).updates.map(brief), [[AGENT, "ok", "m", null]]);
});

/**
 * What `session.getEvents()` returns for a session after a resume (spec, sections 3.6 and 8): the live events without
 * the ephemeral ones, without the two bookkeeping types and without the live-only `system.message` events (only the
 * first turn's is stored), plus the `session.resume` of this open.
 */
function storedHistory(events) {
  let systemMessages = 0;
  const kept = events.filter((e) => {
    if (e.ephemeral || e.type === "session.tool_baseline" || e.type === "session.usage_record") return false;
    return e.type !== "system.message" || systemMessages++ === 0;
  });
  return [...kept, { id: "resume", timestamp: "2026-12-03T00:00:00.000Z", parentId: null, type: "session.resume", data: { eventCount: kept.length } }];
}

/**
 * What a run of updates shows, comparable between a live run and its replay: the chunks of one message joined, a
 * thought by its text alone (live its id is the reasoning id, in a replay the message id plus ":reasoning"; live text
 * ends with a blank line the stored one lacks), every tool by its fields after the last update, at the place of its
 * first one. Left out: in_progress (the tool's end replaces it), the cancellation line (an ephemeral event).
 */
function shown(updates) {
  const out = [];
  const tools = new Map();
  for (const u of turnContent(updates)) {
    if (isTool(u)) {
      if (u.status === "in_progress") continue;
      if (!tools.has(u.toolCallId)) {
        const t = { tool: u.toolCallId };
        tools.set(u.toolCallId, t);
        out.push(t);
      }
      const t = tools.get(u.toolCallId);
      for (const [k, v] of Object.entries(u)) if (k !== "sessionUpdate" && v != null) t[k] = v;
      continue;
    }
    if (u.content?.text === CANCELLED_TEXT) continue;
    const [kind, text, messageId, who] = brief(u);
    const id = kind === THOUGHT ? "thought" : messageId;
    const last = out.at(-1);
    if (last?.kind === kind && last.owner === who && last.id === id && id != null) last.text += text;
    else out.push({ kind, owner: who, id, text });
  }
  for (const x of out) if (typeof x.text === "string") x.text = x.text.trimEnd();
  return out;
}

describe("3.6 history replay", () => {
  test("turn: the stored history replays as the user's message and the whole answer with its id", () => {
    const { updates, signals } = run(storedHistory(load("turn")), { replay: true });
    assert.deepEqual(updates.map(brief), [
      [USER, "Reply with exactly: PROBE-OK. Do not use any tools.", "435c4349-bf6a-444b-a0de-461de10538dd", null],
      [AGENT, "PROBE-OK.", "c02f502c-546a-4bb0-8cc5-d40bc6c2fcc4", null],
    ]);
    assert.deepEqual(signals, []);
  });

  test("tools-edit-claude: a stored message's reasoning is one thought before it, with the message id plus :reasoning; tools come as a call and its end", () => {
    const { updates } = run(storedHistory(load("tools-edit-claude")), { replay: true });
    const view = "toolu_011jurYQtniZwZMMw8gTQ5za";
    const at = updates.findIndex((u) => u.toolCallId === view);
    const thought = updates[at - 1];
    assert.deepEqual([thought.sessionUpdate, thought.messageId, owner(thought)], [THOUGHT, "641564b4-b8f2-4887-bde2-faea8f56aacb:reasoning", null]);
    assert.match(thought.content.text, /^I'm checking whether the system reminder/);
    assert.deepEqual(updates.filter((u) => u.toolCallId === view).map((u) => u.status), ["pending", "completed"]);
    assert.ok(!updates.some((u) => u.status === "in_progress"), "no in_progress in a replay");
    assert.ok(updates.every((u) => TURN_CONTENT.has(u.sessionUpdate)), "no session state in a replay");
  });

  // every live fixture: the replay shows what the live run showed, except what was never stored
  const NOT_STORED = {
    // Stop and an interrupt cut a streamed answer: its deltas were shown, its message was never stored
    abort: ["dbd83f99-462e-44c0-bacc-3f5c6dc1e84e"],
    "interrupt-queued": ["255626d0-140f-4fae-b7d3-c37dfce64a40"],
  };
  const names = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => f.replace(/\.jsonl$/, ""));
  for (const name of names) {
    test(`${name}: the replay of the stored history shows what the live run showed`, () => {
      const events = load(name);
      const live = shown(run(events).updates);
      const replayed = shown(run(storedHistory(events), { replay: true }).updates);
      const lost = NOT_STORED[name] ?? [];
      for (const id of lost) assert.ok(live.some((x) => x.id === id), `${name}: ${id} is not in the live run`);
      assert.deepEqual(replayed, live.filter((x) => !lost.includes(x.id)));
    });
  }

  test("permission-abort: a tool whose request was cancelled has no end in the history and stays pending for the window to settle", () => {
    const events = load("permission-abort");
    const asked = events.filter((e) => e.type === "permission.requested").at(-1).data.permissionRequest.toolCallId;
    const mine = run(storedHistory(events), { replay: true }).updates.filter((u) => u.toolCallId === asked);
    assert.deepEqual(mine.map((u) => [u.sessionUpdate, u.status]), [["tool_call", "pending"]]);
  });

  test("error: a stored session.error is not shown", () => {
    assert.deepEqual(run(storedHistory(load("error")), { replay: true }).updates, []);
  });

  test("consumers: replayed sub-agents group in activity as live ones do", () => {
    const sync = routeAll(run(storedHistory(load("subagents")), { replay: true }).updates, { replaying: true }).groups;
    assert.deepEqual(sync.map((g) => [g.mode, g.agentId, g.status, g.lastText]), [["sync", "03984f13-54bd-4eab-8005-2a166ebef086", "completed", "3"]]);
    const background = routeAll(run(storedHistory(load("subagents-background")), { replay: true }).updates, { replaying: true }).groups;
    assert.deepEqual(background.map((g) => [g.mode, g.agentId, g.status]), [["background", "2265b289-c9cc-4654-afe8-a6e76e558ea5", "completed"]]);
  });

  test("consumers: main's replay filter drops a keeper ping's turn from a replayed history", () => {
    const ping = keepAliveText();
    assert.ok(isKeepAlive(ping));
    const history = [
      { type: "user.message", data: { content: "real question", messageId: "u1" } },
      { type: "assistant.message", data: { messageId: "m1", content: "real answer" } },
      { type: "user.message", data: { content: ping, messageId: "u2" } },
      { type: "assistant.message", data: { messageId: "m2", content: "." } },
      { type: "user.message", data: { content: "next", messageId: "u3" } },
    ];
    const filter = createReplayFilter();
    const passed = run(history, { replay: true }).updates.filter((u) => filter.pass(u));
    assert.deepEqual(passed.map((u) => u.content.text), ["real question", "real answer", "next"]);
  });
});

/**
 * The user bubbles the window's log gets from a run of updates: renderer/stream-runs.js as app.js drives it (stream()
 * finds the block a chunk continues; a chunk without a messageId continues the current block of its type until
 * something else goes into the log: a new block, a work group for a thought or a tool, a sub-agent group, a plan).
 * Activity routes as in a replay. Returns the texts of the user blocks.
 */
function userBubbles(updates) {
  const runs = StreamRuns.create();
  const activity = Activity.create();
  const bubbles = [];
  let lastIsWork = false; // the log's last element is a work group (workGroup() reuses it without a flush)
  const close = () => runs.close();
  for (const u of updates) {
    const r = activity.route(u, { replaying: true });
    if (r.changes.some((c) => c.type === "created")) {
      close(); // addSubagentGroup flushes and appends
      lastIsWork = false;
    }
    const kind = u.sessionUpdate;
    if ((kind === USER || kind === AGENT) && r.to === "main") {
      const type = kind === USER ? "user" : "agent";
      let run = runs.find(type, u.messageId);
      if (!run) {
        close();
        run = { type, messageId: u.messageId, text: "" };
        runs.add(run);
        if (type === "user") bubbles.push(run);
        lastIsWork = false;
      }
      run.text += u.content.text;
    } else if (r.to === "work" && (kind === THOUGHT || kind === "tool_call")) {
      if (kind === "tool_call" || !lastIsWork) close();
      lastIsWork = true;
    } else if (kind === "plan") {
      close();
      lastIsWork = false;
    }
  }
  return bubbles.map((b) => b.text);
}

describe("fix round: replay, state, signals", () => {
  test("M1: a stored abort of a Stop is the cancellation line in a replay; the app's own mid-turn switch (user_abort) is not", () => {
    for (const [name, reason, lines] of [["abort", "user_initiated", 1], ["interrupt-queued", "user_abort", 0], ["permission-abort", "user_initiated", 1]]) {
      const events = load(name);
      const aborts = events.filter((e) => e.type === "abort" && !e.ephemeral && !e.agentId);
      assert.deepEqual(aborts.map((e) => e.data.reason), [reason], `${name}: the abort is stored with its reason`);
      const { updates } = run(storedHistory(events), { replay: true });
      assert.equal(updates.filter((u) => u.content?.text === CANCELLED_TEXT).length, lines, name);
    }
    // a reason the fixtures do not have draws the line too: only the switch is left out
    assert.equal(run([{ type: "abort", data: {} }], { replay: true }).updates[0].content.text, CANCELLED_TEXT);
    // live the abort itself gives nothing: the session.info after it is the line
    assert.deepEqual(run([{ type: "abort", data: { reason: "user_initiated" } }]).updates, []);
    assert.deepEqual(run([{ type: "abort", agentId: "a1", data: {} }], { replay: true }).updates, []);
  });

  test("M1: the window's queue still finds the live switch point of a user_abort (its session.info)", () => {
    const events = load("interrupt-queued");
    const at = events.findIndex((e) => e.type === "abort");
    assert.equal(events[at + 1].type, "session.info");
    const chain = MessageQueue.createChain();
    chain.start();
    chain.start({ midTurn: true, delivery: "d1" });
    const line = run(events).updates.find((u) => u.content?.text === CANCELLED_TEXT);
    assert.equal(chain.marker(line.content.text)?.record.delivery, "d1");
  });

  // histories the fixtures lack (review-ev2/join.mjs): nothing shown between two prompts
  const JOINED = {
    "a stored session.error mid-turn": [{ type: "assistant.turn_start", data: {} }, { type: "session.error", data: { message: "network" } }],
    "the app killed mid-turn, then resumed": [{ type: "assistant.turn_start", data: {} }, { type: "session.resume", data: {} }],
    "a turn of an empty message": [{ type: "assistant.message", data: { messageId: "m1", content: "" } }],
    "a switch (user_abort)": [{ type: "assistant.turn_start", data: {} }, { type: "abort", data: { reason: "user_abort" } }],
  };
  for (const [what, between] of Object.entries(JOINED)) {
    test(`M1: ${what}: the two user messages of a replay stay two bubbles`, () => {
      const history = [{ type: "user.message", id: "e1", data: { content: "A", messageId: "u1" } }, ...between, { type: "user.message", id: "e2", data: { content: "B", messageId: "u2" } }];
      const { updates } = run(history, { replay: true });
      assert.deepEqual(updates.filter((u) => u.sessionUpdate === USER).map((u) => u.messageId), ["u1", "u2"]);
      assert.deepEqual(userBubbles(updates), ["A", "B"]);
    });
  }

  test("M1: a user message without a messageId takes the event's id; without either it has none", () => {
    const { updates } = run([
      { type: "user.message", id: "e1", data: { content: "A" } },
      { type: "user.message", id: "e2", data: { content: "B" } },
      { type: "user.message", data: { content: "C" } },
    ], { replay: true });
    assert.deepEqual(updates.map(brief), [[USER, "A", "e1", null], [USER, "B", "e2", null], [USER, "C", null, null]]);
    assert.deepEqual(userBubbles(updates), ["A", "B", "C"]);
  });

  test("M1: user chunks without a message id join until something else is appended; an id after them starts a block", () => {
    const user = (t, messageId) => ({ sessionUpdate: USER, content: { type: "text", text: t }, ...(messageId ? { messageId } : {}) });
    assert.deepEqual(userBubbles([user("A"), user("B")]), ["AB"]);
    assert.deepEqual(userBubbles([user("A"), user("B"), user("C", "u3"), user("D", "u3"), user("E")]), ["AB", "CD", "E"]);
  });

  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => f.replace(/\.jsonl$/, ""))) {
    test(`M1: ${name}: a replay gives the window one bubble per user message`, () => {
      const events = load(name);
      const { updates } = run(storedHistory(events), { replay: true });
      const users = updates.filter((u) => u.sessionUpdate === USER).map((u) => u.content.text);
      assert.deepEqual(userBubbles(updates), users);
    });
  }

  test("S1: one translator for the replay and the live events after it: a task of the history fails live", () => {
    const B = "5b1f0a6e-0000-4000-8000-000000000002";
    const t = createTranslator();
    t.replaying(true);
    for (const e of [
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "explore", prompt: "p", mode: "background" } } },
      { type: "subagent.started", agentId: B, data: { toolCallId: "t1", executionMode: "background" } },
      { type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: `Agent started in background with agent_id: ${B}.` } } },
      { type: "tool.execution_start", agentId: B, data: { toolCallId: "v1", toolName: "view", toolTitle: "Viewing file", arguments: { path: "/r/a" } } },
    ]) t.push(e);
    t.replaying(false);
    assert.deepEqual(t.tool("t1"), { owner: null, task: true, subagent: "running", completed: true });
    assert.equal(t.tool("v1").owner, B);
    // live: the view's completion keeps the owner of its start (the event has none) and its kind
    const done = t.push({ type: "tool.execution_complete", data: { toolCallId: "v1", success: true, fileEdits: [{ path: "/r/a" }], result: { content: "x" } } }).updates[0];
    assert.equal(owner(done), B);
    assert.equal(done.kind, "edit", "a read tool that changed a file");
    const failed = t.push({ type: "subagent.failed", agentId: B, data: { toolCallId: "t1", error: "boom" } });
    assert.deepEqual(failed.updates.map(brief), [[AGENT, "Error: boom", null, B]]);
    // live again: signals come back
    assert.equal(t.push({ type: "session.idle", data: {} }).signals[0].type, "turn");
  });

  test("S1: replay is a switch: nothing of a replay's mode leaks into live events", () => {
    const t = createTranslator().replaying(true);
    assert.deepEqual(t.push({ type: "session.title_changed", data: { title: "x" } }), { updates: [], signals: [] });
    t.replaying(false);
    assert.deepEqual(t.push({ type: "session.title_changed", data: { title: "x" } }).updates, [{ sessionUpdate: "session_info_update", title: "x" }]);
  });

  test("S2: after a finished turn of tools-edit nothing is left but the recent ids; no arguments are kept", () => {
    const { translator } = run(load("tools-edit"));
    const s = translator.stats();
    assert.deepEqual([s.messages, s.reasoning, s.tools], [0, 0, 0]);
    for (const name of ["tools-edit-claude", "subagents", "subagents-failed", "subagents-background", "queue", "compact"]) {
      const s = run(load(name)).translator.stats();
      assert.deepEqual([s.messages, s.reasoning, s.tools], [0, 0, 0], name);
    }
    const t = createTranslator();
    t.push({ type: "tool.execution_start", data: { toolCallId: "x", toolName: "rg", arguments: { pattern: "secret" } } });
    assert.equal("arguments" in t.tool("x"), false);
  });

  test("S2: the recent ids are bounded", () => {
    const t = createTranslator();
    for (let i = 0; i < 1000; i++) t.push({ type: "assistant.message", data: { messageId: `m${i}`, content: "x" } });
    assert.equal(t.stats().recent, 256);
  });

  test("S2: a late delta, a repeated final event, an empty delta", () => {
    const { updates } = run([
      { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "" } },
      { type: "assistant.message", data: { messageId: "m1", content: "whole" } }, // the empty delta did not stand for it
      { type: "assistant.message", data: { messageId: "m1", content: "whole" } },
      { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "late" } },
      { type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "a" } },
      { type: "assistant.reasoning", data: { reasoningId: "r1", content: "a" } },
      { type: "assistant.reasoning", data: { reasoningId: "r1", content: "a" } },
      { type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "late" } },
      // messages without an id are never taken for each other
      { type: "assistant.message", data: { content: "one" } },
      { type: "assistant.message", data: { content: "two" } },
    ]);
    assert.deepEqual(updates.map(brief), [
      [AGENT, "whole", "m1", null],
      [THOUGHT, "a", "r1", null],
      [AGENT, "one", null, null],
      [AGENT, "two", null, null],
    ]);
  });

  test("minor: a repeated start or completion, a repeated subagent.failed", () => {
    const B = "b";
    const { updates } = run([
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "x", prompt: "p", mode: "background" } } },
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "x", prompt: "p", mode: "background" } } },
      { type: "subagent.started", agentId: B, data: { toolCallId: "t1" } },
      { type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: "started" } } },
      { type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: "started" } } },
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "x", prompt: "p" } } },
      { type: "subagent.failed", agentId: B, data: { toolCallId: "t1", error: "boom" } },
      { type: "subagent.failed", agentId: B, data: { toolCallId: "t1", error: "boom" } },
    ]);
    assert.deepEqual(updates.map((u) => [u.sessionUpdate, u.status ?? u.content?.text]), [
      ["tool_call", "pending"],
      ["tool_call_update", "completed"],
      [AGENT, "Error: boom"],
    ]);
  });

  test("S2: a sync task's entry goes when both its sub-agent and its call ended; a background one when its sub-agent ends", () => {
    const { translator } = run(load("subagents"));
    assert.equal(translator.tool("toolu_01WvwjXsq91aLhqerpEiV431"), null);
    const events = load("subagents-background");
    const t = createTranslator();
    const ended = events.findIndex((e) => e.type === "subagent.completed");
    for (const e of events.slice(0, ended)) t.push(e);
    assert.deepEqual(t.tool("toolu_01CgcYXtAnpvSfvA7NzP51NM"), { owner: null, task: true, subagent: "running", completed: true });
    t.push(events[ended]);
    assert.equal(t.tool("toolu_01CgcYXtAnpvSfvA7NzP51NM"), null);
  });

  test("S3: the session signal for a root start, resume and shutdown; not for a sub-agent's, not in a replay", () => {
    const events = [
      { type: "session.start", data: { selectedModel: "m", contextTier: null } },
      { type: "session.resume", data: {} },
      { type: "session.shutdown", data: { shutdownType: "error", errorReason: "x" } },
      { type: "session.start", agentId: "a1", data: {} },
    ];
    assert.deepEqual(run(events).signals.map((s) => [s.type, s.event.type]), [
      ["session", "session.start"],
      ["session", "session.resume"],
      ["session", "session.shutdown"],
    ]);
    assert.deepEqual(run(events, { replay: true }).signals, []);
    const turn = load("turn");
    assert.deepEqual(run(turn).signals.filter((s) => s.type === "session").map((s) => turn.indexOf(s.event) + 1), [1, 54]);
  });

  test("S4: a throw keeps the event's signals next to the error", () => {
    const t = createTranslator();
    const bad = { type: "session.idle", agentId: undefined };
    Object.defineProperty(bad, "data", { get: () => { throw new Error("odd"); } });
    const out = t.push(bad);
    assert.deepEqual(out.signals.map((s) => s.type), ["turn", "error"]);
  });

  test("S5: a sub-agent's user.message without a source is still not the user's (the owner rule alone)", () => {
    assert.deepEqual(run([{ type: "user.message", agentId: "a1", data: { content: "task prompt" } }]).updates, []);
  });

  test("S5: in_progress from tool.shell_output alone, from tool.execution_progress alone; never after an end that was not running", () => {
    const start = (id) => ({ type: "tool.execution_start", data: { toolCallId: id, toolName: "bash", arguments: { command: "ls" } } });
    const status = (events) => run(events).updates.map((u) => u.status);
    assert.deepEqual(status([start("a"), { type: "tool.shell_output", data: { toolCallId: "a", text: "x" } }]), ["pending", "in_progress"]);
    assert.deepEqual(status([start("a"), { type: "tool.execution_progress", data: { toolCallId: "a", progressMessage: "…" } }]), ["pending", "in_progress"]);
    assert.deepEqual(
      status([start("a"), { type: "tool.execution_complete", data: { toolCallId: "a", success: true, result: { content: "x" } } }, { type: "tool.shell_output", data: { toolCallId: "a", text: "late" } }, { type: "tool.execution_progress", data: { toolCallId: "a" } }, { type: "permission.completed", data: { toolCallId: "a", result: { kind: "approved" } } }]),
      ["pending", "completed"],
    );
  });

  test("S5: a completion carries the owner of the start, not the event's", () => {
    const { updates } = run([
      { type: "tool.execution_start", agentId: "a1", data: { toolCallId: "x", toolName: "view", arguments: { path: "/r" } } },
      { type: "tool.execution_complete", agentId: "other", data: { toolCallId: "x", success: true, result: { content: "y" } } },
    ]);
    assert.deepEqual(updates.map(owner), ["a1", "a1"]);
  });

  test("S5: a sub-agent's title is not the session's; session.permissions_changed is a config signal; tool() is a copy", () => {
    assert.deepEqual(run([{ type: "session.title_changed", agentId: "a1", data: { title: "sub" } }]).updates, []);
    assert.deepEqual(run([{ type: "session.permissions_changed", data: {} }]).signals.map((s) => s.type), ["config"]);
    const t = createTranslator();
    t.push({ type: "tool.execution_start", data: { toolCallId: "x", toolName: "view", arguments: { path: "/r" } } });
    t.tool("x").owner = "changed";
    t.tool("x").completed = true;
    assert.deepEqual([t.tool("x").owner, t.tool("x").completed], [null, false]);
  });
});

test("S5: a task kept after its completion (its sub-agent runs on) never goes back to in_progress", () => {
  const { updates } = run([
    { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "x", prompt: "p", mode: "background" } } },
    { type: "subagent.started", agentId: "b", data: { toolCallId: "t1" } },
    { type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: "started" } } },
    { type: "tool.execution_progress", data: { toolCallId: "t1", progressMessage: "…" } },
    { type: "tool.shell_output", data: { toolCallId: "t1", text: "x" } },
    { type: "permission.completed", data: { toolCallId: "t1", result: { kind: "approved" } } },
  ]);
  assert.deepEqual(updates.map((u) => u.status), ["pending", "completed"]);
});

describe("fix round 2: state that never ends, test gaps", () => {
  const sizes = (t) => {
    const s = t.stats();
    return [s.messages, s.reasoning, s.tools];
  };

  test("a root session.idle ends what a Stop or a cancelled request left open: abort, interrupt-queued, permission-abort", () => {
    for (const name of ["abort", "interrupt-queued", "permission-abort"]) {
      const events = load(name);
      const idle = events.findIndex((e) => e.type === "session.idle" && !e.agentId);
      const t = createTranslator();
      for (const e of events.slice(0, idle)) t.push(e);
      assert.notDeepEqual(sizes(t), [0, 0, 0], `${name}: something is open before the first session.idle`);
      for (const e of events.slice(idle)) t.push(e);
      assert.deepEqual(sizes(t), [0, 0, 0], name);
    }
  });

  test("after a root session.idle late events of what it ended are dropped; a sub-agent's session.idle ends nothing of the root", () => {
    const t = createTranslator();
    const push = (e) => t.push(e).updates;
    push({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "cut" } });
    push({ type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "think" } });
    push({ type: "tool.execution_start", data: { toolCallId: "x", toolName: "powershell", arguments: { command: "ls" } } });
    // a task whose request was cancelled: no sub-agent ever ran for it
    push({ type: "tool.execution_start", data: { toolCallId: "t0", toolName: "task", arguments: { agent_type: "x", prompt: "p" } } });
    push({ type: "session.idle", agentId: "a1", data: {} });
    assert.deepEqual(sizes(t), [1, 1, 2]);
    push({ type: "session.idle", data: {} });
    assert.deepEqual(sizes(t), [0, 0, 0]);
    assert.deepEqual([t.tool("x"), t.tool("t0")], [null, null]);
    for (const e of [
      { type: "assistant.message", data: { messageId: "m1", content: "cut short" } },
      { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "late" } },
      { type: "assistant.reasoning", data: { reasoningId: "r1", content: "think" } },
      { type: "tool.execution_complete", data: { toolCallId: "x", success: true, result: { content: "late" } } },
      { type: "tool.execution_start", data: { toolCallId: "x", toolName: "powershell", arguments: { command: "ls" } } },
    ]) assert.deepEqual(push(e), [], e.type);
  });

  test("a root session.idle keeps a background task whose sub-agent runs on, and a sub-agent's open entries", () => {
    // no fixture has this shape: in subagents-background the only session.idle (ephemeral, never in a history) comes
    // after subagent.completed
    const events = load("subagents-background");
    assert.ok(events.findIndex((e) => e.type === "subagent.completed") < events.findIndex((e) => e.type === "session.idle"));
    const B = "b";
    const t = createTranslator();
    for (const e of [
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "x", prompt: "p", mode: "background" } } },
      { type: "subagent.started", agentId: B, data: { toolCallId: "t1" } },
      { type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: "started" } } },
      { type: "tool.execution_start", agentId: B, data: { toolCallId: "v1", toolName: "view", arguments: { path: "/r" } } },
      { type: "assistant.message_delta", agentId: B, data: { messageId: "s1", deltaContent: "working" } },
      { type: "session.idle", data: {} },
    ]) t.push(e);
    assert.deepEqual(t.tool("t1"), { owner: null, task: true, subagent: "running", completed: true });
    assert.equal(t.tool("v1").owner, B);
    assert.deepEqual(sizes(t), [1, 0, 2]);
    // its failure after the idle is still shown
    assert.deepEqual(t.push({ type: "subagent.failed", agentId: B, data: { toolCallId: "t1", error: "boom" } }).updates.map(brief), [[AGENT, "Error: boom", null, B]]);
    // the sub-agent ended: its open message and tool go too, and their late events are dropped
    assert.deepEqual(sizes(t), [0, 0, 0]);
    assert.deepEqual(t.push({ type: "assistant.message_delta", agentId: B, data: { messageId: "s1", deltaContent: "late" } }).updates, []);
    assert.deepEqual(t.push({ type: "tool.execution_complete", agentId: B, data: { toolCallId: "v1", success: true, result: { content: "late" } } }).updates, []);
  });

  test("a sub-agent's end drops only its own entries; a nested task whose sub-agent runs on stays, with its owner", () => {
    const t = createTranslator();
    for (const e of [
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { agent_type: "x", prompt: "p" } } },
      { type: "subagent.started", agentId: "A", data: { toolCallId: "t1" } },
      { type: "tool.execution_start", agentId: "A", data: { toolCallId: "t2", toolName: "task", arguments: { agent_type: "y", prompt: "q", mode: "background" } } },
      { type: "subagent.started", agentId: "C", data: { toolCallId: "t2" } },
      { type: "tool.execution_complete", agentId: "A", data: { toolCallId: "t2", success: true, result: { content: "started" } } },
      { type: "tool.execution_start", agentId: "A", data: { toolCallId: "a1", toolName: "view", arguments: { path: "/r" } } },
      { type: "tool.execution_start", agentId: "C", data: { toolCallId: "c1", toolName: "view", arguments: { path: "/r" } } },
      { type: "assistant.reasoning_delta", agentId: "A", data: { reasoningId: "ra", deltaContent: "x" } },
      { type: "assistant.reasoning_delta", agentId: "C", data: { reasoningId: "rc", deltaContent: "y" } },
    ]) t.push(e);
    // the kept nested task keeps the sub-agent that started it as its owner
    assert.deepEqual(t.tool("t2"), { owner: "A", task: true, subagent: "running", completed: true });
    t.push({ type: "subagent.completed", agentId: "A", data: { toolCallId: "t1" } });
    assert.equal(t.tool("a1"), null);
    assert.deepEqual(t.tool("t2"), { owner: "A", task: true, subagent: "running", completed: true });
    assert.equal(t.tool("c1").owner, "C");
    assert.equal(t.tool("t1").owner, null, "the root's task waits for its own completion");
    assert.deepEqual(sizes(t), [0, 1, 3]);
    t.push({ type: "subagent.completed", agentId: "C", data: { toolCallId: "t2" } });
    assert.deepEqual([t.tool("t2"), t.tool("c1")], [null, null]);
    assert.deepEqual(sizes(t), [0, 0, 1]);
  });

  test("the recent ids forget the oldest first", () => {
    const t = createTranslator();
    const final = (i) => t.push({ type: "assistant.message", data: { messageId: `m${i}`, content: `x${i}` } }).updates;
    for (let i = 0; i < 300; i++) final(i);
    assert.deepEqual(final(299), [], "the newest is remembered");
    assert.deepEqual(final(0).map(brief), [[AGENT, "x0", "m0", null]], "the oldest is forgotten");
  });

  test("a repeated stored assistant.message in a replay shows its thought and its text once", () => {
    const m = { type: "assistant.message", data: { messageId: "m1", content: "answer", reasoningText: "why" } };
    assert.deepEqual(run([m, m], { replay: true }).updates.map(brief), [[THOUGHT, "why", "m1:reasoning", null], [AGENT, "answer", "m1", null]]);
  });

  test("a start after a tool that is no task completed is dropped", () => {
    const start = { type: "tool.execution_start", data: { toolCallId: "x", toolName: "view", arguments: { path: "/r" } } };
    const { updates } = run([start, { type: "tool.execution_complete", data: { toolCallId: "x", success: true, result: { content: "y" } } }, start]);
    assert.deepEqual(updates.map((u) => [u.sessionUpdate, u.status]), [["tool_call", "pending"], ["tool_call_update", "completed"]]);
  });

  test("a completion whose start was never seen, repeated, is shown once", () => {
    const end = { type: "tool.execution_complete", data: { toolCallId: "y", success: true, result: { content: "ok" } } };
    assert.deepEqual(run([end, end]).updates.map((u) => [u.toolCallId, u.status]), [["y", "completed"]]);
  });

  test("an event type named like an Object property gives no signal", () => {
    for (const type of ["constructor", "toString", "__proto__", "hasOwnProperty"]) assert.deepEqual(createTranslator().push({ type, data: {} }), { updates: [], signals: [] }, type);
  });
});

test("a streamed id is dropped at its final event, before any idle", () => {
  const t = createTranslator();
  t.push({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "a" } });
  t.push({ type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "a" } });
  assert.deepEqual([t.stats().messages, t.stats().reasoning], [1, 1]);
  t.push({ type: "assistant.message", data: { messageId: "m1", content: "a" } });
  t.push({ type: "assistant.reasoning", data: { reasoningId: "r1", content: "a" } });
  assert.deepEqual([t.stats().messages, t.stats().reasoning], [0, 0], "a long run without a session.idle keeps nothing");
});

test("cut(): the message and reasoning state and the ended ids go; the tools stay", () => {
  const t = createTranslator();
  t.push({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "a" } });
  t.push({ type: "assistant.message", data: { messageId: "m2", content: "b" } });
  t.push({ type: "assistant.reasoning", data: { reasoningId: "r1", content: "c" } });
  t.push({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "bash", arguments: { command: "ls" } } });
  t.cut();
  assert.deepEqual(t.stats(), { messages: 0, reasoning: 0, tools: 1, recent: 0 });
  // a message id seen before the cut is shown again whole
  const { updates } = t.push({ type: "assistant.message", data: { messageId: "m2", content: "again" } });
  assert.deepEqual(updates.map((u) => u.content.text), ["again"]);
});

describe("the credit limit", () => {
  const INFO = { id: "e9", type: "session.info", data: { infoType: "session_limits", message: "Session limit reached. Increase or unset the session limit to continue." } };
  const user = (id) => ({ type: "user.message", data: { messageId: id, content: "go" } });
  const answer = (id, toolRequests) => ({ type: "assistant.message", data: { messageId: id, content: "", toolRequests } });
  const TOOLS = [{ toolCallId: "t1", name: "view" }];
  /** The limit signals the events make, pushed live, as their kinds; each carries the session.info that made it. */
  const kinds = (events) =>
    run(events).signals.filter((s) => s.type === "limit").map((s) => {
      assert.equal(s.event.data.infoType, "session_limits");
      return s.kind;
    });

  test("over the limit before any reply: the turn was cut; a signal and no update", () => {
    const t = createTranslator();
    t.push(user("u1"));
    assert.deepEqual(t.push(INFO), { updates: [], signals: [{ type: "limit", kind: "cut", event: INFO }] });
  });

  test("after a reply that asked for tools the turn was cut; after one that did not it had finished", () => {
    assert.deepEqual(kinds([user("u1"), answer("m1", TOOLS), INFO]), ["cut"]);
    assert.deepEqual(kinds([user("u1"), answer("m1", []), INFO]), ["finished"]);
  });

  test("a new root user message forgets the finished reply", () => {
    assert.deepEqual(kinds([user("u1"), answer("m1", []), user("u2"), INFO]), ["cut"]);
  });

  test("a root assistant.idle forgets the finished reply: a turn nobody sent starts with none", () => {
    const idle = { type: "assistant.idle", data: {} };
    const note = { type: "system.notification", data: { content: "A shell command finished." } };
    assert.deepEqual(kinds([user("u1"), answer("m1", []), idle, note, INFO]), ["cut"]);
    assert.deepEqual(kinds([user("u1"), answer("m1", []), { ...idle, agentId: "a1" }, INFO]), ["finished"]);
  });

  test("a sub-agent's user message after the root's answer leaves it finished", () => {
    assert.deepEqual(kinds([user("u1"), answer("m1", []), { ...user("u2"), agentId: "a1" }, INFO]), ["finished"]);
  });

  test("a sub-agent's reply or notice changes nothing and gives no signal", () => {
    const sub = { ...answer("m2", TOOLS), agentId: "a1" };
    assert.deepEqual(kinds([user("u1"), answer("m1", []), sub, { ...INFO, agentId: "a1" }]), []);
    assert.deepEqual(kinds([user("u1"), answer("m1", []), sub, INFO]), ["finished"]);
  });

  test("a report of the credits used is a line of its own, live and in a replay, and no signal", () => {
    for (const message of [
      "Session limits: 15/30 AI credits used.",
      "Session limits: 28/30 AI credits used. If this session continues, the next model call is final; tools will be disabled.",
    ]) {
      const notice = { ...INFO, data: { infoType: "session_limits", message } };
      for (const replay of [false, true]) {
        const { updates, signals } = run([notice], { replay });
        assert.deepEqual(signals, []);
        assert.deepEqual(updates.map(brief), [[AGENT, `Info: ${message}`, "e9", null]]);
      }
      assert.deepEqual(run([{ ...notice, agentId: "a1" }]).updates, []);
    }
  });

  test("a session_limits info without a text gives nothing", () => {
    const { updates, signals } = run([{ ...INFO, data: { infoType: "session_limits" } }]);
    assert.deepEqual([updates, signals], [[], []]);
  });

  test("an unknown session.info type gives nothing", () => {
    const t = createTranslator();
    assert.deepEqual(t.push({ type: "session.info", data: { infoType: "something_new", message: "x" } }), { updates: [], signals: [] });
  });

  test("a replay shows the limit's line as a bubble of its own, with the limit of then, and no signal", () => {
    const { updates, signals } = run([{ type: "session.start", data: { sessionLimits: { maxAiCredits: 30 } } }, INFO], { replay: true });
    assert.deepEqual(signals, []);
    assert.deepEqual(updates.map(brief), [[AGENT, "Credit limit reached (30 AI credits).", "e9", null]]);
  });

  test("a replay's limit lines follow a change of the limit", () => {
    const { updates } = run([
      { type: "session.start", data: { sessionLimits: { maxAiCredits: 30 } } },
      INFO,
      { type: "session.session_limits_changed", data: { sessionLimits: { maxAiCredits: 80 } } },
      { ...INFO, id: "e11" },
    ], { replay: true });
    assert.deepEqual(updates.map(brief), [
      [AGENT, "Credit limit reached (30 AI credits).", "e9", null],
      [AGENT, "Credit limit reached (80 AI credits).", "e11", null],
    ]);
  });
});
