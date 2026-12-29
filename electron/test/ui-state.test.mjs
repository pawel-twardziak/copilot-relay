// Tests for the pure UI-state helpers in electron/renderer/ui-state.js (session list model, zoom, image refs).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const UiState = createRequire(import.meta.url)("../renderer/ui-state.js");
const { listModel, keys, folderName, foldMarks, stepScale, readScale, imageMentions, imageSource, fitScale, zoomAt, acceptDelivery, deliveryAck } = UiState;

const SessionTree = createRequire(import.meta.url)("../renderer/session-tree.js");

const S = (sessionId, cwd, updatedAt, title = sessionId) => ({ sessionId, cwd, updatedAt, title });
const L = (id, parent = null, createdAt = 0) => ({ key: `cli:${id}`, parent: parent && `cli:${parent}`, createdAt, parentDeleted: false });
const T = (...links) => SessionTree.index(links);
const ALL = { has: () => true }; // every Closed expanded
const fmt = (r) => (r.kind === "sub" ? `sub:${r.which}:${r.depth}` : `${r.s.sessionId}:${r.depth}`);
const D = (n) => Date.parse(`2026-12-${String(n).padStart(2, "0")}T10:00:00Z`);
const at = (o) => new Map(Object.entries(o));
const old = (...list) => list.map((id) => S(id, "/a", "2026-11-01T10:00:00Z"));

test("pinned, then open, then the rest, each by the last opening or closing", () => {
  const m = listModel(old("a", "b", "c", "d", "e", "f"), { pinned: new Set(["a", "b"]), open: new Set(["b", "c", "d"]), moved: at({ a: D(2), b: D(1), c: D(3), d: D(4), e: D(5), f: D(6) }) });
  assert.deepEqual(m.map(fmt), ["a:0", "b:0", "d:0", "c:0", "f:0", "e:0"]);
  assert.deepEqual(m.map((r) => r.pinned), [true, true, false, false, false, false]);
  assert.ok(m.every((r) => r.main));
});

test("without a stored date the last activity stands in; equal dates go by id", () => {
  const rows = [S("z", "/", "2026-12-03T10:00:00Z"), S("y", "/", "2026-12-03T10:00:00Z"), { ...S("x", "/", "2026-12-09T10:00:00Z"), lastActivityAt: "2026-12-01T10:00:00Z" }, S("w", "/", "2026-11-01T10:00:00Z")];
  assert.deepEqual(listModel(rows, { moved: at({ w: D(2) }) }).map(fmt), ["y:0", "z:0", "w:0", "x:0"]);
  assert.equal(UiState.activityAt(rows[2]), "2026-12-01T10:00:00Z");
  assert.equal(UiState.activityAt({ ...rows[2], lastActivityAt: null }), "2026-12-09T10:00:00Z");
});

test("a session with no date at all counts as the newest", () => {
  assert.deepEqual(listModel([...old("a"), { sessionId: "new", cwd: "/b", title: "" }], { moved: at({ a: D(9) }) }).map(fmt), ["new:0", "a:0"]);
});

test("stale pinned ids are ignored", () => {
  assert.deepEqual(listModel(old("a"), { pinned: new Set(["gone"]) }).map(fmt), ["a:0"]);
});

const four = old("a", "b", "c", "d");
const ab = T(L("a"), L("b", "a"));
test("a closed parent with an open child is among the open ones, placed by its own date", () => {
  const m = listModel(four, { open: new Set(["b", "c"]), moved: at({ a: D(1), b: D(9), c: D(5), d: D(8) }), tree: ab });
  assert.deepEqual(m.map(fmt), ["c:0", "a:0", "b:1", "d:0"]);
});

test("a pinned child does not lift its tree", () => {
  const m = listModel(four, { pinned: new Set(["b"]), moved: at({ a: D(1), c: D(5), d: D(4) }), tree: ab, shown: ALL });
  assert.deepEqual(m.map(fmt), ["c:0", "d:0", "a:0", "sub:closed:1", "b:1"]);
  assert.ok(m.every((r) => !r.pinned));
});

test("a pinned tree stays on top with an open child", () => {
  const m = listModel(four, { pinned: new Set(["a"]), open: new Set(["b", "c"]), moved: at({ c: D(5) }), tree: ab });
  assert.deepEqual(m.slice(0, 3).map(fmt), ["a:0", "b:1", "c:0"]);
});

test("children are Open and Closed, each by date, at every level", () => {
  const rows = old("p", "k1", "k2", "k3", "k4", "g1", "g2");
  const opts = { open: new Set(["p", "k1", "k2", "g1"]), moved: at({ k1: D(1), k2: D(2), k3: D(3), k4: D(4), g1: D(5), g2: D(6) }), tree: T(L("p"), L("k1", "p"), L("k2", "p"), L("k3", "p"), L("k4", "p"), L("g1", "k2"), L("g2", "k2")) };
  const m = listModel(rows, opts);
  assert.deepEqual(m.map(fmt), ["p:0", "sub:open:1", "k2:1", "sub:open:2", "g1:2", "sub:closed:2", "k1:1", "sub:closed:1"]);
  const head = m.at(-1);
  assert.deepEqual([head.key, head.count, head.hidden, head.collapsed], [keys.closedChildren("p"), 2, ["k4", "k3"], true]);
  assert.deepEqual(listModel(rows, { ...opts, shown: ALL }).slice(-3).map(fmt), ["sub:closed:1", "k4:1", "k3:1"]);
});

