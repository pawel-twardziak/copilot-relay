// Tests for the session state of backend/sdk-backend.mjs on the double (sdk-backend-helper.mjs): the config options
// and their sets (design section 6), the context tier (4.5), the session's setup, its name, and its state after a
// replay. The pure rules are tested in sdk-config.test.mjs; here they run through the handle, the fake SDK and the
// scripted runtime, and where the double cannot answer as a test needs, a session RPC is answered in its place
// (spyRpc's impl, named in the test).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { readCacheExpiry } from "../usage.mjs";
import { created, fresh, record, scenarioFile, setup as setupWith, sleep, spyRpc, textOf, until } from "./sdk-backend-helper.mjs";

const select = (id, currentValue, values, describe = (v) => ({ name: v ? v.toUpperCase() : "Default" })) => ({ id, name: id, type: "select", currentValue, options: values.map((v) => ({ value: v, ...describe(v) })) });
/** Copilot's options as the scripted runtime keeps them: the model list and the agents are made from them. */
const OPTIONS = (model) => [
  select("mode", "interactive", ["interactive", "plan", "autopilot"]),
  select("model", model, ["m-a", "m-b", "small"], (v) => ({ name: v.toUpperCase(), description: v === "small" ? "Lightweight · Low cost" : "Versatile · Medium cost", _meta: { copilotEnablement: "enabled" } })),
  select("reasoning_effort", "medium", ["low", "medium", "high"]),
  select("agent", "", ["", "limited", "open"]),
  select("allow_all", "off", ["off", "auto", "on"]),
];

/**
 * The scenario of this file: the options above (the model "m-a" unless `model` says otherwise), a switch to "small"
 * and the mode "autopilot" ask for a confirmation; `more` is more scenario source ("startupModel: ...,"). Prompts:
 *   "wait"        a chunk, a short pause, a chunk (a switch during it is deferred)
 *   "long"        a chunk and a long pause (for Stop)
 *   "auto tier"   Copilot sets the long context window by itself, on the same model
 *   "auto model"  Copilot switches to m-b by itself (a sub-agent's model change too, which is not the session's)
 *   "todo"        a plan of two rows, then a chunk
 *   "usage"       the context figures, a chunk and a usage checkpoint for m-a (5 minutes)
 *   "theirs"      a chunk and the end; then a turn nobody sent (another client's, for `busy`)
 *   anything else "Answer to <text>."
 */
function scenario({ model = "m-a", more = "" } = {}) {
  return scenarioFile(`{
    configOptions: ${JSON.stringify(OPTIONS(model))},
    agentTools: { limited: ["read"] },
    refuse: { model: ["small"], mode: ["autopilot"] },
    ${more}
    prompts: (text, n) => {
      const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
      if (text === "wait") return [chunk("Working"), { wait: 600 }, chunk(" done."), { end: "end_turn" }];
      if (text === "long") return [chunk("Working"), { wait: 10000 }, { end: "end_turn" }];
      if (text === "auto tier") return [{ switch: { contextTier: "long_context" } }, chunk("Done."), { end: "end_turn" }];
      if (text === "auto model") {
        const sub = { type: "session.model_change", agentId: "sub-1", data: { source: "agent", previousModel: "m-a", newModel: "small" } };
        return [{ e: sub }, { switch: { modelId: "m-b", source: "agent" } }, chunk("Done."), { end: "end_turn" }];
      }
      if (text === "usage") return [{ u: { sessionUpdate: "usage_update", used: 120000, size: 200000 } }, chunk("Counted."), { checkpoint: { ttlMs: 300000, model: "m-a" } }, { end: "end_turn" }];
      if (text === "theirs") {
        const other = { u: { sessionUpdate: "agent_message_chunk", messageId: "b" + n, content: { type: "text", text: "Theirs." } } };
        return [chunk("Mine."), { end: "end_turn" }, { wait: 50 }, other, { wait: 50 }, { end: "end_turn" }];
      }
      if (text === "todo") return [{ u: { sessionUpdate: "plan", entries: [{ content: "Read a.txt", status: "completed" }, { content: "Sum up", status: "in_progress" }] } }, chunk("Planned."), { end: "end_turn" }];
      return [chunk("Answer to " + text + "."), { end: "end_turn" }];
    },
  }`);
}

const opt = (options, id) => options.find((o) => o.id === id);
const cur = (options) => Object.fromEntries(options.map((o) => [o.id, o.currentValue]));
const configUpdates = (rec) => rec.updates().filter((u) => u.sessionUpdate === "config_option_update");
const switches = (calls) => calls.filter(([p]) => p === "model.switchTo").map(([, p]) => p);
const text = (t) => [{ type: "text", text: t }];
/** The prompt's turn runs: its first chunk arrived (a switch now is deferred). */
const turnRuns = (rec) => rec.wait((k, p) => k === "update" && p.sessionUpdate === "agent_message_chunk", 5000, "the turn");

/** A backend on this file's scenario whose session RPCs are recorded in `calls` (spyRpc). */
async function setup(t, { scenario: sc = scenario(), impl = {}, ...deps } = {}) {
  const calls = [];
  const s = await setupWith(t, { scenario: sc, wrap: { session: { rpc: spyRpc(calls, impl) } }, ...deps });
  return { ...s, calls };
}

test("modelEfforts lists each catalog model's efforts", async (t) => {
  const catalog = [{ id: "m1", supportedReasoningEfforts: ["low", "high"] }, { id: "m2" }];
  const s = await setup(t, { wrap: { client: { listModels: () => async () => catalog } } });
  const handle = await s.backend.createSession(s.params({ cwd: fresh() }));
  assert.deepEqual(handle.modelEfforts(), {}, "no catalog before start");
  await handle.start();
  assert.deepEqual(handle.modelEfforts(), { m1: ["low", "high"], m2: [] });
});

// ---- config options (3.12, 3.13) --------------------------------------------------------------------------------

