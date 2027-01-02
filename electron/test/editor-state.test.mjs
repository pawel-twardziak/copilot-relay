// Tests for the editor's state (electron/editor/state.mjs) without a DOM: the base in the undo history, the merge as
// changes, the conflicts and their choices; and for the languages of electron/editor/languages.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isolateHistory, redoSelection, undoSelection } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { indentOf, languageOf } from "../editor/languages.mjs";
import { accepted, choiceChange, createState, handleOf } from "../editor/state.mjs";

/** An editor on base b0; type() is an undo step of its own, typeOn() goes on with the step before it. */
function edit(text) {
  let state = createState({ base: { id: "b0", text } });
  const target = {
    get state() {
      return state;
    },
    dispatch(tr) {
      for (const taken of accepted([tr])) state = taken.state; // as the view does
    },
  };
  const change = (spec) => target.dispatch(state.update({ userEvent: "input.type", ...spec }));
  return {
    ...handleOf(target),
    target,
    type: (from, insert, to = from) => change({ changes: { from, to, insert }, annotations: isolateHistory.of("full") }),
    typeOn: (from, insert, to = from) => change({ changes: { from, to, insert } }),
    select: (anchor, head = anchor) => target.dispatch(state.update({ selection: { anchor, head } })),
  };
}

const base = (id, text) => ({ id, text });
const stand = (h) => [h.text(), h.facts().baseId, h.facts().dirty];
const ranges = (h) => h.facts().conflicts.map(({ from, to }) => [from, to]);
// what each conflict holds of my text
const mine = (h) => h.facts().conflicts.map(({ from, to }) => h.text().slice(from, to));

test("a new editor stands on its base, clean; typing makes it dirty, typing back clean", () => {
  const h = edit("a\n");
  assert.deepEqual(h.facts(), { baseId: "b0", dirty: false, conflicts: [] });
  h.type(1, "x");
  assert.deepEqual(stand(h), ["ax\n", "b0", true]);
  h.type(1, "", 2);
  assert.deepEqual(stand(h), ["a\n", "b0", false]);
});

test("baseText is the base's text, whatever was typed", () => {
  const h = edit("a\n");
  h.type(0, "1");
  assert.equal(h.baseText(), "a\n");
  h.applySaved(base("b1", "1a\n"));
  assert.equal(h.baseText(), "1a\n");
});

test("undo of a merge brings back the older base, also after a save", () => {
  const h = edit("a\nb\n");
  h.type(0, "1");
  h.applyMerged("1a\nB\n", base("b1", "a\nB\n"), base("b2", "1a\nB\n"));
  assert.deepEqual(stand(h), ["1a\nB\n", "b2", false]);
  h.undo();
  assert.deepEqual(stand(h), ["1a\nb\n", "b0", true]);
  h.redo();
  assert.deepEqual(stand(h), ["1a\nB\n", "b2", false]);
});

test("a merge without a save stands on the disk; saved later, its undo still brings back the older base", () => {
  const h = edit("a\nb\n");
  h.type(0, "1");
  h.applyMerged("1a\nB\n", base("b1", "a\nB\n"));
  assert.deepEqual(stand(h), ["1a\nB\n", "b1", true]);
  h.applySaved(base("b2", "1a\nB\n"));
  assert.deepEqual(stand(h), ["1a\nB\n", "b2", false]);
  h.type(0, "2");
  h.applySaved(base("b3", "21a\nB\n"));
  h.undo();
  assert.deepEqual(stand(h), ["1a\nB\n", "b3", true], "typing after the merge");
  h.undo();
  assert.deepEqual(stand(h), ["1a\nb\n", "b0", true], "the merge");
  h.undo();
  assert.deepEqual(stand(h), ["a\nb\n", "b0", false], "typing before the merge");
  h.redo();
  h.redo();
  assert.deepEqual(stand(h), ["1a\nB\n", "b3", true]);
  h.redo();
  assert.deepEqual(stand(h), ["21a\nB\n", "b3", false]);
});

test("undo of typing after a save keeps the saved base", () => {
  const h = edit("a\n");
  h.type(0, "1");
  h.applySaved(base("b1", "1a\n"));
  assert.deepEqual(stand(h), ["1a\n", "b1", false]);
  h.undo();
  assert.deepEqual(stand(h), ["a\n", "b1", true]);
  h.redo();
  assert.deepEqual(stand(h), ["1a\n", "b1", false]);
});

