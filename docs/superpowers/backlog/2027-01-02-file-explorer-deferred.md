# File explorer, stage 1 (the tree of the session folder, three sections)

What `feat/file-explorer` leaves open. Spec: `docs/superpowers/specs/2027-01-02-file-explorer-design.md`, plan:
`docs/superpowers/plans/2027-01-02-file-explorer-stage1.md`. Stage 2 (editing, saving, conflicts) has its own plan and
backlog: `2027-01-02-file-editor-deferred.md`.

Fixed on the branch (final review): a network location mounted inside a listed folder is not looked into; git runs for
at most 4 repositories at a time and overlapping refreshes share an answer (`statesOf` in `file-tree.mjs`); text
selected in the file or the diff stays when a refresh reads the same text.

Settled by stage 2 (`feat/file-editor`): a Linux package was built, and `file-tree.mjs` is in its `app.asar`.

## A. Worth doing first

- **Checks nobody has run**: the unit tests and the UI checks ran on Linux only.
  - Windows: a session folder given with another drive-letter case, a junction in the tree, a mapped network drive
    (`Network folders are not read.`), the colours with `core.autocrlf`, and `files-start` / `files-tree` /
    `files-refresh` themselves;
  - macOS: a folder whose real path differs (`/tmp`, `/var`), names in another Unicode form (`ą` in NFD) between the
    folder's entries and git's list: their colours may be missing;
  - a packaged build run by hand (see D in the stage 2 backlog).
- **A session folder given with a Windows short name** (`C:\Users\RUNNER~1\...`): the colours work since
  `fix/tree-short-names` (`relOf` in `file-tree.mjs`; the Windows unit tests of v0.56.0 found it), but git names the
  repository with the long name, so the window compares two spellings: the weaker mark between Files and Git changes, and
  the agent's `●`, can be missing. Proposal: give `tree:read`'s `real` with long names (`realpath.native` after
  `localRealpath` has let the path pass).
- **Finding a file by name in the whole folder.** The filter sees only the folders read so far, by the owner's accepted
  design. Proposal: `git ls-files` plus untracked names, asked on demand, as a fourth kind of result.
- **Many repositories under one session folder** (`status` in `file-tree.mjs`, `turnEnded` in `file-preview.js`). Every
  refresh, so every turn's end, still asks git about each repository in the folders read so far, 4 at a time: with
  dozens of big ones the colours come late. Not timed with real repositories. Proposal: at a turn's end ask only the
  containing repository and those under open folders.
- **Git changes waits for the session folder's first level** (`loadList` in `file-preview.js`): it awaits
  `store.open(cwd, "")` with the list, and `tree:read` has no timeout, so a hanging folder hides Git changes too.
  Proposal: draw the list when it comes and run the selection step again once the root is read.

## B. Window and wording

- The panel's head and its first section are both called "Files" (`index.html`, `.fp-list-title` and the `files`
  section). Stage 2 added no button there and left the title. Proposal: leave the head without a title.
- Rows of the tree are not reachable with the keyboard (`tree-list.js`), as the rows of Git changes before it. Proposal:
  one tab stop per section with arrow keys.
- A broken link in the tree opens as "This file is deleted." (`readNote` in `file-preview.js`).

## C. Small behaviour

- Git changes waits for the start points being recorded (`tracker.settled` in `changes:list`): with a very slow
  `git status` at the agent's first call, the list shows its loader that much longer.
- A session folder that is gone is read again after every turn (`preload` in `tree-store.js` forgets an automatic read
  that failed; `refresh` in `app.js` calls it). Proposal: remember the failure until the session's tree is shown.
- A session folder given through a symbolic link (`file-preview.js`), by reading, no UI check covers it:
  - the weaker mark in Git changes is missing for a file selected in Files (`ChangesModel.locate` compares by text), and
    ‹ › do not start from a selection made by a search hit (its key has the real path);
  - a selection stored by an older version can be dropped when the panel attaches before the folder's real path is known
    (`migrateSel` in `attach`). Proposal: migrate in `afterAttach`.
- ⟳ pressed while an attach still reads leaves `restore.treeRead` unset (`readAll`): a section whose stored scroll
  position is out of reach now jumps to its end at every redraw until the next selection.
- The tree asks `git status` in every repository found in a folder that was read, also one the agent never touched; the
  safe flags apply, but a repository's own clean filters can run there.

## D. Tests and housekeeping

- `broker-sessions.test.mjs` and `broker-stream.test.mjs` fail now and then with "the broker exited with 3": a port race
  in `freePort` of `broker-helper.mjs`, older than this branch. Proposal: start the broker again on another port.