test("start: Copilot's options in the window's order and shape, read from the RPCs; the answer carries them, no update does", async (t) => {
  const s = await setup(t);
  const handle = await s.backend.createSession(s.params());
  const rec = record(handle);
  const started = await handle.start();
  assert.deepEqual(started.configOptions.map((o) => [o.id, o.category, o.currentValue]), [
    ["mode", "mode", "interactive"],
    ["model", "model", "m-a"],
    ["reasoning_effort", "thought_level", "medium"],
    ["agent", "_agent", ""],
    ["allow_all", "permissions", "off"],
  ]);
  assert.deepEqual(opt(started.configOptions, "model").options.map((o) => [o.value, o.name, o.description]), [
    ["m-a", "M-A", "Versatile · Medium cost"],
    ["m-b", "M-B", "Versatile · Medium cost"],
    ["small", "SMALL", "Lightweight · Low cost"],
  ]);
  assert.deepEqual(opt(started.configOptions, "agent").options.map((o) => [o.value, o.name]), [["", "Copilot"], ["limited", "LIMITED"], ["open", "OPEN"]]);
  assert.deepEqual(opt(started.configOptions, "allow_all").options.map((o) => o.value), ["off", "auto", "on"]);
  assert.deepEqual(handle.configOptions, started.configOptions);
  await sleep(100);
  assert.deepEqual(configUpdates(rec), [], "the window has them from start()'s answer");
  assert.equal(handle.capabilities.images, true);
  // every read the options are built from
  for (const p of ["model.getCurrent", "mode.get", "agent.list", "agent.getCurrent", "permissions.getMode", "permissions.getCapabilities"]) assert.ok(s.calls.some(([c]) => c === p), p);
  assert.deepEqual(s.calls.find(([c]) => c === "agent.list")[1], { includeBuiltInAgents: false });
});

test("a set answers the options after it and tells the window once; a model switch that is not applied comes back as it was, another option with a notice", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  let after = await handle.setConfigOption("model", "m-b");
  assert.equal(cur(after).model, "m-b");
  // the tier the session has, and requireAvailable, on every switch (design 4.5, 6)
  assert.deepEqual(switches(s.calls).at(-1), { modelId: "m-b", contextTier: "default", requireAvailable: true });
  await sleep(100);
  assert.equal(configUpdates(rec).length, 1, "one update for the switch and its model_change");
  assert.deepEqual(configUpdates(rec)[0].configOptions, after);

  // a switch that asks for a confirmation, set by a caller that cannot show it (a recreate's carry, a delegated
  // child): answered "cancel", and refused with the reason (task 4.1; the window's question is tested below)
  await assert.rejects(handle.setConfigOption("model", "small"), { message: "Copilot did not switch to SMALL: the conversation (150k tokens) is larger than SMALL's context window (128k)." });
  assert.deepEqual(switches(s.calls).slice(-2), [
    { modelId: "small", contextTier: "default", requireAvailable: true },
    { modelId: "small", compactionDecision: "cancel", requireAvailable: true },
  ]);
  assert.equal(cur(handle.configOptions).model, "m-b", "the model that runs stays");
  assert.deepEqual(rec.of("notice"), []);
  after = await handle.setConfigOption("mode", "autopilot");
  assert.equal(cur(after).mode, "interactive");
  assert.match(rec.of("notice").at(-1).text, /^Mode was not changed: Copilot asks for a confirmation/);

  after = await handle.setConfigOption("mode", "plan");
  assert.equal(cur(after).mode, "plan");
  after = await handle.setConfigOption("reasoning_effort", "high");
  assert.deepEqual([cur(after).model, cur(after).reasoning_effort], ["m-b", "high"]);
  assert.deepEqual(switches(s.calls).at(-1), { modelId: "m-b", reasoningEffort: "high", contextTier: "default", requireAvailable: true });
  after = await handle.setConfigOption("agent", "limited");
  assert.equal(cur(after).agent, "limited");
  after = await handle.setConfigOption("agent", "");
  assert.equal(cur(after).agent, "");
  assert.ok(s.calls.some(([c]) => c === "agent.deselect"));
  after = await handle.setConfigOption("allow_all", "on");
  assert.equal(cur(after).allow_all, "on");
  assert.deepEqual(s.calls.filter(([c]) => c === "permissions.setMode").at(-1)[1], { mode: "allow-all" });
  await sleep(100);
  assert.deepEqual(configUpdates(rec).at(-1).configOptions, handle.configOptions);

  // nothing to do, and what cannot be done
  const n = s.calls.length;
  assert.deepEqual(await handle.setConfigOption("model", ""), handle.configOptions, "Default is not a model");
  assert.equal(s.calls.length, n);
  await assert.rejects(handle.setConfigOption("reasoning_effort", "ultra"), /this model has no "ultra" effort/);
  await assert.rejects(handle.setConfigOption("mode", "nope"), /Unknown mode: nope/);
  await assert.rejects(handle.setConfigOption("nope", "x"), /Unknown option: nope/);
});

test("currentAgent: the agent Copilot answers with its tools (no list: all tools), none for the default agent; a resumed session's from agent.getCurrent()", async (t) => {
  // main's reply fallback reads it: the history of a session Copilot does not store yet holds no subagent.selected
  const s = await setup(t);
  const { handle } = await created(t, s);
  assert.equal(handle.currentAgent, null, "the default agent");
  await handle.setConfigOption("agent", "limited");
  assert.deepEqual(handle.currentAgent, { name: "limited", tools: ["read"] });
  await handle.setConfigOption("agent", "open");
  assert.deepEqual(handle.currentAgent, { name: "open", tools: null }, "an agent without a tools list has all tools");
  await handle.setConfigOption("agent", "");
  assert.equal(handle.currentAgent, null, "deselected");
  await handle.setConfigOption("agent", "limited");
  await handle.prompt(text("x")); // stored: its next open is a resume
  await handle.close();
  const again = await s.backend.openSession(s.params({ cwd: handle.cwd, sessionId: handle.sessionId }));
  await again.start();
  assert.deepEqual(again.currentAgent, { name: "limited", tools: ["read"] }, "from agent.getCurrent()");
  await again.close();
});

