// Tests for the file tree's reading (electron/file-tree.mjs): one folder at a time, in real temp folders.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFileTree } from "../file-tree.mjs";
import { createGit } from "../repo-git.mjs";
import { dirLinkKinds, linkDirSync } from "./fixtures/links.mjs";
import { gitIn, isolatedRun } from "./git-helper.mjs";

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

// --- status: git's states by path in the session folder ------------------------------------------------------

const git = createGit(isolatedRun);
const withGit = (over = {}) => make({ git, ...over });
const put = (dir, rel, text) => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
};
/** A repository at dir with these files committed. */
async function repoAt(dir, files) {
  for (const f of files) put(dir, f, `${f}\n`);
  await gitIn(dir, ["init", "-q", "-b", "main"]);
  await gitIn(dir, ["add", "-A"]);
  await gitIn(dir, ["commit", "-q", "-m", "first"]);
  return dir;
}
const EMPTY = { files: {}, ignored: [], error: null };
const states = (s) => Object.fromEntries(Object.entries(s.files).map(([rel, f]) => [rel, f.state]));

test("states of modified, added, renamed, untracked and deleted files, by rel", async (t) => {
  const d = await repoAt(tree(t, []), ["README.md", "old.txt", "gone/y.txt", ".gitignore"]);
  put(d, "README.md", "changed\n");
  put(d, "new/u.txt", "u\n");
  put(d, "added.txt", "another text altogether\n");
  rmSync(path.join(d, "gone/y.txt"));
  await gitIn(d, ["mv", "old.txt", "moved.txt"]);
  await gitIn(d, ["add", "added.txt"]);
  const s = await withGit().status(d, []);
  assert.deepEqual(s.files["README.md"], { state: "M", root: realpathSync.native(d), path: "README.md" });
  assert.deepEqual(states(s), { "README.md": "M", "added.txt": "A", "gone/y.txt": "D", "moved.txt": "R", "new/u.txt": "?" });
  assert.equal(s.error, null);
});

test("the session folder is a subfolder of the repository", async (t) => {
  const repo = await repoAt(tree(t, []), ["sub/x.txt", "other/o.txt"]);
  put(repo, ".gitignore", "*.log\n");
  put(repo, "sub/x.txt", "changed\n");
  put(repo, "other/o.txt", "changed\n");
  put(repo, "sub/deep/a.log", "");
  put(repo, "other/b.log", "");
  const s = await withGit().status(path.join(repo, "sub"), []);
  assert.deepEqual(s.files, { "x.txt": { state: "M", root: realpathSync.native(repo), path: "sub/x.txt" } });
  assert.ok(s.ignored.length > 0 && s.ignored.every((rel) => rel === "deep" || rel === "deep/a.log"), s.ignored.join()); // git names the folder too when all in it is ignored
});

for (const kind of dirLinkKinds()) {
  test(`the session folder is a ${kind} to the repository`, async (t) => {
    const repo = await repoAt(tree(t, []), ["a/x.txt"]);
    put(repo, "a/x.txt", "changed\n");
    const link = path.join(repo, "..", "link");
    linkDirSync(repo, link, kind);
    assert.deepEqual(states(await withGit().status(link, [])), { "a/x.txt": "M" });
  });
}

