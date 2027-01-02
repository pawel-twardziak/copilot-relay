// Tests for the disk check of an edited file, on real files with the real writer and the real `git merge-file`; a stub
// replaces only what a test is about.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLocationTable, isNetworkLocation, localRealpath } from "../file-access.mjs";
import { createFileEdit } from "../file-edit.mjs";
import { createFileWriter } from "../file-write.mjs";
import { createMerger } from "../merge-text.mjs";
import { dirLinkKinds, linkDirSync } from "./fixtures/links.mjs";
import { isolatedRun } from "./git-helper.mjs";

const BASE = "a\nb\nc\nd\ne\n";
const MINE = "A\nb\nc\nd\ne\n";
const DISK = "a\nb\nc\nd\nE\n"; // no overlap with MINE
const BOTH = "A\nb\nc\nd\nE\n";
const OVERLAP = "X\nb\nc\nd\ne\n";
const BINARY = Buffer.from([0x61, 0, 0x62]);
const noMerge = () => assert.fail("no merge is needed");
const noWrite = () => assert.fail("nothing is to be written");

// A folder with one file that holds BASE and was read in the preview. The temporary root is a long real path.
function setup(t, { tmp = realpathSync.native(os.tmpdir()), content = BASE, ...stubs } = {}) {
  const root = mkdtempSync(path.join(tmp, "edit-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const dir = path.join(root, "work");
  const tmpRoot = path.join(root, "merges");
  const file = path.join(dir, "a.txt");
  mkdirSync(dir);
  mkdirSync(tmpRoot);
  writeFileSync(file, content);
  const readable = new Set([file]);
  const replaceFile = createFileWriter({ backupDir: path.join(root, "backup") });
  const fileEdit = createFileEdit({
    allowed: (p) => readable.has(p),
    isNetwork: async () => false,
    merge: createMerger({ run: isolatedRun, tmpRoot }),
    replaceFile,
    ...stubs,
  });
  return { root, dir, file, readable, replaceFile, fileEdit, disk: () => readFileSync(file, "utf8") };
}
const startEdit = async ({ fileEdit, file }) => (await fileEdit.edit(file)).base;

// A promise and the function that settles it.
function signal() {
  let fire;
  const fired = new Promise((resolve) => (fire = resolve));
  return { fired, fire };
}

test("edit: the base's text, and why a file is refused", async (t) => {
  const { fileEdit, file } = setup(t, { content: "\ufeffa\r\nb\r\n" });
  const { base } = await fileEdit.edit(file);
  assert.equal(base.text, "a\nb\n");
  assert.equal(typeof base.id, "string");
  writeFileSync(file, BINARY);
  assert.deepEqual(await fileEdit.edit(file), { refused: "This file is not a text file." });
  writeFileSync(file, Buffer.alloc(2 * 1024 * 1024 + 1, "a"));
  assert.deepEqual(await fileEdit.edit(file), { refused: "Files over 2 MB cannot be edited." });
  rmSync(file);
  assert.deepEqual(await fileEdit.edit(file), { refused: "This file is deleted." });
  assert.equal(await fileEdit.peek(file, base.id), "deleted");
});
test("edit again: the earlier bases stay", async (t) => {
  const s = setup(t);
  const first = await startEdit(s);
  writeFileSync(s.file, DISK);
  const second = await startEdit(s);
  assert.equal(second.text, DISK);
  assert.equal(await s.fileEdit.peek(s.file, second.id), "same");
  assert.equal(await s.fileEdit.peek(s.file, first.id), "changed");
});
test("peek: every state of the disk", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  const peek = () => s.fileEdit.peek(s.file, id);
  assert.equal(await peek(), "same");
  writeFileSync(s.file, BASE.replaceAll("\n", "\r\n"));
  assert.equal(await peek(), "changed");
  writeFileSync(s.file, BINARY);
  assert.equal(await peek(), "not-text");
  writeFileSync(s.file, Buffer.alloc(2 * 1024 * 1024 + 1, "a"));
  assert.equal(await peek(), "not-text");
  rmSync(s.file);
  assert.equal(await peek(), "deleted");
  rmSync(s.dir, { recursive: true });
  assert.equal(await peek(), "deleted");
  mkdirSync(s.dir);
  writeFileSync(s.file, BASE);
  assert.equal(await peek(), "same");
});
test("save: the disk is the base", async (t) => {
  const s = setup(t, { merge: noMerge });
  const { id } = await startEdit(s);
  const r = await s.fileEdit.save(s.file, MINE, id);
  assert.deepEqual(r, { status: "saved", base: { id: r.base.id, text: MINE } });
  assert.equal(s.disk(), MINE);
  assert.equal(await s.fileEdit.peek(s.file, r.base.id), "same");
  assert.equal(await s.fileEdit.peek(s.file, id), "changed");
});
test("refresh: the disk is the base", async (t) => {
  const s = setup(t, { merge: noMerge });
  const { id } = await startEdit(s);
  assert.deepEqual(await s.fileEdit.refresh(s.file, MINE, id), { status: "same" });
  assert.deepEqual(await s.fileEdit.refresh(s.file, BASE, id), { status: "same" });
});
test("what the app wrote itself is the base, also when it could not be opened for editing", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  const big = `${"x".repeat(2 * 1024 * 1024)}\n`;
  const saved = await s.fileEdit.save(s.file, big, id);
  assert.equal(await s.fileEdit.peek(s.file, saved.base.id), "same");
  assert.equal((await s.fileEdit.save(s.file, MINE, saved.base.id)).status, "saved");
  assert.equal(s.disk(), MINE);
});
test("save and refresh: changed without overlap", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  writeFileSync(s.file, DISK);
  const refreshed = await s.fileEdit.refresh(s.file, MINE, id);
  assert.deepEqual(refreshed, { status: "merged", text: BOTH, base: { id: refreshed.base.id, text: DISK } });
  assert.equal(s.disk(), DISK);
  const saved = await s.fileEdit.save(s.file, MINE, id);
  assert.deepEqual(saved, { status: "merged", text: BOTH, base: { id: saved.base.id, text: DISK }, saved: { id: saved.saved.id, text: BOTH } });
  assert.equal(s.disk(), BOTH);
  assert.equal(await s.fileEdit.peek(s.file, saved.saved.id), "same");
  assert.equal(await s.fileEdit.peek(s.file, saved.base.id), "changed");
});
test("save and refresh: overlap", async (t) => {
  const s = setup(t, { replaceFile: noWrite });
  const { id } = await startEdit(s);
  writeFileSync(s.file, OVERLAP);
  for (const call of ["refresh", "save"]) {
    const r = await s.fileEdit[call](s.file, MINE, id);
    assert.deepEqual(r, {
      status: "conflicts",
      pieces: [{ mine: "A\n", disk: "X\n" }, { text: "b\nc\nd\ne\n" }],
      endNewline: true,
      base: { id: r.base.id, text: OVERLAP },
    });
    assert.equal(s.disk(), OVERLAP);
  }
});
test("save after the conflicts are settled: against the returned base", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  writeFileSync(s.file, OVERLAP);
  const { base } = await s.fileEdit.save(s.file, MINE, id);
  writeFileSync(s.file, "Y\nb\nc\nd\ne\n");
  const again = await s.fileEdit.save(s.file, MINE, base.id);
  assert.equal(again.status, "conflicts");
  assert.equal(s.disk(), "Y\nb\nc\nd\ne\n");
  assert.equal((await s.fileEdit.save(s.file, MINE, again.base.id)).status, "saved");
  assert.equal(s.disk(), MINE);
});
test("mine equals the disk", async (t) => {
  const s = setup(t, { merge: noMerge, replaceFile: noWrite });
  const { id } = await startEdit(s);
  assert.equal((await s.fileEdit.save(s.file, BASE, id)).status, "equal");
  const crlf = MINE.replaceAll("\n", "\r\n");
  writeFileSync(s.file, crlf);
  for (const call of ["refresh", "save"]) {
    const r = await s.fileEdit[call](s.file, MINE, id);
    assert.deepEqual(r, { status: "equal", base: { id: r.base.id, text: MINE } });
    assert.equal(await s.fileEdit.peek(s.file, r.base.id), "same");
  }
  assert.equal(s.disk(), crlf);
});
test("my text is the base and the disk changed: the disk's text, without git", async (t) => {
  const s = setup(t, { merge: noMerge, replaceFile: noWrite });
  const { id } = await startEdit(s);
  writeFileSync(s.file, DISK);
  const refreshed = await s.fileEdit.refresh(s.file, BASE, id);
  assert.deepEqual(refreshed, { status: "merged", text: DISK, base: { id: refreshed.base.id, text: DISK } });
  const saved = await s.fileEdit.save(s.file, BASE, id);
  assert.deepEqual(saved, { status: "merged", text: DISK, base: refreshed.base, saved: refreshed.base });
});
test("only the line ends and the BOM changed on disk: my text with them, without git", async (t) => {
  const s = setup(t, { merge: noMerge });
  const { id } = await startEdit(s);
  writeFileSync(s.file, `\ufeff${BASE.replaceAll("\n", "\r\n")}`);
  const r = await s.fileEdit.save(s.file, MINE, id);
  assert.equal(r.status, "merged");
  assert.equal(r.text, MINE);
  assert.equal(s.disk(), `\ufeff${MINE.replaceAll("\n", "\r\n")}`);
});
test("crlf and BOM survive a merge", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  writeFileSync(s.file, `\ufeff${DISK.replaceAll("\n", "\r\n")}`);
  const r = await s.fileEdit.save(s.file, MINE, id);
  assert.equal(r.text, BOTH);
  assert.equal(s.disk(), `\ufeff${BOTH.replaceAll("\n", "\r\n")}`);
});
test("deleted: asks, then creates; a file that came back is not overwritten", async (t) => {
  const s = setup(t, { content: BASE.replaceAll("\n", "\r\n") });
  const { id } = await startEdit(s);
  rmSync(s.file);
  assert.equal((await s.fileEdit.refresh(s.file, MINE, id)).status, "deleted");
  const asked = await s.fileEdit.save(s.file, MINE, id);
  assert.deepEqual(asked, { status: "deleted", token: asked.token });
  assert.equal(existsSync(s.file), false);

  writeFileSync(s.file, OVERLAP);
  assert.equal((await s.fileEdit.save(s.file, MINE, id, asked.token)).status, "conflicts");
  assert.equal(s.disk(), OVERLAP);

  rmSync(s.file);
  const r = await s.fileEdit.save(s.file, MINE, id, asked.token);
  assert.deepEqual(r, { status: "saved", base: { id: r.base.id, text: MINE } });
  assert.equal(s.disk(), MINE.replaceAll("\n", "\r\n")); // the base's line ends
});
test("a file that comes back while it is created again is not overwritten", async (t) => {
  const s = setup(t, {
    replaceFile: (file, bytes, expected) => {
      if (expected === null) writeFileSync(file, OVERLAP);
      return s.replaceFile(file, bytes, expected);
    },
  });
  const { id } = await startEdit(s);
  rmSync(s.file);
  const { token } = await s.fileEdit.save(s.file, MINE, id);
  assert.equal((await s.fileEdit.save(s.file, MINE, id, token)).status, "conflicts");
  assert.equal(s.disk(), OVERLAP);
});
test("deleted with its folder: asks, then says that the folder is gone", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  rmSync(s.dir, { recursive: true });
  const { status, token } = await s.fileEdit.save(s.file, MINE, id);
  assert.equal(status, "deleted");
  await assert.rejects(s.fileEdit.save(s.file, MINE, id, token), { message: `The folder of this file is deleted: ${s.dir}` });
});
test("no longer text: asks, then overwrites; other bytes since ask again", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  writeFileSync(s.file, BINARY);
  const refreshed = await s.fileEdit.refresh(s.file, MINE, id);
  const asked = await s.fileEdit.save(s.file, MINE, id);
  assert.deepEqual(asked, { status: "not-text", token: asked.token });
  assert.deepEqual(refreshed, asked);

  const other = Buffer.concat([BINARY, BINARY]);
  writeFileSync(s.file, other);
  const again = await s.fileEdit.save(s.file, MINE, id, asked.token);
  assert.equal(again.status, "not-text");
  assert.notEqual(again.token, asked.token);
  assert.deepEqual(readFileSync(s.file), other);

  // a confirmed "not-text" creates no file
  rmSync(s.file);
  assert.equal((await s.fileEdit.save(s.file, MINE, id, again.token)).status, "deleted");
  assert.equal(existsSync(s.file), false);

  writeFileSync(s.file, other);
  const r = await s.fileEdit.save(s.file, MINE, id, again.token);
  assert.deepEqual(r, { status: "saved", base: { id: r.base.id, text: MINE } });
  assert.equal(s.disk(), MINE);
});
test("no git: unmerged with its reason, nothing written", async (t) => {
  const s = setup(t, { merge: async () => { throw new Error("git was not found"); }, replaceFile: noWrite });
  const { id } = await startEdit(s);
  writeFileSync(s.file, DISK);
  for (const call of ["refresh", "save"]) {
    const r = await s.fileEdit[call](s.file, MINE, id);
    assert.deepEqual(r, { status: "unmerged", reason: "git was not found", base: { id: r.base.id, text: DISK } });
  }
});
test("an older base id still works after saves", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  assert.equal((await s.fileEdit.save(s.file, MINE, id)).status, "saved");
  writeFileSync(s.file, BOTH);
  const r = await s.fileEdit.save(s.file, "A\nb\nC\nd\ne\n", id);
  assert.equal(r.status, "merged");
  assert.equal(r.base.text, BOTH);
  assert.equal(s.disk(), "A\nb\nC\nd\nE\n");
});
test("the disk changes right before the write: compared again", async (t) => {
  let writes = 0;
  const s = setup(t, {
    replaceFile: (file, ...rest) => {
      if (++writes === 1) writeFileSync(file, DISK);
      return s.replaceFile(file, ...rest);
    },
  });
  const { id } = await startEdit(s);
  assert.equal((await s.fileEdit.save(s.file, MINE, id)).status, "merged");
  assert.equal(s.disk(), BOTH);
  assert.equal(writes, 2);
});
test("the agent writes during every round: 3 rounds, then an error", async (t) => {
  let rounds = 0;
  const s = setup(t, { replaceFile: async () => ({ changed: Boolean(++rounds) }) });
  const { id } = await startEdit(s);
  await assert.rejects(s.fileEdit.save(s.file, MINE, id), { message: "The file keeps changing on disk. Try again." });
  assert.equal(rounds, 3);
});
test("a failed write is an error, and the next save works", async (t) => {
  let fail = true;
  const s = setup(t, {
    replaceFile: (...args) => {
      if (fail) throw new Error("no space left");
      return s.replaceFile(...args);
    },
  });
  const { id } = await startEdit(s);
  await assert.rejects(s.fileEdit.save(s.file, MINE, id), { message: "no space left" });
  fail = false;
  assert.equal((await s.fileEdit.save(s.file, MINE, id)).status, "saved");
});
test("saves of one file run one at a time", async (t) => {
  const s = setup(t);
  const { id } = await startEdit(s);
  const [first, second] = await Promise.all([s.fileEdit.save(s.file, MINE, id), s.fileEdit.save(s.file, DISK, id)]);
  assert.equal(first.status, "saved");
  assert.equal(second.status, "merged");
  assert.equal(second.base.text, MINE);
  assert.equal(s.disk(), BOTH);
});
test("idle waits for the running and the waiting saves", async (t) => {
  const started = signal();
  const go = signal();
  const s = setup(t, {
    replaceFile: async (...args) => {
      started.fire();
      await go.fired;
      return s.replaceFile(...args);
    },
  });
  await s.fileEdit.idle();
  assert.equal(s.fileEdit.saving(), false);
  const { id } = await startEdit(s);
  const saves = [s.fileEdit.save(s.file, MINE, id), s.fileEdit.save(s.file, DISK, id)];
  let idle = false;
  const waiting = s.fileEdit.idle().then(() => (idle = true));
  await started.fired;
  assert.equal(idle, false);
  assert.equal(s.fileEdit.saving(), true);
  go.fire();
  await waiting;
  assert.equal(s.fileEdit.saving(), false);
  assert.equal(s.disk(), BOTH);
  await Promise.all(saves);
});
test("the end of an edit does not break its running and waiting saves", async (t) => {
  for (const end of ["end", "endAll"]) {
    const started = signal();
    const go = signal();
    const s = setup(t, {
      replaceFile: async (...args) => {
        started.fire();
        await go.fired;
        return s.replaceFile(...args);
      },
    });
    const { id } = await startEdit(s);
    const saves = [s.fileEdit.save(s.file, MINE, id), s.fileEdit.save(s.file, DISK, id)];
    await started.fired;
    s.fileEdit[end](s.file);
    go.fire();
    assert.deepEqual((await Promise.all(saves)).map((r) => r.status), ["saved", "merged"]);
    assert.equal(s.disk(), BOTH);
  }
});
test("after end an unknown base id is an error", async (t) => {
  const s = setup(t, { replaceFile: noWrite });
  for (const end of ["end", "endAll"]) {
    const { id } = await startEdit(s);
    s.fileEdit[end](s.file);
    const unknown = { message: "This edit has ended. Copy your text and open the file again." };
    await startEdit(s); // a new edit gives no old id again
    await assert.rejects(s.fileEdit.peek(s.file, id), unknown);
    await assert.rejects(s.fileEdit.refresh(s.file, MINE, id), unknown);
    await assert.rejects(s.fileEdit.save(s.file, MINE, id), unknown);
  }
});

