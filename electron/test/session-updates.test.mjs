import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ownerOf, SESSION_STATE, TURN_CONTENT, UPDATE_KINDS } from "../session-updates.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("turn content and session state do not overlap and make up the contract", () => {
  for (const kind of TURN_CONTENT) assert.ok(!SESSION_STATE.has(kind), kind);
  assert.equal(UPDATE_KINDS.size, TURN_CONTENT.size + SESSION_STATE.size);
  assert.deepEqual([...TURN_CONTENT].sort(), ["agent_message_chunk", "agent_thought_chunk", "plan", "tool_call", "tool_call_update", "user_message_chunk"]);
});

test("the owner of an update is the agent id of Copilot's meta, null for the main agent", () => {
  assert.equal(ownerOf({ sessionUpdate: "tool_call", _meta: { "github.com/copilot": { agentId: "a1" } } }), "a1");
  assert.equal(ownerOf({ sessionUpdate: "tool_call", _meta: { "github.com/copilot": {} } }), null);
  assert.equal(ownerOf({ sessionUpdate: "tool_call" }), null);
  assert.equal(ownerOf(null), null);
});

test("every kind the window's update switch handles is a kind of the contract", () => {
  // the renderer is a plain script and cannot import the module: its switch is compared by text
  const app = readFileSync(path.join(ROOT, "renderer", "app.js"), "utf8");
  const start = app.indexOf("switch (u.sessionUpdate)");
  assert.ok(start > 0, "the update switch of renderer/app.js was not found");
  // the switch ends with its default branch; what follows are other switches (tool status, kinds of a card)
  const end = app.indexOf("default:", start);
  assert.ok(end > start, "the update switch has no default branch any more: tell this test where it ends");
  const handled = [...app.slice(start, end).matchAll(/case "([a-z_]+)":/g)].map((m) => m[1]);
  assert.ok(handled.length >= 6, `only ${handled.length} cases found`);
  for (const kind of handled) assert.ok(UPDATE_KINDS.has(kind), `renderer handles "${kind}", which is not in session-updates.mjs`);
  for (const kind of TURN_CONTENT) assert.ok(handled.includes(kind), `the window's switch has no case for "${kind}"`);
});

test("the window's own list of turn updates is the contract's turn content", () => {
  const src = readFileSync(path.join(ROOT, "renderer", "ui-state.js"), "utf8");
  const m = /const TURN_UPDATES = new Set\(\[([^\]]*)\]\)/.exec(src);
  assert.ok(m, "TURN_UPDATES of renderer/ui-state.js was not found");
  const kinds = [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]);
  assert.deepEqual(kinds.sort(), [...TURN_CONTENT].sort());
});

test("the window gives a user chunk's messageId to its stream, so two messages stay two bubbles", () => {
  // the bubble tests of sdk-events.test.mjs copy the window's logic; this reads the one line they rely on
  const app = readFileSync(path.join(ROOT, "renderer", "app.js"), "utf8");
  const at = app.indexOf('case "user_message_chunk":');
  assert.ok(at > 0, "the user chunk branch of renderer/app.js was not found");
  const branch = app.slice(at, app.indexOf("break;", at));
  assert.match(branch, /this\.stream\("user", text, u\.messageId\)/);
});
