# File Explorer, Stage 2 (Editing) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Edit a file's source in the Files panel and save it without ever silently overwriting what changed on disk meanwhile.

**Architecture:** Main owns the disk: it keeps the bytes each edit started from (its *bases*), compares, merges with `git merge-file` and writes (`file-edit.mjs` over `edit-text.mjs`, `merge-text.mjs`, `file-write.mjs`). The editor is a CodeMirror 6 bundle with one global; which base the text stands on and the open conflicts are editor state, so undo moves them too. `file-edits.js` in the renderer holds the edits and runs the flows; `file-preview.js` only shows the edit of the file on show.

**Tech Stack:** Electron, plain JS, CodeMirror 6, esbuild (both dev dependencies), git CLI, `node --test`, `scripts/ui-check`.

**Spec:** `docs/superpowers/specs/2027-01-02-file-explorer-design.md` (Stage 2)

## Global Constraints

- Save and Refresh compare **bytes**, never times. Nothing is written while the disk differs from the base in a way the user has not seen merged or answered.
- A save changes no byte the user did not touch: BOM, CRLF and, in a mixed file, each existing line's own ending; new lines get LF in a mixed file, CRLF in a CRLF file.
- Editable: at most 2 MB, no NUL byte, valid UTF-8, existing. Otherwise Edit is off with the reason in its title.
- `git merge-file -p --diff3`, 10 s, in a private folder with files of mode `0600`, always removed. The git index and the repository are never written.
- Main accepts only paths `files:read` returned in this run, resolved again, refused when they now lead elsewhere or to a network location.
- Renderer: classic scripts, CSP `script-src 'self'` unchanged, no workers. `renderer/vendor/` is built, not committed. New main modules go into `build.files`.
- Window text, exact: `Edit`, `Save`, `Refresh`, `Cancel`, `Up to date`, `Merged with changes on disk.`, `Changed on disk`, `Deleted on disk`, `Mine`, `Disk`, `Both`, `Conflict 1 of 2`, `2 conflicts left` (`1 conflict left`), `Keep mine`, `Take disk`.
- Questions use `confirm()`, as the rest of the window does.
- Linux, Windows, macOS. Tests that compare paths with git's output use `realpathSync.native` (Windows CI has short names in `%TEMP%`).
- UI checks that already fail on `main`: `action-card`, `comms-narrow`, `signal-kills-copilots`.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

- A file without write permission (`0444`, or the Windows read-only attribute) in a writable folder: a rename would replace it all the same. Save must refuse with the system's reason and keep the edit. Task 3.
- The user types, switches file or switches session while a slow Save or merge is running: nothing typed is lost and the answer lands in its own edit. Task 6.
- The agent rewrites the file several times during one Save: each version is compared; after 3 rounds Save gives up with an error and keeps the edit. Task 4.
- Undo past a merge, a save and a "Keep mine": the older text always stands on the older base, so the agent's change is found again. Task 5.
- A conflict at the end of a file without a final newline, or where one side deleted everything: the choice adds or drops no newline. Task 5.

## Checked before writing this plan

- CodeMirror: an effect inverted through `invertedEffects` comes back on undo and redo; a transaction with `addToHistory: false` is not inverted; an event with only effects can be undone. This gives the base rules of Task 5.
- `git merge-file` ends with 255 on an error and with the number of conflicts (at most 127) otherwise; it writes a final newline inside conflict blocks whatever the texts have, so the final newline is merged apart (Task 2).
- `@codemirror/merge`'s diff took 12 s on 50 000 changed lines; the plan uses its own line diff instead.
- The bundle with all languages is about 1.1 MB minified.
- CI installs `electron/` with `--omit=dev`, so CodeMirror would be missing there (Task 5 changes that).

## Files

| File | Responsibility |
|---|---|
| Create `electron/line-diff.mjs` | changed line ranges of two texts; used by main and by the bundle |
| Create `electron/edit-text.mjs` | bytes ↔ text with BOM and line ends; why a file is not editable |
| Create `electron/merge-text.mjs` | three texts → merged pieces |
| Create `electron/file-write.mjs` | replace a file's bytes safely |
| Create `electron/file-edit.mjs` | bases, the disk check, save, refresh |
| Create `electron/editor/state.mjs` | base and conflicts as editor state; transactions |
| Create `electron/editor/languages.mjs`, `electron/editor/index.mjs` | file name → language; the view and the global |
| Create `electron/scripts/build-editor.mjs` | the bundle and its licence texts |
| Create `electron/renderer/file-edits.js` | the edits of the window: flows, sessions, unsaved list |
| Modify `electron/renderer/file-preview.js`, `changes-model.js`, `changes-list.js`, `tree-list.js`, `index.html`, `style.css`, `app.js` | buttons, bar, marks, rows, deletion |
| Modify `electron/file-access.mjs`, `run-program.mjs`, `delegation.mjs`, `main.mjs`, `preload.cjs`, `package.json`, `.gitignore`, `.github/workflows/test.yml`, `scripts/ui-check/*` | flag, exit code, questions, channels, packaging, CI |

