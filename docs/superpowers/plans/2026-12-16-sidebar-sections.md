# Sidebar Sections Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pinned and Open in app are split into folder groups, each with Open / Closed subgroups (also among the
children of every open session); opening a session reveals the path to it; the sidebar is resizable 300–600 px; rows
are quieter (normal-weight title, dimmer meta line).

**Architecture:** `UiState.listModel` (`electron/renderer/ui-state.js`) returns section folder groups whose flat
`rows` interleave session rows and subgroup-header rows (`kind: "sub"`), plus a `sectionKey` map used to reveal an
opened session's group. `renderList` / `groupBlock` / `rowItems` in `electron/renderer/app.js` draw them; new UI
state `ui.shown` (expanded Closed keys) and `ui.sidebarWidth` are persisted with the rest of `ui`. The sidebar handle
copies the right panel's `dragPanel` pattern.

**Tech Stack:** Electron renderer (plain JS, classic scripts), `node:test` (`npm test`), the UI check
(`node scripts/ui-check/run.mjs <name>`, xvfb on Linux).

**Spec:** `docs/superpowers/specs/2026-12-16-sidebar-sections-design.md`

## Global Constraints

- Name comparison everywhere it sorts by name: the existing `byName` (`localeCompare(..., { sensitivity: "base",
  numeric: true })`, ties by `sessionId`). Folder groups in sections: by `folderName(cwd)` with the same comparison,
  ties by full `cwd`.
- Lower folder groups (`model.groups`) behave exactly as today (order by activity, children by link time, empty groups
  kept); they only gain `key: cwd`. Their stored collapse keys stay the bare cwd.
- Stored-state keys (exported as `UiState.keys`, used by model and app, never spelled out elsewhere):
  `group(section, cwd) = "\u0000" + section + ":" + cwd` (section `"pinned"` | `"open"`),
  `closedTop(cwd) = "\u0000closed:pinned:" + cwd`, `closedChildren(id) = "\u0000closed-children:" + id`.
- "Open" for a session = `open.has(sessionId)` (the app passes `views.keys()`, dead views included). A subtree is open
  when any member is open. Trees and child subtrees are never split.
- Closed subgroups are collapsed unless their key is in `shown`; while `query` is set everything is expanded and no
  stored set changes.
- Sidebar width: `UiState.SIDEBAR = { min: 300, max: 600, def: 300 }`.
- Copy: subgroup headers `Open` and `Closed · N`; refusal while filtering: `Clear the filter to collapse or expand
  Closed.` (status line, like `toggleGroup`).
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- A pinned tree whose only open member is a grandchild: the tree is in Pinned's Open, the root's child on that path is
  in its parent's Open, the grandchild in the child's Open (Task 2 test `open grandchild keeps the path open`).
- A folded session inside an Open subtree: its row hides the subgroup headers under it and its `hidden` lists every
  descendant, also those inside a collapsed Closed (Task 2 test `a fold hides subgroup headers`).
- A links broadcast while the user has collapsed the group that holds the active session: the group stays collapsed
  unless the session's group key changed (Task 3 check, `setLinks` step).
- A stored sidebar width out of range or garbage (`"abc"`, `9999`, `-1`): clamped to 300–600, default 300
  (Task 4 test `sidebarWidth clamps`).
- Deleting a session whose children's Closed was expanded: its `closedChildren` key leaves `ui.shown` (Task 2).

---

### Task 0: Workspace

- [ ] **Step 1:** In the worktree `.claude/worktrees/feat+sidebar-sections`, symlink the main checkout's dependencies:
  `ln -s ../../../node_modules node_modules` and `ln -s ../../../../electron/node_modules electron/node_modules`
  (paths relative to the worktree root and to `electron/`). `.gitignore`'s `node_modules/` does not match a symlink:
  add a line `node_modules` to `$(git rev-parse --git-common-dir)/info/exclude` if it is not there, and check that
  `git status` does not list them. Never commit them; stage files by name, not with `git add -A`.
