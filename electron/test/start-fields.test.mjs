// Tests for electron/renderer/start-fields.js: the start fields the delegation card and the New session dialog share.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const { effortEntries, createStartFields } = createRequire(import.meta.url)("../renderer/start-fields.js");

const models = [
  { value: "m-a", name: "Model A", efforts: ["low", "medium", "high"] },
  { value: "m-b", name: "Model B", efforts: ["low", "high"] },
  { value: "m-c", name: "Model C", efforts: [] },
];

test("effortEntries follows the model", () => {
  assert.deepEqual(effortEntries(models, "m-a", []), [["", "default"], ["low", "low"], ["medium", "medium"], ["high", "high"]]);
  assert.deepEqual(effortEntries(models, "m-b", ["medium"]), [["", "default"], ["low", "low"], ["high", "high"]]);
  // "" is the inherited (or default) model: the efforts the caller passed for it
  assert.deepEqual(effortEntries(models, "", ["medium", "high"]), [["", "default"], ["medium", "medium"], ["high", "high"]]);
});

test("effortEntries with no efforts gives only default", () => {
  assert.deepEqual(effortEntries(models, "m-c", ["low"]), [["", "default"]]);
  assert.deepEqual(effortEntries(models, "gone", []), [["", "default"]], "a model not listed");
  assert.deepEqual(effortEntries(models, "", undefined), [["", "default"]], "the default model of the dialog");
  assert.deepEqual(effortEntries(undefined, "m-a", []), [["", "default"]]);
});

// A DOM-less stand-in for the app's h (as in prompt-editor.test.mjs), with what the fields use of a real element:
// listeners that can be fired, replaceChildren, and a select's value that only takes one of its options.
class FakeEl {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.handlers = {};
    this._value = "";
  }
  get value() {
    return this._value;
  }
  set value(v) {
    // a select shows one of its options (a real one selects none for another value; the fields never ask for that)
    if (this.tag === "select" && !this.children.some((o) => o.value === v)) throw new Error(`no option ${v}`);
    this._value = v;
  }
  setAttribute(k, v) {
    if (k === "maxlength") this.maxLength = Number(v);
    else if (k === "value") this._value = v;
    else this[k] = v;
  }
  addEventListener(type, fn) {
    (this.handlers[type] ??= []).push(fn);
  }
  fire(type) {
    for (const fn of this.handlers[type] ?? []) fn();
  }
  append(...kids) {
    for (const k of kids) {
      if (typeof k === "string") this.textContent += k;
      else this.children.push(k);
    }
  }
  replaceChildren(...kids) {
    this.children = [];
    this.textContent = "";
    this.append(...kids);
  }
  click() {
    return this.handlers.click?.[0]?.();
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel) {
    const cls = sel.slice(1);
    const out = [];
    for (const c of this.children) {
      if (c.className.split(" ").includes(cls)) out.push(c);
      out.push(...c.querySelectorAll(sel));
    }
    return out;
  }
}
function h(tag, attrs = {}, ...kids) {
  const el = new FakeEl(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c);
  return el;
}
const pick = async () => null;
const labels = (sel) => sel.children.map((o) => o.textContent);
const choose = (sel, v) => {
  sel.value = v;
  sel.fire("change");
};

const cardStart = {
  cwd: "/w",
  tier: "long_context",
  agent: "rev",
  model: "m-b",
  effort: "low",
  name: "kid",
  agents: [{ value: "rev", name: "Reviewer" }],
  models,
  currentModel: "m-a",
  parentName: "parent-1a2b3c",
  from: { model: true, effort: true },
  notes: { agent: "Asked for the agent x." },
};

test("values() reads every field", () => {
  const f = createStartFields({ start: cardStart, mode: "card", h, pick, inheritedEfforts: ["low", "medium", "high"] });
  assert.deepEqual(f.values(), { name: "kid", cwd: "/w", tier: "long_context", agent: "rev", model: "m-b", effort: "low" });
  // changed on the fields: what they show
  f.el.querySelector(".sf-name").value = "renamed";
  f.el.querySelector(".folder-row")._row.set("/other");
  choose(f.el.querySelector(".dc-context"), "default");
  choose(f.el.querySelector(".dc-agent"), "");
  choose(f.el.querySelector(".dc-model"), "m-a");
  choose(f.el.querySelector(".dc-effort"), "medium");
  assert.deepEqual(f.values(), { name: "renamed", cwd: "/other", tier: "default", agent: "", model: "m-a", effort: "medium" });
});

test("the card: rows in order, the name prefilled, the from-marks and notes", () => {
  const f = createStartFields({ start: cardStart, mode: "card", h, pick, inheritedEfforts: [] });
  assert.deepEqual(f.el.children.filter((c) => c.tag === "dt").map((c) => c.textContent), ["Name", "Folder", "Context", "Agent", "Model", "Reasoning effort"]);
  const name = f.el.querySelector(".sf-name");
  assert.equal(name.value, "kid");
  assert.equal(name.placeholder, undefined);
  assert.ok(name.className.split(" ").includes("dc-name"));
  assert.deepEqual(labels(f.el.querySelector(".dc-model")), ["inherited (m-a)", "Model A", "Model B", "Model C"]);
  assert.deepEqual(labels(f.el.querySelector(".dc-agent")), ["default", "Reviewer"]);
  assert.deepEqual(labels(f.el.querySelector(".dc-context")), ["200k", "1M"]);
  assert.deepEqual(f.el.querySelectorAll(".dc-from").map((e) => e.textContent), ["from parent-1a2b3c", "from parent-1a2b3c"]);
  assert.deepEqual(f.el.querySelectorAll(".dc-note").map((e) => e.textContent), ["Asked for the agent x."]);
});

