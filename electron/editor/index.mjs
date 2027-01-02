// The file editor on the page: the bundle's entry, whose exports are the global FileEditor (scripts/build-editor.mjs).
// A thin view over the state of state.mjs.
import { defaultKeymap, historyKeymap, indentWithTab, redoSelection, undoSelection } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Decoration, EditorView, highlightActiveLine, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { unified } from "../line-diff.mjs";
import { indentOf, languageOf } from "./languages.mjs";
import { accepted, createState, handleOf, standField } from "./state.mjs";

// The sizes of the preview's source (.fp-code in style.css), scaled by the font and not by `zoom`, under which the
// editor would measure wrong.
const scaled = (px) => `calc(${px}px * var(--fp-scale, 1))`;
const theme = EditorView.theme(
  {
    "&": { height: "100%", minHeight: 0, color: "#c9d1d9", backgroundColor: "var(--bg)", fontSize: scaled(12.5) },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", lineHeight: scaled(18) },
    ".cm-content": { padding: 0, caretColor: "var(--text)" },
    ".cm-gutters": { color: "var(--muted)", backgroundColor: "var(--panel)", borderRight: "1px solid var(--border)" },
    ".cm-activeLine": { backgroundColor: "rgba(110, 118, 129, .12)" },
    ".cm-conflict-mine": { backgroundColor: "rgba(210, 153, 34, .18)" },
    ".cm-panels": { color: "var(--text)", backgroundColor: "var(--panel)" },
    ".cm-panels-top": { borderBottom: "1px solid var(--border)" },
    ".cm-searchMatch": { backgroundColor: "var(--find-match)" },
    ".cm-searchMatch-selected": { backgroundColor: "var(--find-current)", color: "#0d1117" },
  },
  { dark: true },
);

// The colours of highlight.js' github-dark, which the preview uses.
const colours = HighlightStyle.define([
  { tag: [tags.keyword, tags.typeName, tags.self], color: "#ff7b72" },
  { tag: [tags.className, tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#d2a8ff" },
  { tag: [tags.literal, tags.atom, tags.bool, tags.null, tags.number, tags.operator, tags.propertyName, tags.attributeName, tags.meta], color: "#79c0ff" },
  { tag: [tags.string, tags.regexp], color: "#a5d6ff" },
  { tag: [tags.standard(tags.variableName), tags.labelName], color: "#ffa657" },
  { tag: [tags.comment, tags.monospace], color: "#8b949e" },
  { tag: [tags.tagName, tags.quote], color: "#7ee787" },
  { tag: tags.heading, color: "#1f6feb", fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "bold" },
]);

// Without undoing a selection (Mod-u, Alt-u): with no selection left it undoes the text.
const undoKeymap = historyKeymap.filter(({ run }) => run !== undoSelection && run !== redoSelection);

const MY_LINE = Decoration.line({ class: "cm-conflict-mine" });
const conflictLines = EditorView.decorations.compute([standField], (state) => {
  const lines = [];
  for (const { from, to } of state.field(standField).conflicts) {
    for (let at = from; at < to; ) {
      const line = state.doc.lineAt(at);
      lines.push(MY_LINE.range(line.from));
      at = line.to + 1;
    }
  }
  return Decoration.set(lines);
});

/**
 * An editor of the file `name`, standing on `base` ({ id, text } as files:edit gives it); its `dom` is for the caller
 * to put on the page. onChange() comes after every change of the text, the base or the conflicts; onSave() is Ctrl/Cmd+S.
 */
export function create({ name, base, onChange, onSave }) {
  let keptScroll = null;
  let seenScroll = null; // of the last scroll event: a hidden editor reads 0
  let shownAt = null; // where the last showConflict put the cursor

  const onUpdate = EditorView.updateListener.of((update) => {
    if (keptScroll) keptScroll = keptScroll.map(update.changes);
    if (seenScroll) seenScroll = seenScroll.map(update.changes);
    if (update.docChanged || update.startState.field(standField) !== update.state.field(standField)) onChange();
  });
  const save = () => {
    onSave();
    return true;
  };
  const extensions = [
    lineNumbers(),
    highlightActiveLine(),
    // Also needed for a "\r" in a line: shown as itself it would be read back from the page as a line end.
    highlightSpecialChars(),
    bracketMatching(),
    search({ top: true }),
    keymap.of([{ key: "Mod-s", scope: "editor search-panel", run: save }, ...searchKeymap, ...undoKeymap, indentWithTab, ...defaultKeymap]),
    languageOf(name) ?? [],
    indentUnit.of(indentOf(name, base.text)),
    syntaxHighlighting(colours),
    theme,
    conflictLines,
    EditorView.contentAttributes.of({ "aria-label": name }),
    onUpdate,
  ];
  const view = new EditorView({
    state: createState({ base, extensions }),
    dispatchTransactions: (transactions, target) => target.update(accepted(transactions)),
  });
  view.scrollDOM.addEventListener("scroll", () => (seenScroll = view.scrollSnapshot()), { passive: true });
  const handle = handleOf(view);

  return {
    ...handle,
    dom: view.dom,
    focus: () => view.focus(),
    openSearch: () => openSearchPanel(view),

    /** Puts the cursor at the next (1) or previous (-1) conflict from it, around the ends, and scrolls there. */
    showConflict(step) {
      const { conflicts } = handle.facts();
      if (!conflicts.length) return;
      const { head } = view.state.selection.main;
      // A cursor that merely happens to be at the start of a conflict has not been shown it.
      const past = ({ from }) => (step > 0 ? from > head : from < head) || (from === head && head !== shownAt);
      const next = step > 0 ? (conflicts.find(past) ?? conflicts[0]) : (conflicts.findLast(past) ?? conflicts.at(-1));
      shownAt = next.from;
      view.dispatch({ selection: { anchor: next.from }, effects: EditorView.scrollIntoView(next.from, { y: "center" }) });
    },

    /** Puts the cursor at the start of a line, counted from 1, and scrolls it to `y` ("start", "center") of the view. */
    showLine(number, y = "center") {
      const { from } = view.state.doc.line(Math.min(Math.max(number, 1), view.state.doc.lines));
      view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y, yMargin: 0 }) });
    },

    /** For a change of the text size or of the room from outside. */
    measure: () => view.requestMeasure(),

    /** Around taking `dom` off the page, which loses its scroll position; the text may change in between. The page may
     *  have hidden it before. */
    keepScroll() {
      keptScroll = view.dom.checkVisibility() ? view.scrollSnapshot() : seenScroll;
    },
    restoreScroll() {
      if (keptScroll) view.dispatch({ effects: keptScroll });
      keptScroll = null;
    },

    destroy: () => view.destroy(),
  };
}

/** Unified diff text from my text to the disk's, for the choice about a file that could not be merged. */
export const diffText = (mine, disk) => unified(mine.split("\n"), disk.split("\n"));
