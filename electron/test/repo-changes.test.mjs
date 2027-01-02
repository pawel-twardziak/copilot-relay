// Tests for the changes browser's reading layer, against real throwaway git repositories.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FILE_LIMIT, checkRel, createChanges } from "../repo-changes.mjs";
import { createFileTree } from "../file-tree.mjs";
import { createGit } from "../repo-git.mjs";
import { createRecordStore } from "../repo-records.mjs";
import { dirLinkKinds, linkDirSync } from "./fixtures/links.mjs";
import { gitIn, isolatedRun, repoWithRemote } from "./git-helper.mjs";

const git = createGit(isolatedRun);
const SID = "s1";

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "repo-changes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
const write = (repo, rel, text) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
};
async function commit(r, files, message) {
  for (const [rel, text] of Object.entries(files)) write(r.repo, rel, text);
  await r.git("add", "-A");
  await r.git("commit", "-m", message);
  return (await r.git("rev-parse", "HEAD")).trim();
}
const headOf = async (r) => (await r.git("rev-parse", "HEAD")).trim();
const rec = (root, extra = {}) => ({ root, source: "auto", base: null, at: "2026-01-01T00:00:00.000Z", dirtyAtStart: [], touched: [], ...extra });

function setup(t, over = {}) {
  const store = createRecordStore(path.join(tempDir(t), "records.json"));
  const changes = createChanges({ store, git: over.git ?? git, createdAt: () => null, allow: () => true, ...over.opts });
  return { store, changes };
}
const byPath = (view) => Object.fromEntries(view.files.map((f) => [f.path, f]));

test("list: committed, uncommitted and untracked files with the record's flags", async (t) => {
  const r = await repoWithRemote(t);
  const base = await headOf(r);
  await commit(r, { "b.txt": "b" }, "b");
  write(r.repo, "README.md", "edited");
  write(r.repo, "u.txt", "u");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo, { base, touched: ["b.txt"], dirtyAtStart: ["README.md"] }));
  const { repos, loose } = await changes.list(SID);
  assert.deepEqual(loose, []);
  assert.equal(repos.length, 1);
  const v = repos[0];
  assert.equal(v.name, "repo");
  assert.equal(v.error, null);
  assert.equal(v.noCommits, false);
  assert.equal(v.truncated, false);
  assert.deepEqual(v.files.map((f) => f.path), ["README.md", "b.txt", "u.txt"]);
  const f = byPath(v);
  assert.equal(f["b.txt"].uncommitted, false);
  assert.equal(f["b.txt"].committed, true);
  assert.equal(f["b.txt"].state, "A");
  assert.equal(f["b.txt"].touched, true);
  assert.equal(f["README.md"].uncommitted, true);
  assert.equal(f["README.md"].committed, false);
  assert.equal(f["README.md"].dirtyAtStart, true);
  assert.equal(f["u.txt"].state, "?");
  assert.equal(f["u.txt"].touched, false);
});

test("list: a file committed after the start and changed again is both", async (t) => {
  const r = await repoWithRemote(t);
  const base = await headOf(r);
  await commit(r, { "README.md": "one" }, "one");
  write(r.repo, "README.md", "two");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo, { base }));
  const f = byPath((await changes.list(SID)).repos[0])["README.md"];
  assert.equal(f.uncommitted, true);
  assert.equal(f.committed, true);
  assert.equal(f.state, "M");
});

test("list: a repository that is gone is isolated; the other is listed", async (t) => {
  const r = await repoWithRemote(t);
  const gone = await repoWithRemote(t, "gone");
  write(r.repo, "u.txt", "u");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo, { base: await headOf(r) }));
  store.addRepo(SID, rec(gone.repo));
  rmSync(gone.repo, { recursive: true, force: true });
  const { repos } = await changes.list(SID);
  assert.deepEqual(repos.map((v) => v.root), [r.repo, gone.repo]);
  assert.equal(repos[0].error, null);
  assert.deepEqual(repos[0].files.map((f) => f.path), ["u.txt"]);
  assert.equal(typeof repos[1].error, "string");
  assert.ok(repos[1].error);
  assert.deepEqual(repos[1].files, []);
});

