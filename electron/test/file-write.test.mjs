// Tests for the safe write of one file, on real files; a stub replaces only the call a test is about.
import assert from "node:assert/strict";
import * as realFs from "node:fs/promises";
import { chmodSync, chownSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFileWriter } from "../file-write.mjs";

const WINDOWS = process.platform === "win32";
const posixOnly = WINDOWS && "POSIX permissions";
const notAsRoot = process.getuid?.() === 0 && "root passes every permission check";
const otherGroup = process.getgroups?.().find((gid) => gid !== process.getegid());

const OLD = Buffer.from("old text, zażółć\n");
const NEW = Buffer.from("new text, which is longer than the old one\n");
const fail = (code) => Object.assign(new Error(`${code}: stub`), { code });

// A folder with one file that holds OLD, and a writer whose backup folder does not exist yet.
function setup(t, { fs = {}, ...opts } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "write-test-"));
  const dir = path.join(root, "work");
  const backupDir = path.join(root, "state", "backup");
  const file = path.join(dir, "a.txt");
  mkdirSync(dir);
  writeFileSync(file, OLD);
  t.after(() => {
    chmodSync(dir, 0o700);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const replaceFile = createFileWriter({ backupDir, fs: { ...realFs, ...fs }, ...opts });
  const backups = () => (existsSync(backupDir) ? readdirSync(backupDir) : []);
  return { dir, backupDir, file, replaceFile, backups };
}

// fs.open whose handles are passed to `change` first.
const openWith = (change) => async (file, flags, mode) => {
  const handle = await realFs.open(file, flags, mode);
  await change(handle, String(file), flags);
  return handle;
};

// A write in place keeps the inode and leaves nothing behind.
function assertInPlace({ dir, file, backups }, inode, names = ["a.txt"]) {
  assert.deepEqual(readFileSync(file), NEW);
  assert.equal(statSync(file).ino, inode);
  assert.deepEqual(readdirSync(dir).sort(), names);
  assert.deepEqual(backups(), []);
}

test("replaces by a rename, keeping the mode", async (t) => {
  const { dir, file, replaceFile, backups } = setup(t);
  if (!WINDOWS) chmodSync(file, 0o754);
  const before = statSync(file);
  assert.deepEqual(await replaceFile(file, NEW, OLD), { written: true });
  assert.deepEqual(readFileSync(file), NEW);
  const after = statSync(file);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode, before.mode);
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
  assert.deepEqual(backups(), []);
});
test("a name as long as the file system allows", async (t) => {
  const { dir, replaceFile } = setup(t);
  const file = path.join(dir, "n".repeat(WINDOWS ? 120 : 255));
  writeFileSync(file, OLD);
  const inode = statSync(file).ino;
  assert.deepEqual(await replaceFile(file, NEW, OLD), { written: true });
  assert.deepEqual(readFileSync(file), NEW);
  assert.notEqual(statSync(file).ino, inode);
});
test("the temporary file is private until it has the mode of the file", { skip: posixOnly }, async (t) => {
  let mode;
  const open = openWith((handle, file) => {
    if (file.endsWith(".tmp")) mode = statSync(file).mode & 0o777;
  });
  const { file, replaceFile } = setup(t, { fs: { open } });
  await replaceFile(file, NEW, OLD);
  assert.equal(mode, 0o600);
});
test("disk differs from expected: nothing is written", async (t) => {
  const { dir, file, replaceFile, backups } = setup(t);
  assert.deepEqual(await replaceFile(file, NEW, Buffer.from("something else")), { changed: true });
  assert.deepEqual(readFileSync(file), OLD);
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
  assert.deepEqual(backups(), []);
});
test("disk changes while the temporary file is written: no rename", async (t) => {
  let renames = 0;
  const open = openWith((handle, file) => {
    if (file.endsWith(".tmp")) writeFileSync(path.join(path.dirname(file), "a.txt"), "the agent's");
  });
  const rename = (...args) => (renames++, realFs.rename(...args));
  const { dir, file, replaceFile } = setup(t, { fs: { open, rename } });
  assert.deepEqual(await replaceFile(file, NEW, OLD), { changed: true });
  assert.equal(renames, 0);
  assert.equal(readFileSync(file, "utf8"), "the agent's");
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
});
test("disk changes while the copy for a write in place is made: nothing is written", async (t) => {
  let copies = 0;
  const open = openWith((handle, opened) => {
    if (path.dirname(opened) !== s.backupDir) return;
    copies++;
    writeFileSync(s.file, "the agent's");
  });
  const s = setup(t, { fs: { open } });
  linkSync(s.file, path.join(s.dir, "b.txt"));
  assert.deepEqual(await s.replaceFile(s.file, NEW, OLD), { changed: true });
  assert.equal(copies, 1);
  assert.equal(readFileSync(s.file, "utf8"), "the agent's");
  assert.deepEqual(s.backups(), []);
});
test("a file that is gone is { changed }, at any moment", async (t) => {
  const gone = setup(t);
  unlinkSync(gone.file);
  assert.deepEqual(await gone.replaceFile(gone.file, NEW, OLD), { changed: true });
  assert.deepEqual(readdirSync(gone.dir), []);

  const rename = async (_, to) => {
    unlinkSync(to);
    throw fail("EPERM");
  };
  const later = setup(t, { fs: { rename } });
  assert.deepEqual(await later.replaceFile(later.file, NEW, OLD), { changed: true });
  assert.deepEqual(readdirSync(later.dir), []);
  assert.deepEqual(later.backups(), []);
});
test("expected null creates; an existing file is { changed }", async (t) => {
  const { dir, file, replaceFile } = setup(t);
  assert.deepEqual(await replaceFile(file, NEW, null), { changed: true });
  assert.deepEqual(readFileSync(file), OLD);
  const created = path.join(dir, "b.txt");
  assert.deepEqual(await replaceFile(created, NEW, null), { written: true });
  assert.deepEqual(readFileSync(created), NEW);
  assert.deepEqual(readdirSync(dir).sort(), ["a.txt", "b.txt"]);
});
test("creating fails half way: the new file is removed", async (t) => {
  const open = openWith((handle) => {
    handle.sync = async () => {
      throw fail("ENOSPC");
    };
  });
  const { dir, replaceFile } = setup(t, { fs: { open } });
  await assert.rejects(replaceFile(path.join(dir, "b.txt"), NEW, null), { code: "ENOSPC" });
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
});
test("creating fails after another file took the name: that one stays", async (t) => {
  const open = openWith((handle, file) => {
    handle.sync = async () => {
      unlinkSync(file); // Windows refuses a rename over an open file
      writeFileSync(file, "the agent's");
      throw fail("ENOSPC");
    };
  });
  const { dir, replaceFile } = setup(t, { fs: { open } });
  const file = path.join(dir, "b.txt");
  await assert.rejects(replaceFile(file, NEW, null), { code: "ENOSPC" });
  assert.equal(readFileSync(file, "utf8"), "the agent's");
});
test("Windows: a file that cannot be opened for writing is not replaced", async (t) => {
  let renames = 0;
  const open = async (file, flags, mode) => {
    if (flags === "r+") throw fail("EPERM");
    return realFs.open(file, flags, mode);
  };
  const rename = (...args) => (renames++, realFs.rename(...args));
  const { dir, file, replaceFile } = setup(t, { platform: "win32", fs: { open, rename } });
  await assert.rejects(replaceFile(file, NEW, OLD), { code: "EPERM" });
  assert.equal(renames, 0);
  assert.deepEqual(readFileSync(file), OLD);
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
});
test("a read-only file is refused and unchanged", { skip: notAsRoot }, async (t) => {
  const { dir, file, replaceFile } = setup(t);
  chmodSync(file, 0o444);
  await assert.rejects(replaceFile(file, NEW, OLD), (err) => ["EACCES", "EPERM"].includes(err.code));
  chmodSync(file, 0o644); // Windows removes no read-only file
  assert.deepEqual(readFileSync(file), OLD);
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
});
test("the temporary file cannot be written: the error, with the file as it was", async (t) => {
  const open = openWith((handle, file) => {
    if (!file.endsWith(".tmp")) return;
    handle.write = async () => {
      throw fail("ENOSPC");
    };
  });
  const { dir, file, replaceFile } = setup(t, { fs: { open } });
  await assert.rejects(replaceFile(file, NEW, OLD), { code: "ENOSPC" });
  assert.deepEqual(readFileSync(file), OLD);
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
});
test("hard links: written in place, both names see it", async (t) => {
  const s = setup(t);
  const second = path.join(s.dir, "b.txt");
  linkSync(s.file, second);
  const inode = statSync(s.file).ino;
  assert.deepEqual(await s.replaceFile(s.file, NEW, OLD), { written: true });
  assertInPlace(s, inode, ["a.txt", "b.txt"]);
  assert.deepEqual(readFileSync(second), NEW);
});
test("another owner: written in place", { skip: posixOnly }, async (t) => {
  const stat = async (file) => Object.assign(await realFs.stat(file), { uid: process.geteuid() + 1 });
  const s = setup(t, { fs: { stat } });
  const inode = statSync(s.file).ino;
  assert.deepEqual(await s.replaceFile(s.file, NEW, OLD), { written: true });
  assertInPlace(s, inode);
});
test("another group is kept; one that cannot be given: written in place", { skip: otherGroup === undefined && "the user has one group" }, async (t) => {
  const kept = setup(t);
  chownSync(kept.file, process.geteuid(), otherGroup);
  const before = statSync(kept.file);
  assert.deepEqual(await kept.replaceFile(kept.file, NEW, OLD), { written: true });
  assert.notEqual(statSync(kept.file).ino, before.ino);
  assert.equal(statSync(kept.file).gid, otherGroup);

  const open = openWith((handle) => {
    handle.chown = async () => {
      throw fail("EINVAL");
    };
  });
  const refused = setup(t, { fs: { open } });
  chownSync(refused.file, process.geteuid(), otherGroup);
  const inode = statSync(refused.file).ino;
  assert.deepEqual(await refused.replaceFile(refused.file, NEW, OLD), { written: true });
  assertInPlace(refused, inode);
});
test("a folder without write permission: written in place", { skip: posixOnly || notAsRoot }, async (t) => {
  const s = setup(t);
  const inode = statSync(s.file).ino;
  chmodSync(s.dir, 0o555);
  assert.deepEqual(await s.replaceFile(s.file, NEW, OLD), { written: true });
  assertInPlace(s, inode);
});
test("the rename is refused (EPERM, EBUSY): written in place", async (t) => {
  for (const code of ["EPERM", "EBUSY"]) {
    const rename = async () => {
      throw fail(code);
    };
    const s = setup(t, { fs: { rename } });
    const inode = statSync(s.file).ino;
    assert.deepEqual(await s.replaceFile(s.file, NEW, OLD), { written: true });
    assertInPlace(s, inode);
  }
});
test("another failure of the rename throws, with the file as it was", async (t) => {
  const rename = async () => {
    throw fail("EIO");
  };
  const { dir, file, replaceFile } = setup(t, { fs: { rename } });
  await assert.rejects(replaceFile(file, NEW, OLD), { code: "EIO" });
  assert.deepEqual(readFileSync(file), OLD);
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
});
test("in place: a shorter text leaves no tail", async (t) => {
  const { dir, file, replaceFile } = setup(t);
  linkSync(file, path.join(dir, "b.txt"));
  assert.deepEqual(await replaceFile(file, Buffer.from("x"), OLD), { written: true });
  assert.equal(readFileSync(file, "utf8"), "x");
  assert.deepEqual(await replaceFile(file, Buffer.alloc(0), Buffer.from("x")), { written: true });
  assert.equal(readFileSync(file, "utf8"), "");
});