// Every call that takes a path.
const calls = ({ fileEdit, file }, id) => [
  () => fileEdit.edit(file),
  () => fileEdit.peek(file, id),
  () => fileEdit.refresh(file, MINE, id),
  () => fileEdit.save(file, MINE, id),
];

test("refused: a path that was not read", async (t) => {
  const s = setup(t, { replaceFile: noWrite });
  const { id } = await startEdit(s);
  s.readable.clear();
  for (const call of calls(s, id)) await assert.rejects(call(), { message: "This file was not opened in the preview" });
});
test("refused: a network location", async (t) => {
  let network = false;
  const s = setup(t, { isNetwork: async () => network, replaceFile: noWrite });
  const { id } = await startEdit(s);
  network = true;
  for (const call of calls(s, id)) await assert.rejects(call(), { message: `Network paths are not opened: ${s.file}` });
});
test("a running read of the network locations holds no call up once there is a table", async (t) => {
  const reads = [];
  let now = 1000;
  const exec = () => new Promise((resolve) => reads.push(resolve));
  // the paths are this system's own, so on Windows the table has to be one of drives
  const platform = process.platform === "win32" ? "win32" : "darwin";
  const locations = createLocationTable({ platform, exec, ttlMs: 500, now: () => now });
  // as main.mjs does
  const s = setup(t, { isNetwork: async (p) => isNetworkLocation(p, await locations.latest(), platform) });
  const drive = (DriveType) => JSON.stringify([{ DeviceID: path.parse(s.dir).root.slice(0, 2), DriveType }]);
  const [local, network] = platform === "win32" ? [drive(3), drive(4)] : ["", `//h/x on ${s.dir} (smbfs, nodev)\n`];
  const starting = startEdit(s);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await Promise.race([starting, "waiting"]), "waiting", "the first table is waited for");
  reads[0](local);
  const { id } = await starting;

  now = 2000;
  assert.equal((await s.fileEdit.save(s.file, MINE, id)).status, "saved");
  assert.equal(reads.length, 2, "a new table is being read");
  assert.equal(s.disk(), MINE);
  reads[1](network);
  await locations.get();
  await assert.rejects(s.fileEdit.peek(s.file, id), { message: `Network paths are not opened: ${s.file}` });
});
for (const kind of dirLinkKinds()) test(`refused: a path that leads elsewhere now (${kind})`, async (t) => {
  const s = setup(t, { replaceFile: noWrite });
  const { id } = await startEdit(s);
  const elsewhere = path.join(s.root, "elsewhere");
  renameSync(s.dir, elsewhere);
  linkDirSync(elsewhere, s.dir, kind);
  const leadsElsewhere = { message: `This path now leads elsewhere: ${s.file}` };
  for (const call of calls(s, id)) await assert.rejects(call(), leadsElsewhere);
  // also when the file is missing there
  rmSync(path.join(elsewhere, "a.txt"));
  for (const call of calls(s, id)) await assert.rejects(call(), leadsElsewhere);
  await assert.rejects(s.fileEdit.save(s.file, MINE, id, "deleted"), leadsElsewhere);
  assert.deepEqual(readdirSync(elsewhere), []);
});
test("refused: a folder in the file's place", async (t) => {
  const s = setup(t, { replaceFile: noWrite });
  const { id } = await startEdit(s);
  rmSync(s.file);
  mkdirSync(s.file);
  for (const call of calls(s, id)) await assert.rejects(call(), { message: `This is not a file any more: ${s.file}` });
});
test("refused: values of another type", async (t) => {
  const s = setup(t, { allowed: () => true, replaceFile: noWrite });
  const { id } = await startEdit(s);
  const { fileEdit, file } = s;
  for (const call of [
    () => fileEdit.edit([file]),
    () => fileEdit.peek(file, Number(id)),
    () => fileEdit.refresh(file, null, id),
    () => fileEdit.save(file, Buffer.from(MINE), id),
    () => fileEdit.save(file, MINE, id, true),
  ]) await assert.rejects(call(), { message: "Invalid edit request" });
});
test("a path is accepted as files:read gives it", async (t) => {
  // not made long first: on Windows the system's temp folder may have a short name (RUNNER~1)
  const s = setup(t, { tmp: os.tmpdir() });
  const read = await localRealpath(s.file);
  s.readable.add(read);
  const { base } = await s.fileEdit.edit(read);
  assert.equal((await s.fileEdit.save(read, MINE, base.id)).status, "saved");
  assert.equal(s.disk(), MINE);
});
