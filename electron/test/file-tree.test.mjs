// Tests for the file tree's reading (electron/file-tree.mjs): one folder at a time, in real temp folders.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFileTree } from "../file-tree.mjs";

const win = process.platform === "win32";
const posix = { skip: win ? "POSIX only" : false };
const drives = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((d) => `${d}:`);
const local = { table: async () => ({ mounts: [], fixedDrives: drives }) };
const make = (over = {}) => createFileTree({ knows: () => true, git: null, ...local, ...over });
const names = (r) => r.entries.map((e) => `${e.name}${e.kind === "dir" ? "/" : ""}`);

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "file-tree-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
/** A temp folder with these files ("x/" makes an empty folder). */
function tree(t, files) {
  const dir = path.join(tempDir(t), "work");
  mkdirSync(dir);
  for (const f of files) {
    const p = path.join(dir, f);
    mkdirSync(f.endsWith("/") ? p : path.dirname(p), { recursive: true });
    if (!f.endsWith("/")) writeFileSync(p, f);
  }
  return dir;
}

test("folders first, natural order without case, dotfiles in, .git out", async (t) => {
  const d = tree(t, ["b.txt", "A.txt", "f10.txt", "f2.txt", ".env", ".git/HEAD", "Zed/x", "alpha/x"]);
  assert.deepEqual(names(await make().read(d, "")), ["alpha/", "Zed/", ".env", "A.txt", "b.txt", "f2.txt", "f10.txt"]);
});

test("only the asked level, and a nested one by rel", async (t) => {
  const d = tree(t, ["a/b/c.txt", "a/d.txt"]);
  const root = await make().read(d, "");
  assert.deepEqual(names(root), ["a/"]);
  assert.equal(root.real, d);
  assert.deepEqual(root.entries[0], { name: "a", kind: "dir", link: false, outside: false, repo: false });
  assert.deepEqual(names(await make().read(d, "a")), ["b/", "d.txt"]);
});

test("a folder with its own .git, a folder or a file, is a repo", async (t) => {
  const d = tree(t, ["one/.git/HEAD", "two/.git", "three/x"]);
  const { entries } = await make().read(d, "");
  assert.deepEqual(entries.map((e) => [e.name, e.repo]), [["one", true], ["three", false], ["two", true]]);
});

test("links: inside, outside, broken", posix, async (t) => {
  const d = tree(t, ["in/x", "f.txt"]);
  const out = path.join(d, "..", "out");
  mkdirSync(out);
  writeFileSync(path.join(out, "o.txt"), "o");
  symlinkSync("in", path.join(d, "l-in"));
  symlinkSync(out, path.join(d, "l-out"));
  symlinkSync(path.join(out, "o.txt"), path.join(d, "l-file"));
  symlinkSync("nowhere", path.join(d, "l-broken"));
  const { entries } = await make().read(d, "");
  const of = (name) => entries.find((e) => e.name === name);
  assert.deepEqual(of("l-in"), { name: "l-in", kind: "dir", link: true, outside: false, repo: false });
  assert.deepEqual(of("l-out"), { name: "l-out", kind: "dir", link: true, outside: true, repo: false });
  assert.deepEqual(of("l-file"), { name: "l-file", kind: "file", link: true, outside: true, repo: false });
  assert.deepEqual(of("l-broken"), { name: "l-broken", kind: "file", link: true, outside: false, repo: false });
});

test("a linked folder that leads outside is not read", posix, async (t) => {
  const d = tree(t, ["x"]);
  symlinkSync(path.join(d, ".."), path.join(d, "up"));
  await assert.rejects(make().read(d, "up"), /leads outside the session folder/);
});

test("a link back to the folder itself does not loop", posix, async (t) => {
  const d = tree(t, ["a/f"]);
  symlinkSync(d, path.join(d, "a", "up"));
  assert.deepEqual(names(await make().read(d, "a/up")), ["a/"]);
});

test("a link to a network location is outside, and not looked at", posix, async (t) => {
  const d = tree(t, ["x"]);
  const mount = path.join(d, "..", "nfs");
  mkdirSync(mount);
  symlinkSync(mount, path.join(d, "share"));
  const r = await make({ table: async () => ({ mounts: [path.resolve(mount)] }) }).read(d, "");
  assert.deepEqual(r.entries[0], { name: "share", kind: "file", link: true, outside: true, repo: false });
});

test("rel cannot leave the folder", async (t) => {
  const d = tree(t, ["a/x"]);
  for (const rel of ["../x", "/etc", "a/../../x", null, 3]) await assert.rejects(make().read(d, rel), /Invalid path/, String(rel));
});

test("an unknown folder is refused before the disk is touched", async () => {
  const table = async () => assert.fail("looked further");
  await assert.rejects(make({ knows: () => false, table }).read("/nowhere", ""), /Unknown folder/);
});

test("a network folder is not read", posix, async (t) => {
  const d = tree(t, ["x"]);
  assert.deepEqual(await make({ table: async () => ({ mounts: [d] }) }).read(d, ""), { network: true });
});

test("a UNC folder is refused by its text", async () => {
  assert.deepEqual(await make({ platform: "win32" }).read("\\\\host\\x", ""), { network: true });
});

test("automatic without a table reads nothing; a click reads", async (t) => {
  const d = tree(t, ["x"]);
  const noTable = make({ table: async () => null });
  assert.deepEqual(await noTable.read(d, "", { automatic: true }), { skipped: true });
  assert.deepEqual(names(await noTable.read(d, "")), ["x"]);
  assert.deepEqual(names(await make().read(d, "", { automatic: true })), ["x"]);
});

test("sockets are left out", posix, async (t) => {
  const d = tree(t, ["x"]);
  const server = net.createServer().listen(path.join(d, "s.sock"));
  await new Promise((resolve) => server.on("listening", resolve));
  t.after(() => server.close());
  assert.deepEqual(names(await make().read(d, "")), ["x"]);
});

test("a missing folder, and a file in its place", async (t) => {
  const d = tree(t, ["x"]);
  await assert.rejects(make().read(path.join(d, "no"), ""), /^Error: Folder not found/);
  await assert.rejects(make().read(d, "no"), /^Error: Folder not found/);
  await assert.rejects(make().read(d, "x"), /^Error: Folder not found/);
});
