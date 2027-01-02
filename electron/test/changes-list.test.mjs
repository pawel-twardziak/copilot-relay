// Tests for the changes browser's list in electron/renderer/changes-list.js, drawn with a plain-object h.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const ChangesModel = require("../renderer/changes-model.js"); // sets globalThis.ChangesModel for changes-list.js
const ChangesList = require("../renderer/changes-list.js");
const h = (tag, props, ...kids) => ({ tag, props: props ?? {}, kids: kids.flat(Infinity).filter((k) => k != null && k !== false && k !== "") });
const all = (n, cls, out = []) => {
  if (n && typeof n === "object") {
    if (String(n.props.class ?? "").split(" ").includes(cls)) out.push(n);
    n.kids.forEach((k) => all(k, cls, out));
  }
  return out;
};
const text = (n) => (typeof n === "string" ? n : n.kids.map(text).join(""));
const file = (p, extra = {}) => ({ path: p, state: "M", uncommitted: true, committed: false, touched: false, dirtyAtStart: false, ...extra });
const data = { repos: [{ root: "/r", name: "r", files: [file("a.txt", { committed: true }), file("b.txt")] }], loose: ["/tmp/l.txt"] };
const KA = ChangesModel.key("/r", "a.txt");
const commits = [{ sha: "a1b2c3d4", subject: "two", author: "Ann", date: "d2" }, { sha: "e5f6a7b8", subject: "one", author: "Bob", date: "d1" }];
const draw = (over = {}) => ({ tag: "root", props: {}, kids: ChangesList.render(data, { h, sel: null, isShut: () => false, isUnfolded: () => false, commitsOf: () => undefined, on: {}, ...over }) });

test("an arrow only for a file with commits; folded shows none of them", () => {
  const root = draw();
  assert.deepEqual(all(root, "fp-row").map((r) => text(all(r, "fp-arrow")[0])), ["▸", ""]);
  assert.equal(all(root, "fp-commit").length, 0);
});

test("an unfolded file lists its commits, newest first, and the selection marks one row", () => {
  const root = draw({ sel: { key: KA, version: "e5f6a7b8" }, isUnfolded: (k) => k === KA, commitsOf: () => commits });
  assert.deepEqual(all(root, "fp-commit").map(text), ["a1b2c3d two", "e5f6a7b one"]);
  assert.equal(all(root, "fp-commit")[1].props.title, "Bob · d1");
  assert.deepEqual(all(root, "active").map(text), ["e5f6a7b one"]);
  assert.equal(all(root, "current").length, 1); // its file row
  assert.equal(text(all(all(root, "fp-row")[0], "fp-arrow")[0]), "▾");
  const plain = draw({ sel: { key: KA, version: "uncommitted" } });
  assert.equal(all(plain, "active").length, 1);
  assert.equal(all(plain, "current").length, 0);
});

test("an unfolded file whose commits are loading, failed or none", () => {
  const notes = (value) => all(draw({ isUnfolded: (k) => k === KA, commitsOf: () => value }), "fp-commits")[0];
  assert.equal(text(notes("loading")), "Reading…");
  assert.equal(text(notes(undefined)), "Reading…");
  assert.equal(text(notes({ error: "git failed" })), "git failed");
  assert.equal(all(notes({ error: "git failed" }), "err").length, 1);
  assert.equal(text(notes([])), "No commits.");
});

test("the arrow unfolds without selecting; the row and a commit select", () => {
  const calls = [];
  const on = { select: (k) => calls.push(["select", k]), unfold: (k) => calls.push(["unfold", k]), commit: (k, sha) => calls.push(["commit", k, sha]) };
  const root = draw({ on, isUnfolded: (k) => k === KA, commitsOf: () => commits });
  let stopped = false;
  all(root, "fp-arrow")[0].props.onclick({ stopPropagation: () => (stopped = true) });
  all(root, "fp-row")[0].props.onclick({});
  all(root, "fp-commit")[0].props.onclick({});
  assert.equal(stopped, true);
  assert.deepEqual(calls, [["unfold", KA], ["select", KA], ["commit", KA, "a1b2c3d4"]]);
});