test("two merges: each undo goes back to the base its text stood on", () => {
  const h = edit("a\nb\nc\n");
  h.type(0, "1");
  h.applyMerged("1a\nB\nc\n", base("b1", "a\nB\nc\n"), base("b2", "1a\nB\nc\n"));
  h.applyMerged("1a\nB\nC\n", base("b3", "1a\nB\nC\n"));
  h.undo();
  assert.deepEqual(stand(h), ["1a\nB\nc\n", "b2", false]);
  h.undo();
  assert.deepEqual(stand(h), ["1a\nb\nc\n", "b0", true]);
});

test("a merge is a step of its own between typing that would join", () => {
  const h = edit("a\nb\n");
  h.typeOn(0, "1");
  h.applyMerged("1a\nB\n", base("b1", "a\nB\n"));
  h.typeOn(1, "2");
  h.undo();
  assert.deepEqual(stand(h), ["1a\nB\n", "b1", true]);
  h.undo();
  assert.deepEqual(stand(h), ["1a\nb\n", "b0", true]);
  h.undo();
  assert.deepEqual(stand(h), ["a\nb\n", "b0", false]);
});

test("keepMine and takeDisk are one undo step each, with the base", () => {
  const h = edit("a\n");
  h.type(0, "1");
  h.keepMine(base("b1", "A\n"));
  assert.deepEqual(stand(h), ["1a\n", "b1", true]);
  h.applySaved(base("b2", "1a\n"));
  h.undo();
  assert.deepEqual(stand(h), ["1a\n", "b0", true], "the text was the same: only the base goes back");
  h.redo();
  assert.deepEqual(stand(h), ["1a\n", "b2", false]);
  h.takeDisk(base("b3", "A\n"));
  assert.deepEqual(stand(h), ["A\n", "b3", false]);
  h.undo();
  assert.deepEqual(stand(h), ["1a\n", "b2", false]);
  h.undo();
  assert.deepEqual(stand(h), ["1a\n", "b0", true]);
});

test("a merge moves only what changed", () => {
  const h = edit("a\nb\nc\nd\ne");
  h.select(4, 5); // "c"
  h.applyMerged("new\na\nb2\nc\ne\nf\n", base("b1", "new\na\nb2\nc\ne\nf\n"));
  const selected = () => {
    const { from, to } = h.target.state.selection.main;
    return [from, to];
  };
  assert.deepEqual(selected(), [9, 10]);
  assert.equal(h.text().slice(...selected()), "c");

  // a cursor at either end of an untouched line stays on it
  for (const [text, at, merged, now] of [
    ["a\nb\n", 0, "new\na\nb\n", 4],
    ["a\nb\n", 2, "a\nnew\nb\n", 6],
    ["a\nb\n", 1, "a\nnew\nb\n", 1],
    ["a\nb", 3, "a\nb\nnew", 3],
    ["a\nb\n", 2, "A\nb\n", 2],
  ]) {
    const one = edit(text);
    one.select(at);
    one.applyMerged(merged, base("b1", merged));
    assert.equal(one.text(), merged);
    assert.equal(one.target.state.selection.main.head, now, JSON.stringify([text, at, merged]));
  }
});

test("a merge gives the merged text, whatever changed", () => {
  const texts = ["", "\n", "a", "a\n", "a\nb", "a\nb\n", "b\n", "b", "\na\n", "a\n\nb\n", "x\ny\nz", "a\nx\nb\n"];
  for (const from of texts) {
    for (const to of texts) {
      const h = edit(from);
      h.applyMerged(to, base("b1", to));
      assert.deepEqual(stand(h), [to, "b1", false], JSON.stringify([from, to]));
      h.undo();
      assert.deepEqual(stand(h), [from, "b0", false], JSON.stringify([from, to]));
    }
  }
});