- [ ] **Step 2:** `npm test` → all pass (baseline count noted for later). `node scripts/ui-check/run.mjs sidebar-trees
  sidebar-folds` → both `ok`. Known unrelated failures on main elsewhere: `settings-page`, `action-card`,
  `log-keeps-place` (flaky).

### Task 1: Folder groups in Pinned and Open in app

**Files:**
- Modify: `electron/renderer/ui-state.js` (`listModel`, new `folderName`, `keys`, export)
- Modify: `electron/renderer/app.js` (`renderList`, `groupBlock`, `toggleGroup`, `rowItems`)
- Modify: `electron/renderer/style.css` (section group header indent)
- Test: `electron/test/ui-state.test.mjs`, `scripts/ui-check/checks.mjs` (`sidebar-trees`)

**Interfaces:**
- Produces: `listModel(rows, opts)` returns `{ pinned: SectionGroup[], open: SectionGroup[], groups: Group[],
  sectionKey: Map<string, string> }`.
  `SectionGroup = { key, cwd, rows: Row[], count, collapsed }` with `key = keys.group(section, cwd)`, `collapsed =
  collapsed.has(key) && !query`, `count` = every session of its trees. `Group = { key: cwd, cwd, rows, count,
  collapsed }`. `Row = { kind: "session", s, depth, showProject, hasChildren, folded, hidden }` (every row, lower
  groups too). `sectionKey`: for every session in a section group, that group's `key` (Task 3 reads it).
