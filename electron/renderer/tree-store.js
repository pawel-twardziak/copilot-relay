// What the file tree has read, per session folder, for as long as the window lives: the folders' entries and git's
// states. Sessions of one folder share it. No DOM, no api: create() gets the two reads.
// Loaded as a classic <script> (sets globalThis.TreeStore) and via require() in tests.
"use strict";
(function () {
const PAGE = 2000; // entries of a folder that show at first, and that "Show more" adds
const PRELOADS = 4; // folders read at a time at the app's start

/**
 * read(cwd, rel, { automatic }) and status(cwd, repos): main's tree:read and tree:status; onChange(cwd) after every
 * change. A folder's rel is its path in the session folder with "/", "" for the session folder itself.
 */
function create({ read, status, onChange }) {
  const trees = new Map(); // cwd -> { tree, reads: Map<rel, { promise, automatic }>, asked }

  const stateOf = (cwd) => {
    let s = trees.get(cwd);
    if (!s) {
      const tree = { real: null, network: false, folders: new Map(), status: { files: {}, ignored: [], error: null } };
      trees.set(cwd, (s = { tree, reads: new Map(), asked: 0 }));
    }
    return s;
  };

  /** Folders below `rel` whose way from it is gone: dropped, a read of them on its way too. */
  function prune({ tree, reads }, rel, entries) {
    const prefix = rel === "" ? "" : `${rel}/`;
    const dirs = new Set(entries.filter((e) => e.kind === "dir").map((e) => e.name));
    for (const known of [...tree.folders.keys()]) {
      if (known === "" || !known.startsWith(prefix) || known === rel) continue;
      if (dirs.has(known.slice(prefix.length).split("/")[0])) continue;
      tree.folders.delete(known);
      reads.delete(known);
    }
  }

  /** Reads one folder, also while an older read of it runs: only the newest answer counts. Never rejects. */
  function readFolder(cwd, rel, automatic = false) {
    const s = stateOf(cwd);
    const { tree, reads } = s;
    const folder = tree.folders.get(rel) ?? { entries: null, reading: false, error: null, stale: false, limit: PAGE };
    tree.folders.set(rel, folder);
    folder.reading = true;
    const mine = { automatic, promise: null };
    reads.set(rel, mine);
    mine.promise = (async () => {
      let r = null;
      let error = null;
      try {
        r = await read(cwd, rel, { automatic });
      } catch (e) {
        error = e.message;
      }
      if (reads.get(rel) !== mine) return; // a newer read, or the folder is gone
      reads.delete(rel);
      folder.reading = false;
      if (r?.entries) {
        tree.real = r.real;
        tree.network = false;
        Object.assign(folder, { entries: r.entries, error: null, stale: false });
        prune(s, rel, r.entries);
      } else if (automatic || r?.skipped) tree.folders.delete(rel); // nobody asked for it yet: its first open reads it
      else if (r?.network) {
        tree.network = true;
        tree.folders.delete(rel);
      } else Object.assign(folder, { entries: null, error, stale: false });
      onChange(cwd);
    })();
    onChange(cwd);
    return mine.promise;
  }

  /** The rels of the folders with a .git among everything read. */
  function reposOf(cwd) {
    const found = [];
    for (const [rel, folder] of stateOf(cwd).tree.folders) {
      for (const e of folder.entries ?? []) if (e.repo) found.push(rel === "" ? e.name : `${rel}/${e.name}`);
    }
    return found;
  }

  /** Asks git's states with the repositories among everything read. */
  async function askStatus(cwd) {
    const s = stateOf(cwd);
    const mine = ++s.asked;
    let next;
    try {
      next = await status(cwd, reposOf(cwd));
    } catch (e) {
      next = { ...s.tree.status, error: e.message };
    }
    if (mine !== s.asked) return;
    s.tree.status = next;
    onChange(cwd);
  }

  async function open(cwd, rel) {
    const { tree, reads } = stateOf(cwd);
    let asked = false; // somebody asked for a read that ended now (a refresh may have replaced the one joined)
    for (let running; (running = reads.get(rel)); ) {
      await running.promise;
      asked = !running.automatic;
    }
    if (asked || tree.network) return;
    const folder = tree.folders.get(rel);
    if (folder?.entries && !folder.stale) return;
    await readFolder(cwd, rel);
    if (tree.folders.get(rel)?.entries?.some((e) => e.repo)) askStatus(cwd); // the colours follow, nobody waits for them
  }

  return {
    get: (cwd) => stateOf(cwd).tree,
    open,
    repos: reposOf,

    /** The first level of each folder not read yet, a few at a time: the app's start, so a failure stays silent. */
    async preload(cwds) {
      const todo = [...new Set(cwds)].filter((cwd) => !stateOf(cwd).tree.folders.has(""));
      const worker = async () => {
        while (todo.length) {
          const cwd = todo.shift();
          if (!stateOf(cwd).tree.folders.has("")) await readFolder(cwd, "", true); // else opened meanwhile
        }
      };
      await Promise.all(Array.from({ length: PRELOADS }, worker));
    },

    /** The root and the open folders again, then git's states; what else was read is read again when it is opened. */
    async refresh(cwd, openRels) {
      const { tree } = stateOf(cwd);
      const rels = new Set(["", ...openRels]);
      for (const [rel, folder] of tree.folders) if (!rels.has(rel)) folder.stale = true;
      await Promise.all([...rels].map((rel) => readFolder(cwd, rel)));
      if (!tree.network) await askStatus(cwd);
    },

    more(cwd, rel) {
      const folder = stateOf(cwd).tree.folders.get(rel);
      if (!folder) return;
      folder.limit += PAGE;
      onChange(cwd);
    },
  };
}

const TreeStore = { create };
globalThis.TreeStore = TreeStore;
if (typeof module !== "undefined") module.exports = TreeStore;
})();
