// What the changes window shows for a session: the changed files per repository, a file's commits and one diff,
// plus adding and removing a repository by hand. Reads the recorded repositories (repo-records) through repo-git.
import { createHash } from "node:crypto";
import path from "node:path";
import { isInside } from "./paths.mjs";
import { limiter } from "./repo-git.mjs";
import { sameRoot } from "./repo-records.mjs";

export const FILE_LIMIT = 2000;
const MAX_READS = 4; // repositories read at a time, for all calls together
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

/** allow(root): whether a recorded root may be checked without a click. tree: the file tree (file-tree.mjs), which
 *  finds the repositories of a session's folder, recorded or not. */
export function createChanges({ store, git, createdAt, allow, tree = null, now = () => new Date() }) {
  const record = (sessionId, root) => {
    const rec = store.repo(sessionId, root);
    if (!rec) throw new Error(NOT_LISTED);
    return rec;
  };

  const slot = limiter(MAX_READS);

  /** A repository's HEAD and status, all that the signature takes from git. */
  const readState = (rec) => slot(async () => {
    const [head, status] = await Promise.allSettled([git.head(rec.root), git.status(rec.root)]);
    // always the same error of the two, whichever failed first: its text is part of the signature
    const failed = [head, status].find((r) => r.status === "rejected");
    if (failed) return { head: null, status: [], error: failed.reason?.message ?? String(failed.reason) };
    return { head: head.value, status: status.value, error: null };
  });

  async function view(rec, { head, status, error }) {
    const base = {
      root: rec.root, name: folderName(rec.root), source: rec.source, at: rec.at, place: rec.place,
      unrecorded: rec.source === "none", noCommits: false, error: null, note: null, truncated: false, files: [],
    };
    if (error !== null) return { ...base, error };
    try {
      let committed = [];
      let note = null;
      try {
        if (!base.unrecorded) committed = await slot(() => git.commitFiles(rec.root, rec.base)); // no start point, no commits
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
   * Returns { records, error }, `error` why the folder's own repository could not be looked for, else null.
   */
  async function shown(sessionId, cwd, rels) {
    const found = cwd && tree
      ? await tree.reposOf(cwd, rels).catch((err) => ({ error: err?.message ?? String(err) }))
      : null;
    const { real = null, own = null, inside = [], error = null } = found ?? {};
    const placeOf = (root) => {
      if (!real) return null;
      // the folder's own repository not known: a recorded one that holds the folder is taken for it
      if (own ? sameRoot(root, own) : isInside(real, root)) return "own";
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
    const records = [...others, ...recorded].sort((a, b) => rank[a.place] - rank[b.place] || byRoot(a, b));
    return { records, error };
  }

  /** Whether the automatic check may run git in a recorded root. An unrecorded one was found by the tree, which has
   *  asked no network location. */
  const checkable = async (rec) => {
    if (rec.source === "none") return true;
    try {
      return Boolean(await allow(rec.root));
    } catch {
      return false;
    }
  };

  /**
   * What list and signature share: the repositories with their states, without the quiet ones, and the signature of
   * it all. A root that may not be checked has a fixed mark in the signature in place of its state, and is read only
   * with readRefused (the list, which the user asked for).
   */
  async function gather(sessionId, cwd, rels, { readRefused = false } = {}) {
    const { records, error } = await shown(sessionId, cwd, rels);
    const all = await Promise.all(records.map(async (rec) => {
      const checked = await checkable(rec);
      return { rec, checked, state: checked || readRefused ? await readState(rec) : null };
    }));
    // only an unrecorded repository is left out, and that one always has its state
    const kept = all.filter(({ rec, state }) => !(onlyWithChanges(rec) && state.error === null && state.status.length === 0));
    const quiet = all.length - kept.length;
    const { loose, opened } = store.session(sessionId);
    const signature = createHash("sha256").update(JSON.stringify([
      error,
      kept.map(({ rec, checked, state }) => [
        rec.root,
        rec.place,
        checked ? [state.head, state.status.map((f) => [f.path, f.state]), state.error] : "refused",
        rec.at,
        rec.touched,
      ]),
      loose,
      quiet,
    ])).digest("hex");
    return { kept, loose, opened, quiet, error, signature };
  }

  return {
    /**
     * cwd: the session's folder, whose repositories are then listed also before they are recorded; rels: folders
     * below it with a .git that the window knows. quiet: how many repositories were left out for having no changes.
     * error: why the folder's own repository could not be looked for, else null.
     */
    async list(sessionId, cwd = null, rels = []) {
      const { kept, ...rest } = await gather(sessionId, cwd, rels, { readRefused: true });
      return { repos: await Promise.all(kept.map(({ rec, state }) => view(rec, state))), ...rest };
    },

    /** The signature list() would return now, from HEAD and status alone: the window reloads when it differs. */
    async signature(sessionId, cwd = null, rels = []) {
      return (await gather(sessionId, cwd, rels)).signature;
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
