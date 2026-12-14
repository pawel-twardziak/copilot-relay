// The search of the changes browser's filter field in the text of its files, as they are on disk: which of the asked
// files may be read (searchItems, and the automatic-check rule on every step of their paths: typing is not a click on
// one file, and the paths come from the agent's work), then the scan in files-search-worker.mjs.
import path from "node:path";
import { createContentSearch } from "./content-search.mjs";
import { localRealpath } from "./file-access.mjs";
import { checkRel } from "./repo-changes.mjs";

const MAX_CONCURRENT_CHECKS = 16;

/** The files of items ([root, rel]; root null: rel is a loose or an opened file's path) that the session's record
 *  { repos, loose, opened } holds: [{ id, path, same }], id the index in items. `same`: an opened file, which is read
 *  only while its path still leads to the file that was opened (the path recorded is a real one). */
export function searchItems({ repos, loose, opened }, items) {
  const roots = new Set(repos.map((r) => r.root));
  const isLoose = new Set(loose);
  const isOpened = new Set(opened);
  const out = [];
  for (const [id, item] of (Array.isArray(items) ? items : []).entries()) {
    if (!Array.isArray(item)) continue;
    const [root, rel] = item;
    if (root === null) {
      if (isLoose.has(rel)) out.push({ id, path: rel, same: false });
      else if (isOpened.has(rel)) out.push({ id, path: rel, same: true });
      continue;
    }
    if (!roots.has(root)) continue;
    try {
      out.push({ id, path: path.join(root, checkRel(rel)), same: false });
    } catch {} // not a path inside the repository
  }
  return out;
}

/** search(sessionId, query, items) -> { cancelled: true } (a newer query came) or { cancelled: false, files, total,
 *  matches }; see files-search-worker.mjs. `session(id)` gives the record, `allowRule()` resolves to the predicate of
 *  the paths that may be looked at without a click. */
export function createChangesSearch({ session, allowRule, platform = process.platform }) {
  const scan = createContentSearch({ workerUrl: new URL("./files-search-worker.mjs", import.meta.url) });
  let latest = 0;
  const samePath = (a, b) => (platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

  async function search(sessionId, query, items) {
    const my = ++latest;
    const asked = searchItems(session(sessionId), items);
    const allow = await allowRule();
    const real = new Array(asked.length).fill(null);
    let next = 0;
    const check = async () => {
      while (next < asked.length && my === latest) {
        const i = next++;
        const p = await localRealpath(asked[i].path, { allow }).catch(() => null); // refused, unreadable or gone
        if (p && (!asked[i].same || samePath(p, asked[i].path))) real[i] = { id: asked[i].id, path: p };
      }
    };
    await Promise.all(Array.from({ length: MAX_CONCURRENT_CHECKS }, check));
    if (my !== latest) return { cancelled: true };
    return scan.search(query, real.filter(Boolean));
  }

  return { search, close: scan.close };
}
