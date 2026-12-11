// Tests for electron/start-lists.mjs: the lists of the New session dialog.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startLists } from "../start-lists.mjs";

const catalog = [
  { id: "gpt-5", name: "GPT-5", supportedReasoningEfforts: ["low", "high"] },
  { id: "plain", name: "Plain" },
  { id: "off", name: "Off", policy: { state: "disabled" } },
];

test("copilot models carry their efforts", () => {
  const { models } = startLists({ catalog, localEnabled: false });
  assert.deepEqual(models, [
    { value: "gpt-5", name: "GPT-5", efforts: ["low", "high"], local: false },
    { value: "plain", name: "Plain", efforts: [], local: false },
  ]);
});

test("a model whose policy is not enabled stays only as the default model", () => {
  const r = startLists({ catalog, localEnabled: false, defaultModel: "off" });
  assert.ok(r.models.some((m) => m.value === "off"));
  assert.equal(r.defaultModel, "off");
});

test("local models are added once, labelled, without efforts", () => {
  const discovery = { models: [{ id: "ollama:qwen", name: "qwen" }, { id: "gpt-5", name: "dup" }] };
  const { models } = startLists({ catalog, discovery, localEnabled: true });
  const local = models.filter((m) => m.local);
  assert.deepEqual(local, [{ value: "ollama:qwen", name: "qwen (local, free)", efforts: [], local: true }]);
  assert.equal(models.filter((m) => m.value === "gpt-5").length, 1);
});

test("local models are left out when switched off", () => {
  const { models } = startLists({ catalog, discovery: { models: [{ id: "ollama:qwen" }] }, localEnabled: false });
  assert.ok(!models.some((m) => m.local));
});

test("agents come from the matching open session only", () => {
  const agentOption = { options: [{ value: "", name: "Copilot" }, { value: "rev", name: "Reviewer" }, { value: "rev", name: "Reviewer" }] };
  assert.deepEqual(startLists({ catalog, agentOption }).agents, [{ value: "rev", name: "Reviewer" }]);
  assert.deepEqual(startLists({ catalog }).agents, []);
});

test("no catalog: local models only", () => {
  const r = startLists({ catalog: null, discovery: { models: [{ id: "ollama:qwen", name: "qwen" }] }, localEnabled: true });
  assert.deepEqual(r.models.map((m) => m.value), ["ollama:qwen"]);
  assert.equal(r.defaultModel, null);
});
