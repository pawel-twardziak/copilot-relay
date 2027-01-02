// The file tree's nodes, from the rows of TreeModel.rows, built with the app's element helper h. What a row does and
// which one is selected come from file-preview.js.
// Loaded as a classic <script> before file-preview.js and via require() in tests.
"use strict";
(function () {

/**
 * selRel: the selected file's rel (null: none here); weakRel: the file's that is selected in another section.
 * unsaved(rel): has the file unsaved changes in the editor.
 * on: { toggle(rel) of a folder, select(rel) of a file, more(rel) of a folder with more entries }.
 */
function render(rows, { h, selRel, weakRel, unsaved = () => false, on }) {
  const mark = (text, cls, title) => h("span", { class: cls, title }, text);
  return rows.map((r) => {
    const style = `--depth:${r.depth}`;
    if (r.type === "more") return h("div", { class: "fp-tree-more", role: "button", tabindex: "0", "data-focus": `more:${r.rel}`, style, onclick: () => on.more(r.rel) }, r.text);
    if (r.type === "note" || r.type === "error") return h("div", { class: `fp-tree-note${r.type === "error" ? " err" : ""}`, style }, r.text);
    const dir = r.type === "dir";
    const closed = dir && r.outside; // never opened: it leads out of the session folder
    const cls = ["fp-tree-row", dir && "dir", r.dirty && "dirty", r.ignored && "ignored", r.rel === selRel ? "active" : r.rel === weakRel && "current"];
    return h(
      "div",
      {
        class: cls.filter(Boolean).join(" "),
        "data-rel": r.rel,
        style,
        title: closed ? "Leads outside the session folder" : r.rel,
        onclick: closed ? null : () => (dir ? on.toggle(r.rel) : on.select(r.rel)),
      },
      h("span", { class: "fp-arrow" }, dir && !closed && (r.open ? "▾" : "▸")),
      h("span", { class: "fp-tree-name" }, r.name),
      r.link && mark("↗", "fp-tree-mark", "A link"),
      !dir && unsaved(r.rel) && mark("✎", "fp-tree-mark", "Unsaved changes"),
      r.touched && mark("●", "fp-tree-mark", dir ? "Holds a file edited by the agent" : "Edited by the agent"),
      dir ? r.dirty && mark("•", "fp-tree-state", "Holds uncommitted changes") : r.state && mark(r.state, "fp-tree-state", "Uncommitted"),
    );
  });
}

const TreeList = { render };
globalThis.TreeList = TreeList;
if (typeof module !== "undefined") module.exports = TreeList;
})();
