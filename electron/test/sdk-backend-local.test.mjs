// Tests for the local Ollama models of backend/sdk-backend.mjs on the double (sdk-backend-helper.mjs; design
// 2026-12-05-ollama-local-models, 5.2): the discovery chain (sdk-local.mjs) runs with the first read of a session's
// options, after a create and after a resume, and its models follow the Copilot ones in the Model select. The
// scripted runtime plays the Ollama adapter (its `ollama` option); where it cannot answer as a test needs, a session
// RPC is answered in its place (spyRpc's impl, named in the test).
import assert from "node:assert/strict";
import { test } from "node:test";
import { created, record, scenarioFile, settledState, setup as setupWith, sleep, spyRpc, until } from "./sdk-backend-helper.mjs";

const GEMMA = "ollama-http-127.0.0.1-11434/gemma4:12b";
const BASAL = "ollama-http-127.0.0.1-11434/basal";
const select = (id, currentValue, values) => ({ id, name: id, type: "select", currentValue, options: values.map((v) => ({ value: v, name: v.toUpperCase() })) });

/** A scenario with two Copilot models (m-a runs) and the runtime's Ollama adapter: gemma4:12b calls tools, basal
 *  does not; the Copilot models have efforts. Prompts: "auto model" (the runtime moves the session to m-b by
 *  itself), "wait" (a chunk, a pause, a chunk: a switch during it is deferred), "wait move" ("wait" with a move to m-a
 *  by the runtime before its second chunk), "move wait" ("wait" after a move to m-b by the runtime), "fail" (a chunk, then the turn fails), anything else one answer. `ollama` is more of that option ("down: true"), `more` more scenario source ("overflow: ..."). */
function scenario(ollama = "", more = "") {
  return scenarioFile(`{
    ${more}
    configOptions: ${JSON.stringify([select("mode", "interactive", ["interactive", "plan", "autopilot"]), select("model", "m-a", ["m-a", "m-b"]), select("reasoning_effort", "medium", ["low", "medium", "high"])])},
    ollama: { models: [{ name: "gemma4:12b", toolCalls: true, contextWindow: 128000 }, { name: "basal", toolCalls: false, contextWindow: 8192 }], ${ollama} },
    prompts: (text, n) => {
      const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
      if (text === "auto model") return [{ switch: { modelId: "m-b", source: "automatic" } }, chunk("Done."), { end: "end_turn" }];
      if (text === "wait") return [chunk("Working"), { wait: 600 }, chunk(" done."), { end: "end_turn" }];
      if (text === "wait move") return [chunk("Working"), { wait: 600 }, { switch: { modelId: "m-a", source: "automatic" } }, chunk(" done."), { end: "end_turn" }];
      if (text === "move wait") return [{ switch: { modelId: "m-b", source: "automatic" } }, chunk("Working"), { wait: 600 }, chunk(" done."), { end: "end_turn" }];
      if (text === "fail") return [chunk("Trying"), { error: "The model failed." }];
      return [chunk("Answer."), { end: "end_turn" }];
    },
  }`);
}

/** A backend with the feature on unless `localModels` says otherwise; its discoveries in `found`, its session RPCs
 *  in `calls` (spyRpc). */
async function setup(t, { sc = scenario(), impl = {}, ...deps } = {}) {
  const calls = [];
  const found = [];
  const s = await setupWith(t, {
    scenario: sc,
    wrap: { session: { rpc: spyRpc(calls, impl) } },
    localModels: () => ({ enabled: true }),
    onLocalDiscovery: (d) => found.push(d),
    ...deps,
  });
  return { ...s, calls, found };
}

const modelValues = (options) => options.find((o) => o.id === "model").options.map((o) => o.value);
const providerCalls = (calls) => calls.filter(([p]) => p.startsWith("providers.") || p.startsWith("provider."));

