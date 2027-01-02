// The search of the changes browser's filter field in the text of its files, as they are on disk: which of the asked
// files may be read (searchItems, and the automatic-check rule on every step of their paths: typing is not a click on
// one file, and the paths come from the agent's work; nor may a link lead the search to a file that is not listed), then
// the scan in files-search-worker.mjs.
import path from "node:path";
import { createContentSearch } from "./content-search.mjs";
import { localRealpath } from "./file-access.mjs";
import { isInside } from "./paths.mjs";
import { checkRel } from "./repo-changes.mjs";

const MAX_CONCURRENT_CHECKS = 16;

/** The files of items ([root, rel]; root null: rel is a loose or an opened file's path) that the session's record
 *  { repos, loose, opened } holds: [{ id, path, root }], id the index in items, root null for a loose or an opened file. */
export function searchItems({ repos, loose, opened }, items) {
  const roots = new Set(repos.map((r) => r.root));
  const single = new Set([...loose, ...opened]);
  const out = [];
  for (const [id, item] of (Array.isArray(items) ? items : []).entries()) {
    if (!Array.isArray(item)) continue;
    const [root, rel] = item;
    if (root === null) {
      if (single.has(rel)) out.push({ id, path: rel, root });
      continue;
    }
    if (!roots.has(root)) continue;
    try {
      out.push({ id, path: path.join(root, checkRel(rel)), root });
    } catch {} // not a path inside the repository
  }
  return out;
}

/** search(sessionId, query, items, cwd) -> { cancelled: true } (a newer query came) or { cancelled: false, files, total,
 *  matches, more }; see files-search-worker.mjs. `session(id, cwd)` gives (or resolves to) the record, `allowRule()` resolves to the predicate of
 *  the paths that may be looked at without a click. */
export function createChangesSearch({ session, allowRule, platform = process.platform }) {
  const scan = createContentSearch({ workerUrl: new URL("./files-search-worker.mjs", import.meta.url) });
  let latest = 0;
  const samePath = (a, b) => (platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  // macOS's own links: an agent names a loose file /tmp/x, its real path is /private/tmp/x
  const unlinked = (p) => (platform === "darwin" ? p.replace(/^\/(tmp|var|etc)(?=\/)/, "/private/$1") : p);

  async function search(sessionId, query, items, cwd = null) {
    const my = ++latest;
    const asked = searchItems(await session(sessionId, cwd), items);
    const allow = await allowRule();
    const realPath = (p) => localRealpath(p, { allow }).catch(() => null); // null: refused, unreadable or gone
    const roots = new Map(); // a repository's root -> the promise of its real path
    const rootOf = (root) => roots.get(root) ?? roots.set(root, realPath(root)).get(root);
    /** Whether the file at `p` (a real path) is the one listed: inside its repository, or at the very path recorded. */
    const isListed = async (p, { path: listed, root }) => (root === null ? samePath(p, unlinked(listed)) : isInside(p, await rootOf(root), platform));
    const real = new Array(asked.length).fill(null);
    let next = 0;
    const check = async () => {
      while (next < asked.length && my === latest) {
        const i = next++;
        const p = await realPath(asked[i].path);
        if (p && (await isListed(p, asked[i]))) real[i] = { id: asked[i].id, path: p };
      }
    };
    await Promise.all(Array.from({ length: MAX_CONCURRENT_CHECKS }, check));
    if (my !== latest) return { cancelled: true };
    return scan.search(query, real.filter(Boolean));
  }

  return { search, close: scan.close };
}
