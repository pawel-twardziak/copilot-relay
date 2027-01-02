# File Explorer, Stage 1 (Browsing) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The side panel browses the session folder as a lazily read tree, with Git changes and Other files as its two other sections.

**Architecture:** A new main module `file-tree.mjs` lists one folder at a time and maps `git status` to paths of the session folder. In the renderer, `tree-store.js` keeps what was read per folder, `tree-model.js` turns it into rows (pure), `tree-list.js` draws them, and `file-preview.js` keeps the selection, now with a section. Git changes stays on `repo-changes.mjs`, which learns to show a repository that is not recorded.

**Tech Stack:** Electron, plain JS classic scripts in `electron/renderer`, git CLI, `node --test`, `scripts/ui-check`.

**Spec:** `docs/superpowers/specs/2027-01-02-file-explorer-design.md` (Stage 1, Colours, Reading and memory)

## Global Constraints

- Sections, in order: `Files`, `Git changes`, `Other files`. Panel name `Files`; the stored tenant id stays `changes`.
- Texts, exact: `Reading…`, `Empty`, `Show more`, `Pick a file.`, `This file is deleted.`, `No changes.`, `Only opened folders are filtered.`, `Network folders are not read.`
- 2000 entries of a folder are shown, then `Show more` adds 2000. At start at most 4 folders are read at a time.
- Order in a folder: folders first, then by name without case, numbers in natural order. Dotfiles show, `.git` does not.
- Git is only read, through `createGit` in `repo-git.mjs` (its safe flags). No git call at app start.
- No network location is touched without a click; with no location table nothing is read at start.
- Nothing about the tree is stored on disk, except the selection and the section folds (`PanelMemory`).
- No new dependencies. New main modules go into `build.files` of `electron/package.json`. Linux, Windows, macOS. UI text in English.
- Tree paths (`rel`) are relative to the session folder with `/`; `""` is the folder itself.
- UI checks that already fail on `main`: `action-card`, `comms-narrow`, `log-keeps-place`, `signal-kills-copilots` (unstable). Compare with `main` before blaming the branch.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

- The session folder is itself a symbolic link (or has one above it): colours, links from the chat and "inside the folder" still work. Task 2, Task 4.
- The user switches session, or presses ⟳ twice, while a slow folder is being read: the answer lands in its own folder's tree and an older answer never replaces a newer one. Task 3.
- A turn ends while the user reads a long file or has scrolled the tree: neither scroll position moves and the selection stays. Task 6.
- An open folder is deleted or renamed by the agent: its row goes at the next refresh, the rest of the tree stays. Task 3.
- The session folder is a parent of several repositories, or inside an ignored folder: colours per repository; everything greyed. Task 2.

## Files

| File | Responsibility |
|---|---|
| Create `electron/file-tree.mjs` | read one folder; git states and ignored entries for a session folder; which git roots the tree reported |
| Modify `electron/repo-git.mjs` | `ignored(root)` |
| Modify `electron/repo-changes.mjs` | the unrecorded repository; its uncommitted diff |
| Create `electron/renderer/tree-store.js` | what was read, per session folder; reads, refresh, start-up queue |
| Create `electron/renderer/tree-model.js` | rows, colours, marks, path ↔ rel (pure) |
| Create `electron/renderer/tree-list.js` | DOM of the tree and of a section's frame |
| Modify `electron/renderer/changes-model.js`, `changes-list.js`, `panel-memory.js`, `file-preview.js`, `index.html`, `style.css`, `ui-state.js`, `app.js` | sections, selection, refresh moments |
| Modify `electron/main.mjs`, `preload.cjs`, `package.json` | channels, packaging |

---

### Task 1: Read one folder

**Files:** Create `electron/file-tree.mjs`, `electron/test/file-tree.test.mjs`. Modify `electron/main.mjs` (beside the `changes:*` handlers), `electron/preload.cjs`, `electron/package.json`.