---

### Task 1: Text, line ends and the line diff

**Files:** Create `electron/line-diff.mjs`, `electron/edit-text.mjs`, `electron/test/line-diff.test.mjs`, `electron/test/edit-text.test.mjs`. Modify `electron/file-access.mjs` (`readPreview`), `electron/test/file-access.test.mjs`, `electron/package.json` (`build.files`).

**Interfaces:**
- Produces `lineDiff(a: string[], b: string[]) -> [{ fromA, toA, fromB, toB }]`: the changed ranges in order, half open. Common start and end are trimmed, then lines that occur once in both are anchors (patience), recursively; what has no anchor is one range. Never quadratic.
- Produces `unified(a: string[], b: string[], context = 3) -> string`: unified diff text that `DiffView.parse` reads.
- Produces `notEditable(buf, size) -> string | null`: `"Files over 2 MB cannot be edited."`, `"This file is not a text file."` (a NUL anywhere), `"This file is not valid UTF-8."` (`buffer.isUtf8`), else null.
- Produces `decode(buf) -> { text, bom: boolean, eol: "lf" | "crlf" | "mixed" }`: `text` without BOM, every `\r\n` as `\n`, a lone `\r` kept. No line end at all is `lf`.
- Produces `encode(text, ref: Buffer) -> Buffer`: `text` with the BOM and line ends of `ref`.
- `readPreview` adds `notEditable` (string or null) to the `highlight` and `plain` answers.

- [ ] **Step 1: Write the failing tests:**

```js
test("lineDiff rebuilds b from a", ...);        // 200 random pairs over the lines "a".."e", sizes 0-30: applying the ranges to a gives b
test("lineDiff: an insertion between equal blocks is one range", ...); // ["a","b","c"] / ["a","b","x","c"] -> [{ fromA: 2, toA: 2, fromB: 2, toB: 3 }]
test("lineDiff: 50000 lines, all changed, under 2 s", ...);
test("unified is read by DiffView.parse", ...); // one change in 20 lines: 3 context lines each side, one del, one add

const roundTrip = (s) => { const buf = Buffer.from(s); assert.deepEqual(encode(decode(buf).text, buf), buf); };
test("nothing changed: the same bytes", () => {
  for (const s of ["", "\n", "a", "a\nb\n", "a\r\nb\r\n", "a\r\nb", "\ufeffa\r\n", "a\r\nb\nc\r\n", "a\rb\n", "a\r\r\nb\r\n", "\ufeff"]) roundTrip(s);
});
test("crlf: a new line gets CRLF", ...);        // ref "a\r\nb\r\n", text "a\nn\nb\n" -> "a\r\nn\r\nb\r\n"
test("mixed: each existing line keeps its own end, a new one gets LF", ...);
//   ref "a\r\nb\nc\r\n", text "a\nn\nb\nc\n" -> "a\r\nn\nb\nc\r\n"; a changed line keeps it too: text "A\nb\nc\n" -> "A\r\nb\nc\r\n"
test("mixed: a deleted line takes its own end with it", ...); // text "b\nc\n" -> "b\nc\r\n"
test("notEditable", ...);                       // each reason; a NUL after 64 KB; "zażółć" is editable; 2 MB is, 2 MB + 1 is not
test("readPreview says why a file cannot be edited", ...);    // latin-1 bytes: text shown, notEditable set
```

- [ ] **Step 2: Run** `node --test electron/test/line-diff.test.mjs electron/test/edit-text.test.mjs`. Expected: FAIL, `ERR_MODULE_NOT_FOUND`.
- [ ] **Step 3: Implement.** In a mixed file the lines of a changed range take the ends of the removed lines in order; the ones beyond them get LF. The comparison is made on lines without their ends.
- [ ] **Step 4: Run** the same command and `node --test electron/test/file-access.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): text and line ends of an edited file`.

---

### Task 2: Merge three texts

**Files:** Create `electron/merge-text.mjs`, `electron/test/merge-text.test.mjs`. Modify `electron/run-program.mjs`, `electron/test/run-program.test.mjs`, `electron/package.json`.

