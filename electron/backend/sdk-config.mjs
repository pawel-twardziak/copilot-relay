// The header's config options on the SDK path (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 6,
// and the context tier rules of 4.5). Pure: the backend reads the RPCs (client.listModels, model.getCurrent,
// mode.get, agent.list, agent.getCurrent, permissions.getMode, permissions.getCapabilities) and the root session
// events, and this module builds the config options of the update contract (session-updates.mjs), so main, the keeper and the window
// read it as they do today. The other way round it says which SDK call a select change becomes and what its
// answer means. Nothing here throws on a value, a model or an option it does not know.
import { normalizeTier } from "../context-tier.mjs";
import { localLabel, localName, unavailableLabel } from "./sdk-local.mjs";

/** The Model select's value while the session's model is not known yet (a new session before its first turn).
 *  The keeper and usage.mjs are meant to read it like "auto": any model (section 6). */
export const DEFAULT_MODEL = "";

const MODES = [
  ["interactive", "Agent"],
  ["plan", "Plan"],
  ["autopilot", "Autopilot"],
];
// the Permissions select's values (the contract's, kept from ACP) and the SDK's permission modes they stand for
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
 * The config options in the order and shape the window reads: mode, model, reasoning_effort, agent, allow_all.
 * @param {{ models?: object[], localModels?: object[], current?: object, tracked?: object, mode?: string | null, agents?: object[],
 *           agent?: object | null, permissionMode?: string | null, permissionCapabilities?: object | null,
 *           held?: { modelId: string, name: string } | null }} s
 *   `models`: client.listModels(); `localModels`: the entries provider.add answered for the session's local models
 *   (sdk-local.mjs), listed after the Copilot ones; `current`: model.getCurrent(); `tracked`: what `observe` learned; `mode`:
 *   mode.get() (else the tracked mode); `agents`: agent.list({ includeBuiltInAgents: false }).agents; `agent`:
 *   agent.getCurrent().agent; `permissionMode`: permissions.getMode().mode; `permissionCapabilities`:
 *   permissions.getCapabilities(); `held`: the handle's localHold. An option whose current value was not read (null or undefined) is left out,
 *   except the model, which shows "Default" until it is known.
 */
