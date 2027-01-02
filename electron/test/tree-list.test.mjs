// Tests for the drawn file tree in electron/renderer/tree-list.js, with a plain-object h.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const TreeList = createRequire(import.meta.url)("../renderer/tree-list.js");
const h = (tag, props, ...kids) => ({ tag, props: props ?? {}, kids: kids.flat(Infinity).filter((k) => k != null && k !== false && k !== "") });
const text = (n) => (typeof n === "string" ? n : n.kids.map(text).join(""));
const has = (n, cls) => n.props.class.split(" ").includes(cls);
const row = (rel, extra = {}) => ({ type: "file", rel, name: rel.split("/").pop(), depth: rel.split("/").length - 1, open: false, state: "", dirty: false, ignored: false, touched: false, link: false, outside: false, ...extra });
const draw = (rows, over = {}) => TreeList.render(rows, { h, selRel: null, weakRel: null, on: {}, ...over });

test("a folder opens, a file is selected, Show more adds", () => {
  const calls = [];
  const on = { toggle: (r) => calls.push(["toggle", r]), select: (r) => calls.push(["select", r]), more: (r) => calls.push(["more", r]) };
  const nodes = draw([row("a", { type: "dir" }), row("a/f"), { type: "more", rel: "a", depth: 1, text: "Show more" }], { on });
  nodes.forEach((n) => n.props.onclick());
  assert.deepEqual(calls, [["toggle", "a"], ["select", "a/f"], ["more", "a"]]);
  assert.deepEqual(nodes.map(text), ["▸a", "f", "Show more"]);
  assert.equal(text(draw([row("a", { type: "dir", open: true })])[0]), "▾a");
  assert.deepEqual(nodes.slice(0, 2).map((n) => [n.props["data-rel"], n.props.style]), [["a", "--depth:0"], ["a/f", "--depth:1"]]);
});

test("colours and marks", () => {
  const [dir, file, grey] = draw([row("a", { type: "dir", dirty: true, touched: true }), row("f", { dirty: true, state: "M", touched: true }), row("g", { ignored: true })]);
  assert.ok(has(dir, "dirty") && has(file, "dirty") && !has(grey, "dirty") && has(grey, "ignored"));
  assert.deepEqual([text(dir), text(file)], ["▸a●•", "f●M"]);
});

test("a file with unsaved changes has its mark, a folder never", () => {
  const nodes = draw([row("a", { type: "dir" }), row("a/f", { state: "M" }), row("g")], { unsaved: (rel) => rel !== "g" });
  assert.deepEqual(nodes.map(text), ["▸a", "f✎M", "g"]);
  assert.equal(nodes[1].kids.find((k) => text(k) === "✎").props.title, "Unsaved changes");
});

test("links: a mark; a folder that leads outside has no arrow and does nothing", () => {
  const calls = [];
  const [link, out] = draw([row("l", { link: true }), row("o", { type: "dir", link: true, outside: true })], { on: { toggle: () => calls.push("toggle") } });
  assert.equal(text(link), "l↗");
  assert.equal(text(out), "o↗");
  assert.equal(out.props.title, "Leads outside the session folder");
  out.props.onclick?.();
  assert.deepEqual(calls, []);
});

test("the selected row, and the weaker mark of a file selected in another section", () => {
  const marks = (over) => draw([row("a"), row("b")], over).map((n) => [has(n, "active"), has(n, "current")]);
  assert.deepEqual(marks({ selRel: "a" }), [[true, false], [false, false]]);
  assert.deepEqual(marks({ weakRel: "b" }), [[false, false], [false, true]]);
});

test("notes and errors", () => {
  const [note, error] = draw([{ type: "note", rel: "", depth: 0, text: "Empty" }, { type: "error", rel: "a", depth: 1, text: "EACCES" }]);
  assert.deepEqual([text(note), has(note, "err"), text(error), has(error, "err")], ["Empty", false, "EACCES", true]);
});
