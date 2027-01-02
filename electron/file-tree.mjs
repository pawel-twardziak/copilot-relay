// The file tree of a session folder: one folder is read at a time, when the window asks for it. Network locations are
// never touched, and no path or link leads out of the session folder. Main process only, no electron import.
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { isNetworkLocation, isRemote, localRealpath } from "./file-access.mjs";
import { isInside } from "./paths.mjs";
import { checkRel } from "./repo-changes.mjs";

const MAX_CONCURRENT = 16;
// as a file manager sorts: no case, f2 before f10; equal names of another case by their text
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const byName = (a, b) => (a.kind === b.kind ? collator.compare(a.name, b.name) || (a.name < b.name ? -1 : 1) : a.kind === "dir" ? -1 : 1);

/** fn over items, at most MAX_CONCURRENT at a time; the results in the items' order. */
async function mapLimited(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, items.length) }, worker));
  return out;
}

/**
 * knows(cwd): whether it is a session's folder (no other folder is read); table(): the network locations
 * (createLocationTable's get; null when they cannot be read); git: createGit's object.
 */
export function createFileTree({ knows, table, git, platform = process.platform }) {
  /** The real path of a folder or link, or what stands in its way: { real } (null: it does not exist) or { network }. */
  async function realOf(p, locations) {
    let refused = false;
    const allow = (x) => {
      const ok = !isRemote(x) && (!locations || !isNetworkLocation(x, locations, platform));
      if (!ok) refused = true;
      return ok;
    };
    try {
      return { real: await localRealpath(p, { allow }) };
    } catch (e) {
      // localRealpath itself refuses a link whose target is a UNC path
      if (refused || /^Network paths are not opened/.test(e.message)) return { network: true };
      throw e;
    }
  }

  /** What a directory entry is: null for what is neither a file nor a folder (a socket, a device). */
  async function entryOf(dirent, dir, root, locations) {
    const { name } = dirent;
    const at = path.join(dir, name);
    if (dirent.isSymbolicLink()) {
      const link = (kind, outside) => ({ name, kind, link: true, outside, repo: false });
      try {
        const { real, network } = await realOf(at, locations);
        if (network) return link("file", true);
        if (!real) return link("file", false); // a broken link
        const st = await stat(real);
        if (!st.isDirectory() && !st.isFile()) return null;
        return link(st.isDirectory() ? "dir" : "file", !isInside(real, root, platform));
      } catch {
        return link("file", false); // a loop, or unreadable: opening it says why
      }
    }
    if (dirent.isFile()) return { name, kind: "file", link: false, outside: false, repo: false };
    if (!dirent.isDirectory()) return null;
    const repo = await lstat(path.join(at, ".git")).then(() => true, () => false); // a file in a worktree or a submodule
    return { name, kind: "dir", link: false, outside: false, repo };
  }

  return {
    /**
     * The entries of the folder `rel` ("" or a path with "/") of the session folder: { real, entries }, `real` the
     * session folder's real path; { network: true } for a folder on a network location. automatic: nobody asked for
     * it (the app's start), so without the locations nothing is read: { skipped: true }.
     */
    async read(cwd, rel, { automatic = false } = {}) {
      if (!knows(cwd)) throw new Error("Unknown folder");
      if (rel !== "") checkRel(rel);
      if (isRemote(cwd)) return { network: true };
      const locations = await table();
      if (automatic && !locations) return { skipped: true };
      const root = await realOf(path.resolve(cwd), locations);
      if (root.network) return { network: true };
      if (!root.real) throw new Error(`Folder not found: ${cwd}`);
      const missing = () => new Error(`Folder not found: ${path.join(cwd, rel)}`);
      const folder = rel === "" ? root : await realOf(path.join(root.real, rel), locations);
      if (folder.network || (folder.real && !isInside(folder.real, root.real, platform))) throw new Error("This folder leads outside the session folder.");
      if (!folder.real) throw missing();
      let dirents;
      try {
        dirents = await readdir(folder.real, { withFileTypes: true });
      } catch (e) {
        throw e.code === "ENOENT" || e.code === "ENOTDIR" ? missing() : e;
      }
      const entries = await mapLimited(dirents.filter((d) => d.name !== ".git"), (d) => entryOf(d, folder.real, root.real, locations));
      return { real: root.real, entries: entries.filter(Boolean).sort(byName) };
    },
  };
}