// base "a\nb\nc\nd\ne\n"; mine changed b and d, the disk b, d and e
const PIECES = [{ text: "a\n" }, { mine: "my b\n", disk: "B\n" }, { text: "c\n" }, { mine: "my d\n", disk: "" }, { text: "E\n" }];
const DISK = base("b1", "a\nB\nc\nE\n");
const MY_TEXT = "a\nmy b\nc\nmy d\ne\n";
function conflicted() {
  const h = edit("a\nb\nc\nd\ne\n");
  h.type(2, "my ");
  h.type(9, "my ");
  assert.equal(h.text(), MY_TEXT);
  h.applyConflicts(PIECES, true, DISK);
  return h;
}

test("conflicts: my text stays, the clean parts are in, dirty", () => {
  const h = conflicted();
  assert.equal(h.text(), "a\nmy b\nc\nmy d\nE\n");
  assert.deepEqual(h.facts(), { baseId: "b1", dirty: true, conflicts: [{ from: 2, to: 7, disk: "B\n" }, { from: 9, to: 14, disk: "" }] });
});

test("an open conflict is dirty also when the text is the disk's", () => {
  const h = edit("a\nx\n");
  h.type(2, "", 4);
  h.applyConflicts([{ text: "a\n" }, { mine: "", disk: "y\n" }], true, base("b1", "a\ny\n"));
  h.type(2, "y\n");
  assert.deepEqual(stand(h), ["a\ny\n", "b1", true]);
});

test("conflicts without a newline at the end: the last range ends with the text", () => {
  const h = edit("a\nb");
  h.applyConflicts([{ text: "a\n" }, { mine: "x\n", disk: "y\n" }], false, base("b1", "a\ny"));
  assert.deepEqual([h.text(), ranges(h)], ["a\nx", [[2, 3]]]);
  h.applyConflicts([{ text: "a\n" }, { mine: "", disk: "y\n" }], false, base("b2", "a\ny"));
  assert.deepEqual([h.text(), ranges(h)], ["a", [[1, 1]]]);
});

test("each choice, and its undo brings the conflict back", () => {
  for (const [choice, text, left] of [
    ["mine", "a\nmy b\nc\nmy d\nE\n", [9, 14]],
    ["disk", "a\nB\nc\nmy d\nE\n", [6, 11]],
    ["both", "a\nmy b\nB\nc\nmy d\nE\n", [11, 16]],
  ]) {
    const h = conflicted();
    const before = h.facts();
    h.choose(0, choice);
    assert.deepEqual([h.text(), ranges(h)], [text, [left]], choice);
    assert.deepEqual([h.facts().baseId, h.facts().dirty], ["b1", true], choice);
    h.undo();
    assert.deepEqual([h.text(), h.facts()], ["a\nmy b\nc\nmy d\nE\n", before], choice);
    h.redo();
    assert.deepEqual([h.text(), ranges(h)], [text, [left]], choice);
  }
});

test("a choice leaves the conflict before it and the one right after it as they are", () => {
  const h = edit("a\n");
  h.applyConflicts([{ mine: "1\n", disk: "I\n" }, { mine: "2\n", disk: "II\n" }, { mine: "3\n", disk: "III\n" }], true, base("b1", "I\nII\nIII\n"));
  h.choose(1, "both");
  assert.deepEqual([h.text(), mine(h)], ["1\n2\nII\n3\n", ["1\n", "3\n"]]);
  h.undo();
  h.choose(1, "disk");
  assert.deepEqual([h.text(), mine(h)], ["1\nII\n3\n", ["1\n", "3\n"]]);
});

test("an index without a conflict chooses nothing", () => {
  const h = conflicted();
  const before = h.facts();
  h.choose(2, "disk");
  assert.deepEqual(h.facts(), before);
  h.undo();
  assert.equal(h.text(), MY_TEXT, "no step was made");
});

test("typing in my lines stays in the conflict, typing below does not", () => {
  const h = conflicted();
  h.type(2, "1"); // at its start
  h.type(7, "2"); // before the newline of its last line
  assert.deepEqual(mine(h), ["1my b2\n", "my d\n"]);
  h.type(9, "below "); // at its end
  h.type(0, "above ");
  assert.equal(h.text(), "above a\n1my b2\nbelow c\nmy d\nE\n");
  assert.deepEqual(mine(h), ["1my b2\n", "my d\n"]);
  assert.equal(h.facts().conflicts.length, 2, "typing resolves nothing");
});

