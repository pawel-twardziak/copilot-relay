// The file tree of a session folder: one folder is read at a time, when the window asks for it; reposOf also reads the
// session folder's first level at every automatic check of the changes. Network locations are never touched, and no path
// or link leads out of the session folder. Main process only, no electron import.
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isNetworkLocation, isRemote, localRealpath } from "./file-access.mjs";
import { isInside } from "./paths.mjs";
import { checkRel } from "./repo-changes.mjs";
import { limiter } from "./repo-git.mjs";
import { sameRoot } from "./repo-records.mjs";

const MAX_CONCURRENT = 16;
const MAX_GIT = 4; // git processes at a time, when no limiter is given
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
 * (createLocationTable's get; null when they cannot be read); quickTable: the same without waiting for a new view (its
 * latest), for reposOf; git: createGit's object; slot: the limiter of git processes, which main shares with the changes.
 */
export function createFileTree({ knows, table, quickTable = table, git, slot = limiter(MAX_GIT), platform = process.platform }) {
  const reported = new Map(); // a session folder -> the roots status, repoOf and reposOf gave for it in this run
  const asking = new Map(); // a root -> { running, next }: the answers of statesOf on their way (next: null or a promise)

  /** A repository's states and ignored entries (settled results). Who asks while an answer is on its way shares the one
   *  that starts after it: refreshes that overlap do not pile up git processes, and nobody gets an older state. */
  function statesOf(root) {
    const ask = () => Promise.allSettled([slot(() => git.status(root)), slot(() => git.ignored(root))]);
    const start = () => {
      const mine = { running: ask(), next: null };
      asking.set(root, mine);
      mine.running.then(() => mine.next ?? asking.delete(root));
      return mine.running;
    };
    const was = asking.get(root);
    return was ? (was.next ??= was.running.then(start)) : start();
  }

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
    // a network location mounted here: listed by its name alone, its server is not asked
    if (locations && isNetworkLocation(at, locations, platform)) return { name, kind: "dir", link: false, outside: false, repo: false };
    const repo = await lstat(path.join(at, ".git")).then(() => true, () => false); // a file in a worktree or a submodule
    return { name, kind: "dir", link: false, outside: false, repo };
  }

  /** The session folder's real path, or null when it is gone or on a network location. */
  async function realFolder(cwd, reading = table) {
    if (!knows(cwd)) throw new Error("Unknown folder");
    if (isRemote(cwd)) return null;
    return (await realOf(path.resolve(cwd), await reading())).real ?? null;
  }

  /** The repository `dir` is in, { root, prefix } (createGit's where), its root remembered as one of cwd's; null
   *  outside a repository. */
  async function repoAt(cwd, dir) {
    const repo = await slot(() => git.where(dir));
    if (repo) (reported.get(cwd) ?? reported.set(cwd, new Set()).get(cwd)).add(repo.root);
    return repo;
  }

  /** The repository of the folder `rel` ("" for the session folder `dir` itself), as repoAt gives it and with `at`,
   *  the rel of that folder's real path; null outside a repository, and for a folder that is gone, on a network
   *  location or leads outside `dir`. */
  async function repoUnder(cwd, dir, rel, locations) {
    const { real } = rel === "" ? { real: dir } : await realOf(path.join(dir, rel), locations);
    if (!real || !isInside(real, dir, platform)) return null;
    const repo = await repoAt(cwd, real);
    return repo && { ...repo, at: path.relative(dir, real).split(path.sep).join("/") };
  }

  /** The names of the direct subfolders of `dir` that have a .git; links and network locations are skipped. */
  async function subRepos(dir, locations) {
    const dirents = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const names = await mapLimited(dirents, async (d) => {
      const at = path.join(dir, d.name);
      if (!d.isDirectory() || d.name === ".git" || (locations && isNetworkLocation(at, locations, platform))) return null;
      return lstat(path.join(at, ".git")).then(() => d.name, () => null);
    });
    return names.filter(Boolean);
  }

  /** `p`, a path in the repository of the folder `at` (a rel, `prefix` its path there), as a rel: "" for the session
   *  folder itself or one it is in, null for what lies beside it. By git's prefix, not by the repository's root: on
   *  Windows git names that with long names, also when the session folder was given with a short one (RUNNER~1). */
  function relOf({ at, prefix }, p) {
    const fold = (x) => (platform === "win32" ? x.toLowerCase() : x); // the folder may be given in another case
    if (p.endsWith("/") && fold(prefix).startsWith(fold(p))) return at; // an ignored folder that holds `at`, or is it
    if (!fold(p).startsWith(fold(prefix))) return null;
    const rel = p.slice(prefix.length).replace(/\/$/, "");
    return at ? `${at}/${rel}` : rel;
  }

  return {
    /**
     * Git's view of the session folder: { files: { rel: { state, root, path } }, ignored: [rel], error }. The
     * repositories asked: the one the folder is in, and those at `repos` (rels of folders with a .git). `root` and
     * `path` name the file for its diff; an ignored "" means the whole folder.
     */
    async status(cwd, repos) {
      const files = {};
      const ignored = new Set();
      let error = null;
      const rels = (Array.isArray(repos) ? repos : []).map(checkRel);
      const dir = await realFolder(cwd);
      if (!dir) return { files, ignored: [], error };
      const locations = await table();
      const found = await mapLimited(["", ...rels], async (rel) => {
        try {
          return await repoUnder(cwd, dir, rel, locations);
        } catch (e) {
          if (e.code !== "NOCWD") error ??= e.message; // NOCWD: the folder went meanwhile
          return null;
        }
      });
      const asked = found.filter((r, i) => r && found.findIndex((o) => o && sameRoot(o.root, r.root, platform)) === i);
      await mapLimited(asked, async (repo) => {
        const { root } = repo;
        const [states, hidden] = await statesOf(root);
        if (states.status === "rejected") error ??= states.reason?.message ?? String(states.reason);
        else {
          for (const f of states.value) {
            const rel = relOf(repo, f.path);
            if (rel) files[rel] = { state: f.state, root, path: f.path };
          }
        }
        // without them nothing is greyed; the colours still show
        for (const p of hidden.status === "fulfilled" ? hidden.value : []) {
          const rel = relOf(repo, p);
          if (rel != null) ignored.add(rel);
        }
      });
      return { files, ignored: ignored.has("") ? [""] : [...ignored], error };
    },

    /** The root of the repository the session folder is in; null for none, or for a network folder. */
    async repoOf(cwd) {
      const dir = await realFolder(cwd);
      return dir ? ((await repoAt(cwd, dir))?.root ?? null) : null;
    },

    /**
     * The repositories of the session folder, without the window reading the tree: { real, own, inside, error }. `real`
     * the folder's real path (null when it is gone or on a network location), `own` the root of the repository it is in,
     * `inside` the other roots found in its direct subfolders and at `rels` (as status takes them), `error` why the
     * folder's own repository could not be looked for (null also when it is in none). It takes the quick table: the
     * automatic check's duration sets its pause, so it must not wait for the network locations to be read again.
     */
    async reposOf(cwd, rels = []) {
      const given = (Array.isArray(rels) ? rels : []).map(checkRel);
      const dir = await realFolder(cwd, quickTable);
      if (!dir) return { real: null, own: null, inside: [], error: null };
      const real = await realpath(dir).catch(() => dir); // allowed above; on Windows this one gives long names
      const locations = await quickTable();
      const subs = await subRepos(real, locations);
      let error = null;
      const [own, ...others] = await mapLimited(["", ...new Set([...subs, ...given])], async (rel) => {
        try {
          return (await repoUnder(cwd, real, rel, locations))?.root ?? null;
        } catch (e) {
          if (rel === "" && e.code !== "NOCWD") error = e.message;
          return null; // this folder alone is left out
        }
      });
      const inside = others.filter((r, i) => r && !(own && sameRoot(r, own, platform)) && others.findIndex((o) => o && sameRoot(o, r, platform)) === i);
      return { real, own, inside, error };
    },

    /** The roots status, repoOf and reposOf gave for the folder in this run. */
    rootsOf: (cwd) => [...(reported.get(cwd) ?? [])],

    /** Whether status, repoOf or reposOf gave this root for the folder in this run. */
    knowsRoot: (cwd, root) => [...(reported.get(cwd) ?? [])].some((r) => sameRoot(r, root, platform)),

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
      if (folder.network) throw new Error("Network folders are not read.");
      if (folder.real && !isInside(folder.real, root.real, platform)) throw new Error("This folder leads outside the session folder.");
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
