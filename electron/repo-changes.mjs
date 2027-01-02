// What the changes window shows for a session: the changed files per repository, a file's commits and one diff,
// plus adding and removing a repository by hand. Reads the recorded repositories (repo-records) through repo-git.
import path from "node:path";
import { isInside } from "./paths.mjs";
import { sameRoot } from "./repo-records.mjs";

export const FILE_LIMIT = 2000;
const NOT_LISTED = "This repository is not listed for this session.";
const NOBASE_NOTE = "The start point of this session no longer exists in this repository. Only uncommitted changes are shown.";

/** `rel` when it is a non-empty relative path without ".." segments; throws Error("Invalid path") otherwise. */
export function checkRel(rel) {
  const bad = typeof rel !== "string" || !rel || path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)
    || rel.includes("\0") || rel.split(/[\\/]/).includes("..");
  if (bad) throw new Error("Invalid path");
  return rel;
}

const folderName = (root) => path.basename(root.replace(/[\\/]+$/, "")) || root;

/** An unrecorded repository inside the session folder: listed only while it has changes, as a folder such as
 *  ~/projects holds many the agent has not worked in. */
const onlyWithChanges = (rec) => rec.source === "none" && rec.place === "inside";

/** tree: the file tree (file-tree.mjs), which finds the repositories of a session's folder, recorded or not. */
export function createChanges({ store, git, createdAt, allow, tree = null, now = () => new Date() }) {
  const record = (sessionId, root) => {
    const rec = store.repo(sessionId, root);
    if (!rec) throw new Error(NOT_LISTED);
    return rec;
  };

  async function view(rec) {
    const base = {
      root: rec.root, name: folderName(rec.root), source: rec.source, at: rec.at, place: rec.place,
      unrecorded: rec.source === "none", noCommits: false, error: null, note: null, truncated: false, files: [],
    };
    try {
      const [head, status] = await Promise.all([git.head(rec.root), git.status(rec.root)]);
      let committed = [];
      let note = null;
      try {
        if (!base.unrecorded) committed = await git.commitFiles(rec.root, rec.base); // no start point, no commits
      } catch (err) {
        note = err?.code === "NOBASE" ? NOBASE_NOTE : `The commits since the start point could not be read: ${err?.message ?? err}`;
      }
      const dirty = new Map(status.map((f) => [f.path, f.state]));
      const done = new Map(committed.map((f) => [f.path, f.state]));
      const all = [...new Set([...dirty.keys(), ...done.keys()])].sort();
      const touched = new Set(rec.touched);
      const dirtyAtStart = new Set(rec.dirtyAtStart);
      const files = all.slice(0, FILE_LIMIT).map((p) => ({
        path: p,
        state: dirty.get(p) ?? done.get(p),
        uncommitted: dirty.has(p),
        committed: done.has(p),
        touched: touched.has(p),
        dirtyAtStart: dirtyAtStart.has(p),
      }));
      return { ...base, noCommits: head === null, note, truncated: all.length > FILE_LIMIT, files };
    } catch (err) {
      return { ...base, error: err?.message ?? String(err), files: [] };
    }
  }

  /**
   * The records of the repositories to show, each with its `place`, in the order shown: the one the session folder is
   * in ("own"), those "inside" the folder by root, those "outside" it as recorded. A repository found there and not
   * recorded (the agent has done nothing in it) is a record that is not stored, source "none". One added by hand
   * earlier, outside the folder, is left out until the agent edits there. Without the folder (none, or it cannot be
   * looked at) there is nothing to compare with: every place is "own". rels: as tree.reposOf takes them.
   */
  async function shown(sessionId, cwd, rels) {
    const found = cwd && tree ? await tree.reposOf(cwd, rels).catch(() => null) : null;
    const { real = null, own = null, inside = [] } = found ?? {};
    const placeOf = (root) => {
      if (!real) return null;
      if (own && sameRoot(root, own)) return "own";
      return inside.some((r) => sameRoot(r, root)) || isInside(root, real) ? "inside" : "outside";
    };
    const recorded = store.session(sessionId).repos
      .map((rec) => ({ ...rec, place: placeOf(rec.root) }))
      .filter((rec) => rec.source !== "manual" || rec.touched.length > 0 || (rec.place !== null && rec.place !== "outside"))
      .map((rec) => ({ ...rec, place: rec.place ?? "own" }));
    const others = [own, ...inside]
      .filter((root) => root && !store.repo(sessionId, root))
      .map((root) => ({ root, source: "none", base: null, at: null, dirtyAtStart: [], touched: [], place: placeOf(root) }));
    const rank = { own: 0, inside: 1, outside: 2 };
    const byRoot = (a, b) => (a.place === "inside" ? (a.root < b.root ? -1 : 1) : 0); // called for equal places only
    return [...others, ...recorded].sort((a, b) => rank[a.place] - rank[b.place] || byRoot(a, b));
  }

  return {
    /**
     * cwd: the session's folder, whose repositories are then listed also before they are recorded; rels: folders
     * below it with a .git that the window knows. quiet: how many repositories were left out for having no changes.
     */
    async list(sessionId, cwd = null, rels = []) {
      const records = await shown(sessionId, cwd, rels);
      const views = await Promise.all(records.map(view));
      const repos = views.filter((v, i) => !(onlyWithChanges(records[i]) && !v.error && v.files.length === 0));
      const { loose, opened } = store.session(sessionId);
      return { repos, loose, opened, quiet: views.length - repos.length };
    },

    async commits(sessionId, root, rel) {
      const rec = record(sessionId, root);
      try {
        return await git.fileCommits(rec.root, rec.base, checkRel(rel));
      } catch (err) {
        if (err?.code === "NOBASE") return [];
        throw err;
      }
    },

    /** cwd: the session's folder; a repository its tree reported gives its uncommitted diffs without a record. */
    async diff(sessionId, root, rel, version, cwd = null) {
      const free = version === "uncommitted" && cwd && typeof root === "string" && !store.repo(sessionId, root) && tree?.knowsRoot(cwd, root);
      const rec = free ? { root } : record(sessionId, root);
      checkRel(rel);
      let res;
      if (version === "uncommitted") {
        if ((await git.head(rec.root)) === null) return { added: true };
        res = await git.diffUncommitted(rec.root, rel);
      } else {
        const list = typeof version === "string"
          ? await git.fileCommits(rec.root, rec.base, rel).catch((err) => { if (err?.code === "NOBASE") return []; throw err; })
          : [];
        const known = list.some((c) => c.sha === version);
        if (!known) throw new Error("Unknown version");
        res = await git.diffCommit(rec.root, version, rel);
      }
      return res.tooLarge ? { tooLarge: true } : { text: res.text };
    },

    async add(sessionId, dir) {
      if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new Error("Invalid folder");
      if (!(await allow(dir))) return { message: "Network folders are not read." };
      const found = await git.where(dir).catch((err) => {
        if (err?.code === "NOCWD") return null;
        throw err;
      });
      if (!found) return { message: `${dir} is not inside a git repository.` };
      const { root } = found;
      if (store.repo(sessionId, root)) return { message: `${folderName(root)} is already listed.` };
      const created = createdAt(sessionId);
      const base = (created && (await git.headAt(root, created))) ?? (await git.head(root));
      const added = store.addRepo(sessionId, {
        root, source: "manual", base, at: now().toISOString(), dirtyAtStart: [], touched: [],
      });
      return added ? { root } : { message: `${folderName(root)} is already listed.` };
    },

    async remove(sessionId, root) {
      record(sessionId, root);
      store.removeRepo(sessionId, root);
    },
  };
}