// Windows: a folder given with a short name (RUNNER~1) keeps it in its real path, and git answers with the long one
test("git names the repository's folder in another spelling", async (t) => {
  const d = tree(t, ["sub/deep/x.txt", "one/a.txt"]);
  const fake = (prefix, more = {}) => ({
    where: async (dir) => (path.basename(dir) === "one" ? { root: "/long/one", prefix: "" } : { root: "/long/work", prefix }),
    status: async (root) => (root === "/long/one" ? [{ path: "a.txt", state: "M" }] : [{ path: "sub/deep/x.txt", state: "M" }, { path: "other.txt", state: "?" }]),
    ignored: async (root) => (root === "/long/one" ? [] : ["sub/tmp/", "b.log"]),
    ...more,
  });
  const whole = await make({ git: fake("") }).status(d, ["one"]);
  assert.deepEqual(whole.files["sub/deep/x.txt"], { state: "M", root: "/long/work", path: "sub/deep/x.txt" });
  assert.deepEqual(states(whole), { "sub/deep/x.txt": "M", "other.txt": "?", "one/a.txt": "M" });
  assert.deepEqual(whole.ignored, ["sub/tmp", "b.log"]);
  const sub = await make({ git: fake("sub/") }).status(path.join(d, "sub"), []);
  assert.deepEqual([states(sub), sub.ignored], [{ "deep/x.txt": "M" }, ["tmp"]]);
  const inIgnored = await make({ git: fake("sub/", { ignored: async () => ["sub/"] }) }).status(path.join(d, "sub"), []);
  assert.deepEqual(inIgnored.ignored, [""]);
  const otherCase = await make({ git: fake("SUB/"), platform: "win32", table: async () => null }).status(path.join(d, "sub"), []);
  assert.deepEqual(states(otherCase), { "deep/x.txt": "M" });
});

test("the session folder lies in an ignored folder, or is one", async (t) => {
  const repo = await repoAt(tree(t, []), ["x.txt"]);
  put(repo, ".gitignore", "out/\n");
  put(repo, "out/deep/f.txt", "");
  assert.deepEqual((await withGit().status(path.join(repo, "out/deep"), [])).ignored, [""]);
  assert.deepEqual((await withGit().status(path.join(repo, "out"), [])).ignored, [""]);
});

test("a parent of two repositories", async (t) => {
  const d = tree(t, ["one/", "two/"]);
  for (const [name, file] of [["one", "a.txt"], ["two", "b.txt"]]) {
    await repoAt(path.join(d, name), [file]);
    put(d, `${name}/${file}`, "changed\n");
  }
  const ft = withGit();
  assert.deepEqual(await ft.status(d, []), EMPTY);
  const s = await ft.status(d, ["one", "two"]);
  assert.deepEqual(s.files, {
    "one/a.txt": { state: "M", root: realpathSync.native(path.join(d, "one")), path: "a.txt" },
    "two/b.txt": { state: "M", root: realpathSync.native(path.join(d, "two")), path: "b.txt" },
  });
});

test("ignored entries fail alone; a failed status is an error", async (t) => {
  const d = await repoAt(tree(t, []), ["x.txt"]);
  put(d, "x.txt", "changed\n");
  const noIgnored = await withGit({ git: { ...git, ignored: async () => { throw new Error("slow"); } } }).status(d, []);
  assert.deepEqual([states(noIgnored), noIgnored.ignored, noIgnored.error], [{ "x.txt": "M" }, [], null]);
  const noStatus = await withGit({ git: { ...git, status: async () => { throw new Error("boom"); } } }).status(d, []);
  assert.deepEqual([noStatus.files, noStatus.error], [{}, "boom"]);
});

test("no repository gives nothing; no git is an error", async (t) => {
  const d = tree(t, ["x"]);
  assert.deepEqual(await withGit().status(d, []), EMPTY);
  const s = await withGit({ git: { ...git, where: async () => { throw new Error("git was not found"); } } }).status(d, []);
  assert.deepEqual(s, { ...EMPTY, error: "git was not found" });
});

test("a network folder runs no git", posix, async (t) => {
  const d = tree(t, ["x"]);
  const where = async () => assert.fail("git ran");
  const ft = withGit({ git: { ...git, where }, table: async () => ({ mounts: [d] }) });
  assert.deepEqual(await ft.status(d, []), EMPTY);
  assert.equal(await ft.repoOf(d), null);
});

test("an unknown folder or a repository outside is refused", async (t) => {
  const d = tree(t, ["x"]);
  await assert.rejects(withGit({ knows: () => false }).status(d, []), /Unknown folder/);
  await assert.rejects(withGit().status(d, ["../other"]), /Invalid path/);
});