test("list: a git call that times out is isolated to its repository", async (t) => {
  const a = await repoWithRemote(t, "a");
  const b = await repoWithRemote(t, "b");
  write(a.repo, "u.txt", "u");
  const slow = { ...git, status: (root) => (root === b.repo ? Promise.reject(new Error("git timed out after 10 s")) : git.status(root)) };
  const { store, changes } = setup(t, { git: slow });
  store.addRepo(SID, rec(a.repo, { base: await headOf(a) }));
  store.addRepo(SID, rec(b.repo));
  const { repos } = await changes.list(SID);
  assert.deepEqual(repos[0].files.map((f) => f.path), ["u.txt"]);
  assert.equal(repos[1].error, "git timed out after 10 s");
  assert.deepEqual(repos[1].files, []);
});

test("list: a base that no longer exists gives a note and the uncommitted files", async (t) => {
  const r = await repoWithRemote(t);
  write(r.repo, "u.txt", "u");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo, { base: "0123456789abcdef0123456789abcdef01234567" }));
  const v = (await changes.list(SID)).repos[0];
  assert.equal(v.error, null);
  assert.equal(v.note, "The start point of this session no longer exists in this repository. Only uncommitted changes are shown.");
  assert.deepEqual(v.files.map((f) => f.path), ["u.txt"]);
});

test("list: more than FILE_LIMIT files are cut and flagged", async (t) => {
  const r = await repoWithRemote(t);
  mkdirSync(path.join(r.repo, "many"));
  for (let i = 0; i <= FILE_LIMIT; i++) writeFileSync(path.join(r.repo, "many", `f${String(i).padStart(4, "0")}.txt`), "x");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo));
  const v = (await changes.list(SID)).repos[0];
  assert.equal(v.files.length, FILE_LIMIT);
  assert.equal(v.truncated, true);
});

test("list: a repository without a commit is flagged noCommits", async (t) => {
  const dir = tempDir(t);
  await gitIn(dir, ["init", "-b", "main"]);
  write(dir, "u.txt", "u");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(dir));
  const v = (await changes.list(SID)).repos[0];
  assert.equal(v.noCommits, true);
  assert.equal(v.error, null);
  assert.deepEqual(v.files.map((f) => f.path), ["u.txt"]);
});

test("commits and diff: an unrecorded root and a bad rel reject", async (t) => {
  const r = await repoWithRemote(t);
  const { store, changes } = setup(t);
  await assert.rejects(changes.commits(SID, r.repo, "README.md"), /not listed for this session/);
  await assert.rejects(changes.diff(SID, r.repo, "README.md", "uncommitted"), /not listed for this session/);
  await assert.rejects(changes.remove(SID, r.repo), /not listed for this session/);
  store.addRepo(SID, rec(r.repo));
  for (const bad of ["../x", "/etc/passwd", "", "a/../../x"]) {
    await assert.rejects(changes.commits(SID, r.repo, bad), /Invalid path/);
    await assert.rejects(changes.diff(SID, r.repo, bad, "uncommitted"), /Invalid path/);
  }
  assert.equal(checkRel("a/b.txt"), "a/b.txt");
});

test("diff: a sha outside the file's commits is unknown; one inside gives its text", async (t) => {
  const r = await repoWithRemote(t);
  const base = await headOf(r);
  const sha = await commit(r, { "a.txt": "alpha\n" }, "a");
  const other = await commit(r, { "b.txt": "beta\n" }, "b");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo, { base }));
  assert.deepEqual((await changes.commits(SID, r.repo, "a.txt")).map((c) => c.sha), [sha]);
  await assert.rejects(changes.diff(SID, r.repo, "a.txt", other), /Unknown version/);
  await assert.rejects(changes.diff(SID, r.repo, "a.txt", "nonsense"), /Unknown version/);
  const res = await changes.diff(SID, r.repo, "a.txt", sha);
  assert.match(res.text, /\+alpha/);
  write(r.repo, "a.txt", "alpha2\n");
  assert.match((await changes.diff(SID, r.repo, "a.txt", "uncommitted")).text, /\+alpha2/);
});

