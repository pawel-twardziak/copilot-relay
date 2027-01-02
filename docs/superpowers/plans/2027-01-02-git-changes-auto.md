# Git Changes Auto Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Git changes lists the right repositories by itself, without `+` and `✕`, and follows edits and commits without ⟳.

**Architecture:** Main decides which repositories are listed (`file-tree.mjs` finds them, `repo-changes.mjs` applies the rules) and gives a short signature of their git state. A small timer module in the window asks for that signature while the panel is on screen and calls the existing quiet `reloadList` on a difference.

**Tech Stack:** Electron, plain JS, git CLI, `node --test`, `scripts/ui-check`.

**Spec:** `docs/superpowers/specs/2027-01-02-git-changes-auto-design.md`

## Global Constraints

- Start only after `feat/file-editor` is merged to `main`, on a new branch `feat/git-changes-auto`. Line numbers are left out on purpose: that branch still moves them. Find code by symbol.
- Window text, exact: `No git repository in the session folder.`, `outside the session folder`, `No changes in the repositories of the session folder.`
- Next check 3000 ms after the previous one ended, or 10 times its duration if that is longer. Never two at once.
- A hidden panel, a hidden window (`document.hidden`) and background sessions ask nothing. Network folders are never asked.
- Git only through `repo-git.mjs` with its flags; no writes, the index included.
- No search of the whole tree, no file system watcher.
- Renderer: classic scripts, no new CSP source. A new renderer script goes into `index.html`.
- Linux, Windows, macOS. Tests that compare paths with git's output use `realpathSync.native`.
- UI checks that already fail on `main`: `action-card`, `comms-narrow`, `signal-kills-copilots`.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Addition to the spec (confirmed by the owner 2027-01-02)

A session folder such as `~/projects` can hold dozens of repositories, and each would be an empty group "No changes.". So a repository **inside** the folder that the agent has not worked in is listed only while it has uncommitted changes (or git reports an error for it). The one that contains the session folder is always listed. Task 1 adds this to the spec.

## Review Focus

- Dozens of repositories in the session folder: at most 4 git processes at a time, and the pause grows with the duration. Tasks 2 and 4.
- The session is switched, or the panel hidden, while a check is running: its answer causes no reload of the other session. Task 4.
- A repository disappears or is created (`rm -rf`, `git clone`, `git init`) in the session folder while the panel is open: the list follows. Task 2.
- The user is editing a file or has text selected when a refresh comes: the edit, the cursor and the scroll position stay. Task 4.
- A short Windows folder name or a linked session folder: a repository inside is not marked as outside. Task 1.

## Files

| File | Responsibility |
|---|---|
| Modify `electron/file-tree.mjs` | `reposOf`, `rootsOf`: the repositories in and around a session folder |
| Modify `electron/repo-changes.mjs` | the listing rules, `place`, `signature`; `add` and `remove` go |
| Modify `electron/main.mjs`, `electron/preload.cjs` | channels |
| Modify `electron/repo-records.mjs`, `repo-track.mjs`, `repo-git.mjs`, `history.mjs` | code left without a caller goes |
| Create `electron/renderer/changes-poll.js` | when to ask; no DOM, no api |
| Modify `electron/renderer/tree-store.js` | `repos(cwd)` |
| Modify `electron/renderer/changes-list.js`, `file-preview.js`, `index.html`, `style.css` | buttons go, the outside mark, the poll's wiring |
| Modify `electron/test/*`, `scripts/ui-check/checks.mjs` | tests |

---

### Task 1: The repositories are listed by rule

**Files:** Modify `electron/file-tree.mjs`, `electron/repo-changes.mjs`, `electron/main.mjs` (`changes:list`, `createChangesSearch`), `electron/preload.cjs`, the spec. Test `electron/test/file-tree.test.mjs`, `electron/test/repo-changes.test.mjs`.

**Interfaces — Produces:**
- `fileTree.reposOf(cwd, rels = []) -> Promise<{ real: string | null, own: string | null, inside: string[] }>`: `real` the folder's real path, `own` the root of the repository containing it, `inside` the other roots found. Every root is remembered for `knowsRoot`.
- `fileTree.rootsOf(cwd) -> string[]`: the remembered roots.
- `changes.list(sessionId, cwd = null, rels = []) -> { repos, loose, opened, quiet }`. Each repo view gains `place: "own" | "inside" | "outside"`. `quiet`: how many repositories were left out for having no changes.
- `api.changesList(sessionId, cwd, rels)`; main passes `rels` through as `Array.isArray(rels) ? rels : []`.

