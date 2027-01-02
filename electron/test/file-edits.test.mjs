// Tests for the edits of the files panel (electron/renderer/file-edits.js), with the editor's real state in place of its
// view and an api whose answers the test gives (those of electron/file-edit.mjs).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { isolateHistory } from "@codemirror/commands";
import { quitQuestion } from "../delegation.mjs";
import { accepted, createState, handleOf, standField } from "../editor/state.mjs";

const FileEdits = createRequire(import.meta.url)("../renderer/file-edits.js");

/** The bundle's FileEditor without a page; type() is the user's: an undo step of its own, refused while locked. */
const FileEditor = {
  create({ name, base, onChange, onSave }) {
    let state = createState({ base });
    const target = {
      get state() {
        return state;
      },
      dispatch(tr) {
        const before = state;
        for (const taken of accepted([tr])) state = taken.state;
        if (!before.doc.eq(state.doc) || before.field(standField) !== state.field(standField)) onChange();
      },
    };
    const handle = handleOf(target);
    return {
      ...handle,
      name,
      onSave,
      shownConflicts: [], // the steps of showConflict
      showConflict(step) {
        this.shownConflicts.push(step);
      },
      destroyed: 0,
      destroy() {
        this.destroyed++;
      },
      type: (insert, from = 0, to = from) =>
        target.dispatch(state.update({ userEvent: "input.type", changes: { from, to, insert }, annotations: isolateHistory.of("full") })),
    };
  },
};

const tick = () => new Promise((resolve) => setImmediate(resolve));
const base = (id, text) => ({ id, text });

/** FileEdits over an api whose every call waits for answer(); `answers` are given at once, in order. */
function setup({ text = "a\nb\nc\n", yes = true, platform = "other", load = async () => FileEditor } = {}) {
  const calls = []; // [method, ...arguments]
  const open = []; // the calls without an answer yet: { call, resolve, reject }
  const answers = [];
  const asked = [];
  const changed = [];
  const saved = [];
  const questions = [];
  const told = []; // the lists sent to main
  const waiting = (method) => (...args) => {
    calls.push([method, ...args]);
    if (answers.length) return Promise.resolve(answers.shift());
    return new Promise((resolve, reject) => open.push({ call: [method, ...args], resolve, reject }));
  };
  const api = {
    editFile: async (path) => (calls.push(["editFile", path]), { base: base("b0", text) }),
    endEdit: async (path) => void calls.push(["endEdit", path]),
    peekFile: waiting("peekFile"),
    refreshEdit: waiting("refreshEdit"),
    saveFile: waiting("saveFile"),
    unsavedFiles: async (names) => void told.push(names),
  };
  const t = { told, api, calls, open, answers, asked, changed, saved, questions, yes };
  const ask = (question) => (asked.push(question), t.yes);
  t.edits = FileEdits.create({ api, load, ask, platform, onChange: (path) => changed.push(path), onSaved: (path) => saved.push(path), onQuestion: (path) => questions.push(path) });
  t.of = (method) => calls.filter(([name]) => name === method);
  return t;
}
const stand = ({ handle }) => [handle.text(), handle.facts().baseId, handle.facts().dirty];

test("save: saved, merged, equal: the base, the text and the note", async () => {
  const t = setup();
  const edit = await t.edits.start("/r/f.txt", "s1");
  assert.deepEqual([edit.path, [...edit.sessions], edit.busy, edit.note, edit.bar], ["/r/f.txt", ["s1"], false, null, null]);
  assert.equal(edit.handle.name, "f.txt");

  edit.handle.type("1");
  // the disk's text may differ from the sent one (a lone surrogate): the edit is saved all the same
  t.answers.push({ status: "saved", base: base("b1", "other") });
  await t.edits.save("/r/f.txt");
  assert.deepEqual(t.of("saveFile")[0].slice(1, 4), ["/r/f.txt", "1a\nb\nc\n", "b0"]);
  assert.deepEqual([stand(edit), edit.note.text, t.saved], [["1a\nb\nc\n", "b1", false], "Saved.", ["/r/f.txt"]]);
  edit.handle.type("2");
  assert.equal(edit.note, null, "typing takes the note away");

  t.answers.push({ status: "merged", text: "21a\nb\nC\n", base: base("b2", "1a\nb\nC\n"), saved: base("b3", "21a\nb\nC\n") });
  await t.edits.save("/r/f.txt");
  assert.deepEqual([stand(edit), edit.note.text], [["21a\nb\nC\n", "b3", false], "Merged with changes on disk."]);
  edit.handle.undo();
  assert.deepEqual(stand(edit), ["21a\nb\nc\n", "b1", true], "the merge is one step, back to its base");
  edit.handle.redo();

  edit.handle.type("3");
  t.answers.push({ status: "equal", base: base("b4", "321a\nb\nC\n") });
  await t.edits.save("/r/f.txt");
  assert.deepEqual([stand(edit), edit.note.text], [["321a\nb\nC\n", "b4", false], "Saved."]);
  edit.handle.undo();
  edit.handle.undo();
  assert.deepEqual(stand(edit), ["21a\nb\nC\n", "b3", false], "my typing undone stands on the older base");
});