test("a new session lists the tool-capable Ollama models", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  const values = modelValues(handle.configOptions);
  assert.deepEqual(values, ["m-a", "m-b", GEMMA], "after the Copilot models; basal calls no tools");
  assert.ok(!values.includes(BASAL));
  assert.equal(handle.configOptions.find((o) => o.id === "model").options.at(-1).name, "gemma4:12b (local, free)");
  assert.deepEqual(handle.localModels, [{ id: GEMMA, name: "gemma4:12b", contextWindow: 128000 }]);
  assert.equal(s.found.length, 1);
  assert.equal(s.found[0].found, true);
  assert.equal(typeof s.found[0].at, "number");
  assert.deepEqual(s.found[0].models, [{ id: GEMMA, name: "gemma4:12b", contextWindow: 128000 }]);
  await handle.close();
});

test("feature off makes no providers call", async (t) => {
  const s = await setup(t, { localModels: () => ({ enabled: false }) });
  const { handle } = await created(t, s);
  assert.deepEqual(providerCalls(s.calls), []);
  assert.deepEqual(modelValues(handle.configOptions), ["m-a", "m-b"]);
  assert.deepEqual(handle.localModels, []);
  assert.deepEqual(s.found, [], "no chain ran");
  await handle.close();
});

test("the default is off: a backend without the dep makes no providers call", async (t) => {
  const calls = [];
  const s = await setupWith(t, { scenario: scenario(), wrap: { session: { rpc: spyRpc(calls) } } });
  const { handle } = await created(t, s);
  assert.deepEqual(providerCalls(calls), []);
  await handle.close();
});

test("Ollama down: only Copilot models, found false, start() resolves", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const s = await setup(t, { sc: scenario("down: true") });
  const { handle } = await created(t, s);
  assert.deepEqual(modelValues(handle.configOptions), ["m-a", "m-b"]);
  assert.equal(s.found.length, 1);
  assert.equal(s.found[0].found, false);
  assert.deepEqual(s.found[0].models, []);
  assert.equal(warn.mock.calls.filter((c) => String(c.arguments[0]).startsWith("[sdk] local models")).length, 0, "no instance is no error");
  await handle.close();
});

test("a resumed session gets the chain again; provider.add is not called again for what the session holds", async (t) => {
  // the scripted runtime's resume starts without the local models; here it says the session holds both (the real
  // runtime may keep them across a resume: unmeasured, design 5.2)
  let resumed = false;
  const impl = {
    "providers.models.prepareConfiguration": async (p, call) => {
      const plan = await call(p);
      return resumed ? { ...plan, providerDisposition: "alreadyConfigured", modelDisposition: "alreadyConfigured" } : plan;
    },
  };
  const s = await setup(t, { impl });
  const { handle } = await created(t, s);
  await handle.prompt([{ type: "text", text: "x" }]); // stored: its next open is a resume
  await handle.close();
  resumed = true;
  const again = await s.backend.openSession(s.params({ cwd: handle.cwd, sessionId: handle.sessionId }));
  await again.start();
  assert.ok(modelValues(again.configOptions).includes(GEMMA));
  assert.deepEqual(again.localModels, [{ id: GEMMA, name: "gemma4:12b", contextWindow: 128000 }]);
  assert.equal(s.calls.filter(([p]) => p === "provider.add").length, 1, "only the create's");
  assert.equal(s.calls.filter(([p]) => p === "providers.getCatalog").length, 2, "one chain per open");
  assert.equal(s.found.length, 2);
  await again.close();
});

test("two sessions keep their own lists", async (t) => {
  // the first chain to ask finds the feature on, the other one off: whichever it is, only that session lists gemma
  let asked = 0;
  const s = await setup(t, { localModels: () => ({ enabled: ++asked === 1 }) });
  const [a, b] = await Promise.all([created(t, s), created(t, s)]);
  const [on, off] = modelValues(a.handle.configOptions).includes(GEMMA) ? [a, b] : [b, a];
  assert.ok(!modelValues(off.handle.configOptions).includes(GEMMA));
  assert.deepEqual(on.handle.localModels.map((m) => m.id), [GEMMA]);
  assert.deepEqual(off.handle.localModels, []);
  assert.equal(asked, 2);
  assert.equal(s.found.length, 1);
  await Promise.all([a.handle.close(), b.handle.close()]);
});