test("currentAgent: agent.getCurrent()'s answer is trusted, no tools list too (all tools); agent.select's answer counts only while that read fails", async (t) => {
  // re-review of the UI checks' fix round: a select's list could outlive a getCurrent() that says there is none
  const strip = (v) => (v?.agent ? { agent: { ...v.agent, tools: undefined } } : v);
  let failing = false;
  const s = await setup(t, {
    impl: { "agent.getCurrent": (p, call) => (failing ? Promise.reject(new Error("scripted getCurrent failure")) : Promise.resolve(call(p)).then(strip)) },
  });
  const warn = t.mock.method(console, "warn", () => {});
  const { handle } = await created(t, s);
  await handle.setConfigOption("agent", "limited");
  assert.deepEqual(handle.currentAgent, { name: "limited", tools: null }, "Copilot's answer: no list, all tools");
  await handle.setConfigOption("agent", "open");
  assert.deepEqual(handle.currentAgent, { name: "open", tools: null });
  failing = true;
  await handle.setConfigOption("agent", "limited");
  assert.ok(warn.mock.calls.some((c) => /agent\.getCurrent: scripted getCurrent failure/.test(String(c.arguments[0]))), "the read failed");
  assert.deepEqual(handle.currentAgent, { name: "limited", tools: ["read"] }, "from the select's answer");
});

test("a switch on a new session resolves its model catalog first, once (Copilot cancels every switch before it); a model Copilot does not have is refused with the reason; after a turn nothing is listed, after an open again", async (t) => {
  const impl = {};
  const s = await setup(t, { impl });
  const cwd = fresh();
  const { handle, rec } = await created(t, s, { cwd });
  const catalog = (from = 0) => s.calls.slice(from).map(([c]) => c).filter((c) => ["model.startupAdmission", "model.list", "model.switchTo"].includes(c));
  assert.deepEqual(catalog(), [], "nothing at the open");
  assert.equal(cur(await handle.setConfigOption("model", "m-b")).model, "m-b", "applied ([run]: cancelled without the list)");
  assert.equal(cur(await handle.setConfigOption("reasoning_effort", "high")).reasoning_effort, "high");
  assert.deepEqual(await handle.setContextTier("long_context"), { configOptions: handle.configOptions });
  assert.deepEqual(catalog(), ["model.startupAdmission", "model.list", "model.switchTo", "model.switchTo", "model.switchTo"], "one list for the model, the effort and the tier");
  // a model the session's catalog does not have: Copilot cancels it without a word ([run]); the window gets the
  // reason (the caller's error), not its own line about the context size
  await assert.rejects(handle.setConfigOption("model", "nope"), /^Error: nope is not available to this session \(Copilot cancelled the switch\)\.$/);
  assert.equal(cur(handle.configOptions).model, "m-b");
  // the tier, on a model Copilot no longer has (the runtime's answer to an id its catalog lacks)
  impl["model.switchTo"] = (p, original) => original({ ...p, modelId: "withdrawn" });
  assert.deepEqual(await handle.setContextTier("default"), { refused: "m-b is not available to this session (Copilot cancelled the switch)." });
  assert.equal(handle.liveTier, "long_context");
  delete impl["model.switchTo"];
  assert.deepEqual(rec.of("notice"), []);

  // a turn resolves the catalog: the read says so, nothing is listed
  assert.equal(await handle.prompt(text("hi")), "end_turn");
  await handle.close();
  const other = await created(t, s);
  assert.equal(await other.handle.prompt(text("hi")), "end_turn");
  let from = s.calls.length;
  await other.handle.setConfigOption("model", "m-b");
  assert.deepEqual(catalog(from), ["model.startupAdmission", "model.switchTo"]);
  // an opened session: the runtime holds no catalog for it until it lists (measured on a fresh runtime)
  const opened = await s.backend.openSession(s.params({ cwd, sessionId: handle.sessionId }));
  await opened.start();
  from = s.calls.length;
  assert.equal(cur(await opened.setConfigOption("model", "m-a")).model, "m-a");
  assert.deepEqual(catalog(from), ["model.startupAdmission", "model.list", "model.switchTo"]);
});

test("a switch during a turn is shown at once, each next one builds on it, and the drain's model_change ends it: nothing is sent again", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const turn = handle.prompt(text("wait"));
  await turnRuns(rec);
  let after = await handle.setConfigOption("model", "m-b");
  assert.equal(cur(after).model, "m-b", "a deferred switch is shown as current");
  after = await handle.setConfigOption("reasoning_effort", "high");
  assert.deepEqual([cur(after).model, cur(after).reasoning_effort], ["m-b", "high"]);
  assert.deepEqual(switches(s.calls), [
    { modelId: "m-b", contextTier: "default", requireAvailable: true },
    { modelId: "m-b", reasoningEffort: "high", contextTier: "default", requireAvailable: true },
  ]);
  assert.ok(!s.w.raw.some((e) => e.type === "session.model_change" && e.data.source === "sdk"), "nothing applied yet");
  assert.equal(await turn, "end_turn");
  await until(() => s.w.raw.filter((e) => e.type === "session.model_change").length === 2, 5000, "both switches drained");
  await sleep(150);
  assert.equal(switches(s.calls).length, 2, "drained: nothing is sent again at the idle");
  assert.deepEqual([cur(handle.configOptions).model, cur(handle.configOptions).reasoning_effort], ["m-b", "high"]);
  assert.deepEqual(rec.of("notice"), []);
});

test("a switch a Stop dropped is sent once more at the idle and applies there", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const turn = handle.prompt(text("long"));
  await turnRuns(rec);
  assert.equal(cur(await handle.setConfigOption("model", "m-b")).model, "m-b");
  await handle.cancel();
  assert.equal(await turn, "cancelled");
  await until(() => s.w.raw.some((e) => e.type === "session.model_change"), 5000, "the switch applied");
  assert.deepEqual(switches(s.calls), [
    { modelId: "m-b", contextTier: "default", requireAvailable: true },
    { modelId: "m-b", contextTier: "default", requireAvailable: true },
  ]);
  await sleep(150);
  assert.equal(cur(handle.configOptions).model, "m-b");
  assert.deepEqual(rec.of("notice"), []);
});

