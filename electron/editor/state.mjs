// The state of the file editor: the text, the base it stands on and the open conflicts, all three in the undo history.
// A base is the disk's text that mine was last brought together with (file-edit.mjs): an undo that goes back to before
// a merge has to bring back the older one too, or the next save would take the disk's change for known and overwrite
// it. Bundled into the browser; needs no DOM.
import { history, invertedEffects, isolateHistory, redo, undo } from "@codemirror/commands";
import { EditorState, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import { lineDiff } from "../line-diff.mjs";

// A "\r" stays inside its line: CodeMirror's own reading of a string, as of a pasted one, ends a line at it.
const textOf = (string) => Text.of(string.split("\n"));
const baseOf = ({ id, text }) => ({ id, doc: textOf(text) });

/**
 * Conflict ranges after `changes`. Text typed at the start is in the range. At the end it is only while the range is
 * empty or its last line has no newline yet; after one it is the next line. doc: the text before the changes.
 */
function mapConflicts(conflicts, changes, doc) {
  let end = 0; // of the range before: an edit can bring two together, never make them overlap
  return conflicts.map(({ from, to, disk }) => {
    const grows = from === to || doc?.sliceString(to - 1, to) !== "\n";
    const start = Math.max(end, changes.mapPos(from, -1));
    end = Math.max(start, changes.mapPos(to, grows ? 1 : -1));
    return { from: start, to: end, disk };
  });
}

// Sets the parts of the stand it holds, { base?, conflicts?, endNewline? }, with positions in the text after its transaction. Only
// the history maps one, when it joins two steps, and there the older step's effect follows and wins.
const setStand = StateEffect.define({
  map: (value, changes) => (value.conflicts ? { ...value, conflicts: mapConflicts(value.conflicts, changes) } : value),
});

/**
 * What the text stands on: { base: { id, doc }, conflicts: [{ from, to, disk }], endNewline }; another object once it
 * changed. endNewline: does the merge that the conflicts are from end with a newline.
 */
export const standField = StateField.define({
  create: () => null, // createState sets the first one
  update(stand, tr) {
    let next = stand;
    if (tr.docChanged && stand.conflicts.length) next = { ...stand, conflicts: mapConflicts(stand.conflicts, tr.changes, tr.startState.doc) };
    for (const effect of tr.effects) if (effect.is(setStand)) next = { ...next, ...effect.value };
    return next;
  },
});

// Undo brings back the base only for a step that set one. For any other it is the base of now: a save in between
// moved it on, and what the step changed was mine alone.
const undoStand = invertedEffects.of((tr) => {
  const before = tr.startState.field(standField);
  const { conflicts } = before;
  const set = tr.effects.filter((effect) => effect.is(setStand));
  if (set.some((effect) => effect.value.base)) return [setStand.of(before)];
  return set.length || (tr.docChanged && conflicts.length) ? [setStand.of({ conflicts })] : [];
});

const setLock = StateEffect.define();
// While locked the user changes nothing. The filter stops typing and lets a handle's transactions through, which skip
// it. Those of the history skip it too: readOnly stops undo and redo, and `accepted` what undoing a selection ends in.
const lockField = StateField.define({
  create: () => false,
  update: (locked, tr) => tr.effects.reduce((value, effect) => (effect.is(setLock) ? effect.value : value), locked),
  provide: (field) => [EditorState.readOnly.from(field), EditorState.changeFilter.of((tr) => !tr.startState.field(field))],
});

/** What is left of transactions dispatched together, without the history's while locked; every target takes only these. */
export function accepted(transactions) {
  const refused = (tr) => tr.startState.field(lockField) && (tr.isUserEvent("undo") || tr.isUserEvent("redo"));
  const at = transactions.findIndex(refused);
  return at < 0 ? transactions : transactions.slice(0, at); // the later ones build on it
}

export function createState({ base, extensions = [] }) {
  const stand = { base: baseOf(base), conflicts: [], endNewline: true };
  return EditorState.create({
    doc: stand.base.doc,
    extensions: [history(), standField.init(() => stand), undoStand, lockField, extensions],
  });
}

/** dirty: the text is not the base's, or a conflict is open. disk: the disk's lines of a conflict, "" for none. */
export function facts(state) {
  const { base, conflicts } = state.field(standField);
  return { baseId: base.id, dirty: conflicts.length > 0 || !state.doc.eq(base.doc), conflicts };
}

/** The changes that turn doc into text, by lines, so that what did not change keeps its selection and scroll. */
function changesTo(doc, text) {
  const lines = text.split("\n");
  return lineDiff(doc.toJSON(), lines).map(({ fromA, toA, fromB, toB }) => {
    const added = lines.slice(fromB, toB);
    // With the newline before the lines, which the last line has too; only the first line has none.
    if (fromA > 0) return { from: doc.line(fromA).to, to: doc.line(toA).to, insert: added.length ? Text.of(["", ...added]) : "" };
    if (toA === doc.lines) return { from: 0, to: doc.length, insert: Text.of(added) };
    return { from: 0, to: doc.line(toA + 1).from, insert: added.length ? Text.of([...added, ""]) : "" };
  });
}

/**
 * The change that a choice for the conflict { from, to, disk } makes in doc, or null for none. "disk" puts the disk's
 * lines in place of mine, "both" puts them after mine. A doc without a newline at its end stays without one; where my
 * side at the end is empty, its end says nothing and endNewline decides.
 */
export function choiceChange(doc, { from, to, disk }, choice, endNewline = true) {
  if (choice === "mine" || (choice === "both" && disk === "")) return null;
  let start = choice === "both" ? to : from;
  const removed = doc.slice(start, to);
  const midLine = start > 0 && doc[start - 1] !== "\n"; // an edit, or no newline at the end, left no line start here
  const atLineStart = doc === "" || doc.endsWith("\n");
  const openEnd = to === doc.length && (!atLineStart || (from === to && !endNewline));

  let insert = disk;
  if (midLine && (disk !== "" || removed.endsWith("\n"))) insert = `\n${disk}`;
  if (openEnd && disk !== "") insert = insert.replace(/\n$/, "");
  else if (openEnd && start > 0 && !midLine) start--; // the lines go, and the line before them becomes the last one
  return insert === doc.slice(start, to) ? null : { from: start, to, insert };
}

/** What the app does with an editor. target: an EditorView, or { state, dispatch } with `state` the current one. */
export function handleOf(target) {
  const dispatch = (spec) => target.dispatch(target.state.update({ ...spec, filter: false }));
  const step = (spec) => dispatch({ ...spec, annotations: isolateHistory.of("full") });

  // One undo step: my text brought together with the disk, which is its base from now on.
  function rebase(text, base, conflicts = [], endNewline = true) {
    const { doc, selection } = target.state;
    const changes = target.state.changes(changesTo(doc, text));
    // Lines added above the first one leave a cursor at its start on it.
    const mapped = selection.map(changes, selection.main.head === 0 ? 1 : -1);
    step({ changes, selection: mapped, effects: setStand.of({ base: baseOf(base), conflicts, endNewline }) });
  }

  return {
    text: () => target.state.doc.toString(),
    facts: () => facts(target.state),
    baseText: () => target.state.field(standField).base.doc.toString(),

    /** The text was written. Not in the history: undo goes on past it, on this base. */
    applySaved: (base) => dispatch({ effects: setStand.of({ base: baseOf(base) }), annotations: Transaction.addToHistory.of(false) }),

    /** saved: the base of the merged text when it was also written. Undo skips it, to the base from before the merge. */
    applyMerged: (text, base, saved = null) => rebase(text, saved ?? base),

    /** pieces and endNewline: as createMerger gives them (merge-text.mjs). The text takes my side of each conflict. */
    applyConflicts(pieces, endNewline, base) {
      let text = "";
      const conflicts = [];
      for (const piece of pieces) {
        const from = text.length;
        text += piece.text ?? piece.mine;
        if (piece.text === undefined) conflicts.push({ from, to: text.length, disk: piece.disk });
      }
      if (!endNewline) text = text.replace(/\n$/, "");
      const inText = (at) => Math.min(at, text.length);
      const ranges = conflicts.map(({ from, to, disk }) => ({ from: inText(from), to: inText(to), disk }));
      rebase(text, base, ranges, endNewline);
    },

    /** My text as it is, on the disk now: the choice when a file could not be merged, and when both are the same. */
    keepMine: (base) => rebase(target.state.doc.toString(), base),
    /** The disk's text in place of mine. */
    takeDisk: (base) => rebase(base.text, base),

    /** choice: "mine", "disk" or "both" for the conflict at this index of facts().conflicts. */
    choose(index, choice) {
      const { conflicts, endNewline } = target.state.field(standField);
      const conflict = conflicts[index];
      if (!conflict) return;
      const change = choiceChange(target.state.doc.toString(), conflict, choice, endNewline);
      const changes = target.state.changes(change ? { ...change, insert: textOf(change.insert) } : []);
      // What the choice adds is in no other conflict, also in one that touches this one.
      const moved = ({ from, to, disk }, side) => ({ from: changes.mapPos(from, side), to: changes.mapPos(to, side), disk });
      const left = [...conflicts.slice(0, index).map((c) => moved(c, -1)), ...conflicts.slice(index + 1).map((c) => moved(c, 1))];
      step({ changes, effects: setStand.of({ conflicts: left }) });
    },

    /** While locked the user can read and select, and change nothing. */
    setLocked: (locked) => dispatch({ effects: setLock.of(locked) }),

    // false when there is nothing to undo or redo, or the editor is locked
    undo: () => undo(target),
    redo: () => redo(target),
  };
}