test('a switch to the local model emits "local"; back to a Copilot model emits null', async (t) => {
  const s = await setup(t);
  const handle = await s.backend.createSession(s.params());
  const local = [];
  handle.on("local", (p) => local.push(p));
  record(handle);
  await handle.start();
  assert.deepEqual(local, [], "the session runs on a Copilot model");
  await handle.setConfigOption("model", GEMMA);
  assert.equal(handle.configOptions.find((o) => o.id === "model").currentValue, GEMMA);
  assert.deepEqual(local, [{ modelId: GEMMA }]);
  await handle.setConfigOption("model", "m-b");
  assert.deepEqual(local, [{ modelId: GEMMA }, { modelId: null }]);
  await handle.close();
});

test("a local model is a listed model: its entry says no vision, no efforts", async (t) => {
  // the entry provider.add answered (vision false, no supportedReasoningEfforts), as a Copilot model's would
  const s = await setup(t);
  const { handle } = await created(t, s);
  assert.equal(handle.capabilities.images, true, "m-a lists no vision flag");
  await handle.setConfigOption("model", GEMMA);
  assert.equal(handle.capabilities.images, false, "gemma's entry declares no vision");
  await assert.rejects(handle.setConfigOption("reasoning_effort", "low"), /this model has no reasoning effort levels/);
  assert.ok(!s.calls.some(([p, params]) => p === "model.switchTo" && params?.reasoningEffort), "no effort went out");
  await handle.close();
});

test("a switch to a local model nobody can confirm names the model by its entry's name", async (t) => {
  // the conversation does not fit gemma's window; the answer here names no display name, so the handle's list does
  const s = await setup(t, {
    sc: scenario("", `overflow: { tokens: 150000, limits: { ${JSON.stringify(GEMMA)}: 1000 } },`),
    impl: {
      "model.switchTo": async (p, call) => {
        const r = await call(p);
        return r?.confirmation ? { ...r, confirmation: { ...r.confirmation, targetModelDisplayName: undefined } } : r;
      },
    },
  });
  const { handle } = await created(t, s);
  await assert.rejects(handle.setConfigOption("model", GEMMA), /^Error: Copilot did not switch to gemma4:12b: /);
  await handle.close();
});

/** A new session of `s` switched to gemma, its "local" events in `local` from before its start(). */
async function onGemma(s) {
  const handle = await s.backend.createSession(s.params());
  const local = [];
  handle.on("local", (p) => local.push(p));
  const rec = record(handle);
  await handle.start();
  await handle.setConfigOption("model", GEMMA);
  return { handle, rec, local };
}

test('a model change the runtime makes by itself away from the local model emits no "local"', async (t) => {
  // design 5.2: the session stays on its local model; main keeps it (task 4 switches back or holds)
  const s = await setup(t);
  const { handle, local } = await onGemma(s);
  await handle.prompt([{ type: "text", text: "auto model" }]);
  await until(() => handle.configOptions.find((o) => o.id === "model").currentValue === "m-b", 5000, "the runtime's move");
  await sleep(100); // the refresh after it (getCurrent) has come too
  assert.deepEqual(local, [{ modelId: GEMMA }]);
  await handle.close();
});

test("the drain of the app's own deferred switch away from the local model emits null", async (t) => {
  const s = await setup(t);
  const { handle, rec, local } = await onGemma(s);
  const turn = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, p) => k === "update" && p.sessionUpdate === "agent_message_chunk", 5000, "the turn");
  await handle.setConfigOption("model", "m-b");
  assert.deepEqual(local, [{ modelId: GEMMA }], "deferred: nothing changed yet");
  await turn;
  await until(() => local.length === 2, 5000, "the drain");
  assert.deepEqual(local, [{ modelId: GEMMA }, { modelId: null }]);
  await handle.close();
});

