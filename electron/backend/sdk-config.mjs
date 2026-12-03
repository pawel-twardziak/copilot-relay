// The header's config options on the SDK path (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 6,
// and the context tier rules of 4.5). Pure: the backend reads the RPCs (client.listModels, model.getCurrent,
// mode.get, agent.list, agent.getCurrent, permissions.getMode, permissions.getCapabilities) and the root session
// events, and this module builds the array ACP used to send, in ACP's shape, so main, the keeper and the window
// read it as they do today. The other way round it says which SDK call a select change becomes and what its
// answer means. Nothing here throws on a value, a model or an option it does not know.
import { normalizeTier } from "../context-tier.mjs";

/** The Model select's value while the session's model is not known yet (a new session before its first turn).
 *  The keeper and usage.mjs are meant to read it like "auto": any model (section 6). */
export const DEFAULT_MODEL = "";

const MODES = [
  ["interactive", "Agent"],
  ["plan", "Plan"],
  ["autopilot", "Autopilot"],
];
// ACP's values of the Permissions select and the SDK's permission modes they stand for
const PERMISSIONS = [
  ["off", "Manual", "manual"],
  ["auto", "Assisted", "assisted"],
  ["on", "Allow All", "allow-all"],
];
const PICKER = { lightweight: "Lightweight", versatile: "Versatile", powerful: "Powerful" };
const PRICE = { low: "Low", medium: "Medium", high: "High", very_high: "Very high" };

const ROOT_STATE = new Set(["session.start", "session.resume", "session.model_change", "session.model_deselected", "session.mode_changed"]);
// events that say what the whole state is (a missing tier is the default window), as against a model_change, which
// says what changed (a missing tier is an unchanged one)
const SNAPSHOT = new Set(["session.start", "session.resume"]);
const isString = (v) => typeof v === "string";

/** What the backend learns from root session events: { modelId, liveTier, mode }. Live events only: a record with
 *  `checkpoint: true` belongs to a replay checkpoint, not to the history, and is skipped. A start or resume names
 *  the model it began with, a model change the new one; whichever came last wins. A deselect (the host withdrew the
 *  model) clears it: the next getCurrent() says what runs. A sub-agent has its own model_change (section 3.4), so
 *  events with an agentId are not the session's.
 *  The tier: session.start and session.resume are snapshots (no key or null: the default window); a model_change
 *  without the key keeps the tier (an effort-only change), with null it is the default (a `startup` change of a
 *  session created without a tier), with a tier that tier (a `startup` change carries the tier the session was
 *  created with: spec6.log). */
export function observe(tracked, event) {
  const t = { modelId: null, liveTier: null, mode: null, ...tracked };
  if (!event || event.agentId || event.checkpoint === true || !ROOT_STATE.has(event.type)) return t;
  const d = event.data ?? {};
  if (event.type === "session.mode_changed") return isString(d.newMode) ? { ...t, mode: d.newMode } : t;
  if (event.type === "session.model_deselected") return { ...t, modelId: null };
  const model = event.type === "session.model_change" ? d.newModel : d.selectedModel;
  if (isString(model) && model) t.modelId = model;
  t.liveTier = SNAPSHOT.has(event.type) ? tierOfSnapshot(t.liveTier, d) : tierOfChange(t.liveTier, d);
  return t;
}

/** liveTier and the model after `model.getCurrent()`. A snapshot: an object without `contextTier` means the default
 *  window (spec2.log: after a model-only switch and after a plain resume the key is gone and the limit is the
 *  default one). Nothing read (not an object) changes nothing. */
export function observeCurrent(tracked, current) {
  const t = { modelId: null, liveTier: null, mode: null, ...tracked };
  if (!current || typeof current !== "object") return t;
  if (isString(current.modelId) && current.modelId) t.modelId = current.modelId;
  t.liveTier = tierOfSnapshot(t.liveTier, current);
  return t;
}

/** observeCurrent for a switchTo's (or mode.set's) result: its `modelState`, unless the switch was deferred. A
 *  deferred result's modelState is the state BEFORE the switch (spec6b.log), so it is not read. */