// The handle of the write in place writes ten bytes, then fails: once, or from then on.
const failsHalfWay = ({ forGood }) => openWith((handle, file, flags) => {
  if (flags !== "r+") return;
  const write = handle.write.bind(handle);
  let calls = 0;
  handle.write = async (bytes, offset, length, position) => {
    calls++;
    if (calls === 1) return write(bytes, offset, 10, position);
    if (calls === 2 || forGood) throw fail("ENOSPC");
    return write(bytes, offset, length, position);
  };
});
test("in place fails half way: the old bytes are back", async (t) => {
  const { dir, file, replaceFile, backups } = setup(t, { fs: { open: failsHalfWay({ forGood: false }) } });
  linkSync(file, path.join(dir, "b.txt"));
  await assert.rejects(replaceFile(file, NEW, OLD), { code: "ENOSPC" });
  assert.deepEqual(readFileSync(file), OLD);
  assert.deepEqual(backups(), []);
});
test("in place fails after the last byte: the old bytes are back", async (t) => {
  const open = openWith((handle, file, flags) => {
    if (flags !== "r+") return;
    const sync = handle.sync.bind(handle);
    let calls = 0;
    handle.sync = async () => {
      if (++calls === 1) throw fail("EIO");
      return sync();
    };
  });
  const { dir, file, replaceFile, backups } = setup(t, { fs: { open } });
  linkSync(file, path.join(dir, "b.txt"));
  await assert.rejects(replaceFile(file, Buffer.from("x"), OLD), { code: "EIO" });
  assert.deepEqual(readFileSync(file), OLD);
  assert.deepEqual(backups(), []);
});
test("another program writes during a write in place that fails: its bytes and the copy stay", async (t) => {
  const broken = Buffer.concat([NEW.subarray(0, 10), OLD.subarray(10)]);
  for (const theirs of [Buffer.from("the agent's"), Buffer.concat([broken, Buffer.from("one more line\n")])]) {
    const open = openWith((handle, file, flags) => {
      if (flags !== "r+") return;
      const write = handle.write.bind(handle);
      let calls = 0;
      handle.write = async (bytes, offset, length, position) => {
        calls++;
        if (calls === 1) return write(bytes, offset, 10, position);
        if (calls > 2) return write(bytes, offset, length, position);
        writeFileSync(file, theirs);
        throw fail("ENOSPC");
      };
    });
    const { dir, backupDir, file, replaceFile, backups } = setup(t, { fs: { open } });
    linkSync(file, path.join(dir, "b.txt"));
    const err = await replaceFile(file, NEW, OLD).then(() => assert.fail("no error"), (e) => e);
    assert.deepEqual(readFileSync(file), theirs);
    assert.equal(backups().length, 1);
    const copy = path.join(backupDir, backups()[0]);
    assert.deepEqual(readFileSync(copy), OLD);
    assert.match(err.message, /another program/i);
    assert.ok(err.message.includes(copy), err.message);
    assert.equal(err.cause.code, "ENOSPC");
  }
});
test("putting back fails too: the error names the copy, which stays", async (t) => {
  const { dir, backupDir, file, replaceFile, backups } = setup(t, { fs: { open: failsHalfWay({ forGood: true }) } });
  linkSync(file, path.join(dir, "b.txt"));
  const err = await replaceFile(file, NEW, OLD).then(() => assert.fail("no error"), (e) => e);
  const [name, ...others] = backups();
  assert.deepEqual(others, []);
  const copy = path.join(backupDir, name);
  assert.ok(err.message.includes(copy), err.message);
  assert.equal(err.cause.code, "ENOSPC");
  assert.deepEqual(readFileSync(copy), OLD);
});
test("the copy is private", { skip: posixOnly }, async (t) => {
  const { dir, backupDir, file, replaceFile, backups } = setup(t, { fs: { open: failsHalfWay({ forGood: true }) } });
  linkSync(file, path.join(dir, "b.txt"));
  await assert.rejects(replaceFile(file, NEW, OLD));
  assert.equal(statSync(backupDir).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(backupDir, backups()[0])).mode & 0o777, 0o600);
});
test("no copy, no write in place", async (t) => {
  const { dir, backupDir, file, replaceFile } = setup(t);
  linkSync(file, path.join(dir, "b.txt"));
  mkdirSync(path.dirname(backupDir));
  writeFileSync(backupDir, "a file where the folder should be");
  await assert.rejects(replaceFile(file, NEW, OLD), { code: "EEXIST" });
  assert.deepEqual(readFileSync(file), OLD);
});
test("a temporary file that is held for a moment is removed", async (t) => {
  let calls = 0;
  const rm = async (...args) => {
    if (++calls <= 2) throw fail("EBUSY");
    return realFs.rm(...args);
  };
  const rename = async () => {
    throw fail("EIO");
  };
  const { dir, file, replaceFile } = setup(t, { fs: { rm, rename } });
  await assert.rejects(replaceFile(file, NEW, OLD), { code: "EIO" });
  assert.deepEqual(readdirSync(dir), ["a.txt"]);
});
test("a temporary file or a copy that cannot be removed does not hide the outcome", async (t) => {
  const rm = async () => {
    throw fail("EPERM");
  };
  const refused = async () => {
    throw fail("EBUSY");
  };
  const written = setup(t, { fs: { rm, rename: refused } });
  assert.deepEqual(await written.replaceFile(written.file, NEW, OLD), { written: true });
  assert.deepEqual(readFileSync(written.file), NEW);

  const failed = setup(t, { fs: { rm, open: failsHalfWay({ forGood: false }) } });
  linkSync(failed.file, path.join(failed.dir, "b.txt"));
  await assert.rejects(failed.replaceFile(failed.file, NEW, OLD), { code: "ENOSPC" });
  assert.deepEqual(readFileSync(failed.file), OLD);
});
