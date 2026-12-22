// Tests for the pure UI-state helpers in electron/renderer/ui-state.js (session list model, zoom, image refs).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const UiState = createRequire(import.meta.url)("../renderer/ui-state.js");
const { listModel, keys, folderName, foldMarks, stepScale, readScale, imageMentions, imageSource, fitScale, zoomAt, acceptDelivery, deliveryAck } = UiState;

const SessionTree = createRequire(import.meta.url)("../renderer/session-tree.js");

const S = (sessionId, cwd, updatedAt, title = sessionId) => ({ sessionId, cwd, updatedAt, title });
const sessions = [
  S("s1", "/a", "2026-11-01T10:00:00Z"),
  S("s2", "/a", "2026-11-03T10:00:00Z", "foo bar"),
  S("s3", "/b", "2026-11-02T10:00:00Z"),
];
const ids = (rows) => rows.map((r) => r.s.sessionId);
const flat = (rows) => rows.map((r) => `${r.s.sessionId}:${r.depth}`);
const L = (id, parent = null, createdAt = 0) => ({ key: `cli:${id}`, parent: parent && `cli:${parent}`, createdAt, parentDeleted: false });
const T = (...links) => SessionTree.index(links);
const secRows = (gs) => gs.flatMap((g) => g.rows).filter((r) => r.kind === "session");
const allRows = (m) => [...secRows(m.pinned), ...secRows(m.open), ...m.groups.flatMap((g) => g.rows)];
const ALL = { has: () => true }; // every Closed subgroup expanded
const fmt = (r) => (r.kind === "sub" ? `sub:${r.which}:${r.depth}` : `${r.s.sessionId}:${r.depth}`);
test("groups by cwd, newest group and session first", () => {
  const m = listModel(sessions);
  assert.deepEqual(
    m.groups.map((g) => g.cwd),
    ["/a", "/b"],
  );
  assert.deepEqual(ids(m.groups[0].rows), ["s2", "s1"]);
  assert.deepEqual(m.pinned, []);
  assert.deepEqual(m.open, []);
});

test("collapsed group keeps its count", () => {
  const m = listModel(sessions, { collapsed: new Set(["/a"]) });
  const a = m.groups.find((g) => g.cwd === "/a");
  assert.equal(a.collapsed, true);
  assert.equal(a.count, 2);
  assert.equal(a.rows.length, 2);
  assert.equal(m.groups.find((g) => g.cwd === "/b").collapsed, false);
});

test("query expands collapsed groups and filters", () => {
  const m = listModel(sessions, { collapsed: new Set(["/a"]), query: "foo" });
  assert.equal(m.groups.length, 1);
  assert.equal(m.groups[0].collapsed, false);
  assert.deepEqual(ids(m.groups[0].rows), ["s2"]);
  assert.equal(m.groups[0].count, 1);
});

test("collapsed state is not changed by query", () => {
  const collapsed = new Set(["/a"]);
  listModel(sessions, { collapsed, query: "foo" });
  assert.deepEqual([...collapsed], ["/a"]);
});

test("pinned sessions are listed first and removed from their group", () => {
  const m = listModel(sessions, { shown: ALL, pinned: new Set(["s2"]) });
  assert.deepEqual(ids(secRows(m.pinned)), ["s2"]);
  assert.ok(m.groups.every((g) => !ids(g.rows).includes("s2")));
  assert.equal(m.groups.find((g) => g.cwd === "/a").count, 1);
});

test("pinned are filtered by query", () => {
  const m = listModel(sessions, { pinned: new Set(["s2"]), query: "s3" });
  assert.deepEqual(m.pinned, []);
});

test("stale pinned ids are ignored", () => {
  const m = listModel(sessions, { pinned: new Set(["gone"]) });
  assert.deepEqual(m.pinned, []);
  assert.equal(m.groups.length, 2);
});

test("a folder whose sessions are all pinned keeps an empty group", () => {
  const m = listModel(sessions, { shown: ALL, pinned: new Set(["s3", "s1"]) });
  assert.deepEqual(ids(secRows(m.pinned)), ["s1", "s3"]);
  assert.deepEqual(
    m.groups.map((g) => [g.cwd, ids(g.rows), g.count]),
    [
      ["/a", ["s2"], 1],
      ["/b", [], 0],
    ],
  );
});

test("an empty group keeps its place by its folder's newest session", () => {
  const m = listModel(sessions, { open: new Set(["s2", "s1"]) });
  assert.deepEqual(
    m.groups.map((g) => [g.cwd, g.count]),
    [
      ["/a", 0],
      ["/b", 1],
    ],
  );
});

test("a search hides empty groups", () => {
  const m = listModel(sessions, { pinned: new Set(["s3", "s1"]), query: "foo" });
  assert.deepEqual(
    m.groups.map((g) => g.cwd),
    ["/a"],
  );
});

// trees: p (newest) in /a with child c; x apart
const treeRows = [S("p", "/a", "2026-11-05T10:00:00Z"), S("c", "/b", "2026-11-04T10:00:00Z"), S("x", "/a", "2026-11-01T10:00:00Z")];
const pc = T(L("c", "p", 1));