test("diff: too large passes through; uncommitted without a commit is added", async (t) => {
  const r = await repoWithRemote(t);
  const big = { ...git, diffUncommitted: async () => ({ text: "", tooLarge: true }) };
  const s1 = setup(t, { git: big });
  s1.store.addRepo(SID, rec(r.repo));
  assert.deepEqual(await s1.changes.diff(SID, r.repo, "README.md", "uncommitted"), { tooLarge: true });

  const dir = tempDir(t);
  await gitIn(dir, ["init", "-b", "main"]);
  write(dir, "n.txt", "n");
  const s2 = setup(t);
  s2.store.addRepo(SID, rec(dir));
  assert.deepEqual(await s2.changes.diff(SID, dir, "n.txt", "uncommitted"), { added: true });
});

test("add: base from createdAt, current HEAD, duplicates, no repository, network folders", async (t) => {
  const repo = tempDir(t);
  await gitIn(repo, ["init", "-b", "main"]);
  const at = async (date, file) => {
    write(repo, file, file);
    await gitIn(repo, ["add", "."]);
    await gitIn(repo, ["commit", "-m", file], { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date });
    return (await gitIn(repo, ["rev-parse", "HEAD"])).trim();
  };
  const first = await at("2026-01-10T10:00:00Z", "one.txt");
  const second = await at("2026-01-20T10:00:00Z", "two.txt");
  const sub = path.join(repo, "sub");
  mkdirSync(sub);
  const root = realpathSync.native(repo);

  let created = "2026-01-15T00:00:00.000Z";
  const { store, changes } = setup(t, { opts: { createdAt: () => created, now: () => new Date("2026-02-01T00:00:00Z") } });
  assert.deepEqual(await changes.add(SID, sub), { root });
  const r1 = store.repo(SID, root);
  assert.equal(r1.base, first);
  assert.equal(r1.source, "manual");
  assert.equal(r1.at, "2026-02-01T00:00:00.000Z");
  assert.deepEqual([r1.dirtyAtStart, r1.touched], [[], []]);
  const dup = await changes.add(SID, repo);
  assert.match(dup.message, /is already listed\.$/);
  assert.equal(store.session(SID).repos.length, 1);

  created = null;
  assert.deepEqual(await changes.add("s2", repo), { root });
  assert.equal(store.repo("s2", root).base, second);

  const none = tempDir(t);
  assert.equal((await changes.add(SID, none)).message, `${none} is not inside a git repository.`);
  const missing = path.join(none, "missing");
  assert.equal((await changes.add(SID, missing)).message, `${missing} is not inside a git repository.`);

  let calls = 0;
  const spy = { where: () => (calls++, null), head: () => (calls++, null), headAt: () => (calls++, null) };
  const denied = setup(t, { git: spy, opts: { allow: async () => false } });
  assert.deepEqual(await denied.changes.add(SID, repo), { message: "Network folders are not read." });
  assert.equal(calls, 0);
});

test("remove: drops the record; list no longer has it", async (t) => {
  const r = await repoWithRemote(t);
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo));
  assert.equal((await changes.list(SID)).repos.length, 1);
  await changes.remove(SID, r.repo);
  assert.equal(store.repo(SID, r.repo), null);
  assert.deepEqual((await changes.list(SID)).repos, []);
});

const MADE_UP = "0123456789abcdef0123456789abcdef01234567";