test("a save without changes, and only the disk's line ends changed: the base moves without an undo step", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  t.answers.push({ status: "merged", text: "1a\nb\nc\n", base: base("b1", "a\nb\nc\n") });
  await t.edits.refresh("/f");
  assert.deepEqual(stand(edit), ["1a\nb\nc\n", "b1", true]);
  t.answers.push({ status: "merged", text: "1a\nb\nc\n", base: base("b2", "a\nb\nc\n"), saved: base("b3", "1a\nb\nc\n") });
  await t.edits.save("/f");
  assert.deepEqual(stand(edit), ["1a\nb\nc\n", "b3", false]);
  t.answers.push({ status: "equal", base: base("b3", "1a\nb\nc\n") });
  await t.edits.save("/f");
  edit.handle.undo();
  assert.deepEqual(stand(edit), ["a\nb\nc\n", "b3", true], "one undo takes my typing back");
});

test("a merge that gives my own text, with the disk's change in it, is an undo step", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("A", 0, 1);
  edit.handle.type("C", 4, 5);
  t.answers.push({ status: "merged", text: "A\nb\nC\n", base: base("b1", "A\nb\nc\n") });
  await t.edits.refresh("/f");
  for (let i = 0; i < 3; i++) edit.handle.undo();
  assert.deepEqual(stand(edit), ["a\nb\nc\n", "b0", false], "the next save finds the disk's A again");
});

test("a failed save keeps the edit unsaved and shows the error", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  const saving = t.edits.save("/f");
  t.open[0].reject(new Error("EACCES: no"));
  await saving;
  assert.deepEqual([stand(edit), edit.note, edit.busy], [["1a\nb\nc\n", "b0", true], { text: "EACCES: no", error: true }, false]);
  edit.handle.type("2");
  assert.deepEqual([edit.handle.text(), edit.note?.text, t.saved], ["21a\nb\nc\n", "EACCES: no", []], "unlocked; the error stays");
});

test("refresh: Up to date; merged into the text, still unsaved", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  t.answers.push({ status: "same" });
  await t.edits.refresh("/f");
  assert.deepEqual([stand(edit), edit.note.text], [["1a\nb\nc\n", "b0", true], "Up to date"]);
  t.answers.push({ status: "merged", text: "1a\nb\nC\n", base: base("b1", "a\nb\nC\n") });
  await t.edits.refresh("/f");
  assert.deepEqual([stand(edit), edit.note.text, t.saved], [["1a\nb\nC\n", "b1", true], "Merged with changes on disk.", []]);
});

// mine "1a" and "c", the disk "A" and "c" with its own last line
const CONFLICTS = { status: "conflicts", pieces: [{ mine: "1a\n", disk: "A\n" }, { text: "b\n" }, { mine: "c\n", disk: "C\n" }], endNewline: true, base: base("b1", "A\nb\nC\n") };
const UNMERGED = { status: "unmerged", reason: "git was not found", base: base("b1", "disk\n") };
const openConflicts = ({ handle }) => handle.facts().conflicts.length;

test("conflicts from save and from refresh: nothing saved, Save refused until none is open", async () => {
  for (const act of ["save", "refresh"]) {
    const t = setup();
    const edit = await t.edits.start("/f", "s1");
    edit.handle.type("1");
    t.answers.push(CONFLICTS);
    await t.edits[act]("/f");
    assert.deepEqual([stand(edit), openConflicts(edit), edit.note, edit.bar, edit.busy], [["1a\nb\nc\n", "b1", true], 2, null, null, false], act);
    assert.deepEqual([t.saved, t.questions, edit.handle.shownConflicts], [[], ["/f"], [0]], "the first conflict is shown");

    const calls = t.calls.length;
    await t.edits.save("/f");
    await t.edits.refresh("/f");
    edit.handle.onSave();
    edit.handle.type("2"); // my lines can be edited, which resolves nothing
    edit.handle.choose(0, "mine");
    await t.edits.save("/f");
    assert.deepEqual([t.calls.length, edit.busy, openConflicts(edit)], [calls, false, 1], "refused");
    edit.handle.choose(0, "disk");
    edit.handle.undo();
    await t.edits.save("/f");
    assert.deepEqual([t.calls.length, openConflicts(edit)], [calls, 1], "an undo opens the conflict again");
    edit.handle.choose(0, "both");

    t.answers.push({ status: "saved", base: base("b2", "21a\nb\nc\nC\n") });
    await t.edits.save("/f");
    assert.deepEqual(t.of("saveFile").at(-1).slice(1, 4), ["/f", "21a\nb\nc\nC\n", "b1"]);
    assert.deepEqual([stand(edit), edit.note.text, t.saved], [["21a\nb\nc\nC\n", "b2", false], "Saved.", ["/f"]]);
  }
});