test("other files: a row selects, its button forgets; the agent's has its mark and no button", () => {
  const calls = [];
  const on = { select: (k) => calls.push(["select", k]), forget: (p) => calls.push(["forget", p]) };
  const K = (p) => ChangesModel.key(null, p);
  const rows = [{ path: "/else/b.md", dir: "/else/", name: "b.md", agent: false }, { path: "/else/c.txt", dir: "/else/", name: "c.txt", agent: true }];
  const draw = (over) => ({ tag: "root", props: {}, kids: ChangesList.renderOther(rows, { h, selKey: null, weakKey: null, on, ...over }) });
  const root = draw({ selKey: K("/else/c.txt"), weakKey: K("/else/b.md") });
  assert.deepEqual(all(root, "fp-row-path").map(text), ["/else/b.md", "/else/c.txt"]);
  assert.deepEqual(all(root, "fp-flags").map(text), ["", "●"]);
  assert.deepEqual(all(root, "active").map((r) => text(all(r, "fp-row-path")[0])), ["/else/c.txt"]);
  assert.deepEqual(all(root, "current").map((r) => text(all(r, "fp-row-path")[0])), ["/else/b.md"]);
  all(root, "fp-row")[0].props.onclick({});
  let stopped = false;
  assert.equal(all(root, "fp-forget").length, 1);
  all(root, "fp-forget")[0].props.onclick({ stopPropagation: () => (stopped = true) });
  assert.equal(stopped, true);
  assert.deepEqual(calls, [["select", K("/else/b.md")], ["forget", "/else/b.md"]]);
});

test("a file with unsaved changes has its mark in Git changes and in Other files, found by its absolute path", () => {
  const unsaved = (path) => path === "/r/b.txt" || path === "/else/b.md";
  const flags = (root) => all(root, "fp-flags").map(text);
  const git = draw({ unsaved });
  assert.deepEqual(flags(git), ["", "✎"]);
  assert.equal(all(git, "fp-flag")[0].props.title, "Unsaved changes");
  const rows = [{ path: "/else/b.md", dir: "/else/", name: "b.md", agent: true }, { path: "/else/c.txt", dir: "/else/", name: "c.txt", agent: false }];
  assert.deepEqual(flags({ tag: "root", props: {}, kids: ChangesList.renderOther(rows, { h, selKey: null, weakKey: null, unsaved, on: {} }) }), ["✎●", ""]);
});

const drawData = (d, over = {}) => ({ tag: "root", props: {}, kids: ChangesList.render(d, { h, sel: null, isShut: () => false, isUnfolded: () => false, commitsOf: () => undefined, on: {}, ...over }) });
const headOf = (extra) => all(drawData({ repos: [{ ...data.repos[0], at: null, ...extra }], loose: [] }), "fp-group-head")[0];

test("no group head has a button, recorded or not", () => {
  for (const unrecorded of [true, false]) assert.equal(headOf({ unrecorded, place: "own" }).kids.filter((k) => k.tag === "button").length, 0);
});

test("a repository outside the session folder says so, the others have no such mark", () => {
  assert.deepEqual(all(headOf({ place: "outside" }), "fp-group-place").map(text), ["outside the session folder"]);
  for (const place of ["own", "inside"]) assert.deepEqual(all(headOf({ place }), "fp-group-place"), []);
});

test("a repository that is not recorded says when tracking starts", () => {
  const title = (place) => headOf({ place, unrecorded: true }).props.title;
  assert.ok(title("own").endsWith("Tracking starts with the agent's first tool call."));
  assert.ok(title("inside").endsWith("Tracking starts with the agent's first edit here."));
  assert.doesNotMatch(headOf({ place: "own", unrecorded: false }).props.title, /Tracking/);
});