- Produces: `UiState.keys = { group(section, cwd), closedTop(cwd), closedChildren(id) }`;
  `UiState.folderName(cwd) -> string` (last segment, `/` or `\` separators, trailing separators ignored, cwd itself
  when no segment).

- [ ] **Step 1: Update the existing tests to the new shape and write the new ones.** Add helpers
  `secRows = (gs) => gs.flatMap((g) => g.rows).filter((r) => r.kind === "session")` and use `ids(secRows(m.pinned))`
  / `flat(secRows(m.open))` where tests read `m.pinned` / `m.open` today; `m.pinned` empty is `[]`. Tests asserting
  `showProject === true` in sections now assert it only for rows whose cwd differs from the root's. The deepEqual on
  `m.groups` (unlisted open child test) gains `key: "/a"`. New tests:
  - `sections group trees by their root's folder, groups by folder name`: pinned roots in `/x/b` and `/y/a` and
    `/x/a` → `m.pinned.map((g) => g.cwd)` is `["/x/a", "/y/a", "/x/b"]`; each `g.key === keys.group("pinned", g.cwd)`.
  - `a child in another folder stays in its root's section group`: p `/a` open, c `/b` child → one `m.open` group
    `/a`, rows `p:0, c:1`, `c.showProject === true`, `p.showProject === false`.
  - `section groups collapse by their own key`: `collapsed: new Set([keys.group("open", "/a")])` → that open group
    `collapsed === true`, the lower group `/a` `collapsed === false`; `collapsed: new Set(["/a"])` → the open group
    `/a` not collapsed. With `query` both false.
  - `section group count includes folded sessions`: `foldRows`/`foldTree` pinned `c`, folded `r` → `m.pinned[0].count
    === 5`.
  - `an empty section group is not drawn`: no section groups when nothing is pinned or open (`m.pinned`, `m.open`
    `[]`); with a query matching only a lower session, no section group appears.
  - `sectionKey maps every section session to its group key`: pinned tree p→c in `/a`, open x in `/b` →
    `sectionKey.get("c") === keys.group("pinned", "/a")`, `sectionKey.get("x") === keys.group("open", "/b")`, a lower
    session absent.
  - `folderName`: `"/x/a"` → `"a"`, `"C:\\w\\proj\\"` → `"proj"`, `"/"` → `"/"`.
- [ ] **Step 2:** `node --test electron/test/ui-state.test.mjs` → the new and reshaped tests FAIL.
- [ ] **Step 3: Implement in `ui-state.js`.** `top` and `opened` trees are grouped by `t.root.cwd` into section
  groups; inside a group the trees keep today's alphabetical order (`alphabetical(list)`) and `flatten(..., false)`
  (so `showProject` follows the lower-group rule). Groups sorted as in Global Constraints. Add `kind: "session"` in
  `treeRows`, `key: cwd` on lower groups. Export `keys`, `folderName`.
- [ ] **Step 4:** `node --test electron/test/ui-state.test.mjs` → PASS.
- [ ] **Step 5: Render in `app.js`.** `renderList`: after the `📌 Pinned` / `Open in app` titles, `groupBlock(g,
  { section: true })` for each section group. `groupBlock(g, { section = false } = {})` uses `g.key` for collapse
  (`toggleGroup(g.key, header, items)`; `toggleGroup(key, ...)` stores `key` in `ui.collapsed`); `section` adds the
  class `section-group` to header and items. `rowItems` skips nothing yet (all rows are `kind: "session"`).
  `style.css`: `.group-title.section-group` indented (e.g. `padding-left: 16px`), its name not upper-cased like the
  section titles (builder's call on exact CSS, keep it visually below the section title).
- [ ] **Step 6: Update the `sidebar-trees` check.** Its `read()` already prints folder headers as `# <name> (<count>)
  +`. New expected `first`: `["# 📌 Pinned", "# a (1) +", "Q:0", "# Open in app", "# work (1) +", "scripted-work:0",
  "# work (0) +", "# a (3) +", "P:0", "C:1", "R:0", "# b (0) +"]` (the builder adjusts if `read()` needs a
  distinguishing mark for section groups; keep "no session twice" and the C meta assertion). Update `second` / `third`
  the same way. Run `node scripts/ui-check/run.mjs sidebar-trees sidebar-folds` → `ok`.
- [ ] **Step 7:** `npm test` → PASS. Commit: `feat(desktop): Pinned and Open in app grouped by folder`.

### Task 2: Open / Closed subgroups

**Files:**
- Modify: `electron/renderer/ui-state.js` (`listModel`: option `shown`, split, `kind: "sub"` rows)
- Modify: `electron/renderer/app.js` (`loadUi`, `saveUi`, `rowItems`, new `subHeader`, `toggleClosed`, delete cleanup
  next to `ui.folded.delete(s.sessionId)` in the delete flow)
- Modify: `electron/renderer/style.css` (`.sub-title`)
- Test: `electron/test/ui-state.test.mjs`, `scripts/ui-check/checks.mjs` (new check `sidebar-closed`; update
  `sidebar-trees`, `sidebar-folds` expectations if they change)

**Interfaces:**
- Consumes: Task 1's shapes and `keys`.
- Produces: `listModel` option `shown: { has(key): boolean }` (default empty set). Row union adds
  `{ kind: "sub", which: "open" | "closed", key: string | null, depth, count, collapsed, hidden: string[] }`.
  `ui.shown: Set<string>` stored under `shown` in `UI_KEY`.

Split rules (section groups only; lower groups untouched):
- Top level of a section group: open trees (any member open), then closed trees. When closed trees exist: an
  `open` header (depth 0, `key: null`, `count` = sessions in open trees, `hidden: []`, `collapsed: false`) precedes the
  open trees only if there are some; then a `closed` header (depth 0, `key: keys.closedTop(cwd)`, `count`, `hidden` =
  all their session ids in emitted order), then the closed trees' rows unless collapsed. In Open in app no tree is
  closed, so no headers.
- Inside an **open** node (the node's subtree is open), children sorted by name split the same way at
  `depth = node depth + 1`, with `key: keys.closedChildren(node id)` for the `closed` header; open children recurse
  with this rule; closed children (and every node of a closed tree) emit their subtree plainly, alphabetical, no
  headers.
- Folding: a folded session hides every following entry deeper than itself (headers included); its `hidden` lists
  all its descendant session ids depth-first alphabetical, including those inside a collapsed Closed (whose rows were
  never emitted). `hasChildren` = it has child sessions in the tree.
- `collapsed` of a `closed` header: `!shown.has(key) && !query`.

- [ ] **Step 1: Write the failing tests** (`ALL = { has: () => true }` as `shown` where a test wants every Closed
  expanded; update existing section tests that now land in a collapsed Closed to pass `shown: ALL`, e.g. the Pinned
  ordering tests, and `a closed child of an open parent stays under it` → expected `["p:0", "sub:closed:1"]` collapsed
  and `["p:0", "sub:closed:1", "c:1"]` with `ALL`). Use `fmt = (r) => r.kind === "sub" ? \`sub:${r.which}:${r.depth}\` :
  \`${r.s.sessionId}:${r.depth}\``. New tests:
  - `pinned trees split into Open and Closed, Closed collapsed by default`: pinned p (open child c) and q (closed),
    same cwd → rows `["sub:open:0", "p:0", "c:1", "sub:closed:0"]`; closed header `count 1`, `hidden ["q"]`,
    `collapsed true`, `key keys.closedTop(cwd)`; with `shown: new Set([keys.closedTop(cwd)])` → `... "sub:closed:0",
    "q:0"]`, `collapsed false`.
  - `no Open header without a Closed`: pinned p with open member only → rows start with `"p:0"`.
  - `only closed pinned trees: Closed header without Open`: → `["sub:closed:0"]`.
  - `Open in app has no top-level headers`.
  - `children split under an open node`: open p with children a (open), b (closed, child b1), c (closed) → collapsed:
    `["p:0", "sub:open:1", "a:1", "sub:closed:1"]`, closed header `count 3`, `hidden ["b", "b1", "c"]`, `key
    keys.closedChildren("p")`; with `ALL` → `[..., "sub:closed:1", "b:1", "b1:2", "c:1"]` (no headers under b).
  - `open grandchild keeps the path open`: p → a → g, only g open → `["p:0", "a:1", "g:2"]` (no headers: no closed
    siblings), and adding a closed sibling of a puts it under `sub:closed:1`.
  - `a fold hides subgroup headers`: open p folded, children as above → `["p:0"]`, `hidden` = all 4 descendants
    alphabetical, depth-first.
  - `a query expands every Closed and keeps shown unchanged`.
  - `lower groups have no headers` (an all-closed tree in a lower group keeps today's rows).
- [ ] **Step 2:** `node --test electron/test/ui-state.test.mjs` → new tests FAIL.
- [ ] **Step 3: Implement the split in `listModel`** per the rules above (replace the section path's `alphabetical` +
  `flatten` with a recursive emitter that knows `open`; keep `alphabetical` / `treeRows` for lower groups untouched).
- [ ] **Step 4:** `node --test electron/test/ui-state.test.mjs` → PASS.
- [ ] **Step 5: App.** `loadUi`: `shown: set(raw.shown)`; `saveUi`: store `shown: [...shown]`. `renderList` passes
  `shown: ui.shown`. `rowItems` maps `kind: "sub"` to `subHeader(r)`: a `div.sub-title` with `--depth`; `open` →
  text `Open`; `closed` → a `button` with chevron, `aria-expanded`, text `Closed · ${r.count}`, `onclick:
  toggleClosed(r.key)`, plus `foldMarksEl(r.hidden)` when `r.collapsed`. `toggleClosed(key)`: refuse while the filter
  has text (status `Clear the filter to collapse or expand Closed.`), else toggle `ui.shown`, `saveUi()`,
  `renderList()`. Delete flow: also `ui.shown.delete(UiState.keys.closedChildren(s.sessionId))` in the same `|`
  expression as `pinned` / `folded`. CSS `.sub-title`: muted, 11px, indented like a row at `--depth`.
- [ ] **Step 6: UI check `sidebar-closed`** (mode `off`, modelled on `sidebar-folds`: fake `sessions` / `links`,
  restore in `finally`): pinned tree P (open view `scripted-work` as child) and pinned closed Q in one folder → the
  section group shows `Open`, `Closed · 1`, Q not listed; clicking the Closed header lists Q and
  `JSON.parse(localStorage.getItem(UI_KEY)).shown` contains `UiState.keys.closedTop(cwd)`; `loadUi().shown` has it;
  under scripted-work's parent a closed sibling appears only after its `Closed · 1` is clicked; with search text a
  click on a Closed header leaves `ui.shown` unchanged and sets the status text. Update `sidebar-trees` /
  `sidebar-folds` expectations where a pinned/open tree now shows headers (e.g. `sidebar-folds` links
  `scripted-work` under C: G becomes a closed sibling). Run `node scripts/ui-check/run.mjs sidebar-closed
  sidebar-trees sidebar-folds` → `ok`.
- [ ] **Step 7:** `npm test` → PASS. Commit: `feat(desktop): Open and Closed subgroups in Pinned and Open in app`.

### Task 3: Reveal the opened session's group

**Files:**
- Modify: `electron/renderer/app.js` (`renderList` options extracted, `activate`, `setLinks`, new
  `revealSection(id)`)
- Test: `scripts/ui-check/checks.mjs` (new check `sidebar-reveal`)

**Interfaces:**
- Consumes: `listModel(...).sectionKey` (Task 1), `ui.collapsed`.
- Produces: `listOptions(query)` returning the options object `renderList` passes today (pinned, open, collapsed,
  folded, shown, query, tree, nameOf); `sectionKeyOf(id) -> string | undefined` =
  `UiState.listModel(listedSessions(), listOptions("")).sectionKey.get(id)`; `revealSection(id)`: if
  `sectionKeyOf(id)` is in `ui.collapsed`, delete it and `saveUi()`.

- [ ] **Step 1: Write the UI check `sidebar-reveal`** (mode `off`): with two open-in-app folders, collapse both
  section groups (click their headers), then `activate` a session of folder A (a fake open view is not needed:
  `app.newSession()` gives `scripted-work`; put a fake listed session of another folder pinned for the second
  group) → A's group expands, the other stays collapsed, an expanded or collapsed `Closed` keeps its state; a
  `setLinks(links)` broadcast with no change after the user collapses A's group again → still collapsed; a new link
  that moves the active session's tree into another section group (e.g. its new parent is pinned) → that group
  expands.
- [ ] **Step 2:** `node scripts/ui-check/run.mjs sidebar-reveal` → FAIL.
- [ ] **Step 3: Implement.** `renderList` uses `listOptions(q)`. `activate(id)`: `revealSection(id)` right after
  `unfoldAncestors(id)`. `setLinks`: before re-indexing take `const keyBefore = activeId && sectionKeyOf(activeId)`;
  after `unfoldAncestors(activeId, above)`, `if (activeId && sectionKeyOf(activeId) !== keyBefore)
  revealSection(activeId)`.
- [ ] **Step 4:** `node scripts/ui-check/run.mjs sidebar-reveal sidebar-closed sidebar-trees sidebar-folds` → `ok`;
  `npm test` → PASS.
- [ ] **Step 5:** Commit: `feat(desktop): opening a session expands its sidebar group`.

### Task 4: Resizable sidebar and quieter rows

**Files:**
- Modify: `electron/renderer/ui-state.js` (`SIDEBAR`, `sidebarWidth`, export)
- Modify: `electron/renderer/index.html` (handle element after `#sidebar`)
- Modify: `electron/renderer/app.js` (`loadUi`, `saveUi`, `applySidebarWidth`, `dragSidebar`, wiring at start)
- Modify: `electron/renderer/style.css` (`#sidebar`, `.side-handle`, `--faint`, `.item .t b`, `.item .m .m-text`)
- Test: `electron/test/ui-state.test.mjs`, `scripts/ui-check/checks.mjs` (new check `sidebar-width`)

**Interfaces:**
- Produces: `UiState.SIDEBAR = { min: 300, max: 600, def: 300 }`; `UiState.sidebarWidth(stored) -> number`
  (finite → clamped to [min, max]; else `def`); `ui.sidebarWidth` stored under `sidebarWidth`.

- [ ] **Step 1: Test `sidebarWidth clamps`:** `sidebarWidth(450) === 450`, `(299) === 300`, `(9999) === 600`,
  `(-1) === 300`, `(NaN) === 300`, `("abc") === 300`, `(undefined) === 300`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement; run → PASS.
- [ ] **Step 4: UI check `sidebar-width`** (mode `off`): the sidebar starts at 300 px wide
  (`getBoundingClientRect().width`, ±1); dispatch pointerdown / pointermove (+200 px) / pointerup on `.side-handle` →
  ~500 px, `JSON.parse(localStorage.getItem(UI_KEY)).sidebarWidth` ~500, `loadUi().sidebarWidth` ~500; a move of
  +1000 px → 600; of −1000 px → 300; a `dblclick` on the handle → 300 and stored 300; the meta line's computed colour
  is `rgb(110, 118, 129)` and the title's `font-weight` is `400`. Restore the stored width in `finally`.
- [ ] **Step 5:** run → FAIL.
- [ ] **Step 6: Implement.** `index.html`: `<div id="side-handle" class="side-handle"></div>` directly after
  `</aside>` of `#sidebar`. `loadUi`: `sidebarWidth: UiState.sidebarWidth(raw.sidebarWidth)`; `saveUi` stores it.
  `applySidebarWidth()` sets `#sidebar` `style.width`. `dragSidebar(e)`: copy of `dragPanel`'s pattern (button 0,
  `preventDefault`, start width from `getBoundingClientRect`, `ui.sidebarWidth = UiState.sidebarWidth(start +
  m.clientX - startX)` live, `body.panel-resizing` during, `saveUi()` and `layoutPanels()` at the end); `dblclick` →
  `SIDEBAR.def`, save, `layoutPanels()`. CSS: `#sidebar` drops `width: 300px` and `border-right` (keeps
  `min-width: 220px`, flex shrink as today); `.side-handle` like `.panel-handle` (1 px `var(--border)`, `::before`
  grab area, accent on hover and while `body.panel-resizing`, `cursor: col-resize`, `flex: none`). Quieter rows:
  `:root { --faint: #6e7681; }`, `.item .t b { font-weight: 400 }`, `.item .m .m-text { color: var(--faint) }`
  (`.fold-marks` unchanged).
- [ ] **Step 7:** `node scripts/ui-check/run.mjs sidebar-width sidebar-closed sidebar-trees sidebar-folds
  sidebar-reveal` → `ok`; `npm test` → PASS. If a UI baseline check compares sidebar pixels or styles and fails only
  because of this intended change, re-record with `--record` for that check and say so in the commit.
- [ ] **Step 8:** Commit: `feat(desktop): resizable sidebar, quieter session rows`.

### Task 5: Finish

- [ ] **Step 1:** Full `npm test` and `node scripts/ui-check/run.mjs` (all checks); compare with Task 0's baseline;
  only the known unrelated failures may remain.
- [ ] **Step 2:** Backlog file `docs/superpowers/backlog/2026-12-16-sidebar-sections-deferred.md` (layout of the files
  already there, sections A–D) with every deferred review finding, plus open manual checks: real app on Linux with
  many sessions (look and feel of headers, indentation, the handle), Windows/macOS not run, keyboard resizing absent
  (non-goal). Commit on the branch.