test("commits and diff: a base that no longer exists gives no commits and Unknown version", async (t) => {
  const r = await repoWithRemote(t);
  write(r.repo, "README.md", "edited");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo, { base: MADE_UP }));
  assert.deepEqual(await changes.commits(SID, r.repo, "README.md"), []);
  assert.match((await changes.diff(SID, r.repo, "README.md", "uncommitted")).text, /\+edited/);
  await assert.rejects(changes.diff(SID, r.repo, "README.md", MADE_UP), /Unknown version/);
});

test("list: unreadable commits keep the uncommitted files and give a note", async (t) => {
  const a = await repoWithRemote(t, "a");
  const b = await repoWithRemote(t, "b");
  write(b.repo, "u.txt", "u");
  const broken = { ...git, commitFiles: (root, base) => (root === b.repo ? Promise.reject(new Error("boom")) : git.commitFiles(root, base)) };
  const { store, changes } = setup(t, { git: broken });
  store.addRepo(SID, rec(a.repo, { base: await headOf(a) }));
  store.addRepo(SID, rec(b.repo, { base: await headOf(b) }));
  const { repos } = await changes.list(SID);
  assert.equal(repos[0].note, null);
  assert.equal(repos[1].error, null);
  assert.equal(repos[1].note, "The commits since the start point could not be read: boom");
  assert.deepEqual(repos[1].files.map((f) => f.path), ["u.txt"]);
});

test("list: the state is the status state when uncommitted, else the commit state", async (t) => {
  const r = await repoWithRemote(t);
  const base = await headOf(r);
  await commit(r, { "added.txt": "a", "edited.txt": "e" }, "add");
  write(r.repo, "edited.txt", "e2");
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo, { base, at: "2026-03-04T00:00:00.000Z" }));
  store.addLoose(SID, "/tmp/loose.txt");
  const { repos, loose } = await changes.list(SID);
  const f = byPath(repos[0]);
  assert.equal(f["added.txt"].state, "A");
  assert.equal(f["edited.txt"].state, "M");
  assert.equal(repos[0].source, "auto");
  assert.equal(repos[0].at, "2026-03-04T00:00:00.000Z");
  assert.deepEqual(loose, ["/tmp/loose.txt"]);
});

test("checkRel: Windows and odd paths are rejected", () => {
  for (const bad of ["C:\\x", "..\\x", "a\0b", undefined, 5, null]) assert.throws(() => checkRel(bad), /Invalid path/);
});

test("add: a bad folder is refused before any call; git's real error is not hidden", async (t) => {
  let calls = 0;
  const spy = { where: () => (calls++, null), head: () => (calls++, null), headAt: () => (calls++, null) };
  const guarded = setup(t, { git: spy, opts: { allow: () => (calls++, true) } });
  for (const bad of [undefined, "", "rel/dir"]) await assert.rejects(guarded.changes.add(SID, bad), /Invalid folder/);
  assert.equal(calls, 0);

  const dubious = Object.assign(new Error("fatal: detected dubious ownership"), { code: "EGIT" });
  const failing = setup(t, { git: { ...spy, where: () => Promise.reject(dubious) } });
  await assert.rejects(failing.changes.add(SID, path.resolve("x")), /dubious ownership/);
});

test("add: a listed root is detected before the start point is read", async (t) => {
  const r = await repoWithRemote(t);
  let reads = 0;
  const counting = { ...git, head: (root) => (reads++, git.head(root)), headAt: (...a) => (reads++, git.headAt(...a)) };
  const { store, changes } = setup(t, { git: counting });
  store.addRepo(SID, rec(realpathSync.native(r.repo)));
  const res = await changes.add(SID, r.repo);
  assert.equal(res.message, "repo is already listed.");
  assert.equal(reads, 0);
});

test("list: the session's opened files, as stored", async (t) => {
  const { store, changes } = setup(t);
  store.addOpened(SID, "/x/a.txt");
  assert.deepEqual((await changes.list(SID)).opened, ["/x/a.txt"]);
});

// --- the session folder's repository before it is recorded ---------------------------------------------------