test("a repository is known only after status or repoOf, and per folder", async (t) => {
  const d = await repoAt(tree(t, []), ["x.txt"]);
  const e = tree(t, ["y"]);
  const [root, inner] = [realpathSync.native(d), () => realpathSync.native(path.join(e, "in"))]; // as git names them
  const ft = withGit();
  assert.equal(ft.knowsRoot(d, root), false);
  assert.equal(await ft.repoOf(d), root);
  assert.equal(ft.knowsRoot(d, root), true);
  assert.equal(ft.knowsRoot(e, root), false);
  assert.equal(await ft.repoOf(e), null);
  await repoAt(path.join(e, "in"), ["z"]);
  await ft.status(e, ["in"]);
  assert.equal(ft.knowsRoot(e, inner()), true);
});

test("a network location mounted inside the folder is listed and not looked into", posix, async (t) => {
  const d = tree(t, ["share/.git/HEAD", "near/.git/HEAD"]);
  const table = async () => ({ mounts: [path.join(d, "share")], fixedDrives: drives });
  const { entries } = await make({ table }).read(d, "", { automatic: true });
  assert.deepEqual(entries.map((e) => [e.name, e.kind, e.repo]), [["near", "dir", true], ["share", "dir", false]]);
  await assert.rejects(make({ table }).read(d, "share"), /^Error: Network folders are not read\./);
});

test("git work: a few repositories at a time, and one status of a repository at a time", async (t) => {
  const rels = Array.from({ length: 12 }, (_, i) => `r${i}`);
  const d = tree(t, rels.map((r) => `${r}/x`));
  let now = 0;
  let most = 0;
  const perRoot = new Map();
  const step = (fn) => async (root) => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 2));
    now--;
    return fn(root);
  };
  const git = {
    where: step((dir) => (dir === d ? null : { root: dir, prefix: "" })),
    status: step((root) => (perRoot.set(root, (perRoot.get(root) ?? 0) + 1), [{ path: "x", state: `${perRoot.get(root)}` }])),
    ignored: async () => [],
  };
  const files = make({ git });
  const answers = await Promise.all(Array.from({ length: 5 }, () => files.status(d, rels)));
  assert.ok(most <= 4, `at once: ${most}`);
  assert.deepEqual([...perRoot.values()], rels.map(() => 2), "the running one, and one more for everybody who asked meanwhile");
  assert.equal(answers[4].files["r0/x"].state, "2", "the last one asked has an answer that began after it");
});

// --- reposOf: the repositories of a session folder, without the window reading the tree ------------------------

const rootOf = (dir) => realpathSync.native(dir); // as git names them
const NONE = { real: null, own: null, inside: [], error: null };

test("reposOf: the repositories of the direct subfolders, and deeper ones by rel", async (t) => {
  const d = tree(t, ["a/", "b/", "c/deep/"]);
  for (const rel of ["a", "b", "c/deep"]) await repoAt(path.join(d, rel), ["x.txt"]);
  const ft = withGit();
  const found = await ft.reposOf(d);
  assert.deepEqual([found.real, found.own, found.inside.toSorted()], [rootOf(d), null, [rootOf(path.join(d, "a")), rootOf(path.join(d, "b"))]]);
  assert.equal(ft.knowsRoot(d, rootOf(path.join(d, "a"))), true);
  assert.equal((await ft.reposOf(d, ["c/deep"])).inside.length, 3);
  assert.ok(ft.rootsOf(d).includes(rootOf(path.join(d, "c/deep"))));
  assert.deepEqual(ft.rootsOf(path.join(d, "a")), []);
});

test("reposOf: a subfolder of a repository", async (t) => {
  const repo = await repoAt(tree(t, []), ["sub/x.txt"]);
  const sub = path.join(repo, "sub");
  assert.deepEqual(await withGit().reposOf(sub), { real: rootOf(sub), own: rootOf(repo), inside: [], error: null });
});