test("a child stays under its parent across folders", () => {
  const m = listModel(treeRows.slice(0, 2), { tree: pc });
  assert.deepEqual(
    m.groups.map((g) => [g.cwd, g.count]),
    [
      ["/a", 2],
      ["/b", 0],
    ],
  );
  const [g] = m.groups;
  assert.deepEqual(flat(g.rows), ["p:0", "c:1"]);
  assert.equal(g.rows[0].showProject, false);
  assert.equal(g.rows[1].showProject, true);
  assert.equal(g.count, 2);
});

test("a pinned child pulls its tree into Pinned", () => {
  const m = listModel(treeRows, { tree: pc, shown: ALL, pinned: new Set(["c"]) });
  assert.deepEqual(flat(secRows(m.pinned)), ["p:0", "c:1"]);
  assert.deepEqual(secRows(m.pinned).map((r) => r.showProject), [false, true]);
  assert.deepEqual(m.groups.flatMap((g) => ids(g.rows)), ["x"]);
});

test("an open child pulls its tree into Open in app", () => {
  const m = listModel(treeRows, { tree: pc, open: new Set(["c"]) });
  assert.deepEqual(flat(secRows(m.open)), ["p:0", "c:1"]);
  assert.deepEqual(secRows(m.open).map((r) => r.showProject), [false, true], "a row shows its folder when it differs from its root's");
  assert.deepEqual(m.groups.flatMap((g) => ids(g.rows)), ["x"]);
});

test("a folder with an open session Copilot does not list yet sorts first", () => {
  const rows = [S("q", "/a", "2026-11-05T10:00:00Z"), S("r", "/b", "2026-11-01T10:00:00Z"), { sessionId: "new", cwd: "/b", title: "new" }];
  const m = listModel(rows, { open: new Set(["new"]) });
  assert.deepEqual(m.groups.map((g) => g.cwd), ["/b", "/a"]);
});

test("Pinned wins over Open in app", () => {
  const m = listModel(treeRows, { tree: pc, pinned: new Set(["p"]), open: new Set(["c"]) });
  assert.deepEqual(m.open, []);
  assert.deepEqual(flat(secRows(m.pinned)), ["p:0", "c:1"]);
});

test("a closed child of an open parent stays under it", () => {
  const m = listModel(treeRows, { tree: pc, open: new Set(["p"]) });
  assert.deepEqual(m.open[0].rows.map(fmt), ["p:0", "sub:closed:1"]);
  const all = listModel(treeRows, { tree: pc, shown: ALL, open: new Set(["p"]) });
  assert.deepEqual(all.open[0].rows.map(fmt), ["p:0", "sub:closed:1", "c:1"]);
});

test("grandchildren nest depth-first in link order", () => {
  const rows = ["p", "a", "b", "g"].map((id) => S(id, "/a", "2026-11-01T10:00:00Z"));
  const m = listModel(rows, { tree: T(L("b", "p", 2), L("a", "p", 1), L("g", "a", 3)) });
  assert.deepEqual(flat(m.groups[0].rows), ["p:0", "a:1", "g:2", "b:1"]);
});

test("Pinned and Open in app list trees alphabetically, not by activity", () => {
  const rows = [S("1", "/a", "2026-11-05T10:00:00Z", "beta"), S("2", "/a", "2026-11-01T10:00:00Z", "Alfa"), S("3", "/b", "2026-11-09T10:00:00Z", "gamma"),
    S("4", "/a", "2026-11-07T10:00:00Z", "Łódź"), S("5", "/a", "2026-11-02T10:00:00Z", "lato"), S("6", "/b", "2026-11-03T10:00:00Z", "Session 10"), S("7", "/b", "2026-11-04T10:00:00Z", "Session 2")];
  const m = listModel(rows, { shown: ALL, pinned: new Set(["1", "2", "3"]), open: new Set(["4", "5", "6", "7"]) });
  assert.deepEqual(ids(secRows(m.pinned)), ["2", "1", "3"]);
  assert.deepEqual(ids(secRows(m.open)), ["5", "4", "7", "6"]);
});

test("children are alphabetical at every level in Pinned and Open in app, by link order in projects", () => {
  // p → z (link 1), a (link 2); a → y (link 3), b (link 4)
  const rows = [S("p", "/a", "2026-11-01T10:00:00Z", "root"), S("z", "/a", "2026-11-02T10:00:00Z", "zeta"), S("a", "/a", "2026-11-03T10:00:00Z", "alfa"),
    S("y", "/a", "2026-11-04T10:00:00Z", "ypsilon"), S("b", "/a", "2026-11-05T10:00:00Z", "beta")];
  const tree = T(L("z", "p", 1), L("a", "p", 2), L("y", "a", 3), L("b", "a", 4));
  assert.deepEqual(flat(secRows(listModel(rows, { tree, shown: ALL, pinned: new Set(["p"]) }).pinned)), ["p:0", "a:1", "b:2", "y:2", "z:1"]);
  assert.deepEqual(flat(secRows(listModel(rows, { tree, shown: ALL, open: new Set(["b"]) }).open)), ["p:0", "a:1", "b:2", "y:2", "z:1"]);
  assert.deepEqual(flat(listModel(rows, { tree }).groups[0].rows), ["p:0", "z:1", "a:1", "y:2", "b:2"]);
});

