// Links for the tests of the link guards (file-access, history).
//
// Windows lets a process make a symbolic link only with the "create symbolic links" right: an administrator, or any
// user with Developer Mode on. Without it `symlink` fails with EPERM before the test checks anything. A directory
// junction needs no right, and Node treats it as a link (`lstat().isSymbolicLink()` is true, `readlink` and
// `realpath` follow it), so the guards must refuse it as well: a junction is the link anyone can make on Windows.
//
// So a test of a link to a FOLDER runs once per kind in `dirLinkKinds()`: on Windows a junction always, and a
// symbolic link when this process may make one; elsewhere a symbolic link. A link to a FILE has no form without the
// right on Windows: such a test is skipped there, with `fileLinkSkip` as the reason.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let probed = null;

/** Whether this process may make a symbolic link (tried once, in a temp folder). */
export function canSymlink() {
  if (probed !== null) return probed;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "link-probe-"));
  try {
    fs.mkdirSync(path.join(dir, "t"));
    fs.symlinkSync(path.join(dir, "t"), path.join(dir, "l"), "dir");
    probed = true;
  } catch (e) {
    if (e?.code !== "EPERM") throw e;
    probed = false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return probed;
}

/** The kinds of folder link a test makes here: "symlink" and/or "junction". */
export function dirLinkKinds(platform = process.platform) {
  if (platform !== "win32") return ["symlink"];
  return canSymlink() ? ["symlink", "junction"] : ["junction"];
}

/** A link at `at` to the folder `target` (absolute, as a junction needs). */
export function linkDirSync(target, at, kind) {
  fs.symlinkSync(target, at, kind === "junction" ? "junction" : "dir");
}

export async function linkDir(target, at, kind) {
  await fs.promises.symlink(target, at, kind === "junction" ? "junction" : "dir");
}

/** The skip reason of a test that needs a symbolic link to a FILE, or false when it can run. */
export const fileLinkSkip =
  process.platform === "win32" && !canSymlink()
    ? "Windows refuses this process a symbolic link (it needs Developer Mode or an administrator); a file has no junction"
    : false;
