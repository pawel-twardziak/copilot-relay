// Tests for electron/context-tier.mjs: the context window tier (200k / 1M) and its per-session store.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { contextOption, createTierStore, effectiveTier, isContextChoice, longContextSwitch, saveAndReopen, switchTier, withContextOption } from "../context-tier.mjs";

let dir;
let file;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tier-test-"));
  file = path.join(dir, "sub", "context-tiers.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("effectiveTier: override wins, then the Settings default, then 200k", () => {
  assert.equal(effectiveTier("long_context", "default"), "long_context");
  assert.equal(effectiveTier("default", "long_context"), "default");
  assert.equal(effectiveTier(null, "long_context"), "long_context");
  assert.equal(effectiveTier("inherit", "long_context"), "long_context");
  assert.equal(effectiveTier(undefined, "bogus"), "default");
  assert.equal(effectiveTier("bogus", undefined), "default");
});

test("contextOption labels the Default entry with the Settings value", () => {
  const o = contextOption(null, "long_context");
  assert.equal(o.id, "context_tier");
  assert.equal(o.name, "Context");
  assert.equal(o.type, "select");
  assert.equal(o.currentValue, "inherit");
  assert.deepEqual(
    o.options.map((x) => [x.value, x.name]),
    [
      ["inherit", "Default (1M)"],
      ["default", "200k"],
      ["long_context", "1M"],
    ],
  );
  assert.equal(contextOption("default", undefined).currentValue, "default");
  assert.equal(contextOption(null, undefined).options[0].name, "Default (200k)");
});

test("the Context select's wording speaks of a restart only while the handle cannot switch live (task 4.2)", () => {
  const restarts = contextOption(null, "default");
  assert.match(restarts.description, / Changing it restarts this session's Copilot, unless Copilot can switch it for the current model\.$/);
  assert.equal(restarts._meta, undefined);
  const live = contextOption(null, "default", true);
  assert.equal(live.description, "Context window for this session. 1M needs a model with a long-context tier (e.g. Claude Sonnet 5.5) and may cost more.");
  assert.deepEqual(live._meta, { liveSwitch: true }, "the window's line after a change names no restart");
  assert.deepEqual({ ...live, description: null, _meta: null }, { ...restarts, description: null, _meta: null }, "nothing else differs");
  const view = withContextOption([{ id: "model" }], null, "default", "long_context", true);
  assert.deepEqual(view.at(-1)._meta, { liveSwitch: true });
  assert.equal(view.at(-1).currentValue, "long_context", "the live tier still shows");
  assert.match(withContextOption([{ id: "model" }], null, "default", "long_context").at(-1).description, /restarts/, "without the flag: the restart wording");
});

test("withContextOption appends the select once and keeps Copilot's options", () => {
  const model = { id: "model", type: "select", options: [] };
  const out = withContextOption([model, { id: "context_tier" }], null, "default");
  assert.deepEqual(
    out.map((o) => o.id),
    ["model", "context_tier"],
  );
  assert.equal(out[0], model);
  assert.equal(out[1].name, "Context");
  assert.deepEqual(
    withContextOption(null, null, "default").map((o) => o.id),
    ["context_tier"],
  );
});

test("withContextOption leaves every option of Copilot's alone, one that looks like a context option too (the SDK has none)", () => {
  const model = { id: "model", type: "select", options: [{ value: "a" }, { value: "b" }] };
  const lookalike = { id: "context_size", type: "select", currentValue: "long_context", options: [{ value: "default" }, { value: "long_context" }] };
  const out = withContextOption([model, lookalike], null, "default");
  assert.deepEqual(
    out.map((o) => o.id),
    ["model", "context_size", "context_tier"],
  );
  assert.equal(out[1], lookalike);
  assert.equal(out.at(-1).currentValue, "inherit", "its value is not taken for the tier Copilot runs with");
});

test("withContextOption takes the handle's live tier", () => {
  const model = { id: "model", currentValue: "m" };
  const ctx = (options) => options.find((o) => o.id === "context_tier").currentValue;
  assert.equal(ctx(withContextOption([model], null, "default", "long_context")), "long_context", "Copilot runs the long one");
  assert.equal(ctx(withContextOption([model], null, "default", "default")), "inherit", "the same: Default stays");
  assert.equal(ctx(withContextOption([model], "long_context", "default", "default")), "default", "reset by Copilot");
  assert.equal(ctx(withContextOption([model], "long_context", "default", null)), "long_context", "nothing reported: the stored one");
  assert.equal(ctx(withContextOption([model], "long_context", "default", "huge")), "long_context", "not a tier: the stored one");
});

test("store: set, get, inherit removes, copy, delete, and a new instance sees the same", () => {
  const s = createTierStore(file);
  s.set("a", "long_context");
  s.set("b", "default");
  assert.equal(s.get("a"), "long_context");
  assert.equal(s.get("b"), "default");
  s.set("b", "inherit");
  assert.equal(s.get("b"), null);
  s.set("b", "bogus");
  assert.equal(s.get("b"), null);
  s.copy("a", "c");
  assert.equal(s.get("c"), "long_context");
  s.copy("missing", "c");
  assert.equal(s.get("c"), null);
  s.delete("a");
  assert.equal(s.get("a"), null);
  s.set("d", "long_context");
  assert.equal(createTierStore(file).get("d"), "long_context");
});

test("store: a missing, empty or corrupt file reads as no overrides", () => {
  const s = createTierStore(file);
  assert.equal(s.get("x"), null);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  assert.equal(s.get("x"), null);
  fs.writeFileSync(file, "{not json");
  assert.equal(s.get("x"), null);
  fs.writeFileSync(file, "[1,2]");
  assert.equal(s.get("0"), null);
  s.set("x", "long_context");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { x: "long_context" });
});