test("undo to before the conflicts: the older base and the bar, and Save asks the disk again", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  t.answers.push(CONFLICTS);
  await t.edits.save("/f");
  edit.handle.choose(0, "mine");
  assert.equal(t.of("peekFile").length, 0, "a choice is no reason to look at the disk");
  edit.handle.undo();
  t.answers.push("changed");
  edit.handle.undo();
  await tick();
  assert.deepEqual([stand(edit), openConflicts(edit), edit.bar], [["1a\nb\nc\n", "b0", true], 0, "changed"]);
  t.answers.push(CONFLICTS);
  await t.edits.save("/f");
  assert.deepEqual([t.of("saveFile").at(-1)[3], openConflicts(edit), edit.bar], ["b0", 2, null]);
});

test("unmerged: whole is set; mine keeps the text on the new base; disk takes its text", async () => {
  for (const act of ["save", "refresh"]) {
    for (const [side, text, dirty] of [["mine", "1a\nb\nc\n", true], ["disk", "disk\n", false]]) {
      const t = setup();
      const edit = await t.edits.start("/f", "s1");
      edit.handle.type("1");
      await t.edits.decide("/f", side);
      assert.equal(stand(edit)[1], "b0", "nothing is asked yet");
      t.answers.push(UNMERGED);
      await t.edits[act]("/f");
      assert.deepEqual([edit.whole, edit.note, edit.bar, t.saved, t.questions], [{ reason: "git was not found", base: UNMERGED.base }, null, null, [], ["/f"]]);

      const calls = t.calls.length;
      edit.handle.type("2");
      edit.handle.undo();
      await t.edits.save("/f");
      await t.edits.refresh("/f");
      assert.deepEqual([stand(edit), t.calls.length], [["1a\nb\nc\n", "b0", true], calls], "locked, and nothing is written");

      t.answers.push("same");
      await t.edits.decide("/f", side);
      assert.deepEqual([stand(edit), edit.whole, edit.bar], [[text, "b1", dirty], null, null], side);
      assert.deepEqual(t.of("saveFile").length, act === "save" ? 1 : 0, "the answer writes nothing");
      edit.handle.type("3");
      assert.equal(edit.handle.text(), `3${text}`, "unlocked");
      edit.handle.undo();
      t.answers.push("changed");
      edit.handle.undo();
      await tick();
      assert.deepEqual([stand(edit), edit.bar, edit.whole], [["1a\nb\nc\n", "b0", true], "changed", null], "one undo takes the answer back");
    }
  }
});

test("after Keep mine the disk changes again: the next save finds it", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  t.answers.push(UNMERGED);
  await t.edits.save("/f");
  t.answers.push("changed"); // it did so while the question was open
  await t.edits.decide("/f", "mine");
  assert.deepEqual([t.of("peekFile").at(-1)[2], edit.bar], ["b1", "changed"]);
  t.answers.push({ status: "merged", text: "1a\nb\nC\n", base: base("b2", "disk\nC\n"), saved: base("b3", "1a\nb\nC\n") });
  await t.edits.save("/f");
  assert.deepEqual(t.of("saveFile").at(-1).slice(2, 4), ["1a\nb\nc\n", "b1"]);
  assert.deepEqual([stand(edit), edit.note.text], [["1a\nb\nC\n", "b3", false], "Merged with changes on disk."]);
});

test("diskChanged with open conflicts only shows the bar", async () => {
  for (const answer of [CONFLICTS, UNMERGED]) {
    const t = setup();
    const edit = await t.edits.start("/f", "s1");
    edit.handle.type("1");
    t.answers.push(answer);
    await t.edits.save("/f");
    const before = [stand(edit), openConflicts(edit), edit.whole];
    for (const [disk, bar] of [["same", null], ["changed", "changed"], ["deleted", "deleted"]]) {
      t.answers.push(disk);
      await t.edits.diskChanged("/f");
      assert.deepEqual([[stand(edit), openConflicts(edit), edit.whole], edit.bar], [before, bar], disk);
    }
    assert.equal(t.of("peekFile").at(-1)[2], "b1", "against the disk's text that the question is about");
    assert.equal(t.of("refreshEdit").length, 0);
  }
});