test('a resume whose model is a local one emits "local" with it during start()', async (t) => {
  const s = await setup(t);
  const { handle } = await onGemma(s);
  await handle.prompt([{ type: "text", text: "x" }]); // stored: its next open is a resume
  await handle.close();
  const again = await s.backend.openSession(s.params({ cwd: handle.cwd, sessionId: handle.sessionId }));
  const local = [];
  again.on("local", (p) => local.push(p));
  await again.start();
  assert.deepEqual(local, [{ modelId: GEMMA }]);
  await again.close();
});

test('a resume the runtime deselects the local model of emits no "local"', async (t) => {
  const s = await setup(t, { sc: scenario("resumeDeselects: true") });
  const { handle } = await onGemma(s);
  await handle.prompt([{ type: "text", text: "x" }]);
  await handle.close();
  const again = await s.backend.openSession(s.params({ cwd: handle.cwd, sessionId: handle.sessionId }));
  const local = [];
  again.on("local", (p) => local.push(p));
  await again.start();
  await sleep(200); // the deselect is a live event; give it time to come
  assert.deepEqual(local, []);
  await again.close();
});

/** `onGemma`, then the runtime moves the session to m-b by itself (no "local"). */
async function movedOff(s) {
  const on = await onGemma(s);
  await on.handle.prompt([{ type: "text", text: "auto model" }]);
  await until(() => on.handle.configOptions.find((o) => o.id === "model").currentValue === "m-b", 5000, "the runtime's move");
  return on;
}
const turnRuns = (rec) => rec.wait((k, p) => k === "update" && p.sessionUpdate === "agent_message_chunk", 5000, "the turn");

test('after an unasked move off the local model, an effort set emits no "local"', async (t) => {
  const s = await setup(t);
  const { handle, local } = await movedOff(s);
  await handle.setConfigOption("reasoning_effort", "high");
  assert.ok(s.calls.some(([p, params]) => p === "model.switchTo" && params?.modelId === "m-b" && params?.reasoningEffort === "high"), "the switch named m-b");
  assert.deepEqual(local, [{ modelId: GEMMA }]);
  await handle.close();
});

test('after an unasked move off the local model, a Context change emits no "local"', async (t) => {
  const s = await setup(t);
  const { handle, local } = await movedOff(s);
  await handle.setContextTier("long_context");
  assert.ok(s.calls.some(([p, params]) => p === "model.switchTo" && params?.modelId === "m-b" && params?.contextTier === "long_context"), "the switch named m-b");
  assert.deepEqual(local, [{ modelId: GEMMA }]);
  await handle.close();
});

test('after an unasked move off the local model, a deferred tier and effort switch drained emits no "local"', async (t) => {
  // the move during the turn: a turn after it would go back to gemma first (the pin, task 4)
  const s = await setup(t);
  const { handle, rec, local } = await onGemma(s);
  const turn = handle.prompt([{ type: "text", text: "move wait" }]);
  await turnRuns(rec);
  await until(() => handle.configOptions.find((o) => o.id === "model").currentValue === "m-b", 5000, "the runtime's move");
  await handle.setConfigOption("reasoning_effort", "low");
  await handle.setContextTier("long_context");
  await turn;
  // both drained: two root session.model_change of source "sdk" after the runtime's move
  const drains = () => s.w.raw.filter((e) => e.type === "session.model_change" && !e.agentId && e.data?.source === "sdk").length;
  await until(() => drains() === 3, 5000, "the drains"); // gemma's switch, then the effort's and the tier's
  await sleep(100);
  assert.deepEqual(local, [{ modelId: GEMMA }]);
  await handle.close();
});

