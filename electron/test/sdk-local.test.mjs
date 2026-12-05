// Tests for backend/sdk-local.mjs. The fake rpc answers in the shapes measured on the runtime
// (docs/superpowers/specs/2026-12-05-ollama-local-models-design.md, section 3): the gemma4:12b plan, and `basal`,
// a completion-only model with toolCalls false.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { discoverLocalModels, holdText, isLocalModelId, localLabel, localName, LOCAL_CHAIN_MS, LOCAL_RETRY_MS } from "../backend/sdk-local.mjs";

const REFERENCE = { id: "ollama:http://127.0.0.1:11434" };
const INSTANCE = { reference: REFERENCE, displayName: "Ollama", inferenceEndpoint: "http://127.0.0.1:11434/v1", inferenceType: "openai" };
const SELECTION = "ollama-http-127.0.0.1-11434/gemma4:12b";

function discovered(id, toolCalls) {
  return {
    id,
    name: id,
    provenance: { adapterId: "ollama", providerKind: "ollama", source: "discovered" },
    details: {},
    capabilities: { supports: { toolCalls, thinking: false, vision: false }, limits: { max_context_window_tokens: 262144 } },
    warnings: [],
  };
}

function plan(overrides = {}) {
  return {
    provider: { name: "ollama-http-127.0.0.1-11434", type: "openai", baseUrl: "http://127.0.0.1:11434/v1" },
    model: { id: "gemma4:12b", provider: "ollama-http-127.0.0.1-11434", name: "gemma4:12b", maxContextWindowTokens: 262144, capabilities: { supports: { toolCalls: true } } },
    selectionId: SELECTION,
    providerDisposition: "create",
    modelDisposition: "create",
    warnings: [{ code: "thinkingNotConfigurable" }],
    ...overrides,
  };
}

function fakeRpc(over = {}) {
  const calls = [];
  const rec = (name, fn) => async (params) => {
    calls.push([name, params]);
    return fn(params);
  };
  const rpc = {
    providers: {
      getCatalog: rec("getCatalog", () => ({ providers: [{ adapterId: "ollama", providerKind: "ollama" }] })),
      discover: rec("discover", () => ({ outcome: { code: "success" }, instances: [INSTANCE] })),
      models: {
        list: rec("list", () => ({ outcome: { code: "success" }, models: [discovered("gemma4:12b", true), discovered("basal", false)] })),
        prepareConfiguration: rec("prepare", () => plan()),
      },
    },
    provider: {
      add: rec("add", () => ({ models: [{ id: SELECTION, name: "gemma4:12b", billing: { multiplier: 0 } }] })),
    },
  };
  for (const [k, v] of Object.entries(over)) {
    if (k === "list" || k === "prepareConfiguration") rpc.providers.models[k] = rec(k, v);
    else if (k === "add") rpc.provider.add = rec("add", v);
    else rpc.providers[k] = rec(k, v);
  }
  return { rpc, calls };
}

const strip = (r) => ({ found: r.found, models: r.models.map(({ entry, ...m }) => m) });