test("open conflicts and the whole-file question are unsaved and stay off screen, also with the base's own text", async () => {
  for (const answer of [{ ...CONFLICTS, base: base("b1", "a\nb\nc\n"), pieces: [{ mine: "a\n", disk: "A\n" }, { text: "b\nc\n" }] }, UNMERGED]) {
    const t = setup({ yes: false });
    const edit = await t.edits.start("/f", "s1");
    t.answers.push(answer);
    const saving = t.edits.save("/f");
    t.edits.leave("/f");
    await saving;
    assert.equal(edit.handle.text(), "a\nb\nc\n");
    t.edits.leave("/f");
    assert.deepEqual([t.edits.get("/f"), t.edits.unsaved()], [edit, [{ path: "/f", sessions: ["s1"] }]]);
    assert.equal(t.edits.cancel("/f"), false);
    assert.equal(t.asked.length, 1, "Cancel asks");
    t.yes = true;
    assert.equal(t.edits.cancel("/f"), true);
  }
});

test("deleted: no answer writes nothing; yes saves with the token", async () => {
  const t = setup({ yes: false });
  const edit = await t.edits.start("/r/f.txt", "s1");
  edit.handle.type("1");
  t.answers.push({ status: "deleted", token: "deleted" });
  await t.edits.save("/r/f.txt");
  assert.deepEqual(t.asked, ["f.txt was deleted on disk. Create it again with your text?"]);
  assert.deepEqual([t.of("saveFile").length, stand(edit), edit.bar], [1, ["1a\nb\nc\n", "b0", true], "deleted"]);

  t.yes = true;
  // what the disk holds changed between the questions: asked again, about that
  t.answers.push({ status: "deleted", token: "deleted" }, { status: "not-text", token: "t1" }, { status: "saved", base: base("b1", "1a\nb\nc\n") });
  await t.edits.save("/r/f.txt");
  assert.deepEqual(t.asked.slice(2), ["f.txt is no longer a text file on disk. Overwrite it with your text?"]);
  assert.deepEqual(t.of("saveFile").slice(1).map((call) => call[4]), [undefined, "deleted", "t1"]);
  assert.deepEqual([stand(edit), edit.bar], [["1a\nb\nc\n", "b1", false], null]);

  t.answers.push({ status: "deleted", token: "deleted" }, { status: "not-text", token: "t2" });
  const asked = t.asked.length;
  await t.edits.refresh("/r/f.txt");
  assert.deepEqual([edit.bar, edit.note.text], ["deleted", "Save creates it again with your text."]);
  await t.edits.refresh("/r/f.txt");
  assert.deepEqual([edit.bar, edit.note.text], ["changed", "f.txt is no longer a text file on disk."]);
  assert.equal(t.asked.length, asked, "a refresh asks nothing");
});

test("diskChanged: unsaved -> the bar and the same text; saved -> the new text", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  t.answers.push("changed", { status: "merged", text: "a\nb\nC\n", base: base("b1", "a\nb\nC\n") });
  await t.edits.diskChanged("/f");
  assert.deepEqual([stand(edit), edit.bar, edit.note], [["a\nb\nC\n", "b1", false], null, null]);

  edit.handle.type("1");
  for (const [answer, bar] of [["changed", "changed"], ["deleted", "deleted"], ["not-text", "changed"], ["same", null]]) {
    t.answers.push(answer);
    await t.edits.diskChanged("/f");
    assert.deepEqual([stand(edit), edit.bar], [["1a\nb\nC\n", "b1", true], bar], answer);
  }
  assert.deepEqual(t.of("peekFile").at(-1), ["peekFile", "/f", "b1"]);
  assert.equal(t.of("refreshEdit").length, 1);
  t.answers.push("changed", { status: "merged", text: "1a\nB\nC\n", base: base("b2", "a\nB\nC\n") });
  await t.edits.diskChanged("/f");
  await t.edits.refresh("/f");
  assert.equal(edit.bar, null, "a refresh takes the bar away");
});