test("a queued choice of a Copilot model emits null at its drain; an unasked move before it does not", async (t) => {
  const s = await setup(t);
  const { handle, rec, local } = await onGemma(s);
  const said = []; // the last model change the runtime had sent when each "local" came
  handle.on("local", () => said.push(s.w.raw.filter((e) => e.type === "session.model_change").at(-1)?.data));
  const turn = handle.prompt([{ type: "text", text: "wait move" }]);
  await turnRuns(rec);
  await handle.setConfigOption("model", "m-b"); // deferred
  await turn;
  await until(() => local.length === 2, 5000, "the drain");
  assert.deepEqual(local, [{ modelId: GEMMA }, { modelId: null }]);
  assert.deepEqual([said[0].newModel, said[0].source], ["m-b", "sdk"], "null came at the drain, not at the runtime's move to m-a");
  assert.ok(s.w.raw.some((e) => e.type === "session.model_change" && e.data?.newModel === "m-a" && e.data?.source === "automatic"), "the move came");
  await handle.close();
});

// ---- the hold of a session pinned to a local model (design 5.2: it never runs a turn on another model unless the
// owner picks one) -------------------------------------------------------------------------------------------------

const HOLD_TEXT = "The local model gemma4:12b is not available: start Ollama, or pick another model.";
const text = (t) => [{ type: "text", text: t }];
const current = (handle) => handle.configOptions.find((o) => o.id === "model").currentValue;
const switchesTo = (calls, id, from = 0) => calls.slice(from).filter(([p, params]) => p === "model.switchTo" && params?.modelId === id);
const userMessages = (s) => s.w.raw.filter((e) => e.type === "user.message" && !e.agentId).length;

/** Ollama as the session's discover sees it: up until `down` is set (a test cannot change the scenario's own
 *  option between a create and a resume of one runtime). */
function ollamaSwitch() {
  const o = { down: false };
  o.impl = { "providers.discover": (p, call) => (o.down ? Promise.resolve({ outcome: { code: "unreachable" }, instances: [] }) : call(p)) };
  return o;
}

/** A session that ran a turn on gemma, closed: its next open is a resume. */
async function storedOnGemma(s) {
  const { handle } = await onGemma(s);
  await handle.prompt(text("x"));
  await handle.close();
  return handle;
}

/** The resume of `stored` with main's pin, its "hold" and "local" events recorded from before its start(). */
async function resumePinned(s, stored, localPin = GEMMA) {
  const handle = await s.backend.openSession(s.params({ cwd: stored.cwd, sessionId: stored.sessionId, localPin }));
  const holds = [];
  const local = [];
  handle.on("hold", (p) => holds.push(p));
  handle.on("local", (p) => local.push(p));
  const rec = record(handle);
  await handle.start();
  return { handle, rec, holds, local };
}

/** A pinned session resumed while Ollama is down: held, once the check after its start() ran. The runtime leaves the
 *  session on no model (resumeDeselects), as the real one does for a model it does not have. */
async function heldSession(t, deps = {}) {
  const ollama = ollamaSwitch();
  const s = await setup(t, { sc: scenario("resumeDeselects: true"), impl: ollama.impl, ...deps });
  const stored = await storedOnGemma(s);
  ollama.down = true;
  const from = s.calls.length;
  const on = await resumePinned(s, stored);
  await until(() => on.holds.length === 1, 5000, "the hold");
  return { s, ollama, from, ...on };
}

test("a pinned session resumes on its local model", async (t) => {
  const s = await setup(t, { sc: scenario("resumeDeselects: true") });
  const stored = await storedOnGemma(s);
  const from = s.calls.length;
  const { handle, holds } = await resumePinned(s, stored);
  await until(() => current(handle) === GEMMA, 5000, "the switch back to gemma");
  assert.equal(switchesTo(s.calls, GEMMA, from).length, 1, "one model.switchTo");
  assert.equal(handle.localHold, null);
  assert.deepEqual(holds, []);
  assert.equal(await handle.prompt(text("y")), "end_turn");
  assert.equal(current(handle), GEMMA);
  await handle.close();
});