test("isContextChoice accepts the select's values only", () => {
  for (const v of ["inherit", "default", "long_context"]) assert.equal(isContextChoice(v), true);
  for (const v of ["", "1M", null, undefined, 1, "Default"]) assert.equal(isContextChoice(v), false);
});

test("store: copy and delete are best-effort, set reports a failed write", () => {
  fs.writeFileSync(path.join(dir, "sub"), "a file where the folder should be");
  const s = createTierStore(file);
  assert.doesNotThrow(() => s.copy("a", "b"));
  assert.doesNotThrow(() => s.delete("a"));
  assert.throws(() => s.set("a", "long_context"));
});

function fakeSwitch({ refusal = null, closeError = null, saved = null, storeFile = file, live = undefined } = {}) {
  const store = createTierStore(storeFile);
  if (saved) store.set("s1", saved);
  let closed = 0;
  const run = (value) =>
    switchTier({
      sessionId: "s1",
      value,
      tiers: store,
      refusal: () => refusal,
      close: async () => {
        closed++;
        if (closeError) throw closeError;
      },
      live,
    });
  return { store, run, closed: () => closed };
}

test("switchTier live: sets Copilot's option, saves the override, closes nothing", async () => {
  const seen = [];
  const f = fakeSwitch({ live: async () => (seen.push(f.store.get("s1")), [{ id: "model" }]) });
  assert.deepEqual(await f.run("long_context"), { configOptions: [{ id: "model" }] });
  assert.deepEqual(seen, ["long_context"], "saved before the live set");
  assert.equal(f.closed(), 0);
  assert.equal(f.store.get("s1"), "long_context");
});

test("switchTier live: a refusal changes nothing", async () => {
  let called = 0;
  const f = fakeSwitch({ refusal: "busy", saved: "default", live: async () => (called++, []) });
  assert.deepEqual(await f.run("long_context"), { refused: "busy" });
  assert.equal(called, 0);
  assert.equal(f.store.get("s1"), "default");
});

test("switchTier live: a failed set restores the override and is refused, nothing closed", async () => {
  const f = fakeSwitch({ saved: "default", live: async () => { throw new Error("nope"); } });
  assert.deepEqual(await f.run("long_context"), { refused: "nope" });
  assert.equal(f.store.get("s1"), "default");
  assert.equal(f.closed(), 0);
  const g = fakeSwitch({ live: async () => { throw new Error("nope"); }, storeFile: path.join(dir, "g.json") });
  await g.run("inherit");
  assert.equal(g.store.get("s1"), null, "no override before: none after");
});

test("switchTier live: an override that can't be saved is refused before Copilot is asked", async () => {
  fs.writeFileSync(path.join(dir, "sub"), "a file where the folder should be");
  let called = 0;
  const f = fakeSwitch({ live: async () => (called++, []) });
  const res = await f.run("long_context");
  assert.ok(res.refused, "refused");
  assert.equal(called, 0);
});

test("switchTier: a refusal changes nothing and closes nothing", async () => {
  const f = fakeSwitch({ refusal: "Wait until Copilot finishes this turn.", saved: "default" });
  assert.deepEqual(await f.run("long_context"), { refused: "Wait until Copilot finishes this turn." });
  assert.equal(f.closed(), 0);
  assert.equal(f.store.get("s1"), "default");
});