test("a tree in Pinned sorts by its root's name, folded rows hide alphabetically", () => {
  const rows = [S("p", "/a", "2026-11-01T10:00:00Z", "mid"), S("c", "/a", "2026-11-09T10:00:00Z", "aaa"), S("d", "/a", "2026-11-08T10:00:00Z", "bbb"),
    S("q", "/a", "2026-11-02T10:00:00Z", "kkk")];
  const tree = T(L("d", "p", 1), L("c", "p", 2));
  const m = listModel(rows, { tree, shown: ALL, pinned: new Set(["c", "q"]), folded: new Set(["p"]) });
  assert.deepEqual(flat(secRows(m.pinned)), ["q:0", "p:0"]);
  assert.deepEqual(secRows(m.pinned)[1].hidden, ["c", "d"]);
});

test("the name is the title's first non-empty line; untitled first; equal names by id; nameOf overrides", () => {
  const rows = [S("b", "/a", "2026-11-01T10:00:00Z", "\n  \nsame\nzzz"), S("a", "/a", "2026-11-02T10:00:00Z", "same"), { sessionId: "u", cwd: "/a", title: "" },
    S("c", "/a", "2026-11-03T10:00:00Z", "x\naaa")];
  assert.deepEqual(ids(secRows(listModel(rows, { open: new Set(["a", "b", "c", "u"]) }).open)), ["u", "a", "b", "c"]);
  const nameOf = (s) => ({ a: "4", b: "3", c: "2", u: "1" })[s.sessionId];
  assert.deepEqual(ids(secRows(listModel(rows, { open: new Set(["a", "b", "c", "u"]), nameOf }).open)), ["u", "c", "b", "a"]);
});

test("search on a child shows the whole tree", () => {
  const rows = [S("p", "/a", "2026-11-05T10:00:00Z"), S("c", "/b", "2026-11-04T10:00:00Z", "needle"), S("x", "/a", "2026-11-01T10:00:00Z")];
  const m = listModel(rows, { tree: pc, query: "needle" });
  assert.equal(m.groups.length, 1);
  assert.deepEqual(flat(m.groups[0].rows), ["p:0", "c:1"]);
});

test("trees are ordered by their newest member", () => {
  const rows = [S("p", "/a", "2026-11-01T10:00:00Z"), S("c", "/a", "2026-11-09T10:00:00Z"), S("q", "/a", "2026-11-05T10:00:00Z")];
  const m = listModel(rows, { tree: pc });
  assert.deepEqual(ids(m.groups[0].rows), ["p", "c", "q"]);
});

test("an unlisted open child sits under its listed parent", () => {
  const rows = [S("p", "/a", "2026-11-05T10:00:00Z"), { sessionId: "c", cwd: "/a", title: "c" }];
  const m = listModel(rows, { tree: pc, open: new Set(["c"]) });
  assert.deepEqual(flat(secRows(m.open)), ["p:0", "c:1"]);
  assert.deepEqual(m.groups, [{ key: "/a", cwd: "/a", rows: [], count: 0, collapsed: false }]);
});

test("a child of an absent parent is a root", () => {
  const m = listModel([S("c", "/b", "2026-11-04T10:00:00Z")], { tree: T(L("c", "gone", 1)) });
  assert.equal(m.groups.length, 1);
  assert.deepEqual(flat(m.groups[0].rows), ["c:0"]);
});

test("a cycle lists each member once", () => {
  const rows = [S("a", "/a", "2026-11-01T10:00:00Z"), S("b", "/a", "2026-11-02T10:00:00Z")];
  const all = ids(allRows(listModel(rows, { tree: T(L("a", "b", 1), L("b", "a", 2)) })));
  assert.equal(all.length, 2);
  assert.deepEqual(new Set(all), new Set(["a", "b"]));
});

// folds: r → a, d; a → b, c (all in /a)
const foldRows = ["r", "a", "b", "c", "d"].map((id, i) => S(id, "/a", `2026-11-0${i + 1}T10:00:00Z`));
const foldTree = T(L("a", "r", 1), L("d", "r", 2), L("b", "a", 3), L("c", "a", 4));

test("a folded root hides all its descendants", () => {
  const g = listModel(foldRows, { tree: foldTree, folded: new Set(["r"]) }).groups[0];
  assert.deepEqual(flat(g.rows), ["r:0"]);
  assert.deepEqual(g.rows[0].hidden, ["a", "b", "c", "d"]);
  assert.equal(g.rows[0].folded, true);
  assert.equal(g.count, 5);
});

test("a folded child hides only its subtree", () => {
  const g = listModel(foldRows, { tree: foldTree, folded: new Set(["a"]) }).groups[0];
  assert.deepEqual(flat(g.rows), ["r:0", "a:1", "d:1"]);
  assert.deepEqual(g.rows[1].hidden, ["b", "c"]);
  assert.deepEqual(g.rows[0].hidden, []);
});

