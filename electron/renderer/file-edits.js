// The edits of the files panel: one per file, kept in memory with its editor while it has unsaved changes, whatever is on
// screen. Each answer of main (electron/file-edit.mjs, which compares with the disk, merges and writes) goes into the
// edit it was asked for; an edit that ended meanwhile drops it. No DOM of its own: the panel (file-preview.js) shows it.
// Loaded as a classic <script> before file-preview.js and via require() in tests.
"use strict";
(function () {

const MERGED = "Merged with changes on disk.";

/** What to call these files in a question: each by its name, with as much of its path as tells it from the others. */
function names(paths, platform) {
  const win = platform === "win32";
  const tail = (path, count) => path.split(win ? /(?<=[/\\])/ : /(?<=\/)/).slice(-count).join("");
  const same = (a, b) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
  return paths.map((path, i) => {
    let count = 1;
    while (tail(path, count) !== path && paths.some((other, j) => j !== i && same(tail(other, count), tail(path, count)))) count++;
    return tail(path, count);
  });
}

const LISTED = 10;
/** Names for a question, one a line, the first ten. Main's questions do the same (electron/delegation.mjs). */
const listOf = (all) => [...all.slice(0, LISTED), ...(all.length > LISTED ? [`and ${all.length - LISTED} more`] : [])].join("\n");

/**
 * api: editFile, peekFile, refreshEdit, saveFile, endEdit, unsavedFiles of the preload. load() -> FileEditor, called at each start.
 * ask(text) -> boolean. onChange(path, typed): anything of its edit changed, or the edit
 * ended (get gives null then); typed: the user changed the text.
 * onSaved(path): a save went well, what was read of the disk is old. onQuestion(path): a save or refresh left something
 * to choose, conflicts or `whole`.
 *
 * Main asks before the page goes: unsavedFiles gives it the names of the files with unsaved changes at every change.
 *
 * An Edit is { path, sessions, handle, busy, note, bar, whole }: sessions, a Set of the ids it was made in; handle, its
 * editor; busy while a save or refresh runs; note, what the last one came to, { text, error } or null (ofLook: a failed
 * look at the disk); bar, what the disk was seen to be since: "changed", "deleted" or null; whole, { reason, base } while
 * the user has to choose between the whole text of mine and of the disk (base), as the two could not be merged, else
 * null: the editor is locked then. Open conflicts are in the handle's facts(). With either of them nothing is saved or
 * refreshed.
 */
function create({ api, load, ask, onChange: notify, onSaved = () => {}, onQuestion = () => {}, platform }) {
  const edits = new Map(); // by keyOf(path)
  const starting = new Map(); // keyOf(path) -> { sessions, promise }
  let gone = new Set(); // the sessions of edits that the last complete list did not have
  let told = "[]"; // the names main has
  const keyOf = (path) => (platform === "win32" ? path.replace(/\\/g, "/").toLowerCase() : path);
  const nameOf = (path) => path.split(platform === "win32" ? /[/\\]/ : "/").pop();
  const get = (path) => edits.get(keyOf(path)) ?? null;
  const isOn = (edit) => get(edit.path) === edit; // not ended
  const isDirty = (edit) => !!edit.whole || edit.handle.facts().dirty;
  const isAsking = (edit) => !!edit.whole || edit.handle.facts().conflicts.length > 0;
  /** The disk's text that the edit last came to know. */
  const knownBase = (edit) => edit.whole?.base.id ?? edit.handle.facts().baseId;

  function onChange(path, typed) {
    tellMain();
    notify(path, typed);
  }

  function tellMain() {
    const now = names(unsaved().map((edit) => edit.path), platform);
    if (JSON.stringify(now) === told) return;
    told = JSON.stringify(now);
    api.unsavedFiles(now).catch(() => {});
  }

  function end(edit) {
    edits.delete(keyOf(edit.path));
    edit.handle.destroy();
    api.endEdit(edit.path).catch(() => {}); // only main's memory of it
    onChange(edit.path);
  }

  function setNote(edit, text, error = false) {
    edit.note = { text, error };
  }

  /** The edit of a file, a new one when it has none: throws why it cannot be edited. */
  function start(path, sessionId) {
    const edit = get(path);
    if (edit) {
      edit.sessions.add(sessionId);
      edit.offScreen = false;
      return Promise.resolve(edit);
    }
    const key = keyOf(path);
    let opening = starting.get(key);
    if (!opening) {
      const sessions = new Set();
      opening = { sessions, promise: open(path, sessions).finally(() => starting.delete(key)) };
      starting.set(key, opening);
    }
    opening.sessions.add(sessionId);
    return opening.promise;
  }

  async function open(path, sessions) {
    const FileEditor = await load();
    const { base, refused } = await api.editFile(path);
    if (refused) {
      api.endEdit(path).catch(() => {});
      throw new Error(refused);
    }
    const edit = { path, sessions, handle: null, busy: false, note: null, bar: null, whole: null, offScreen: false, lookAgain: false, looks: 0, baseId: base.id, wentBackTo: null };
    const onEditorChange = () => {
      const typed = !edit.busy;
      if (typed && !edit.note?.error) edit.note = null; // it was about the text before; an error stays until the next try
      onChange(path, typed);
      const { baseId } = edit.handle.facts();
      if (baseId === edit.baseId) return;
      edit.baseId = baseId;
      if (!typed) return;
      edit.wentBackTo = baseId; // undone or redone over a merge: the disk is another one to this base
      look(edit);
    };
    edit.handle = FileEditor.create({ name: nameOf(path), base, onChange: onEditorChange, onSave: () => save(path) });
    edits.set(keyOf(path), edit);
    onChange(path);
    return edit;
  }

  /**
   * A save or refresh. The editor is locked from the reading of the text until `job` has put the answer in: what was
   * typed in between would be gone, and a second call from the same base would conflict with the first. `quiet`: the
   * error of an earlier save or refresh stays.
   */
  async function run(edit, job, quiet = false) {
    edit.busy = true;
    if (!quiet || !edit.note?.error || edit.note.ofLook) edit.note = null;
    edit.handle.setLocked(true);
    onChange(edit.path);
    let done = false;
    try {
      done = await job();
    } catch (e) {
      edit.note = { text: e.message, error: true, ...(quiet && { ofLook: true }) };
    }
    edit.busy = false;
    if (!isOn(edit)) return;
    edit.handle.setLocked(!!edit.whole);
    onChange(edit.path);
    if (done) onSaved(edit.path);
    if (edit.offScreen && !isDirty(edit)) return end(edit);
    if (edit.lookAgain) await look(edit);
  }

  /**
   * Puts an answer of save or refresh into the edit. An undo step brings the older base back, so that the next save finds
   * the disk's change again; where the disk's text is the one it was, there is nothing to find and the base only moves.
   * True when text and disk are together now, false when the user is asked first.
   */
  function take(edit, answer, sent) {
    const { handle } = edit;
    const { status, base } = answer;
    // A base of my own writing has the text that was sent: what comes back from the disk can differ from it (a lone
    // surrogate), and the edit would stay unsaved for ever.
    if (status === "saved") handle.applySaved({ id: base.id, text: sent });
    else if (status === "equal" || status === "merged") {
      const saved = answer.saved ? { id: answer.saved.id, text: answer.text } : null;
      if (base.text === handle.baseText()) handle.applySaved(saved ?? base); // at most its line ends changed
      else if (status === "equal") handle.keepMine(base);
      else handle.applyMerged(answer.text, base, saved);
    } else if (status === "conflicts") handle.applyConflicts(answer.pieces, answer.endNewline, base);
    else if (status === "unmerged") edit.whole = { reason: answer.reason, base };
    else if (status !== "same") {
      edit.bar = status === "deleted" ? "deleted" : "changed";
      return false;
    }
    edit.bar = null;
    edit.wentBackTo = null;
    if (!isAsking(edit)) return true;
    onQuestion(edit.path);
    handle.showConflict(0);
    return false;
  }

  /** Writes the text, merged with what changed on disk; asks before it replaces a file that is gone or no longer text. */
  async function save(anyPath) {
    const edit = get(anyPath);
    if (!edit || edit.busy || isAsking(edit)) return;
    const { path } = edit;
    await run(edit, async () => {
      const text = edit.handle.text();
      const { baseId } = edit.handle.facts();
      const QUESTIONS = {
        deleted: `${nameOf(path)} was deleted on disk. Create it again with your text?`,
        "not-text": `${nameOf(path)} is no longer a text file on disk. Overwrite it with your text?`,
      };
      let answer = await api.saveFile(path, text, baseId);
      // asked again when the disk changed while the question was open
      while (isOn(edit) && QUESTIONS[answer.status] && ask(QUESTIONS[answer.status])) answer = await api.saveFile(path, text, baseId, answer.token);
      if (!isOn(edit)) return false;
      const together = take(edit, answer, text);
      if (together) setNote(edit, answer.status === "merged" ? MERGED : "Saved.");
      return together;
    });
  }

  /** Takes the disk's changes into the text and writes nothing. `quiet`: not asked for, so no note when it went well. */
  async function refresh(anyPath, { quiet = false } = {}) {
    const edit = get(anyPath);
    if (!edit || edit.busy || isAsking(edit)) return;
    const { path } = edit;
    await run(edit, async () => {
      const answer = await api.refreshEdit(path, edit.handle.text(), edit.handle.facts().baseId);
      if (!isOn(edit)) return false;
      if (take(edit, answer)) {
        if (!quiet) setNote(edit, answer.status === "merged" ? MERGED : "Up to date");
      } else if (answer.status === "deleted") setNote(edit, "Save creates it again with your text.");
      else if (answer.status === "not-text") setNote(edit, `${nameOf(path)} is no longer a text file on disk.`);
      return false;
    }, quiet);
  }

  /** The user's choice for the whole file: "mine" or "disk". One undo step, and nothing is written: Save is the next one. */
  async function decide(path, side) {
    const edit = get(path);
    if (!edit?.whole) return;
    const { handle, whole: { base } } = edit;
    edit.whole = null;
    edit.note = null;
    edit.baseId = base.id; // not an undo: no wentBackTo
    handle.setLocked(false);
    if (side === "mine") handle.keepMine(base);
    else handle.takeDisk(base);
    await look(edit); // it may have changed again since the question
  }

  /** The file changed on disk, or its edit is back on screen: unsaved changes get the bar (also open questions), without
   *  any the editor takes the new text. A running save or refresh ends first: the change may be its own. */
  async function diskChanged(path) {
    const edit = get(path);
    if (!edit) return;
    edit.offScreen = false;
    if (edit.busy) edit.lookAgain = true;
    else await look(edit);
  }

  // Only a real change locks the editor: a key typed during the look is not lost.
  async function look(edit) {
    edit.lookAgain = false;
    const { path, handle } = edit;
    const baseId = knownBase(edit);
    const mine = ++edit.looks;
    let disk;
    try {
      disk = await api.peekFile(path, baseId);
    } catch (e) {
      if (!isOn(edit) || mine !== edit.looks) return;
      edit.note = { text: e.message, error: true, ofLook: true };
      return onChange(path);
    }
    if (!isOn(edit) || mine !== edit.looks) return; // a newer look answers
    if (edit.busy) return void (edit.lookAgain = true);
    if (knownBase(edit) !== baseId) return look(edit); // saved, merged or undone meanwhile
    if (disk === "same") edit.wentBackTo = null;
    // Not where an undo led: taking the disk's text again would make that undo impossible.
    if (disk === "changed" && !isDirty(edit) && edit.wentBackTo !== baseId) return refresh(path, { quiet: true });
    const bar = disk === "same" ? null : disk === "deleted" ? "deleted" : "changed";
    const { note } = edit;
    if (note?.ofLook || (bar !== edit.bar && !note?.error)) edit.note = null; // also a "Saved." of an older disk
    if (bar === edit.bar && note === edit.note) return;
    edit.bar = bar;
    onChange(path);
  }

  /** Ends an edit, asked first with unsaved changes. False: it goes on. */
  function cancel(path) {
    const edit = get(path);
    if (!edit) return true;
    if (edit.busy || (isDirty(edit) && !ask(`Discard your changes to ${nameOf(path)}?`))) return false;
    end(edit);
    return true;
  }

  /** The file is off screen: its edit ends unless it has unsaved changes, after a running save when that saves them. */
  function leave(path) {
    const edit = get(path);
    if (!edit) return;
    edit.offScreen = true;
    if (!edit.busy && !isDirty(edit)) end(edit);
  }

  const liveOf = (edit) => [...edit.sessions].filter((id) => !gone.has(id));

  /** The edits with unsaved changes (also while a save of them runs): { path, sessions: the ids that still exist }. */
  const unsaved = () => [...edits.values()].filter(isDirty).map((edit) => ({ path: edit.path, sessions: liveOf(edit) }));

  /** The unsaved paths that no session but these would have. */
  const onlyIn = (sessionIds) => unsaved().filter(({ sessions }) => sessions.length && sessions.every((id) => sessionIds.includes(id))).map((edit) => edit.path);

  /** The session was deleted: of the unsaved changes made only in it those of the paths `discard` go, which the user was
   *  asked about. Any others (typed since) stay, and are every session's. */
  function forget(sessionId, discard = []) {
    const asked = new Set(discard.map(keyOf));
    const lost = onlyIn([sessionId]).filter((path) => asked.has(keyOf(path)));
    for (const edit of edits.values()) edit.sessions.delete(sessionId);
    for (const path of lost) end(get(path));
  }

  /** The sessions that exist, from a complete list. A session that it lacks no longer has its edits, a newer one does. */
  function setLive(sessionIds) {
    const live = new Set(sessionIds);
    gone = new Set([...edits.values()].flatMap((edit) => [...edit.sessions]).filter((id) => !live.has(id)));
  }

  return { start, get, save, refresh, decide, cancel, diskChanged, leave, unsaved, onlyIn, forget, setLive };
}

const FileEdits = { create, names, listOf };
globalThis.FileEdits = FileEdits;
if (typeof module !== "undefined") module.exports = FileEdits;
})();
