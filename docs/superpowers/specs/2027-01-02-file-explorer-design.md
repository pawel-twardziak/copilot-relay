# File explorer and editor: the session folder's files in the side panel

Design (project, two stages, each released on its own). Builds on the changes browser
(`electron/renderer/file-preview.js`, `changes-list.js`, `changes-model.js`, `panel-memory.js`; main:
`repo-changes.mjs`, `repo-git.mjs`, `repo-track.mjs`, `file-access.mjs`) and
`2026-12-16-changes-panel-design.md`.

"Owner" marks what the owner asked for or chose. "Call" marks a decision made while writing this design.

## Intent

Today the panel lists only changed files and files opened from links. The owner wants its **main purpose to be
browsing the files of the session folder**, with git changes as one section of it, and wants to correct a file by hand
there without overwriting what the agent wrote meanwhile.

## Goals

Stage 1, browsing:

1. Three sections in the list: **Files** (the session folder's tree), **Git changes**, **Other files** (opened files
   outside the session folder). (Owner)
2. Progressive disclosure: first only the first level; a folder's content is read when it is opened, and what was
   read is remembered while the app is open. (Owner)
3. The first level is read at app start, asynchronously, without delaying the start; folders come without their
   content. (Owner)
4. Files with uncommitted changes are yellow-orange in Files. (Owner)

Stage 2, editing:

5. Edit a file's source, save with a button. (Owner)
6. A change made on disk since the file was read is found before saving and never silently overwritten. **Refresh**
   does the same check on demand. Changes in different places merge by themselves; a conflict goes to the user, who
   picks per conflict: mine / disk / both. (Owner)

## Non-goals

- Creating, renaming, moving or deleting files and folders; git writes (stage, commit, revert).
- Searching the whole session folder by name or content (see Filter).
- IDE features: completion, linting, language servers, several editor tabs.
- Unsaved edits that survive a quit or a crash.
- A live watcher on the whole tree.

## Anti-goals

- A slower app start, or a start that waits for a slow or missing folder.
- Losing text: the user's or the agent's.
- A save that changes bytes the user did not touch (BOM, line endings, encoding).
- Touching a network location without a click.

## Constraints

- No framework; classic scripts in the renderer. CSP: `script-src 'self'`, no inline scripts, no workers.
- Git calls keep the safe flags of `repo-git.mjs`; git is never written to, the index included.
- Linux, Windows and macOS. New main modules go into `build.files` of `electron/package.json`.
- Window text is English.

## Approaches

Editor component:

| | For | Against |
|---|---|---|
| **CodeMirror 6 (picked by the owner)** | highlighting, undo, search; widgets between lines carry the conflict buttons; modular; no workers | ESM only: a bundling step (`esbuild`) |
| `<textarea>` | no dependency, no build | no highlighting while editing; gutter and conflict view written by hand |
| Monaco | VS Code feel, ready diff view | about 80 MB npm package, workers, far more than needed |