test("a switch sent again at the idle that is not applied: a notice names it, the header shows the model that runs", async (t) => {
  // the runtime answers the second switchTo with a confirmation (the double asks for none on an idle m-b)
  const s = await setup(t, {
    impl: {
      "model.switchTo": (p, original) =>
        s.calls.filter(([c]) => c === "model.switchTo").length === 2 ? Promise.resolve({ status: "confirmation_required", modelId: p.modelId, confirmation: { targetLimit: 1 } }) : original(p),
    },
  });
  const { handle, rec } = await created(t, s);
  const turn = handle.prompt(text("long"));
  await turnRuns(rec);
  await handle.setConfigOption("model", "m-b");
  await handle.cancel();
  assert.equal(await turn, "cancelled");
  await rec.wait((k) => k === "notice", 5000, "the notice");
  assert.equal(rec.of("notice")[0].text, "The switch to m-b (default) asked for during the turn was not applied: Copilot asks for a confirmation that this window cannot show yet.");
  await until(() => cur(handle.configOptions).model === "m-a", 5000, "the header back on m-a");
  assert.equal(cur(configUpdates(rec).at(-1).configOptions).model, "m-a");
});

test("a session on no named model shows Default until its first turn names it; an effort cannot be set before", async (t) => {
  const s = await setup(t, { scenario: scenario({ model: "", more: `startupModel: "m-b",` }) });
  const { handle, rec } = await created(t, s);
  const model = opt(handle.configOptions, "model");
  assert.equal(model.currentValue, "");
  assert.deepEqual(model.options[0], { value: "", name: "Default" });
  assert.equal(opt(handle.configOptions, "reasoning_effort"), undefined, "no model, no efforts");
  await assert.rejects(handle.setConfigOption("reasoning_effort", "high"), /not known yet: send a prompt first/);
  assert.equal(await handle.prompt(text("hi")), "end_turn");
  await until(() => configUpdates(rec).some((u) => cur(u.configOptions).model === "m-b"), 5000, "the model named");
  assert.equal(cur(handle.configOptions).reasoning_effort, "medium");
});

test("Copilot's own model change is told, a sub-agent's is not; the model's vision flag decides images", async (t) => {
  const models = [
    { id: "m-a", name: "M-A", capabilities: { supports: { vision: true }, limits: {} }, policy: { state: "enabled" } },
    { id: "m-b", name: "M-B", capabilities: { supports: { vision: false }, limits: {} }, policy: { state: "enabled" } },
  ];
  const s = await setup(t, { scenario: scenario({ more: `models: ${JSON.stringify(models)},` }) });
  const { handle, rec } = await created(t, s);
  assert.equal(handle.capabilities.images, true);
  assert.equal(await handle.prompt(text("auto model")), "end_turn");
  await until(() => configUpdates(rec).length > 0, 5000, "the update");
  await sleep(150);
  assert.deepEqual(configUpdates(rec).map((u) => cur(u.configOptions).model), ["m-b"], "one update, the session's own model");
  assert.equal(handle.capabilities.images, false, "m-b declares no vision");
});

test("a config read that fails keeps what was known; one that never answers does not hold start()", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const s = await setup(t, {
    configReadMs: 300,
    impl: { "agent.list": () => Promise.reject(new Error("no agents today")), "permissions.getMode": () => new Promise(() => {}) },
  });
  const t0 = Date.now();
  const { handle } = await created(t, s);
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual(handle.configOptions.map((o) => o.id), ["mode", "model", "reasoning_effort"], "no agents read, no permission mode read");
  assert.ok(warn.mock.calls.some((c) => /agent\.list: no agents today/.test(c.arguments[0])));
});

// ---- a model switch Copilot asks to confirm (4.1) ---------------------------------------------------------------

/** The double's scenario with `overflow` (scripted-runtime.mjs header): a switch to "small" asks always (refuse). */
const overflowing = (overflow) => scenario({ more: `overflow: ${JSON.stringify(overflow)},` });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isChunk = (text) => (k, u) => k === "update" && u.sessionUpdate === "agent_message_chunk" && u.content?.text === text;
const modelShown = (rec, model) => rec.seen.findIndex(([k, u]) => k === "update" && u.sessionUpdate === "config_option_update" && cur(u.configOptions).model === model);

test("a switch Copilot asks to confirm: the window gets the question and the options as they are; cancel leaves the model; a stale or unknown answer; a cut waits for the answer", async (t) => {
  const s = await setup(t, { scenario: overflowing({ longContext: { small: 1000000 } }) });
  const { handle, rec } = await created(t, s);
  const res = await handle.setConfigOption("model", "small", { confirm: true });
  assert.deepEqual(Object.keys(res).sort(), ["configOptions", "confirm"]);
  assert.equal(cur(res.configOptions).model, "m-a", "the Model select shows the model that runs");
  const { id, ...question } = res.confirm;
  assert.match(id, UUID);
  assert.deepEqual(question, { modelId: "small", name: "SMALL", currentTokens: 150000, targetLimit: 128000, longContextLimit: 1000000 });
  assert.equal(await handle.confirmModelSwitch("another", "cancel"), null, "not the open question");
  await assert.rejects(handle.confirmModelSwitch(id, "later"), { message: "Unknown answer to a model switch: later" });
  assert.deepEqual(handle.modelQuestion, res.confirm, "main reads it (the keeper, a reloaded window)");
  await assert.rejects(handle.truncate({ turn: 1 }), { message: "Answer the question about the switch to SMALL first." });
  const n = switches(s.calls).length;

  assert.deepEqual(await handle.confirmModelSwitch(id, "cancel"), { cancelled: true, configOptions: handle.configOptions });
  assert.equal(handle.modelQuestion, null);
  assert.deepEqual(switches(s.calls).slice(n - 1), [
    { modelId: "small", contextTier: "default", requireAvailable: true },
    { modelId: "small", compactionDecision: "cancel", requireAvailable: true },
  ]);
  assert.equal(cur(handle.configOptions).model, "m-a");
  assert.equal(await handle.confirmModelSwitch(id, "compact"), null, "answered: no longer open");
  assert.equal(switches(s.calls).length, n + 1);
  assert.deepEqual(rec.of("notice"), []);
  // the double saw them as they went out
  assert.deepEqual(s.stored(handle.sessionId).switches.map((p) => p.compactionDecision ?? "-"), ["-", "cancel"]);
});

