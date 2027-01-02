// Tests for the changes browser list model in electron/renderer/changes-model.js.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const ChangesModel = createRequire(import.meta.url)("../renderer/changes-model.js");

const file = (path, extra = {}) => ({ path, state: "M", uncommitted: false, committed: false, touched: true, dirtyAtStart: false, ...extra });
const repo = (root, files) => ({ root, name: root, files });

test("abs: root and rel with the platform's separator; a loose file's path as is", () => {
  assert.equal(ChangesModel.abs("/home/u/repo", "a/b.txt", "linux"), "/home/u/repo/a/b.txt");
  assert.equal(ChangesModel.abs("/home/u/repo/", "b.txt", "linux"), "/home/u/repo/b.txt");
  assert.equal(ChangesModel.abs("C:\\Repo", "a/b.txt", "win32"), "C:\\Repo\\a\\b.txt");
  assert.equal(ChangesModel.abs("C:\\Repo\\", "b.txt", "win32"), "C:\\Repo\\b.txt");
  assert.equal(ChangesModel.abs(null, "/x/loose.txt", "linux"), "/x/loose.txt");
  assert.equal(ChangesModel.abs(null, "C:\\x\\loose.txt", "win32"), "C:\\x\\loose.txt");
});

test("key: repository file and loose file", () => {
  assert.equal(ChangesModel.key("/r", "a/b.txt"), ChangesModel.key("/r", "a/b.txt"));
  assert.notEqual(ChangesModel.key("/r", "a"), ChangesModel.key("/s", "a"));
  assert.notEqual(ChangesModel.key(null, "/r/a"), ChangesModel.key("/r", "a"));
});

test("pick: keeps a listed key, else first file, else loose, else null", () => {
  const data = { repos: [repo("/e", []), repo("/r", [file("a"), file("b")])], loose: ["/x/y"] };
  assert.equal(ChangesModel.pick(data, ChangesModel.key("/r", "b")), ChangesModel.key("/r", "b"));
  assert.equal(ChangesModel.pick(data, ChangesModel.key("/r", "gone")), ChangesModel.key("/r", "a"));
  assert.equal(ChangesModel.pick(data, null), ChangesModel.key("/r", "a"));
  assert.equal(ChangesModel.pick(data, ChangesModel.key(null, "/x/y")), ChangesModel.key(null, "/x/y"));
  const looseOnly = { repos: [repo("/e", [])], loose: ["/x/y", "/x/z"] };
  assert.equal(ChangesModel.pick(looseOnly, ChangesModel.key("/r", "a")), ChangesModel.key(null, "/x/y"));
  assert.equal(ChangesModel.pick({ repos: [], loose: [] }, "k"), null);
});

test("locate: win32 returns the spelling the list holds; otherwise rel stays as computed", () => {
  const win = { repos: [repo("c:/repo", [file("A/b.txt")])], loose: [] };
  assert.deepEqual(ChangesModel.locate(win, "C:\\Repo\\a\\B.TXT", "win32"), { root: "c:/repo", rel: "A/b.txt" });
  assert.deepEqual(ChangesModel.locate(win, "C:\\Repo\\other.txt", "win32"), { root: "c:/repo", rel: "other.txt" });
});

test("locate: a root with a trailing slash", () => {
  const data = { repos: [repo("/w/r/", [])], loose: [] };
  assert.deepEqual(ChangesModel.locate(data, "/w/r/a.txt", "linux"), { root: "/w/r/", rel: "a.txt" });
});

test("splitName", () => {
  assert.deepEqual(ChangesModel.splitName("electron/main.mjs"), { dir: "electron/", name: "main.mjs" });
  assert.deepEqual(ChangesModel.splitName("main.mjs"), { dir: "", name: "main.mjs" });
});