test("the effort select is rebuilt on a model change and keeps an effort the new model offers", () => {
  const f = createStartFields({ start: { ...cardStart, model: "", effort: "medium" }, mode: "card", h, pick, inheritedEfforts: ["low", "medium", "high"] });
  const effort = f.el.querySelector(".dc-effort");
  const model = f.el.querySelector(".dc-model");
  assert.deepEqual(labels(effort), ["default", "low", "medium", "high"], "the inherited model's efforts");
  assert.equal(effort.value, "medium");
  choose(model, "m-b");
  assert.deepEqual(labels(effort), ["default", "low", "high"]);
  assert.equal(effort.value, "", "medium is not offered: default");
  assert.equal(effort.disabled, false);
  choose(effort, "high");
  choose(model, "m-a");
  assert.equal(effort.value, "high", "still offered");
  choose(model, "m-c");
  assert.deepEqual(labels(effort), ["default"]);
  assert.equal(effort.disabled, true, "a model with no efforts");
  assert.equal(f.values().effort, "");
});

test("the dialog: an optional name, the Settings context as null, a default model with no efforts", () => {
  const f = createStartFields({ start: { cwd: "/w", defaultTier: "long_context" }, mode: "dialog", h, pick });
  assert.equal(f.el.querySelector(".sf-name").placeholder, "optional, e.g. fix-login");
  assert.deepEqual(labels(f.el.querySelector(".dc-context")), ["default (1M)", "200k", "1M"]);
  assert.deepEqual(f.values(), { name: "", cwd: "/w", tier: null, agent: "", model: "", effort: "" });
  choose(f.el.querySelector(".dc-context"), "default");
  assert.equal(f.values().tier, "default", "an explicit choice is sent");
  assert.equal(f.el.querySelectorAll(".dc-from").length, 0);
  f.setLists({ models, agents: [], defaultModel: null });
  assert.deepEqual(labels(f.el.querySelector(".dc-model")), ["default", "Model A", "Model B", "Model C"]);
  assert.equal(f.el.querySelector(".dc-effort").disabled, true);
  assert.equal(f.el.querySelector(".dc-agent").disabled, true, "only the default agent");
  choose(f.el.querySelector(".dc-model"), "m-b");
  assert.equal(f.el.querySelector(".dc-effort").disabled, false);
  assert.deepEqual(labels(f.el.querySelector(".dc-effort")), ["default", "low", "high"]);
});

test("setLists(null) shows loading… and the lists that come keep what was chosen", () => {
  const f = createStartFields({ start: { cwd: "/w", defaultTier: "default" }, mode: "dialog", h, pick });
  f.setLists({ models, agents: [{ value: "rev", name: "Reviewer" }] });
  choose(f.el.querySelector(".dc-agent"), "rev");
  choose(f.el.querySelector(".dc-model"), "m-b");
  choose(f.el.querySelector(".dc-effort"), "high");
  f.setLists(null);
  for (const cls of [".dc-agent", ".dc-model", ".dc-effort"]) {
    assert.deepEqual(labels(f.el.querySelector(cls)), ["loading…"], cls);
    assert.equal(f.el.querySelector(cls).disabled, true, cls);
  }
  assert.deepEqual(f.values(), { name: "", cwd: "/w", tier: null, agent: "rev", model: "m-b", effort: "high" }, "while loading");
  f.setLists({ models: models.slice(1), agents: [] });
  assert.deepEqual(f.values(), { name: "", cwd: "/w", tier: null, agent: "", model: "m-b", effort: "high" }, "the agent is gone, the model stays");
});

test("setDisabled turns every field off and back, leaving off what has nothing to choose", () => {
  const f = createStartFields({ start: { ...cardStart, agents: [] }, mode: "card", h, pick, inheritedEfforts: [] });
  const controls = () => [".sf-name", ".folder-change", ".dc-context", ".dc-agent", ".dc-model", ".dc-effort"].map((c) => f.el.querySelector(c).disabled);
  assert.deepEqual(controls(), [false, false, false, true, false, false]);
  f.setDisabled(true);
  assert.deepEqual(controls(), [true, true, true, true, true, true]);
  f.setDisabled(false);
  assert.deepEqual(controls(), [false, false, false, true, false, false]);
});

test("onChange tells which field changed, the folder included", () => {
  const f = createStartFields({ start: { cwd: "/w" }, mode: "dialog", h, pick });
  const seen = [];
  f.onChange((key) => seen.push(key));
  f.el.querySelector(".folder-row")._row.set("/x");
  f.el.querySelector(".folder-row")._row.set("/x"); // the same folder again: no change
  f.setLists({ models, agents: [] });
  choose(f.el.querySelector(".dc-model"), "m-a");
  assert.deepEqual(seen, ["cwd", "model"]);
});