test("Ollama down at resume holds the turn", async (t) => {
  const { s, handle, holds, rec, from } = await heldSession(t);
  assert.deepEqual(holds, [{ held: true, modelId: GEMMA, name: "gemma4:12b" }]);
  assert.deepEqual(handle.localHold, { modelId: GEMMA, name: "gemma4:12b" });
  // the Model select shows the pin, not available, as current: every Copilot model is a choice (design 5.2)
  const select = handle.configOptions.find((o) => o.id === "model");
  assert.equal(select.currentValue, GEMMA);
  assert.deepEqual(select.options.at(-1), { value: GEMMA, name: "gemma4:12b (local, not available)" });
  assert.ok(select.options.some((o) => o.value === "m-a") && select.options.some((o) => o.value === "m-b"));
  const told = rec.of("update").filter((u) => u.sessionUpdate === "config_option_update").at(-1);
  assert.equal(told?.configOptions.find((o) => o.id === "model").currentValue, GEMMA, "the window was told");
  const before = userMessages(s);
  const turn = handle.prompt(text("y"));
  const second = handle.prompt(text("z"));
  await sleep(200);
  assert.equal(await settledState(turn), "pending");
  assert.equal(await settledState(second), "pending");
  assert.equal(userMessages(s), before, "nothing was sent");
  assert.deepEqual(switchesTo(s.calls, "m-a", from), [], "no switch to a Copilot model");
  assert.equal(rec.of("notice").filter((n) => n.text === HOLD_TEXT).length, 1, "one notice per hold");
  await handle.close();
  await assert.rejects(turn, /closed/);
  await assert.rejects(second, /closed/);
});

test("a Stop settles a held turn unread", async (t) => {
  const { s, handle } = await heldSession(t);
  const before = userMessages(s);
  let unread = 0;
  const turn = handle.prompt(text("y"), { onUnread: () => unread++ });
  await sleep(50);
  await handle.cancel();
  assert.equal(await turn, "cancelled");
  assert.equal(unread, 1);
  assert.equal(userMessages(s), before);
  assert.ok(handle.localHold, "a Stop ends no hold");
  await handle.close();
});

test("picking another model releases the hold", async (t) => {
  const { s, handle, holds, local, from } = await heldSession(t);
  const turn = handle.prompt(text("y"));
  await sleep(50);
  await handle.setConfigOption("model", "m-b");
  assert.equal(await turn, "end_turn");
  assert.equal(current(handle), "m-b");
  assert.equal(switchesTo(s.calls, "m-b", from).length, 1);
  assert.deepEqual(switchesTo(s.calls, GEMMA, from), []);
  assert.deepEqual(local, [{ modelId: null }]);
  assert.deepEqual(holds, [
    { held: true, modelId: GEMMA, name: "gemma4:12b" },
    { held: false, modelId: GEMMA, name: "gemma4:12b" },
  ]);
  assert.equal(handle.localHold, null);
  const select = handle.configOptions.find((o) => o.id === "model");
  assert.equal(select.currentValue, "m-b");
  assert.ok(!select.options.some((o) => o.value === GEMMA), "no entry for the pin once the hold ended");
  await handle.close();
});

test("picking the pinned model again keeps the hold", async (t) => {
  const { s, handle, holds, local, from } = await heldSession(t);
  const turn = handle.prompt(text("y"));
  await handle.setConfigOption("model", GEMMA);
  await sleep(100);
  assert.equal(await settledState(turn), "pending");
  assert.deepEqual(s.calls.slice(from).filter(([p]) => p === "model.switchTo"), [], "no switch went out");
  assert.deepEqual(holds, [{ held: true, modelId: GEMMA, name: "gemma4:12b" }]);
  assert.deepEqual(local, []);
  await handle.close();
  await assert.rejects(turn, /closed/);
});

test("the model coming back releases the hold", async (t) => {
  const { s, ollama, handle, holds, from } = await heldSession(t);
  const first = handle.prompt(text("y"));
  await sleep(50);
  ollama.down = false;
  const second = handle.prompt(text("z")); // the chain runs again
  assert.deepEqual(await Promise.all([first, second]), ["end_turn", "end_turn"]);
  assert.equal(switchesTo(s.calls, GEMMA, from).length, 1);
  assert.deepEqual(switchesTo(s.calls, "m-a", from), []);
  assert.equal(current(handle), GEMMA);
  assert.deepEqual(holds.map((h) => h.held), [true, false]);
  await handle.close();
});

