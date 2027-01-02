// Tests for the rows of the file tree (electron/renderer/tree-model.js).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const TreeModel = createRequire(import.meta.url)("../renderer/tree-model.js");
const { rows, relIn, touchedRels, parents } = TreeModel;

const entry = (name) => {
  const dir = name.endsWith("/");
  return { name: dir ? name.slice(0, -1) : name, kind: dir ? "dir" : "file", link: false, outside: false, repo: false };
};
const folder = (entries, extra = {}) => ({ entries: entries?.map((e) => (typeof e === "string" ? entry(e) : e)) ?? null, reading: false, error: null, stale: false, limit: 2000, ...extra });
/** A tree from { rel: [names] } (or a whole folder record) and git's states { rel: letter }. */
const tree = (folders, states = {}, ignored = []) => ({
  real: "/w",
  network: false,
  folders: new Map(Object.entries(folders).map(([rel, f]) => [rel, Array.isArray(f) ? folder(f) : f])),
  status: { files: Object.fromEntries(Object.entries(states).map(([rel, state]) => [rel, { state, root: "/w", path: rel }])), ignored, error: null },
});
const draw = (t, { open = [], touched = [], query = "" } = {}) => rows(t, { open: new Set(open), touched: new Set(touched), query });
const rels = (list) => list.map((r) => (r.type === "file" || r.type === "dir" ? r.rel : `${r.type}:${r.text}`));
const of = (list, rel) => list.find((r) => r.rel === rel && (r.type === "file" || r.type === "dir"));

const AB = { "": ["a/", "z.txt"], a: ["b/", "x.txt"], "a/b": ["y.txt"] };

test("only open folders show their content", () => {
  assert.deepEqual(rels(draw(tree(AB))), ["a", "z.txt"]);
  const open = draw(tree(AB), { open: ["a"] });
  assert.deepEqual(rels(open), ["a", "a/b", "a/x.txt", "z.txt"]);
  assert.deepEqual(open.map((r) => r.depth), [0, 1, 1, 0]);
  assert.deepEqual(of(open, "a"), { type: "dir", rel: "a", name: "a", depth: 0, open: true, state: "", dirty: false, ignored: false, touched: false, link: false, outside: false });
  assert.deepEqual(of(open, "a/x.txt"), { type: "file", rel: "a/x.txt", name: "x.txt", depth: 1, open: false, state: "", dirty: false, ignored: false, touched: false, link: false, outside: false });
});

test("a folder inside a closed one shows again, open, with it", () => {
  assert.deepEqual(rels(draw(tree(AB), { open: ["a/b"] })), ["a", "z.txt"]);
  assert.deepEqual(rels(draw(tree(AB), { open: ["a", "a/b"] })), ["a", "a/b", "a/b/y.txt", "a/x.txt", "z.txt"]);
});

test("nothing read yet draws nothing; notes of a folder that is read, empty or failed", () => {
  assert.deepEqual(draw(tree({})), []);
  assert.deepEqual(draw(tree({ "": folder(null, { reading: true }) })), [{ type: "note", rel: "", depth: 0, text: "Reading…" }]);
  assert.deepEqual(draw(tree({ "": [] })), [{ type: "note", rel: "", depth: 0, text: "Empty" }]);
  const t = tree({ "": ["a/", "b/", "c/", "d/"], a: folder(null, { reading: true }), b: folder(null, { error: "EACCES" }), c: folder(["f"], { reading: true }) });
  const list = draw(t, { open: ["a", "b", "c", "d"] });
  assert.deepEqual(rels(list), ["a", "note:Reading…", "b", "error:EACCES", "c", "c/f", "d"]);
  assert.deepEqual(list[1], { type: "note", rel: "a", depth: 1, text: "Reading…" });
});

test("2001 entries: 2000 and Show more", () => {
  const many = Array.from({ length: 2001 }, (_, i) => `f${i}`);
  const list = draw(tree({ "": many }));
  assert.equal(list.length, 2001);
  assert.deepEqual(list.at(-1), { type: "more", rel: "", depth: 0, text: "Show more" });
  assert.equal(draw(tree({ "": folder(many, { limit: 4000 }) })).at(-1).type, "file");
});

test("colours: a changed file and every folder above it, read or not", () => {
  const t = tree({ "": ["a/", "gone/", "q/", "new.txt", "same.txt"], a: ["b/"], "a/b": ["x.txt"] }, { "a/b/x.txt": "M", "gone/y.txt": "D", "new.txt": "?" });
  const list = draw(t, { open: ["a", "a/b"] });
  assert.deepEqual(list.filter((r) => r.dirty).map((r) => [r.rel, r.state]), [["a", ""], ["a/b", ""], ["a/b/x.txt", "M"], ["gone", ""], ["new.txt", "?"]]);
});