**Interfaces:**
- Produces: `createFileTree({ knows, table, git, platform = process.platform })` with `knows(cwd) -> boolean`, `table() -> Promise<table | null>` (`locations.get`), `git` from `createGit` (used in Task 2).
- Produces: `tree.read(cwd, rel, { automatic = false } = {})` resolving to exactly one of
  `{ real, entries: [{ name, kind: "dir" | "file", link, outside, repo }] }` (`real`: the real path of `cwd`; the three flags are booleans), `{ network: true }`, `{ skipped: true }` (automatic without a table).
  It throws `Unknown folder` (`knows` is false), `Invalid path` (`checkRel`), `This folder leads outside the session folder.`, `Folder not found`, or the file system's error.
- Produces: channel `tree:read`, `api.treeRead(cwd, rel, opts)`.

- [ ] **Step 1: Write the failing tests** (real temp folders; symlink tests skip on win32):

```js
const local = { table: async () => ({ mounts: [], fixedDrives: ["C:", "D:"] }) };
const make = (over = {}) => createFileTree({ knows: () => true, git: null, ...local, ...over });
const names = (r) => r.entries.map((e) => `${e.name}${e.kind === "dir" ? "/" : ""}`);

test("folders first, natural order without case, dotfiles in, .git out", async (t) => {
  const d = tree(t, ["b.txt", "A.txt", "f10.txt", "f2.txt", ".env", ".git/HEAD", "Zed/x", "alpha/x"]);
  assert.deepEqual(names(await make().read(d, "")), ["alpha/", "Zed/", ".env", "A.txt", "b.txt", "f2.txt", "f10.txt"]);
});
test("only the asked level, and a nested one by rel", async (t) => {
  const d = tree(t, ["a/b/c.txt", "a/d.txt"]);
  assert.deepEqual(names(await make().read(d, "")), ["a/"]);
  assert.deepEqual(names(await make().read(d, "a")), ["b/", "d.txt"]);
});
test("a folder with its own .git is a repo", ...);            // entries[0].repo === true; a .git FILE (worktree) counts too
test("links: inside, outside, broken", ...);                  // in -> {kind:"dir",link:true,outside:false}; out (dir and file) -> outside:true; broken -> {kind:"file",link:true,outside:false}
test("a linked folder that leads outside is not read", ...);  // rejects /leads outside the session folder/
test("a link back to a parent does not loop", ...);           // read(d,"a/up") lists d's entries once
test("rel cannot leave the folder", ...);                     // "../x", "/etc", "a/../../x" reject /Invalid path/
test("an unknown folder is refused before the disk is touched", ...); // knows:()=>false rejects /Unknown folder/
test("a network folder is not read", ...);                    // table mounts:[d] -> deepEqual {network:true}; posix only
test("a UNC folder is refused by its text", ...);             // platform:"win32", "\\\\host\\x" -> {network:true}, table() not awaited for disk access
test("automatic without a table reads nothing; a click reads", ...); // table:async()=>null: automatic -> {skipped:true}; else entries
test("sockets are left out", ...);                            // net server on d/s.sock, posix only
test("a missing folder", ...);                                // rejects /Folder not found/
```

Write out the bodies of the `...` tests from the comment beside each.

- [ ] **Step 2: Run** `node --test electron/test/file-tree.test.mjs`. Expected: FAIL, cannot find `file-tree.mjs`.
- [ ] **Step 3: Implement `read`.** Walk with `localRealpath(p, { allow })`, where `allow` refuses `isRemote(p)` and, with a table, `isNetworkLocation(p, table, platform)`; a refusal gives `{ network: true }` for the folder itself and `outside: true` for a link inside it. Compare real paths with `isInside`. Look for `.git` and resolve links at most 16 at a time.
- [ ] **Step 4: Run the test.** Expected: PASS.
- [ ] **Step 5: Wire it.** `knows: (cwd) => knownFolders.has(cwd)`; the handler passes only `{ automatic: o?.automatic === true }`. Add `"file-tree.mjs"` to `build.files`. Run `npm test`. Expected: no new failure.
- [ ] **Step 6: Commit** `feat(desktop): read one folder of a session's files`.

---

### Task 2: Colours and the unrecorded repository

**Files:** Modify `electron/repo-git.mjs`, `electron/file-tree.mjs`, `electron/repo-changes.mjs`, `electron/main.mjs`, `electron/preload.cjs`. Test: `repo-git.test.mjs`, `file-tree.test.mjs`, `repo-changes.test.mjs`.