test("nested folds: the visible fold lists every hidden id once, the inner fold is kept", () => {
  const folded = new Set(["r", "a"]);
  assert.deepEqual(listModel(foldRows, { tree: foldTree, folded }).groups[0].rows[0].hidden, ["a", "b", "c", "d"]);
  folded.delete("r");
  const g = listModel(foldRows, { tree: foldTree, folded }).groups[0];
  assert.deepEqual(flat(g.rows), ["r:0", "a:1", "d:1"]);
  assert.equal(g.rows[1].folded, true);
});

test("a query shows every tree unfolded and leaves the folds as they are", () => {
  const folded = new Set(["r"]);
  const g = listModel(foldRows, { tree: foldTree, folded, query: "b" }).groups[0];
  assert.deepEqual(flat(g.rows), ["r:0", "a:1", "b:2", "c:2", "d:1"]);
  assert.ok(g.rows.every((r) => !r.folded && r.hidden.length === 0));
  assert.deepEqual([...folded], ["r"]);
});

test("a fold without listed children has no toggle and hides nothing", () => {
  const g = listModel([S("x", "/a", "2026-11-01T10:00:00Z")], { tree: T(), folded: new Set(["x"]) }).groups[0];
  assert.deepEqual(g.rows.map((r) => [r.hasChildren, r.folded, r.hidden.length]), [[false, false, 0]]);
});

test("hasChildren only on rows with child rows", () => {
  const g = listModel(foldRows, { tree: foldTree }).groups[0];
  assert.deepEqual(g.rows.map((r) => `${r.s.sessionId}:${r.hasChildren}`), ["r:true", "a:true", "b:false", "c:false", "d:false"]);
});

test("a folded tree in Pinned stays folded there", () => {
  const m = listModel(foldRows, { tree: foldTree, folded: new Set(["r"]), shown: ALL, pinned: new Set(["c"]) });
  assert.deepEqual(flat(secRows(m.pinned)), ["r:0"]);
  assert.deepEqual(secRows(m.pinned)[0].hidden, ["a", "b", "c", "d"]);
});

test("foldMarks counts each state; busy only when not dead; held sums", () => {
  assert.deepEqual(foldMarks([{ busy: true }, { busy: true, dead: true }, { attention: true, held: 2 }, { keeper: true, held: 1 }, {}]), {
    attention: 1,
    busy: 1,
    dead: 1,
    keeper: 1,
    held: 3,
    noRelay: 0,
    forwards: 0,
    hidden: 5,
  });
  assert.deepEqual(foldMarks([]), { attention: 0, busy: 0, dead: 0, keeper: 0, held: 0, noRelay: 0, forwards: 0, hidden: 0 });
  assert.deepEqual(foldMarks([{ noRelay: true }, { noRelay: true, forwards: 2 }, {}]), { attention: 0, busy: 0, dead: 0, keeper: 0, held: 0, noRelay: 2, forwards: 2, hidden: 3 });
});

test("stepScale steps by 10 % and clamps to 70-200 %", () => {
  assert.equal(stepScale(1, 1), 1.1);
  assert.equal(stepScale(2, 1), 2);
  assert.equal(stepScale(0.7, -1), 0.7);
  assert.equal(stepScale(1.3, 0), 1);
  assert.equal(stepScale(0.8999999, 1), 1);
  assert.equal(stepScale(Number.NaN, 1), 1.1); // a broken stored value starts from 100 %
});

test("readScale: a stored scale within 70-200 %, anything else 100 %", () => {
  assert.equal(readScale(1.3), 1.3);
  assert.equal(readScale(9), 2);
  assert.equal(readScale(0.1), 0.7);
  for (const v of [undefined, null, "1.3", Number.NaN, Infinity]) assert.equal(readScale(v), 1);
});

test("imageSource: a raster data: URL is shown as it is, a web URL is never loaded (a click opens the browser), anything else is main's", () => {
  assert.equal(imageSource("data:image/png;base64,AAAA"), "inline");
  assert.equal(imageSource("DATA:image/webp,xyz"), "inline");
  assert.equal(imageSource("data:image/jpeg;base64,AA"), "inline");
  assert.equal(imageSource("data:image/svg+xml,<svg/>"), "file", "main refuses it: not a raster image");
  assert.equal(imageSource("https://evil.example/?d=secret"), "web");
  assert.equal(imageSource("HTTP://evil.example/x.png"), "web");
  assert.equal(imageSource("  https://x/y.png"), "web");
  for (const src of ["a.png", "C:\\pics\\b.png", "file:///C:/p/a.png", "\\\\host\\share\\c.png", "ftp://x/y.png", "", undefined]) assert.equal(imageSource(src), "file", String(src));
});

test("imageMentions keeps only image files", () => {
  assert.deepEqual(imageMentions("see @a.png and @b.txt"), ["a.png"]);
  assert.deepEqual(imageMentions("@/x/A.JPG @y.jpeg @z.gif @w.webp @v.svg"), ["/x/A.JPG", "y.jpeg", "z.gif", "w.webp"]);
});

test("quoted mention with spaces", () => {
  assert.deepEqual(imageMentions('look @"C:\\A B\\Shot.PNG" ok'), ["C:\\A B\\Shot.PNG"]);
});

test("imageMentions drops trailing punctuation and repeats", () => {
  assert.deepEqual(imageMentions("@x.png, @x.png. (@y.png)"), ["x.png"]);
});