test("the error of a look goes with the next look that works, that of a save does not", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  const look = async (settle) => {
    const looking = t.edits.diskChanged("/f");
    settle(t.open.pop());
    await looking;
  };
  await look((call) => call.reject(new Error("no disk")));
  assert.deepEqual([edit.note.text, edit.note.error], ["no disk", true]);
  const changes = t.changed.length;
  await look((call) => call.resolve("same"));
  assert.deepEqual([edit.note, t.changed.length], [null, changes + 1]);

  const saving = t.edits.save("/f");
  t.open.pop().reject(new Error("EACCES"));
  await saving;
  await look((call) => call.resolve("same"));
  await look((call) => call.resolve("changed"));
  assert.deepEqual([edit.note.text, edit.bar], ["EACCES", "changed"]);
  edit.handle.undo();
  t.answers.push("changed", { status: "merged", text: "new\n", base: base("b1", "new\n") });
  await t.edits.diskChanged("/f");
  assert.deepEqual([stand(edit), edit.note?.text], [["new\n", "b1", false], "EACCES"], "nor with the disk's text taken by itself");
});

test("undo and redo over a base: the bar says what the disk is to it, and a taken text is not taken again", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  const disk = base("b1", "a\nb\nC\n");
  t.answers.push("changed", { status: "merged", text: disk.text, base: disk });
  await t.edits.diskChanged("/f");
  assert.deepEqual(stand(edit), [disk.text, "b1", false]);

  t.answers.push("changed");
  edit.handle.undo();
  await tick();
  assert.deepEqual([stand(edit), edit.bar], [["a\nb\nc\n", "b0", false], "changed"]);
  t.answers.push("changed"); // a turn's end looks again
  await t.edits.diskChanged("/f");
  assert.deepEqual([stand(edit), edit.bar, t.of("refreshEdit").length], [["a\nb\nc\n", "b0", false], "changed", 1]);

  t.answers.push("same");
  edit.handle.redo();
  await tick();
  assert.deepEqual([stand(edit), edit.bar], [[disk.text, "b1", false], null]);
  assert.deepEqual(t.of("peekFile").map((call) => call[2]), ["b0", "b0", "b0", "b1"]);
  t.answers.push("changed", { status: "merged", text: "new\n", base: base("b2", "new\n") });
  await t.edits.diskChanged("/f");
  assert.deepEqual(stand(edit), ["new\n", "b2", false], "a later change is taken as before");
});

test("the error of an automatic refresh goes with the next look that works", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  t.answers.push("changed");
  const looking = t.edits.diskChanged("/f");
  await tick();
  t.open.pop().reject(new Error("no disk"));
  await looking;
  assert.equal(edit.note.text, "no disk");
  t.answers.push("same");
  await t.edits.diskChanged("/f");
  assert.equal(edit.note, null);
});

test("a refresh after an undo ends its bar: the next change on disk is taken by itself again", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  const merged = (id, text) => ({ status: "merged", text, base: base(id, text) });
  t.answers.push("changed", merged("b1", "one\n"));
  await t.edits.diskChanged("/f");
  t.answers.push("changed");
  edit.handle.undo();
  await tick();
  assert.deepEqual([edit.handle.facts().baseId, edit.bar], ["b0", "changed"]);
  t.answers.push(merged("b1", "one\n"));
  await t.edits.refresh("/f");
  t.answers.push("changed", merged("b0", "a\nb\nc\n")); // the first bytes again: the same base
  await t.edits.diskChanged("/f");
  t.answers.push("changed", merged("b2", "two\n"));
  await t.edits.diskChanged("/f");
  assert.deepEqual([stand(edit), edit.bar], [["two\n", "b2", false], null]);
});

test("undo of a merge with my changes shows the bar; typing and its undo do not look at the disk", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  edit.handle.undo();
  edit.handle.redo();
  assert.equal(t.of("peekFile").length, 0);
  t.answers.push({ status: "merged", text: "1a\nb\nC\n", base: base("b1", "a\nb\nC\n"), saved: base("b2", "1a\nb\nC\n") });
  await t.edits.save("/f");
  t.answers.push("changed");
  edit.handle.undo();
  await tick();
  assert.deepEqual([stand(edit), edit.bar, t.of("peekFile").length], [["1a\nb\nc\n", "b0", true], "changed", 1]);
});

test("a look at the disk does not lock the editor, and its answer counts only for the base it was asked for", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  const looking = t.edits.diskChanged("/f");
  edit.handle.type("1"); // typed while main looks
  assert.equal(edit.handle.text(), "1a\nb\nc\n");
  t.answers.push({ status: "saved", base: base("b1", "1a\nb\nc\n") });
  await t.edits.save("/f");
  edit.handle.type("2");
  t.answers.push("same");
  t.open[0].resolve("changed"); // from before the save
  await looking;
  assert.deepEqual([edit.bar, t.of("peekFile").at(-1)[2], stand(edit)], [null, "b1", ["21a\nb\nc\n", "b1", true]]);
});