test("locate: inner root wins, outside is null, win32 is case and slash insensitive", () => {
  const data = { repos: [repo("/w/outer", []), repo("/w/outer/inner", [])], loose: [] };
  assert.deepEqual(ChangesModel.locate(data, "/w/outer/inner/a/b.txt", "linux"), { root: "/w/outer/inner", rel: "a/b.txt" });
  assert.deepEqual(ChangesModel.locate(data, "/w/outer/c.txt", "linux"), { root: "/w/outer", rel: "c.txt" });
  assert.equal(ChangesModel.locate(data, "/w/other/c.txt", "linux"), null);
  assert.equal(ChangesModel.locate(data, "/w/outer-x/c.txt", "linux"), null);
  assert.equal(ChangesModel.locate(data, "/W/Outer/c.txt", "linux"), null);
  const win = { repos: [repo("c:/repo", [])], loose: [] };
  assert.deepEqual(ChangesModel.locate(win, "C:\\Repo\\a\\b.txt", "win32"), { root: "c:/repo", rel: "a/b.txt" });
});

test("clampRatio: a finite number clamped to 0.2–0.8, anything else 0.5", () => {
  assert.equal(ChangesModel.clampRatio(0.1), 0.2);
  assert.equal(ChangesModel.clampRatio(0.95), 0.8);
  assert.equal(ChangesModel.clampRatio(0.3), 0.3);
  assert.equal(ChangesModel.clampRatio(NaN), 0.5);
  assert.equal(ChangesModel.clampRatio(Infinity), 0.5);
  assert.equal(ChangesModel.clampRatio("x"), 0.5);
  assert.equal(ChangesModel.clampRatio("0.3"), 0.5);
});

test("parsePrefs: the view, the ratio and the text size, old and broken values", () => {
  const p = (v) => ChangesModel.parsePrefs(JSON.stringify(v));
  assert.deepEqual(ChangesModel.parsePrefs(null), { view: "diff", ratio: 0.5, scale: 1 });
  assert.deepEqual(ChangesModel.parsePrefs("{"), { view: "diff", ratio: 0.5, scale: 1 });
  assert.deepEqual(p({ view: "both", ratio: 0.3 }), { view: "both", ratio: 0.3, scale: 1 });
  assert.deepEqual(p({ view: "file" }), { view: "file", ratio: 0.5, scale: 1 });
  assert.deepEqual(p({ showFile: true, ratio: 9 }), { view: "both", ratio: 0.8, scale: 1 });
  assert.deepEqual(p({ showFile: false }), { view: "diff", ratio: 0.5, scale: 1 });
  assert.deepEqual(p({ view: "sideways", showFile: true }), { view: "both", ratio: 0.5, scale: 1 });
  assert.deepEqual(p({ view: "sideways" }), { view: "diff", ratio: 0.5, scale: 1 });
  assert.deepEqual(p({ view: "file", ratio: 0.3, scale: 1.4 }), { view: "file", ratio: 0.3, scale: 1.4 });
});

test("viewFor: the stored view, the diff for a commit, the file where there is no diff", () => {
  for (const v of ["diff", "file", "both"]) {
    assert.equal(ChangesModel.viewFor(v, "change"), v);
    assert.equal(ChangesModel.viewFor(v, "nodiff"), "file");
  }
  assert.equal(ChangesModel.viewFor("file", "commit"), "diff");
  assert.equal(ChangesModel.viewFor("both", "commit"), "both");
  assert.equal(ChangesModel.viewFor("diff", "commit"), "diff");
});