test("ignored: what lies below an ignored folder too, or everything; a change wins over it", () => {
  const t = (ignored, states) => tree({ "": ["n/", "f"], n: ["x/"], "n/x": ["y", "z"] }, states, ignored);
  const grey = (list) => list.filter((r) => r.ignored).map((r) => r.rel);
  const open = { open: ["n", "n/x"] };
  assert.deepEqual(grey(draw(t(["n"]), open)), ["n", "n/x", "n/x/y", "n/x/z"]);
  assert.deepEqual(grey(draw(t(["n/x/y"]), open)), ["n/x/y"]);
  assert.deepEqual(grey(draw(t([""]), open)), ["n", "n/x", "n/x/y", "n/x/z", "f"]);
  const forced = draw(t(["n"], { "n/x/y": "M" }), open);
  assert.deepEqual(grey(forced), ["n/x/z"]);
});

test("the agent's mark is on the file and the folders above it", () => {
  const list = draw(tree(AB), { open: ["a", "a/b"], touched: ["a/b/y.txt"] });
  assert.deepEqual(list.filter((r) => r.touched).map((r) => r.rel), ["a", "a/b", "a/b/y.txt"]);
});

test("a linked folder that leads outside never opens", () => {
  const out = { ...entry("o/"), link: true, outside: true };
  const list = draw(tree({ "": [out], o: ["secret"] }), { open: ["o"] });
  assert.deepEqual(rels(list), ["o"]);
  assert.deepEqual([list[0].open, list[0].link, list[0].outside], [false, true, true]);
});

test("filter: matches with the folders above them, from every folder read", () => {
  const t = tree({ "": ["docs/", "electron/", "main.txt"], electron: ["main.mjs", "other.mjs"] });
  const list = draw(t, { query: "MAIN" });
  assert.deepEqual(rels(list), ["electron", "electron/main.mjs", "main.txt"]);
  assert.equal(list[0].open, true);
  assert.deepEqual(rels(draw(t, { query: "docs" })), ["docs"], "an unread folder matches by its own path");
  assert.deepEqual(rels(draw(t, { query: "electron\\other" })), ["electron", "electron/other.mjs"]);
  assert.deepEqual(draw(t, { query: "nothing" }), []);
});

test("parents", () => {
  assert.deepEqual(parents("a/b/c.txt"), ["a", "a/b"]);
  assert.deepEqual(parents("c.txt"), []);
});

test("relIn: below the session folder as written or by its real path", () => {
  const t = { real: "/data/p" };
  assert.equal(relIn(t, "/link", "/data/p/a/x", "linux"), "a/x");
  assert.equal(relIn(t, "/link/", "/link/a", "linux"), "a");
  assert.equal(relIn(t, "/link", "/data/px", "linux"), null);
  assert.equal(relIn(t, "/link", "/data/p", "linux"), null);
  assert.equal(relIn({ real: null }, "/link", "/data/p/a", "linux"), null);
  assert.equal(relIn(t, "/link", "/DATA/p/a", "linux"), null);
  assert.equal(relIn({ real: "C:\\P" }, "c:\\p", "C:\\P\\Sub\\a.txt", "win32"), "Sub/a.txt");
  assert.equal(relIn({ real: null }, "/", "/a/b", "linux"), "a/b");
});

test("touchedRels: the agent's files of the repositories and outside any, inside the folder", () => {
  const f = (path, touched) => ({ path, touched });
  const data = { repos: [{ root: "/w", files: [f("sub/a", true), f("sub/b", false), f("c", true)] }], loose: ["/w/sub/l", "/tmp/o"], opened: [] };
  assert.deepEqual([...touchedRels(data, { real: "/w/sub" }, "/w/sub", "linux")].sort(), ["a", "l"]);
  assert.deepEqual([...touchedRels(null, { real: null }, "/w", "linux")], []);
});

test("lists: whether a file has its place in the tree, as far as its folders were read", () => {
  const t = tree(AB);
  const lists = (rel, platform = "linux", of = t) => TreeModel.lists(of, rel, platform);
  assert.deepEqual(["z.txt", "a/x.txt", "a/b/y.txt"].map((rel) => lists(rel)), [true, true, true]);
  assert.deepEqual(["gone.txt", "a/gone.txt", "gone/x.txt", "Z.txt"].map((rel) => lists(rel)), [false, false, false, false]);
  assert.equal(lists("Z.TXT", "win32"), true);
  const unread = tree({ "": ["a/"] });
  assert.equal(lists("a/x.txt", "linux", unread), true, "its folder was not read: nobody knows that it is gone");
  assert.equal(lists("x.txt", "linux", tree({})), true);
  assert.equal(lists("a/x.txt", "linux", tree({ "": ["a/"], a: folder(null, { error: "EACCES" }) })), false, "a folder that cannot be read shows nothing");
  assert.equal(lists("z.txt", "linux", { ...tree({}), network: true }), false, "nor does a network folder");
});