**Interfaces:**
- Consumes: `createFileTree` (Task 1).
- Produces: `git.ignored(root) -> Promise<string[]>`: `ls-files -z --others --ignored --exclude-standard --directory`, paths from `root`, a wholly ignored folder as one entry ending in `/`.
- Produces: `tree.status(cwd, repos) -> { files: { [rel]: { state, root, path } }, ignored: string[], error: string | null }`. `repos`: rels of folders with `repo: true`. `state` is `M A D R ?`; `root` and `path` are what `changes.diff` takes. `ignored` holds rels without a trailing `/`; `[""]` means the whole session folder is ignored. A failed `ignored` gives `[]` and no error; no repository gives empty results and `error: null`.
- Produces: `tree.repoOf(cwd) -> Promise<root | null>` (null also for a network folder) and `tree.knowsRoot(cwd, root) -> boolean` (roots that `status` or `repoOf` returned for this folder in this run).
- Changes: `createChanges({ ..., tree })`; `changes.list(sessionId, cwd)`, `changes.diff(sessionId, root, rel, version, cwd)`. Without `cwd` both act as today. A view gets `unrecorded: boolean`.
- Produces: channels `tree:status(cwd, repos)`, `changes:list(sessionId, cwd)`, `changes:diff(sessionId, root, rel, version, cwd)`; `api.treeStatus`, `api.changesList`, `api.changesDiff` follow. Main passes a `cwd` on only when `knownFolders` has it.

- [ ] **Step 1: Write the failing tests:**

```js
// file-tree.test.mjs, real repositories through git-helper.mjs
test("states of modified, added, renamed, untracked and deleted files, by rel", ...);
//   files["README.md"] deepEqual { state: "M", root: real(repo), path: "README.md" }; "new/u.txt" -> "?"; the deleted one -> "D"
test("the session folder is a subfolder of the repository", ...);
//   cwd = repo/sub: files has "x.txt" with path "sub/x.txt"; nothing of repo/other; ignored is relative to sub
test("the session folder is a symbolic link to the repository", ...);   // same rels as through the real path; skip on win32
test("the session folder lies in an ignored folder", ...);              // ignored deepEqual [""]
test("a parent of two repositories", ...);
//   status(parent, []) -> files {}; status(parent, ["one","two"]) -> "one/a.txt" and "two/b.txt", each with its own root
test("ignored entries fail alone", ...);       // git.ignored rejects -> ignored [], files filled, error null
test("git status fails", ...);                 // git.status rejects Error("boom") -> files {}, error "boom"
test("no repository", ...);                    // deepEqual { files: {}, ignored: [], error: null }
test("a network folder runs no git", ...);     // git.where not called; empty result
test("knowsRoot only after status or repoOf, and per folder", ...);

// repo-changes.test.mjs
test("the session folder's repository is listed though not recorded", async (t) => {
  // one uncommitted edit of README.md, store empty
  const { repos } = await changes.list(SID, r.repo);
  assert.equal(repos.length, 1);
  const [v] = repos;
  assert.deepEqual([v.unrecorded, v.at, v.source], [true, null, "none"]);
  assert.deepEqual(v.files, [{ path: "README.md", state: "M", uncommitted: true, committed: false, touched: false, dirtyAtStart: false }]);
  assert.deepEqual(store.session(SID).repos, []); // nothing recorded
});
test("a recorded one is listed once, as recorded", ...);      // length 1, unrecorded false
test("an unrecorded repository gives its uncommitted diff only", ...);
//   after list(SID, cwd): diff(..., "uncommitted", cwd) has text; diff(..., sha, cwd) rejects /not listed/;
//   another root, or no cwd, rejects /not listed/
```

- [ ] **Step 2: Run** the three test files. Expected: the new tests FAIL, the old ones pass.
- [ ] **Step 3: Implement.** Map with `path.relative(realCwd, path.join(root, p))`, then `/`; drop what starts with `..`. An ignored entry that is the session folder or contains it gives `[""]`. Ask each distinct root once (compare with `sameRoot`). `status` and `ignored` run in parallel, each with its own failure.
- [ ] **Step 4: Run** the tests. Expected: PASS. Then `npm test`.
- [ ] **Step 5: Commit** `feat(desktop): git states for the files of a session folder, and its repository before it is recorded`.

