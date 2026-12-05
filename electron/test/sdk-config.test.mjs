// Tests for backend/sdk-config.mjs. Session events come from the SDK fixtures `models`, `plan-mode` and
// `agent-discovered` (test/fixtures/sdk/events). RPC results are hand-written in the shapes of
// generated/rpc.d.ts of @microsoft/copilot-sdk 2.0.1: Model (client.listModels), CurrentModel (model.getCurrent,
// switchTo's modelState), AgentInfo (agent.list, agent.getCurrent), PermissionsGetModeResult,
// PermissionsCapabilities, ModelSwitchToResult, ModeSetResult, PermissionsSetModeResult.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DECISIONS,
  DEFAULT_MODEL,
  buildConfigOptions,
  cancelledText,
  confirmationOf,
  currentModelId,
  decisionCall,
  observe,
  observeCurrent,
  observeResult,
  outcomeOf,
  overflowText,
  pendingAfter,
  pendingSeen,
  setCall,
  tierCall,
  tierEvent,
  tokensText,
  withCurrentValue,
} from "../backend/sdk-config.mjs";
import { CONTEXT_OPTION_ID, withContextOption } from "../context-tier.mjs";
import { findModelOption, resolveConfig } from "../delegation.mjs";
import { readCacheExpiry } from "../usage.mjs";

const require = createRequire(import.meta.url);
const SlashCommands = require("../renderer/commands.js");

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const load = (name) =>
  fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const replay = (events, from = {}) => events.reduce(observe, from);