- [ ] **Step 1: Write failing tests for `reposOf`** in `file-tree.test.mjs`, on real temp repositories:
  - a folder with repositories `a`, `b`, a plain folder `c` and `c/deep` a repository: `reposOf(dir)` gives `own: null`, `inside` = roots of `a`, `b`; `reposOf(dir, ["c/deep"])` adds `c/deep`;
  - a subfolder of a repository: `own` is that repository, `inside: []`;
  - a repository with a repository in the direct subfolder `sub`: `own` and `inside: [sub]`, no root twice;
  - a direct subfolder that is a link to a repository elsewhere: not in `inside`;
  - a network folder: `{ real: null, own: null, inside: [] }` and the git spy has no call;
  - `reposOf(dir, ["../x"])` rejects with `Invalid path`;
  - `knowsRoot(dir, rootOfA)` is true afterwards.
- [ ] **Step 2: Run** `node --test electron/test/file-tree.test.mjs`. Expected: FAIL, `reposOf is not a function`.
- [ ] **Step 3: Implement `reposOf` and `rootsOf`.** Direct subfolders: one `readdir` in main, then `lstat` of `<sub>/.git`, skipping links and network locations. So a new clone is found without the window reading the tree. Given `rels` go through the same real-path and `isInside` checks as in `status`; share that code. `real` is passed through `fs.promises.realpath` after `localRealpath` allowed it, which gives Windows long names. A failure at one subfolder leaves out that one only.
- [ ] **Step 4: Write failing tests for `list`** in `repo-changes.test.mjs`:
  - order and place: own, then inside sorted by root, then outside in the order recorded;
  - an auto record outside the folder has `place: "outside"`;
  - a `manual` record outside with `touched: []` is not listed and is still in the store; with `touched: ["x"]` it is listed; inside the folder it is listed;
  - an unrecorded clean repository inside: left out, `quiet: 1`; with an untracked file: listed, `unrecorded: true`, `quiet: 0`; a recorded clean one: listed;
  - a clean own repository is listed;
  - a session folder reached through a link (on Windows also its short name, when there is one): a recorded repository in it has `place: "inside"`;
  - `reposOf` rejecting: the recorded auto repositories are still listed;
  - without `cwd`: auto records, `place: "own"` for each (nothing to compare with).
- [ ] **Step 5: Run** `node --test electron/test/repo-changes.test.mjs`. Expected: the new tests FAIL.
- [ ] **Step 6: Implement in `createChanges`.** `unrecorded()` becomes one function that returns the records to show with their `place`; compare roots with `sameRoot`, and use `isInside(root, real)` for recorded ones `reposOf` did not find. `list` and Task 2 both use it. In main, `createChangesSearch`'s `session` awaits `repoOf` as now and then adds every root of `fileTree.rootsOf(cwd)`, so files of inside repositories are searched.
- [ ] **Step 7: Add the "Addition to the spec" paragraph to the spec** under Listed repositories, and change its network line to "never asked".
- [ ] **Step 8: Run** `npm test`. Expected: PASS.
- [ ] **Step 9: Commit** `feat(desktop): git changes lists the repositories of the session folder by itself`.

### Task 2: A signature of the git state

**Files:** Modify `electron/repo-changes.mjs`, `electron/main.mjs`, `electron/preload.cjs`. Test `electron/test/repo-changes.test.mjs`.

**Interfaces — Consumes:** Task 1's record function. **Produces:**
- `changes.signature(sessionId, cwd = null, rels = []) -> Promise<string>` (a sha256 hex).
- `changes.list(...)` also returns `signature`, built from the same git reads as its list, equal to what `signature()` gives for the same state.
- Channel `changes:signature`, `api.changesSignature(sessionId, cwd, rels)`; it checks `knownSession` and `knownFolder` and awaits `tracker.settled` as `changes:list` does.

