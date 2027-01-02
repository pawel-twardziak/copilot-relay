# File explorer, stage 2 (editing, saving, conflicts): deferred findings

**Sources:** the task reviews of `feat/file-editor` (Tasks 1 to 9), the final review and the implementers' reports. Spec:
`docs/superpowers/specs/2027-01-02-file-explorer-design.md` (Stage 2), plan:
`docs/superpowers/plans/2027-01-02-file-explorer-stage2.md`. The findings fixed on the branch are not listed. Line
numbers are those of `edc4068`.

## A. Worth doing first

1. **Nothing was run on Windows.** The unit tests, the UI checks and the package ran on Linux only. To try:
   - ACLs, alternate data streams and the Hidden and System attributes are not kept by a rename (`replaceByRename`,
     `electron/file-write.mjs:96`);
   - a file that another program holds open: the rename is refused and the file is written in place;
   - a file whose ACL denies writing, and one with the read-only attribute (`replaceExisting`, `file-write.mjs:154`):
     the save must fail and keep the edit;
   - CRLF and mixed line ends with `core.autocrlf`, and `git merge-file` from Git for Windows (`merge-text.mjs`);
   - the removal of a new file that could not be written compares `dev` and `ino` (`isAt`, `file-write.mjs:62`); if
     `handle.stat` and `lstat` differ there, the file stays;
   - a save over 30 s after the last one must not wait for PowerShell: the edit calls answer from the last table of
     network drives and a new one is read meanwhile (`latest` of `createLocationTable`, `file-access.mjs`). Accepted: a
     drive letter that became a network drive since is seen only after the next read that succeeds, and a fixed drive
     that is new since the last good table is refused for edits while the reads fail. Without any table (PowerShell
     blocked) an edit call can still wait up to 5 s, with the editor locked and nothing on screen that says so;
   - sign-out and shutdown with unsaved edits: whether the window's `close` comes at all is not known (`confirmLeaving`,
     `main.mjs:3105`);
   - `Ctrl+S`, `Ctrl+F` and the conflict buttons in the real window. `files-edit-reload-late` is skipped there (it needs
     `SIGSTOP`);
   - the tests that depend on how Windows behaves: in `test/file-write.test.mjs` "creating fails after another file took
     the name", "creating fails half way" and "the temporary file cannot be written" (they need the same `dev` and `ino`
     from `handle.stat` and `lstat`, and the removal of an open file); in `test/build-editor.test.mjs` "without esbuild
     or CodeMirror" (a junction, a short temp path); `test/merge-text.test.mjs` and `test/file-edit.test.mjs` with Git
     for Windows.

   Proposal: one pass over this list on the corp PC before the feature is relied on there.
2. **Nothing was run on macOS.** To try: Finder tags and other extended attributes after a save (a rename drops them),
   the `Cmd` keys (`Cmd+S`, `Cmd+F`, `Cmd+Z`, `Cmd+Q`, `Cmd+W`), closing the window and opening a new one (`closed` in
   `createWindow`, `main.mjs:3070`, then `activate`), and quit, where `before-quit` comes before `close`. Read in the
   source, not run: `Ctrl+N` in the editor moves the cursor down, as everywhere on macOS, and also opens **New session**
   (the `keydown` listener at `renderer/app.js:6780` takes `Ctrl` as well as `Cmd` and does not look at
   `defaultPrevented`). Proposal: one pass over this list on a Mac before a macOS build is offered; on macOS that
   listener takes `Cmd+N` only, as the one for `Cmd+F` below it does.
3. **Unsaved text is lost without a question** when the window's page crashes (`render-process-gone`, `main.mjs:3042`),
   when it is reloaded from inside the developer tools (`did-navigate`, `main.mjs:3041`, runs after the fact), and when
   the app is killed (a second `SIGTERM` ends it also with the question open, seen on Linux). The spec excludes edits
   that survive a crash. Proposal: a `beforeunload` guard in the page covers the developer tools. Take care: in Electron
   such a guard also silently cancels closing the window and **View → Reload** unless main handles
   `will-prevent-unload`. For a crash the owner decides whether drafts on disk are wanted.
4. **A rename does not keep access lists and extended attributes on Linux either** (`replaceByRename`,
   `file-write.mjs:96`). With a POSIX ACL the group bits of the mode are the mask, so the owning group can gain access
   (header of the file). Node has no call that reads them. Proposal: decide whether every save should be a write in
   place (keeps them all, but a crash can leave half a file, with a copy), or keep the rename and accept the limit.
