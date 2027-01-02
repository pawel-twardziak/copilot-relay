// Tests for the memory of the file tree (electron/renderer/tree-store.js): reads answered by hand, in any order.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const TreeStore = createRequire(import.meta.url)("../renderer/tree-store.js");
const dir = (name, extra = {}) => ({ name, kind: "dir", link: false, outside: false, repo: false, ...extra });
const file = (name) => ({ name, kind: "file", link: false, outside: false, repo: false });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A store whose reads and status calls wait in `reads` / `asks` for ok(...) or fail(message). */
function setup() {
  const s = { reads: [], asks: [], changes: [] };
  const waiting = (list, call) =>
    new Promise((resolve, reject) => list.push({ ...call, ok: (v) => (resolve(v), tick()), fail: (m) => (reject(new Error(m)), tick()) }));
  s.store = TreeStore.create({
    read: (cwd, rel, opts) => waiting(s.reads, { cwd, rel, automatic: opts?.automatic === true }),
    status: (cwd, repos) => waiting(s.asks, { cwd, repos }),
    onChange: (cwd) => s.changes.push(cwd),
  });
  /** Answers the oldest waiting read of rel with these entries. */
  s.answer = (rel, entries, cwd) => s.take(rel, cwd).ok({ real: `/real${cwd ?? ""}`, entries });
  s.take = (rel, cwd) => s.reads.splice(s.reads.findIndex((r) => r.rel === rel && (cwd === undefined || r.cwd === cwd)), 1)[0];
  s.names = (rel, cwd = "/a") => s.store.get(cwd).folders.get(rel)?.entries?.map((e) => e.name) ?? null;
  return s;
}
/** A store that read "", "a" and "b" of /a. */
async function read3() {
  const s = setup();
  s.store.open("/a", "");
  await s.answer("", [dir("a"), dir("b"), file("f")]);
  s.store.open("/a", "a");
  await s.answer("a", [dir("x"), file("a1")]);
  s.store.open("/a", "b");
  await s.answer("b", [file("b1")]);
  return s;
}

test("an unknown folder is empty", () => {
  const { store } = setup();
  assert.deepEqual(store.get("/a"), { real: null, network: false, folders: new Map(), status: { files: {}, ignored: [], error: null } });
});

test("a folder is read once and remembered", async () => {
  const s = setup();
  const first = s.store.open("/a", "");
  const joined = s.store.open("/a", "");
  assert.equal(s.store.get("/a").folders.get("").reading, true);
  assert.equal(s.reads.length, 1, "the second open joins the read");
  await s.answer("", [file("f")]);
  await Promise.all([first, joined]);
  await s.store.open("/a", "");
  assert.equal(s.reads.length, 0);
  assert.deepEqual(s.names(""), ["f"]);
  assert.equal(s.store.get("/a").real, "/real");
  assert.deepEqual(s.store.get("/a").folders.get(""), { entries: [file("f")], reading: false, error: null, stale: false, limit: 2000 });
  assert.ok(s.changes.length >= 2 && s.changes.every((c) => c === "/a"));
});

test("old entries stay while a refresh reads", async () => {
  const s = await read3();
  s.store.refresh("/a", []);
  const root = s.store.get("/a").folders.get("");
  assert.equal(root.reading, true);
  assert.deepEqual(s.names(""), ["a", "b", "f"]);
});

test("an older answer never replaces a newer one", async () => {
  const s = setup();
  s.store.refresh("/a", []);
  s.store.refresh("/a", []);
  const [older, newer] = s.reads;
  await newer.ok({ real: "/a", entries: [file("new")] });
  await older.ok({ real: "/a", entries: [file("old")] });
  assert.deepEqual(s.names(""), ["new"]);
  assert.equal(s.store.get("/a").folders.get("").reading, false);
});

test("an older status never replaces a newer one", async () => {
  const s = await read3();
  s.store.refresh("/a", []);
  await s.answer("", [file("f")]);
  s.store.refresh("/a", []);
  await s.answer("", [file("f")]);
  const [older, newer] = s.asks;
  const of = (state) => ({ files: { f: { state, root: "/a", path: "f" } }, ignored: [], error: null });
  await newer.ok(of("A"));
  await older.ok(of("M"));
  assert.equal(s.store.get("/a").status.files.f.state, "A");
});

test("answers land in their own folder's tree", async () => {
  const s = setup();
  s.store.open("/a", "");
  s.store.open("/b", "");
  await s.answer("", [file("of-b")], "/b");
  await s.answer("", [file("of-a")], "/a");
  assert.deepEqual([s.names("", "/a"), s.names("", "/b")], [["of-a"], ["of-b"]]);
});

test("a refresh reads the root and the open folders, and marks the rest stale", async () => {
  const s = await read3();
  s.store.refresh("/a", ["a"]);
  assert.deepEqual(s.reads.map((r) => r.rel).sort(), ["", "a"]);
  assert.equal(s.store.get("/a").folders.get("b").stale, true);
  assert.deepEqual(s.names("b"), ["b1"], "its old content shows meanwhile");
  s.store.open("/a", "b");
  await s.answer("b", [file("b2")]);
  assert.deepEqual([s.names("b"), s.store.get("/a").folders.get("b").stale], [["b2"], false]);
});

test("an open folder that is gone is dropped with what is below it, whichever answer comes first", async () => {
  for (const rootFirst of [true, false]) {
    const s = await read3();
    s.store.open("/a", "a/x");
    await s.answer("a/x", [file("deep")]);
    s.store.refresh("/a", ["a", "a/x", "b"]);
    const root = () => s.answer("", [dir("b"), file("a")]); // a file took the name
    if (rootFirst) await root();
    await s.take("a").fail("Folder not found: /a/a");
    await s.take("a/x").fail("Folder not found: /a/a/x");
    if (!rootFirst) await root();
    await s.answer("b", [file("b1")]);
    assert.deepEqual([...s.store.get("/a").folders.keys()].sort(), ["", "b"], `root first: ${rootFirst}`);
  }
});