---

### Task 3: What was read stays in memory

**Files:** Create `electron/renderer/tree-store.js` (classic script, sets `globalThis.TreeStore`, `module.exports` for tests), `electron/test/tree-store.test.mjs`.

**Interfaces:**
- Consumes: `api.treeRead`, `api.treeStatus` (injected as `read`, `status`).
- Produces: `TreeStore.create({ read, status, onChange })`, `onChange(cwd)` after every change, with
  - `get(cwd) -> { real: string | null, network: boolean, folders: Map<rel, Folder>, status: { files, ignored, error } }`; an unknown folder gets an empty one. `Folder = { entries: Entry[] | null, reading: boolean, error: string | null, stale: boolean, limit: number }`, `limit` starts at 2000.
  - `open(cwd, rel) -> Promise<void>`: reads when the folder is not read, stale or failed; else resolves at once. A second call during a read joins it.
  - `preload(cwds) -> Promise<void>`: the root of each distinct folder not read yet, `automatic: true`, at most 4 at a time; `{ skipped }` and failures leave the folder unread.
  - `refresh(cwd, openRels: Iterable<rel>) -> Promise<void>`: reads `""` and the open folders again, marks the other read folders `stale`, then asks `status` with the `repo` folders of everything read.
  - `more(cwd, rel)`: `limit += 2000`.

- [ ] **Step 1: Write the failing tests** with a fake `read` whose answers are released by hand:

```js
test("a folder is read once and remembered", ...);              // open twice after the answer: read called once
test("two sessions of one folder share it", ...);
test("old entries stay while a refresh reads", ...);            // entries not null, reading true
test("an older answer never replaces a newer one", ...);        // refresh, refresh; second answers first, then the first: entries of the second
test("answers land in their own folder's tree", ...);           // open("/a",""), open("/b",""), answer b then a
test("a refresh reads the open folders and marks the rest stale", ...);
//   read: "", "a", "b"; refresh with ["a"] -> calls "", "a"; folders.get("b").stale === true; open(b) reads it
test("an open folder that is gone is dropped with what is below it", ...);
//   root no longer lists "a": folders has neither "a" nor "a/x", no error is kept, "c" stays
test("a failed read keeps its message and is tried again on the next open", ...);
test("preload: four at a time, each folder once, automatic", ...);   // 9 cwds with duplicates; max in flight 4
test("preload: a slow folder does not hold the others", ...);
test("preload: a skipped or failed folder is read later by open", ...); // open then passes automatic:false
test("a network folder", ...);                                  // {network:true} -> get().network true, status not called
test("status gets the repo folders of every read folder", ...); // ["one", "x/two"]
```

- [ ] **Step 2: Run** `node --test electron/test/tree-store.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** One request number per `cwd` + `rel`, and one per `cwd` for status.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): the tree's memory per session folder`.

---

### Task 4: Rows, marks and the selection's section

**Files:** Create `electron/renderer/tree-model.js` (`globalThis.TreeModel`), `electron/test/tree-model.test.mjs`. Modify `electron/renderer/changes-model.js`, `electron/renderer/panel-memory.js`. Test: `changes-model.test.mjs`, `panel-memory.test.mjs`.

**Interfaces:**
- Consumes: the tree of `TreeStore.get(cwd)`; `data` of `api.changesList` (`{ repos, loose, opened }`).
- Produces in `TreeModel`:
  - `rows(tree, { open: Set<rel>, touched: Set<rel>, query }) -> Row[]`, in drawing order, `Row` one of
    `{ type: "dir" | "file", rel, name, depth, open, state, dirty, ignored, touched, link, outside }` (`state` `""` on a folder) or `{ type: "note" | "error" | "more", rel, depth, text }` (`rel`: the folder it belongs to).
  - `relIn(tree, cwd, abs, platform) -> rel | null`: below `cwd` or below `tree.real`; win32 without case.
  - `touchedRels(data, tree, cwd, platform) -> Set<rel>`: the `touched` repository files and the loose files inside the folder.
  - `parents(rel) -> rel[]`: `"a/b/c.txt"` → `["a", "a/b"]`.
