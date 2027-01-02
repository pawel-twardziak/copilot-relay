// Pure list model of the changes browser: keys, the selection kept across lists, the view for a kind of row, a
// file's commit labels, the opened files the list shows and their labels, path location and joining, the split's
// stored preferences (no DOM).
// Loaded as a classic <script> (sets globalThis.ChangesModel) and via require() in tests.
"use strict";
(function () {
const State = globalThis.UiState ?? require("./ui-state.js");

/** A file's key in the list: root null for a loose file (rel is then its absolute path). */
const key = (root, rel) => JSON.stringify([root, rel]);

/** The view for a kind of row: "change" the stored view, "commit" the stored view but the diff for "file", "nodiff" (no
 *  diff exists) the file, "hit" (a search hit, a place in the file) the file, beside the diff for "both". */
function viewFor(prefView, kind) {
  if (kind === "hit") return prefView === "both" ? "both" : "file";
  if (kind === "nodiff") return "file";
  if (kind === "commit" && prefView === "file") return "diff";
  return prefView;
}

/** Equal paths: equal text; on win32 without case and with "/" equal to "\". */
function samePath(a, b, platform) {
  if (platform !== "win32") return a === b;
  const n = (p) => String(p).replace(/\\/g, "/").toLowerCase();
  return n(a) === n(b);
}

/** The opened paths (newest first) the changes list does not hold, the first `limit`. */
function openedShown(data, platform, limit = 20) {
  const out = [];
  for (const p of data?.opened ?? []) {
    const at = locate(data, p, platform);
    const inRepo = at && (data.repos.find((r) => r.root === at.root)?.files ?? []).some((f) => f.path === at.rel);
    if (inRepo || (data.loose ?? []).some((l) => samePath(l, p, platform))) continue;
    out.push(p);
    if (out.length >= limit) break;
  }
  return out;
}

/** Does path contain the filter's text (no case; "/" and "\\" are the same)? An empty filter matches all. */
function pathMatches(path, query) {
  const n = (s) => String(s ?? "").replace(/\\/g, "/").toLowerCase();
  return n(path).includes(n(query).trim());
}

/** data with only the repository and loose files whose path matches the filter, without the repositories that have none;
 *  data itself for an empty filter. The opened files stay: their filter is on the label the list shows. */
function filterData(data, query) {
  if (!data || !query.trim()) return data;
  const repos = data.repos.map((r) => ({ ...r, files: r.files.filter((f) => pathMatches(f.path, query)) })).filter((r) => r.files.length);
  return { ...data, repos, loose: data.loose.filter((p) => pathMatches(p, query)) };
}

/** An opened file's label: relative to cwd when inside it, else absolute; dir ends with its separator. */
function openedLabel(abs, cwd, platform) {
  const win = platform === "win32";
  const sep = win ? "\\" : "/";
  const norm = (p) => (win ? p.replace(/\\/g, "/").toLowerCase() : p);
  let shown = abs;
  if (cwd) {
    const root = norm(cwd).replace(/\/+$/, "");
    if (norm(abs).startsWith(root + "/") && abs.length > root.length + 1) shown = abs.slice(root.length + 1);
  }
  const i = shown.lastIndexOf(sep);
  return { dir: shown.slice(0, i + 1), name: shown.slice(i + 1) };
}

/** A commit's list text: "<sha7> <subject>" and the tooltip "<author> · <date>". */
function commitLabel(c) {
  return { label: `${c.sha.slice(0, 7)} ${c.subject}`, title: `${c.author} · ${c.date}` };
}

/** The selected version when `commits` still holds it, else "uncommitted". */
function keepVersion(version, commits) {
  return version !== "uncommitted" && (commits ?? []).some((c) => c.sha === version) ? version : "uncommitted";
}

/** The previous key when it is still listed (a changed file, a loose file or a shown opened file); a file that moved
 *  between the changes list and the opened files is followed to its new row; else the first repository file, else the
 *  first loose file, else the first shown opened file, else null. */
function pick(data, prevKey, platform) {
  const repos = data?.repos ?? [];
  const loose = data?.loose ?? [];
  const opened = openedShown(data, platform);
  if (prevKey != null) {
    for (const r of repos) for (const f of r.files ?? []) if (key(r.root, f.path) === prevKey) return prevKey;
    for (const p of loose) if (key(null, p) === prevKey) return prevKey;
    for (const p of opened) if (key(null, p) === prevKey) return prevKey;
    // the file moved between the changes list and the opened files: follow it
    let prev = null;
    try {
      prev = JSON.parse(prevKey);
    } catch {}
    if (Array.isArray(prev) && typeof prev[1] === "string") {
      if (prev[0] === null) {
        const at = locate(data, prev[1], platform);
        if (at && (repos.find((r) => r.root === at.root)?.files ?? []).some((f) => f.path === at.rel)) return key(at.root, at.rel);
      } else {
        const path = abs(prev[0], prev[1], platform);
        const p = opened.find((o) => samePath(o, path, platform));
        if (p !== undefined) return key(null, p);
      }
    }
  }
  for (const r of repos) if (r.files?.length) return key(r.root, r.files[0].path);
  if (loose.length) return key(null, loose[0]);
  return opened.length ? key(null, opened[0]) : null;
}

/** The rows of Other files: the opened files outside the session folder (newest first, the first `limit`), then the
 *  files the agent edited there in no repository: [{ path, agent }]. inside(abs): whether the folder holds it. Before them
 *  the `unsaved` paths (of edits that Files does not list) that are neither among them nor in Git changes:
 *  { path, agent: false, edit: true }. */
function otherRows(data, inside, { limit = 20, unsaved = [], platform } = {}) {
  if (!data) return [];
  const opened = (data.opened ?? []).filter((p) => !inside(p)).slice(0, limit);
  const agent = (data.loose ?? []).filter((p) => !inside(p) && !opened.includes(p));
  const isListed = (path) =>
    [...opened, ...agent].some((p) => samePath(p, path, platform)) ||
    (data.repos ?? []).some((r) => r.files.some((f) => samePath(abs(r.root, f.path, platform), path, platform)));
  return [
    ...unsaved.filter((path) => !isListed(path)).map((path) => ({ path, agent: false, edit: true })),
    ...opened.map((path) => ({ path, agent: false })),
    ...agent.map((path) => ({ path, agent: true })),
  ];
}

/** { root, rel } of a key (root null: rel is an absolute path); null for what is not a key. */
function parseKey(text) {
  try {
    const at = JSON.parse(text);
    if (Array.isArray(at) && (at[0] === null || typeof at[0] === "string") && typeof at[1] === "string") return { root: at[0], rel: at[1] };
  } catch {}
  return null;
}

/** A stored selection with its section ("files" | "git" | "other"), which earlier versions did not store. */
function migrateSel(raw, inside) {
  if (!raw || raw.section) return raw ?? null;
  const at = parseKey(raw.key);
  if (!at) return null;
  return { section: at.root != null ? "git" : inside(at.rel) ? "files" : "other", key: raw.key, version: raw.version };
}

/** The selection after a new list: a Git changes row that is gone goes on as the file's row in Files or Other files;
 *  null when the file has none. A row of Files stays also when its file is gone. `unsaved`: as for otherRows. */
function pickSel(data, prev, { inside, platform, unsaved }) {
  if (!prev || prev.section === "files") return prev ?? null;
  const other = (path) => otherRows(data, inside, { unsaved, platform }).find((o) => samePath(o.path, path, platform));
  const at = parseKey(prev.key);
  if (!at) return null;
  if (prev.section === "other") return other(at.rel) ? prev : null;
  if ((data?.repos ?? []).some((r) => r.root === at.root && r.files.some((f) => f.path === at.rel))) return prev;
  const path = abs(at.root, at.rel, platform);
  if (inside(path)) return { section: "files", key: key(null, path), version: "uncommitted" };
  const row = other(path);
  return row ? { section: "other", key: key(null, row.path), version: "uncommitted" } : null;
}

/** "electron/main.mjs" -> { dir: "electron/", name: "main.mjs" }. */
function splitName(rel) {
  const i = rel.lastIndexOf("/");
  return { dir: rel.slice(0, i + 1), name: rel.slice(i + 1) };
}

/** The repository of data that contains the absolute path (the longest root wins), with rel in forward slashes; else null. */
function locate(data, abs, platform) {
  const win = platform === "win32";
  const norm = (p) => (win ? p.replace(/\\/g, "/") : p);
  const cmp = (p) => (win ? p.toLowerCase() : p);
  const path = norm(String(abs ?? ""));
  let best = null;
  for (const r of data?.repos ?? []) {
    const root = norm(r.root).replace(/\/+$/, "");
    if (cmp(path).startsWith(cmp(root) + "/") && path.length > root.length + 1 && (!best || root.length > best.len)) {
      best = { root: r.root, rel: path.slice(root.length + 1), len: root.length };
    }
  }
  if (!best) return null;
  let rel = best.rel;
  if (win) {
    // the spelling the list holds, so key(root, rel) matches the list's key
    const files = data.repos.find((r) => r.root === best.root)?.files ?? [];
    const listed = files.find((f) => f.path.toLowerCase() === rel.toLowerCase());
    if (listed) rel = listed.path;
  }
  return { root: best.root, rel };
}

/** A listed file's absolute path: root + rel (forward slashes) with the platform's separator; a loose file's path (root null) as is. */
function abs(root, rel, platform) {
  if (root == null) return rel;
  const p = `${root.replace(/[\\/]+$/, "")}/${rel}`;
  return platform === "win32" ? p.replace(/\//g, "\\") : p;
}

/** The diff pane's share of the split: a finite number clamped to 0.2–0.8, anything else 0.5. */
const clampRatio = (value) => (typeof value === "number" && Number.isFinite(value) ? Math.min(0.8, Math.max(0.2, value)) : 0.5);

/** The stored view, split and text size (localStorage text): { view, ratio, scale }; an old { showFile: true } is "both". */
function parsePrefs(text) {
  let raw = null;
  try {
    raw = JSON.parse(text ?? "null");
  } catch {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) raw = {};
  const view = ["diff", "file", "both"].includes(raw.view) ? raw.view : raw.showFile === true ? "both" : "diff";
  return { view, ratio: clampRatio(raw.ratio), scale: State.readScale(raw.scale) };
}

/** The neighbour of `current` in `keys` (dir 1 = next, -1 = previous); null at the ends. A `current` that is null or
 *  not in `keys` steps forward to the first key and backward to nothing. */
function step(keys, current, dir) {
  const i = current === null ? -1 : keys.indexOf(current);
  if (i < 0) return dir === 1 ? keys[0] ?? null : null;
  return keys[i + dir] ?? null;
}

const ChangesModel = { step, key, parseKey, otherRows, migrateSel, pickSel, pick, viewFor, samePath, openedShown, pathMatches, filterData, openedLabel, commitLabel, keepVersion, splitName, locate, abs, clampRatio, parsePrefs };
globalThis.ChangesModel = ChangesModel;
if (typeof module !== "undefined") module.exports = ChangesModel;
})();