test("the empty state: no repository, or only quiet ones; no button", () => {
  const empty = (quiet) => drawData({ repos: [], loose: [], quiet, error: null });
  assert.equal(text(empty(0)), "No git repository in the session folder.");
  assert.equal(text(empty(2)), "No changes in the repositories of the session folder.");
  for (const quiet of [0, 2]) assert.deepEqual(empty(quiet).kids.flatMap((k) => [k, ...k.kids]).filter((k) => k.tag === "button"), []);
});

test("git's error about the session folder's repository shows above the groups, and alone it replaces the empty text", () => {
  const alone = drawData({ repos: [], loose: [], quiet: 0, error: "dubious ownership" });
  assert.equal(text(alone), "dubious ownership");
  assert.deepEqual(all(alone, "err").map((n) => n.props.class), ["fp-note err"]);
  const above = drawData({ ...data, quiet: 0, error: "dubious ownership" });
  assert.deepEqual(above.kids.map((k) => k.props.class), ["fp-note err", "fp-group"]);
  assert.deepEqual(drawData({ repos: [], loose: [], error: "dubious ownership" }, { filtering: true }).kids, [], "a filter that leaves nothing");
});

test("a file selected in another section has the weaker mark", () => {
  const root = draw({ weakKey: KA });
  assert.deepEqual([all(root, "active").length, all(root, "current").length], [0, 1]);
});

test("filtering: groups are open and have no fold, and nothing left is not the empty state", () => {
  const root = draw({ filtering: true, isShut: () => true });
  assert.deepEqual(all(root, "fp-row").length, 2);
  assert.deepEqual(all(root, "fp-fold"), []);
  assert.equal(all(root, "fp-group-head")[0].props.onclick, null);
  const none = { tag: "root", props: {}, kids: ChangesList.render({ repos: [], loose: [] }, { h, sel: null, filtering: true, isShut: () => false, isUnfolded: () => false, commitsOf: () => undefined, on: {} }) };
  assert.deepEqual(none.kids, []);
});

test("hits: the heading counts, a file's name, its snippets and what is left, each opening the file", () => {
  const calls = [];
  const on = { hit: (key, hit) => calls.push([key, hit && [hit.k, hit.line, hit.count]]) };
  const hit = { k: 0, line: 3, snippet: { before: "a ", match: "needle", after: " b" } };
  const state = { result: { matches: 5, total: 1, files: [{ key: KA, path: "src/a.txt", title: "/r/src/a.txt", count: 5, hits: [hit] }] } };
  const root = { tag: "root", props: {}, kids: [ChangesList.renderHits(state, { h, on })] };
  assert.equal(text(all(root, "fp-hits-title")[0]), "In files (5 matches in 1 file)");
  assert.equal(text(all(root, "content-title")[0]), "src/a.txt5");
  assert.equal(all(root, "content-title")[0].props.title, "/r/src/a.txt");
  assert.equal(text(all(root, "content-hit")[0]), "3a needle b");
  assert.equal(text(all(root, "content-more")[0]), "+4 more");
  for (const c of ["content-title", "content-hit", "content-more"]) all(root, c)[0].props.onclick();
  assert.deepEqual(calls, [[KA, null], [KA, [0, 3, 5]], [KA, null]]);
  const say = (s) => text({ kids: [ChangesList.renderHits(s, { h, on })] });
  const capped = { result: { ...state.result, matches: 5, more: true, files: [{ ...state.result.files[0], more: true }] } };
  assert.match(say(capped), /^In files \(5\+ matches in 1 file\)src\/a\.txt5\+.*\+4 or more$/);
  assert.equal(say(null), "Searching files…");
  assert.equal(say({ error: "boom" }), "File search failed: boom");
  assert.equal(ChangesList.renderHits({ result: { matches: 0, total: 0, files: [] } }, { h, on }), null);
  assert.match(say({ result: { ...state.result, total: 60, matches: 70 } }), /^In files \(70 matches in 60 files\).*Only the first 1 files are shown\.$/);
});