- Produces in `ChangesModel`:
  - `sel = { section: "files" | "git" | "other", key, version }`. A `files` or `other` key is `key(null, absolutePath)`, a `git` key is `key(root, rel)` as today.
  - `otherRows(data, isInside: (abs) => boolean, limit = 20) -> [{ path, agent: boolean }]`: opened files outside (newest first, the first `limit`), then loose files outside that are not among them; `agent` for loose ones.
  - `migrateSel(raw, isInside) -> sel | null`: adds the section to a stored selection without one.
  - `pickSel(data, prev, { inside: (abs) => boolean, platform }) -> sel | null`: a `git` selection whose row is gone becomes the `files` row of the same path when inside, else its `other` row when listed, else null; a `files` selection always stays; an `other` one stays while listed, else null. It never picks a first file.
  - `openedShown`, `pick` and `filterData`'s loose part go when their callers do (Task 5).
- Produces in `PanelMemory` records: `sel.section` (kept when valid, left out otherwise) and `sections: { files, git, other }` (true = folded; each boolean validated alone).

- [ ] **Step 1: Write the failing tests:**

```js
test("only open folders show their content", ...);            // closed a/: ["a"]; open: ["a", "a/b", "a/x.txt"] with depth 0,1,1
test("a folder inside a closed one keeps its openness", ...); // open {"a","a/b"}, then {"a/b"}: a/b not drawn; {"a","a/b"} draws it again
test("notes", ...);          // reading and no entries: note "Reading…"; []: note "Empty"; error: type "error" with the text; reading with entries: no note
test("2001 entries: 2000 and Show more", ...);                // last row { type: "more", text: "Show more" }
test("colours", ...);
//   files {"a/b/x.txt":{state:"M"},"gone/y.txt":{state:"D"},"new.txt":{state:"?"}}:
//   a dirty; a/b dirty; x.txt dirty with state "M"; new.txt dirty "?"; an unread folder "a" is dirty as well
test("ignored", ...);        // ["node_modules"] greys it and node_modules/x/y; [""] greys every row
test("dirty wins over ignored", ...);                         // a tracked file inside an ignored folder: dirty true
test("touched marks the file and the folders above it", ...);
test("filter: matches with their parents, from read folders only", ...);
//   query "MAIN": ["electron", "electron/main.mjs"] also when electron is closed; an unread folder matches only by its own path
test("relIn through a linked session folder", ...);           // cwd "/link", real "/data/p": relIn("/data/p/a/x") === "a/x"; "/data/px" null; win32 "C:\\P\\a" in "c:\\p" -> "a"

// ChangesModel, PanelMemory
test("otherRows: outside only, newest first, agent files last and marked", ...);
test("an opened file that is also in Git changes stays in Other files", ...);
test("migrateSel: a repository key, a file inside, a file outside, rubbish", ...); // git, files, other, null
test("pickSel", ...);        // each rule above, one assertion per rule; an empty prev gives null though data has files
test("records: section and sections are validated alone", ...); // a bad section leaves key and version
```

- [ ] **Step 2: Run** the three files. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Compute the dirty folders once per call from the parents of every `status.files` key. Rows with colour or grey are only flags here.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): rows of the file tree and a selection with its section`.

---

### Task 5: The three sections on screen

**Files:** Create `electron/renderer/tree-list.js` (`globalThis.TreeList`), `electron/test/tree-list.test.mjs`. Modify `changes-list.js`, `file-preview.js`, `index.html`, `style.css`, `ui-state.js` (`PANEL_NAMES.changes = "Files"`), `app.js` (menu item `Files`, title `Show or hide the session's files`). Test: `changes-list.test.mjs`, `ui-state.test.mjs`, `scripts/ui-check/checks.mjs`.