test("diskChanged during a save shows no bar for the app's own write", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  const saving = t.edits.save("/f");
  t.edits.diskChanged("/f");
  t.edits.diskChanged("/f");
  await tick();
  assert.equal(t.of("peekFile").length, 0, "waits for the save");
  t.answers.push("same");
  t.open[0].resolve({ status: "saved", base: base("b1", "1a\nb\nc\n") });
  await saving;
  assert.deepEqual(t.of("peekFile"), [["peekFile", "/f", "b1"]], "one look, with the saved base");
  assert.deepEqual([edit.bar, edit.note.text], [null, "Saved."]);
});

test("the answer of a slow save lands in its own edit after a switch", async () => {
  const t = setup();
  const one = await t.edits.start("/one", "s1");
  const two = await t.edits.start("/two", "s1");
  one.handle.type("1");
  two.handle.type("2");
  const saves = [t.edits.save("/one"), t.edits.save("/two")];
  t.edits.leave("/one"); // the user is on /two
  t.open[1].resolve({ status: "merged", text: "2a\nb\nTWO\n", base: base("t1", "a\nb\nTWO\n"), saved: base("t2", "2a\nb\nTWO\n") });
  await saves[1];
  assert.deepEqual([stand(one), one.busy], [["1a\nb\nc\n", "b0", true], true]);
  assert.deepEqual(stand(two), ["2a\nb\nTWO\n", "t2", false]);
  t.open[0].reject(new Error("no"));
  await saves[0];
  assert.deepEqual([stand(one), one.note.text, two.note.text], [["1a\nb\nc\n", "b0", true], "no", "Merged with changes on disk."]);
});

test("locked while a save runs", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  const saving = t.edits.save("/f");
  assert.equal(edit.busy, true);
  edit.handle.type("2");
  edit.handle.undo();
  assert.equal(edit.handle.text(), "1a\nb\nc\n");
  await Promise.all([t.edits.save("/f"), t.edits.refresh("/f")]);
  edit.handle.onSave();
  assert.equal(t.edits.cancel("/f"), false);
  assert.deepEqual([t.open.length, t.asked, t.edits.get("/f") === edit], [1, [], true], "no second call, no question");
  assert.deepEqual(t.edits.unsaved(), [{ path: "/f", sessions: ["s1"] }], "unsaved until the answer");
  t.open[0].resolve({ status: "saved", base: base("b1", "1a\nb\nc\n") });
  await saving;
  edit.handle.type("2");
  assert.deepEqual([edit.handle.text(), edit.busy], ["21a\nb\nc\n", false]);
});

test("leave ends a saved edit and keeps an unsaved one with its undo", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  t.edits.leave("/f");
  assert.equal(t.edits.get("/f"), edit);
  edit.handle.undo();
  assert.deepEqual(stand(edit), ["a\nb\nc\n", "b0", false]);
  t.edits.leave("/f");
  assert.deepEqual([t.edits.get("/f"), edit.handle.destroyed, t.of("endEdit")], [null, 1, [["endEdit", "/f"]]]);
  t.edits.leave("/f");
  assert.equal(t.of("endEdit").length, 1);
});

test("an edit left during its save ends with it, unless it came back", async () => {
  for (const back of [false, true]) {
    const t = setup();
    const edit = await t.edits.start("/f", "s1");
    edit.handle.type("1");
    const saving = t.edits.save("/f");
    t.edits.leave("/f");
    assert.equal(t.edits.get("/f"), edit, "its answer is still to come");
    if (back) t.edits.diskChanged("/f");
    t.answers.push("same");
    t.open[0].resolve({ status: "saved", base: base("b1", "1a\nb\nc\n") });
    await saving;
    assert.equal(t.edits.get("/f"), back ? edit : null);
    assert.deepEqual(t.saved, ["/f"]);
  }
});

test("an answer after the end of its edit is dropped", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  const looking = t.edits.diskChanged("/f");
  t.edits.leave("/f");
  const again = await t.edits.start("/f", "s1");
  again.handle.type("1");
  t.open[0].resolve("changed");
  await looking;
  assert.deepEqual([edit.bar, again.bar, t.of("refreshEdit").length], [null, null, 0]);
});