export function observeResult(tracked, result) {
  if (!result || typeof result !== "object" || result.deferred === true) return observeCurrent(tracked, undefined);
  return observeCurrent(tracked, result.modelState);
}

/** The tier of a snapshot: its tier, the default window when the key is missing or null; a value that is not a
 *  tier changes nothing. */
function tierOfSnapshot(before, data) {
  if (data.contextTier == null) return "default";
  return normalizeTier(data.contextTier) ?? before;
}

/** The tier after a change: the tier known before when the key is missing (an effort change has none). */
function tierOfChange(before, data) {
  if (!Object.hasOwn(data, "contextTier")) return before;
  return tierOfSnapshot(before, data);
}

/** The session's current model id, or DEFAULT_MODEL while nothing named it: getCurrent() first, then the events. */
export function currentModelId(current, tracked) {
  if (isString(current?.modelId) && current.modelId) return current.modelId;
  if (isString(tracked?.modelId) && tracked.modelId) return tracked.modelId;
  return DEFAULT_MODEL;
}

/**
 * The config options in ACP's order and shape: mode, model, reasoning_effort, agent, allow_all.
 * @param {{ models?: object[], current?: object, tracked?: object, mode?: string | null, agents?: object[],
 *           agent?: object | null, permissionMode?: string | null, permissionCapabilities?: object | null }} s
 *   `models`: client.listModels(); `current`: model.getCurrent(); `tracked`: what `observe` learned; `mode`:
 *   mode.get() (else the tracked mode); `agents`: agent.list({ includeBuiltInAgents: false }).agents; `agent`:
 *   agent.getCurrent().agent; `permissionMode`: permissions.getMode().mode; `permissionCapabilities`:
 *   permissions.getCapabilities(). An option whose current value was not read (null or undefined) is left out,
 *   except the model, which shows "Default" until it is known.
 */