**Interfaces:**
- Consumes: everything of Tasks 1–4.
- Produces: `TreeList.render(rows, { h, selRel, weakRel, on: { toggle(rel), select(rel), more(rel) } }) -> Node[]`. Row classes: `fp-tree-row` with `dir`, `dirty`, `ignored`, `active`, `current`; `data-rel`; indent through `style="--depth:n"`.
- Produces: the DOM `.fp-items > .fp-sec[data-section="files" | "git" | "other"] > .fp-sec-head + .fp-sec-body`. Each body scrolls by itself. The `+` button (`data-act="add"`) sits in the git header. `.fp-hits` goes at the end of the git section.
- Changes: `ChangesList.render` draws only repository groups and the empty state; `ChangesList.renderOther(rows, { h, selKey, weakKey, on })` draws Other files. An unrecorded group has no `✕`, and its title ends with `Tracking starts with the agent's first tool call.`

- [ ] **Step 1: Write the failing unit tests** with the plain-object `h` of `changes-list.test.mjs`: a folder row calls `toggle`, a file row `select`, `Show more` `more`; a dirty file shows its state letter at the end and a dirty folder `•`; a linked row shows `↗`; a folder that leads outside has no arrow, does not call `toggle`, and its title is `Leads outside the session folder`; an agent's row in Other files has `●` and no `✕`; an unrecorded group has no `✕`. Update the `panelMenu` tests to `Panel: Files ▾`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement the two list files, the markup and the styles.** Open sections: `flex: 1 1 0` (Files `2 1 0`), `min-height: 80px`, and a body shorter than its share gives the rest away (`max-height: max-content`). Colour: `--dirty: #e3a03c` for `.dirty` names, state letters and `•`; `.ignored` at `opacity: .5`. Check the contrast of `--dirty` on `--panel` and `--panel-2`: at least 4.5:1.
- [ ] **Step 4: Move `file-preview.js` to the sections.**
  - `store = TreeStore.create(...)` for the window; open folders in `Map<sessionId, Set<rel>>`.
  - `findRow(sel)` returns `{ section, root, rel, file, path }`; for a `files` row `root`, `rel` and `file.state` come from `tree.status.files`, so Diff and Both work through the existing `loadDiff`. Pass `view.cwd` to `changesList` and `changesDiff`.
  - A `files` row is read by `loadOpened` (unconfirmed; a link that leads outside asks on a click only), with view kind `nodiff`.
  - The same path's rows in the other sections get `current`.
  - `openTarget`: a file inside the session folder opens `TreeModel.parents(rel)` one after another through `store.open`, selects its Files row and scrolls to it; outside, its Other row. A file without a row (inside `.git`) shows without one.
  - Nothing selected: the pane says `Pick a file.` A Files selection that is gone shows `This file is deleted.`
  - `stepKeys` gives the visible file rows of the selected row's section (Files when none is selected).
  - The filter feeds all three sections; with a query the Files section ends with the note `Only opened folders are filtered.` The text search takes Git changes, Other files and the loose files inside the folder; each hit carries its section.
  - A network folder: the Files body is the note `Network folders are not read.`
  - `snapshot` / `attach`: `sel` with section, `sections`, and one scroll position per section; an attach opens the folders above a stored Files selection. `forget` drops the session's open folders.
- [ ] **Step 5: Run** `npm test`. Expected: no new failure.
- [ ] **Step 6: UI checks.** Point `fpGroups`, `fpRow` and `fpListed` at `.fp-sec[data-section="git"]`, and the menu helper at `Files`. Where a check relied on the first file opening by itself, select it. `changes-opened` expects a file inside the folder in Files and one outside in Other files. Add `files-tree`:

  1. work folder with `docs/deep/x.md`, `README.md` and ignored `node_modules/m.js`; open the panel: rows `docs`, `node_modules`, `.gitignore`, `README.md`, `b.txt` at depth 0 and `Pick a file.`;
  2. click `docs`: `docs/deep` appears, `x.md` does not; click `docs/deep`, then `x.md`: its content shows in File view;
  3. change `README.md` on disk and press ⟳: its row has `dirty` and `M`; `node_modules` has `ignored`; choose Diff on it: an added and a removed line, in a session whose agent has done nothing yet;
  4. switch to another session and back: `docs` and `docs/deep` are still open and `x.md` is selected, and main served no second `tree:read` of `docs` before the refresh of the attach;
  5. click a link to `docs/deep/x.md` in a session where `docs` is closed: both folders open and the row is selected;
  6. restart the app: the selection is back with its folders open; `docs` of a session without a selection is closed.