test("openedShown: without the files the changes list holds, the newest 20", () => {
  const data = { repos: [repo("/r", [file("a.txt")])], loose: ["/tmp/l.txt"], opened: ["/r/a.txt", "/r/docs/b.md", "/tmp/l.txt", "/else/c.txt", "/r/A.txt"] };
  // /r/docs/b.md is under a listed root but not a changed file: it stays
  assert.deepEqual(ChangesModel.openedShown(data, "linux"), ["/r/docs/b.md", "/else/c.txt", "/r/A.txt"]);
  const win = { repos: [repo("C:\\R", [file("Sub/A.txt")])], loose: ["C:\\T\\L.txt"], opened: ["c:\\r\\sub\\a.txt", "C:\\t\\l.TXT", "C:\\R\\other.txt"] };
  assert.deepEqual(ChangesModel.openedShown(win, "win32"), ["C:\\R\\other.txt"]);
  const many = { repos: [repo("/r", [file("a.txt")])], loose: [], opened: ["/r/a.txt", ...Array.from({ length: 25 }, (_, i) => `/o/${i}.txt`)] };
  const shown = ChangesModel.openedShown(many, "linux");
  assert.equal(shown.length, 20);
  assert.equal(shown[0], "/o/0.txt"); // the hidden one does not use a place
  assert.deepEqual(ChangesModel.openedShown(null, "linux"), []);
  assert.deepEqual(ChangesModel.openedShown({ repos: [], loose: [] }, "linux"), []);
});

test("openedLabel: relative inside the session folder, else absolute", () => {
  const l = ChangesModel.openedLabel;
  assert.deepEqual(l("/w/docs/b.md", "/w", "linux"), { dir: "docs/", name: "b.md" });
  assert.deepEqual(l("/w/b.md", "/w/", "linux"), { dir: "", name: "b.md" });
  assert.deepEqual(l("/work2/a.txt", "/w", "linux"), { dir: "/work2/", name: "a.txt" });
  assert.deepEqual(l("/else/c.txt", null, "linux"), { dir: "/else/", name: "c.txt" });
  assert.deepEqual(l("C:\\W\\docs\\b.md", "c:\\w", "win32"), { dir: "docs\\", name: "b.md" });
});

test("samePath, commitLabel, keepVersion", () => {
  assert.equal(ChangesModel.samePath("/a/B", "/a/b", "linux"), false);
  assert.equal(ChangesModel.samePath("C:\\a\\B", "c:/A/b", "win32"), true);
  const c = { sha: "a1b2c3d4e5f6", subject: "fix: x", author: "Ann", date: "2026-11-22 10:00" };
  assert.deepEqual(ChangesModel.commitLabel(c), { label: "a1b2c3d fix: x", title: "Ann · 2026-11-22 10:00" });
  assert.equal(ChangesModel.keepVersion("uncommitted", []), "uncommitted");
  assert.equal(ChangesModel.keepVersion("a1b2c3d4e5f6", [c]), "a1b2c3d4e5f6");
  assert.equal(ChangesModel.keepVersion("gone", [c]), "uncommitted");
});

test("pick: an opened row is kept while it is listed, and is the last fallback", () => {
  const k = ChangesModel.key;
  assert.equal(ChangesModel.pick({ repos: [], loose: [], opened: ["/o/x.txt"] }, null, "linux"), k(null, "/o/x.txt"));
  const d = { repos: [repo("/r", [file("a.txt")])], loose: [], opened: ["/o/x.txt", "/r/a.txt"] };
  assert.equal(ChangesModel.pick(d, k(null, "/o/x.txt"), "linux"), k(null, "/o/x.txt"));
  assert.equal(ChangesModel.pick(d, k(null, "/r/a.txt"), "linux"), k("/r", "a.txt")); // hidden: it moved up
});

test("pick: the selection follows a file that moves between the two lists", () => {
  const k = ChangesModel.key;
  const up = { repos: [repo("/r", [file("z.txt"), file("a.txt")])], loose: [], opened: ["/r/a.txt"] };
  assert.equal(ChangesModel.pick(up, k(null, "/r/a.txt"), "linux"), k("/r", "a.txt"));
  const down = { repos: [], loose: [], opened: ["/o/x.txt", "/r/a.txt"] };
  assert.equal(ChangesModel.pick(down, k("/r", "a.txt"), "linux"), k(null, "/r/a.txt"));
  const win = { repos: [repo("C:\\R", [file("z.txt"), file("Sub/A.txt")])], loose: [], opened: ["c:\\r\\sub\\a.txt"] };
  assert.equal(ChangesModel.pick(win, k(null, "c:\\r\\sub\\a.txt"), "win32"), k("C:\\R", "Sub/A.txt"));
  assert.equal(ChangesModel.pick(up, k("/r", "gone.txt"), "linux"), k("/r", "z.txt"));
  assert.equal(ChangesModel.pick(up, k(null, "/nowhere"), "linux"), k("/r", "z.txt"));
});