**Interfaces:**
- `runProgram`'s failure of a program that ran gets `exitCode` (number, or null after a signal) and `truncated`; `code` stays `"EXIT"`.
- Produces `createMerger({ run, tmpRoot, timeoutMs = 10_000 }) -> merge(base, mine, disk)`, three LF texts, resolving to
  `{ pieces, endNewline }` or throwing (git missing, a timeout, exit 128 or more, output cut).
  `pieces`: `[{ text } | { mine, disk }]` in order, every string empty or made of whole lines ending in `\n`; neighbouring `text` pieces are joined. `endNewline`: whether the result ends with a newline.
- Produces `plainText({ pieces, endNewline }) -> string | null`: the merged text; null when there is a conflict.

- [ ] **Step 1: Write the failing tests** (real git through `isolatedRun`):

```js
test("one side only, and both in different places", ...);
test("no common change is a conflict with both sides", ...);   // a/b/c, X, Y -> [{text:"a\n"},{mine:"X\n",disk:"Y\n"},{text:"c\n"}]
test("lines equal at a conflict's start and end are not part of it", ...);
test("one side deleted the lines", ...);                       // { mine: "", disk: "Y\n" }
test("the same change on both sides is no conflict", ...);
test("the final newline is merged apart", ...);
//   "a\nb" / "a\nb\n" / "a\nb" -> "a\nb\n"; "a\nb" / "a\nX" / "a\nb" -> "a\nX"; "a\nb" / "A\nb" / "a\nb\n" -> "A\nb\n";
//   conflict without one: pieces end in "\n", endNewline false
test("marker lines in the texts stay text", ...);              // a base with "<<<<<<< mine", "=======", ">>>>>>> disk" and 9 of each; merged and in conflict
test("a line that ends in \\r, and non-ASCII text", ...);
test("an empty base", ...);                                    // "" / "x\n" / "y\n" -> one conflict
test("200 separate conflicts", ...);                           // git reports 127: all 200 are in pieces
test("the temporary files are private and gone, also after a failure", ...); // mode 0600 (POSIX), tmpRoot empty after success, failure and timeout
test("no git, a timeout and exit 255 throw", ...);
test("runProgram: a failure has its exit code", ...);          // exit 3 -> e.exitCode === 3
```

- [ ] **Step 2: Run** `node --test electron/test/merge-text.test.mjs electron/test/run-program.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** A `mkdtemp` folder under `tmpRoot` is the `cwd`; labels `mine`, `base`, `disk`; `--marker-size` is the longest run of one of `<>=|` in the three texts plus 1, at least 7 (over 1000: throw). A newline is added to each non-empty text that lacks one. Final newline: mine's when it differs from the base's, else disk's; an empty text counts as the base's. `outputLimit` holds all three texts and the markers.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): three-way merge of an edited file through git merge-file`.

---

### Task 3: Write a file safely

**Files:** Create `electron/file-write.mjs`, `electron/test/file-write.test.mjs`. Modify `electron/package.json`.

**Interfaces:**
- Produces `createFileWriter({ backupDir, platform = process.platform, fs = <node:fs/promises> }) -> replaceFile(path, bytes, expected)`.
  `path` is a real path, `expected` the bytes the disk must still hold, or null for "no file". Resolves `{ written: true }` or `{ changed: true }` (nothing written); throws the file system's error with the file as it was.

- [ ] **Step 1: Write the failing tests:**

```js
test("replaces by a rename, keeping the mode", ...);          // 0o754 (POSIX); another inode; no temporary file left in the folder
test("disk differs from expected: nothing is written", ...);  // also when it changes between the temporary file and the rename (fs.rename wrapped)
test("expected null creates; an existing file is { changed }", ...);
test("a read-only file is refused and unchanged", ...);       // 0o444 in a writable folder -> rejects EACCES/EPERM; skipped as root
test("hard links: written in place, both names see it", ...);
test("a folder without write permission: written in place", ...);         // POSIX, skipped as root
test("the rename is refused (EPERM, EBUSY): written in place", ...);      // fs.rename stub; the temporary file is gone
test("in place: a shorter text leaves no tail", ...);
test("in place fails half way: the old bytes are back", ...);             // fs stub: the second write throws ENOSPC; the file equals the old bytes, backupDir is empty
test("putting back fails too: the error names the copy, which stays", ...);
test("the copy is private", ...);                                         // POSIX: 0o600 in a 0o700 folder
```

- [ ] **Step 2: Run** `node --test electron/test/file-write.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Order: `access(path, W_OK)`; then in place when `nlink > 1`, when the owner is not the process's user, or when the group cannot be given to the temporary file; else a temporary file `.<name>.<random>.tmp` in the same folder (`wx`), written, synced, `chmod`ed, the disk compared again, renamed. `EACCES`, `EPERM`, `EBUSY` or `EROFS` from the temporary file or the rename leads to in place. In place: compare, copy the disk's bytes to `backupDir`, write through `r+`, truncate, sync, remove the copy.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): replace a file's bytes without losing the old ones`.