test("a close with a question open while another handle holds the session on the runtime: the cancel goes out all the same, before the hand-over", async (t) => {
  const s = await setup(t, { scenario: overflowing({}) });
  const first = await created(t, s);
  assert.equal(await first.handle.prompt(text("x")), "end_turn"); // stored: the next opens resume it
  const id = first.handle.sessionId;
  await first.handle.close();
  const asking = await s.backend.openSession(s.params({ sessionId: id }));
  const other = await s.backend.openSession(s.params({ sessionId: id }));
  await asking.start();
  await other.start();
  const { confirm } = await asking.setConfigOption("model", "small", { confirm: true });
  assert.ok(confirm);
  await asking.close(); // the other handle holds the session: no disconnect
  // the calls as they went out (the runtime's record is read once at the end: a read while the double renames it
  // makes the double's write fail on Windows)
  await until(() => switches(s.calls).at(-1)?.compactionDecision === "cancel", 5000, "the cancel");
  assert.deepEqual(switches(s.calls).slice(-2), [
    { modelId: "small", contextTier: "default", requireAvailable: true },
    { modelId: "small", compactionDecision: "cancel", requireAvailable: true },
  ]);
  assert.equal(cur(other.configOptions).model, "m-a");
  await other.close();
  assert.deepEqual(s.stored(id).switches.map((p) => p.compactionDecision ?? "-"), ["-", "cancel"], "the runtime got it");
});

test("compact: Copilot compacts, then switches; the figures come back; busy meanwhile, a cut refused and a prompt held until it ends", async (t) => {
  const s = await setup(t, { scenario: overflowing({ compactMs: 500 }) });
  const { handle, rec } = await created(t, s);
  const { confirm } = await handle.setConfigOption("model", "small", { confirm: true });
  assert.equal(confirm.longContextLimit, null, "not offered");
  await assert.rejects(handle.confirmModelSwitch(confirm.id, "long_context"), { message: "Copilot did not offer a long context window for SMALL." });

  const compacting = handle.confirmModelSwitch(confirm.id, "compact"); // the question stayed open
  await until(() => handle.busy, 5000, "the compaction");
  await assert.rejects(handle.truncate({ turn: 1 }), { message: "Wait until Copilot finishes compacting the conversation." });
  const prompted = handle.prompt(text("after"));
  const res = await compacting;
  assert.deepEqual(res, { applied: true, compacted: { before: 150000, after: 22000 }, configOptions: handle.configOptions });
  assert.equal(cur(res.configOptions).model, "small");
  assert.deepEqual(switches(s.calls).at(-1), { modelId: "small", contextTier: "default", requireAvailable: true, compactionDecision: "compact" });
  assert.equal(await prompted, "end_turn");
  // the prompt went out after the switch: its answer comes after the options show the new model
  const shown = modelShown(rec, "small");
  assert.ok(shown >= 0 && shown < rec.seen.findIndex(([k, u]) => isChunk("Answer to after.")(k, u)), "the prompt waited for the compaction");
  assert.equal(handle.busy, false);
  // the context meter's figure: the smaller conversation
  assert.ok(rec.updates().some((u) => u.sessionUpdate === "usage_update" && u.used === 22000));
  assert.deepEqual(rec.of("notice"), []);
});

test("compact: Stop ends the wait at once, not the compaction; its outcome comes as a notice, a prompt still waits for it", async (t) => {
  const s = await setup(t, { scenario: overflowing({ compactMs: 600 }) });
  const { handle, rec } = await created(t, s);
  const { confirm } = await handle.setConfigOption("model", "small", { confirm: true });
  const compacting = handle.confirmModelSwitch(confirm.id, "compact");
  await until(() => handle.busy, 5000, "the compaction");
  await sleep(50);
  handle.cancel();
  const res = await compacting;
  assert.deepEqual(res, { stopped: true, configOptions: res.configOptions });
  assert.equal(cur(res.configOptions).model, "m-a");
  assert.equal(handle.busy, true, "Copilot still compacts: a cut is refused");
  const prompted = handle.prompt(text("after"));
  await rec.wait((k) => k === "notice", 5000, "the late outcome");
  assert.deepEqual(rec.of("notice"), [{ text: "Copilot compacted the conversation (150k to 22k tokens) and switched to SMALL." }]);
  assert.equal(cur(handle.configOptions).model, "small");
  assert.equal(await prompted, "end_turn");
  assert.ok(modelShown(rec, "small") < rec.seen.findIndex(([k, u]) => isChunk("Answer to after.")(k, u)), "the prompt waited for the compaction");
  await sleep(100);
  assert.equal(rec.of("notice").length, 1, "once");
});

test("compact: a close or the runtime's end meanwhile rejects the answer with the end's words, once; nothing is said after it", async (t) => {
  const s = await setup(t, { scenario: overflowing({ compactMs: 800 }) });
  const a = await created(t, s);
  let { confirm } = await a.handle.setConfigOption("model", "small", { confirm: true });
  const closing = a.handle.confirmModelSwitch(confirm.id, "compact");
  const closed = assert.rejects(closing, { message: "The session was closed." });
  await until(() => a.handle.busy, 5000, "the compaction");
  await a.handle.close();
  await closed;
  await sleep(900);
  assert.deepEqual(a.rec.of("notice"), []);

  const b = await created(t, s);
  ({ confirm } = await b.handle.setConfigOption("model", "small", { confirm: true }));
  const ending = b.handle.confirmModelSwitch(confirm.id, "compact");
  const ended = ending.then(
    (value) => ({ value }),
    (e) => ({ error: e.message }),
  );
  await until(() => b.handle.busy, 5000, "the compaction");
  const { pid } = await s.leases.at(-1).client.getStatus();
  process.kill(pid);
  // the end's words, or the lost connection's refusal when the call failed before the exit was seen (as a live tier
  // switch answers then); settled once either way
  const out = await ended;
  assert.ok(out.error ? /Copilot stopped/.test(out.error) : out.value?.refused === "Connection is disposed.", JSON.stringify(out));
  await b.rec.wait((k) => k === "exit", 5000, "the exit");
  assert.equal(b.rec.of("exit").length, 1);
  assert.deepEqual(b.rec.of("notice"), []);
});

