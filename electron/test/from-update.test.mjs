// Tests for the conversion of the scripted agent's steps into SDK events (electron/test/fixtures/sdk/from-update.mjs),
// which lets the scripted runtime play the scenario files of the scripted agent.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createConverter, permissionData, toolOf } from "./fixtures/sdk/from-update.mjs";

const ACP = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "acp");
// the step kinds the scripted runtime plays without a conversion
const PLAYED = ["end", "wait", "relay", "checkpoint", "error", "e"];

/** The step lists of a scenario. A scenario whose prompts are a function is asked with the texts its module exports
 *  and a few the scenarios look for; branches no such text reaches are not walked. */
function stepLists(scenario, module) {
  if (Array.isArray(scenario.prompts)) return scenario.prompts;
  if (typeof scenario.prompts !== "function") return [];
  const texts = [
    "", "hello", "work", "a\nwork", "/compact", "adopt_session x",
    "[queued message, delivered during your work]\nmore", "[continue after queued messages]\ngo",
    ...Object.values(module).filter((v) => typeof v === "string"),
  ];
  return texts.flatMap((t, n) => [scenario.prompts(t, n), scenario.prompts(`${t} ${module.SLOW ?? ""}`, n)]);
}

test("every step of every scenario file of the scripted agent converts", async () => {
  const files = readdirSync(ACP).filter((f) => f.endsWith("-scenario.mjs"));
  assert.ok(files.length >= 20, `only ${files.length} scenario files`);
  let steps = 0;
  for (const file of files) {
    const module = await import(pathToFileURL(path.join(ACP, file)).href);
    const scenario = module.default;
    const converter = createConverter({ newId: () => "id" });
    for (const list of stepLists(scenario, module)) {
      for (const step of list) {
        steps++;
        const where = `${file}: ${JSON.stringify(step)}`;
        if ("u" in step) assert.doesNotThrow(() => converter.convert(step.u), where);
        else if ("perm" in step) assert.equal(converter.permission(step.perm, "r1").type, "permission.requested", where);
        else assert.ok(PLAYED.some((k) => k in step), `a step of no known kind: ${where}`);
      }
    }
    converter.flush();
  }
  assert.ok(steps > 100, `only ${steps} steps`);
});

test("chunks of one message stream as deltas and end as one stored message", () => {
  const c = createConverter({ newId: () => "new" });
  const chunk = (messageId, text) => ({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
  assert.deepEqual(c.convert(chunk("m1", "a")).map((e) => [e.type, e.ephemeral]), [["assistant.message_delta", true]]);
  c.convert(chunk("m1", "b"));
  const next = c.convert(chunk("m2", "c"));
  assert.deepEqual(next.map((e) => e.type), ["assistant.message", "assistant.message_delta"]);
  assert.deepEqual(next[0].data, { messageId: "m1", content: "ab", toolRequests: [] });
  assert.deepEqual(c.flush()[0].data.content, "c");
  assert.deepEqual(c.flush(), []);
});

test("tool kinds become the runtime's tool names; a permission request names the matching kind", () => {
  const call = (kind, title, more = {}) => ({ sessionUpdate: "tool_call", toolCallId: "t", kind, title, status: "pending", ...more });
  assert.equal(toolOf(call("execute", "ls")).toolName, "bash");
  assert.equal(toolOf(call("read", "Read a.txt")).toolName, "view");
  assert.equal(toolOf(call("search", "Find x")).toolName, "rg");
  assert.equal(toolOf(call("fetch", "Get it")).toolName, "web_fetch");
  assert.equal(toolOf(call("think", "Explore", { rawInput: { agent_type: "explore", prompt: "look" } })).toolName, "task");
  assert.equal(permissionData(call("execute", "rm x"), "r").permissionRequest.kind, "shell");
  assert.equal(permissionData(call("edit", "Edit a"), "r").permissionRequest.kind, "write");
  assert.equal(permissionData(call("read", "Read a"), "r").permissionRequest.kind, "read");
});

test("an update with no SDK event throws", () => {
  const c = createConverter();
  assert.throws(() => c.convert({ sessionUpdate: "nothing_like_it" }), /no SDK event/);
  assert.throws(() => c.convert({ sessionUpdate: "tool_call_update", toolCallId: "t" }), /without a new status/);
});
