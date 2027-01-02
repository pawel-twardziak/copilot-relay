// Tests for the search in the changes browser's files: changes-search.mjs (which files, where their paths may lead) and
// files-search-worker.mjs (the scan).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createChangesSearch, searchItems } from "../changes-search.mjs";

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "changes-search-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

test("searchItems keeps only files the session's records allow", () => {
  const record = { repos: [{ root: "/r" }], loose: ["/tmp/l.txt"], opened: ["/o/x.md"] };
  const items = [["/r", "a/b.txt"], ["/other", "a.txt"], ["/r", "../out.txt"], [null, "/tmp/l.txt"], [null, "/o/x.md"], [null, "/etc/passwd"], "junk", ["/r", 5], null];
  assert.deepEqual(searchItems(record, items), [
    { id: 0, path: path.join("/r", "a/b.txt"), root: "/r" },
    { id: 3, path: "/tmp/l.txt", root: null },
    { id: 4, path: "/o/x.md", root: null },
  ]);
});

function setup(t, { allow = () => true } = {}) {
  const root = path.join(tempDir(t), "repo");
  mkdirSync(root);
  const record = { repos: [{ root }], loose: [], opened: [] };
  const search = createChangesSearch({ session: () => record, allowRule: async () => allow });
  t.after(() => search.close());
  const write = (rel, data) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), data);
  };
  return { root, record, write, run: (q, items) => search.search("s", q, items) };
}

test("counts, numbers the hits and names their lines; binary and missing files are skipped", async (t) => {
  const { root, write, run } = setup(t);
  write("a.txt", "one\n    Needle here needle\nx\nneedle\nneedle\n");
  write("b.bin", Buffer.from("needle\0needle"));
  write("c/d.txt", "nothing");
  write("e.txt", "a needle");
  const r = await run("needle", [[root, "a.txt"], [root, "b.bin"], [root, "c/d.txt"], [root, "gone.txt"], [root, "e.txt"]]);
  assert.equal(r.cancelled, false);
  assert.equal(r.matches, 5);
  assert.equal(r.total, 2);
  assert.deepEqual(r.files.map((f) => [f.id, f.count]), [[0, 4], [4, 1]]);
  assert.deepEqual(r.files[0].hits, [
    { k: 0, line: 2, snippet: { before: "", match: "Needle", after: " here needle" } },
    { k: 1, line: 2, snippet: { before: "Needle here ", match: "needle", after: "" } },
    { k: 2, line: 4, snippet: { before: "", match: "needle", after: "" } },
  ]);
});

test("shows the first 50 files, counts all", async (t) => {
  const { root, write, run } = setup(t);
  const items = Array.from({ length: 60 }, (_, i) => [root, `f${i}.txt`]);
  for (const [, rel] of items) write(rel, "needle");
  const r = await run("needle", items);
  assert.deepEqual([r.files.length, r.total, r.matches], [50, 60, 60]);
  assert.deepEqual(r.files.map((f) => f.id), Array.from({ length: 50 }, (_, i) => i), "in the list's order");
});

test("a refused path is not read; an opened file is read only while it is the file that was opened", { skip: process.platform === "win32" }, async (t) => {
  const { root, record, write, run } = setup(t, { allow: (p) => !p.includes("blocked") });
  write("blocked/a.txt", "needle");
  write("secret.txt", "needle");
  write("ok.txt", "needle");
  symlinkSync(path.join(root, "secret.txt"), path.join(root, "moved.txt"));
  record.opened = [path.join(root, "moved.txt"), path.join(root, "ok.txt")];
  const r = await run("needle", [[root, "blocked/a.txt"], [null, record.opened[0]], [null, record.opened[1]]]);
  assert.deepEqual(r.files.map((f) => f.id), [2]);
});

test("a link that leads out of its repository, and a loose file's path that leads elsewhere, are not read", { skip: process.platform === "win32" }, async (t) => {
  const { root, record, write, run } = setup(t);
  const outside = path.join(root, "..", "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "secret.txt"), "needle");
  writeFileSync(path.join(outside, "plain.txt"), "needle");
  write("real.txt", "needle");
  symlinkSync(path.join(outside, "secret.txt"), path.join(root, "notes.txt"));
  symlinkSync(outside, path.join(root, "dir"));
  symlinkSync("real.txt", path.join(root, "inside.txt"));
  symlinkSync(path.join(outside, "secret.txt"), path.join(outside, "loose.txt"));
  record.loose = [path.join(outside, "loose.txt"), path.join(outside, "plain.txt")];
  const r = await run("needle", [[root, "notes.txt"], [root, "dir/secret.txt"], [root, "inside.txt"], ...record.loose.map((p) => [null, p])]);
  assert.deepEqual(r.files.map((f) => f.id), [2, 4]);
});

test("a repository recorded through a link is searched", { skip: process.platform === "win32" }, async (t) => {
  const { root, record, write, run } = setup(t);
  write("a.txt", "needle");
  const link = path.join(root, "..", "link");
  symlinkSync(root, link);
  record.repos = [{ root: link }];
  assert.deepEqual((await run("needle", [[link, "a.txt"]])).files.map((f) => f.id), [0]);
});

test("more: the matches of a file are counted up to the find bar's limit", async (t) => {
  const { root, write, run } = setup(t);
  write("a.txt", "ab ".repeat(20001));
  write("b.txt", "ab");
  const r = await run("ab", [[root, "a.txt"], [root, "b.txt"]]);
  assert.deepEqual(r.files.map((f) => [f.count, f.more]), [[20000, true], [1, false]]);
  assert.deepEqual([r.matches, r.more], [20001, true]);
});

test("a newer query cancels the older one", async (t) => {
  const { root, write, run } = setup(t);
  write("a.txt", "needle");
  const [first, second] = await Promise.all([run("nee", [[root, "a.txt"]]), run("needle", [[root, "a.txt"]])]);
  assert.equal(first.cancelled, true);
  assert.equal(second.matches, 1);
});

test("the session's folder goes to the record: its repository is searched before it is recorded", async (t) => {
  const root = path.join(tempDir(t), "repo");
  mkdirSync(root);
  writeFileSync(path.join(root, "a.txt"), "needle");
  const session = async (id, cwd) => ({ repos: cwd === root ? [{ root }] : [], loose: [], opened: [] });
  const search = createChangesSearch({ session, allowRule: async () => () => true });
  t.after(() => search.close());
  assert.equal((await search.search("s", "needle", [[root, "a.txt"]], root)).total, 1);
  assert.equal((await search.search("s", "needle", [[root, "a.txt"]])).total, 0);
});
