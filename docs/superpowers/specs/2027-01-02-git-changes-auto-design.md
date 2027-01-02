# Git changes without manual repositories, refreshed by itself

Approved 2027-01-02. Size: a small change.

## Intent

Git changes is a view of the git changes in the folder the session works in. Its content follows from the folder and the
agent's work, so there is nothing to add or remove by hand, and it follows the disk without ⟳. (Owner)

## Behaviour

- **No `+` and no `✕`** in Git changes, and no "+ Add repository" in the empty state, which says "No git repository in
  the session folder." `✕` on an opened file in Other files stays: it only takes the file off the list. (Owner; the
  wording and Other files are calls)
- **Listed repositories**, in this order:
  1. the one that contains the session folder;
  2. those inside the session folder: its direct subfolders with a `.git`, and deeper ones once their parent folder was
     opened in Files or the agent edited there. The whole tree is not searched (call);
  3. those outside it where the agent edited a file, marked "outside the session folder". (Owner)
- A session folder such as `~/projects` can hold dozens of repositories, and each would be an empty group
  "No changes.". So a repository **inside** the folder that the agent has not worked in is listed only while it has
  uncommitted changes (or git reports an error for it). The one that contains the session folder is always listed.
  (Owner)
- A repository the agent has not worked in shows uncommitted changes only. Commits are listed from the agent's first
  work there, as today (call).
- **Repositories added by hand earlier**: shown only if one of the three rules lists them. Their records are not
  deleted (call).
- **Refresh by itself** while the panel is on screen and the app window is visible: a file edited, created or deleted,
  a commit, a branch switch or a reset shows within about 3 s, whoever made it. At once when the window gets the focus.
  Today's moments (panel shown, end of a turn, save, ⟳) stay.
- Nothing is redrawn when nothing changed. No loader; the selection, unfolded files and scroll positions stay. Unsaved
  edits are not touched. Files' colours follow at the same moment.

## Approaches

- **A. Ask git at an interval, redraw on a difference (proposed).** One mechanism on all platforms, sees commits and
  edits alike. Costs git calls while the panel is visible.
- B. A recursive watcher on the folder. Immediate, but on Linux it needs a watch per directory, `node_modules` included,
  can reach the system's limit, and still needs a git call per burst.
- C. Watch only `.git`. Cheap, sees commits and misses edits of files, which is half of the request.

## How

- Main: a channel that returns a signature per listed repository: `HEAD` and the `git status` output. The window compares
  it with the last one and calls the existing quiet `reloadList` only on a difference.
- The next check starts 3 s after the previous one ended, never two at once. A slow repository stretches the pause to
  10 times the duration of its check, 60 s at most. An error is shown once and the checks go on.
- A hidden panel, a minimised window and background sessions ask nothing. Network folders are never asked.
- `git status` does not change when an already modified file changes again. The file on show is watched already, and
  another file's diff is read when it is selected, so nothing old is shown.
- Git calls keep the safe flags of `repo-git.mjs`; the repository is never written to, the index included.
- Removed: `changes:add`, `changes:remove`, their preload functions, and `add` / `remove` of `repo-changes.mjs`. Two UI
  checks use `changesRemove` and get another way to reset a record.

## Non-goals

- Git writes. Live updates of folders opened in Files beyond what a difference in git triggers.

## Tests

- Unit: the three rules with a folder in a repository, a folder of several, one outside; an old manual record; the
  signature after an edit, a new file, a commit and a branch switch; no overlapping checks, the longer pause, stop when
  hidden.
- UI: an edit and a commit from outside the app appear without a click and keep the selection and the scroll position;
  no `+` or `✕`; the outside mark.