---

### Task 4: Bases and the disk check

**Files:** Create `electron/file-edit.mjs`, `electron/test/file-edit.test.mjs`. Modify `electron/main.mjs` (beside `files:read`; `will-quit`), `electron/preload.cjs`, `electron/package.json`.

**Interfaces:**
- Consumes: `decode`, `encode`, `notEditable`; `createMerger`, `plainText`; `createFileWriter`.
- Produces `createFileEdit({ allowed: (path) => boolean, isNetwork: async (path) => boolean, merge, replaceFile })` with, for `Base = { id: string, text: string }`:
  - `edit(path) -> { base: Base }` or `{ refused: reason }`. Calling it again for the same path keeps the earlier bases.
  - `peek(path, baseId) -> "same" | "changed" | "deleted" | "not-text"`.
  - `refresh(path, text, baseId)` and `save(path, text, baseId, confirmed = null)` resolve one of

    | `status` | more | when |
    |---|---|---|
    | `"same"` | | refresh: the disk is the base |
    | `"saved"` | `base` | save: written; `base` is what the disk has now |
    | `"equal"` | `base` | the disk already has my text |
    | `"merged"` | `text`, `base` (the disk as merged), save also `saved` (Base of what was written) | no overlap |
    | `"conflicts"` | `pieces`, `endNewline`, `base` | overlap; nothing written |
    | `"unmerged"` | `reason`, `base` | the merge threw; nothing written |
    | `"deleted"`, `"not-text"` | `token` | nothing written; save again with `confirmed: token` writes mine |

    A failed write throws. `token` names the state seen: when the disk has changed since, `save` answers for the new state.
  - `end(path)`, `endAll()` drop bases; `idle() -> Promise` settles when no write is running.
- Produces channels `files:edit`, `files:peek`, `files:refresh-edit`, `files:save`, `files:edit-end`; `api.editFile`, `api.peekFile`, `api.refreshEdit`, `api.saveFile`, `api.endEdit`.

- [ ] **Step 1: Write the failing tests** (a temp folder, the real writer, the real merger with git):

```js
test("save: the disk is the base", ...);                 // "saved"; bytes; the new base makes the next peek "same"
test("save and refresh: changed without overlap", ...);  // save writes the merge, returns base (disk) and saved; refresh writes nothing
test("save and refresh: overlap", ...);                  // "conflicts", the disk untouched
test("save after the conflicts are settled: against the returned base", ...); // writes; a further change on disk is found again
test("mine equals the disk", ...);                       // "equal", no write (inode unchanged)
test("my text is the base and the disk changed: the disk's text, without git", ...); // "merged" with merge = () => assert.fail()
test("deleted: asks, then creates; a file that came back is not overwritten", ...);  // token, then a new file on disk -> conflicts or merged, not saved
test("no longer text: asks, then overwrites; other bytes since ask again", ...);
test("no git: unmerged with its reason, nothing written", ...);
test("an older base id still works after saves", ...);   // edit, save, save with the first base id: the disk's change since is merged, not lost
test("the agent writes during every round: 3 rounds, then an error", ...);          // replaceFile stub answering { changed: true }
test("saves of one file run one at a time", ...);        // two at once: the second sees the first's bytes
test("crlf and BOM survive a merge", ...);               // the disk's line ends are the reference
test("refused: a path that was not read, one that leads elsewhere now, a network location", ...); // a link swapped into the parent folder (dirLinkKinds)
test("after end an unknown base id is an error", ...);
```

- [ ] **Step 2: Run** `node --test electron/test/file-edit.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Every call resolves the path again: `localRealpath(path)` must give `path` (for a deleted file: its folder must give its folder). One promise chain per path. `encode`'s reference is the disk's bytes; the base's when the file is deleted or not text. A `{ changed }` from the writer starts the comparison again. In `main.mjs`: `allowed` is `readablePaths.has`; `tmpRoot` is `app.getPath("temp")`, `backupDir` is `<userData>/edit-backups`; `will-quit` waits for `idle()` as it does for the runtimes; a reload calls `endAll()`.
- [ ] **Step 4: Run** the same command, then the unit suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): the disk check, merge and save of an edited file`.

---

### Task 5: The editor's state and the bundle

**Files:** Create `electron/editor/state.mjs`, `electron/editor/languages.mjs`, `electron/editor/index.mjs`, `electron/scripts/build-editor.mjs`, `electron/test/editor-state.test.mjs`, `electron/test/build-editor.test.mjs`. Modify `electron/package.json` (+ lock), `.gitignore`, `.github/workflows/test.yml`, `scripts/ui-check/run.mjs`.

