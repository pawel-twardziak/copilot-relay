// The Git changes and Other files sections of the file browser's list (DOM): one collapsible group per repository or the
// empty state; the files outside the session folder; the search hits.
// Loaded as a classic <script> before file-preview.js, which holds the state and calls ChangesList.
"use strict";
(function () {

/** A file's row; `mark` (" active", " current" or "") its selection, `arrow` (a file with commits) "▸" or "▾", else its
 *  place stays empty so the names line up. `tail` goes after the path (an opened file's button). */
function fileRow(h, { mark, title, select, flags, dir, name, state, arrow = "", unfold = null, tail = null }) {
  return h(
    "div",
    { class: `fp-row${mark}`, title, onclick: select },
    h("span", { class: "fp-arrow", onclick: unfold }, arrow),
    h("span", { class: "fp-state" }, state),
    h("span", { class: "fp-flags" }, flags),
    // the folder part gives way first, cut at its start (see .fp-dir), so the name stays readable
    h("span", { class: "fp-row-path" }, dir && h("span", { class: "fp-dir" }, h("span", {}, dir)), h("span", { class: "fp-file" }, name)),
    tail,
  );
}
const flagOf = (h) => (text, title) => h("span", { class: "fp-flag", title }, text);
const UNSAVED = ["✎", "Unsaved changes"];

/**
 * Git changes: the nodes for data { repos, quiet, error }, built with the app's element helper h. `sel` ({ key, version }
 * or null, key a ChangesModel.key, version "uncommitted" or a commit's sha) marks the selected row, `weakKey` the row of the file that
 * is selected in another section, `isShut(root)` tells a folded group, `isUnfolded(key)` a file that shows its commits,
 * and `commitsOf(key)` gives them: undefined or "loading" while they are read, { error }, or
 * [{ sha, subject, author, date }]. `unsaved(absPath)` tells a file with unsaved changes in the editor (the
 * path with "/" on Windows too). `filtering`: data holds only what the filter field left: every group is open, and no
 * empty state shows. `error` (git could not tell the session folder's own repository) shows above the groups.
 * on: { select(key), commit(key, sha), unfold(key), toggle(root) }.
 */
function render(data, { h, sel, weakKey = null, isShut, isUnfolded, commitsOf, unsaved = () => false, filtering = false, on }) {
  const flag = flagOf(h);
  const note = (text, cls = "") => h("div", { class: `fp-note${cls}` }, text);

  /** The commits under an unfolded file, newest first, or a note while they are read, when they failed or are none. */
  function commitRows(key) {
    const value = commitsOf(key);
    let body;
    if (value === undefined || value === "loading") body = note("Reading…");
    else if (!Array.isArray(value)) body = note(value.error, " err");
    else if (!value.length) body = note("No commits.");
    else {
      body = value.map((c) => {
        const { label, title } = ChangesModel.commitLabel(c);
        const active = sel?.key === key && sel.version === c.sha ? " active" : "";
        return h("div", { class: `fp-commit${active}`, title, onclick: () => on.commit(key, c.sha) }, label);
      });
    }
    return h("div", { class: "fp-commits" }, body);
  }

  /** A collapsible group; `outside` marks a repository that is not in the session folder. */
  function group(root, name, title, outside, body) {
    const shut = !filtering && isShut(root);
    return h(
      "div",
      { class: "fp-group" },
      h(
        "div",
        { class: "fp-group-head", title, onclick: filtering ? null : () => on.toggle(root) },
        !filtering && h("span", { class: "fp-fold" }, shut ? "▸" : "▾"),
        h("span", { class: "fp-group-name" }, name),
        outside && h("span", { class: "fp-group-place" }, "outside the session folder"),
      ),
      !shut && body,
    );
  }

  function repoGroup(r) {
    const body = [];
    if (r.error) body.push(note(r.error, " err"));
    else {
      if (r.note) body.push(note(r.note));
      for (const f of r.files) {
        const { dir, name } = ChangesModel.splitName(f.path);
        const flags = [
          unsaved(ChangesModel.abs(r.root, f.path)) && flag(...UNSAVED),
          f.touched && flag("●", "Edited by the agent"),
          f.dirtyAtStart && flag("⏱", "Changed before the session"),
          f.committed && !f.uncommitted && flag("✓", "Committed, no uncommitted change now"),
        ];
        const key = ChangesModel.key(r.root, f.path);
        const open = f.committed && isUnfolded(key);
        const mark = sel?.key !== key ? (weakKey === key ? " current" : "") : sel.version === "uncommitted" ? " active" : " current";
        const unfold = (e) => {
          e.stopPropagation(); // the fold changes, the selection does not
          on.unfold(key);
        };
        body.push(fileRow(h, { mark, title: f.path, select: () => on.select(key), flags, dir, name, state: f.state, arrow: f.committed ? (open ? "▾" : "▸") : "", unfold: f.committed ? unfold : null }));
        if (open) body.push(commitRows(key));
      }
      if (!r.files.length && !r.note) body.push(note("No changes."));
      if (r.truncated) body.push(note("Only the first 2000 files are shown."));
    }
    const since = r.at ? `\nSince ${new Date(r.at).toLocaleString("en-GB")}` : "";
    // the session folder's own repository is recorded at the first tool call, one inside it at the first edit there
    const first = r.place === "inside" ? "edit here" : "tool call";
    const tracking = r.unrecorded ? `\nTracking starts with the agent's first ${first}.` : "";
    return group(r.root, r.name, r.root + since + tracking, r.place === "outside", body);
  }

  if (!data) return [];
  const groups = data.repos.map(repoGroup);
  if (data.error) {
    if (groups.length || !filtering) groups.unshift(note(data.error, " err"));
  } else if (!groups.length && !filtering) {
    const empty = data.quiet ? "No changes in the repositories of the session folder." : "No git repository in the session folder.";
    groups.push(h("div", { class: "fp-empty" }, empty));
  }
  return groups;
}

/** Other files: rows [{ path, dir, name, agent, edit }]; `selKey`, `weakKey` and `unsaved` as above, key(null, path) a
 *  row's. A file the agent edited has its mark, an opened one the button that takes it off, one listed only for its
 *  unsaved changes (`edit`) neither. on: { select(key), forget(path) }. */
function renderOther(rows, { h, selKey, weakKey, unsaved = () => false, on }) {
  const flag = flagOf(h);
  return rows.map(({ path, dir, name, agent, edit }) => {
    const key = ChangesModel.key(null, path);
    const forget = (e) => {
      e.stopPropagation(); // the row is not selected
      on.forget(path);
    };
    return fileRow(h, {
      mark: selKey === key ? " active" : weakKey === key ? " current" : "",
      title: path,
      select: () => on.select(key),
      flags: [unsaved(path) && flag(...UNSAVED), agent && flag("●", "Edited by the agent")],
      dir,
      name,
      state: "",
      tail: !agent && !edit && h("button", { class: "fp-forget", title: "Remove from the list", "data-focus": `forget:${path}`, onclick: forget }, "✕"),
    });
  });
}

/**
 * The "In files" section below the filtered list: what the filter's text was found in. state: null while searching,
 * { error }, or { result: { files: [{ key, path, count, hits: [{ k, line, snippet }] }], total, matches } } with the
 * first files of `total`. null with nothing found. on.hit(key, hit) opens a file at a hit (null: at the first match).
 */
function renderHits(state, { h, on }) {
  const section = (...kids) => h("div", { class: "fp-hits" }, ...kids);
  const note = (text) => h("div", { class: "content-note" }, text);
  if (!state) return section(note("Searching files…"));
  if (state.error) return section(note(`File search failed: ${state.error}`));
  const { files, total, matches, more } = state.result;
  if (!files.length) return null;
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  // Enter and Space reach these through the browser's own key handler (file-preview.js), which clicks them
  // `id` names what a link stands for: the focus follows it through a redraw
  const link = (cls, id, title, onclick, ...kids) => h("div", { class: cls, role: "button", tabindex: "0", "data-focus": JSON.stringify(id), title, onclick }, ...kids);
  const rows = files.map(({ key, path, title, count: n, more: capped, hits }) => {
    const first = () => on.hit(key, null);
    const of = [key.section, key.key];
    return h(
      "div",
      { class: "content-session" },
      link("content-title", of, title, first, h("span", { class: "name" }, path), h("span", { class: "count" }, n + (capped ? "+" : ""))),
      hits.map((hit) =>
        link("content-hit", [...of, hit.line, hit.k], null, () => on.hit(key, { ...hit, count: n }), h("span", { class: "fp-hit-line" }, String(hit.line)), hit.snippet.before, h("mark", {}, hit.snippet.match), hit.snippet.after),
      ),
      n > hits.length && link("content-more", [...of, "more"], null, first, `+${n - hits.length} ${capped ? "or more" : "more"}`),
    );
  });
  return section(
    h("div", { class: "fp-hits-title" }, `In files (${more ? `${matches}+ matches` : count(matches, "match", "matches")} in ${count(total, "file", "files")})`),
    rows,
    total > files.length && note(`Only the first ${files.length} files are shown.`),
  );
}

const ChangesList = { render, renderOther, renderHits };
globalThis.ChangesList = ChangesList;
if (typeof module !== "undefined") module.exports = ChangesList;
})();