test("filterData: files by their path, case-insensitive, either separator; empty groups go", () => {
  const f = (p) => ({ path: p });
  const data = {
    repos: [
      { root: "/r", name: "r", files: [f("src/App.js"), f("docs/a.md")] },
      { root: "/q", name: "q", files: [f("x.txt")] },
    ],
    loose: ["/tmp/app.log", "/tmp/z"],
  };
  const r = ChangesModel.filterData(data, "SRC\\app");
  assert.deepEqual(r.repos.map((x) => [x.root, x.files.map((y) => y.path)]), [["/r", ["src/App.js"]]]);
  assert.deepEqual(r.loose, []);
  assert.deepEqual(ChangesModel.filterData(data, "app").loose, ["/tmp/app.log"]);
  assert.equal(ChangesModel.filterData(data, "  "), data);
  assert.equal(ChangesModel.filterData(null, "a"), null);
  assert.equal(data.repos[0].files.length, 2, "the list itself is not changed");
});

test("viewFor: a search hit shows the file, next to the diff when Both is stored", () => {
  assert.equal(ChangesModel.viewFor("diff", "hit"), "file");
  assert.equal(ChangesModel.viewFor("file", "hit"), "file");
  assert.equal(ChangesModel.viewFor("both", "hit"), "both");
});

test("step walks the keys and stops at the ends", () => {
  const { step } = ChangesModel;
  const k = ["a", "b", "c"];
  assert.equal(step(k, "b", 1), "c");
  assert.equal(step(k, "b", -1), "a");
  assert.equal(step(k, "c", 1), null);
  assert.equal(step(k, "a", -1), null);
  assert.equal(step(k, null, 1), "a");
  assert.equal(step(k, "zz", 1), "a");
  assert.equal(step(k, null, -1), null);
  assert.equal(step([], null, 1), null);
});

// --- the selection and the other files by section --------------------------------------------------------------

const inside = (p) => p.startsWith("/w/");
const K = (path) => ChangesModel.key(null, path);
const files = (...paths) => paths.map((path) => ({ path }));

test("otherRows: outside only, newest first, then the agent's files", () => {
  const data = { repos: [{ root: "/r", files: files("in-git.txt") }], loose: ["/w/l.txt", "/o/agent.txt", "/o/both.txt"], opened: ["/o/new.txt", "/w/a.txt", "/r/in-git.txt", "/o/both.txt"] };
  assert.deepEqual(ChangesModel.otherRows(data, inside), [
    { path: "/o/new.txt", agent: false },
    { path: "/r/in-git.txt", agent: false }, // also in Git changes: it stays listed
    { path: "/o/both.txt", agent: false },
    { path: "/o/agent.txt", agent: true },
  ]);
  const many = { repos: [], loose: ["/o/l"], opened: Array.from({ length: 30 }, (_, i) => `/o/${i}`) };
  const rows = ChangesModel.otherRows(many, inside);
  assert.equal(rows.length, 21);
  assert.deepEqual([rows[0].path, rows[19].path, rows[20].path], ["/o/0", "/o/19", "/o/l"]);
  assert.deepEqual(ChangesModel.otherRows(null, inside), []);
});