**Interfaces:**
- Consumes: `lineDiff`, `unified` (Task 1); `Base`, `pieces`, `endNewline` (Task 4).
- Produces in `state.mjs`:
  - `createState({ base, extensions = [] }) -> EditorState`; `facts(state) -> { baseId, dirty, conflicts: [{ from, to, disk }] }`. `dirty`: the text is not the base's, or a conflict is open.
  - `handleOf(target) -> Handle`, `target` an `EditorView` or `{ state, dispatch }`.
  - `choiceChange(doc: string, { from, to, disk }, choice: "mine" | "disk" | "both") -> { from, to, insert } | null`.
- `Handle`: `text()`, `facts()`, `applySaved(base)`, `applyMerged(text, base, saved?)`, `applyConflicts(pieces, endNewline, base)`, `keepMine(base)`, `takeDisk(base)`, `choose(index, choice)`, `setLocked(boolean)`, `undo()`, `redo()`.
- Produces the global `FileEditor` with `create({ name, base, onChange, onSave }) -> Handle & { dom, focus(), openSearch(), showConflict(step: 1 | -1), measure(), keepScroll(), restoreScroll(), destroy() }` and `diffText(mine, disk) -> string` (`unified`).
- Produces `buildEditor({ outDir = "renderer/vendor" })`: `editor.js` and `editor.LICENSES.txt`; npm script `build-editor`.

**The base rules** (the heart of this task; each has a test):

| Transaction | In the undo history | Undo brings back |
|---|---|---|
| `applyMerged`, `applyConflicts`, `keepMine`, `takeDisk` | one step of its own (`isolateHistory: "full"`), base = disk | the text **and the base** from before |
| `choose` | one step of its own, base unchanged | the text and the open conflict |
| `applySaved`, and the `saved` part of `applyMerged` | no (`addToHistory: false`) | nothing: undoing typing after a save stands on the saved base |

- [ ] **Step 1: Write the failing tests** (no DOM: `target = { state, dispatch }`):

```js
test("undo of a merge brings back the older base, also after a save", () => {
  const h = edit("a\nb\n");            // base b0
  h.type(0, "1");                      // mine "1a\nb\n"
  h.applyMerged("1a\nB\n", { id: "b1", text: "a\nB\n" }, { id: "b2", text: "1a\nB\n" });
  assert.deepEqual([h.facts().baseId, h.facts().dirty], ["b2", false]);
  h.undo();
  assert.deepEqual([h.text(), h.facts().baseId, h.facts().dirty], ["1a\nb\n", "b0", true]);
  h.redo();
  assert.deepEqual([h.text(), h.facts().baseId], ["1a\nB\n", "b2"]);
});
test("undo of typing after a save keeps the saved base", ...);   // type, applySaved(b1), undo: text of b0, base b1, dirty
test("keepMine and takeDisk are one undo step each, with the base", ...);
test("a merge moves only what changed", ...);                    // a selection in an untouched line stays on it
test("conflicts: my text stays, the clean parts are in, dirty", ...);
test("each choice, and its undo brings the conflict back", ...);
test("typing in my lines stays in the conflict, typing below does not", ...); // to grows at its end only while the range is empty or lacks its newline
test("the last choice leaves base = disk and no conflict", ...);
test("undo past applyConflicts: no conflicts, the older base", ...);
test("choiceChange", () => {
  const run = (doc, from, to, disk, choice) => { const c = choiceChange(doc, { from, to, disk }, choice); return c ? doc.slice(0, c.from) + c.insert + doc.slice(c.to) : doc; };
  for (const [doc, from, to, disk, mine, theirs, both] of [
    ["a\nX\nc\n", 2, 4, "Y\n", "a\nX\nc\n", "a\nY\nc\n", "a\nX\nY\nc\n"],
    ["a\nX", 2, 3, "Y\n", "a\nX", "a\nY", "a\nX\nY"],
    ["a", 1, 1, "Y\n", "a", "a\nY", "a\nY"],
    ["a\nX", 2, 3, "", "a\nX", "a", "a\nX"],
    ["X\n", 0, 2, "", "X\n", "", "X\n"],
    ["a\nXc", 2, 3, "Y\n", "a\nXc", "a\nY\nc", "a\nX\nY\nc"],
    ["", 0, 0, "Y\n", "", "Y\n", "Y\n"],
  ]) assert.deepEqual(["mine", "disk", "both"].map((c) => run(doc, from, to, disk, c)), [mine, theirs, both]);
});
test("a lone \\r and \\r\\n in the text stay as they are", ...);   // the document is made with Text.of(text.split("\n"))
test("locked: typing changes nothing, the app's own transactions do", ...);
test("languages: one file name per language of the spec; an unknown one is null", ...); // .ts .tsx .json .html .css .md .py .yml .xml .sql .java .cpp .cs .go .rs .php .sh .ps1 .toml Dockerfile
test("the build gives one global and the licences", ...);        // into a temp folder: runs in node:vm up to defining FileEditor; LICENSES names @codemirror/state; no "new Worker"
```