- [ ] **Step 1: Write failing tests.** With one repository, `signature()`:
  - equals `list().signature`, and is the same twice in a row;
  - differs after each of: a new file, an edit of a clean file, a deletion, a commit, `git reset --hard HEAD~1`, a switch to a branch with another commit;
  - differs after `store.touch` and after `store.addLoose` (the ● marks follow during a turn);
  - is the same after `store.addOpened`;
  - differs when a repository appears in a plain session folder and gets an untracked file, and again when it is deleted;
  - with a repository whose git call fails: resolves, and is the same twice;
  - with 12 repositories and a counting git: never more than 4 `status` calls at once;
  - with an `allow` that refuses a recorded root: no git call for that root.
  - After a check, the bytes of `.git/index` are unchanged.
- [ ] **Step 2: Run** `node --test electron/test/repo-changes.test.mjs`. Expected: FAIL, `signature is not a function`.
- [ ] **Step 3: Implement.** One `readState(rec) -> { head, status, error }` serves `view` and `signature`, at most 4 repositories at a time. The hash covers, per shown record in order, `root`, `place`, `head`, the status list, the error text and the record's `at` and `touched`, then `loose` and `quiet`. Repositories left out as quiet count only through `quiet`. `allow` of `createChanges` is now this check; main passes `allowAutomatic`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): a signature of the listed repositories' git state`.

### Task 3: No `+`, no `✕`, and the outside mark

**Files:** Modify `electron/renderer/changes-list.js`, `file-preview.js`, `tree-store.js`, `index.html`, `style.css`; `electron/main.mjs`, `preload.cjs`, `repo-changes.mjs`, `repo-records.mjs`, `repo-track.mjs`, `repo-git.mjs`, `history.mjs`. Test `changes-list.test.mjs`, `tree-store.test.mjs`, and the tests of what is removed; `scripts/ui-check/checks.mjs` (`changes-records`).

**Interfaces — Consumes:** `place`, `quiet` (Task 1). **Produces:** `store.repos(cwd) -> string[]` in `tree-store.js`: the rels of the folders with a `.git` among everything read, taken out of `askStatus`.

- [ ] **Step 1: Write failing tests** in `changes-list.test.mjs` and `tree-store.test.mjs`:
  - no group head has a `button`, recorded or not;
  - `place: "outside"`: the head has a `.fp-group-place` span with `outside the session folder`; the other places have none;
  - `repos: [], quiet: 0`: the text is `No git repository in the session folder.` and there is no button; `repos: [], quiet: 2`: `No changes in the repositories of the session folder.`;
  - an unrecorded group's title ends with `Tracking starts with the agent's first tool call.` for `own` and `Tracking starts with the agent's first edit here.` for `inside`;
  - `store.repos(cwd)` gives `["a", "c/deep"]` after the root and `c` were read, `[]` for an unread folder.
- [ ] **Step 2: Run both files.** Expected: FAIL.
- [ ] **Step 3: Implement.** Remove `on.add`, `on.remove`, `removable`, `addRepo`, `removeRepo` and the `+` in `index.html`. `loadList` passes `store.repos(v.cwd)` to `changesList`. `.fp-group-place` is muted, normal weight, does not shrink before the name. `renderOther`'s `✕` stays as it is.
- [ ] **Step 4: Remove what has no caller now, with its tests:** channels `changes:add`, `changes:remove`; `changesAdd`, `changesRemove`; `add`, `remove` and `createdAt` of `createChanges`; `allowClicked`; `removeRepo`; `forgetSeen`; `headAt`; `sessionCreatedAt`. Check each with `grep -rn <name> electron scripts --exclude-dir=node_modules`: no hit may remain. Tests that used `removeRepo` only as a tool use `forget` instead.
- [ ] **Step 5: Change the UI check `changes-records`:** drop the three parts that remove the repository; keep that a replay leaves one repository with the same `at`. Update its comment.
- [ ] **Step 6: Run** `npm test` and `node scripts/ui-check/run.mjs changes-records changes-browser`. Expected: PASS, both checks `ok`.
- [ ] **Step 7: Commit** `feat(desktop): git changes has nothing to add or remove by hand`.

### Task 4: The list follows the disk

**Files:** Create `electron/renderer/changes-poll.js`, `electron/test/changes-poll.test.mjs`. Modify `index.html` (before `file-preview.js`), `file-preview.js`, `scripts/ui-check/checks.mjs`.

**Interfaces — Consumes:** `api.changesSignature`, `signature` of `changesList`, `store.repos`. **Produces:**

```js
// ask() -> Promise<string>; onDifference() once per difference; canAsk() -> boolean
ChangesPoll.create({ ask, onDifference, canAsk, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout })
// -> { start(), stop(), kick(), seen(signature), get asked() }   asked: how many times ask() was called
```

`start` forgets the known signature and plans a check; `stop` ends everything and makes a running check's answer void; `kick` checks now, or right after the running one; `seen` stores the signature of a list just drawn and makes a running check's answer void (it may be older), while the checks go on.

- [ ] **Step 1: Write failing tests** in `changes-poll.test.mjs` with a fake clock and timers:
  - the first check is 3000 ms after `start`; the next one 3000 ms after the answer; with a check that took 1000 ms, 10 000 ms after it;
  - the same signature as `seen`: no `onDifference`; another one: exactly one call, and none again for the same new signature;
  - nothing `seen` yet: the first answer is a difference (the first list failed or is missing);
  - an answer after `stop`, after `stop` + `start`, or after a `seen` during the check: no `onDifference`;
  - `canAsk()` false: no `ask`, and the timer goes on; `kick` while false asks nothing;
  - `kick` during a check: one more check at once after it, not two at the same time;
  - `ask` rejecting: no `onDifference`, the next check is planned.
- [ ] **Step 2: Run** `node --test electron/test/changes-poll.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `changes-poll.js`** as a classic script with the `module.exports` tail of `tree-store.js`.
- [ ] **Step 4: Wire it in `file-preview.js`.**
  - `ask`: `api.changesSignature(view.sessionId, view.cwd, store.repos(view.cwd))`.
  - `canAsk`: `view && !view.opening && !document.hidden`.
  - `onDifference`: the same path as `turnEnded(view)`, so an attach's read ends first.
  - `start()` in `attach`, `stop()` in `detach`; `seen(d.signature)` in `loadList` where `data = d`.
  - `kick()` on the window's `focus` and on `visibilitychange` to visible.
