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
  DEFAULT_MODEL,
  buildConfigOptions,
  currentModelId,
  observe,
  observeCurrent,
  outcomeOf,
  setCall,
  tierCall,
  tierEvent,
  withCurrentValue,
} from "../backend/sdk-config.mjs";
import { CONTEXT_OPTION_ID, nativeContextOption, withContextOption } from "../context-tier.mjs";
import { findModelOption, resolveConfig } from "../delegation.mjs";
import { readCacheExpiry } from "../usage.mjs";

const require = createRequire(import.meta.url);
const SlashCommands = require("../renderer/commands.js");

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const load = (name) =>
  fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const replay = (events, from = {}) => events.reduce(observe, from);

// client.listModels(): Model of rpc.d.ts (capabilities is required there)
const caps = { supports: { vision: true, reasoningEffort: true }, limits: { max_context_window_tokens: 200000, supported_media_types: [], max_prompt_images: 1, max_prompt_image_size: 3145728 } };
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
  test("ACP's order, ids, names and categories, every one a select", () => {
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
    assert.ok(values(model).includes("grok-off"));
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
    assert.equal(nativeContextOption(options), null);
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

  test("usage: the Default value \"\" reads like auto (section 6)", { todo: "usage.mjs and the keeper know undefined, null and auto, not the \"\" value yet" }, async () => {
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
  test("model: switchTo with the session's tier and requireAvailable", () => {
    assert.deepEqual(setCall("model", "gpt-6-luna", { modelId: "claude-haiku-5.5", tier: "long_context" }), {
      method: "model.switchTo",
      params: { modelId: "gpt-6-luna", contextTier: "long_context", requireAvailable: true },
    });
    assert.deepEqual(setCall("model", "gpt-6-luna", { modelId: DEFAULT_MODEL, tier: "default" }).params, { modelId: "gpt-6-luna", contextTier: "default", requireAvailable: true });
    // no valid tier known: the switch goes without one
    assert.deepEqual(setCall("model", "gpt-6-luna", {}).params, { modelId: "gpt-6-luna", requireAvailable: true });
    // an unknown model goes to Copilot, which refuses it (requireAvailable)
    assert.deepEqual(setCall("model", "mystery-9", { tier: "default" }).params, { modelId: "mystery-9", contextTier: "default", requireAvailable: true });
    // "Default" is not a model
    assert.deepEqual(setCall("model", "", {}), { unchanged: true });
  });

  test("reasoning effort: switchTo on the current model with the effort only", () => {
    assert.deepEqual(setCall("reasoning_effort", "high", { modelId: "claude-haiku-5.5", tier: "long_context" }), {
      method: "model.switchTo",
      params: { modelId: "claude-haiku-5.5", reasoningEffort: "high", requireAvailable: true },
    });
    assert.ok(setCall("reasoning_effort", "high", { modelId: DEFAULT_MODEL }).refused);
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

  test("context tier: switchTo on the current model, a reopen while the model is unknown", () => {
    assert.deepEqual(tierCall("long_context", "claude-haiku-5.5"), { method: "model.switchTo", params: { modelId: "claude-haiku-5.5", contextTier: "long_context", requireAvailable: true } });
    assert.deepEqual(tierCall("default", DEFAULT_MODEL), { reopen: true });
    assert.deepEqual(tierCall("default", undefined), { reopen: true });
    assert.match(tierCall("inherit", "auto").refused, /Unknown context window/);
  });
});

describe("what a set's answer means", () => {
  test("switchTo: applied, deferred, confirmation required, another status", () => {
    // ModelSwitchToResult as seen: { status: "applied", modelState }
    assert.deepEqual(outcomeOf("model", { status: "applied", modelId: "gpt-6-luna", modelState: { modelId: "gpt-6-luna" } }), { status: "applied" });
    assert.deepEqual(outcomeOf("model", { status: "applied", warning: "This model is in preview." }), { status: "applied", notice: "This model is in preview." });
    assert.deepEqual(outcomeOf("model", { deferred: true, queueId: "q1" }), { status: "deferred" });
    // the window's own line covers the model; no notice from here
    assert.deepEqual(outcomeOf("model", { status: "confirmation_required", confirmation: { targetModelDisplayName: "GPT-6 Luna", currentTokens: 300000, targetLimit: 200000 } }), { status: "not_applied" });
    assert.deepEqual(outcomeOf("model", { status: "failed", message: "Model not available" }), { status: "not_applied" });
    // the effort and the tier have no such line: a notice
    assert.deepEqual(outcomeOf("reasoning_effort", { status: "confirmation_required", confirmation: {} }), {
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

  test("mode.set: applied, a confirmation, not applied", () => {
    assert.deepEqual(outcomeOf("mode", { status: "applied", modelChanged: false }), { status: "applied" });
    assert.deepEqual(outcomeOf("mode", { status: "confirmation_required", modelChanged: false, confirmation: { targetModelDisplayName: "X", currentTokens: 1, targetLimit: 1 } }), {
      status: "not_applied",
      notice: "Mode was not changed: Copilot asks for a confirmation that this window cannot show yet.",
    });
    assert.deepEqual(outcomeOf("mode", { status: "unchanged", modelChanged: false, modeApplied: false }), { status: "not_applied", notice: "Mode was not changed: unchanged" });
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
  });

  test("nothing reported is null; getCurrent's tier counts; a sub-agent's event does not", () => {
    assert.equal(observe({}, { type: "assistant.idle", data: {} }).liveTier, null);
    assert.equal(observeCurrent({}, { modelId: "x", contextTier: "long_context" }).liveTier, "long_context");
    assert.equal(observeCurrent({ liveTier: "long_context" }, { modelId: "x" }).liveTier, "long_context");
    assert.equal(observeCurrent({ liveTier: "default" }, undefined).liveTier, "default");
    const sub = { type: "session.model_change", agentId: "a", data: { previousModel: "x", newModel: "x", contextTier: "long_context" } };
    assert.equal(observe({ liveTier: "default" }, sub).liveTier, "default");
    // a value that is not a tier changes nothing
    assert.equal(observe({ liveTier: "default" }, { type: "session.model_change", data: { newModel: "x", contextTier: "huge" } }).liveTier, "default");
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