test("an emptied range takes what is typed at it, up to the end of a line", () => {
  const h = conflicted();
  h.type(2, "", 7);
  assert.deepEqual(mine(h), ["", "my d\n"]);
  h.typeOn(2, "x");
  h.typeOn(3, "y");
  h.typeOn(4, "\n");
  assert.deepEqual(mine(h), ["xy\n", "my d\n"]);
  h.typeOn(5, "z");
  assert.deepEqual([h.text(), mine(h)], ["a\nxy\nzc\nmy d\nE\n", ["xy\n", "my d\n"]]);
});

test("conflicts that an edit brought together do not overlap", () => {
  const h = conflicted();
  h.type(2, "", 9); // my b and c
  assert.deepEqual(ranges(h), [[2, 2], [2, 7]]);
  h.type(2, "x");
  assert.deepEqual(mine(h), ["x", "my d\n"]);
});

test("undo of typing over conflicts brings back their exact ranges, and keeps the base", () => {
  const h = conflicted();
  const before = h.facts();
  h.typeOn(1, "-", 12);
  h.typeOn(2, "-");
  h.undo();
  assert.deepEqual([h.text(), h.facts()], ["a\nmy b\nc\nmy d\nE\n", before]);
});

test("the last choice leaves base = disk and no conflict", () => {
  const h = conflicted();
  h.choose(0, "disk");
  h.choose(0, "disk");
  assert.deepEqual(h.facts(), { baseId: "b1", dirty: false, conflicts: [] });
  assert.equal(h.text(), DISK.text);
});

test("undo of a choice after a save: the conflict is open again, on the saved base", () => {
  const h = conflicted();
  h.choose(1, "mine");
  h.choose(0, "mine");
  h.applySaved(base("b2", h.text()));
  assert.deepEqual([h.facts().baseId, h.facts().dirty], ["b2", false]);
  h.undo();
  assert.deepEqual([h.facts().baseId, h.facts().dirty, mine(h)], ["b2", true, ["my b\n"]]);
  h.undo();
  h.undo();
  assert.deepEqual([h.text(), h.facts()], [MY_TEXT, { baseId: "b0", dirty: true, conflicts: [] }]);
});

test("undo past applyConflicts: no conflicts, the older base", () => {
  const h = conflicted();
  h.choose(0, "disk");
  h.undo();
  h.undo();
  assert.deepEqual([h.text(), h.facts()], [MY_TEXT, { baseId: "b0", dirty: true, conflicts: [] }]);
  h.redo();
  assert.deepEqual(h.facts(), { baseId: "b1", dirty: true, conflicts: [{ from: 2, to: 7, disk: "B\n" }, { from: 9, to: 14, disk: "" }] });
});

test("choiceChange", () => {
  const run = (doc, from, to, disk, choice) => {
    const c = choiceChange(doc, { from, to, disk }, choice);
    return c ? doc.slice(0, c.from) + c.insert + doc.slice(c.to) : doc;
  };
  for (const [doc, from, to, disk, mine, theirs, both] of [
    ["a\nX\nc\n", 2, 4, "Y\n", "a\nX\nc\n", "a\nY\nc\n", "a\nX\nY\nc\n"],
    ["a\nX", 2, 3, "Y\n", "a\nX", "a\nY", "a\nX\nY"],
    ["a", 1, 1, "Y\n", "a", "a\nY", "a\nY"],
    ["a\nX", 2, 3, "", "a\nX", "a", "a\nX"],
    ["X\n", 0, 2, "", "X\n", "", "X\n"],
    ["a\nXc", 2, 3, "Y\n", "a\nXc", "a\nY\nc", "a\nX\nY\nc"],
    ["", 0, 0, "Y\n", "", "Y\n", "Y\n"],
    // an edit joined the line before the range with its first one
    ["aX\nc", 1, 3, "Y\n", "aX\nc", "a\nY\nc", "aX\nY\nc"],
    ["aX\nc", 1, 3, "", "aX\nc", "a\nc", "aX\nc"],
  ]) {
    assert.deepEqual(["mine", "disk", "both"].map((c) => run(doc, from, to, disk, c)), [mine, theirs, both], JSON.stringify([doc, from, to, disk]));
  }
});