test("long_context: cancel, then the switch again with the tier and no decision; the tier is the session's from then on", async (t) => {
  const s = await setup(t, { scenario: overflowing({ longContext: { small: 1000000 } }) });
  const { handle, rec } = await created(t, s);
  const { confirm } = await handle.setConfigOption("model", "small", { confirm: true });
  const n = switches(s.calls).length;
  assert.deepEqual(await handle.confirmModelSwitch(confirm.id, "long_context"), { applied: true, configOptions: handle.configOptions });
  assert.deepEqual(switches(s.calls).slice(n), [
    { modelId: "small", compactionDecision: "cancel", requireAvailable: true },
    { modelId: "small", contextTier: "long_context", requireAvailable: true },
  ]);
  assert.equal(cur(handle.configOptions).model, "small");
  assert.equal(handle.liveTier, "long_context");
  // a later switch names it (the handle learned it; main stores it: longContextSwitch)
  await handle.setConfigOption("reasoning_effort", "high");
  assert.deepEqual(switches(s.calls).at(-1), { modelId: "small", reasoningEffort: "high", contextTier: "long_context", requireAvailable: true });
  assert.deepEqual(rec.of("notice"), []);
});

test("a question nobody answers is cancelled: by the next switch (before it goes out), and at the close (before the disconnect)", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  let { confirm } = await handle.setConfigOption("model", "small", { confirm: true });
  const n = switches(s.calls).length;
  await handle.setConfigOption("model", "m-b");
  assert.deepEqual(switches(s.calls).slice(n), [
    { modelId: "small", compactionDecision: "cancel", requireAvailable: true },
    { modelId: "m-b", contextTier: "default", requireAvailable: true },
  ]);
  assert.equal(await handle.confirmModelSwitch(confirm.id, "compact"), null, "replaced");
  assert.equal(cur(handle.configOptions).model, "m-b");
  // a tier switch too
  ({ confirm } = await handle.setConfigOption("model", "small", { confirm: true }));
  await handle.setContextTier("long_context");
  assert.deepEqual(switches(s.calls).slice(-2).map((p) => [p.modelId, p.compactionDecision ?? p.contextTier]), [["small", "cancel"], ["m-b", "long_context"]]);

  ({ confirm } = await handle.setConfigOption("model", "small", { confirm: true }));
  const m = s.calls.length;
  await handle.close();
  assert.deepEqual(s.calls.slice(m)[0], ["model.switchTo", { modelId: "small", compactionDecision: "cancel", requireAvailable: true }]);
  await assert.rejects(handle.confirmModelSwitch(confirm.id, "cancel"), { message: "The session was closed." });
});

// ---- context tier (3.20) ----------------------------------------------------------------------------------------

test("the tier a session starts or resumes with is the runtime's option and the handle's liveTier", async (t) => {
  const s = await setup(t);
  const cwd = fresh();
  const { handle } = await created(t, s, { cwd, tier: "long_context" });
  assert.equal(handle.liveTier, "long_context");
  assert.equal(await handle.prompt(text("hi")), "end_turn");
  await handle.close();
  const again = await s.backend.openSession(s.params({ cwd, sessionId: handle.sessionId, tier: "default" }));
  await again.start();
  assert.equal(again.liveTier, "default", "the resume option replaces the tier the session was left with");
  assert.deepEqual(s.stored(handle.sessionId).starts.map((st) => st.options.inference?.contextTier), ["long_context", "default"]);
});

test("setContextTier switches live on the model with the known effort; the window learns the live tier; a switch names the stored tier", async (t) => {
  let stored = "default";
  const s = await setup(t);
  const { handle, rec } = await created(t, s, { tierOf: () => stored });
  assert.equal(handle.capabilities.liveContextTier, true);
  await handle.setConfigOption("reasoning_effort", "high");
  const n = configUpdates(rec).length;
  stored = "long_context"; // main stores the tier before it calls the handle (switchTier)
  const res = await handle.setContextTier("long_context");
  assert.deepEqual(switches(s.calls).at(-1), { modelId: "m-a", contextTier: "long_context", reasoningEffort: "high", requireAvailable: true });
  assert.deepEqual(res, { configOptions: handle.configOptions });
  assert.equal(handle.liveTier, "long_context");
  await sleep(100);
  assert.equal(configUpdates(rec).length, n + 1, "the options are the same, the live tier is not: main rebuilds the Context select");
  assert.equal(cur(handle.configOptions).reasoning_effort, "high", "the effort stays");
  // a model change names the stored (effective) tier
  await handle.setConfigOption("model", "m-b");
  assert.deepEqual(switches(s.calls).at(-1), { modelId: "m-b", contextTier: "long_context", requireAvailable: true });
  assert.equal(handle.liveTier, "long_context");
  assert.deepEqual(rec.of("tier"), [], "the app's own switches are not Copilot's");
  assert.deepEqual(rec.of("notice"), []);
});

test("setContextTier before the first turn (no model yet): the session's options take the tier live, no reopen; the first turn starts on it", async (t) => {
  let stored = null;
  const s = await setup(t, { scenario: scenario({ model: "", more: `startupModel: "m-a",` }) });
  const { handle, rec } = await created(t, s, { tierOf: () => stored });
  assert.equal(cur(handle.configOptions).model, "", "the model is not known yet");
  assert.equal(handle.capabilities.liveContextTier, true, "live also without a model (task 4.2)");
  assert.equal(handle.liveTier, "default");
  const n = configUpdates(rec).length;
  const id = handle.sessionId;
  stored = "long_context"; // main stores the tier before it calls the handle (switchTier)
  const res = await handle.setContextTier("long_context");
  assert.deepEqual(res, { configOptions: handle.configOptions });
  assert.equal(handle.sessionId, id, "the same session: nothing was closed or created again");
  const asked = s.calls.findIndex(([p]) => p === "options.update");
  assert.deepEqual(s.calls[asked], ["options.update", { inference: { contextTier: "long_context" } }]);
  assert.deepEqual(switches(s.calls), [], "no switchTo: it needs a model");
  assert.ok(s.calls.slice(asked + 1).some(([p]) => p === "model.getCurrent"), "getCurrent() is read after it: no event tells the tier");
  assert.equal(handle.liveTier, "long_context");
  await sleep(100);
  assert.equal(configUpdates(rec).length, n + 1, "the options are the same, the live tier is not: main rebuilds the Context select");
  assert.deepEqual(s.stored(id).starts.map((st) => [st.kind, st.options.inference?.contextTier]), [["create", "default"], ["update", "long_context"]]);
  // and back, still before the first turn
  stored = "default";
  assert.deepEqual(await handle.setContextTier("default"), { configOptions: handle.configOptions });
  assert.equal(handle.liveTier, "default");
  stored = "long_context";
  assert.deepEqual(await handle.setContextTier("long_context"), { configOptions: handle.configOptions });
  // the first turn starts on it: its startup model change carries the tier (the double's; not measured, it needs a
  // turn: backlog 2026-12-04-sdk-context-live-deferred.md A1)
  assert.equal(await handle.prompt(text("hi")), "end_turn");
  const startup = s.w.raw.find((e) => e.type === "session.model_change" && e.data.source === "startup");
  assert.deepEqual(startup?.data, { previousModel: null, newModel: "m-a", source: "startup", contextTier: "long_context" });
  assert.equal(handle.liveTier, "long_context");
  await until(() => cur(handle.configOptions).model === "m-a", 5000, "the model named");
  assert.deepEqual(rec.of("tier"), [], "the app's own change is not Copilot's");
  assert.deepEqual(rec.of("notice"), []);
  // with the model known, a switchTo on it
  stored = "default";
  assert.deepEqual(await handle.setContextTier("default"), { configOptions: handle.configOptions });
  assert.deepEqual(switches(s.calls), [{ modelId: "m-a", contextTier: "default", requireAvailable: true }]);
  assert.equal(handle.liveTier, "default");
});