const withTree = (t, by = git) => {
  const table = async () => ({ mounts: [], fixedDrives: [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((d) => `${d}:`) });
  return setup(t, { git: by, opts: { tree: createFileTree({ knows: () => true, table, git: by }) } });
};

test("the session folder's repository is listed though not recorded", async (t) => {
  const r = await repoWithRemote(t);
  write(r.repo, "README.md", "edited");
  const { store, changes } = withTree(t);
  const { repos } = await changes.list(SID, r.repo);
  assert.equal(repos.length, 1);
  const [v] = repos;
  assert.deepEqual([v.unrecorded, v.at, v.source], [true, null, "none"]);
  assert.deepEqual(v.files, [{ path: "README.md", state: "M", uncommitted: true, committed: false, touched: false, dirtyAtStart: false }]);
  assert.deepEqual(store.session(SID).repos, []);
  assert.deepEqual((await changes.list(SID)).repos, [], "without the folder");
});

test("a recorded session repository is listed once, as recorded", async (t) => {
  const r = await repoWithRemote(t);
  const { store, changes } = withTree(t);
  const [listed] = (await changes.list(SID, r.repo)).repos;
  store.addRepo(SID, rec(listed.root, { base: await headOf(r) }));
  const { repos } = await changes.list(SID, r.repo);
  assert.deepEqual(repos.map((v) => v.unrecorded), [false]);
});

test("a failed look for the session's repository leaves the recorded ones", async (t) => {
  const r = await repoWithRemote(t);
  const { store, changes } = setup(t, { opts: { tree: { reposOf: async () => { throw new Error("boom"); }, knowsRoot: () => false } } });
  store.addRepo(SID, rec(r.repo));
  assert.equal((await changes.list(SID, "/x")).repos.length, 1);
});

test("an unrecorded repository gives its uncommitted diff only", async (t) => {
  const r = await repoWithRemote(t);
  const sha = await commit(r, { "b.txt": "b" }, "b");
  write(r.repo, "README.md", "edited");
  const { changes } = withTree(t);
  const { root } = (await changes.list(SID, r.repo)).repos[0];
  assert.match((await changes.diff(SID, root, "README.md", "uncommitted", r.repo)).text, /\+edited/);
  await assert.rejects(changes.diff(SID, root, "b.txt", sha, r.repo), /not listed/);
  await assert.rejects(changes.diff(SID, root, "README.md", "uncommitted"), /not listed/);
  await assert.rejects(changes.diff(SID, path.dirname(root), "README.md", "uncommitted", r.repo), /not listed/);
  await assert.rejects(changes.diff(SID, root, "../x", "uncommitted", r.repo), /Invalid path/);
});

// --- which repositories are listed -------------------------------------------------------------------------------

/** A repository at dir with x.txt committed; its root as git names it. */
async function repoIn(dir) {
  mkdirSync(dir, { recursive: true });
  await gitIn(dir, ["init", "-q", "-b", "main"]);
  write(dir, "x.txt", "x");
  await gitIn(dir, ["add", "-A"]);
  await gitIn(dir, ["commit", "-q", "-m", "first"]);
  return realpathSync.native(dir);
}
const places = (data) => data.repos.map((v) => [v.root, v.place]);

test("list: own first, then inside by root, then outside as recorded, each with its place", async (t) => {
  const top = tempDir(t);
  const own = await repoIn(path.join(top, "own"));
  const work = path.join(own, "work");
  const [b, a, deep] = [await repoIn(path.join(work, "b")), await repoIn(path.join(work, "a")), await repoIn(path.join(work, "c", "deep"))];
  const [z, y] = [await repoIn(path.join(top, "z")), await repoIn(path.join(top, "y"))];
  const { store, changes } = withTree(t);
  for (const root of [z, deep, y, b, a]) store.addRepo(SID, rec(root));
  const data = await changes.list(SID, work);
  assert.deepEqual(places(data), [[own, "own"], [a, "inside"], [b, "inside"], [deep, "inside"], [z, "outside"], [y, "outside"]]);
  assert.equal(data.quiet, 0);
});

test("list: a repository added by hand outside the folder is listed only once the agent edited there", async (t) => {
  const top = tempDir(t);
  const work = path.join(top, "work");
  const within = await repoIn(path.join(work, "in"));
  const [idle, edited] = [await repoIn(path.join(top, "idle")), await repoIn(path.join(top, "edited"))];
  const { store, changes } = withTree(t);
  store.addRepo(SID, rec(idle, { source: "manual" }));
  store.addRepo(SID, rec(edited, { source: "manual", touched: ["x"] }));
  store.addRepo(SID, rec(within, { source: "manual" }));
  assert.deepEqual(places(await changes.list(SID, work)), [[within, "inside"], [edited, "outside"]]);
  assert.ok(store.repo(SID, idle), "the record is kept");
});

test("list: an unrecorded repository inside the folder is listed only while it has changes", async (t) => {
  const work = tempDir(t);
  const inner = await repoIn(path.join(work, "in"));
  const { store, changes } = withTree(t);
  const { signature, ...clean } = await changes.list(SID, work);
  assert.deepEqual(clean, { repos: [], loose: [], opened: [], quiet: 1, error: null });
  write(inner, "u.txt", "u");
  const dirty = await changes.list(SID, work);
  assert.deepEqual([places(dirty), dirty.repos[0].unrecorded, dirty.quiet], [[[inner, "inside"]], true, 0]);
  rmSync(path.join(inner, "u.txt"));
  store.addRepo(SID, rec(inner));
  const recorded = await changes.list(SID, work);
  assert.deepEqual([places(recorded), recorded.quiet], [[[inner, "inside"]], 0]);
});

test("list: an unrecorded repository inside that git cannot read is listed with the error", async (t) => {
  const work = tempDir(t);
  const inner = await repoIn(path.join(work, "in"));
  const broken = { ...git, status: async () => { throw new Error("boom"); } };
  const { changes } = withTree(t, broken);
  const data = await changes.list(SID, work);
  assert.deepEqual([data.repos.map((v) => [v.root, v.error]), data.quiet], [[[inner, "boom"]], 0]);
});

test("list: the repository of the folder is listed also when it is clean", async (t) => {
  const own = await repoIn(path.join(tempDir(t), "own"));
  const { changes } = withTree(t);
  const data = await changes.list(SID, own);
  assert.deepEqual([places(data), data.repos[0].files, data.quiet], [[[own, "own"]], [], 0]);
});

test("list: the folder's rels reach repositories deeper down", async (t) => {
  const work = tempDir(t);
  const deep = await repoIn(path.join(work, "c", "deep"));
  write(deep, "u.txt", "u");
  const { changes } = withTree(t);
  assert.deepEqual((await changes.list(SID, work)).repos, []);
  assert.deepEqual(places(await changes.list(SID, work, ["c/deep"])), [[deep, "inside"]]);
});

/** The folder's Windows short name (RUNNER~1), or null where there is none. */
function shortName(dir) {
  const out = execFileSync("cmd", ["/d", "/s", "/c", `"for %I in ("${dir}") do @echo %~sI"`], { encoding: "utf8", windowsVerbatimArguments: true }).trim();
  return out && out.toLowerCase() !== dir.toLowerCase() ? out : null;
}

for (const kind of [...dirLinkKinds(), ...(process.platform === "win32" ? ["short name"] : [])]) {
  test(`list: a recorded repository is inside a session folder reached through a ${kind}`, async (t) => {
    const top = tempDir(t);
    const work = path.join(top, "a folder with a long name");
    const deep = await repoIn(path.join(work, "c", "deep")); // not found by reposOf: only its path tells
    let folder = path.join(top, "link");
    if (kind === "short name") folder = shortName(work);
    else linkDirSync(work, folder, kind);
    if (!folder) return t.skip("this volume makes no short names");
    const { store, changes } = withTree(t);
    store.addRepo(SID, rec(deep));
    assert.deepEqual(places(await changes.list(SID, folder)), [[deep, "inside"]]);
  });
}

test("list: when the folder cannot be looked at, the agent's repositories are still listed", async (t) => {
  const r = await repoWithRemote(t);
  const m = await repoWithRemote(t, "m");
  const { store, changes } = setup(t, { opts: { tree: { reposOf: async () => { throw new Error("boom"); }, knowsRoot: () => false } } });
  store.addRepo(SID, rec(r.repo));
  store.addRepo(SID, rec(m.repo, { source: "manual" }));
  for (const cwd of ["/x", null]) {
    const data = await changes.list(SID, cwd);
    assert.deepEqual([places(data), data.quiet], [[[r.repo, "own"]], 0], String(cwd));
  }
});

// --- the signature of the git state ------------------------------------------------------------------------------

/** signature(), checked to equal what list() gives for the same state. */
async function signed(changes, ...args) {
  const sig = await changes.signature(...args);
  assert.match(sig, /^[0-9a-f]{64}$/);
  assert.equal((await changes.list(...args)).signature, sig, "list and signature agree");
  return sig;
}

test("signature: follows the repository's state and the record's marks, not the opened files", async (t) => {
  const r = await repoWithRemote(t);
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo, { base: await headOf(r) }));
  let last = await signed(changes, SID);
  assert.equal(await changes.signature(SID), last);
  const changed = async (what, act) => {
    await act();
    const sig = await signed(changes, SID);
    assert.notEqual(sig, last, what);
    last = sig;
  };
  await changed("a new file", () => write(r.repo, "u.txt", "u"));
  await changed("an edit of a clean file", () => write(r.repo, "README.md", "edited"));
  await changed("a deletion", () => rmSync(path.join(r.repo, "README.md")));
  await changed("a commit", () => commit(r, {}, "c"));
  await changed("a reset", () => r.git("reset", "--hard", "HEAD~1"));
  await changed("another branch", async () => {
    await r.git("checkout", "-q", "-b", "other");
    await commit(r, { "o.txt": "o" }, "o");
    await r.git("checkout", "-q", "main");
    last = await signed(changes, SID);
    await r.git("checkout", "-q", "other");
  });
  await changed("a touched file", () => store.touch(SID, r.repo, "o.txt"));
  await changed("a loose file", () => store.addLoose(SID, "/tmp/loose.txt"));
  store.addOpened(SID, "/tmp/opened.txt");
  assert.equal(await signed(changes, SID), last, "an opened file");
});