test("a failed read keeps its message and is tried again on the next open", async () => {
  const s = setup();
  const opened = s.store.open("/a", "");
  await s.reads.shift().fail("EACCES");
  await opened; // not rejected
  assert.deepEqual(s.store.get("/a").folders.get(""), { entries: null, reading: false, error: "EACCES", stale: false, limit: 2000 });
  s.store.open("/a", "");
  await s.answer("", [file("f")]);
  assert.deepEqual([s.names(""), s.store.get("/a").folders.get("").error], [["f"], null]);
});

test("preload: four at a time, each folder once, automatic; a slow one does not hold the others", async () => {
  const s = setup();
  s.store.open("/done", "");
  await s.answer("", [], "/done");
  const all = s.store.preload(["/slow", "/1", "/2", "/1", "/3", "/4", "/5", "/done", "/6"]);
  const seen = [];
  while (s.reads.some((r) => r.cwd !== "/slow")) {
    assert.ok(s.reads.length <= 4, `${s.reads.length} at a time`);
    const i = s.reads.findIndex((r) => r.cwd !== "/slow");
    const [r] = s.reads.splice(i, 1);
    assert.deepEqual([r.rel, r.automatic], ["", true]);
    seen.push(r.cwd);
    await r.ok({ real: r.cwd, entries: [] });
  }
  assert.deepEqual(seen.sort(), ["/1", "/2", "/3", "/4", "/5", "/6"]);
  await s.reads[0].ok({ real: "/slow", entries: [] });
  await all;
  assert.equal(s.asks.length, 0, "no git at start");
});

test("preload: a skipped or failed folder is read later by open, not automatically", async () => {
  const s = setup();
  s.store.preload(["/skip", "/fail"]);
  await s.take("", "/skip").ok({ skipped: true });
  await s.take("", "/fail").fail("gone");
  for (const cwd of ["/skip", "/fail"]) {
    assert.equal(s.store.get(cwd).folders.size, 0);
    s.store.open(cwd, "");
    assert.equal(s.reads.at(-1).automatic, false);
  }
});

test("an open that joined a skipped preload reads by itself", async () => {
  const s = setup();
  s.store.preload(["/a"]);
  const opened = s.store.open("/a", "");
  assert.equal(s.reads.length, 1);
  await s.reads.shift().ok({ skipped: true });
  assert.equal(s.reads.length, 1);
  await s.answer("", [file("f")]);
  await opened;
  assert.deepEqual(s.names(""), ["f"]);
});

test("a joined read that a refresh replaces does not end the open early", async () => {
  const s = setup();
  s.store.open("/a", "");
  let names = null;
  s.store.open("/a", "").then(() => (names = s.names("")));
  s.store.refresh("/a", []);
  await s.reads.shift().ok({ real: "/a", entries: [file("old")] });
  assert.equal(names, null, "still waiting");
  await s.answer("", [file("new")]);
  assert.deepEqual(names, ["new"]);
});

test("a network folder has no entries and no status", async () => {
  const s = setup();
  s.store.refresh("/a", []);
  await s.reads.shift().ok({ network: true });
  assert.equal(s.store.get("/a").network, true);
  assert.equal(s.asks.length, 0);
});

test("a refresh asks the status for the repositories of every read folder", async () => {
  const s = setup();
  const done = s.store.refresh("/a", ["x"]);
  await s.answer("", [dir("one", { repo: true }), dir("x")]);
  assert.equal(s.asks.length, 0, "after the folders");
  await s.answer("x", [dir("two", { repo: true })]);
  assert.deepEqual(s.asks.map((a) => a.repos), [["one", "x/two"]]);
  const status = { files: {}, ignored: ["x/y"], error: null };
  await s.asks[0].ok(status);
  await done;
  assert.deepEqual(s.store.get("/a").status, status);
});

test("a folder opened later that holds a repository asks the status again", async () => {
  const s = await read3();
  s.store.open("/a", "a/x");
  await s.answer("a/x", [file("f")]);
  assert.equal(s.asks.length, 0);
  s.store.open("/a", "c");
  await s.answer("c", [dir("r", { repo: true })]);
  assert.deepEqual(s.asks.map((a) => a.repos), [["c/r"]]);
});

test("a failed status keeps the colours and its message", async () => {
  const s = await read3();
  s.store.refresh("/a", []);
  await s.answer("", [file("f")]);
  const files = { f: { state: "M", root: "/a", path: "f" } };
  await s.asks.shift().ok({ files, ignored: [], error: null });
  s.store.refresh("/a", []);
  await s.answer("", [file("f")]);
  await s.asks.shift().fail("boom");
  assert.deepEqual(s.store.get("/a").status, { files, ignored: [], error: "boom" });
});

test("more raises a folder's limit, which a refresh keeps", async () => {
  const s = await read3();
  s.store.more("/a", "");
  s.store.refresh("/a", []);
  await s.answer("", [file("f")]);
  assert.equal(s.store.get("/a").folders.get("").limit, 4000);
});

test("repos: the folders with a .git among everything read", async () => {
  const s = setup();
  assert.deepEqual(s.store.repos("/a"), [], "an unread folder");
  s.store.open("/a", "");
  await s.answer("", [dir("a", { repo: true }), dir("c"), file("f")]);
  s.store.open("/a", "c");
  await s.answer("c", [dir("deep", { repo: true }), dir("plain")]);
  assert.deepEqual(s.store.repos("/a"), ["a", "c/deep"]);
});