test("setContextTier: an unknown tier is refused; once the model is known a refusal with Copilot's reason, or when the model keeps another tier", async (t) => {
  let answer = null;
  const s = await setup(t, { scenario: scenario({ model: "", more: `startupModel: "m-a",` }), impl: { "model.switchTo": (p, original) => (answer ? answer(p) : original(p)) } });
  const { handle } = await created(t, s);
  assert.deepEqual(await handle.setContextTier("huge"), { refused: "Unknown context window: huge" });
  assert.deepEqual(s.calls.filter(([p]) => p === "options.update" || p === "model.switchTo"), [], "nothing was sent");
  assert.equal(await handle.prompt(text("hi")), "end_turn");
  await until(() => cur(handle.configOptions).model === "m-a", 5000, "the model named");

  answer = (p) => ({ status: "confirmation_required", modelId: p.modelId, confirmation: { targetLimit: 1 } });
  assert.deepEqual(await handle.setContextTier("long_context"), { refused: "Copilot asks for a confirmation that this window cannot show yet." });
  answer = () => Promise.reject(new Error("Request session.model.switchTo failed with message: no"));
  assert.deepEqual(await handle.setContextTier("long_context"), { refused: "Request session.model.switchTo failed with message: no" });
  // applied, with the default window all the same: this model has no long one
  answer = (p) => ({ status: "applied", modelId: p.modelId, modelState: { modelId: p.modelId } });
  assert.deepEqual(await handle.setContextTier("long_context"), { refused: "Copilot did not set the long context window for m-a: the session runs with the default context window." });
  assert.equal(handle.liveTier, "default");
});

test("a model switch applied without the tier it named gives a notice; the session goes on", async (t) => {
  // the runtime switches the model and drops the tier (the double's model-only switch does: a model without the tier)
  const s = await setup(t, { impl: { "model.switchTo": (p, original) => original(p.modelId === "m-b" ? { modelId: "m-b", requireAvailable: true } : p) } });
  const { handle, rec } = await created(t, s, { tier: "long_context" });
  assert.equal(cur(await handle.setConfigOption("model", "m-b")).model, "m-b");
  assert.deepEqual(rec.of("notice").map((n) => n.text), ["Copilot did not set the long context window for m-b: the session runs with the default context window."]);
  assert.equal(handle.liveTier, "default");
});

test("Copilot's own tier change is told once as `tier`; a start-up change is not", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.prompt(text("auto tier")), "end_turn");
  await rec.wait((k) => k === "tier", 5000, "the tier event");
  assert.deepEqual(rec.of("tier"), [{ tier: "long_context" }]);
  assert.equal(handle.liveTier, "long_context");
  await until(() => configUpdates(rec).length > 0, 5000, "the update for the live tier");
  // the same change again is the session's tier now: nothing to tell
  assert.equal(await handle.prompt(text("auto tier")), "end_turn");
  await sleep(100);
  assert.equal(rec.of("tier").length, 1);

  const s2 = await setup(t, { scenario: scenario({ model: "", more: `startupModel: "m-a",` }) });
  const other = await created(t, s2, { tier: "long_context" });
  assert.equal(await other.handle.prompt(text("hi")), "end_turn");
  await sleep(100);
  assert.deepEqual(other.rec.of("tier"), []);
  assert.equal(other.handle.liveTier, "long_context");
});

// ---- the session's setup (3.18, 3.21) ---------------------------------------------------------------------------

test("setPrompt: a new folder, the instructions pointed at it, the old one removed; no restart", async (t) => {
  let fail = false;
  const s = await setup(t, { impl: { "options.update": (p, original) => (fail ? Promise.reject(new Error("Request session.options.update failed with message: no")) : original(p)) } });
  const runDir = () => readdirSync(path.join(s.promptRoot, "run"));
  const { handle } = await created(t, s, { promptText: "Old." });
  const [first] = runDir();
  assert.deepEqual(await handle.setPrompt("New."), { applied: true });
  const [second, ...more] = runDir();
  assert.deepEqual(more, []);
  assert.notEqual(second, first, "a new folder, not the old one rewritten");
  const update = s.stored(handle.sessionId).starts.at(-1);
  assert.deepEqual([update.kind, update.instructions, update.options.instructions.directories], ["update", ["New."], [path.join(s.promptRoot, "run", second)]]);
  // a failed update keeps the session on its prompt and folder
  fail = true;
  await assert.rejects(handle.setPrompt("Newer."), /options\.update failed/);
  assert.deepEqual(runDir(), [second]);
  fail = false;
  // an empty prompt: no folder
  assert.deepEqual(await handle.setPrompt(""), { applied: true });
  assert.deepEqual(runDir(), []);
  assert.deepEqual(s.stored(handle.sessionId).starts.at(-1).options.instructions, { directories: [] });
  assert.deepEqual(await handle.setPrompt("Again."), { applied: true });
  await handle.close();
  assert.deepEqual(runDir(), [], "close removes the folder of the prompt set last");
  await assert.rejects(handle.setPrompt("x"), /The session was closed/);
});