test("a lone \\r and \\r\\n in the text stay as they are", () => {
  const h = edit("a\rb\nc\r\nd\n");
  assert.deepEqual(stand(h), ["a\rb\nc\r\nd\n", "b0", false]);
  h.type(0, "1");
  h.applyMerged("1a\rb\nc\r\nD\r\n", base("b1", "a\rb\nc\r\nD\r\n"));
  assert.equal(h.text(), "1a\rb\nc\r\nD\r\n");
  h.undo();
  assert.equal(h.text(), "1a\rb\nc\r\nd\n");
  h.applyConflicts([{ mine: "1a\rb\n", disk: "A\rB\r\n" }, { text: "c\r\n" }], true, base("b2", "A\rB\r\nc\r\n"));
  h.choose(0, "disk");
  assert.deepEqual(stand(h), ["A\rB\r\nc\r\n", "b2", false]);
});

test("a pasted \\r\\n or \\r becomes \\n, the \\r of the file stays", () => {
  const h = edit("a\rb\n");
  h.select(4);
  const { state } = h.target;
  h.target.dispatch(state.update(state.replaceSelection(state.toText("x\r\ny\r\n")), { userEvent: "input.paste" }));
  assert.equal(h.text(), "a\rb\nx\ny\n");
  h.type(0, "1\r2\r\n");
  assert.equal(h.text(), "1\n2\na\rb\nx\ny\n");
});

test("locked: typing changes nothing, the app's own transactions do", () => {
  const h = edit("a\n");
  h.type(0, "1");
  h.setLocked(true);
  assert.ok(h.target.state.readOnly);
  h.type(0, "2");
  h.undo();
  assert.equal(h.text(), "1a\n");
  h.applyMerged("1a\nb\n", base("b1", "a\nb\n"), base("b2", "1a\nb\n"));
  assert.deepEqual(stand(h), ["1a\nb\n", "b2", false]);
  h.setLocked(false);
  h.type(0, "3");
  assert.equal(h.text(), "31a\nb\n");
  h.undo();
  h.undo();
  assert.deepEqual(stand(h), ["1a\n", "b0", true], "the lock is no undo step");
});

test("locked: undoing and redoing a selection, which ends in the text's own steps, changes nothing either", () => {
  const h = edit("a\nb\n");
  h.type(0, "1");
  h.applyMerged("1a\nB\n", base("b1", "a\nB\n"));
  h.setLocked(true);
  for (let i = 0; i < 3; i++) undoSelection(h.target);
  assert.deepEqual(stand(h), ["1a\nB\n", "b1", true]);
  h.applySaved(base("b2", "1a\nB\n"));
  assert.deepEqual(stand(h), ["1a\nB\n", "b2", false]);

  h.setLocked(false);
  h.undo();
  h.setLocked(true);
  for (let i = 0; i < 3; i++) redoSelection(h.target);
  assert.deepEqual(stand(h), ["1a\nb\n", "b0", true]);
  h.setLocked(false);
  h.redo();
  assert.deepEqual(stand(h), ["1a\nB\n", "b2", false], "the refused step is still there");
});

test("a whole-file conflict: the chosen text ends as the merge does", () => {
  for (const [mine, disk, endNewline, choice, text] of [
    ["", "Y\n", false, "disk", "Y"],
    ["", "Y\n", false, "both", "Y"],
    ["", "Y\n", true, "disk", "Y\n"],
    ["M\n", "Y\n", false, "disk", "Y"],
    ["M\n", "Y\n", true, "both", "M\nY\n"],
  ]) {
    const h = edit("X");
    h.applyConflicts([{ mine, disk }], endNewline, base("b1", endNewline ? "Y\n" : "Y"));
    if (mine) {
      // emptied by the user before the choice, and back
      h.type(0, "", h.text().length);
      h.choose(0, "disk");
      assert.deepEqual(stand(h), [endNewline ? "Y\n" : "Y", "b1", false], JSON.stringify([mine, endNewline]));
      h.undo();
      h.undo();
    }
    h.choose(0, choice);
    assert.equal(h.text(), text, JSON.stringify([mine, endNewline, choice]));
  }
});