5. **A backup that stays is never mentioned after a crash** (`writeInPlace`, `file-write.mjs:121`). The app dies during
   a write in place: the file is half written, its old content is in `userData/edit-backups`, and nothing says so.
   Nothing ever clears the folder. Proposal: at start, log and show the files left there, with **Open folder**.
6. **A file that grew large is read whole** by **Refresh** and **Save** (`readDisk` with `whole`, `file-edit.mjs:76`,
   called at lines 119 and 167). A log that an edit was opened on while small can make main read up to 2 GiB (above
   that `readFile` refuses with `ERR_FS_FILE_TOO_LARGE`) only to answer "not-text". Measured in review: a 1.9 GB file
   takes about 0.75 s to read and 0.8 s of blocking hash. Proposal: over a limit refuse **Save** and **Refresh** with a
   clear error. The disk check compares bytes, never times.

## B. Window and wording

1. **A disk file over 2 MB is called "no longer a text file"** (`save` and `refresh`, `renderer/file-edits.js`), in the
   question and in the note. Accepted for the plan. Proposal: give the reason `notEditable` returned.
2. **The head wraps to three rows** while editing in a panel of about 450 px (`.fp-head`, `style.css`).
3. **A long failure reason wraps to five lines** beside the edit bar in a narrow panel (`.fp-edit-bar`).
4. **The row of a link to another file has no `✎`**; the row of its target has (`tree-list.js:33`).
5. **Edit from Diff view or from rendered Markdown opens at line 1** (`previewLine`, `file-preview.js:453`).
6. **A search hit's line can be off** in an edited file by the lines the edit added (the hits are of the disk's text).
7. **After a search hit opens in the editor the focus stays on the hit's row** (`select`, `file-preview.js`).
8. **"Files" is still the panel's title and the first section's name** (B in the stage 1 backlog).

## C. Small behaviour

Text and merge:

1. **Anchorless stretches over 1,000,000 line pairs keep line ends by position** (`lineDiff`, `line-diff.mjs:28`), so
   in a very large mixed file an end can move to a neighbouring line. The limit is per range, with no total budget; a
   reviewer timed about 3 s for 2 MB of very short lines.
2. **A `\r` typed or kept at the end of a line** is written before the line end and read back as CRLF (`decode`,
   `edit-text.mjs`). After a save the edit stands on the sent text, so it does not stay unsaved.
3. **Alt+Up / Alt+Down past a line with a lone `\r`** turns it into a line break (CodeMirror's move line). Read in its
   source, not run. Undo takes it back.
4. **"Both" drops an empty last line of mine** when the merge ends without a newline (`choiceChange`,
   `editor/state.mjs:104`).
5. **The whole-file difference stops at 20,000 lines**, removed lines (mine) first; in a fully different big file the
   disk's side is not seen. The legend says it is cut.
6. **Its scroll position is lost** after another file was on screen (`syncWhole`, `file-preview.js:386`).
7. **An undo after "both are the same" can be a step without a visible change** (`keepMine`, `editor/state.mjs:160`).
   Chosen so that the agent's change is never dropped silently.

Disk check:

8. **A path that cannot be read counts as deleted** (`exists`, `file-edit.mjs:61`): `localRealpath` answers null for
   any `lstat` error. Save then asks to create the file again, and the create fails or never gets past "keeps changing".
9. **My own saved text over 2 MB is "not-text" against an older base** (`readDisk`, `file-edit.mjs:80`), after an undo.
   A save has no size limit; such a file cannot be edited again afterwards.
10. **Two spellings of one file on a file system that ignores case (macOS) are two edits** (`keyOf`,
    `file-edits.js:47`, folds case on Windows only). The writer's comparison still guards the file.
11. **A change in the instant between the last comparison and the rename, the write in place or the putting back of the
    old bytes is overwritten** (header of `file-write.mjs`). Not closable from Node.
12. **A crash during a write in place leaves half a file**, the old bytes are in `edit-backups` (see A5).
13. **Merge copies of a killed app stay in the OS temp folder** (`createMerger`, `merge-text.mjs`), in a private folder.
    They are not cleared at start, which could hit another running instance.
14. **A failed removal of the temporary folder replaces the merge's own error** (`finally`, `merge-text.mjs:118`).
15. **When putting the old bytes back fails, that second reason is not in the message** (`file-write.mjs:141`).
16. **A new file that failed is not checked again between removal tries** (`remove`, `file-write.mjs:52`): another file
    that took its name within 500 ms would be removed.
17. **A failed look at the disk is not shown while the whole-file question is open** (`syncEdit`, `file-preview.js:429`).

18. **Cancel is refused while a save or refresh runs** (`cancel`, `renderer/file-edits.js:272`). One that never returns
    (a disk that does not answer) keeps the editor locked, and the only way out is to copy the text. Proposal: after
    some seconds offer **Stop waiting**: it unlocks the editor with its text still unsaved, a late answer is dropped,
    and the next look at the disk says what was written. Main runs the calls of one file in turn (`inTurn`,
    `file-edit.mjs:50`), so a new save still waits for the one that hangs; the note has to say so.

Keys:

19. **Zoom from a conflict's button moves the focus into the text** (`editor/index.mjs:99`). Proposal: note
    `defaultPrevented` in a capture listener.
20. **Ctrl+Backspace from a conflict's button deletes at the cursor** (same listener and `ignoreEvent`,
    `editor/conflicts.mjs`). Undo takes it back.