Merging: `git merge-file` on three texts (owner's suggestion to use git). It works outside a repository and leaves the
index alone. A JavaScript diff3 library was the alternative: one more dependency for what git already does.

Delivery: one design, stage 1 then stage 2 (owner).

---

# Stage 1: browsing

## The list

```
┌ ☰ ──────────────── ⟳ ┐
│ [Filter…            ]│
│ ▾ FILES              │
│   ▸ docs             │
│   ▾ electron       • │  orange: something inside is uncommitted
│       main.mjs     M │  orange
│     node_modules     │  greyed: ignored
│     README.md        │
│ ▾ GIT CHANGES      + │
│   ▾ copilot-relay    │  as today: M A D R ?, ● ⏱ ✓, commits
│ ▾ OTHER FILES        │
│     ~/notes.md     ✕ │
└──────────────────────┘
```

- The panel's menu entry and label change from "Changes" to **"Files"** (call). The stored tenant id stays `changes`.
- Each section folds; the folds are stored per session. Default: all open. Every open section scrolls by itself and
  all three headers stay visible; Files gets twice the height of each other open section, and a section shorter than
  its share gives the rest away (call).
- ⟳ reads everything shown again. `+` (add a repository) moves to the Git changes header.

### Files

- Root: the session's `cwd`, also when it is a subfolder of a repository.
- Order: folders first, then files, by name without case, numbers in natural order. Dotfiles are shown; an entry named
  `.git` is not (call).
- A click on a folder opens or closes it. While it is read: "Reading…" under it. A failed read shows its error there,
  with a retry on the next opening. An empty folder says "Empty".
- The first 2000 entries of a folder are shown, then a **Show more** row adds 2000 (call).
- Symbolic links carry a `↗` mark. A linked folder opens only when its real path is inside the session folder;
  otherwise its row is not expandable and says so in its title. A linked file that leads outside asks the existing
  confirmation.
- A click on a file opens it in **File** view. Diff and Both can be chosen; they show its uncommitted diff, or "No
  changes." (call).
- Files the agent edited have the `●` mark here too, and so have the folders above them (call): without a repository
  there are no colours that would lead to such a file.

### Git changes

Content and behaviour of today's repository groups: start points, marks, commits, diff, add, remove. The
"No repository" group goes away (call): those files are in Files when inside the session folder, else in Other files,
with `●` in both.

A repository is still recorded only by the agent's work or by `+`. The repository that contains the session folder is
shown **also when it is not recorded** (call), so the section agrees with the colours in Files: it lists the
uncommitted changes only, has no start point, `⏱` or commits, and its title says that tracking starts with the agent's
first tool call. Showing it records nothing. `changes:diff` refuses unrecorded repositories today; it has to accept,
for the uncommitted diff only, this repository and those the tree reported for the session folder. The empty state
("No repository…") is left for a session folder outside any repository.

### Other files

Opened files whose real path is outside the session folder, newest first, 20 shown of the 200 kept, plus the agent's
edited files outside the folder and outside any repository. `✕` removes an opened file, as today; an agent-edited one
has no `✕`. A file opened from a link **inside** the session folder is not listed here: its folders are opened in
Files and its row is selected and scrolled to. A file that is also in Git changes stays listed here.

### Selection

- A selected row is identified by its section, key and version. The same file's rows in other sections get the weaker
  mark that exists today.
- Stored records of earlier versions (no section) are read: a repository key is a Git changes row; a file without a
  repository is a Files or an Other files row by its path.
- A session without a stored selection shows no file: "Pick a file." (call; today the first changed file opens).
- A stored Files selection opens the folders above it. If the file is gone, it stays selected with "This file is
  deleted."
- `‹ ›` step through the visible file rows of the selected row's section.

### Filter

- Filters all three sections by path. In Files it covers **the folders already read**, shows a match with its parent
  folders, and a note says "Only opened folders are filtered." It reads nothing new.
- The text search ("In files") keeps its scope: files in Git changes and Other files,
  plus the agent-edited files inside the session folder that are in no repository.

## Colours

- Uncommitted means anything `git status` reports: modified, added, renamed, untracked. The row's name is
  yellow-orange and its state letter stands at the end of the row, so colour is not the only sign.
- A folder with such a file anywhere below it, read or not, is the same colour with a `•`. A deleted file has no row in
  Files; its nearest existing parent folder is coloured.
- Ignored entries are greyed. Everything inside an ignored folder is greyed as well.
- Repositories asked: the one that contains the session folder, and every repository whose root is in a folder already
  read (an entry with a `.git` inside). So a folder that holds several repositories gets colours as its folders open.
- Status and ignored entries are separate results: when the ignored ones fail or take too long, the colours still
  show. No git, no repository, or an error: the tree works without colours; an error is shown once in the section.

## Reading and memory

- New main module `file-tree.mjs`, channel `tree:read(cwd, rel, { automatic })` → `{ entries: [{ name, kind, link,
  outside, repo }] }`; `kind` is `dir` or `file`, `repo` marks a folder with its own `.git`. `cwd` must be a folder main
  knows from a session; `rel` passes `checkRel` (or is empty) and its real path must be inside the real `cwd`.
  Other file types (sockets, devices) are left out.
- A second channel returns the colours for a folder: `tree:status(cwd, repos)`.
- The renderer keeps one cache per session folder (sessions of the same folder share what was read); which folders are
  open is kept per session. Both live until the app closes or its window reloads; neither is stored on disk.
- **At start:** once the session list has arrived and is drawn, the first level of each distinct session folder is
  read, at most 4 at a time, with `automatic: true`: the automatic-check rule applies, so a network folder is not
  touched. When the location table cannot be read, nothing is read at start (today's rule would then trust every session
  folder). No git call is made at this point. A failure is
  silent until that session's tree is shown. A folder that appears later (a new session) is read then.
- **Refresh:** the root, the open folders and the colours are read again when the panel is shown, when an agent turn
  of the shown session ends, after a save (stage 2) and by ⟳. Git changes is read at the same moments. The old content
  stays on screen until the answer, and scroll positions and the selection stay. A closed folder is marked stale and
  read again on its next opening, its old content showing meanwhile.
- **A session folder on a network location** has no tree: Files says "Network folders are not read." No git call and no
  refresh touches it. The preview refuses network files today, and this design does not loosen that rule.
- A panel that is off screen reads nothing except the start-up first level.

---

# Stage 2: editing

## What the user sees

- **Edit** in the head of the file pane, for any file on show from any section. It switches to the source (Markdown
  included) and to File view, or keeps Both. While editing: **Save**, **Refresh**, **Cancel**. `Ctrl/Cmd+S` saves.
- Edit is off, with the reason in its title, for: files over 2 MB, binary files, text that is not valid UTF-8
  and deleted files. (Files on network locations are not shown at all, as today.)
- Without Edit everything stays as it is now: the preview, its find bar, files up to 20 MB.
- **Cancel** leaves editing; with unsaved changes it asks first.
- `Esc` in the editor closes the editor's search and otherwise does nothing: it never hides the panel (call).
- The editor follows the panel's text size. `Ctrl/Cmd+F` opens the editor's own search (call).

### Unsaved edits

- They are kept in memory per file (real path) when the user picks another file, switches session or hides the panel,
  and come back with the file, with their undo history. Two sessions on the same folder see the same edit.
- Files with unsaved edits have a mark in every section.
- Quitting, closing the window or reloading it asks first when there are unsaved edits: "N files have unsaved
  changes", Quit / Cancel. It joins the existing question about unreported sub-sessions in one dialog.
- An edit belongs to the sessions it was made in. Closing a session keeps it. Deleting the last of them asks first and
  then discards it (call). If that session disappears outside the app, the edit is kept until the app closes.
- A file with unsaved edits always has a row: one that no section would list (after `✕`, a removed repository, a session
  gone outside the app) is in Other files, of every session if it has none left. The quit question names the files.

## The disk check

Editing starts from a **base**: the bytes as read. Save and Refresh read the file again and compare bytes, not times.

| On disk | Save | Refresh |
|---|---|---|
| same as the base | writes | "Up to date" |
| changed, no overlap with mine | merges, writes the result | merges into the editor, still unsaved |
| changed, overlap | nothing is written; conflicts show | conflicts show |
| same as mine | nothing to write; the base moves | the base moves |
| deleted | asks: create it again / cancel | says so |
| no longer editable text | asks: overwrite with mine / cancel | says so |

- After a merge a line says "Merged with changes on disk." The merge is one undo step. The base becomes the disk text.
- **The base is part of the undo state.** Undoing a merge, or going back to before the conflicts appeared, brings back
  the older base too, so the next Save finds the disk's change again and merges again. This holds after a Save as well.
  Main therefore keeps every base an edit can still return to, until the edit ends.
- The file on show is watched, as today. A change on disk while there are unsaved edits only shows the bar **"Changed
  on disk · Refresh"**; the text is not replaced. Without unsaved edits the editor takes the new text, keeping the
  scroll position. The app's own save raises no bar.
- An edit that comes back after its file was off screen is checked the same way, and shows the bar.

## Conflicts

```
  12  const port = 7777;
 ┌ Conflict 1 of 2 ───────── [Mine] [Disk] [Both] ┐
 │ on disk:  const timeout = 10_000;              │
 └────────────────────────────────────────────────┘
  13  const timeout = 5_000;          ← mine, highlighted
```

- The document holds my text. Each conflict is a block above my lines with the disk's lines and three buttons: Mine
  keeps my lines, Disk replaces them, Both keeps mine followed by the disk's. Either side may be empty ("deleted").
- My lines can be edited before choosing; editing alone resolves nothing. A choice can be undone with `Ctrl+Z`.
- While any conflict is open, Save and Refresh are disabled and the head says "2 conflicts left" with next / previous.
  If the disk changes again meanwhile, the next Save finds it.
- **Without git**, or when the merge fails or times out (10 s): the bar asks for the whole file, **Keep mine** / **Take
  disk**, with the difference between the two shown. Nothing is written until the choice.

## Merging

- New main module `file-edit.mjs`. `git merge-file -p --diff3` on three temporary files in a private folder (files
  `0600`), removed afterwards whatever happens. Text goes in with LF line ends.
- The marker size is longer than any run of marker characters in the three texts, so markers in the file itself are
  not read as conflicts. The parsed result goes to the renderer as an ordered list of plain and conflict pieces, never
  as text with markers.
- `git merge-file` exits with the number of conflicts; `runProgram` reports any non-zero exit as a failure without its
  code, so it has to give the exit code. Its output limit must hold all three texts.

## Writing

- `files:edit(path)` returns text, line-ending style, BOM and an identifier of the base; `files:save` and
  `files:check-disk` take it. Main keeps the base bytes and does every comparison. It accepts only paths that
  `files:read` returned in this run, resolved again and refused when they now lead elsewhere.
- BOM and CRLF are kept. In a file with mixed line ends each existing line keeps its own; new lines get LF.
- The write goes to a temporary file in the same folder, with the original's mode, then replaces it by a rename. The
  disk is compared once more right before the rename. A change within that last instant cannot be excluded; this is a
  known limitation. Where a rename would break something (hard links, another owner, a folder without write permission)
  the file is written in place. A linked file is written at its real path.
- Before a write in place, the disk's content is copied to a private folder of the app. If the write fails the copy is
  put back; if that fails too, the error names the copy's path and the copy stays. A crash in the middle of a write in
  place is a known limitation.
- A failed write leaves the file as it was, keeps the edit and shows the error. Saves of one file run one at a time.

## The editor bundle

- `electron/scripts/build-editor.mjs` bundles CodeMirror with `esbuild` into `renderer/vendor/editor.js`: one classic
  script with one global, not committed. It runs in `prestart`, `predist` and before the UI checks. CodeMirror and
  esbuild are dev dependencies; the licence texts ship with the bundle.
- The script is loaded at the first Edit, so the app start does not pay for it.
- Languages: JavaScript/TypeScript, JSON, HTML, CSS, Markdown, Python, YAML, XML, SQL, Java, C/C++, C#, Go, Rust, PHP,
  shell, PowerShell, TOML, Dockerfile. Others are plain text.
- The browser's capture `keydown` listener stops every key before it gets further in. Keys aimed at the editor must
  reach it, and still must not reach the chat's shortcuts.

---

## Tests

- Unit: tree listing (order, links, limits, paths that leave the folder, network rule), status mapping to rows and
  folders, selection migration, filter; merge pieces (clean, conflict, deletion, no newline at the end, markers in the
  text), undo past a merge and a save, byte fidelity (BOM, CRLF, mixed, invalid UTF-8), the whole disk-check table, write failures.
- UI checks: opening folders and remembering them across session switches; start with a slow and a missing folder;
  colours after a turn; an edit that survives a switch; a merge; conflicts with each button and undo; quit with
  unsaved edits.
- By hand, and in the backlog until done: Windows, macOS, a packaged build.

## Left to the builder

File and function split in the renderer (`file-preview.js` has 1296 lines: new parts go into their own files), exact
colours and spacing, IPC names, how ignored entries are asked from git, how the editor follows the text size.

Each stage updates `electron/README.md` and gets its own plan, review and release.