export function buildConfigOptions(s = {}) {
  const out = [];
  const mode = s.mode ?? s.tracked?.mode;
  if (isString(mode)) out.push(select("mode", "Mode", "mode", mode, MODES.map(([value, name]) => ({ value, name }))));

  const all = (Array.isArray(s.models) ? s.models : []).filter((m) => isString(m?.id));
  const modelId = currentModelId(s.current, s.tracked);
  const model = all.find((m) => m.id === modelId);
  // a model whose policy is not enabled is left out, unless the session runs on it: the select shows the truth
  const modelValues = all.filter((m) => enabled(m) || m === model).map(modelEntry);
  if (modelId === DEFAULT_MODEL) modelValues.unshift({ value: DEFAULT_MODEL, name: "Default" });
  out.push(select("model", "Model", "model", modelId, modelValues));

  const efforts = (Array.isArray(model?.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []).filter(isString);
  if (efforts.length) {
    const effort = s.current?.reasoningEffort ?? model.defaultReasoningEffort ?? efforts[0];
    out.push(select("reasoning_effort", "Reasoning Effort", "thought_level", effort, efforts.map((e) => ({ value: e, name: e }))));
  }

  const agents = (Array.isArray(s.agents) ? s.agents : []).filter((a) => isString(a?.name) && a.name);
  // a selected agent counts too: the list may come back empty (it was read before the agent's file was found)
  if (agents.length || (isString(s.agent?.name) && s.agent.name)) {
    const values = [
      { value: "", name: "Copilot", description: "Default Copilot agent" },
      ...agents.map((a) => ({ value: a.name, name: a.displayName || a.name, ...(isString(a.description) && a.description ? { description: a.description } : {}) })),
    ];
    const current = isString(s.agent?.name) ? s.agent.name : "";
    if (current && !agents.some((a) => a.name === current)) values.push({ value: current, name: s.agent.displayName || current });
    out.push(select("agent", "Agent", "_agent", current, values));
  }

  if (isString(s.permissionMode)) {
    const value = permissionValue(s.permissionMode);
    // Assisted only where Copilot offers it, as ACP's list did; a session already in it keeps the entry
    const assisted = s.permissionCapabilities?.assistedApproval === true || value === "auto";
    const values = PERMISSIONS.filter(([v]) => v !== "auto" || assisted).map(([v, name]) => ({ value: v, name }));
    out.push(select("allow_all", "Permissions", "permissions", value, values));
  }
  return out;
}

/** A select; a current value the list does not have is added, so the header never shows another value. */
function select(id, name, category, currentValue, options) {
  if (!options.some((o) => o.value === currentValue)) options.push({ value: currentValue, name: currentValue });
  return { id, name, category, type: "select", currentValue, options };
}

/** A model the account may use: no policy, or an enabled one. */
const enabled = (m) => m.policy?.state == null || m.policy.state === "enabled";

/** A model entry: ACP's description ("Versatile · Medium cost") from the picker categories, and the usage label
 *  only when the list has a multiplier (this account's list has none: the renderer then shows the name alone). */
function modelEntry(m) {
  const entry = { value: m.id, name: isString(m.name) && m.name ? m.name : m.id };
  const parts = [PICKER[m.modelPickerCategory], PRICE[m.modelPickerPriceCategory] && `${PRICE[m.modelPickerPriceCategory]} cost`].filter(Boolean);
  if (parts.length) entry.description = parts.join(" · ");
  const multiplier = m.billing?.multiplier;
  if (typeof multiplier === "number" && Number.isFinite(multiplier)) entry._meta = { copilotUsage: `${multiplier}x` };
  return entry;
}

/** The Permissions select's value for an SDK permission mode (an unknown mode is shown as it is). */
function permissionValue(mode) {
  return PERMISSIONS.find(([, , sdk]) => sdk === mode)?.[0] ?? mode;
}

/**
 * The base of a switch: the parameters of the switch still queued (`state.pending`), else the live state. A
 * deferred switch is resolved against the state at the moment of the CALL, and the fields it leaves out are applied
 * at the drain with the values of that moment (spec6b.log: an effort switch queued after a tier switch put the old
 * tier back). So every switchTo names everything the app wants, on top of what is still queued.
 */
function switchBase(state) {
  const s = state && typeof state === "object" ? state : {};
  const p = s.pending && typeof s.pending === "object" ? s.pending : null;
  const modelId = isString(p?.modelId) && p.modelId ? p.modelId : isString(s.modelId) ? s.modelId : DEFAULT_MODEL;
  // a queued switch to another model has no effort of its own: the runtime carries the live one over
  const effort = p ? p.reasoningEffort : s.effort;
  // the tier the app wants: a queued one, else the session's effective tier, else the live one; null when unknown
  const tier = normalizeTier(p?.contextTier) ?? normalizeTier(s.tier) ?? normalizeTier(s.liveTier);
  return { modelId, effort: isString(effort) && effort ? effort : null, tier };
}

/**
 * The SDK call a change of option `id` to `value` becomes: { method, params } (`method` is the path under
 * `session.rpc`), or { unchanged: true } when there is nothing to do, or { refused } with a line for the window.
 * `state`:
 * - `modelId`: the LIVE model, `currentModelId(current, tracked)` (DEFAULT_MODEL while unknown). Never the header's
 *   shown value while a deferred switch is pending: an effort change would become a model change.
 * - `effort`: the live reasoning effort (getCurrent's `reasoningEffort`), if any.
 * - `tier`: the session's EFFECTIVE tier, `effectiveTier(override, globalDefault)` of context-tier.mjs, not the
 *   stored override (null when the session has none). When it is not a tier, `liveTier` is used; with neither the
 *   switch names no tier.
 * - `liveTier`: what observe/observeCurrent learned.
 * - `pending`: the switch still queued, kept with pendingAfter and pendingSeen; null when none.
 * - `efforts`: the base model's supportedReasoningEfforts, when the caller has them (an effort not in it is refused).
 * Every switchTo names the tier, or the switch drops it (section 4.5), and requireAvailable, or an unknown id is
 * accepted and the next prompt fails.
 */
export function setCall(id, value, state = {}) {
  const v = isString(value) ? value : String(value ?? "");
  switch (id) {
    case "model": {
      if (v === DEFAULT_MODEL) return { unchanged: true }; // "Default" is not a model: there is nothing to switch to
      // no effort: the runtime carries the live one over to the new model; a queued effort chosen for the old model
      // is dropped (it may not exist on the new one)
      const { tier } = switchBase(state);
      return { method: "model.switchTo", params: { modelId: v, ...(tier ? { contextTier: tier } : {}), requireAvailable: true } };
    }
    case "reasoning_effort": {
      const { modelId, tier } = switchBase(state);
      if (modelId === DEFAULT_MODEL) return { refused: "The model of this session is not known yet: send a prompt first." };
      if (!v) return { refused: "Reasoning effort was not changed: no value was chosen." };
      if (Array.isArray(state?.efforts) && !state.efforts.includes(v)) return { refused: `Reasoning effort was not changed: this model has no "${v}" effort.` };
      // with the tier, always: a switch that leaves it out puts back the tier of the moment of the call (spec6b.log)
      return { method: "model.switchTo", params: { modelId, reasoningEffort: v, ...(tier ? { contextTier: tier } : {}), requireAvailable: true } };
    }
    case "mode":
      if (!MODES.some(([m]) => m === v)) return { refused: `Unknown mode: ${v}` };
      return { method: "mode.set", params: { mode: v } };
    case "agent":
      return v === "" ? { method: "agent.deselect" } : { method: "agent.select", params: { name: v } };
    case "allow_all": {
      const row = PERMISSIONS.find(([value]) => value === v);
      if (!row) return { refused: `Unknown permission setting: ${v}` };
      return { method: "permissions.setMode", params: { mode: row[2] } };
    }
    default:
      return { refused: `Unknown option: ${id}` };
  }
}

/** The call of a live change of the context tier (section 4.5): a switchTo on the base model (the queued one, else
 *  the live one) with the base effort when there is one, or { reopen: true } while the model is not known (switchTo
 *  needs one; the reopen applies the tier through the resume option). `state` as for setCall; a string is taken
 *  for the live model id. */
export function tierCall(tier, state = {}) {
  const t = normalizeTier(tier);
  if (!t) return { refused: `Unknown context window: ${tier}` };
  const { modelId, effort } = switchBase(isString(state) ? { modelId: state } : state);
  if (modelId === DEFAULT_MODEL) return { reopen: true };
  return { method: "model.switchTo", params: { modelId, contextTier: t, ...(effort ? { reasoningEffort: effort } : {}), requireAvailable: true } };
}

const SWITCH_FIELDS = ["modelId", "reasoningEffort", "contextTier"];

/** `state.pending` after a call and its result: a model.switchTo that answered `deferred: true` puts its parameters
 *  over the queued ones (a switch to another model drops a queued effort, as setCall does); anything else leaves
 *  it as it was. */
export function pendingAfter(pending, call, result) {
  if (call?.method !== "model.switchTo" || result?.deferred !== true) return pending ?? null;
  const params = call.params ?? {};
  const next = { ...(pending ?? {}) };
  if (isString(params.modelId) && params.modelId !== next.modelId) delete next.reasoningEffort;
  for (const key of SWITCH_FIELDS) if (isString(params[key]) && params[key]) next[key] = params[key];
  return isString(next.modelId) ? next : pending ?? null;
}

/**
 * `state.pending` after a session event: null once the queued switch is seen applied, else unchanged. Seen is a
 * root, live session.model_change with source "sdk" (a drained switch is the app's own) whose newModel is the
 * pending model, and:
 * - the tier: the pending tier, or no `contextTier` key (the runtime leaves the key out when the tier did not
 *   change, so the switch kept the tier it named, as far as the event can tell); null is the default tier;
 * - the effort, when pending names one: the event's `reasoningEffort` is it, or the key is missing.
 * A queued switch that never drains is not seen: the backend rebuilds from getCurrent() at the turn's end.
 */
export function pendingSeen(pending, event) {
  if (!pending) return null;
  if (!event || event.agentId || event.checkpoint === true || event.type !== "session.model_change") return pending;
  const d = event.data ?? {};
  if (d.source !== "sdk" || d.newModel !== pending.modelId) return pending;
  if (pending.contextTier && Object.hasOwn(d, "contextTier") && (d.contextTier ?? "default") !== pending.contextTier) return pending;
  if (pending.reasoningEffort && Object.hasOwn(d, "reasoningEffort") && d.reasoningEffort !== pending.reasoningEffort) return pending;
  return null;
}

const LABEL = { model: "Model", reasoning_effort: "Reasoning effort", mode: "Mode", agent: "Agent", allow_all: "The permission setting", context_tier: "The context window" };
const CONFIRMATION = "Copilot asks for a confirmation that this window cannot show yet.";

/**
 * What the answer of a set means: { status: "applied" | "deferred" | "not_applied", notice?, value? }.
 * - applied: the backend rebuilds the options; `notice` carries what Copilot said with it for the user: its warning,
 *   its deprecation warnings, a persistence error.
 * - deferred (a switchTo during a turn: `deferred: true`, with status "applied" too): the switch is queued, not
 *   applied. The backend shows the requested value at once (withCurrentValue), keeps the call with pendingAfter and
 *   waits for the change; the result's modelState is the old state (observeResult skips it).
 * - not_applied: the options stay. For the model the window's own "not changed" line fires (configNotApplied knows
 *   only the model), so `notice` is left out there; every other option gets one.
 * The status decides; a `confirmation` object counts only for a result without a status (the types fill it when
 * the status is confirmation_required).
 * `value`: the Permissions select's value Copilot reports after a permissions.setMode.
 */
export function outcomeOf(id, result) {
  const r = result && typeof result === "object" ? result : {};
  const notApplied = (why) => ({ status: "not_applied", ...(id === "model" ? {} : { notice: `${LABEL[id] ?? id} was not changed: ${why}` }) });
  const said = [
    r.warning,
    ...(Array.isArray(r.deprecationWarnings) ? r.deprecationWarnings : []),
    isString(r.persistenceError) && r.persistenceError ? `Copilot could not save the change: ${r.persistenceError}` : null,
  ].filter((line) => isString(line) && line);
  const warned = (status = "applied") => ({ status, ...(said.length ? { notice: said.join(" ") } : {}) });
  const confirmation = r.status === "confirmation_required" || (r.status === undefined && r.confirmation);
  switch (id) {
    case "model":
    case "reasoning_effort":
    case "context_tier":
      if (r.deferred === true) return warned("deferred");
      if (confirmation) return notApplied(r.message || CONFIRMATION);
      if (r.status === undefined || r.status === "applied") return warned();
      return notApplied(r.message || r.warning || r.status);
    case "mode":
      if (confirmation) return notApplied(r.message || CONFIRMATION);
      // only modeApplied false is a refusal: status "unchanged" with modeApplied true is applied (measured, V8)
      if (r.modeApplied === false) return notApplied(r.message || r.warning || r.status || "Copilot kept the mode.");
      return warned();
    case "allow_all": {
      const value = isString(r.mode) ? permissionValue(r.mode) : undefined;
      if (r.success === false) return { ...notApplied("Copilot kept the setting."), ...(value ? { value } : {}) };
      return { status: "applied", ...(value ? { value } : {}) };
    }
    default:
      return { status: "applied" };
  }
}

/** The options with option `id` showing `value` (a deferred switch); a value the list lacks is added. */
export function withCurrentValue(configOptions, id, value) {
  if (!Array.isArray(configOptions)) return [];
  return configOptions.map((o) => (o?.id === id ? select(o.id, o.name, o.category, value, [...(o.options ?? [])]) : o));
}

/**
 * The tier to emit as the handle's `tier` event (Copilot changed the context tier by itself), or null. Live events
 * only (not a `checkpoint: true` record). Only a root session.model_change with a real tier, on the same model, not caused by the app (`sdk`) or the start-up, and
 * different from the session's effective tier. A change of the model, an event without the key and a null never
 * touch the stored tier: storing null would delete the user's choice. A drained deferred switch has the source "sdk"
 * too, so it stays the app's own.
 */
export function tierEvent(event, effectiveTier) {
  if (!event || event.agentId || event.checkpoint === true || event.type !== "session.model_change") return null;
  const d = event.data ?? {};
  const tier = d.contextTier === "default" || d.contextTier === "long_context" ? d.contextTier : null;
  if (!tier) return null;
  if (!isString(d.newModel) || d.previousModel !== d.newModel) return null;
  if (d.source === "sdk" || d.source === "startup") return null;
  return tier === effectiveTier ? null : tier;
}