test("an @ inside a word is not a mention", () => {
  assert.deepEqual(imageMentions("mail me@x.png"), []);
  assert.deepEqual(imageMentions(""), []);
});

test("fitScale fits large images and never upscales", () => {
  assert.equal(fitScale(4000, 2000, 1000, 800), 0.25);
  assert.equal(fitScale(100, 100, 1000, 800), 1);
  assert.equal(fitScale(0, 0, 1000, 800), 1); // not decoded yet
});

test("zoomAt keeps the point under the cursor", () => {
  assert.deepEqual(zoomAt({ scale: 1, x: 0, y: 0 }, 2, 100, 50), { scale: 2, x: -100, y: -50 });
  const s = zoomAt({ scale: 0.5, x: 20, y: 10 }, 2, 220, 110); // image point (400, 200) under (220, 110)
  assert.deepEqual(s, { scale: 1, x: -180, y: -90 });
});

test("zoomAt clamps to 10-1000 %", () => {
  assert.deepEqual(zoomAt({ scale: 10, x: 5, y: 6 }, 2, 0, 0), { scale: 10, x: 5, y: 6 });
  assert.equal(zoomAt({ scale: 0.1, x: 0, y: 0 }, 0.5, 0, 0).scale, 0.1);
});

test("imageMentions ignores URLs (a relay message must not make the app fetch them)", () => {
  assert.deepEqual(imageMentions("@https://evil.example/p.png @http://x/y.gif @file:///p/a.png @b.png"), ["file:///p/a.png", "b.png"]);
});

test("a redelivered report is accepted once; messages without an id always pass", () => {
  const seen = new Set();
  assert.equal(acceptDelivery(seen, "d1"), true);
  assert.equal(acceptDelivery(seen, "d1"), false);
  assert.equal(acceptDelivery(seen, undefined), true);
});

function tracked() {
  const seen = new Set(["d1"]);
  const acks = [];
  return { seen, acks, d: deliveryAck("d1", seen, (id) => acks.push(id)) };
}

test("a delivery is acknowledged once, on its first turn update", () => {
  const { acks, d } = tracked();
  d.update({ sessionUpdate: "agent_message_chunk" });
  d.update({ sessionUpdate: "tool_call" });
  d.returned();
  assert.deepEqual(acks, ["d1"]);
});

test("a delivery is acknowledged on return when no turn update came", () => {
  const { acks, d } = tracked();
  d.update({ sessionUpdate: "available_commands_update" });
  d.update({ sessionUpdate: "usage_update" });
  assert.deepEqual(acks, []);
  d.returned();
  assert.deepEqual(acks, ["d1"]);
});

test("a prompt that fails before any update is not acknowledged and can be redelivered", () => {
  const { seen, acks, d } = tracked();
  d.failed();
  assert.deepEqual(acks, []);
  assert.equal(acceptDelivery(seen, "d1"), true);
});

test("a prompt that fails after it started stays acknowledged and seen", () => {
  const { seen, acks, d } = tracked();
  d.update({ sessionUpdate: "agent_thought_chunk" });
  d.failed();
  assert.deepEqual(acks, ["d1"]);
  assert.equal(acceptDelivery(seen, "d1"), false);
});

test("panelLayout: wide keeps 480 px for the chat, narrow below 760 px", () => {
  assert.deepEqual(UiState.panelLayout(980, 420), { narrow: false, width: 420 });
  assert.deepEqual(UiState.panelLayout(980, 900), { narrow: false, width: 500 }); // 980 - 480
  assert.deepEqual(UiState.panelLayout(980, 100), { narrow: false, width: 280 });
  assert.deepEqual(UiState.panelLayout(760, 420), { narrow: false, width: 280 });
  assert.deepEqual(UiState.panelLayout(759, 420), { narrow: true, width: 420 });
  assert.deepEqual(UiState.panelLayout(400, 420), { narrow: true, width: 360 }); // 400 - 40
  assert.deepEqual(UiState.panelLayout(980, NaN), { narrow: false, width: 420 }); // default
});

test("order and shown time follow the last activity, not Copilot's updatedAt", () => {
  const opened = { ...S("old", "/a", "2026-11-23T22:37:00Z"), lastActivityAt: "2026-11-23T13:26:00Z" }; // only opened late
  const used = { ...S("new", "/a", "2026-11-23T20:00:00Z"), lastActivityAt: "2026-11-23T20:00:00Z" };
  const unknown = { ...S("unknown", "/a", "2026-11-23T15:00:00Z"), lastActivityAt: null }; // falls back to updatedAt
  const m = listModel([opened, used, unknown]);
  assert.deepEqual(ids(m.groups[0].rows), ["new", "unknown", "old"]);
  assert.deepEqual(ids(secRows(listModel([opened, used, unknown], { shown: ALL, pinned: new Set(["old", "new"]) }).pinned)), ["new", "old"]);
  assert.equal(UiState.activityAt(opened), "2026-11-23T13:26:00Z");
  assert.equal(UiState.activityAt(unknown), "2026-11-23T15:00:00Z");
});