test("cancel asks only with unsaved changes", async () => {
  const t = setup({ yes: false });
  const edit = await t.edits.start("/r/f.txt", "s1");
  edit.handle.type("1");
  assert.equal(t.edits.cancel("/r/f.txt"), false);
  assert.deepEqual([t.asked, t.edits.get("/r/f.txt")], [["Discard your changes to f.txt?"], edit]);
  t.yes = true;
  assert.equal(t.edits.cancel("/r/f.txt"), true);
  assert.deepEqual([t.edits.get("/r/f.txt"), t.of("endEdit").length, t.edits.unsaved(), t.changed.at(-1)], [null, 1, [], "/r/f.txt"]);
  await t.edits.start("/r/f.txt", "s1");
  assert.equal(t.edits.cancel("/r/f.txt"), true);
  assert.equal(t.asked.length, 2, "nothing to lose, nothing asked");
});

test("two sessions on one path share the edit", async () => {
  const t = setup();
  const edit = await t.edits.start("/f", "s1");
  edit.handle.type("1");
  assert.equal(await t.edits.start("/f", "s2"), edit);
  assert.deepEqual(t.edits.unsaved(), [{ path: "/f", sessions: ["s1", "s2"] }]);
  assert.equal(t.of("editFile").length, 1);
});

test("two starts at once make one edit", async () => {
  const t = setup();
  const [a, b] = await Promise.all([t.edits.start("/f", "s1"), t.edits.start("/f", "s2")]);
  assert.ok(a === b);
  assert.deepEqual([[...a.sessions], t.of("editFile").length], [["s1", "s2"], 1]);
});

test("a start that fails: the error, nothing left behind, and the next one tries again", async () => {
  let broken = true;
  const t = setup({
    load: async () => {
      if (broken) throw new Error("The editor could not be loaded.");
      return FileEditor;
    },
  });
  await assert.rejects(t.edits.start("/f", "s1"), /could not be loaded/);
  assert.deepEqual([t.calls, t.edits.get("/f")], [[], null]);
  broken = false;
  const { editFile } = t.api;
  t.api.editFile = async () => ({ refused: "This file is not valid UTF-8." });
  await assert.rejects(t.edits.start("/f", "s1"), /^Error: This file is not valid UTF-8\.$/);
  assert.deepEqual(t.of("endEdit"), [["endEdit", "/f"]]);
  t.api.editFile = editFile;
  assert.ok(await t.edits.start("/f", "s1"));
});

test("Windows: one edit whatever the spelling of the path", async () => {
  const t = setup({ platform: "win32" });
  const edit = await t.edits.start("C:\\Work\\F.txt", "s1");
  assert.equal(t.edits.get("c:/work/f.txt"), edit);
  assert.equal(edit.handle.name, "F.txt");
  edit.handle.type("1");
  t.answers.push({ status: "same" }, { status: "saved", base: base("b1", "1a\nb\nc\n") });
  await t.edits.refresh("c:/work/f.txt");
  await t.edits.save("c:/work/f.txt");
  assert.deepEqual([...t.of("refreshEdit"), ...t.of("saveFile")].map((call) => call[1]), ["C:\\Work\\F.txt", "C:\\Work\\F.txt"]);
});

test("the unsaved list is sent when it changes, and counts a running save", async () => {
  const t = setup();
  const a = await t.edits.start("/w/a.txt", "s1");
  const b = await t.edits.start("/w/b.txt", "s1");
  assert.deepEqual(t.told, [], "nothing unsaved yet");
  a.handle.type("x");
  a.handle.type("y");
  assert.deepEqual(t.told, [["a.txt"]], "once, at the first key");
  b.handle.type("x");
  assert.deepEqual(t.told.slice(1), [["a.txt", "b.txt"]]);
  const saving = t.edits.save("/w/a.txt");
  await tick();
  assert.equal(t.told.length, 2, "still unsaved while the save runs");
  t.open[0].resolve({ status: "saved", base: base("b1", "yxa\nb\nc\n") });
  await saving;
  assert.deepEqual(t.told.slice(2), [["b.txt"]]);
  b.handle.undo();
  assert.deepEqual(t.told.slice(3), [[]]);
});

test("the whole-file question counts as unsaved for main, also with the base's own text", async () => {
  const t = setup();
  await t.edits.start("/w/a.txt", "s1");
  t.answers.push({ status: "unmerged", reason: "no git", base: base("b1", "z\n") });
  await t.edits.save("/w/a.txt");
  assert.deepEqual(t.told, [["a.txt"]]);
});

