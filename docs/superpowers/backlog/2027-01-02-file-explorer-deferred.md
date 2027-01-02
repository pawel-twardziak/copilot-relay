# File explorer, stage 1 (the tree of the session folder, three sections)

What `feat/file-explorer` leaves open. Spec: `docs/superpowers/specs/2027-01-02-file-explorer-design.md`, plan:
`docs/superpowers/plans/2027-01-02-file-explorer-stage1.md`. Stage 2 (editing, saving, conflicts) gets its own plan.

## A. Worth doing first

- **Checks nobody has run**: the unit tests and the UI checks ran on Linux only.
  - Windows: a session folder given with another drive-letter case, a junction in the tree, a mapped network drive
    (`Network folders are not read.`), the colours with `core.autocrlf`, and `files-start` / `files-tree` /
    `files-refresh` themselves;
  - macOS: a folder whose real path differs (`/tmp`, `/var`), names in another Unicode form (`ą` in NFD) between the
    folder's entries and git's list: their colours may be missing;
  - a packaged build: `file-tree.mjs` is in `build.files`, but no package was built.
- **Finding a file by name in the whole folder.** The filter sees only the folders read so far, by the owner's accepted
  design. Proposal: `git ls-files` plus untracked names, asked on demand, as a fourth kind of result.

## B. Window and wording

- The panel's head and its first section are both called "Files" (`index.html`, `.fp-list-head` and the `files`
  section). Proposal: leave the head without a title once stage 2 settles its buttons.
- Rows of the tree are not reachable with the keyboard (`tree-list.js`), as the rows of Git changes before it. Proposal:
  one tab stop per section with arrow keys.

## C. Small behaviour

- Git changes waits for the start points being recorded (`tracker.settled` in `changes:list`): with a very slow
  `git status` at the agent's first call, the list shows its loader that much longer.

## D. Tests and housekeeping

- `broker-sessions.test.mjs` and `broker-stream.test.mjs` fail now and then with "the broker exited with 3": a port race
  in `freePort` of `broker-helper.mjs`, older than this branch. Proposal: start the broker again on another port.