// client.listModels(): Model of rpc.d.ts (capabilities is required there)
const caps = { supports: { vision: true, reasoningEffort: true }, limits: { max_context_window_tokens: 200000, vision: { supported_media_types: ["image/png"], max_prompt_images: 1, max_prompt_image_size: 3145728 } } };
const MODELS = [
  { id: "auto", name: "Auto", capabilities: caps, billing: { discountPercent: 10 } },
  { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", capabilities: caps, policy: { state: "enabled" }, modelPickerCategory: "versatile", modelPickerPriceCategory: "medium" },
  { id: "claude-haiku-5.5", name: "Claude Haiku 5.5", capabilities: caps, policy: { state: "enabled" }, modelPickerCategory: "lightweight", modelPickerPriceCategory: "low", supportedReasoningEfforts: ["none", "low", "medium", "high"], defaultReasoningEffort: "medium" },
  { id: "gpt-6-luna", name: "GPT-6 Luna", capabilities: caps, modelPickerCategory: "powerful", modelPickerPriceCategory: "very_high", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"], defaultReasoningEffort: "medium", billing: { multiplier: 0.33 } },
  { id: "grok-off", name: "Grok Off", capabilities: caps, policy: { state: "disabled" } },
  { id: "kimi-unset", name: "Kimi", capabilities: caps, policy: { state: "unconfigured" } },
];
// agent.list({ includeBuiltInAgents: false }).agents: AgentInfo
const AGENTS = [{ id: "probe-reviewer", name: "probe-reviewer", displayName: "probe-reviewer", description: "Reviews probes", source: "project" }];

const base = (over = {}) => ({
  models: MODELS,
  current: { modelId: "claude-haiku-5.5", reasoningEffort: "low", contextTier: "default" },
  mode: "interactive",
  agents: AGENTS,
  agent: null,
  permissionMode: "manual",
  permissionCapabilities: { assistedApproval: true, bypassPermissions: true },
  ...over,
});
const byId = (options, id) => options.find((o) => o.id === id);
const values = (option) => option.options.map((o) => o.value);

describe("the options array", () => {
  test("the window's order, ids, names and categories, every one a select", () => {
    const options = buildConfigOptions(base());
    assert.deepEqual(
      options.map((o) => [o.id, o.name, o.category, o.type]),
      [
        ["mode", "Mode", "mode", "select"],
        ["model", "Model", "model", "select"],
        ["reasoning_effort", "Reasoning Effort", "thought_level", "select"],
        ["agent", "Agent", "_agent", "select"],
        ["allow_all", "Permissions", "permissions", "select"],
      ],
    );
    // the renderer shows a select whose current value is one of its options
    for (const o of options) {
      assert.ok(Array.isArray(o.options) && o.options.length, o.id);
      assert.ok(values(o).includes(o.currentValue), o.id);
      for (const v of o.options) assert.equal(typeof v.name, "string");
    }
  });

  test("mode: Agent, Plan, Autopilot; the current mode", () => {
    const mode = byId(buildConfigOptions(base({ mode: "plan" })), "mode");
    assert.deepEqual(mode.options, [
      { value: "interactive", name: "Agent" },
      { value: "plan", name: "Plan" },
      { value: "autopilot", name: "Autopilot" },
    ]);
    assert.equal(mode.currentValue, "plan");
  });

  test("model: enabled or policy-free models; description from the picker categories; usage label only from a multiplier", () => {
    const model = byId(buildConfigOptions(base()), "model");
    assert.deepEqual(values(model), ["auto", "claude-sonnet-5.5", "claude-haiku-5.5", "gpt-6-luna"]);
    assert.deepEqual(model.options[0], { value: "auto", name: "Auto" });
    assert.deepEqual(model.options[1], { value: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", description: "Versatile · Medium cost" });
    assert.deepEqual(model.options[3], { value: "gpt-6-luna", name: "GPT-6 Luna", description: "Powerful · Very high cost", _meta: { copilotUsage: "0.33x" } });
    assert.equal(model.currentValue, "claude-haiku-5.5");
  });

  test("model: the session's own model stays listed when its policy is not enabled", () => {
    const model = byId(buildConfigOptions(base({ current: { modelId: "grok-off" } })), "model");
    // its own entry, by name: not the fallback entry select() adds for a value the list lacks
    assert.deepEqual(model.options.find((o) => o.value === "grok-off"), { value: "grok-off", name: "Grok Off" });
    assert.deepEqual(values(model), ["auto", "claude-sonnet-5.5", "claude-haiku-5.5", "gpt-6-luna", "grok-off"]);
    assert.ok(!values(model).includes("kimi-unset"));
  });

  test("model: an unknown current model is added by its id, never a throw", () => {
    const model = byId(buildConfigOptions(base({ current: { modelId: "mystery-9" } })), "model");
    assert.equal(model.currentValue, "mystery-9");
    assert.deepEqual(model.options.at(-1), { value: "mystery-9", name: "mystery-9" });
    assert.equal(byId(buildConfigOptions(base({ current: { modelId: "mystery-9" } })), "reasoning_effort"), undefined);
    assert.ok(byId(buildConfigOptions(base({ models: undefined, current: {} })), "model"));
    assert.ok(byId(buildConfigOptions(base({ models: [null, { name: "no id" }, 7] })), "model"));
  });

  test("reasoning effort: the model's own list, the current one, else the model's default; none for a model without", () => {
    const effort = byId(buildConfigOptions(base()), "reasoning_effort");
    assert.deepEqual(effort.options, ["none", "low", "medium", "high"].map((e) => ({ value: e, name: e })));
    assert.equal(effort.currentValue, "low");
    assert.equal(byId(buildConfigOptions(base({ current: { modelId: "claude-haiku-5.5" } })), "reasoning_effort").currentValue, "medium");
    assert.equal(byId(buildConfigOptions(base({ current: { modelId: "claude-sonnet-5.5" } })), "reasoning_effort"), undefined);
    assert.equal(byId(buildConfigOptions(base({ current: { modelId: "auto" } })), "reasoning_effort"), undefined);
  });

  test("local models follow the Copilot ones", () => {
    // the entry provider.add answers (design 2026-12-05-ollama-local-models, 5.2; shape of the scripted runtime's)
    const gemma = {
      id: "ollama-http-127.0.0.1-11434/gemma4:12b",
      name: "gemma4:12b",
      capabilities: { supports: { toolCalls: true, vision: false }, limits: { max_prompt_tokens: 128000, max_context_window_tokens: 128000 } },
      policy: { state: "enabled", terms: "" },
      billing: { multiplier: 0 },
    };
    const copilotA = MODELS[1];
    const options = buildConfigOptions(base({ models: [copilotA], localModels: [gemma], current: { modelId: gemma.id } }));
    const model = byId(options, "model");
    assert.deepEqual(values(model), [copilotA.id, gemma.id]);
    assert.equal(model.currentValue, gemma.id);
    assert.deepEqual(model.options[1], { value: gemma.id, name: "gemma4:12b (local, free)", _meta: { copilotUsage: "0x" } });
    assert.equal(byId(options, "reasoning_effort"), undefined);
  });

  test("a session held for a pin its list does not have shows the pin, not available, as current", () => {
    // design 2026-12-05-ollama-local-models, 5.2: every Copilot model stays a real choice of the owner's
    const pin = "ollama-http-127.0.0.1-11434/gemma4:12b";
    const held = { modelId: pin, name: "gemma4:12b" };
    for (const current of [{ modelId: pin }, { modelId: MODELS[1].id }, null]) {
      const model = byId(buildConfigOptions(base({ models: MODELS, localModels: [], current, held })), "model");
      assert.equal(model.currentValue, pin, `current ${JSON.stringify(current)}`);
      assert.deepEqual(model.options.at(-1), { value: pin, name: "gemma4:12b (local, not available)" });
      assert.equal(model.options.filter((o) => o.value === pin).length, 1);
      assert.equal(byId(buildConfigOptions(base({ models: MODELS, localModels: [], current, held })), "reasoning_effort"), undefined);
      for (const m of MODELS.filter((m) => m.policy?.state == null || m.policy.state === "enabled")) {
        assert.ok(values(model).includes(m.id), `${m.id} offered`);
      }
    }
    // the pin listed (the model is back): no synthetic entry
    const gemma = { id: pin, name: "gemma4:12b", capabilities: {}, policy: { state: "enabled" } };
    const listed = byId(buildConfigOptions(base({ models: MODELS, localModels: [gemma], current: { modelId: pin }, held })), "model");
    assert.equal(listed.options.find((o) => o.value === pin).name, "gemma4:12b (local, free)");
  });

  test("agent: Copilot first, then the custom agents; left out without any", () => {
    const agent = byId(buildConfigOptions(base()), "agent");
    assert.deepEqual(agent.options, [
      { value: "", name: "Copilot", description: "Default Copilot agent" },
      { value: "probe-reviewer", name: "probe-reviewer", description: "Reviews probes" },
    ]);
    assert.equal(agent.currentValue, "");
    assert.equal(byId(buildConfigOptions(base({ agent: AGENTS[0] })), "agent").currentValue, "probe-reviewer");
    assert.equal(byId(buildConfigOptions(base({ agents: [] })), "agent"), undefined);
    // a selected agent the list does not have is still shown
    const odd = byId(buildConfigOptions(base({ agent: { name: "ghost", displayName: "Ghost", description: "", id: "ghost" } })), "agent");
    assert.deepEqual(odd.options.at(-1), { value: "ghost", name: "Ghost" });
    // an agent whose display name is not its name: the select's value is the name
    const named = byId(buildConfigOptions(base({ agents: [{ id: "r", name: "rev", displayName: "Code Reviewer", description: "", source: "user" }] })), "agent");
    assert.deepEqual(named.options[1], { value: "rev", name: "Code Reviewer" });
    // a selected agent with an empty list: Copilot and the current one
    const alone = byId(buildConfigOptions(base({ agents: [], agent: { id: "rev", name: "rev", displayName: "Code Reviewer", description: "Reviews" } })), "agent");
    assert.deepEqual(alone.options, [{ value: "", name: "Copilot", description: "Default Copilot agent" }, { value: "rev", name: "Code Reviewer" }]);
    assert.equal(alone.currentValue, "rev");
  });

  test("allow_all: Manual, Assisted, Allow All; Assisted only when Copilot offers it", () => {
    const perm = byId(buildConfigOptions(base()), "allow_all");
    assert.deepEqual(perm.options, [
      { value: "off", name: "Manual" },
      { value: "auto", name: "Assisted" },
      { value: "on", name: "Allow All" },
    ]);
    assert.equal(perm.currentValue, "off");
    assert.equal(byId(buildConfigOptions(base({ permissionMode: "allow-all" })), "allow_all").currentValue, "on");
    const noAssist = byId(buildConfigOptions(base({ permissionCapabilities: { assistedApproval: false, bypassPermissions: true } })), "allow_all");
    assert.deepEqual(values(noAssist), ["off", "on"]);
    const stillAssisted = byId(buildConfigOptions(base({ permissionMode: "assisted", permissionCapabilities: null })), "allow_all");
    assert.deepEqual(values(stillAssisted), ["off", "auto", "on"]);
    assert.equal(stillAssisted.currentValue, "auto");
  });

  test("an option whose current value was not read is left out (the model excepted)", () => {
    const options = buildConfigOptions({ models: MODELS });
    assert.deepEqual(options.map((o) => o.id), ["model"]);
    assert.deepEqual(buildConfigOptions().map((o) => o.id), ["model"]);
  });
});

describe("the current model and the Default entry (fixtures)", () => {
  test("plan-mode: no model before the first turn's model_change, then auto; the mode follows mode_changed", () => {
    const events = load("plan-mode");
    const change = events.findIndex((e) => e.type === "session.model_change" && !e.agentId);
    assert.ok(change > 0);
    const before = replay(events.slice(0, change));
    assert.equal(before.modelId, null);
    assert.equal(before.mode, "plan");
    const options = buildConfigOptions({ models: MODELS, current: {}, tracked: before });
    const model = byId(options, "model");
    assert.equal(model.currentValue, DEFAULT_MODEL);
    assert.deepEqual(model.options[0], { value: "", name: "Default" });
    assert.equal(byId(options, "mode").currentValue, "plan");
    assert.equal(byId(options, "reasoning_effort"), undefined);

    const after = replay(events);
    assert.equal(after.modelId, "auto");
    const model2 = byId(buildConfigOptions({ models: MODELS, current: {}, tracked: after }), "model");
    assert.equal(model2.currentValue, "auto");
    assert.ok(!values(model2).includes(""), "the Default entry goes away");
  });

  test("agent-discovered: the session was given no model; its first turn names it", () => {
    const events = load("agent-discovered");
    assert.equal(replay(events).modelId, "claude-sonnet-5.5");
    // a sub-agent's own model_change is not the session's
    const sub = { type: "session.model_change", agentId: "a1", data: { previousModel: null, newModel: "gpt-6-luna" } };
    assert.equal(observe(replay(events), sub).modelId, "claude-sonnet-5.5");
  });

  test("models: session.start names the model", () => {
    assert.equal(replay(load("models")).modelId, "claude-haiku-5.5");
  });

  test("getCurrent() comes first; nothing known is the Default value", () => {
    assert.equal(currentModelId({ modelId: "gpt-6-luna" }, { modelId: "auto" }), "gpt-6-luna");
    assert.equal(currentModelId({}, { modelId: "auto" }), "auto");
    assert.equal(currentModelId({}, {}), DEFAULT_MODEL);
    assert.equal(currentModelId(undefined, undefined), DEFAULT_MODEL);
  });
});

describe("what main, the keeper and the window read of the options", () => {
  const options = buildConfigOptions(base());

  test("context-tier: no option of Copilot's is taken for a context option; the Context select is added", () => {
    assert.ok(!options.some((o) => o.options?.some((v) => v?.value === "long_context")), "no option of Copilot's offers a tier");
    const view = withContextOption(options, "long_context", "default");
    assert.deepEqual(view.slice(0, -1), options);
    assert.equal(view.at(-1).id, CONTEXT_OPTION_ID);
    assert.equal(view.at(-1).currentValue, "long_context");
  });

  test("delegation: the model option and its values (findModelOption, resolveConfig)", () => {
    assert.equal(findModelOption(options).currentValue, "claude-haiku-5.5");
    assert.deepEqual(resolveConfig(options, { model: "gpt-6-luna", agent: "probe-reviewer" }), {
      sets: [
        { configId: "model", value: "gpt-6-luna" },
        { configId: "agent", value: "probe-reviewer" },
      ],
    });
    assert.match(resolveConfig(options, { model: "grok-off" }).error, /Unknown model/);
  });

  test("renderer: the agent picker and the model's not-changed line", () => {
    const picker = SlashCommands.agentPickerModel(byId(options, "agent"));
    assert.equal(picker.show, true);
    assert.deepEqual(picker.entries.map((e) => e.value), ["", "probe-reviewer"]);
    const model = byId(options, "model");
    // a deferred switch shows the requested model at once: no "not changed" line
    assert.equal(SlashCommands.configNotApplied({ option: model, requested: "gpt-6-luna", updated: withCurrentValue(options, "model", "gpt-6-luna") }), null);
    // a switch that was not applied leaves the options as they were: the window says so
    assert.match(SlashCommands.configNotApplied({ option: model, requested: "gpt-6-luna", updated: options }), /Model was not changed: Copilot kept "Claude Haiku 5.5"/);
  });

  test("usage: the keeper finds the cache entry of the selected model", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-config-usage-"));
    try {
      const id = randomUUID();
      fs.mkdirSync(path.join(home, "session-state", id), { recursive: true });
      const checkpoint = {
        type: "session.usage_checkpoint",
        id: randomUUID(),
        data: {
          modelCacheState: [
            { modelId: "claude-haiku-5.5", cacheExpiresAt: "2026-12-03T10:00:00.000Z", cacheTtlSeconds: 300 },
            { modelId: "gpt-6-luna", cacheExpiresAt: "2026-12-03T11:00:00.000Z", cacheTtlSeconds: 300 },
          ],
        },
      };
      fs.writeFileSync(path.join(home, "session-state", id, "events.jsonl"), JSON.stringify(checkpoint) + "\n");
      const modelId = findModelOption(options).currentValue;
      assert.equal((await readCacheExpiry(id, { copilotHome: home, modelId })).modelId, "claude-haiku-5.5");
      const auto = findModelOption(buildConfigOptions(base({ current: { modelId: "auto" } }))).currentValue;
      assert.equal((await readCacheExpiry(id, { copilotHome: home, modelId: auto })).modelId, "gpt-6-luna");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("usage: the Default value \"\" reads like auto (section 6)", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-config-usage-"));
    try {
      const id = randomUUID();
      fs.mkdirSync(path.join(home, "session-state", id), { recursive: true });
      const checkpoint = { type: "session.usage_checkpoint", id: randomUUID(), data: { modelCacheState: [{ modelId: "claude-sonnet-5.5", cacheExpiresAt: "2026-12-03T10:00:00.000Z" }] } };
      fs.writeFileSync(path.join(home, "session-state", id, "events.jsonl"), JSON.stringify(checkpoint) + "\n");
      const modelId = findModelOption(buildConfigOptions({ models: MODELS, current: {} })).currentValue;
      assert.equal(modelId, "");
      assert.equal((await readCacheExpiry(id, { copilotHome: home, modelId }))?.modelId, "claude-sonnet-5.5");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a set becomes an SDK call", () => {
  test("model: switchTo with the session's effective tier and requireAvailable, no effort", () => {
    assert.deepEqual(setCall("model", "gpt-6-luna", { modelId: "claude-haiku-5.5", effort: "low", tier: "long_context" }), {
      method: "model.switchTo",
      params: { modelId: "gpt-6-luna", contextTier: "long_context", requireAvailable: true },
    });
    assert.deepEqual(setCall("model", "gpt-6-luna", { modelId: DEFAULT_MODEL, tier: "default" }).params, { modelId: "gpt-6-luna", contextTier: "default", requireAvailable: true });
    // an unknown model goes to Copilot, which refuses it (requireAvailable)
    assert.deepEqual(setCall("model", "mystery-9", { tier: "default" }).params, { modelId: "mystery-9", contextTier: "default", requireAvailable: true });
    // "Default" is not a model
    assert.deepEqual(setCall("model", "", {}), { unchanged: true });
  });

  test("model: a tier that is not a tier (a stored null override) falls back to the live tier", () => {
    assert.deepEqual(setCall("model", "gpt-6-luna", { modelId: "claude-haiku-5.5", tier: null, liveTier: "long_context" }).params, { modelId: "gpt-6-luna", contextTier: "long_context", requireAvailable: true });
    assert.deepEqual(setCall("model", "gpt-6-luna", { tier: "inherit", liveTier: "default" }).params.contextTier, "default");
    // the effective tier wins over the live one
    assert.equal(setCall("model", "gpt-6-luna", { tier: "default", liveTier: "long_context" }).params.contextTier, "default");
  });

  test("model: with neither tier known the switch names none", () => {
    assert.deepEqual(setCall("model", "gpt-6-luna", {}).params, { modelId: "gpt-6-luna", requireAvailable: true });
    assert.deepEqual(setCall("model", "gpt-6-luna", { tier: null, liveTier: null }).params, { modelId: "gpt-6-luna", requireAvailable: true });
    assert.deepEqual(setCall("model", "gpt-6-luna").params, { modelId: "gpt-6-luna", requireAvailable: true });
  });

  test("reasoning effort: switchTo on the live model with the effort AND the tier", () => {
    assert.deepEqual(setCall("reasoning_effort", "high", { modelId: "claude-haiku-5.5", effort: "low", tier: "long_context" }), {
      method: "model.switchTo",
      params: { modelId: "claude-haiku-5.5", reasoningEffort: "high", contextTier: "long_context", requireAvailable: true },
    });
    assert.equal(setCall("reasoning_effort", "high", { modelId: "claude-haiku-5.5", liveTier: "default" }).params.contextTier, "default");
    assert.ok(setCall("reasoning_effort", "high", { modelId: DEFAULT_MODEL }).refused);
  });

  test("reasoning effort: an empty value, or one the model does not list, is refused; any, on a model that lists none", () => {
    assert.match(setCall("reasoning_effort", "", { modelId: "claude-haiku-5.5", tier: "default" }).refused, /no value/);
    assert.match(setCall("reasoning_effort", undefined, { modelId: "claude-haiku-5.5" }).refused, /no value/);
    const efforts = MODELS[2].supportedReasoningEfforts;
    assert.match(setCall("reasoning_effort", "xhigh", { modelId: "claude-haiku-5.5", efforts }).refused, /no "xhigh" effort/);
    assert.equal(setCall("reasoning_effort", "high", { modelId: "claude-haiku-5.5", efforts }).method, "model.switchTo");
    assert.equal(setCall("reasoning_effort", "high", { modelId: "m-x", efforts: [] }).refused, "Reasoning effort was not changed: this model has no reasoning effort levels.");
    assert.equal(setCall("reasoning_effort", "high", { modelId: "m-x" }).method, "model.switchTo", "a model without a list is not checked");
  });

  test("mode, agent, permissions", () => {
    assert.deepEqual(setCall("mode", "plan"), { method: "mode.set", params: { mode: "plan" } });
    assert.deepEqual(setCall("agent", "probe-reviewer"), { method: "agent.select", params: { name: "probe-reviewer" } });
    assert.deepEqual(setCall("agent", ""), { method: "agent.deselect" });
    assert.deepEqual(setCall("allow_all", "off"), { method: "permissions.setMode", params: { mode: "manual" } });
    assert.deepEqual(setCall("allow_all", "auto"), { method: "permissions.setMode", params: { mode: "assisted" } });
    assert.deepEqual(setCall("allow_all", "on"), { method: "permissions.setMode", params: { mode: "allow-all" } });
  });

  test("unknown option ids and values are refused, never a throw", () => {
    assert.match(setCall("context_size", "x").refused, /Unknown option/);
    assert.match(setCall("mode", "shell").refused, /Unknown mode/);
    assert.match(setCall("allow_all", "yes").refused, /Unknown permission setting/);
    assert.match(setCall(undefined, undefined).refused, /Unknown option/);
  });

  test("context tier: switchTo on the live model with its effort; the session's options while the model is unknown, never a reopen", () => {
    assert.deepEqual(tierCall("long_context", { modelId: "claude-haiku-5.5", effort: "low" }), {
      method: "model.switchTo",
      params: { modelId: "claude-haiku-5.5", contextTier: "long_context", reasoningEffort: "low", requireAvailable: true },
    });
    // the legacy string form knows no effort
    assert.deepEqual(tierCall("long_context", "claude-haiku-5.5"), { method: "model.switchTo", params: { modelId: "claude-haiku-5.5", contextTier: "long_context", requireAvailable: true } });
    // switchTo needs a modelId [run]: options.update takes the tier (task 4.2), and no effort (none is known yet)
    const options = (t) => ({ method: "options.update", params: { inference: { contextTier: t } } });
    assert.deepEqual(tierCall("default", DEFAULT_MODEL), options("default"));
    assert.deepEqual(tierCall("long_context", undefined), options("long_context"));
    assert.deepEqual(tierCall("long_context", { modelId: DEFAULT_MODEL, effort: "low", tier: "default", liveTier: "default" }), options("long_context"));
    assert.deepEqual(tierCall("long_context", {}), options("long_context"));
    assert.match(tierCall("inherit", "auto").refused, /Unknown context window/);
    assert.match(tierCall("huge", {}).refused, /Unknown context window: huge/, "an unknown tier is refused before the model is looked at");
  });
});

describe("a switch queued during a turn (deferred)", () => {
  // measured, spec6b.log: live tier long_context, gpt-6-luna; during a turn switchTo({ modelId, contextTier: "default" })
  // (queued 1), then switchTo({ modelId, reasoningEffort: "high" }) (queued 2). Both answered:
  const deferred1 = { status: "applied", deferred: true, modelId: "gpt-6-luna", queueId: "1", message: "Model changed from GitHub Copilot • GPT-6 Luna (872K context) to GitHub Copilot • GPT-6 Luna", deprecationWarnings: [], modelState: { modelId: "gpt-6-luna", contextTier: "long_context" } };
  const deferred2 = { status: "applied", deferred: true, modelId: "gpt-6-luna", queueId: "2", message: "Model changed from GitHub Copilot • GPT-6 Luna (872K context) to GitHub Copilot • GPT-6 Luna (high) (872K context)", deprecationWarnings: [], modelState: { modelId: "gpt-6-luna", contextTier: "long_context" } };
  // ...and drained after the turn's last assistant.turn_end, before assistant.idle (data as logged):
  const drain1 = { type: "session.model_change", id: "d1", data: { source: "sdk", contextTier: "default", newModel: "gpt-6-luna", previousModel: "gpt-6-luna", reasoningEffort: null } };
  const drain2 = { type: "session.model_change", id: "d2", data: { source: "sdk", contextTier: "long_context", newModel: "gpt-6-luna", previousModel: "gpt-6-luna", reasoningEffort: "high" } };
  const live = { modelId: "gpt-6-luna", effort: "low", tier: "long_context", liveTier: "long_context" };
  const applied = { status: "applied", deferred: false };
  const sdkChange = (data = {}) => ({ type: "session.model_change", id: "c", data: { source: "sdk", previousModel: "gpt-6-luna", newModel: "gpt-6-luna", ...data } });

  test("the outcome is deferred, not applied; its modelState (the old state) does not move liveTier", () => {
    assert.deepEqual(outcomeOf("context_tier", deferred1), { status: "deferred" });
    assert.deepEqual(outcomeOf("reasoning_effort", deferred2), { status: "deferred" });
    assert.equal(observeResult({ liveTier: "default" }, deferred1).liveTier, "default");
    // an applied result's modelState is read; a result without one changes nothing
    assert.equal(observeResult({ liveTier: "long_context" }, { status: "applied", modelState: { modelId: "gpt-6-luna", contextTier: "default" } }).liveTier, "default");
    assert.equal(observeResult({ liveTier: "long_context" }, { status: "applied" }).liveTier, "long_context");
    assert.equal(observeResult({ liveTier: "long_context" }, undefined).liveTier, "long_context");
  });

  test("the effort switch queued after a tier switch names the queued tier; two drains clear it at the second", () => {
    const first = tierCall("default", live);
    assert.deepEqual(first.params, { modelId: "gpt-6-luna", contextTier: "default", reasoningEffort: "low", requireAvailable: true });
    let pending = pendingAfter(null, first, deferred1);
    assert.deepEqual(pending, { params: { modelId: "gpt-6-luna", contextTier: "default", reasoningEffort: "low" }, count: 1 });
    const second = setCall("reasoning_effort", "high", { ...live, pending });
    assert.deepEqual(second.params, { modelId: "gpt-6-luna", reasoningEffort: "high", contextTier: "default", requireAvailable: true });
    pending = pendingAfter(pending, second, deferred2);
    assert.deepEqual(pending, { params: { modelId: "gpt-6-luna", contextTier: "default", reasoningEffort: "high" }, count: 2 });
    pending = pendingSeen(pending, drain1);
    assert.deepEqual(pending, { params: { modelId: "gpt-6-luna", contextTier: "default", reasoningEffort: "high" }, count: 1 });
    pending = pendingSeen(pending, drain2);
    assert.equal(pending, null);
    // an unrelated third sdk change after that does nothing
    assert.equal(pendingSeen(pending, sdkChange({ reasoningEffort: "medium" })), null);
  });

  test("review sequence: effort high, then tier default: the first drain (no tier key) does not clear it early", () => {
    let pending = null;
    const effort = setCall("reasoning_effort", "high", { ...live, pending });
    assert.deepEqual(effort.params, { modelId: "gpt-6-luna", reasoningEffort: "high", contextTier: "long_context", requireAvailable: true });
    pending = pendingAfter(pending, effort, { status: "applied", deferred: true, queueId: "1" });
    const tier = tierCall("default", { ...live, tier: "default", pending });
    assert.deepEqual(tier.params, { modelId: "gpt-6-luna", contextTier: "default", reasoningEffort: "high", requireAvailable: true });
    pending = pendingAfter(pending, tier, { status: "applied", deferred: true, queueId: "2" });
    // drain 1: effort high, tier unchanged, so no tier key
    pending = pendingSeen(pending, sdkChange({ previousReasoningEffort: "low", reasoningEffort: "high" }));
    assert.deepEqual(pending, { params: { modelId: "gpt-6-luna", reasoningEffort: "high", contextTier: "default" }, count: 1 });
    pending = pendingSeen(pending, sdkChange({ contextTier: "default", reasoningEffort: "high" }));
    assert.equal(pending, null);
  });

  test("a queued switch keeps only the model, effort and tier: the switch sent again at the idle carries no compaction decision", () => {
    const decided = { method: "model.switchTo", params: { modelId: "gpt-5-mini", contextTier: "default", reasoningEffort: "low", requireAvailable: true, compactionDecision: "compact" } };
    const pending = pendingAfter(null, decided, { status: "applied", deferred: true });
    assert.deepEqual(pending, { params: { modelId: "gpt-5-mini", contextTier: "default", reasoningEffort: "low" }, count: 1 });
    assert.equal("compactionDecision" in pending.params, false, "a decision answers one question of Copilot's; a resend asks none");
  });

  test("review sequence: effort high, then model B: the queued effort goes with B when B lists it", () => {
    let pending = pendingAfter(null, setCall("reasoning_effort", "high", live), { deferred: true });
    const haiku = MODELS[2].supportedReasoningEfforts; // none, low, medium, high
    assert.deepEqual(setCall("model", "claude-haiku-5.5", { ...live, pending, targetEfforts: haiku }).params, { modelId: "claude-haiku-5.5", reasoningEffort: "high", contextTier: "long_context", requireAvailable: true });
    // the target lacks it, or its list is not given: no effort, as before
    assert.deepEqual(setCall("model", "claude-haiku-5.5", { ...live, pending, targetEfforts: ["low"] }).params, { modelId: "claude-haiku-5.5", contextTier: "long_context", requireAvailable: true });
    assert.deepEqual(setCall("model", "claude-haiku-5.5", { ...live, pending }).params, { modelId: "claude-haiku-5.5", contextTier: "long_context", requireAvailable: true });
    // no queued effort: none named, whatever the target lists
    assert.equal(setCall("model", "claude-haiku-5.5", { ...live, targetEfforts: haiku }).params.reasoningEffort, undefined);
    const call = setCall("model", "claude-haiku-5.5", { ...live, pending, targetEfforts: haiku });
    pending = pendingAfter(pending, call, { deferred: true });
    assert.deepEqual(pending, { params: { modelId: "claude-haiku-5.5", reasoningEffort: "high", contextTier: "long_context" }, count: 2 });
  });

  test("a switch to another model that names no effort drops a queued one; the tier call goes to the queued model", () => {
    const withEffort = { params: { modelId: "gpt-6-luna", contextTier: "long_context", reasoningEffort: "xhigh" }, count: 1 };
    const pending = pendingAfter(withEffort, { method: "model.switchTo", params: { modelId: "claude-haiku-5.5", contextTier: "long_context" } }, { deferred: true });
    assert.deepEqual(pending, { params: { modelId: "claude-haiku-5.5", contextTier: "long_context" }, count: 2 });
    assert.deepEqual(tierCall("default", { ...live, pending }).params, { modelId: "claude-haiku-5.5", contextTier: "default", requireAvailable: true });
    assert.equal(setCall("reasoning_effort", "high", { ...live, pending }).params.modelId, "claude-haiku-5.5");
  });

  test("review sequence: a pending that never drained ends with the next answer that is not deferred", () => {
    let pending = { params: { modelId: "claude-haiku-5.5", contextTier: "long_context" }, count: 1 };
    const call = setCall("model", "mai-code-2", { modelId: "gpt-6-luna", tier: "long_context", pending });
    pending = pendingAfter(pending, call, { status: "applied", deferred: false, modelState: { modelId: "mai-code-2", contextTier: "long_context" } });
    assert.equal(pending, null);
    assert.equal(setCall("reasoning_effort", "high", { modelId: "mai-code-2", tier: "long_context", pending }).params.modelId, "mai-code-2");
    assert.equal(tierCall("default", { modelId: "mai-code-2", effort: "low", pending }).params.modelId, "mai-code-2");
    // not applied, a confirmation, an answer without deferred: all end it too
    const p = { params: { modelId: "x" }, count: 1 };
    for (const result of [{ status: "failed" }, { status: "confirmation_required", confirmation: { targetModelDisplayName: "X", currentTokens: 1, targetLimit: 1 } }, {}, undefined]) {
      assert.equal(pendingAfter(p, call, result), null, JSON.stringify(result));
    }
  });

  test("the measured drain events are the app's own: no tier event, and liveTier follows them in order", () => {
    assert.equal(tierEvent(drain1, "long_context"), null);
    assert.equal(tierEvent(drain2, "default"), null);
    const after1 = observe({ modelId: "gpt-6-luna", liveTier: "long_context" }, drain1);
    assert.equal(after1.liveTier, "default");
    assert.equal(observe(after1, drain2).liveTier, "long_context");
  });

  test("pendingAfter: another call leaves it; a deferred switch without a model is nothing to wait for", () => {
    const call = { method: "model.switchTo", params: { modelId: "gpt-6-luna", contextTier: "default", requireAvailable: true } };
    assert.equal(pendingAfter(null, call, applied), null);
    const p = { params: { modelId: "x", contextTier: "default" }, count: 1 };
    assert.equal(pendingAfter(p, { method: "mode.set", params: { mode: "plan" } }, { deferred: true }), p);
    assert.equal(pendingAfter(p, { method: "model.switchAutoTier", params: { modelId: "y" } }, { deferred: true }), p, "another method");
    assert.equal(pendingAfter(undefined, { refused: "no" }, { deferred: true }), null);
    assert.equal(pendingAfter(null, { method: "model.switchTo", params: {} }, { deferred: true }), null);
    assert.equal(pendingAfter(p, { method: "model.switchTo", params: {} }, { deferred: true }).count, 2, "merged over the queued model");
  });

  test("pendingSeen: counts root, live sdk changes; nothing else counts", () => {
    const p = { params: { modelId: "gpt-6-luna", contextTier: "long_context" }, count: 2 };
    assert.deepEqual(pendingSeen(p, sdkChange()), { params: p.params, count: 1 });
    assert.equal(pendingSeen({ ...p, count: 1 }, sdkChange({ newModel: "anything" })), null, "no field is compared");
    const other = { type: "session.mode_changed", data: { source: "sdk", newMode: "plan" } }; // another event that says "sdk"
    for (const e of [sdkChange({ source: "startup" }), { ...sdkChange(), agentId: "a" }, { ...sdkChange(), checkpoint: true }, { type: "assistant.idle", data: {} }, other, undefined]) {
      assert.equal(pendingSeen(p, e), p, JSON.stringify(e));
    }
    assert.equal(pendingSeen(null, sdkChange()), null);
    assert.equal(pendingSeen({ params: {}, count: 2 }, sdkChange()), null, "no model: nothing pending");
    assert.equal(pendingSeen({ params: p.params }, sdkChange()), null, "no count: one");
  });

  test("a rebuild while a switch is pending shows the queued model and effort", () => {
    const pending = { params: { modelId: "gpt-6-luna", reasoningEffort: "high", contextTier: "long_context" }, count: 1 };
    const options = buildConfigOptions(base({ pending }));
    assert.equal(byId(options, "model").currentValue, "gpt-6-luna");
    const effort = byId(options, "reasoning_effort");
    assert.deepEqual(values(effort), ["low", "medium", "high", "xhigh"], "the coming model's efforts");
    assert.equal(effort.currentValue, "high");
    // no queued effort: the runtime carries the live effort over (spec6.log H), when the coming model lists it
    const noEffort = buildConfigOptions(base({ pending: { params: { modelId: "gpt-6-luna" }, count: 1 } }));
    assert.equal(byId(noEffort, "reasoning_effort").currentValue, "low");
    // the live effort ("none") is not one of the coming model's: its default
    const current = { modelId: "claude-haiku-5.5", reasoningEffort: "none", contextTier: "default" };
    const unlisted = buildConfigOptions(base({ current, pending: { params: { modelId: "gpt-6-luna" }, count: 1 } }));
    assert.equal(byId(unlisted, "reasoning_effort").currentValue, "medium");
    // only a tier is queued (the same model): the live effort stays
    const tierOnly = buildConfigOptions(base({ pending: { params: { modelId: "claude-haiku-5.5", contextTier: "long_context" }, count: 1 } }));
    assert.equal(byId(tierOnly, "reasoning_effort").currentValue, "low");
    // without pending nothing changes
    assert.equal(byId(buildConfigOptions(base({ pending: null })), "model").currentValue, "claude-haiku-5.5");
    assert.equal(byId(buildConfigOptions(base({ pending: { params: {}, count: 1 } })), "reasoning_effort").currentValue, "low");
  });
});

describe("what a set's answer means", () => {
  const confirmation = { targetModelDisplayName: "GPT-6 Luna", currentTokens: 300000, targetLimit: 200000 };

  test("switchTo: applied, deferred, confirmation required, another status", () => {
    // ModelSwitchToResult as seen: { status: "applied", modelState }
    assert.deepEqual(outcomeOf("model", { status: "applied", modelId: "gpt-6-luna", modelState: { modelId: "gpt-6-luna" } }), { status: "applied" });
    assert.deepEqual(outcomeOf("model", { status: "applied", warning: "This model is in preview." }), { status: "applied", notice: "This model is in preview." });
    assert.deepEqual(outcomeOf("model", { deferred: true, queueId: "q1" }), { status: "deferred" });
    // the window's own line covers the model; no notice from here
    assert.deepEqual(outcomeOf("model", { status: "confirmation_required", confirmation }), { status: "not_applied" });
    assert.deepEqual(outcomeOf("model", { status: "failed", message: "Model not available" }), { status: "not_applied" });
    // the effort and the tier have no such line: a notice
    assert.deepEqual(outcomeOf("reasoning_effort", { status: "confirmation_required", confirmation }), {
      status: "not_applied",
      notice: "Reasoning effort was not changed: Copilot asks for a confirmation that this window cannot show yet.",
    });
    assert.deepEqual(outcomeOf("context_tier", { status: "failed", message: "This model has no long context tier." }), {
      status: "not_applied",
      notice: "The context window was not changed: This model has no long context tier.",
    });
    // an answer without a status: the call succeeded, the rebuild shows the truth
    assert.deepEqual(outcomeOf("model", {}), { status: "applied" });
    assert.deepEqual(outcomeOf("model", undefined), { status: "applied" });
  });

  test("switchTo cancelled (a model the session's catalog does not have, or no catalog yet): refused with words for the window", () => {
    // [run] CLI 1.0.119: no message; the answer's modelId is the model that still runs, so the words name the requested one
    const cancelled = { status: "cancelled", deferred: false, modelId: "claude-haiku-5.5", modelState: { modelId: "claude-haiku-5.5" } };
    const refused = "gpt-6-luna is not available to this session (Copilot cancelled the switch).";
    assert.deepEqual(outcomeOf("model", cancelled, { modelId: "gpt-6-luna", requireAvailable: true }), { status: "not_applied", refused });
    assert.deepEqual(outcomeOf("reasoning_effort", cancelled, { modelId: "gpt-6-luna", reasoningEffort: "high" }), { status: "not_applied", refused });
    assert.deepEqual(outcomeOf("context_tier", { status: "cancelled", deferred: false, modelState: {} }, { modelId: "gpt-6-luna" }), { status: "not_applied", refused });
    // Copilot's own words win; without the parameters the words still read
    assert.deepEqual(outcomeOf("model", { status: "cancelled", message: "Not today." }), { status: "not_applied", refused: "Not today." });
    assert.deepEqual(outcomeOf("model", { status: "cancelled" }), { status: "not_applied", refused: "The model is not available to this session (Copilot cancelled the switch)." });
    assert.equal(cancelledText("m-b"), "m-b is not available to this session (Copilot cancelled the switch).");
    // other options know no cancelled switch
    assert.deepEqual(outcomeOf("mode", { status: "cancelled", modeApplied: true }), { status: "applied" });
  });

  test("the status decides: a confirmation object with another status, and the status without the object", () => {
    assert.deepEqual(outcomeOf("context_tier", { status: "applied", confirmation }), { status: "applied" });
    assert.deepEqual(outcomeOf("context_tier", { status: "confirmation_required" }), {
      status: "not_applied",
      notice: "The context window was not changed: Copilot asks for a confirmation that this window cannot show yet.",
    });
    // no status at all: the object is the only sign
    assert.equal(outcomeOf("context_tier", { confirmation }).status, "not_applied");
    assert.equal(outcomeOf("mode", { confirmation }).status, "not_applied");
    assert.deepEqual(outcomeOf("mode", { status: "applied", modelChanged: true, confirmation }), { status: "applied" });
  });

  test("deprecation warnings and a persistence error go to the notice", () => {
    assert.deepEqual(outcomeOf("model", { status: "applied", warning: "Preview.", deprecationWarnings: ["Model X retires on 2027-01-01."], persistenceError: "disk full" }), {
      status: "applied",
      notice: "Preview. Model X retires on 2027-01-01. Copilot could not save the change: disk full",
    });
    assert.deepEqual(outcomeOf("model", { status: "applied", deprecationWarnings: [] }), { status: "applied" });
    assert.deepEqual(outcomeOf("model", { status: "applied", deprecationWarnings: "not a list" }), { status: "applied" });
    assert.deepEqual(outcomeOf("mode", { status: "applied", modelChanged: true, deprecationWarnings: ["Old."] }), { status: "applied", notice: "Old." });
    assert.deepEqual(outcomeOf("reasoning_effort", { deferred: true, deprecationWarnings: ["Old."] }), { status: "deferred", notice: "Old." });
  });

  test("mode.set: applied, a confirmation, not applied", () => {
    assert.deepEqual(outcomeOf("mode", { status: "applied", modelChanged: false }), { status: "applied" });
    assert.deepEqual(outcomeOf("mode", { status: "confirmation_required", modelChanged: false, confirmation: { targetModelDisplayName: "X", currentTokens: 1, targetLimit: 1 } }), {
      status: "not_applied",
      notice: "Mode was not changed: Copilot asks for a confirmation that this window cannot show yet.",
    });
    assert.deepEqual(outcomeOf("mode", { status: "unchanged", modelChanged: false, modeApplied: false }), { status: "not_applied", notice: "Mode was not changed: unchanged" });
    // measured (V8): unchanged with modeApplied true is applied
    assert.deepEqual(outcomeOf("mode", { status: "unchanged", modelChanged: false, modeApplied: true }), { status: "applied" });
  });

  test("permissions.setMode: the mode Copilot reports", () => {
    assert.deepEqual(outcomeOf("allow_all", { success: true, mode: "allow-all" }), { status: "applied", value: "on" });
    assert.deepEqual(outcomeOf("allow_all", { success: false, mode: "manual" }), { status: "not_applied", notice: "The permission setting was not changed: Copilot kept the setting.", value: "off" });
  });

  test("agent and unknown ids are applied", () => {
    assert.deepEqual(outcomeOf("agent", { agent: AGENTS[0] }), { status: "applied" });
    assert.deepEqual(outcomeOf("agent", undefined), { status: "applied" });
    assert.deepEqual(outcomeOf("whatever", null), { status: "applied" });
  });

  test("withCurrentValue shows a deferred switch at once", () => {
    const options = buildConfigOptions(base());
    const shown = withCurrentValue(options, "model", "gpt-6-luna");
    assert.equal(byId(shown, "model").currentValue, "gpt-6-luna");
    assert.equal(byId(options, "model").currentValue, "claude-haiku-5.5", "the input is not changed");
    assert.equal(byId(withCurrentValue(options, "model", "mystery-9"), "model").options.at(-1).value, "mystery-9");
    assert.deepEqual(withCurrentValue(null, "model", "x"), []);
  });
});

describe("a model switch Copilot asks to confirm (task 4.1)", () => {
  // [run] CLI 1.0.117, the probe's model-overflow on the company account: 136k tokens into a 128k model
  const asked = { status: "confirmation_required", modelId: "gpt-5-mini", confirmation: { targetModelDisplayName: "GPT-5 mini", currentTokens: 136000, targetLimit: 128000 } };

  test("confirmationOf: the question's figures; the long context window only when it holds the conversation", () => {
    assert.deepEqual(confirmationOf(asked), { name: "GPT-5 mini", currentTokens: 136000, targetLimit: 128000, longContextLimit: null });
    const offered = { ...asked, confirmation: { ...asked.confirmation, longContextLimit: 1000000 } };
    assert.equal(confirmationOf(offered).longContextLimit, 1000000);
    assert.equal(confirmationOf({ ...asked, confirmation: { ...asked.confirmation, longContextLimit: 100000 } }).longContextLimit, null, "one it does not fit is no offer");
    // what is not a positive number is null; the status decides, as in outcomeOf
    assert.deepEqual(confirmationOf({ status: "confirmation_required", confirmation: { targetModelDisplayName: "", currentTokens: "136000", targetLimit: -1, longContextLimit: 0 } }), {
      name: null,
      currentTokens: null,
      targetLimit: null,
      longContextLimit: null,
    });
    assert.deepEqual(confirmationOf({ status: "confirmation_required" }), { name: null, currentTokens: null, targetLimit: null, longContextLimit: null });
    assert.equal(confirmationOf({ confirmation: asked.confirmation }).currentTokens, 136000, "no status: the object is the sign");
    for (const other of [{ status: "applied", confirmation: asked.confirmation }, { status: "cancelled" }, null, undefined, "x"]) assert.equal(confirmationOf(other), null);
  });

  test("tokensText and overflowText: the meter's figures, a figure Copilot did not give left out", () => {
    assert.deepEqual([999, 22899, 128000, 136000, 200000, 1000000, 1250000].map(tokensText), ["999", "22.9k", "128k", "136k", "200k", "1M", "1.25M"]);
    assert.equal(overflowText(confirmationOf(asked), "GPT-5 mini"), "the conversation (136k tokens) is larger than GPT-5 mini's context window (128k)");
    assert.equal(overflowText({}, "GPT-5 mini"), "the conversation is larger than GPT-5 mini's context window");
  });

  test("decisionCall: cancel and compact are the two decision values; long context is the switch again with the tier", () => {
    const state = { modelId: "claude-sonnet-5", tier: "default", pending: null, targetEfforts: ["low", "medium"] };
    assert.deepEqual(DECISIONS, ["compact", "long_context", "cancel"]);
    assert.deepEqual(decisionCall("cancel", "gpt-5-mini", state), { method: "model.switchTo", params: { modelId: "gpt-5-mini", compactionDecision: "cancel", requireAvailable: true } });
    assert.deepEqual(decisionCall("compact", "gpt-5-mini", state), {
      method: "model.switchTo",
      params: { modelId: "gpt-5-mini", contextTier: "default", requireAvailable: true, compactionDecision: "compact" },
    });
    // a queued effort the target has is named, as for any switch (setCall)
    const queued = { ...state, pending: { params: { modelId: "claude-sonnet-5", reasoningEffort: "low" }, count: 1 } };
    assert.equal(decisionCall("compact", "gpt-5-mini", queued).params.reasoningEffort, "low");
    const long = decisionCall("long_context", "gpt-5-mini", state);
    assert.deepEqual(long, { method: "model.switchTo", params: { modelId: "gpt-5-mini", contextTier: "long_context", requireAvailable: true } });
    assert.equal("compactionDecision" in long.params, false, "long_context is no decision value ([run])");
    assert.deepEqual(decisionCall("later", "gpt-5-mini", state), { refused: "Unknown answer to a model switch: later" });
    assert.deepEqual(decisionCall("compact", DEFAULT_MODEL, state), { unchanged: true }, "Default is no model");
  });
});

describe("liveTier and the tier event (section 4.5)", () => {
  test("models: start with a null tier is default; a tier change sets it; an effort change keeps it", () => {
    const events = load("models").filter((e) => ["session.start", "session.model_change"].includes(e.type));
    const tiers = [];
    events.reduce((t, e) => {
      const next = observe(t, e);
      tiers.push(next.liveTier);
      return next;
    }, {});
    assert.deepEqual(tiers, ["default", "long_context", "default", "default"]);
    assert.equal(Object.hasOwn(events[3].data, "contextTier"), false, "the effort change has no tier key");
    // and keeps long_context as well: a change without the key is not a snapshot
    assert.equal(observe({ liveTier: "long_context" }, events[3]).liveTier, "long_context");
  });

  test("snapshots: getCurrent, a start or a resume without the tier key is the default window", () => {
    assert.equal(observe({}, { type: "assistant.idle", data: {} }).liveTier, null, "nothing reported");
    assert.equal(observeCurrent({}, { modelId: "x", contextTier: "long_context" }).liveTier, "long_context");
    // measured, spec2.log: after a model-only switch and a plain resume the key is gone, the limit is 272000
    assert.equal(observeCurrent({ liveTier: "long_context" }, { modelId: "gpt-6-luna", reasoningEffort: "none" }).liveTier, "default");
    assert.equal(observeCurrent({ liveTier: "long_context" }, {}).liveTier, "default");
    assert.equal(observeCurrent({ liveTier: "default" }, undefined).liveTier, "default", "nothing read");
    assert.equal(observe({ liveTier: "long_context" }, { type: "session.resume", data: { selectedModel: "gpt-6-luna" } }).liveTier, "default");
    assert.equal(observe({ liveTier: "long_context" }, { type: "session.start", data: { contextTier: null } }).liveTier, "default");
    // a start without the key at all (every other start here has contextTier: null)
    assert.equal(observe({ liveTier: "long_context" }, { type: "session.start", data: { selectedModel: "gpt-6-luna" } }).liveTier, "default");
    // a value that is not a tier changes nothing
    assert.equal(observe({ liveTier: "default" }, { type: "session.model_change", data: { newModel: "x", contextTier: "huge" } }).liveTier, "default");
    assert.equal(observeCurrent({ liveTier: "long_context" }, { contextTier: "huge" }).liveTier, "long_context");
  });

  test("a session created without a model, with long_context (measured, spec6.log G)", () => {
    const start = { type: "session.start", id: "s", data: { contextTier: "long_context" } };
    const startup = { type: "session.model_change", id: "m", data: { previousModel: null, newModel: "claude-sonnet-5.5", previousReasoningEffort: null, reasoningEffort: null, source: "startup", contextTier: "long_context" } };
    const resume = { type: "session.resume", id: "r", data: { selectedModel: "claude-sonnet-5.5", contextTier: "long_context" } };
    let t = observe({}, start);
    assert.deepEqual(t, { modelId: null, liveTier: "long_context", mode: null });
    t = observe(t, startup);
    assert.deepEqual(t, { modelId: "claude-sonnet-5.5", liveTier: "long_context", mode: null });
    assert.equal(tierEvent(startup, "default"), null, "the start-up is not Copilot's own change");
    assert.deepEqual(observe(t, resume), { modelId: "claude-sonnet-5.5", liveTier: "long_context", mode: null });
    // a startup change of a session created without a tier (the fixtures) has null: the default
    assert.equal(observe({ liveTier: "long_context" }, { ...startup, data: { ...startup.data, contextTier: null } }).liveTier, "default");
  });

  test("a sub-agent's event and a checkpoint record do not count", () => {
    const sub = { type: "session.model_change", agentId: "a", data: { previousModel: "x", newModel: "x", contextTier: "long_context" } };
    assert.equal(observe({ liveTier: "default" }, sub).liveTier, "default");
    const replayed = { type: "session.model_change", checkpoint: true, data: { previousModel: "x", newModel: "y", contextTier: "long_context", source: "model_picker" } };
    assert.deepEqual(observe({ modelId: "x", liveTier: "default" }, replayed), { modelId: "x", liveTier: "default", mode: null });
    assert.equal(tierEvent({ ...replayed, data: { ...replayed.data, newModel: "x" } }, "default"), null);
    assert.equal(tierEvent({ ...replayed, checkpoint: false, data: { ...replayed.data, newModel: "x" } }, "default"), "long_context");
  });

  test("session.resume and session.model_deselected are tracked", () => {
    assert.equal(observe({ modelId: "a" }, { type: "session.resume", data: { selectedModel: "b", contextTier: "default" } }).modelId, "b");
    const deselected = { type: "session.model_deselected", id: "d", data: { previousModel: "b", reason: "provider_withdrawn" } };
    const t = observe({ modelId: "b", liveTier: "long_context", mode: "plan" }, deselected);
    assert.deepEqual(t, { modelId: null, liveTier: "long_context", mode: "plan" });
    assert.equal(currentModelId(undefined, t), DEFAULT_MODEL, "the next getCurrent() decides");
    assert.equal(observe({ modelId: "b" }, { ...deselected, agentId: "a" }).modelId, "b");
  });

  test("the fixtures' changes are the app's own (sdk) or the start-up: no tier event", () => {
    for (const name of ["models", "plan-mode", "agent-discovered"]) {
      for (const e of load(name)) {
        assert.equal(tierEvent(e, "default"), null, `${name} ${e.id}`);
        assert.equal(tierEvent(e, "long_context"), null, `${name} ${e.id}`);
      }
    }
  });

  test("a tier change Copilot made by itself on the same model (hand-written model_change)", () => {
    const change = (data) => ({ type: "session.model_change", id: "e1", data: { previousModel: "gpt-6-luna", newModel: "gpt-6-luna", source: "model_picker", ...data } });
    assert.equal(tierEvent(change({ contextTier: "long_context" }), "default"), "long_context");
    assert.equal(tierEvent(change({ contextTier: "default" }), "long_context"), "default");
    // already the effective tier
    assert.equal(tierEvent(change({ contextTier: "long_context" }), "long_context"), null);
    // the app's own switch, the start-up
    assert.equal(tierEvent(change({ contextTier: "long_context", source: "sdk" }), "default"), null);
    assert.equal(tierEvent(change({ contextTier: "long_context", source: "startup" }), "default"), null);
    // a change of the model, no key, a null, a sub-agent
    assert.equal(tierEvent(change({ contextTier: "long_context", previousModel: "claude-haiku-5.5" }), "default"), null);
    assert.equal(tierEvent(change({}), "default"), null);
    assert.equal(tierEvent(change({ contextTier: null }), "long_context"), null);
    assert.equal(tierEvent({ ...change({ contextTier: "long_context" }), agentId: "a" }), null);
    assert.equal(tierEvent(null, "default"), null);
  });
});
