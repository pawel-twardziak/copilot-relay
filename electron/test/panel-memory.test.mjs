// Tests for the per-session panel memory model in electron/renderer/panel-memory.js.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const PanelMemory = createRequire(import.meta.url)("../renderer/panel-memory.js");

test("PanelMemory round-trips a record", () => {
  const rec = { slot: { tenant: "changes", hidden: false }, maximized: true, listFolded: false, sel: { key: "k", version: "v" }, link: { path: "a.js", line: 3 }, filter: "x" };
  const map = new Map([["s1", rec]]);
  assert.deepEqual(PanelMemory.parse(PanelMemory.serialize(map)), map);
  assert.equal(PanelMemory.KEY, "copilot-sessions.changes-sessions.v1");
});

test("PanelMemory.parse tolerates garbage", () => {
  for (const bad of ["x", "null", "[1]"]) assert.equal(PanelMemory.parse(bad).size, 0);
  const m = PanelMemory.parse('{"s":{"slot":{"tenant":"bogus","hidden":true},"filter":5,"maximized":true}}');
  assert.deepEqual(m.get("s"), { maximized: true });
  assert.equal(PanelMemory.parse('{"s":{"filter":5}}').size, 0);
  assert.deepEqual(PanelMemory.parse('{"s":{"link":{"path":"p","line":null},"sel":null}}').get("s"), { link: { path: "p", line: null }, sel: null });
});

test("PanelMemory.prune removes unknown sessions", () => {
  const map = new Map([["a", { maximized: true }], ["b", { maximized: true }]]);
  assert.equal(PanelMemory.prune(map, new Set(["a"])), true);
  assert.equal(PanelMemory.prune(map, new Set(["a"])), false);
  assert.deepEqual([...map.keys()], ["a"]);
});

test("PanelMemory.slotOf falls back to the default", () => {
  const def = { tenant: "activity", hidden: true };
  const map = new Map([["a", { slot: { tenant: "changes", hidden: false } }], ["b", { maximized: true }]]);
  assert.deepEqual(PanelMemory.slotOf(map, "zz", def), { ...def, own: false });
  assert.deepEqual(PanelMemory.slotOf(map, "b", def), { ...def, own: false });
  assert.deepEqual(PanelMemory.slotOf(map, "a", def), { tenant: "changes", hidden: false, own: true });
  assert.equal(PanelMemory.parseSlot({ tenant: "x", hidden: true }), null);
});

test("PanelMemory: the selection's section and the folded sections, each validated alone", () => {
  const read = (o) => PanelMemory.parse(JSON.stringify({ s: o })).get("s");
  const sel = { section: "files", key: "k", version: "v" };
  assert.deepEqual(read({ sel }), { sel });
  assert.deepEqual(read({ sel: { ...sel, section: "x" } }), { sel: { key: "k", version: "v" } });
  assert.deepEqual(read({ sections: { files: true, git: false, other: "no", more: true } }), { sections: { files: true, git: false } });
  assert.equal(read({ sections: { files: 1 } }), undefined);
  assert.equal(read({ sections: [true] }), undefined);
});
