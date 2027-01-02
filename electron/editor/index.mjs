// The file editor on the page: the bundle's entry, whose exports are the global FileEditor (scripts/build-editor.mjs).
// A thin view over the state of state.mjs.
import { defaultKeymap, historyKeymap, indentWithTab, redoSelection, undoSelection } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { EditorView, highlightActiveLine, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { unified } from "../line-diff.mjs";
import { blockHeight, conflictBlocks } from "./conflicts.mjs";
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
  // The focus goes back into the text, the cursor to the place of the choice: the next conflict is one step from there. It
  // goes there first, so that an undo of the choice leads to it too.
  const choose = (index, choice) => {
    view.dispatch({ selection: { anchor: handle.facts().conflicts[index].from } });
    shownAt = null;
    handle.choose(index, choice);
    view.focus();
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
    conflictBlocks(choose),
    EditorView.contentAttributes.of({ "aria-label": name }),
    onUpdate,
  ];
  const view = new EditorView({
    state: createState({ base, extensions }),
    dispatchTransactions: (transactions, target) => target.update(accepted(transactions)),
  });
  view.scrollDOM.addEventListener("scroll", () => (seenScroll = view.scrollSnapshot()), { passive: true });
  const handle = handleOf(view);
  // After the editor's own listener: a shortcut from a conflict's button may have taken the button away. The focus goes
  // into the text, unless the search has it now.
  view.contentDOM.addEventListener("keydown", (e) => {
    const onBlock = e.target !== view.contentDOM && [e.target, document.body].includes(document.activeElement);
    if (onBlock && e.defaultPrevented) view.focus();
  });

  return {
    ...handle,
    dom: view.dom,
    focus: () => view.focus(),
    openSearch: () => openSearchPanel(view),

    /** Puts the cursor at the next (1) or previous (-1) conflict from it, around the ends, or at the first (0), and
     *  scrolls its block into view; off the page for the next restoreScroll. */
    showConflict(step) {
      const { conflicts } = handle.facts();
      if (!conflicts.length) return;
      const { head } = view.state.selection.main;
      // A cursor that merely happens to be at the start of a conflict has not been shown it.
      const past = ({ from }) => (step > 0 ? from > head : from < head) || (from === head && head !== shownAt);
      const other = step > 0 ? (conflicts.find(past) ?? conflicts[0]) : (conflicts.findLast(past) ?? conflicts.at(-1));
      const next = step === 0 ? conflicts[0] : other;
      shownAt = next.from;
      const yMargin = blockHeight(view, conflicts.indexOf(next)) + 2 * view.defaultLineHeight;
      const scroll = EditorView.scrollIntoView(next.from, { y: "start", yMargin });
      if (keptScroll) keptScroll = scroll;
      view.dispatch({ selection: { anchor: next.from }, effects: scroll });
    },
    /** Puts the focus on the first button of the conflict at the cursor, where showConflict led. */
    focusConflict() {
      const { head } = view.state.selection.main;
      const index = handle.facts().conflicts.findIndex(({ from }) => from === head);
      view.contentDOM.querySelector(`.cm-conflict[data-index="${index}"] button`)?.focus({ preventScroll: true });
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