export function buildConfigOptions(s = {}) {
  const out = [];
  const mode = s.mode ?? s.tracked?.mode;
  if (isString(mode)) out.push(select("mode", "Mode", "mode", mode, MODES.map(([value, name]) => ({ value, name }))));

  const copilot = (Array.isArray(s.models) ? s.models : []).filter((m) => isString(m?.id));
  // the session's local models (design 2026-12-05-ollama-local-models, 5.2): client.listModels() does not have them
  const local = (Array.isArray(s.localModels) ? s.localModels : [])
    .filter((m) => isString(m?.id) && !copilot.some((c) => c.id === m.id))
    .map((m) => ({ ...m, name: localLabel(isString(m.name) && m.name ? m.name : m.id) }));
  const all = [...copilot, ...local];
  // a switch still queued is what the header shows (withCurrentValue showed it at the call): a rebuild during the
  // turn (a mode change, custom_agents_updated) must not snap it back, and the efforts are the coming model's
  const queued = pendingParams(s.pending);
  // a session held for a pinned local model its list does not have (`held`: its localHold; design 5.2) shows that
  // model, not available, as current, whatever the runtime runs: every Copilot model in the select is then a choice
  // the owner can make (one shown as current could not be picked)
  const pin = isString(s.held?.modelId) && !all.some((m) => m.id === s.held.modelId) ? s.held.modelId : null;
  const modelId = pin ?? (queued ? queued.modelId : currentModelId(s.current, s.tracked));
  const model = all.find((m) => m.id === modelId);
  // a model whose policy is not enabled is left out, unless the session runs on it: the select shows the truth
  const modelValues = all.filter((m) => enabled(m) || m === model).map(modelEntry);
  if (modelId === DEFAULT_MODEL) modelValues.unshift({ value: DEFAULT_MODEL, name: "Default" });
  if (pin) modelValues.push({ value: pin, name: unavailableLabel(isString(s.held.name) && s.held.name ? s.held.name : localName(pin)) });
  out.push(select("model", "Model", "model", modelId, modelValues));

  const efforts = (Array.isArray(model?.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []).filter(isString);
  if (efforts.length) {
    // a queued switch that names no effort: the runtime carries the live one over to the coming model (spec6.log,
    // H: "low" stayed on the new model), so that is what the session will have, when that model lists it
    const live = s.current?.reasoningEffort;
    const shown = queued ? (queued.reasoningEffort ?? (efforts.includes(live) ? live : null)) : live;
    const effort = (isString(shown) && shown ? shown : null) ?? model.defaultReasoningEffort ?? efforts[0];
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
    // Assisted only where Copilot offers it; a session already in it keeps the entry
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

/** A model entry: a description in the model picker's words ("Versatile · Medium cost") from its categories, and the usage label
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

/** The parameters of a pending switch ({ params, count }), or null. The flat shape of an earlier draft
 *  ({ modelId, … } without `params`) is not read: it counts as nothing pending. */
function pendingParams(pending) {
  const p = pending?.params;
  return p && typeof p === "object" && isString(p.modelId) && p.modelId ? p : null;
}

/**
 * The base of a switch: the parameters of the switch still queued (`state.pending`), else the live state. A
 * deferred switch is resolved against the state at the moment of the CALL, and the fields it leaves out are applied
 * at the drain with the values of that moment (spec6b.log: an effort switch queued after a tier switch put the old
 * tier back). So every switchTo names everything the app wants, on top of what is still queued.
 */
function switchBase(state) {
  const s = state && typeof state === "object" ? state : {};
  const p = pendingParams(s.pending);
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
 * - `pending`: the switches still queued, { params, count }, kept with pendingAfter and pendingSeen; null when none.
 * - `targetEfforts`: for a model change, the target model's supportedReasoningEfforts, when the caller has them.
 * - `efforts`: the base model's supportedReasoningEfforts, when the caller has them (an effort not in it is refused;
 *   an empty list, a listed model that names none, refuses every effort: the Effort select offers none for it).
 * Every switchTo names the tier, or the switch drops it (section 4.5), and requireAvailable, or an unknown id is
 * accepted and the next prompt fails. With it an unknown id answers `cancelled` (outcomeOf), and so does every id
 * until the session's model catalog is resolved, which the backend sees to before it sends a switch ([run]).
 */
export function setCall(id, value, state = {}) {
  const v = isString(value) ? value : String(value ?? "");
  switch (id) {
    case "model": {
      if (v === DEFAULT_MODEL) return { unchanged: true }; // "Default" is not a model: there is nothing to switch to
      // The runtime carries the effort over to the new model. A queued switch takes what it leaves out from the
      // state at the moment of the call, so it would carry the LIVE effort, not a queued one: a queued effort is
      // named, when the target model has it. Derived from the measured rule (spec6b.log), not measured itself.
      // Without the target's list, or when it lacks the effort, none is named.
      const { tier } = switchBase(state);
      const queued = pendingParams(state?.pending)?.reasoningEffort;
      const keep = isString(queued) && queued && Array.isArray(state?.targetEfforts) && state.targetEfforts.includes(queued);
      return { method: "model.switchTo", params: { modelId: v, ...(keep ? { reasoningEffort: queued } : {}), ...(tier ? { contextTier: tier } : {}), requireAvailable: true } };
    }
    case "reasoning_effort": {
      const { modelId, tier } = switchBase(state);
      if (modelId === DEFAULT_MODEL) return { refused: "The model of this session is not known yet: send a prompt first." };
      if (!v) return { refused: "Reasoning effort was not changed: no value was chosen." };
      if (Array.isArray(state?.efforts) && !state.efforts.includes(v))
        return { refused: `Reasoning effort was not changed: ${state.efforts.length ? `this model has no "${v}" effort` : "this model has no reasoning effort levels"}.` };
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
 *  the live one) with the base effort when there is one. While the model is not known (a new session before its
 *  first turn) switchTo cannot be used (it needs a modelId [run]): the session's options take the tier,
 *  options.update({ inference: { contextTier } }) (task 4.2; [run] CLI 1.0.119: it answers { success: true } and
 *  getCurrent() then reports the tier, with no event). `state` as for setCall. The legacy form, a string for the
 *  live model id, never sends an effort (it knows none). */
export function tierCall(tier, state = {}) {
  const t = normalizeTier(tier);
  if (!t) return { refused: `Unknown context window: ${tier}` };
  const { modelId, effort } = switchBase(isString(state) ? { modelId: state } : state);
  if (modelId === DEFAULT_MODEL) return { method: "options.update", params: { inference: { contextTier: t } } };
  return { method: "model.switchTo", params: { modelId, contextTier: t, ...(effort ? { reasoningEffort: effort } : {}), requireAvailable: true } };
}

const SWITCH_FIELDS = ["modelId", "reasoningEffort", "contextTier"];

/**
 * The switches still queued, as the backend keeps them: `{ params, count }`. `params` are the merged parameters of
 * the queued switches (what the next call builds on and what the header shows), `count` the number of deferred
 * switches not yet seen drained. The backend:
 * - after every model.switchTo answer: `pending = pendingAfter(pending, call, result)`;
 * - after every root session event: `pending = pendingSeen(pending, event)`;
 * - when the call throws: `pending = null` (nothing was queued that it knows of);
 * - at the root `assistant.idle` with `pending` still set (a switch that did not drain): sends `params` once more
 *   as a switchTo (with requireAvailable) and sets `pending = pendingAfter(null, thatCall, itsAnswer)`: null when
 *   it applied or failed, and tracked again when a new turn had started and the answer is deferred once more
 *   (`null` when the resend throws).
 * Known limits: a `source: "sdk"` change made by another SDK client of the session is counted as a drain; and a
 * drain that arrives after an applied answer ended `pending` would be counted against the next queue (only if an
 * answer could overtake events sent before it).
 */

/** `pending` after a call and its result. A model.switchTo answered `deferred: true` puts its parameters over the
 *  queued ones (a switch to another model that names no effort drops a queued one: the runtime takes the live
 *  one) and counts one more. Any other model.switchTo answer (applied, not applied, confirmation required) ends
 *  it: the session is idle and its state is what the answer says, so a stale queue must not steer the next call.
 *  Any other call leaves it. */
export function pendingAfter(pending, call, result) {
  if (call?.method !== "model.switchTo") return pending ?? null;
  if (result?.deferred !== true) return null;
  const params = call.params ?? {};
  const before = pendingParams(pending);
  const next = { ...(before ?? {}) };
  if (isString(params.modelId) && params.modelId !== next.modelId) delete next.reasoningEffort;
  for (const key of SWITCH_FIELDS) if (isString(params[key]) && params[key]) next[key] = params[key];
  if (!isString(next.modelId)) return pending ?? null;
  return { params: next, count: (before ? pending.count : 0) + 1 };
}

/**
 * `pending` after a session event. Each queued switch drains as exactly one root session.model_change with source
 * "sdk" (measured, spec6b.log: two calls, two events), so every such live event (not a checkpoint record, not a
 * sub-agent's) takes one off the count; at zero it is null. No field is compared: an unchanged tier has no key,
 * and a drain resolved against the state at its call may differ from what the header shows.
 */
export function pendingSeen(pending, event) {
  if (!pendingParams(pending)) return null;
  if (!event || event.agentId || event.checkpoint === true || event.type !== "session.model_change") return pending;
  if (event.data?.source !== "sdk") return pending;
  const count = pending.count - 1; // a count that is not a number ends it
  return count > 0 ? { params: pending.params, count } : null;
}

const LABEL = { model: "Model", reasoning_effort: "Reasoning effort", mode: "Mode", agent: "Agent", allow_all: "The permission setting", context_tier: "The context window" };
const CONFIRMATION = "Copilot asks for a confirmation that this window cannot show yet.";

/** The reason of a switchTo Copilot answered `cancelled` without a message: `modelId` is the model the switch named
 *  (the answer's own `modelId` is the model that still runs). */
export const cancelledText = (modelId) => `${isString(modelId) && modelId ? modelId : "The model"} is not available to this session (Copilot cancelled the switch).`;

/**
 * What the answer of a set means: { status: "applied" | "deferred" | "not_applied", notice?, refused?, value? }.
 * - applied: the backend rebuilds the options; `notice` carries what Copilot said with it for the user: its warning,
 *   its deprecation warnings, a persistence error.
 * - deferred (a switchTo during a turn: `deferred: true`, with status "applied" too): the switch is queued, not
 *   applied. The backend shows the requested value at once (withCurrentValue), keeps the call with pendingAfter and
 *   waits for the change; the result's modelState is the old state (observeResult skips it).
 * - not_applied: the options stay. For the model `notice` is left out: a confirmation becomes the window's dialog
 *   (confirmationOf, task 4.1), any other status the window's own "not changed" line (configNotApplied knows only the
 *   model); every other option gets one.
 * - not_applied with `refused` (the model, the effort, the tier): a switchTo answered `cancelled`. Copilot answers so,
 *   with no message, for a model id the session's catalog does not have, and for every id while that catalog is not
 *   resolved ([run] CLI 1.0.119; the backend resolves it before a switch). The backend refuses the change with
 *   `refused` (Copilot's message when it gave one): the window's own line would blame the context size.
 * The status decides; a `confirmation` object counts only for a result without a status (the types fill it when
 * the status is confirmation_required).
 * `value`: the Permissions select's value Copilot reports after a permissions.setMode.
 * `params`: the switchTo's parameters, for the words of `refused`.
 */
export function outcomeOf(id, result, params = null) {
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
      if (r.status === "cancelled") return { status: "not_applied", refused: (isString(r.message) && r.message) || cancelledText(params?.modelId) };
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

// ---- a model switch Copilot asks to confirm (task 4.1, design 4.5) -------------------------------------------------

/** The answers to a model switch Copilot asks to confirm: compact the conversation, use the target's long context
 *  window, or leave the model as it is. */
export const DECISIONS = ["compact", "long_context", "cancel"];

const positive = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/**
 * The confirmation a switchTo answered (`status: "confirmation_required"` with `confirmation { targetModelDisplayName,
 * currentTokens, targetLimit, longContextLimit? }`, rpc.d.ts ModelSwitchConfirmation; [run] CLI 1.0.117, 136k tokens
 * into a 128k model), or null for any other answer. The status decides, as in outcomeOf. A figure that is not a
 * positive number is null. `longContextLimit` is the offer of the target's long context window: Copilot sends it
 * "only when that tier can fit the conversation and managed policy permits it" (the types); the model list names no
 * model's tiers (ModelCapabilitiesLimits has only token limits), so this is the only source. One below the
 * conversation's tokens is not offered.
 */
export function confirmationOf(result) {
  const r = result && typeof result === "object" ? result : null;
  if (!r || !(r.status === "confirmation_required" || (r.status === undefined && r.confirmation))) return null;
  const c = r.confirmation && typeof r.confirmation === "object" ? r.confirmation : {};
  const currentTokens = positive(c.currentTokens);
  const long = positive(c.longContextLimit);
  return {
    name: isString(c.targetModelDisplayName) && c.targetModelDisplayName ? c.targetModelDisplayName : null,
    currentTokens,
    targetLimit: positive(c.targetLimit),
    longContextLimit: long && !(currentTokens && long < currentTokens) ? long : null,
  };
}

/** A token count as the context meter shows it (usage.mjs formatTokens): 999, 22.9k, 128k, 1.25M. */
export function tokensText(n) {
  if (n < 1000) return String(Math.round(n));
  const trim = (x, d) => x.toFixed(d).replace(/\.?0+$/, "");
  return n < 1e6 ? `${trim(n / 1e3, 1)}k` : `${trim(n / 1e6, 2)}M`;
}

/** Why the switch needs an answer, in words: "the conversation (136k tokens) is larger than GPT-5 mini's context
 *  window (128k)"; a figure Copilot did not give is left out. */
export function overflowText(confirmation, name) {
  const c = confirmation ?? {};
  const tokens = c.currentTokens ? ` (${tokensText(c.currentTokens)} tokens)` : "";
  const limit = c.targetLimit ? ` (${tokensText(c.targetLimit)})` : "";
  return `the conversation${tokens} is larger than ${name}'s context window${limit}`;
}

/**
 * The switchTo of an answer to a confirmation of a switch to `modelId` (DECISIONS), from `state` as for setCall:
 * - "cancel": `{ modelId, compactionDecision: "cancel", requireAvailable }`: the model stays ([run] CLI 1.0.117);
 * - "compact": the switch as setCall makes it (the tier, a queued effort) with `compactionDecision: "compact"`:
 *   Copilot compacts, then switches ([run]: 135k tokens down to 22k, the next turn worked);
 * - "long_context": the switch as setCall makes it with `contextTier: "long_context"` and no decision: "long_context"
 *   is no decision value ([run]); the caller sends "cancel" first, as the CLI's own model picker does.
 * Exactly the two decision values the CLI's picker sends; another answer is { refused }.
 */
export function decisionCall(decision, modelId, state = {}) {
  if (!DECISIONS.includes(decision)) return { refused: `Unknown answer to a model switch: ${decision}` };
  if (decision === "cancel") return { method: "model.switchTo", params: { modelId, compactionDecision: "cancel", requireAvailable: true } };
  const call = setCall("model", modelId, state);
  if (!call.method) return call;
  return { method: call.method, params: decision === "compact" ? { ...call.params, compactionDecision: "compact" } : { ...call.params, contextTier: "long_context" } };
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