- [ ] **Step 5: Write the UI check `changes-auto`** (modes `["off"]`, `CHANGES_SCENARIO`, `changesRepo`, `notesWritten`, `fpOpen`). It never clicks ⟳. Each wait is at most 10 s:
  1. `README.md` written from outside: its row appears in Git changes and its colour in Files; the loader was never visible (a `MutationObserver` on `.fp-loading` records it);
  2. `git commit -am` from outside: the row turns to `✓`, with the arrow;
  3. 60 more untracked files, the Git changes section scrolled to 200 px, `README.md` selected, then one more file: the new row comes, `scrollTop` is still 200 and the selection is the same;
  4. an unsaved edit in `b.txt` with the cursor on line 2, then a change of another file: the text, the cursor's line and the focus stay;
  5. nothing changes for 7 s: a `MutationObserver` on the Git changes body sees no mutation;
  6. the panel hidden, a file written, 7 s: no check ran: `ChangesPoll.create` counts its `ask` calls in a readable `asked` property, which `filePreview` exposes as `pollCount`, and it is the same before and after;
  7. the panel shown again: the file is there;
  8. no `[data-act="add"]` in the panel and no button in a `.fp-group-head`.
- [ ] **Step 6: Run** `npm test` and `node scripts/ui-check/run.mjs changes-auto`. Expected: PASS, `ok`.
- [ ] **Step 7: Run all UI checks:** `node scripts/ui-check/run.mjs`. Expected: no `FAIL` beyond the three known ones. A check that wrote a file and expected the old list until ⟳ is changed to expect the new behaviour, not given a longer wait.
- [ ] **Step 8: Commit** `feat(desktop): git changes follows edits and commits by itself`.

### Task 5: Finish

- [ ] **Step 1: Final whole-branch review** on Fable 5.2 with medium effort; the task reviews before it run on Opus with high effort (`CLAUDE.md`).
- [ ] **Step 2: Write `docs/superpowers/backlog/YYYY-MM-DD-git-changes-auto-deferred.md`** (date of that day, sections A to D) with every finding not fixed, and these from the start:
  - Windows, macOS and the packaged app were not run;
  - a commit by the user in a repository the agent has not worked in takes its files off the list (accepted in the spec);
  - a deep repository in a folder never opened in Files is not found (accepted in the spec).
- [ ] **Step 3: Commit** the backlog on the branch, then ask the owner about the merge. The version tag goes on the merge commit on `main`.