test("an open grandchild keeps the path open", () => {
  assert.deepEqual(listModel(old("p", "a", "g"), { tree: T(L("a", "p"), L("g", "a")), open: new Set(["g"]) }).map(fmt), ["p:0", "a:1", "g:2"]);
});

test("a main row shows its folder, a child only another one", () => {
  const rows = [S("p", "/p"), S("k", "/p"), S("m", "/other")];
  const m = listModel(rows, { open: new Set(["p", "k", "m"]), tree: T(L("p"), L("k", "p"), L("m", "p")) });
  assert.deepEqual(Object.fromEntries(m.map((r) => [r.s.sessionId, r.showProject])), { p: true, k: false, m: true });
});

test("a query keeps a matching tree whole and expanded, the stored state untouched", () => {
  const rows = [...old("p", "x"), S("c", "/b", "2026-11-04T10:00:00Z", "needle")];
  const folded = new Set(["p"]);
  const shown = new Set();
  const m = listModel(rows, { tree: T(L("c", "p")), folded, shown, query: "needle" });
  assert.deepEqual(m.map(fmt), ["p:0", "sub:closed:1", "c:1"]);
  assert.deepEqual([m[0].folded, m[0].hidden, m[1].collapsed], [false, [], false]);
  assert.deepEqual([[...folded], shown.size], [["p"], 0]);
  assert.deepEqual(listModel(rows, { query: "nothing" }), []);
});

test("a child of an absent parent is a main session", () => {
  assert.deepEqual(listModel(old("c"), { tree: T(L("c", "gone")), pinned: new Set(["c"]) }).map((r) => [fmt(r), r.main, r.pinned]), [["c:0", true, true]]);
});

test("isMain follows the list's roots", () => {
  assert.equal(UiState.isMain(ab, "a", new Set(["a", "b"])), true);
  assert.equal(UiState.isMain(ab, "b", new Set(["a", "b"])), false);
  assert.equal(UiState.isMain(ab, "b", new Set(["b"])), true, "its parent is not listed");
});

test("a cycle lists each member once", () => {
  const m = listModel(old("a", "b"), { tree: T(L("a", "b", 1), L("b", "a", 2)), shown: ALL });
  assert.deepEqual(m.filter((r) => r.kind === "session").map((r) => r.s.sessionId).sort(), ["a", "b"]);
});

// folds: r → a, d; a → b, c, all open
const foldRows = old("r", "a", "b", "c", "d");
const foldOpts = { tree: T(L("a", "r"), L("d", "r"), L("b", "a"), L("c", "a")), open: new Set(["r", "a", "b", "c", "d"]), moved: at({ a: D(9), b: D(8), c: D(7), d: D(6) }) };

test("a fold hides all descendants and their headers", () => {
  const [r, ...rest] = listModel(foldRows, { ...foldOpts, open: new Set(["r", "a"]), folded: new Set(["r", "a"]) });
  assert.deepEqual([fmt(r), r.folded, r.hidden, rest], ["r:0", true, ["a", "b", "c", "d"], []]);
});

test("a folded child hides only its subtree", () => {
  const m = listModel(foldRows, { ...foldOpts, folded: new Set(["a"]) });
  assert.deepEqual(m.map(fmt), ["r:0", "a:1", "d:1"]);
  assert.deepEqual([m[0].hidden, m[1].hidden], [[], ["b", "c"]]);
});

test("a fold toggle only on rows with child rows", () => {
  assert.deepEqual(listModel(foldRows, foldOpts).map((r) => `${fmt(r)}:${r.hasChildren}`), ["r:0:true", "a:1:true", "b:2:false", "c:2:false", "d:1:false"]);
  assert.deepEqual(listModel(old("x"), { folded: new Set(["x"]) }).map((r) => [r.hasChildren, r.folded, r.hidden]), [[false, false, []]]);
});

test("sinceText", () => {
  const now = D(20);
  const s = 1000;
  const d = 86400 * s;
  const cases = [[45 * s, "45 s"], [-5 * s, "0 s"], [60 * s, "1 min"], [3599 * s, "59 min"], [2 * 3600 * s, "2 h"], [3 * d, "3 d"], [30 * d, "1 mo"], [364 * d, "12 mo"], [365 * d, "1 y"]];
  for (const [ago, text] of cases) assert.equal(UiState.sinceText(now - ago, now), text);
  assert.equal(UiState.sinceText("2026-12-20T09:55:00Z", now), "5 min");
  for (const none of ["nope", null, undefined]) assert.equal(UiState.sinceText(none, now), "");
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

test("folderName", () => {
  assert.equal(folderName("/x/a"), "a");
  assert.equal(folderName("C:\\w\\proj\\"), "proj");
  assert.equal(folderName("/"), "/");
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