- [ ] **Step 2: Run** `node --test electron/test/editor-state.test.mjs electron/test/build-editor.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement `state.mjs`.** One `StateField` holds `{ base: { id, doc: Text }, conflicts }`, set by one effect with a `map` for the conflicts' positions; `invertedEffects` gives the field's value before the transaction. Changes of a merge come from `lineDiff` of the old and the new text, never a replaced document. `applyConflicts` joins my side of every piece and drops the last newline when `endNewline` is false; a range past the end is clamped to it.
- [ ] **Step 4: Implement the view.** Line numbers, history, active line, bracket matching, search panel, `indentWithTab`, highlighting in the colours of the preview (`github-dark`). `Mod-s` calls `onSave`. `onChange` after every transaction that changes the facts or the text. Font size `calc(12.5px * var(--fp-scale, 1))`, 18 px lines scaled the same way. `keepScroll`/`restoreScroll` use `view.scrollSnapshot()`.
- [ ] **Step 5: Implement the build and its callers.** esbuild: `iife`, `globalName: "FileEditor"`, minified, target of the installed Electron's Chrome. Licences from the packages in the metafile's inputs; a package without a licence file fails the build. `prestart` and `predist` run it after `copy-relay`; `run.mjs` runs it before the checks (build into a temporary name, then rename: parallel runs share the file). `.gitignore`: `electron/renderer/vendor/`. `test.yml`: `npm ci --prefix electron` without `--omit=dev` (this Electron version has no install script: its binary is downloaded at the first start only); correct the comment above it.
- [ ] **Step 6: Run** the command of Step 2 and `npm --prefix electron run build-editor`. Expected: PASS; `renderer/vendor/editor.js` under 1.5 MB, `git status` clean of it.
- [ ] **Step 7: Commit** `feat(desktop): the editor bundle, with the base and the conflicts in its undo state`.

---

### Task 6: Edit, save and refresh in the panel

**Files:** Create `electron/renderer/file-edits.js`, `electron/test/file-edits.test.mjs`. Modify `electron/renderer/index.html`, `style.css`, `file-preview.js`, `changes-list.js`, `tree-list.js`, `scripts/ui-check/checks.mjs`; tests `tree-list.test.mjs`, `changes-list.test.mjs`.

**Interfaces:**
- Consumes: the channels of Task 4; `FileEditor` (loaded by a `<script>` element at the first Edit; a failed load shows its error and can be tried again).
- Produces `FileEdits.create({ api, load: async () => FileEditor, ask: (text) => boolean, onChange: (path) => void, platform })`:
  - `start(path, sessionId)`, `get(path) -> Edit | null`, `save(path)`, `refresh(path)`, `cancel(path) -> boolean`, `diskChanged(path)`, `leave(path)` (off screen: an edit without unsaved changes ends), `unsaved() -> [{ path, sessions }]`.
  - `Edit = { path, sessions: Set, handle, busy, note, bar }`; `bar` is null, `"changed"` or `"deleted"`.
- `TreeList.render` and `ChangesList.render`/`renderOther` get `unsaved: (absPath) => boolean`; such a row has the mark `✎`, title `Unsaved changes`.

**Behaviour:**
- Head of the file pane: `Edit`; while editing `Save`, `Refresh`, `Cancel` in its place, and the Markdown toggle is hidden. Edit is disabled with the reason as title: `notEditable`, else the note of a file that cannot be shown.
- Edit goes to File view, or keeps Both. Diff can still be chosen; the buttons stay.
- While a Save or Refresh runs the editor is locked and the buttons are disabled.
- After a save: the file, its diff, the tree's colours and Git changes are read again.
- `paintFile` shows the edit of `cur.path` when there is one, whatever the read said.
- A watched change calls `diskChanged`: with unsaved changes `peek`, and the bar; without, `refresh`, so the editor takes the new text. During a Save it waits for its end. An edit that comes back on screen is checked the same way.
- `deleted` and `not-text` on Save: `ask("<name> was deleted on disk. Create it again with your text?")`, `ask("<name> is no longer a text file on disk. Overwrite it with your text?")`. On Refresh: a note.
- Keys: the panel's capture listener returns without stopping a key aimed at the editor; a bubble listener on the editor's container stops it there, except the keys the capture listener lets through today (Ctrl alone, zoom, Ctrl+N). `Ctrl/Cmd+S` anywhere in the panel saves. `Ctrl/Cmd+F` opens the editor's search when the file pane is the searched one. `Esc` in the editor never leaves it.

- [ ] **Step 1: Write the failing unit tests** of `FileEdits`, with `handleOf` over a plain state as the editor and a fake `api`:

```js
test("save: saved, merged, equal: the base, the text and the note", ...);
test("a failed save keeps the edit unsaved and shows the error", ...);
test("refresh: Up to date; merged into the text, still unsaved", ...);
test("deleted: no answer writes nothing; yes saves with the token", ...);
test("diskChanged: unsaved -> the bar and the same text; saved -> the new text", ...);
test("diskChanged during a save shows no bar for the app's own write", ...);
test("the answer of a slow save lands in its own edit after a switch", ...);   // two paths, the first answers last
test("locked while a save runs", ...);
test("leave ends a saved edit and keeps an unsaved one with its undo", ...);
test("cancel asks only with unsaved changes", ...);
test("two sessions on one path share the edit", ...);
test("two starts at once make one edit", ...);
```

and in the list tests: the mark in each section.

- [ ] **Step 2: Write the failing UI checks** (mode `off`, on `CHANGES_SCENARIO`):
  - `files-edit`: Edit, type, the mark in Files and Git changes, Save, the bytes on disk, the row turns orange, no bar; Cancel with `confirm` answering no and yes; Edit is disabled with its reason for a latin-1 file; a Markdown file opens as source; `vendor/editor.js` is not loaded before the first Edit.
  - `files-edit-switch`: type, pick another file, switch session and back: text, scroll and `Ctrl+Z` still there.
  - `files-edit-disk`: type, change another line on disk: the bar, the text unchanged; Save merges; `Ctrl+Z` and Save bring the disk's line back. Without typing a change on disk shows at the same scroll position.
  - `files-edit-keys`: real key presses: `Esc` leaves the panel open, `Ctrl+F` opens the editor's search, a letter does not reach the composer, `Ctrl+S` saves; at 150 % text size a click puts the caret on the line clicked.
- [ ] **Step 3: Run** `node --test electron/test/file-edits.test.mjs` and the four checks. Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** the same, every `files-*` and `changes-*` check, and the unit suite. Expected: PASS.
- [ ] **Step 6: Commit** `feat(desktop): edit and save a file in the files panel`.

---

### Task 7: Conflicts on screen

**Files:** Modify `electron/editor/index.mjs`, `electron/renderer/file-edits.js`, `file-preview.js`, `index.html`, `style.css`, `electron/test/file-edits.test.mjs`, `scripts/ui-check/checks.mjs`.

**Interfaces:**
- Consumes: `facts().conflicts`, `choose`, `showConflict`, `keepMine`, `takeDisk`, `diffText`.
- Produces: `Edit.whole = { reason, base } | null` (the merge failed: the whole file is asked), `FileEdits.decide(path, "mine" | "disk")`.

**Behaviour:** as the sketch in the spec. Each conflict is a block widget above my lines: `Conflict n of m`, `Mine`, `Disk`, `Both`, the disk's lines, or `deleted` for an empty side; my lines are highlighted. The head shows `N conflicts left` with `‹ ›`; Save and Refresh are disabled, also for `Ctrl+S`. The first conflict is scrolled to. With `whole` the bar says `Not merged: <reason>` with `Keep mine` and `Take disk`, the editor is locked, and the difference (`DiffView` over `diffText(mine, disk)`) shows above it. After either answer Save is the user's next step.

- [ ] **Step 1: Write the failing tests:**

```js
test("conflicts from save and from refresh: nothing saved, Save refused until none is open", ...);
test("unmerged: whole is set; mine keeps the text on the new base; disk takes its text", ...);
test("after Keep mine the disk changes again: the next save finds it", ...);
test("diskChanged with open conflicts only shows the bar", ...);
```

- [ ] **Step 2: Write the failing UI checks:** `files-conflict` (three conflicts: one of each button, the count, `‹ ›`, Save disabled then enabled, the bytes on disk; `Ctrl+Z` brings a conflict back) and `files-conflict-nogit` (the merge fails: the launch gets a `PATH` whose `git` fails for `merge-file`; both answers).
- [ ] **Step 3: Run** both. Expected: FAIL.
- [ ] **Step 4: Implement.** The widgets come from the state field (block decorations may not come from a plugin); their buttons act on `click` and keep the editor's focus.
- [ ] **Step 5: Run** the unit suite and every `files-*` check. Expected: PASS.
- [ ] **Step 6: Commit** `feat(desktop): choose mine, disk or both for each conflict`.

---

### Task 8: Unsaved edits outlive what showed them

**Files:** Modify `electron/renderer/file-edits.js`, `changes-model.js`, `file-preview.js`, `app.js`, `electron/delegation.mjs`, `electron/main.mjs`, `preload.cjs`, `scripts/ui-check/checks.mjs`, `scripts/ui-check/driver.mjs`; tests `file-edits.test.mjs`, `changes-model.test.mjs`, `delegation-main.test.mjs`.

**Interfaces:**
- Produces `quitQuestion(children: number, files: string[]) -> { message, detail } | null` in `delegation.mjs`; `reloadWarning(children, requests, reopens = 0, files = [])`.
- Produces channel `files:unsaved(names: string[])`, sent at every change of the list; main keeps the last one. A file being saved counts as unsaved.
- Produces `FileEdits.onlyIn(sessionIds) -> [path]`, `FileEdits.forget(sessionId)` (discards the edits that had only this session), `FileEdits.setLive(sessionIds)`.
- `ChangesModel.otherRows(data, inside, { limit = 20, unsaved = [] })`: `unsaved` paths that no section lists come first, `{ path, agent: false, edit: true }`, without `✕`.
- Produces `filePreview.unsavedOnlyIn(ids)`, `filePreview.setLive(ids)`.

**Behaviour:**
- A row in Other files for an unsaved edit when it is this session's, or has no live session left, and neither Files (its folder was read and lacks it, or it is outside the session folder) nor Git changes lists it.
- Delete: one question before anything is deleted, in `deleteSessionFlow` and in `deleteChosen` (also for an action card): `These files have unsaved changes made only in the sessions you are deleting:\n<names>\n\nDelete and discard the changes?`. No: nothing is deleted; the card's answer says `Kept: it has unsaved file changes.`
- Quit and close: `quitQuestion`. Only files: `1 file has unsaved changes.` / `N files have unsaved changes.`, detail the names (10, then `and N more`). With sub-sessions both sentences and both details, in one dialog. Reload: `reloadWarning` also says `discards unsaved changes in N files`.

- [ ] **Step 1: Write the failing tests:**

```js
test("quitQuestion: none, children, files, both", ...);       // today's text for children alone stays
test("quitQuestion: 12 files name 10 and \"and 2 more\"", ...);
test("reloadWarning with unsaved files", ...);
test("onlyIn and forget: an edit of two sessions survives the first", ...);
test("an edit whose session is gone is every session's", ...);
test("otherRows: an unsaved edit has a row only when nothing else lists it", ...);
test("the unsaved list is sent when it changes, and counts a running save", ...);
```

- [ ] **Step 2: Write the failing UI checks:** `files-edit-quit` (close the window with an unsaved file: the question, Cancel keeps the window and the text; the driver's launch gets a way to answer `showMessageBoxSync`, unpackaged only, as `COPILOT_RELAY_TREE_DELAY`) and `files-edit-delete` (delete the session: no, then yes; a second session on the same folder keeps the edit).
- [ ] **Step 3: Run** both. Expected: FAIL.
- [ ] **Step 4: Implement.** `setLive` gets `known` in `refresh()` of `app.js`, only from a complete list.
- [ ] **Step 5: Run** the unit suite and every `files-*` check. Expected: PASS.
- [ ] **Step 6: Commit** `feat(desktop): unsaved edits are asked about before they are lost`.

---

### Task 9: README, backlog, a package

**Files:** Modify `electron/README.md`, `docs/superpowers/backlog/2027-01-02-file-explorer-deferred.md`. Create `docs/superpowers/backlog/<date>-file-editor-deferred.md`.

- [ ] **Step 1:** README: editing, the disk check, conflicts, unsaved edits, what cannot be edited, `npm run build-editor`, where the backups are. "The file on show follows the disk" gets the case of unsaved changes.
- [ ] **Step 2:** Build a Linux package (`npm --prefix electron run dist -- --linux AppImage`, no publishing) and check in its `app.asar` that `renderer/vendor/editor.js`, `editor.LICENSES.txt` and the five new main modules are there.
- [ ] **Step 3:** Run the whole unit suite and all UI checks; compare failures with `main`.
- [ ] **Step 4:** Backlog, with the review's open findings: Windows (ACL and alternate streams are not kept by a rename, a file another program holds open, CRLF, read-only attribute), macOS (Finder tags, `Cmd` keys), access lists and extended attributes on Linux, the instant between the last comparison and the rename, a crash during a write in place, a packaged run by hand.
- [ ] **Step 5: Commit** `docs(desktop): editing files in the panel`.