- [ ] **Step 7: Run** `node scripts/ui-check/run.mjs files-tree changes-records changes-browser changes-search changes-split changes-zoom changes-opened changes-panel-keys changes-panel-switch changes-panel-narrow changes-list-column changes-max changes-both-room changes-memory`. Expected: all `ok`.
- [ ] **Step 8: Commit** `feat(desktop): the panel browses the session folder, with git changes and other files below`.

---

### Task 6: Start-up and refresh

**Files:** Modify `electron/renderer/app.js` (`refresh`, `SessionView.setBusy`), `electron/renderer/file-preview.js`. Test: `scripts/ui-check/checks.mjs`.

**Interfaces:**
- Produces: `filePreview.preload(cwds: string[]) -> void`, `filePreview.turnEnded(view) -> void`; inside, `refreshAll({ quiet })`.

- [ ] **Step 1: Write the failing UI checks:**
  - `files-start`: three sessions, one with a folder that does not exist and one whose `tree:read` is held by a test delay (`COPILOT_RELAY_UI_CHECK` only, env `COPILOT_RELAY_TREE_DELAY=<folder name>:<ms>`, 5000 ms): the sidebar shows all three sessions before the delay is over, the ordinary folder's first level is in the store without the panel ever opened, and no git process was started (the `tree:status` handler was not called). Opening the panel of the missing one shows `Folder not found`.
  - `files-refresh`: a 400-line file on show scrolled to the middle and the tree scrolled; a turn writes `notes.txt`. Without ⟳ its row appears, `dirty` with `?` and `●`; both scroll positions are within 2 px and the selection is the same. Then the file on show is changed on disk before the next turn ends: its new text shows at the same scroll position.
- [ ] **Step 2: Run** `node scripts/ui-check/run.mjs files-start files-refresh`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `refresh()` in `app.js`: after the sidebar is drawn, `filePreview.preload(sessions.map((s) => s.cwd).filter(Boolean))`, not awaited.
  - `setBusy(b)`: when it goes from true to false, `filePreview.turnEnded(this)`; it acts only for the attached view.
  - `refreshAll`: `store.refresh(view.cwd, open)` and the changes list, both on attach, on a turn's end and on ⟳. `quiet` (a turn's end) shows no loader. When `pickSel` returns the selection on show, the rows are only marked again and the file goes through the existing in-place `refresh(cur.path)`; `select` is not called, because it empties the panes.
- [ ] **Step 4: Run** the two checks. Expected: `ok`. Then the whole UI run, `node scripts/ui-check/run.mjs`. Expected: only the failures known from `main`.
- [ ] **Step 5: Commit** `feat(desktop): the first level of every session folder at start, and a refresh after each turn`.

---

### Task 7: Documentation and backlog

**Files:** Modify `electron/README.md` ("File links and preview", "Search", the panel's mentions near lines 57 and 62). Create `docs/superpowers/backlog/2027-01-02-file-explorer-deferred.md`.

- [ ] **Step 1: README.** Describe the three sections, what is read when, the colours and marks, the filter's scope, network folders, and the repository shown before it is recorded. Remove what no longer holds: the "Opened files" and "No repository" parts, the first file opening by itself, "it does not refresh in the background".
- [ ] **Step 2: Check.** `grep -nE "No repository|Opened files|Panel ▾ → Changes" electron/README.md`. Expected: no output.
- [ ] **Step 3: Backlog,** in the layout of the files there (A–D): Windows, macOS and packaged-build checks (linked folders, drive letters, a mapped drive), searching the whole folder by name, and every review finding that is not fixed.
- [ ] **Step 4: Run** `npm test` once more. Expected: no new failure.
- [ ] **Step 5: Commit** `docs(desktop): the file explorer`.

Afterwards: the final whole-branch review (`model: fable`, `effort: medium`), then `superpowers:finishing-a-development-branch`. Merge, tag and push only with the owner's consent.