// ---- the name (3.14) --------------------------------------------------------------------------------------------

test("rename: name.set with the name cut to 100 characters, the name as set back, the title from Copilot's event", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.rename("  Renamed  "), "Renamed");
  assert.deepEqual(s.calls.filter(([c]) => c === "name.set").at(-1)[1], { name: "Renamed" });
  await rec.wait((k, p) => k === "update" && p.sessionUpdate === "session_info_update" && p.title === "Renamed", 5000, "the title");
  const long = "L".repeat(150);
  assert.equal(await handle.rename(long), "L".repeat(100), "shortened, not refused");
  await assert.rejects(handle.rename("   "), /The name can't be empty\./);
  await handle.close();
  await assert.rejects(handle.rename("x"), /The session was closed/);
});

test("a session created with a name has it from the start, cut as rename cuts it", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s, { name: "child-" + "c".repeat(120) });
  assert.equal(s.stored(handle.sessionId).starts[0].options.name, ("child-" + "c".repeat(120)).slice(0, 100));
});

// ---- the state after a replay, the to-do rows (3.4, 3.6) --------------------------------------------------------

test("open: after the replay the title (the user's name, else the summary) and the to-do rows, once; the todos signal shows changes", async (t) => {
  const s = await setup(t);
  const cwd = fresh();
  const { handle } = await created(t, s, { cwd });
  assert.equal(await handle.prompt(text("todo")), "end_turn");
  await handle.close();

  // named: the name wins over the summary
  const named = await s.backend.openSession(s.params({ cwd, sessionId: handle.sessionId }));
  const rec = record(named);
  await named.start();
  const state = rec.updates().filter((u) => ["session_info_update", "plan"].includes(u.sessionUpdate));
  assert.deepEqual(state, [{ sessionUpdate: "plan", entries: [{ content: "Read a.txt", status: "completed" }, { content: "Sum up", status: "in_progress" }] }], "no name and no summary yet: no title");
  assert.equal(await named.rename("Mine"), "Mine");
  // the same rows again on the signal: nothing new; new rows: a plan update
  assert.equal(await named.prompt(text("todo")), "end_turn");
  await sleep(150);
  assert.equal(rec.updates().filter((u) => u.sessionUpdate === "plan").length, 1, "the rows did not change");
  await named.close();

  const again = await s.backend.openSession(s.params({ cwd, sessionId: handle.sessionId }));
  const rec2 = record(again);
  await again.start();
  assert.deepEqual(rec2.updates().filter((u) => u.sessionUpdate === "session_info_update"), [{ sessionUpdate: "session_info_update", title: "Mine" }]);
  assert.ok(s.calls.some(([c]) => c === "name.get"));
});

test("the todos signal reads the rows and shows them as a plan; a summary titles a session without a name", async (t) => {
  const s = await setup(t, { scenario: scenario({ more: `early: [{ sessionUpdate: "session_info_update", title: "Summed up" }],` }) });
  const cwd = fresh();
  const { handle, rec } = await created(t, s, { cwd });
  assert.equal(await handle.prompt(text("todo")), "end_turn");
  await rec.wait((k, u) => k === "update" && u.sessionUpdate === "plan", 5000, "the plan");
  assert.deepEqual(rec.updates().find((u) => u.sessionUpdate === "plan").entries.map((e) => e.status), ["completed", "in_progress"]);
  await handle.close();
  const opened = await s.backend.openSession(s.params({ cwd, sessionId: handle.sessionId }));
  const rec2 = record(opened);
  await opened.start();
  assert.deepEqual(rec2.updates().filter((u) => u.sessionUpdate === "session_info_update").map((u) => u.title), ["Summed up"]);
});

// ---- the keeper's inputs (3.29) ---------------------------------------------------------------------------------

test("the keeper's inputs: the meter's figures live, the checkpoint in the history file for the model of the header, \"\" read as any model", async (t) => {
  const s = await setup(t, { scenario: scenario({ model: "", more: `startupModel: "m-a",` }) });
  // a folder named by a UUID: the double takes it as the session id, which usage.mjs requires
  const cwd = path.join(fresh(), randomUUID());
  mkdirSync(cwd);
  const { handle, rec } = await created(t, s, { cwd });
  assert.equal(handle.sessionId, path.basename(cwd));
  const modelOf = () => cur(handle.configOptions).model;
  assert.equal(modelOf(), "", "not known before the first turn");
  assert.equal(await readCacheExpiry(handle.sessionId, { copilotHome: s.home, modelId: modelOf() }), null, "no checkpoint yet");
  const t0 = Date.now();
  assert.equal(await handle.prompt(text("usage")), "end_turn");
  assert.deepEqual(rec.updates().filter((u) => u.sessionUpdate === "usage_update"), [{ sessionUpdate: "usage_update", used: 120000, size: 200000 }]);
  // "" reads the entry of any model, as "auto" does
  const any = await readCacheExpiry(handle.sessionId, { copilotHome: s.home, modelId: "" });
  assert.equal(any.modelId, "m-a");
  assert.ok(any.expiresAt >= t0 + 290000 && any.expiresAt <= Date.now() + 300000);
  await until(() => modelOf() === "m-a", 5000, "the model named");
  assert.deepEqual(await readCacheExpiry(handle.sessionId, { copilotHome: s.home, modelId: modelOf() }), any);
  assert.equal(await readCacheExpiry(handle.sessionId, { copilotHome: s.home, modelId: "m-b" }), null, "another model's cache is not this one");
});

test("busy: a turn the app did not start is told as busy, then not busy", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.prompt(text("theirs")), "end_turn");
  await until(() => rec.of("busy").length === 2, 5000, "the other turn's start and end");
  assert.deepEqual(rec.of("busy"), [{ busy: true }, { busy: false }]);
  assert.equal(handle.busy, false);
  assert.match(textOf(rec.updates()), /Mine\.Theirs\./);
});