test("my last lines emptied by the user: the disk's end as the merge does, and keep a newline I typed", () => {
  const conflict = (disk) => {
    const h = edit("a\nX");
    h.applyConflicts([{ text: "a\n" }, { mine: "M\n", disk }], false, base("b1", disk ? "a\nY" : "a"));
    return h;
  };
  for (const [disk, text] of [["Y\n", "a\nY"], ["", "a"]]) {
    const h = conflict(disk);
    h.type(2, "", 3);
    h.choose(0, "disk");
    assert.deepEqual(stand(h), [text, "b1", false]);
  }
  const h = conflict("Y\n");
  h.type(3, "\n");
  h.choose(0, "both");
  assert.equal(h.text(), "a\nM\nY\n");
});

test("undo past a second conflict brings back how the first merge ends", () => {
  const h = edit("X");
  h.applyConflicts([{ mine: "", disk: "Y\n" }], false, base("b1", "Y"));
  h.applyConflicts([{ mine: "", disk: "Z\n" }], true, base("b2", "Z\n"));
  h.undo();
  h.choose(0, "disk");
  assert.deepEqual(stand(h), ["Y", "b1", false]);
});

test("languages: one file name per language of the spec; an unknown one is null", () => {
  // what each parser calls itself; that of Dockerfile has no name
  const names = {
    "a.js": "javascript", "a.ts": "typescript", "a.tsx": "typescript", "a.json": "json", "a.html": "html", "a.css": "css", "a.md": "markdown",
    "a.py": "python", "a.yml": "yaml", "a.xml": "xml", "a.sql": "sql", "a.java": "java", "a.cpp": "cpp", "a.cs": "csharp", "a.go": "go", "a.rs": "rust",
    "a.php": "php", "a.sh": "shell", "a.ps1": "powershell", "a.toml": "toml", Dockerfile: "", "A.JSON": "json",
  }; // prettier-ignore
  for (const [name, language] of Object.entries(names)) {
    const extension = languageOf(name);
    assert.equal((extension.language ?? extension).name, language, name);
    EditorState.create({ doc: "x", extensions: extension });
  }
  for (const name of ["a.unknown", "README", "json", "constructor", "a.constructor", ""]) assert.equal(languageOf(name), null, name);
});

test("indentOf: the first indented line decides, by its tab or by 2, 3, 4 or 8 spaces", () => {
  for (const [text, indent] of [
    ["a\n\tb\n  c\n", "\t"],
    ["a\n  b\n\tc\n", "  "],
    ["a\n   b\n", "   "],
    ["a\n    b\n  c\n", "    "],
    ["a\n        b\n", "        "],
  ]) {
    for (const name of ["a.js", "a.py", "a.go"]) assert.equal(indentOf(name, text), indent, JSON.stringify([name, text]));
  }
});

test("indentOf: a Makefile always has tabs, which its recipes need", () => {
  for (const name of ["Makefile", "rules.mk"]) assert.equal(indentOf(name, "A = b \\\n    c\n"), "\t", name);
});

test("indentOf: blank lines and the \" *\" lines of a comment block do not count", () => {
  assert.equal(indentOf("a.js", "/**\n * x\n */\n    \n\t\r\nf(\n  1\n)\n"), "  ");
  assert.equal(indentOf("a.java", "/*\n * x\n */\n"), "    ");
  assert.equal(indentOf("a.go", "/*\n * x\n */\n"), "\t");
});

test("indentOf: without an indented line the file name decides", () => {
  for (const name of ["Makefile", "makefile", "GNUmakefile", "rules.mk", "a.go"]) assert.equal(indentOf(name, "a\n"), "\t", name);
  for (const name of ["a.py", "a.rs", "a.java", "a.cs", "a.php", "A.PY"]) assert.equal(indentOf(name, ""), "    ", name);
  for (const name of ["a.js", "a.yml", "README", "py"]) assert.equal(indentOf(name, "a\n"), "  ", name);
});

test("indentOf: another number of spaces is no unit: 4 or 2 by the file name, never a tab", () => {
  for (const text of ["a\n b\n", "a\n     b\n", "a\n            b\n"]) {
    assert.deepEqual(["a.py", "a.js", "a.go"].map((name) => indentOf(name, text)), ["    ", "  ", "  "], JSON.stringify(text));
  }
});