test("reposOf: a repository with a repository in a direct subfolder, no root twice", async (t) => {
  const repo = await repoAt(tree(t, []), ["x.txt"]);
  await repoAt(path.join(repo, "sub"), ["y.txt"]);
  put(repo, "broken/.git/nothing", ""); // not a repository: git answers with the one around it
  const found = await withGit().reposOf(repo, ["sub", "broken"]);
  assert.deepEqual([found.own, found.inside], [rootOf(repo), [rootOf(path.join(repo, "sub"))]]);
});

for (const kind of dirLinkKinds()) {
  test(`reposOf: a direct subfolder that is a ${kind} to a repository elsewhere is not looked into`, async (t) => {
    const d = tree(t, ["x"]);
    const other = await repoAt(path.join(tempDir(t), "other"), ["y.txt"]);
    linkDirSync(other, path.join(d, "l"), kind);
    assert.deepEqual((await withGit().reposOf(d)).inside, []);
    assert.deepEqual((await withGit().reposOf(d, ["l"])).inside, [], "nor by rel: it leads outside");
  });
}

test("reposOf: a network folder runs no git", posix, async (t) => {
  const d = tree(t, ["a/.git/HEAD"]);
  let calls = 0;
  const ft = withGit({ git: { ...git, where: async () => (calls++, null) }, table: async () => ({ mounts: [d] }) });
  assert.deepEqual(await ft.reposOf(d, ["a"]), NONE);
  assert.equal(calls, 0);
});

test("reposOf: a network location mounted inside the folder is not asked", posix, async (t) => {
  const d = tree(t, ["share/.git/HEAD"]);
  const asked = [];
  const ft = withGit({ git: { ...git, where: async (dir) => (asked.push(dir), null) }, table: async () => ({ mounts: [path.join(d, "share")] }) });
  assert.deepEqual((await ft.reposOf(d, ["share"])).inside, []);
  assert.deepEqual(asked, [d]);
});

test("reposOf: a failure at one folder leaves out that one only", async (t) => {
  const d = tree(t, ["a/", "b/"]);
  for (const rel of ["a", "b"]) await repoAt(path.join(d, rel), ["x.txt"]);
  const where = async (dir) => {
    if (path.basename(dir) !== "b") throw new Error("boom");
    return git.where(dir);
  };
  assert.deepEqual(await withGit({ git: { ...git, where } }).reposOf(d), { real: rootOf(d), own: null, inside: [rootOf(path.join(d, "b"))], error: "boom" });
});

test("reposOf: no repository at the folder, and a folder that went meanwhile, are not errors", async (t) => {
  const d = tree(t, ["x"]);
  assert.equal((await withGit().reposOf(d)).error, null);
  const gone = async () => { throw Object.assign(new Error("gone"), { code: "NOCWD" }); };
  assert.equal((await withGit({ git: { ...git, where: gone } }).reposOf(d)).error, null);
});

test("reposOf: an unknown folder or a rel outside is refused", async (t) => {
  const d = tree(t, ["x"]);
  await assert.rejects(withGit({ knows: () => false }).reposOf(d), /Unknown folder/);
  await assert.rejects(withGit().reposOf(d, ["../x"]), /Invalid path/);
});

test("reposOf asks the quick table, which the automatic check does not wait for; read and status ask the other", async (t) => {
  const d = tree(t, ["sub/.git"]);
  const asked = [];
  const named = (name) => async () => (asked.push(name), local.table());
  const git = { where: async (dir) => ({ root: dir, prefix: "" }), status: async () => [], ignored: async () => [] };
  const files = make({ git, table: named("table"), quickTable: named("quick") });
  const tables = async (act) => (asked.length = 0, await act(), [...new Set(asked)]);
  assert.deepEqual(await tables(() => files.reposOf(d)), ["quick"]);
  assert.deepEqual(await tables(() => files.read(d, "")), ["table"]);
  assert.deepEqual(await tables(() => files.status(d, ["sub"])), ["table"]);
});