Quit, reload and delete (`main.mjs`, `confirmedReload`, line 3117):

21. **`windowReloads--` can tell a parent "the window was reloaded meanwhile"** when a child's start fails around a
    Cancel of the second question (line 3130). Proposal: count only once the reload happens, with a flag for the wait.
22. **`session:exit` after that Cancel also goes to a sub-session opened again during the wait** (line 3131). Whether
    the parent hears of the stopped sub-sessions is not checked.
23. **The second reload question compares names, not paths** (line 3129): a file saved in the wait and another of the
    same name edited then is not asked about.
24. **A file named in the delete question, saved and typed in again before the delete ends, is discarded** (`forget`,
    `file-edits.js:295`). Accepted.

Watching the file on show:

25. **`files:watch` does not check where the folder leads now** (`main.mjs:2820`, it looks only at `readablePaths`).
    When a folder read earlier is replaced by a link to a network location, a click on the file's row makes main touch
    that location although `files:read` refused it. Called from `file-preview.js:345`, `680`, `727` and `770`. Proposal:
    resolve the path in the handler and refuse as `files:read` does.
26. **A folder that is deleted and created again is not watched** (`fs.watch` fails on a missing folder and is not tried
    again): the edit bar misses the new file until it is selected again. The next save still compares with the disk.

## D. Tests and housekeeping

1. **A packaged run by hand.** The Linux AppImage of `edc4068` was built; the unpacked app opened its window under Xvfb
   and loaded `vendor/editor.js` from `app.asar`, asked over DevTools. Not done: the **Edit** click with a real session,
   a save, a merge and the quit question in a package; the AppImage file itself; the `deb`.
2. **Keys and screen reader:** real `Ctrl+Q`, `Ctrl+W` and `Ctrl+R` were not pressed (the checks click the menu items
   and call `close()`); no screen reader was run over the editor, the edit bar or the conflict blocks.
3. **Not tried:** selecting and copying the disk's lines out of a conflict block; a quit or reload with running
   sub-sessions and unsaved files together (the texts have unit tests only); the `asking` guard of `confirmLoss` with a
   real open dialog.
4. **Test gaps:** no test reaches `MAX_DEPTH` (`line-diff.mjs:6`); the cut-output test of the merge covers only exit 0
   and matches any "merge" (`test/merge-text.test.mjs:114`); no test for a missing esbuild platform binary
   (`scripts/build-editor.mjs`); the packaging test does not see an import whose name is not a literal.
5. **The UI driver's `close()` leaves the app running** when reading the answers file throws (`scripts/ui-check/driver.mjs:402`).
6. **`EDIT_MAX` repeats `HIGHLIGHT_MAX`** (`edit-text.mjs:6`, `file-access.mjs:211`).
7. **A comment line over 130 characters** (`editor/state.mjs:27`).
8. **Flaky UI checks:** `log-keeps-place` (also alone; on 2027-01-02 it passed 5 of 8 on `main` and 4 of 8 on this
   branch, the same assertion), `baseline-live` and
   `context-on-load` (parallel runs only: Xvfb did not come up), `slot-per-session` (once, broker connect timeout). `action-card`, `comms-narrow` and
   `signal-kills-copilots` (in parallel) fail on `main` too, as does the port race of `broker-shutdown.test.mjs`.