test("a held turn goes once the retry finds the model", async (t) => {
  const { s, ollama, handle, holds, from } = await heldSession(t, { localRetryMs: 100 });
  const turn = handle.prompt(text("y"));
  await sleep(50);
  ollama.down = false;
  assert.equal(await turn, "end_turn");
  assert.equal(switchesTo(s.calls, GEMMA, from).length, 1);
  assert.deepEqual(holds.map((h) => h.held), [true, false]);
  await handle.close();
});

test("feature off at resume holds a pinned session", async (t) => {
  let enabled = true;
  const s = await setup(t, { localModels: () => ({ enabled }) });
  const stored = await storedOnGemma(s);
  enabled = false;
  const { handle, holds } = await resumePinned(s, stored);
  await until(() => holds.length === 1, 5000, "the hold");
  assert.deepEqual(handle.localHold, { modelId: GEMMA, name: "gemma4:12b" });
  const turn = handle.prompt(text("y"));
  await sleep(100);
  assert.equal(await settledState(turn), "pending");
  await handle.close();
  await assert.rejects(turn, /closed/);
});

test("a turn error on a local model does not switch", async (t) => {
  const s = await setup(t);
  const { handle } = await onGemma(s);
  const from = s.calls.length;
  await assert.rejects(handle.prompt(text("fail")), /The model failed/);
  await sleep(100);
  assert.deepEqual(s.calls.slice(from).filter(([p]) => p === "model.switchTo"), []);
  assert.equal(current(handle), GEMMA);
  await handle.close();
});

test("after the runtime moved a session off its local model, the next turn switches back first", async (t) => {
  const s = await setup(t);
  const { handle } = await movedOff(s);
  const from = s.calls.length;
  const raw = s.w.raw.length;
  assert.equal(await handle.prompt(text("y")), "end_turn");
  assert.equal(switchesTo(s.calls, GEMMA, from).length, 1);
  const after = s.w.raw.slice(raw);
  const back = after.findIndex((e) => e.type === "session.model_change" && e.data?.newModel === GEMMA);
  const sent = after.findIndex((e) => e.type === "user.message" && !e.agentId);
  assert.ok(back >= 0 && back < sent, "the switch came before the turn's message");
  assert.equal(current(handle), GEMMA);
  await handle.close();
});

test("the owner's choice queued before a switch back to the pin wins", async (t) => {
  // the switch back is asked for (a prompt finds gemma again) while the owner's switch to m-b is still under way:
  // it must not go out after it and undo the owner's choice
  const ollama = ollamaSwitch();
  const impl = {
    ...ollama.impl,
    "model.switchTo": async (p, call) => {
      if (p?.modelId === "m-b") await sleep(300);
      return call(p);
    },
  };
  const s = await setup(t, { sc: scenario("resumeDeselects: true"), impl });
  const stored = await storedOnGemma(s);
  ollama.down = true;
  const { handle, local } = await resumePinned(s, stored);
  await until(() => handle.localHold, 5000, "the hold");
  const choice = handle.setConfigOption("model", "m-b");
  await until(() => switchesTo(s.calls, "m-b").length === 1, 5000, "the owner's switch under way");
  const from = s.calls.length;
  ollama.down = false;
  const turn = handle.prompt(text("y")); // looks for gemma again: found, its switch back queues behind the owner's
  await choice;
  assert.equal(await turn, "end_turn");
  await sleep(100);
  assert.deepEqual(switchesTo(s.calls, GEMMA, from), [], "no switch back after the owner's choice");
  assert.equal(current(handle), "m-b");
  assert.deepEqual(local.at(-1), { modelId: null });
  assert.equal(handle.localHold, null);
  await handle.close();
});
