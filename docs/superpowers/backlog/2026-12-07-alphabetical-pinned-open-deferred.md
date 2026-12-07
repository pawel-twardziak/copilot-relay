# Alphabetical Pinned and Open in app: deferred findings

**Sources:** the final whole-branch review of `feat/alphabetical-pinned-open` (2026-12-07); test runs while
implementing it (2026-12-07).

Spec: `docs/superpowers/specs/2026-12-07-alphabetical-pinned-open-design.md`.

## A. Worth doing first

1. **The name compares with leading whitespace and a trailing `\r`** (`firstLine`, `electron/renderer/ui-state.js:11`;
   `shortTitle`, `electron/renderer/app.js:247`; `byName` in `listModel`).
   - Neither trims the line it finds, so a title whose first text line starts with a space or tab sorts before every
     letter (`" zeta"` before `"alfa"`), while the row hides the whitespace and looks out of order. A CRLF title
     (`"same\r"`) does not tie with `"same"`.
   - A rename in the app cannot cause this: `finish` in the title editor collapses whitespace and trims
     (`input.value.replace(/\s+/g, " ").trim()`). Not verified: whether Copilot's own titles (`name`, `summary` of
     `rpc.sessions.list`) can start with whitespace or carry `\r`.
   - *Proposal:* trim in `byName` (`nameOf(a).trim()`), and take item C1's hoisted collator in the same change.

## B. Window and wording

- **A sorted name is cut at 89 characters** (`nameOf` in `renderList`, `electron/renderer/app.js:5147`).
  - The key is `shortTitle(...)`, which cuts at 89 characters plus "…", so two titles that share their first 89
    characters order by session id, not by the rest of the line. This follows the spec's "the name the row shows";
    rare in practice.

## C. Small behaviour

1. **`localeCompare` with options builds a collator on every comparison** (`byName` in `listModel`,
   `electron/renderer/ui-state.js`).
   - The reviewer measured about 5.2 ms to sort 200 names, against about 0.21 ms with a hoisted `Intl.Collator`;
     `nameOf` also splits the title and does `views.get` on each comparison. At tens of rows in Pinned and Open in
     app it stays under a millisecond per `renderList()`.
   - *Proposal:* a module-level `new Intl.Collator(undefined, { sensitivity: "base", numeric: true })`; optionally
     compute each name once per `listModel` call in a `Map`.

## D. Tests and housekeeping

- **No test pins "Untitled session" as the app's sort key** (`sidebar-trees` in `scripts/ui-check/checks.mjs`). One
  more assertion in its third read would do: an untitled pinned session lands among names around "U".
- **The guard `if (inTree.has(c.sessionId))` in `alphabetical` (`electron/renderer/ui-state.js`) is needed but not
  explained.** In a cycle a sibling's subtree can take a later sibling; the comment says only "inTree also stops a
  cycle".
- **Flaky tests in full `npm test` runs.** Of 11 full runs on this branch, 7 passed and 4 failed on one test each that
  depends on process or file timing (the first of them also on the old Pinned order test, fixed in the same task):
  - `electron/test/job-runner.test.mjs`, "a background grandchild holding the pipes does not delay or change the
    result" (twice): `assert.throws(() => process.kill(grandchild, 0))` after a 300 ms wait.
  - `electron/test/scheduler.test.mjs:262`, "abortAllSync kills a job that ignores SIGTERM right away": the killed
    process is still there when `assert.throws` checks.
  - "flush with nothing pending does not rewrite the file": `notStrictEqual` failed.
  - Each passes when its file runs alone (job-runner and scheduler 3 of 3). `main`'s code passed 4 of 4 full runs,
    and the last 3 branch runs, back to back with 3 `main` runs, all passed; the failures came while other work
    (UI checks, the reviewer's probes) ran on the machine. The branch touches only the sidebar's order.
  - *Proposal:* poll for the process's exit (or the file's state) with a deadline instead of one check after a fixed
    wait.
- **UI check `settings-page` fails on `main` too** ("the sections, in order"): the page shows a section
  "Local models (Ollama)" that the check's expected list does not have. Reproduced on `083a634`'s code on this
  machine; not checked whether the section shows only where Ollama runs.
- **Not verified:** the unit tests under locales other than the reviewer's en-GB and this machine's; the order the
  sidebar shows in the packaged app (checked only through the UI check).