test("otherRows: an unsaved edit has a row only when nothing else lists it", () => {
  const data = { repos: [{ root: "/r", files: files("in-git.txt") }], loose: ["/o/agent.txt"], opened: ["/o/new.txt"] };
  const unsaved = ["/r/in-git.txt", "/o/agent.txt", "/o/new.txt", "/o/left.txt", "/w/deleted.txt", "/r/clean.txt"];
  const edit = (path) => ({ path, agent: false, edit: true });
  const listed = [{ path: "/o/new.txt", agent: false }, { path: "/o/agent.txt", agent: true }];
  assert.deepEqual(ChangesModel.otherRows(data, inside, { unsaved }), [edit("/o/left.txt"), edit("/w/deleted.txt"), edit("/r/clean.txt"), ...listed]);
  assert.deepEqual(ChangesModel.otherRows(data, inside), listed);
  // opened, but past the limit
  assert.deepEqual(ChangesModel.otherRows({ repos: [], loose: [], opened: ["/o/1", "/o/2"] }, inside, { limit: 1, unsaved: ["/o/2"] }), [edit("/o/2"), { path: "/o/1", agent: false }]);
  assert.deepEqual(ChangesModel.otherRows(null, inside, { unsaved }), [], "not known yet what is listed");
  const win = { repos: [{ root: "C:/r", files: files("Sub/A.txt") }], loose: [], opened: [] };
  assert.deepEqual(ChangesModel.otherRows(win, () => false, { unsaved: ["C:\\r\\sub\\a.txt"], platform: "win32" }), []);
});

test("pickSel: an unsaved edit's row is a row of Other files", () => {
  const data = { repos: [], loose: [], opened: [] };
  const pick = (sel, unsaved) => ChangesModel.pickSel(data, sel, { inside, platform: "linux", unsaved });
  const row = { section: "other", key: K("/o/e.txt"), version: "uncommitted" };
  assert.equal(pick(row, ["/o/e.txt"]), row);
  assert.equal(pick(row, []), null);
  assert.deepEqual(pick({ section: "git", key: ChangesModel.key("/o", "e.txt"), version: "uncommitted" }, ["/o/e.txt"]), row);
});

test("migrateSel: the section of a selection stored without one", () => {
  const of = (key) => ChangesModel.migrateSel({ key, version: "uncommitted" }, inside)?.section;
  assert.equal(of(ChangesModel.key("/r", "a")), "git");
  assert.equal(of(K("/w/a")), "files");
  assert.equal(of(K("/o/a")), "other");
  for (const bad of ["rubbish", "[1]", "{}", "[null,3]"]) assert.equal(of(bad), undefined, bad);
  assert.equal(ChangesModel.migrateSel(null, inside), null);
  const whole = { section: "other", key: K("/w/a"), version: "uncommitted" };
  assert.deepEqual(ChangesModel.migrateSel(whole, inside), whole);
});

test("pickSel: keeps what is listed, follows a file to its other row, never picks a first one", () => {
  const data = { repos: [{ root: "/w", files: files("a.txt") }, { root: "/o", files: files("b.txt") }], loose: [], opened: ["/o/gone.txt"] };
  const pick = (sel) => ChangesModel.pickSel(data, sel, { inside, platform: "linux" });
  const git = (root, rel, version = "uncommitted") => ({ section: "git", key: ChangesModel.key(root, rel), version });
  assert.equal(pick(null), null);
  assert.deepEqual(pick(git("/w", "a.txt", "abc")), git("/w", "a.txt", "abc"));
  assert.deepEqual(pick(git("/w", "gone.txt", "abc")), { section: "files", key: K("/w/gone.txt"), version: "uncommitted" });
  assert.deepEqual(pick(git("/o", "gone.txt")), { section: "other", key: K("/o/gone.txt"), version: "uncommitted" });
  assert.equal(pick(git("/o", "nowhere.txt")), null);
  const inTree = { section: "files", key: K("/w/deleted"), version: "uncommitted" };
  assert.deepEqual(pick(inTree), inTree);
  const other = { section: "other", key: K("/o/gone.txt"), version: "uncommitted" };
  assert.deepEqual(pick(other), other);
  assert.equal(pick({ ...other, key: K("/o/x") }), null);
});
