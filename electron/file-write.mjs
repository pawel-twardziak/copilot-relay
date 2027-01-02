// Replaces the bytes of one file without losing the old ones. Main process only, no electron import. Anything else may
// write the same file meanwhile, so the disk is compared with the bytes the caller knows right before it is touched.
// Known limits:
// - a change in the instant between that last comparison and the rename, the write in place or the putting back of the
//   old bytes is overwritten;
// - a crash during a write in place leaves the file half written; its old bytes are then in backupDir;
// - ACLs, extended attributes, alternate data streams and the Hidden and System attributes of Windows are not kept by a
//   rename. With a POSIX ACL the group bits of the mode are the ACL's mask, so the owning group can gain access by it.
import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// The folder takes no new file, or the file cannot be replaced (open on Windows, a mount point): it may still be writable.
const IN_PLACE_CODES = new Set(["EACCES", "EPERM", "EBUSY", "EROFS"]);
// Of the file's name in that of a temporary file or a copy, so that the whole stays below 255 bytes.
const NAME_PART = 60;
// On Windows a scanner may hold a new file for a moment. (The retries of fs.rm are documented for folders only.)
const REMOVE_TRIES = 5;
const REMOVE_DELAY_MS = 100;

const uniqueName = (file) => `${path.basename(file).slice(0, NAME_PART)}.${randomBytes(6).toString("hex")}`;

async function writeAll(handle, bytes) {
  let done = 0;
  while (done < bytes.length) done += (await handle.write(bytes, done, bytes.length - done, done)).bytesWritten;
}

// The whole content of an open file, on the disk when this resolves.
async function overwrite(handle, bytes) {
  await writeAll(handle, bytes);
  await handle.truncate(bytes.length);
  await handle.sync();
}

// Can a write of `bytes` over `old` that failed leave this: a start of the new bytes, then the rest of the old ones (or
// nothing, once the file was truncated)?
function isBrokenWrite(disk, bytes, old) {
  let same = 0;
  while (same < disk.length && same < bytes.length && disk[same] === bytes[same]) same++;
  return disk.subarray(same).equals(old.subarray(same)) || (same === bytes.length && same === disk.length);
}

/**
 * replaceFile(path, bytes, expected): path is a real path, expected the bytes the disk must still hold, or null for
 * "no file". Resolves to { written: true } or { changed: true } (nothing written); throws with the file as it was. When
 * the old bytes cannot be put back, or another program wrote the file while a write in place failed, the error names
 * their copy in backupDir (made on demand).
 */
export function createFileWriter({ backupDir, platform = process.platform, fs = nodeFs }) {
  // What is left behind must not hide whether the file was written.
  async function remove(file) {
    for (let tries = 1; tries <= REMOVE_TRIES; tries++) {
      try {
        return await fs.rm(file, { force: true });
      } catch {
        if (tries < REMOVE_TRIES) await delay(REMOVE_DELAY_MS);
      }
    }
  }

  const isAt = (file, { dev, ino }) =>
    fs.lstat(file, { bigint: true }).then((stats) => stats.dev === dev && stats.ino === ino, () => false);

  // A new file with these bytes. When they cannot be written it is removed, unless another file took its name.
  // prepare(handle) runs before the sync.
  async function writeNew(file, bytes, mode, prepare = () => {}) {
    const handle = await fs.open(file, "wx", mode);
    let created;
    try {
      try {
        created = await handle.stat({ bigint: true });
        await writeAll(handle, bytes);
        await prepare(handle);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (err) {
      if (created && await isAt(file, created)) await remove(file);
      throw err;
    }
  }

  async function create(file, bytes) {
    try {
      await writeNew(file, bytes, 0o666);
    } catch (err) {
      if (err.code === "EEXIST") return { changed: true };
      throw err;
    }
    return { written: true };
  }

  // null when the file cannot be replaced this way; it is untouched then.
  async function replaceByRename(file, bytes, expected, { gid, mode }) {
    const temp = path.join(path.dirname(file), `.${uniqueName(file)}.tmp`);
    let groupGiven = true;
    const copyAccess = async (handle) => {
      if (platform === "win32") return;
      // The group first: a change of it clears the setuid and setgid bits.
      if ((await handle.stat()).gid !== gid) groupGiven = await handle.chown(-1, gid).then(() => true, () => false);
      if (groupGiven) await handle.chmod(mode & 0o7777);
    };
    try {
      await writeNew(temp, bytes, 0o600, copyAccess);
      try {
        if (!groupGiven) return null;
        if (!(await fs.readFile(file)).equals(expected)) return { changed: true };
        await fs.rename(temp, file);
        return { written: true };
      } finally {
        await remove(temp);
      }
    } catch (err) {
      if (IN_PLACE_CODES.has(err.code)) return null;
      throw err;
    }
  }

  async function writeInPlace(file, bytes, expected) {
    await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
    const copy = path.join(backupDir, uniqueName(file));
    // The expected bytes are those of the disk, or nothing is written: the comparison comes after the slow copy.
    await writeNew(copy, expected, 0o600);
    let keepCopy = false;
    try {
      const handle = await fs.open(file, "r+");
      try {
        if (!(await handle.readFile()).equals(expected)) return { changed: true };
        try {
          await overwrite(handle, bytes);
        } catch (err) {
          keepCopy = true;
          let theirs = "";
          try {
            if (isBrokenWrite(await fs.readFile(file), bytes, expected)) {
              await overwrite(handle, expected);
              keepCopy = false;
            } else theirs = " Another program changed it meanwhile.";
          } catch {} // the copy stays
          if (!keepCopy) throw err;
          throw new Error(`Cannot write ${file}: ${err.message}.${theirs} Its previous content is in ${copy}`, { cause: err });
        }
        return { written: true };
      } finally {
        await handle.close().catch(() => {}); // the bytes are synced
      }
    } finally {
      if (!keepCopy) await remove(copy);
    }
  }

  async function replaceExisting(file, bytes, expected) {
    await fs.access(file, nodeFs.constants.W_OK); // a rename would replace a read-only file too
    // On Windows that sees the read-only attribute alone, not an ACL that denies writing.
    if (platform === "win32") await (await fs.open(file, "r+")).close();
    const stats = await fs.stat(file);
    if (!(await fs.readFile(file)).equals(expected)) return { changed: true };
    // A rename would part hard links and give the file to another owner.
    const own = platform === "win32" || stats.uid === process.geteuid();
    const replaced = stats.nlink > 1 || !own ? null : await replaceByRename(file, bytes, expected, stats);
    return replaced ?? writeInPlace(file, bytes, expected);
  }

  return async function replaceFile(file, bytes, expected) {
    if (expected === null) return create(file, bytes);
    try {
      return await replaceExisting(file, bytes, expected);
    } catch (err) {
      const gone = err.code === "ENOENT" && await fs.access(file).then(() => false, (e) => e.code === "ENOENT");
      if (gone) return { changed: true };
      throw err;
    }
  };
}