test("slotPanel: the choice if available, else the other, else nothing", () => {
  const { slotPanel } = UiState;
  assert.equal(slotPanel("activity", true, true), "activity");
  assert.equal(slotPanel("comms", true, true), "comms");
  assert.equal(slotPanel("comms", true, false), "activity");
  assert.equal(slotPanel("activity", false, true), "comms");
  assert.equal(slotPanel("comms", false, true), "comms");
  assert.equal(slotPanel("activity", false, false), null);
  assert.equal(slotPanel("comms", false, false), null);
});

test("clampSplit: default, out of range, too small total", () => {
  const { clampSplit } = UiState;
  assert.equal(clampSplit(undefined, 600), 0.5);
  assert.equal(clampSplit(NaN, 600), 0.5);
  assert.equal(clampSplit(0.4, 600), 0.4);
  assert.equal(clampSplit(0.01, 600), 120 / 600);
  assert.equal(clampSplit(0.99, 600), 1 - 120 / 600);
  assert.equal(clampSplit(-3, 600), 120 / 600);
  assert.equal(clampSplit(0.1, 1000, 200), 0.2);
  assert.equal(clampSplit(0.9, 239), 0.5); // no room for two parts of 120
  assert.equal(clampSplit(0.9, 0), 0.5);
});

test("sections group trees by their root's folder, groups by folder name", () => {
  const rows = [S("1", "/x/b", "2026-11-01T10:00:00Z"), S("2", "/y/a", "2026-11-01T10:00:00Z"), S("3", "/x/a", "2026-11-01T10:00:00Z")];
  const m = listModel(rows, { pinned: new Set(["1", "2", "3"]) });
  assert.deepEqual(m.pinned.map((g) => g.cwd), ["/x/a", "/y/a", "/x/b"]);
  for (const g of m.pinned) assert.equal(g.key, keys.group("pinned", g.cwd));
});

test("a child in another folder stays in its root's section group", () => {
  const m = listModel(treeRows.slice(0, 2), { tree: pc, shown: ALL, open: new Set(["p"]) });
  assert.equal(m.open.length, 1);
  assert.equal(m.open[0].cwd, "/a");
  assert.deepEqual(flat(secRows(m.open)), ["p:0", "c:1"]);
  assert.deepEqual(secRows(m.open).map((r) => r.showProject), [false, true]);
});

test("section groups collapse by their own key", () => {
  const rows = [S("p", "/a", "2026-11-01T10:00:00Z"), S("q", "/a", "2026-11-02T10:00:00Z")];
  const o = { open: new Set(["p"]) };
  let m = listModel(rows, { ...o, collapsed: new Set([keys.group("open", "/a")]) });
  assert.equal(m.open[0].collapsed, true);
  assert.equal(m.groups.find((g) => g.cwd === "/a").collapsed, false);
  m = listModel(rows, { ...o, collapsed: new Set(["/a"]) });
  assert.equal(m.open[0].collapsed, false);
  assert.equal(m.groups.find((g) => g.cwd === "/a").collapsed, true);
  m = listModel(rows, { ...o, collapsed: new Set([keys.group("open", "/a"), "/a"]), query: "p" });
  assert.equal(m.open[0].collapsed, false);
  assert.ok(m.groups.every((g) => g.collapsed === false));
});

test("section group count includes folded sessions", () => {
  const m = listModel(foldRows, { tree: foldTree, shown: ALL, pinned: new Set(["c"]), folded: new Set(["r"]) });
  assert.equal(m.pinned[0].count, 5);
  assert.deepEqual(flat(secRows(m.pinned)), ["r:0"]);
});

test("an empty section group is not drawn", () => {
  let m = listModel(sessions);
  assert.deepEqual([m.pinned, m.open], [[], []]);
  m = listModel(sessions, { pinned: new Set(["s2"]), query: "s3" });
  assert.deepEqual([m.pinned, m.open], [[], []]);
  assert.deepEqual(m.groups.map((g) => g.cwd), ["/b"]);
});

test("sectionKey maps every section session to its group key", () => {
  const rows = [S("p", "/a", "2026-11-05T10:00:00Z"), S("c", "/a", "2026-11-04T10:00:00Z"), S("x", "/b", "2026-11-03T10:00:00Z"), S("low", "/b", "2026-11-02T10:00:00Z")];
  const m = listModel(rows, { tree: T(L("c", "p", 1)), pinned: new Set(["c"]), open: new Set(["x"]) });
  assert.equal(m.sectionKey.get("p"), keys.group("pinned", "/a"));
  assert.equal(m.sectionKey.get("c"), keys.group("pinned", "/a"));
  assert.equal(m.sectionKey.get("x"), keys.group("open", "/b"));
  assert.equal(m.sectionKey.has("low"), false);
});

test("folderName", () => {
  assert.equal(folderName("/x/a"), "a");
  assert.equal(folderName("C:\\w\\proj\\"), "proj");
  assert.equal(folderName("/"), "/");
});

// ---- Open / Closed subgroups
const sub = (id, cwd = "/a") => S(id, cwd, "2026-11-01T10:00:00Z");

