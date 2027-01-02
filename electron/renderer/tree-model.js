// The rows of the file tree: what TreeStore read, the open folders, git's states and the filter, as a flat list in
// drawing order. Pure (no DOM). A rel is a path in the session folder with "/".
// Loaded as a classic <script> after changes-model.js (sets globalThis.TreeModel) and via require() in tests.
"use strict";
(function () {
const Changes = globalThis.ChangesModel ?? require("./changes-model.js");

/** The folders above a file, from the top: "a/b/c.txt" -> ["a", "a/b"]. */
function parents(rel) {
  const parts = rel.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** The rels with every folder above each. */
function withParents(rels) {
  const out = new Set();
  for (const rel of rels) {
    out.add(rel);
    for (const p of parents(rel)) out.add(p);
  }
  return out;
}

/**
 * The rows to draw: { type: "dir" | "file", rel, name, depth, open, state, dirty, ignored, touched, link, outside }, and
 * { type: "note" | "error" | "more", rel (the folder's), depth, text }. open, touched: sets of rels. With a query: the
 * entries of every folder read whose path contains it, under the folders above them; `open` does not count then.
 */
function rows(tree, { open, touched, query }) {
  const { files, ignored } = tree.status;
  const dirty = withParents(Object.keys(files));
  const marked = withParents(touched);
  const grey = new Set(ignored);
  const filtering = query.trim() !== "";
  const join = (rel, name) => (rel === "" ? name : `${rel}/${name}`);

  /** The rows of the folder `rel`; `inGrey`: it lies in an ignored folder. */
  function below(rel, depth, inGrey) {
    const folder = tree.folders.get(rel);
    const say = (type, text) => ({ type, rel, depth, text });
    if (!folder) return [];
    if (!folder.entries) {
      if (filtering) return [];
      if (folder.reading) return [say("note", "Reading…")];
      return folder.error ? [say("error", folder.error)] : [];
    }
    if (!folder.entries.length) return filtering ? [] : [say("note", "Empty")];
    const out = [];
    let count = 0;
    for (const e of folder.entries) {
      const at = join(rel, e.name);
      const isGrey = inGrey || grey.has(at);
      const canOpen = e.kind === "dir" && !e.outside;
      const kids = canOpen && (filtering || open.has(at)) ? below(at, depth + 1, isGrey) : [];
      if (filtering && !kids.length && !Changes.pathMatches(at, query)) continue;
      if (count++ === folder.limit) {
        out.push(say("more", "Show more"));
        break;
      }
      const isDirty = dirty.has(at);
      out.push({
        type: e.kind,
        rel: at,
        name: e.name,
        depth,
        open: canOpen && (filtering ? kids.length > 0 : open.has(at)),
        state: e.kind === "file" ? (files[at]?.state ?? "") : "",
        dirty: isDirty,
        ignored: isGrey && !isDirty,
        touched: marked.has(at),
        link: e.link,
        outside: e.outside,
      });
      for (const k of kids) out.push(k);
    }
    return out;
  }
  return below("", 0, grey.has(""));
}

/** The rel of an absolute path below the session folder, as it is written or by its real path; null elsewhere. */
function relIn(tree, cwd, abs, platform) {
  const win = platform === "win32";
  const norm = (p) => (win ? p.replace(/\\/g, "/") : p);
  const cmp = (p) => (win ? p.toLowerCase() : p);
  const file = norm(abs);
  for (const dir of [cwd, tree.real]) {
    if (!dir) continue;
    const prefix = `${norm(dir).replace(/\/+$/, "")}/`;
    if (file.length > prefix.length && cmp(file).startsWith(cmp(prefix))) return file.slice(prefix.length);
  }
  return null;
}

/** Whether the tree has a place for the file `rel`: each folder on its way holds the next one. What was not read yet counts
 *  as holding it; a folder that cannot be read shows nothing. */
function lists(tree, rel, platform) {
  if (tree.network) return false;
  const cmp = (name) => (platform === "win32" ? name.toLowerCase() : name);
  for (const at of [...parents(rel), rel]) {
    const cut = at.lastIndexOf("/");
    const folder = tree.folders.get(at.slice(0, Math.max(cut, 0)));
    if (!folder?.entries) return !folder?.error;
    if (!folder.entries.some((e) => cmp(e.name) === cmp(at.slice(cut + 1)))) return false;
  }
  return true;
}

/** The rels of the files the agent edited: of the listed repositories' files, and those in no repository. */
function touchedRels(data, tree, cwd, platform) {
  const paths = (data?.repos ?? []).flatMap((r) => r.files.filter((f) => f.touched).map((f) => Changes.abs(r.root, f.path, platform)));
  return new Set([...paths, ...(data?.loose ?? [])].map((p) => relIn(tree, cwd, p, platform)).filter((rel) => rel != null));
}

const TreeModel = { rows, parents, relIn, lists, touchedRels };
globalThis.TreeModel = TreeModel;
if (typeof module !== "undefined") module.exports = TreeModel;
})();
