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
import { TURN_CONTENT, UPDATE_KINDS } from "../session-updates.mjs";

const require = createRequire(import.meta.url);
const MessageQueue = require("../renderer/message-queue.js");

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