test("names: the file's name, with as much of the path as tells two apart", () => {
  const names = FileEdits.names;
  assert.deepEqual(names(["/w/a.txt", "/w/b.txt"]), ["a.txt", "b.txt"]);
  assert.deepEqual(names(["/w/one/x/a.txt", "/w/two/x/a.txt", "/w/b.txt"]), ["one/x/a.txt", "two/x/a.txt", "b.txt"]);
  assert.deepEqual(names(["/a.txt", "/w/a.txt"]), ["/a.txt", "w/a.txt"]);
  assert.deepEqual(names(["C:\\w\\One\\A.txt", "C:\\w\\Two\\a.txt"], "win32"), ["One\\A.txt", "Two\\a.txt"]);
});

test("onlyIn and forget: an edit of two sessions survives the first", async () => {
  const t = setup();
  const shared = await t.edits.start("/w/a.txt", "s1");
  await t.edits.start("/w/a.txt", "s2");
  const own = await t.edits.start("/w/b.txt", "s1");
  const clean = await t.edits.start("/w/clean.txt", "s1");
  shared.handle.type("x");
  own.handle.type("x");
  assert.deepEqual(t.edits.onlyIn(["s1"]), ["/w/b.txt"]);
  assert.deepEqual(t.edits.onlyIn(["s2"]), []);
  assert.deepEqual(t.edits.onlyIn(["s1", "s2"]), ["/w/a.txt", "/w/b.txt"], "both are going");
  t.edits.forget("s1", ["/w/a.txt", "/w/b.txt"]);
  assert.deepEqual([t.edits.get("/w/a.txt"), t.edits.get("/w/b.txt"), t.edits.get("/w/clean.txt")], [shared, null, clean], "one without changes stays until it leaves the screen");
  assert.deepEqual([shared.handle.text(), own.handle.destroyed, t.told.at(-1)], ["xa\nb\nc\n", 1, ["a.txt"]]);
  assert.deepEqual(t.edits.onlyIn(["s2"]), ["/w/a.txt"], "now it is s2's alone");
  t.edits.forget("s2", ["/w/a.txt"]);
  assert.deepEqual([t.edits.unsaved(), t.told.at(-1)], [[], []]);
});

test("forget: what was not named in the question stays, as every session's", async () => {
  const t = setup();
  const named = await t.edits.start("/w/named.txt", "s1");
  const later = await t.edits.start("/w/later.txt", "s1");
  named.handle.type("x");
  const asked = t.edits.onlyIn(["s1"]);
  later.handle.type("x");
  t.edits.forget("s1", asked);
  assert.equal(t.edits.get("/w/named.txt"), null);
  assert.deepEqual(t.edits.unsaved(), [{ path: "/w/later.txt", sessions: [] }]);
});

test("listOf: ten names, then how many more", () => {
  const names = Array.from({ length: 12 }, (_, i) => `f${i + 1}.txt`);
  assert.equal(FileEdits.listOf(names), [...names.slice(0, 10), "and 2 more"].join("\n"));
  assert.equal(FileEdits.listOf(names.slice(0, 10)), names.slice(0, 10).join("\n"));
  for (const count of [1, 10, 11, 12]) assert.equal(quitQuestion(0, names.slice(0, count)).detail, FileEdits.listOf(names.slice(0, count)), "main's rule is the same");
});

test("forget during a save: the save ends, its answer is dropped", async () => {
  const t = setup();
  const edit = await t.edits.start("/w/a.txt", "s1");
  edit.handle.type("x");
  const saving = t.edits.save("/w/a.txt");
  await tick();
  t.edits.forget("s1", ["/w/a.txt"]);
  t.open[0].resolve({ status: "saved", base: base("b1", "xa\nb\nc\n") });
  await saving;
  assert.deepEqual([t.edits.get("/w/a.txt"), t.saved, t.told.at(-1)], [null, [], []]);
});

test("an edit whose session is gone is every session's", async () => {
  const t = setup();
  const edit = await t.edits.start("/w/a.txt", "s1");
  edit.handle.type("x");
  const sessions = () => t.edits.unsaved().map((e) => e.sessions);
  assert.deepEqual(sessions(), [["s1"]], "not before a list says so");
  t.edits.setLive(["s2"]);
  assert.deepEqual(sessions(), [[]]);
  assert.deepEqual(t.edits.onlyIn(["s2"]), [], "deleting another session does not take it");
  t.edits.forget("s2");
  assert.equal(t.edits.get("/w/a.txt"), edit);

  // s3 is newer than the list: it counts as there
  await t.edits.start("/w/a.txt", "s3");
  assert.deepEqual(sessions(), [["s3"]]);
  assert.deepEqual(t.edits.onlyIn(["s3"]), ["/w/a.txt"], "its last session that is there");
  t.edits.setLive(["s1", "s3"]);
  assert.deepEqual(sessions(), [["s1", "s3"]], "a later list has it again");
});