test("pinned trees split into Open and Closed, Closed collapsed by default", () => {
  const rows = [sub("p"), sub("c"), sub("q")];
  const tree = T(L("c", "p", 1));
  const pin = { tree, pinned: new Set(["p", "q"]), open: new Set(["c"]) };
  const g = listModel(rows, pin).pinned[0];
  assert.deepEqual(g.rows.map(fmt), ["sub:open:0", "p:0", "c:1", "sub:closed:0"]);
  const head = g.rows[3];
  assert.equal(head.count, 1);
  assert.deepEqual(head.hidden, ["q"]);
  assert.equal(head.collapsed, true);
  assert.equal(head.key, keys.closedTop("/a"));
  assert.equal(g.rows[0].count, 2);
  assert.equal(g.rows[0].key, null);
  const g2 = listModel(rows, { ...pin, shown: new Set([keys.closedTop("/a")]) }).pinned[0];
  assert.deepEqual(g2.rows.map(fmt), ["sub:open:0", "p:0", "c:1", "sub:closed:0", "q:0"]);
  assert.equal(g2.rows[3].collapsed, false);
});

test("no Open header without a Closed", () => {
  const g = listModel([sub("p")], { pinned: new Set(["p"]), open: new Set(["p"]) }).pinned[0];
  assert.deepEqual(g.rows.map(fmt), ["p:0"]);
});

test("only closed pinned trees: Closed header without Open", () => {
  const g = listModel([sub("p"), sub("q")], { pinned: new Set(["p", "q"]) }).pinned[0];
  assert.deepEqual(g.rows.map(fmt), ["sub:closed:0"]);
});

test("Open in app has no top-level headers", () => {
  const g = listModel([sub("p"), sub("q")], { open: new Set(["p", "q"]) }).open[0];
  assert.deepEqual(g.rows.map(fmt), ["p:0", "q:0"]);
});

const kidRows = ["p", "a", "b", "b1", "c"].map((id) => sub(id));
const kidTree = T(L("a", "p", 1), L("b", "p", 2), L("b1", "b", 3), L("c", "p", 4));

test("children split under an open node", () => {
  const o = { tree: kidTree, open: new Set(["p", "a"]) };
  const g = listModel(kidRows, o).open[0];
  assert.deepEqual(g.rows.map(fmt), ["p:0", "sub:open:1", "a:1", "sub:closed:1"]);
  const head = g.rows[3];
  assert.equal(head.count, 3);
  assert.deepEqual(head.hidden, ["b", "b1", "c"]);
  assert.equal(head.key, keys.closedChildren("p"));
  const all = listModel(kidRows, { ...o, shown: ALL }).open[0];
  assert.deepEqual(all.rows.map(fmt), ["p:0", "sub:open:1", "a:1", "sub:closed:1", "b:1", "b1:2", "c:1"]);
});

test("open grandchild keeps the path open", () => {
  const rows = ["p", "a", "g"].map((id) => sub(id));
  const tree = T(L("a", "p", 1), L("g", "a", 2));
  assert.deepEqual(listModel(rows, { tree, open: new Set(["g"]) }).open[0].rows.map(fmt), ["p:0", "a:1", "g:2"]);
  const rows2 = [...rows, sub("z")];
  const tree2 = T(L("a", "p", 1), L("g", "a", 2), L("z", "a", 3));
  assert.deepEqual(listModel(rows2, { tree: tree2, open: new Set(["g"]) }).open[0].rows.map(fmt), ["p:0", "a:1", "sub:open:2", "g:2", "sub:closed:2"]);
  const rows3 = [...rows, sub("y")];
  const tree3 = T(L("a", "p", 1), L("g", "a", 2), L("y", "p", 3));
  assert.deepEqual(listModel(rows3, { tree: tree3, open: new Set(["g"]) }).open[0].rows.map(fmt), ["p:0", "sub:open:1", "a:1", "g:2", "sub:closed:1"]);
});

test("a fold hides subgroup headers", () => {
  const g = listModel(kidRows, { tree: kidTree, open: new Set(["p", "a"]), folded: new Set(["p"]) }).open[0];
  assert.deepEqual(g.rows.map(fmt), ["p:0"]);
  assert.deepEqual(g.rows[0].hidden, ["a", "b", "b1", "c"]);
  assert.equal(g.rows[0].folded, true);
});

test("a query expands every Closed and keeps shown unchanged", () => {
  const shown = new Set();
  const g = listModel(kidRows, { tree: kidTree, open: new Set(["p", "a"]), shown, query: "p" }).open[0];
  assert.deepEqual(g.rows.map(fmt), ["p:0", "sub:open:1", "a:1", "sub:closed:1", "b:1", "b1:2", "c:1"]);
  assert.equal(g.rows[3].collapsed, false);
  assert.equal(shown.size, 0);
});

test("lower groups have no headers", () => {
  const g = listModel(kidRows, { tree: kidTree }).groups[0];
  assert.deepEqual(g.rows.map(fmt), ["p:0", "a:1", "b:1", "b1:2", "c:1"]);
});

test("Pinned and Open in app collapse the same folder independently", () => {
  const rows = [sub("p"), sub("q")];
  const m = listModel(rows, { pinned: new Set(["p"]), open: new Set(["q"]), collapsed: new Set([keys.group("pinned", "/a")]) });
  assert.equal(m.pinned[0].collapsed, true);
  assert.equal(m.open[0].collapsed, false);
  const n = listModel(rows, { pinned: new Set(["p"]), open: new Set(["q"]), collapsed: new Set([keys.group("open", "/a")]) });
  assert.equal(n.pinned[0].collapsed, false);
  assert.equal(n.open[0].collapsed, true);
});