test("switchTier: an unknown value is refused before anything else", async () => {
  const f = fakeSwitch();
  assert.deepEqual(await f.run("1M"), { refused: "Unknown context window: 1M" });
  assert.equal(f.closed(), 0);
});

test("switchTier: saves the override, then closes; the caller reopens", async () => {
  const f = fakeSwitch();
  assert.deepEqual(await f.run("long_context"), { reopen: true });
  assert.equal(f.closed(), 1);
  assert.equal(f.store.get("s1"), "long_context");
});

test("switchTier: a failed close restores the previous override and throws", async () => {
  const f = fakeSwitch({ closeError: new Error("Copilot did not exit"), saved: "default" });
  await assert.rejects(f.run("long_context"), /did not exit/);
  assert.equal(f.store.get("s1"), "default");
  const g = fakeSwitch({ closeError: new Error("stuck"), storeFile: path.join(dir, "other.json") });
  await assert.rejects(g.run("long_context"), /stuck/);
  assert.equal(g.store.get("s1"), null);
});

test("saveAndReopen restores on a failed close", async () => {
  const calls = [];
  const err = new Error("Copilot did not exit");
  await assert.rejects(
    saveAndReopen({
      prev: "old",
      save: () => calls.push("save"),
      restore: (prev) => calls.push(`restore ${prev}`),
      refusal: () => null,
      close: async () => {
        calls.push("close");
        throw err;
      },
    }),
    (e) => e === err,
  );
  assert.deepEqual(calls, ["save", "close", "restore old"]);
});

test("saveAndReopen refuses before saving", async () => {
  const calls = [];
  const res = await saveAndReopen({
    prev: "old",
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    refusal: () => "Wait until Copilot finishes this turn.",
    close: async () => calls.push("close"),
  });
  assert.deepEqual(res, { refused: "Wait until Copilot finishes this turn." });
  assert.deepEqual(calls, []);
});

test("saveAndReopen saves, closes and answers reopen", async () => {
  const calls = [];
  const res = await saveAndReopen({ prev: null, save: () => calls.push("save"), restore: () => calls.push("restore"), refusal: () => null, close: async () => calls.push("close") });
  assert.deepEqual(res, { reopen: true });
  assert.deepEqual(calls, ["save", "close"]);
});

test("longContextSwitch (task 4.1): the tier is stored while the switch is asked for, and kept only when it applied", async () => {
  const store = createTierStore(file);
  store.set("s1", "default");
  const seen = [];
  const applied = await longContextSwitch({ sessionId: "s1", tiers: store, run: async () => (seen.push(store.get("s1")), { applied: true, configOptions: [] }), cancel: async () => assert.fail("no cancel") });
  assert.deepEqual(applied, { applied: true, configOptions: [] });
  assert.deepEqual(seen, ["long_context"], "stored before the switch is asked for");
  assert.equal(store.get("s1"), "long_context");
  // a refusal, a new question, a Stop, a stale question, a switch applied with another tier (tierKept): the old tier
  // again (none before: none after)
  for (const res of [{ refused: "no", configOptions: [] }, { confirm: { id: "q" }, configOptions: [] }, { stopped: true }, null, { applied: true, tierKept: true, configOptions: [] }]) {
    store.set("s1", "default");
    assert.deepEqual(await longContextSwitch({ sessionId: "s1", tiers: store, run: async () => res, cancel: async () => assert.fail("no cancel") }), res);
    assert.equal(store.get("s1"), "default", JSON.stringify(res));
  }
  store.delete("s1");
  await longContextSwitch({ sessionId: "s1", tiers: store, run: async () => ({ refused: "no" }), cancel: async () => null });
  assert.equal(store.get("s1"), null);
  // a throw (the handle ended): put back, and thrown on
  store.set("s1", "default");
  await assert.rejects(longContextSwitch({ sessionId: "s1", tiers: store, run: async () => { throw new Error("The session was closed."); }, cancel: async () => null }), /closed/);
  assert.equal(store.get("s1"), "default");
});

test("longContextSwitch: a tier that cannot be stored asks nothing; the question is answered cancel", async () => {
  fs.writeFileSync(path.join(dir, "sub"), "a file where the folder should be");
  const store = createTierStore(file);
  let asked = 0;
  const res = await longContextSwitch({ sessionId: "s1", tiers: store, run: async () => (asked++, { applied: true }), cancel: async () => ({ cancelled: true, configOptions: [{ id: "model" }] }) });
  assert.ok(res.refused, "refused");
  assert.deepEqual(res.configOptions, [{ id: "model" }], "the options cancel() gave");
  assert.equal(asked, 0);
});
