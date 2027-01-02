// What the changes window shows for a session: the changed files per repository, a file's commits and one diff,
// plus adding and removing a repository by hand. Reads the recorded repositories (repo-records) through repo-git.
import path from "node:path";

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

/** tree: the file tree (file-tree.mjs), which knows the repository of a session's folder before it is recorded. */
export function createChanges({ store, git, createdAt, allow, tree = null, now = () => new Date() }) {
  const record = (sessionId, root) => {
    const rec = store.repo(sessionId, root);
    if (!rec) throw new Error(NOT_LISTED);
    return rec;
  };

  async function view(rec) {
    const base = {
      root: rec.root, name: folderName(rec.root), source: rec.source, at: rec.at,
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

  /** The repository of the session's folder when it is not recorded (the agent has done nothing yet), as a record that
   *  is not stored; null when it is, when there is none, or when git cannot tell. */
  async function unrecorded(sessionId, cwd) {
    if (!cwd || !tree) return null;
    const root = await tree.repoOf(cwd).catch(() => null);
    return root && !store.repo(sessionId, root) ? { root, source: "none", base: null, at: null, dirtyAtStart: [], touched: [] } : null;
  }

  return {
    /** cwd: the session's folder, whose repository is then listed also before it is recorded. */
    async list(sessionId, cwd = null) {
      const extra = await unrecorded(sessionId, cwd);
      const { repos, loose, opened } = store.session(sessionId);
      if (extra) repos.unshift(extra);
      return { repos: await Promise.all(repos.map(view)), loose, opened };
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