test("signature: a repository that appears in a plain folder and gets a file, and one that goes", async (t) => {
  const work = tempDir(t);
  const { changes } = withTree(t);
  const empty = await signed(changes, SID, work);
  const inner = await repoIn(path.join(work, "in"));
  write(inner, "u.txt", "u");
  const found = await signed(changes, SID, work);
  assert.notEqual(found, empty);
  rmSync(inner, { recursive: true, force: true });
  assert.notEqual(await signed(changes, SID, work), found);
});

test("signature: a commit in a repository left out as quiet keeps it", async (t) => {
  const work = tempDir(t);
  const inner = await repoIn(path.join(work, "in"));
  const { changes } = withTree(t);
  const before = await signed(changes, SID, work);
  write(inner, "x.txt", "y");
  await gitIn(inner, ["commit", "-q", "-am", "second"]);
  assert.equal(await signed(changes, SID, work), before);
  assert.equal((await changes.list(SID, work)).quiet, 1);
});

test("signature: failing git calls resolve, the same whichever of them fails first", async (t) => {
  const r = await repoWithRemote(t);
  let late = "head";
  const fail = (name) => () => new Promise((_, reject) => setTimeout(() => reject(new Error(`${name} failed`)), name === late ? 20 : 0));
  const { store, changes } = setup(t, { git: { ...git, head: fail("head"), status: fail("status") } });
  store.addRepo(SID, rec(r.repo));
  const first = await signed(changes, SID);
  late = "status";
  assert.equal(await signed(changes, SID), first);
  assert.equal((await changes.list(SID)).repos[0].error, "head failed");
});

