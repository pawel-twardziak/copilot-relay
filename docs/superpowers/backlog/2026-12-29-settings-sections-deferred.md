# Settings as a list of sections: deferred findings

**Sources:** the final whole-branch review (Fable 5.2, medium) of `feat/settings-sections` (031ea1b). There is no spec or
plan: the owner approved the design in the conversation. The review's other findings were fixed on the branch.

## A. Worth doing first

None new. `2026-11-26-settings-page-deferred.md` A1 (a waiting session is invisible under the window) still stands.

## B. Window and wording

1. **A session that finishes starting closes Settings** (`activate`, `electron/renderer/app.js`). A new session or a fork
   started before ⚙ closes the window when it is shown; what was being typed is saved. An open still loading is cancelled.
   Kept as it is (noted in the comment). Proposal, if it annoys: show the session under the window and leave it open.

## C. Small behaviour

2. **A value that cannot be saved keeps all fields from being read again** (`load` of `settingsPage`, `app.js`). Until it is
   corrected, reopening Settings shows the fields as they were left (the Ollama and storage lines too).

## D. Tests and housekeeping

3. **Test gaps:** the job form drawn again while its save runs (`f.saving`, `schedules.js`), an open cancelled by `close()`
   during its load, the flush on `beforeunload` (the reviewer's probe passed).
4. **`signal-kills-copilots` fails when UI checks run in parallel** (on `main` too; alone it passes): `inWork` in
   `scripts/ui-check/checks.mjs` looks for `RUNTIME_PATH` among all processes, so it finds the runtimes of other runs.
   Proposal: look only for this launch's process groups. `action-card`, `comms-narrow` and the flaky `log-keeps-place`
   fail on `main` too.
5. **Not verified:** Windows, macOS, the packaged app and the corp PC; a native `confirm()` (Delete template, Restore
   default, pasted images, broker), the folder picker and native select or number popups in the window; a real Ctrl+Q with
   a text being typed; a screen reader; a live Ollama in Local models.