test("section folders sort case-insensitively and numerically", () => {
  const rows = ["B", "a", "x10", "x9"].map((n) => sub(n, `/r/${n}`));
  const m = listModel(rows, { open: new Set(rows.map((r) => r.sessionId)) });
  assert.deepEqual(m.open.map((g) => folderName(g.cwd)), ["a", "B", "x9", "x10"]);
});

test("sidebarWidth clamps", () => {
  const { sidebarWidth } = UiState;
  assert.deepEqual(UiState.SIDEBAR, { min: 300, max: 600, def: 300 });
  assert.equal(sidebarWidth(450), 450);
  assert.equal(sidebarWidth(299), 300);
  assert.equal(sidebarWidth(9999), 600);
  for (const bad of [-1, NaN, "abc", undefined, null, Infinity]) assert.equal(sidebarWidth(bad), 300);
});

test("panelLayout: changes is narrow below 840 px and its drawer takes the row", () => {
  assert.deepEqual(UiState.panelLayout(840, NaN, "changes"), { narrow: false, width: 360 });
  assert.deepEqual(UiState.panelLayout(2000, NaN, "changes"), { narrow: false, width: 1100 });
  assert.deepEqual(UiState.panelLayout(2000, 3000, "changes"), { narrow: false, width: 1520 });
  assert.deepEqual(UiState.panelLayout(2000, 100, "changes"), { narrow: false, width: 360 });
  assert.deepEqual(UiState.panelLayout(839, 500, "changes"), { narrow: true, width: 799 });
});

test("panelMenu: the label and tick follow the panel on screen, items their availability", () => {
  const { panelMenu } = UiState;
  assert.deepEqual(panelMenu({ kind: "changes", shown: true, activity: false, comms: false }), {
    label: "Panel: Changes ▾", checked: "changes", hidden: { changes: false, activity: true, comms: true, hide: false },
  });
  assert.equal(panelMenu({ kind: "activity", shown: true, activity: true, comms: true }).label, "Panel: Activity ▾");
  assert.equal(panelMenu({ kind: "comms", shown: true, activity: true, comms: true }).label, "Panel: Communication ▾");
  const closed = { label: "Panel ▾", checked: null, hidden: { changes: false, activity: false, comms: false, hide: true } };
  assert.deepEqual(panelMenu({ kind: "comms", shown: false, activity: true, comms: true }), closed, "hidden");
  assert.deepEqual(panelMenu({ kind: null, shown: true, activity: true, comms: true }), closed, "an empty slot shows nothing");
});

test("slotPanel: changes when chosen, never as a fallback", () => {
  const { slotPanel } = UiState;
  assert.equal(slotPanel("changes", false, false), "changes");
  assert.equal(slotPanel("activity", false, false), null);
  assert.equal(slotPanel("comms", false, false), null);
  assert.equal(slotPanel("activity", false, true), "comms");
});

test("CHANGES: the changes tenant's geometry", () => {
  assert.deepEqual(UiState.CHANGES, { min: 360, def: 0.55, listFoldAt: 640, bothMin: 720, list: 260 });
});

test("buildInfoView formats a release build", () => {
  const info = { version: "0.48.0", commit: "abcdef123456", dirty: false, date: "2026-12-17T14:08:00.000Z", dev: false };
  assert.deepEqual(UiState.buildInfoView(info, () => "2026-12-17 15:08"), {
    version: "0.48.0",
    commit: "abcdef1",
    commitFull: "abcdef123456",
    built: "2026-12-17 15:08",
    builtTitle: "2026-12-17T14:08:00.000Z",
  });
});

test("buildInfoView from source", () => {
  const v = UiState.buildInfoView({ version: "0.1.0", commit: "abcdef123456", dirty: true, date: null, dev: true });
  assert.equal(v.version, "0.1.0 (dev)");
  assert.equal(v.commit, "abcdef1-dirty");
  assert.equal(v.commitFull, "abcdef123456");
  assert.equal(v.built, "run from source");
  assert.equal(v.builtTitle, "");
});

test("buildInfoView without a commit", () => {
  const v = UiState.buildInfoView({ version: "0.48.0", commit: null, dirty: false, date: null, dev: false });
  assert.equal(v.commit, "unknown");
  assert.equal(v.commitFull, null);
});

test("buildInfoView keeps an unparsable date as text", () => {
  const v = UiState.buildInfoView({ version: "0.48.0", commit: null, dirty: false, date: "yesterday", dev: false });
  assert.equal(v.built, "yesterday");
  assert.equal(v.builtTitle, "yesterday");
});

test("buildInfoView's default date format is local YYYY-MM-DD HH:MM", () => {
  const d = new Date(2026, 11, 7, 9, 5);
  const v = UiState.buildInfoView({ version: "1", commit: null, dirty: false, date: d.toISOString(), dev: false });
  assert.equal(v.built, "2026-12-07 09:05");
});