test("signature: at most 4 repositories are read at a time, for list and signature together", async (t) => {
  let running = 0;
  let most = 0;
  let calls = 0;
  const counting = {
    head: async () => null,
    commitFiles: async () => [],
    status: async () => {
      calls++;
      most = Math.max(most, ++running);
      await new Promise((done) => setTimeout(done, 5));
      running--;
      return [];
    },
  };
  const { store, changes } = setup(t, { git: counting });
  for (let i = 0; i < 12; i++) store.addRepo(SID, rec(path.resolve(`repo${i}`)));
  await Promise.all([changes.list(SID), changes.signature(SID), changes.signature(SID)]);
  assert.deepEqual([calls, most], [36, 4]);
});

test("signature: a recorded root that allow refuses gets no git call, and list agrees", async (t) => {
  const r = await repoWithRemote(t);
  const no = await repoWithRemote(t, "no");
  const asked = [];
  const spy = { ...git, head: (root) => (asked.push(root), git.head(root)), status: (root) => (asked.push(root), git.status(root)) };
  const { store, changes } = setup(t, { git: spy, opts: { allow: async (root) => root !== no.repo } });
  store.addRepo(SID, rec(r.repo));
  store.addRepo(SID, rec(no.repo, { base: await headOf(no) }));
  const sig = await changes.signature(SID);
  assert.deepEqual([...new Set(asked)], [r.repo]);
  write(no.repo, "u.txt", "u");
  assert.equal(await changes.signature(SID), sig, "its state is not looked at");
  const data = await changes.list(SID);
  assert.deepEqual(data.repos[1].files.map((f) => f.path), ["u.txt"], "list still shows it");
  assert.equal(data.signature, sig);
});

