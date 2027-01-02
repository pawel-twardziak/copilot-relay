# Git changes without manual repositories, refreshed by itself: deferred findings

**Sources:** the task reviews of `feat/git-changes-auto` (Tasks 1 to 4), the final review and the implementers' reports.
Spec: `docs/superpowers/specs/2027-01-02-git-changes-auto-design.md`, plan:
`docs/superpowers/plans/2027-01-02-git-changes-auto.md`. The findings fixed on the branch are not listed. Line numbers
are those of `e496e6d`.

## A. Worth doing first

1. **PowerShell on Windows, `mount` on macOS, starts about every 30 s while the panel is on screen**: each check asks
   the location table, and it is read again after its 30 s TTL (`createLocationTable`, `electron/file-access.mjs:89`;
   `locations`, `electron/main.mjs:2700`). A check takes the last table and does not wait (`latest`), but when no read
   ever succeeded (PowerShell blocked) there is none to give: a check that starts a read waits up to 5 s, so the pause
   is up to 50 s. To measure on the corp PC. Proposal: a longer TTL for the poll, or a remembered failure.
2. **Network locations, two gaps in the automatic check:**
   - without a location table a session folder on a mapped drive is checked every 3 s: `reposOf`
     (`electron/file-tree.mjs:198`) has no `automatic && !locations` guard, `read` (line 229) has one;
   - a recorded repository whose place became a network location later is not asked by the check (the signature refuses
     it), but `list` still reads it on a reload that another difference caused (`readRefused` of `gather`,
     `electron/repo-changes.mjs:124`).

   The check decides with the last table read, so a drive mapped since is seen as one only after the next read.
   Proposal: an `automatic` flag for `reposOf` and for `list`.
3. **The content search restarts on every quiet reload** (`scheduleHits(0)` in `loadList`,
   `electron/renderer/file-preview.js:1199`). With a slow search and an agent that writes all the time, new hits never
   arrive. Proposal: keep a running search while the list of files is the same.

## B. Window and wording

1. **A session folder on a network location says "No git repository in the session folder."** (`electron/renderer/changes-list.js:110`),
   though nobody looked there. **Files** says "Network folders are not read." Proposal: the same text.
2. **An outside repository's name is cut** at the list's width of 260 px ("outside-…", 72 px): the mark "outside the
   session folder" takes the rest (`group`, `changes-list.js:56`; `.fp-group-place`, `style.css`). The full path is in
   the tooltip. Proposal: the mark on a second line.
3. **A repository inside the folder that git refuses to open** (ownership) is left out without a word and is not counted
   in `quiet` (the `catch` in `reposOf`, `file-tree.mjs:198`).

## C. Small behaviour

1. **A third of a check's git starts is `rev-parse --show-toplevel`**, one per repository beside `HEAD` and the status
   (`repoUnder`, `file-tree.mjs:114`). Proposal: cache it per folder by its `.git` entry.
2. **Slow checks after times changed without content**: with optional locks off (`GIT_ENV`, `repo-git.mjs:75`) such
   files are hashed again at every check until somebody runs a plain `git status`. The pauses grow in big repositories.
3. **A passing failure of `git log` leaves its note on screen** until the next difference (`view`,
   `repo-changes.mjs:47`); the signature does not know it.
4. **The colours of Files can lag** when the disk changes between `tree:status` and the list's own read, until the next
   difference (`loadList`, `file-preview.js:1165`). Changes git does not show (an ignored file, an empty folder) do not
   redraw Files.
5. **Touch: a tap can be lost.** Chromium may send the tap's click after the redraw that was put off until the release
   (`release`, `file-preview.js:942`). Read, not reproduced.
6. **A pressed row whose file leaves Git changes during the press empties the pane** instead of going on as its row in
   Files (`renderList` and `afterList`, `file-preview.js`).
7. **During a large `git clone`** the new repository can briefly show an error or many rows.
8. **Accepted in the spec:** a commit by the user in a repository the agent has not worked in takes its files off the
   list; a deep repository whose parent was never opened in Files is not found.
9. **On Linux a window fully covered by another one goes on polling**: Chromium reports no occlusion there
   (`canAsk`, `file-preview.js:250`, looks at `document.hidden`).
10. **A click on a diff or on a file's commits waits its turn** behind the git processes of a running check or reload:
    all of them share one limit of 4 (`gitSlot`, `main.mjs:191`; `limiter`, `repo-git.mjs:90`). The git calls of the
    repository tracker and of the session's other features are not in that limit.

## D. Tests and housekeeping

1. **Not run:** Windows, macOS, the packaged app. On Windows also: PowerShell's time, a session folder given by a short
   name, a record made by the tracker through a junction, many repositories (process starts are slow there).
2. **By hand:** minimise and restore the window, and the check at once on focus (no UI check covers the `focus` and
   `visibilitychange` listeners, `file-preview.js:256`).
3. **Without a test:** the search wiring in main (`rootsOf` after `repoOf`, `main.mjs:2768`); the
   `changes:signature` handler (`main.mjs:2758`); the wiring of the shared limiter and of the quick location table in
   main (`main.mjs:191`); hiding the error of a recovered list, and saying it again after a loud read (`loadList`,
   `file-preview.js:1165`); a chat link read during a quiet reload with nothing selected (`afterList`, line 1215).