describe("discoverLocalModels", () => {
  test("adds the tool-capable models", async () => {
    const { rpc, calls } = fakeRpc();
    const result = await discoverLocalModels(rpc, { warn: () => assert.fail("no warning expected") });
    const adds = calls.filter(([n]) => n === "add");
    assert.equal(adds.length, 1);
    assert.equal(adds[0][1].providers.length, 1);
    assert.equal(adds[0][1].models.length, 1);
    assert.equal(calls.filter(([n]) => n === "prepare").length, 1);
    assert.deepEqual(calls.find(([n]) => n === "discover")[1], { adapterId: "ollama" });
    assert.deepEqual(calls.find(([n]) => n === "list")[1], { instance: REFERENCE });
    assert.deepEqual(strip(result), { found: true, models: [{ id: SELECTION, name: "gemma4:12b", contextWindow: 262144 }] });
    assert.equal(result.models[0].entry.billing.multiplier, 0);
  });

  test("alreadyConfigured skips the add", async () => {
    const { rpc, calls } = fakeRpc({ prepareConfiguration: () => plan({ providerDisposition: "alreadyConfigured", modelDisposition: "alreadyConfigured" }) });
    const result = await discoverLocalModels(rpc);
    assert.equal(calls.filter(([n]) => n === "add").length, 0);
    assert.deepEqual(strip(result), { found: true, models: [{ id: SELECTION, name: "gemma4:12b", contextWindow: 262144 }] });
    assert.equal(result.models[0].entry.id, SELECTION);
    assert.equal(result.models[0].entry.billing.multiplier, 0);
  });

  test("no ollama adapter", async () => {
    const { rpc, calls } = fakeRpc({ getCatalog: () => ({ providers: [] }) });
    assert.deepEqual(await discoverLocalModels(rpc), { found: false, models: [] });
    assert.deepEqual(calls.map(([n]) => n), ["getCatalog"]);
  });

  test("discover finds nothing", async () => {
    const { rpc } = fakeRpc({ discover: () => ({ outcome: { code: "success" }, instances: [] }) });
    assert.deepEqual(await discoverLocalModels(rpc), { found: false, models: [] });
  });

  test("unknown method", async () => {
    const { rpc } = fakeRpc({
      getCatalog: () => {
        throw Object.assign(new Error("Unhandled method session.providers.getCatalog"), { code: -32601 });
      },
    });
    const warnings = [];
    assert.deepEqual(await discoverLocalModels(rpc, { warn: (...a) => warnings.push(a) }), { found: false, models: [] });
    assert.equal(warnings.length, 1);
    assert.ok(String(warnings[0][0]).startsWith("[sdk] local models:"));
  });

  test("timeout", async () => {
    const { rpc, calls } = fakeRpc({ list: () => new Promise(() => {}) });
    const warnings = [];
    const t0 = Date.now();
    const result = await discoverLocalModels(rpc, { timeoutMs: 50, warn: (...a) => warnings.push(a) });
    assert.ok(Date.now() - t0 < 200);
    assert.deepEqual(result, { found: true, models: [] });
    assert.equal(warnings.length, 1);
    assert.ok(String(warnings[0][0]).startsWith("[sdk] local models:"));
    assert.equal(calls.filter(([n]) => n === "add").length, 0);
  });

  test("a late answer after the deadline sends no provider.add", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { rpc, calls } = fakeRpc({ prepareConfiguration: async () => (await gate, plan()) });
    const result = await discoverLocalModels(rpc, { timeoutMs: 30, warn: () => {} });
    assert.deepEqual(result, { found: true, models: [] });
    release();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.filter(([n]) => n === "add").length, 0);
  });

  test("the default bound", () => {
    assert.equal(LOCAL_CHAIN_MS, 3000);
  });
});

describe("isLocalModelId", () => {
  test("recognises the selection ids of local models", () => {
    assert.equal(isLocalModelId(SELECTION), true);
    for (const id of ["claude-sonnet-5.5", "auto", "", null, undefined, 5, "ollama"]) assert.equal(isLocalModelId(id), false);
  });
});

test("localLabel", () => {
  assert.equal(localLabel("gemma4:12b"), "gemma4:12b (local, free)");
});

test("the hold of a pinned session: its retry, the name of a model not listed, the notice", () => {
  assert.equal(LOCAL_RETRY_MS, 30000);
  assert.equal(localName("ollama-http-127.0.0.1-11434/gemma4:12b"), "gemma4:12b");
  assert.equal(localName("ollama-http-127.0.0.1-11434/library/qwen3:8b"), "library/qwen3:8b");
  assert.equal(holdText("gemma4:12b"), "The local model gemma4:12b is not available: start Ollama, or pick another model.");
});