test("signature: a check leaves .git/index as it was", async (t) => {
  const r = await repoWithRemote(t);
  // the committed content with another time: a plain `git status` writes the refreshed entry back into the index
  utimesSync(path.join(r.repo, "README.md"), new Date("2001-01-01"), new Date("2001-01-01"));
  write(r.repo, "u.txt", "u");
  const index = () => readFileSync(path.join(r.repo, ".git", "index"));
  const before = index();
  const { store, changes } = setup(t);
  store.addRepo(SID, rec(r.repo));
  await changes.signature(SID);
  assert.ok(before.equals(index()));
});

// --- the session folder's own lookup ------------------------------------------------------------------------------

test("list: without the folder's own repository, a recorded one that holds the folder is own", async (t) => {
  const own = await repoIn(path.join(tempDir(t), "own"));
  const sub = path.join(own, "sub");
  mkdirSync(sub);
  const failing = { ...git, where: async () => { throw new Error("dubious ownership"); } };
  const { store, changes } = withTree(t, failing);
  store.addRepo(SID, rec(own, { source: "manual" }));
  const data = await changes.list(SID, sub);
  assert.deepEqual([places(data), data.error], [[[own, "own"]], "dubious ownership"]);
  assert.equal(await signed(changes, SID, sub), data.signature);
});

test("list: the error of the folder's lookup is returned and is part of the signature", async (t) => {
  let found = async () => ({ real: null, own: null, inside: [], error: null });
  const { changes } = setup(t, { opts: { tree: { reposOf: () => found(), knowsRoot: () => false } } });
  const fine = await signed(changes, SID, "/x");
  assert.equal((await changes.list(SID, "/x")).error, null);
  found = async () => { throw new Error("boom"); };
  assert.equal((await changes.list(SID, "/x")).error, "boom");
  assert.notEqual(await signed(changes, SID, "/x"), fine);
  assert.equal((await changes.list(SID)).error, null, "without a folder");
});
