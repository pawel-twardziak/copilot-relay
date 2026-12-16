# Changes Panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The changes browser leaves its full-window overlay and becomes the third tenant (`changes`) of a session
view's right-hand panel slot, beside the chat; the slot's tenant and hidden state, and the browser's state, are
remembered per session.

**Architecture:** One `createFilePreview` instance and one `#file-preview` element, moved into the active view's
`.chat-row` when that view's slot shows Changes on screen (`attach(v)`), detached otherwise (`detach()`, which
snapshots the session's browser state). Per-session slot state and browser memory live in a new pure module
`PanelMemory` (`electron/renderer/panel-memory.js`) stored in `localStorage` under its own key; geometry and the
slot rule stay in `UiState`. `app.js` decides when the browser is on screen (`syncChangesHost()`).

**Tech Stack:** Electron renderer (plain JS, classic scripts), `node:test` (`npm test`), the UI check
(`node scripts/ui-check/run.mjs <name>`, xvfb on Linux).

**Spec:** `docs/superpowers/specs/2026-12-16-changes-panel-design.md` (Goals 1–14 and "Calls made" 1–6 are both
binding).

## Global Constraints

- Geometry: `UiState.CHANGES = { min: 360, def: 0.55, listFoldAt: 640, bothMin: 720, list: 260 }`; `PANEL` unchanged
  (`min 280, chatMin 480, def 420, drawerGap 40`). Changes is narrow below `480 + 360 = 840` px row width; its drawer
  is `row − 40` px wide.
- Tenants: `"activity" | "comms" | "changes"`. Slot state per session: `{ tenant, hidden }`. `ui.slotDefault` (same
  shape) replaces `ui.rightPanel` / `ui.panelCollapsed`; migration: `{ tenant: raw.rightPanel === "comms" ? "comms" :
  "activity", hidden: raw.panelCollapsed === true }` when `slotDefault` is absent.
- Storage: `PanelMemory` key `copilot-sessions.changes-sessions.v1`, one record per session id:
  `{ slot?: { tenant, hidden }, maximized?: boolean, listFolded?: boolean, sel?: { key, version } | null,
  link?: { path, line } | null, filter?: string }`. Scroll positions are in memory only. `PREFS_KEY` unchanged.
- Who writes what (spec call 4): session slot state ← header slot buttons, » / ✕ / Esc hiding, ⤢, a chat file link
  (tenant `changes`), `showInPanel` (tenant `activity`). `ui.slotDefault` ← header slot buttons and » / ✕ / Esc
  hiding only. A session without `slot` follows `ui.slotDefault` live.
- Copy: `Both` disabled title `Needs a wider panel`; `↗` title `Open in the system app`; `⤢` titles `Maximise`
  / `Side by side (Esc)`; `☰` title `Show or hide the file list`; `‹` / `›` titles `Previous file` / `Next file`.
- Worktree: `.claude/worktrees/feat+changes-panel`, branch `feat/changes-panel`. Stage files by name, never `git add
  -A`. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- Typing in the message box while the Changes panel is open: Esc stops the turn, Ctrl+F opens the chat's find bar,
  Tab moves on — none reach the browser (Task 3 check `changes-panel-keys`).
- Switching from a session showing Changes to one showing Activity and back, while a list read is in flight: the late
  answer of the first read is dropped, the browser shows the right session's list (Task 3 check
  `changes-panel-switch`, switch twice quickly).
- A session deleted while its record is stored and the browser shows it: browser detached, record gone from storage
  (Task 5 check `changes-memory`, delete step).
- A stored record that is garbage or from an older shape (`"x"`, `{ slot: { tenant: "bogus" } }`, `filter: 5`):
  ignored field by field, never throws (Task 1 test `PanelMemory.parse tolerates garbage`).
- A permission card arriving in a session whose Changes is maximised: the log shows again, ⤢ off and stored (Task 4
  check `changes-max`).

---

### Task 0: Workspace

- [ ] **Step 1:** In the worktree, symlink dependencies: `ln -s ../../../node_modules node_modules` (worktree root)
  and `ln -s ../../../../electron/node_modules node_modules` inside `electron/`. Add `node_modules` to
  `$(git rev-parse --git-common-dir)/info/exclude` if absent; `git status` must not list them.
- [ ] **Step 2:** `npm --prefix electron run copy-relay`. `npm test` → all pass, note the count. `node
  scripts/ui-check/run.mjs changes-browser panel-collapse drawer comms-switch` → `ok`. Known unrelated failures on
  main: `settings-page`, `action-card`, `log-keeps-place` (flaky).

### Task 1: Pure logic — geometry, slot rule, file stepping, PanelMemory

**Files:**
- Modify: `electron/renderer/ui-state.js` (`CHANGES`, `panelLayout`, `slotPanel`, export)
- Modify: `electron/renderer/changes-model.js` (`step`, export)
- Create: `electron/renderer/panel-memory.js` (global `PanelMemory`, CommonJS export like `ui-state.js`)
- Modify: `electron/renderer/index.html` (load `panel-memory.js` before `app.js`, after `ui-state.js`)
- Test: `electron/test/ui-state.test.mjs`, `electron/test/changes-model.test.mjs`, create
  `electron/test/panel-memory.test.mjs` (same style as `ui-state.test.mjs`)

**Interfaces:**
- Produces: `UiState.panelLayout(viewWidth, stored, tenant = "activity") -> { narrow, width }`. For `activity` /
  `comms` unchanged. For `changes`: `narrow = viewWidth < 840`; narrow → `width = viewWidth − 40`; wide → `want =
  Number.isFinite(stored) ? stored : Math.round(viewWidth * 0.55)`, `width = max(360, min(want, viewWidth − 480))`.
- Produces: `UiState.slotPanel(choice, activityAvailable, commsAvailable)`: `"changes"` when `choice === "changes"`,
  else today's rule (never `"changes"`).
- Produces: `ChangesModel.step(keys: string[], current: string | null, dir: 1 | -1) -> string | null`: the
  neighbour of `current` in `keys`; `null` at the ends; `current` null or not in `keys` → `dir === 1 ? keys[0] ?? null
  : null`.
- Produces: `PanelMemory`:
  - `parse(text) -> Map<string, Record>`: `JSON.parse` of an object; each field validated alone (`slot.tenant` one of
    the three, `slot.hidden` boolean; `maximized` / `listFolded` booleans; `sel` `{ key: string, version: string }`
    or null; `link` `{ path: string, line: number | null }` or null; `filter` string); invalid fields dropped, empty
    records dropped; any parse error → empty Map.
  - `serialize(map) -> string`.
  - `prune(map, liveIds: Set<string>) -> boolean` (removed any).
  - `slotOf(map, id, def) -> { tenant, hidden, own: boolean }` (`own` false → it is `def`).
  - `parseSlot(raw) -> { tenant, hidden } | null`.
  - `KEY = "copilot-sessions.changes-sessions.v1"`.

- [ ] **Step 1: Write the failing tests.**
  - `panelLayout: changes is narrow below 840 px and its drawer takes the row`: `panelLayout(840, NaN, "changes")` →
    `{ narrow: false, width: 360 }` (0.55 × 840 = 462, capped at 840 − 480 = 360); `panelLayout(2000, NaN, "changes")` → `{ narrow: false, width:
    1100 }`; `panelLayout(2000, 3000, "changes")` → `width: 1520`; `panelLayout(2000, 100, "changes")` → `width:
    360`; `panelLayout(839, 500, "changes")` → `{ narrow: true, width: 799 }`. Existing `panelLayout` tests unchanged.
  - `slotPanel: changes when chosen, never as a fallback`: `slotPanel("changes", false, false) === "changes"`,
    `slotPanel("activity", false, false) === null`, `slotPanel("comms", false, false) === null`,
    `slotPanel("activity", false, true) === "comms"`.
  - `step walks the keys and stops at the ends`: keys `["a","b","c"]`: `("b",1)→"c"`, `("b",-1)→"a"`, `("c",1)→null`,
    `("a",-1)→null`, `(null,1)→"a"`, `("zz",1)→"a"`, `(null,-1)→null`, `([],null,1)→null`.
  - `PanelMemory round-trips a record`, `PanelMemory.parse tolerates garbage` (inputs `"x"`, `"null"`, `"[1]"`,
    `{"s":{"slot":{"tenant":"bogus","hidden":true},"filter":5,"maximized":true}}` → `s` keeps only `maximized:
    true`), `prune removes unknown sessions` (returns true once, false after), `slotOf falls back to the default`
    (no record → `{ ...def, own: false }`; record with slot → `own: true`).
- [ ] **Step 2:** `node --test electron/test/ui-state.test.mjs electron/test/changes-model.test.mjs
  electron/test/panel-memory.test.mjs` → the new tests FAIL.
- [ ] **Step 3:** Implement as in Interfaces.
- [ ] **Step 4:** Same command → PASS; `npm test` → PASS.
- [ ] **Step 5:** Commit: `feat(desktop): geometry, slot rule and per-session memory model for the changes panel`.

### Task 2: Slot state per session (Activity / Communication)

**Files:**
- Modify: `electron/renderer/app.js` (`loadUi` / `saveUi` ~4950 / ~5105, `setRightPanel`, `setPanelCollapsed`,
  `SessionView.updatePanelShown`, `layoutPanel`, `switchPanel`, `showPanel`, `togglePanel`, `hidePanel`,
  `revealPanel`, `showInPanel`; a module-level `panelMemory` loaded with `PanelMemory.parse(localStorage...)` and a
  `savePanelMemory()`; prune in `refresh` after the session list loads)
- Test: `scripts/ui-check/checks.mjs` — update `comms-switch`, `comms-same-tree`, `comms-narrow`, `panel-collapse`,
  `drawer*` and the helper at line ~202 that read `ui.rightPanel` / `ui.panelCollapsed`; new check
  `slot-per-session`.

**Interfaces:**
- Consumes: Task 1 `PanelMemory`, `UiState.slotPanel`.
- Produces on `SessionView`: `slot() -> { tenant, hidden, own }` (`PanelMemory.slotOf(panelMemory, id,
  ui.slotDefault)`); `setSlot(patch: { tenant?, hidden? }, { asDefault = false } = {})` — writes the session's record
  (`own` becomes true), with `asDefault` also `ui.slotDefault`, saves, re-lays this view (and every view without
  `own` when the default changed). Replaces `setRightPanel` / `setPanelCollapsed` (removed).
- Produces: `ui.slotDefault: { tenant, hidden }` in `UI_KEY` (migration as in Global Constraints); `ui.rightPanel`,
  `ui.panelCollapsed` no longer stored.

- [ ] **Step 1: Write the check `slot-per-session`:** two sessions in one tree (both have Communication; give one an
  activity entry as `comms-switch` does). In A choose Communication (header button); in B the slot still shows the
  default (Activity); hide B's panel (»); A still shows Communication not collapsed; reload the app → A Communication,
  B collapsed; a third session opened after that has the default `{ tenant: "activity", hidden: true }` (» updated
  the default). Assert through `v.panelKind`, `v.row.classList.contains("collapsed")` and
  `JSON.parse(localStorage.getItem("copilot-sessions.changes-sessions.v1"))`.
- [ ] **Step 2:** `node scripts/ui-check/run.mjs slot-per-session` → FAIL.
- [ ] **Step 3: Implement.** Every read of `ui.rightPanel` / `ui.panelCollapsed` in views goes through `this.slot()`.
  Header buttons: `setSlot({ tenant: kind, hidden: false }, { asDefault: true })` or, on the shown tenant's button,
  toggle `hidden` (wide) / the drawer (narrow, unstored as today). » / Esc hide: `setSlot({ hidden: true }, {
  asDefault: true })` in wide; drawer close in narrow stays unstored. `showInPanel`: `setSlot({ tenant: "activity",
  hidden: false })`.
- [ ] **Step 4:** Update the existing checks listed above to the per-session behaviour (a choice no longer changes
  other sessions that have their own state; the stored values are read from `ui.slotDefault` / the `PanelMemory`
  key). Run `node scripts/ui-check/run.mjs slot-per-session comms-switch comms-same-tree comms-narrow panel-collapse
  panel-width drawer drawer-esc drawer-permission panel-links` → `ok`. `npm test` → PASS.
- [ ] **Step 5:** Commit: `feat(desktop): the right-hand panel's tenant and hidden state are per session`.

### Task 3: The browser as the Changes tenant

**Files:**
- Modify: `electron/renderer/index.html` (`#file-preview` stays where it is in the markup; `role="dialog"` → none,
  `aria-label="Changes"` kept)
- Modify: `electron/renderer/style.css` (~579–660: `#file-preview` from `position: fixed; inset: 0; z-index: 1000` to
  a slot tenant sized like `.activity-panel` — `flex: none; display: flex; min-height: 0; position: relative`; narrow
  and collapsed rules next to `.chat-row.narrow > .comms-panel` ~258–261 extended to `#file-preview`; `.fp-confirm`
  absolute inside it)
- Modify: `electron/renderer/file-preview.js` (`showOverlay` → `attach`, `close` → `detach`, `show` removed, key
  handling, `askConfirm` / `cancelConfirm` / `fail` without `confirmOnly`, `reveal` callback)
- Modify: `electron/renderer/app.js` (header `Changes` button → `switchPanel("changes")`; `updatePanelShown` /
  `layoutPanel` / `dragPanel` with the Changes geometry and `ui.changesWidth`; new `syncChangesHost()`; `activate`,
  Schedules button, `openJobRun` no longer call `filePreview.close()`; `changeTextScale` and the Ctrl+F handler
  ~5947–5995 route by focus / pointer)
- Test: `scripts/ui-check/checks.mjs` — update `changes-browser`, `changes-search`, `changes-split`, `changes-zoom`,
  `changes-opened`, `changes-records`, `link-e2e`, `link-card`, `panel-links` to open the browser through the header
  button and to expect it inside the active view's `.chat-row`; new checks `changes-panel-keys`,
  `changes-panel-switch`, `changes-panel-narrow`.

**Interfaces:**
- Consumes: Task 1 geometry, Task 2 `slot()` / `setSlot`.
- Produces in `createFilePreview({ api, h, md, onStatus, reveal })`: `reveal(v)` — app callback that makes `v`'s
  slot show Changes on screen (`v.setSlot({ tenant: "changes", hidden: false })`, open the drawer when narrow, then
  `syncChangesHost()`).
- Produces on the returned object: `attach(v)` (move `el` into `v.row` after `v.commsPanel`, show it for `v`, read the
  list; idempotent for the same `v`), `detach()` (today's `close()` work, `el` hidden; idempotent), `host` getter
  (the attached view or null), `contains(node) -> boolean`, `open(v, href, base)` (unchanged contract), `changeScale`,
  `forget(sessionId)` (detaches when it shows that session). `show` and `isOpen` are removed.
- Produces in `app.js`: `syncChangesHost()` — the active view `v` has Changes on screen when `v.panelKind ===
  "changes"` and (`!v.isNarrow() && !v.slot().hidden` or `v.isNarrow() && v.drawerOpen`); then `filePreview.attach(v)`
  unless `filePreview.host === v`; otherwise `filePreview.detach()`. Called at the end of `activate`, `updatePanelShown`,
  `layoutPanel`, `setDrawer`.
- Produces: `ui.changesWidth` (number | undefined) in `UI_KEY`, written by `dragPanel` when the tenant is `changes`.

- [ ] **Step 1: Write the new checks.**
  - `changes-panel-keys`: Changes open beside the chat; focus the message box; `Escape` keydown on it → the panel
    still shows (`!FP.hidden`) and the turn's stop path runs as today (assert as the existing Esc-stops check does);
    Ctrl+F in the message box → the chat's find bar opens, the browser's does not; focus the diff pane, Ctrl+F → the
    browser's find bar; Tab from the browser's last focusable element leaves the panel (no trap); Esc in the panel
    with the find bar closed → the panel hides (`v.row.classList.contains("collapsed")`) and
    `document.activeElement` is the header's `Changes` button.
  - `changes-panel-switch`: session A shows Changes, session B shows Activity; activate B → `FP.hidden` and
    `filePreview.host === null`; activate A, then immediately B, then A → the list shown is A's (group named after A's
    folder), one list request answered last wins (no B rows).
  - `changes-panel-narrow`: window so the row is 800 px → Changes is a drawer of 760 px; at a 1400 px row it sits
    beside the log, log width ≥ 480, panel width = `round(0.55 × row)` clamped; drag the handle → `ui.changesWidth`
    stored and Activity's width (`ui.panelWidth`) unchanged.
- [ ] **Step 2:** `node scripts/ui-check/run.mjs changes-panel-keys changes-panel-switch changes-panel-narrow` →
  FAIL.
- [ ] **Step 3: Implement the CSS and the move** (`attach` / `detach` / `syncChangesHost`, the header button, width
  and drawer). A link (`open`) calls `reveal(v)` where it called `showOverlay(v)`; `askConfirm` calls `reveal(v)` and
  shows the box inside the panel; `confirmOnly` goes (deny just hides the box, the panel stays with the list).
- [ ] **Step 4: Scope the keys.** The document-level capture listener becomes a `keydown` listener on `el` (still
  capture, so the browser's keys are handled before inner listeners), acting only on events whose target is inside
  `el`; it no longer stops events outside `el`; Tab is not handled. Esc order (this task's part): confirmation → the
  filter's text → find bar → hide the panel (wide: `setSlot({ hidden: true }, { asDefault: true })`; narrow: drawer
  closed) and focus the header's `Changes` button. App handlers: `changeTextScale(dir, target)` gives the browser the
  step when `filePreview.contains(document.activeElement)` (keys) or the wheel event's target is inside it; the
  global Ctrl+F handler skips when `filePreview.contains(document.activeElement)`. The copy handler keys on
  `filePreview.contains(getSelection().anchorNode)` instead of `el.hidden`.
- [ ] **Step 5: Update the existing checks** listed in Files (open via `[...V.el.querySelectorAll(".head
  button")].find((b) => b.textContent === "Changes")`, which now toggles the slot; "closes" become "hides" with
  `FP.hidden` true because the browser detaches). `link-e2e` needs `npm --prefix electron run copy-relay` first.
  Run them all plus the three new ones → `ok`. `npm test` → PASS.
- [ ] **Step 6:** Commit: `feat(desktop): the changes browser is a panel beside the chat`.

### Task 4: Panel head, file list column, maximise, Both needs room

**Files:**
- Modify: `electron/renderer/index.html` (`.fp-head`: `☰`, `‹`, `›` before `.fp-title`; `↗` replaces "Open in system
  app"; `⤢` before close; close button text set by the view's layout: `»` wide, `✕` narrow)
- Modify: `electron/renderer/file-preview.js` (list column fold / overlay, stepping, maximise, Both gating, Esc steps)
- Modify: `electron/renderer/style.css` (`.fp-list` width `260px`; `#file-preview.list-folded .fp-list` hidden;
  `#file-preview.list-overlay .fp-list` absolute over the panes with the drawer's shadow; `.chat-row.changes-max >
  .log, .chat-row.changes-max > .panel-handle { display: none }` and the panel `flex: 1`)
- Modify: `electron/renderer/app.js` (`openCard` turns maximise off and stores it; `layoutPanel` applies
  `changes-max` from the session's record when the tenant is Changes and not narrow)
- Test: `scripts/ui-check/checks.mjs` new checks `changes-list-column`, `changes-max`, `changes-both-room`

**Interfaces:**
- Consumes: Task 1 `ChangesModel.step`, `CHANGES`; Task 2 `PanelMemory` records via a small app API passed to
  `createFilePreview`: `memory: { get(id) -> Record, set(id, patch) }` (app saves on `set`).
- Produces: per-session `listFolded` and `maximized` (stored through `memory.set`); the panel's measured width is read
  with a `ResizeObserver` on `el` (fold below 640 px into overlay mode; Both below a panes width of 720 px).
- Stepping order: the keys of the rows the list draws, in order — repository files of groups that are not collapsed,
  then loose files, then opened files, all after the filter; commits and hits skipped.

- [ ] **Step 1: Write the checks.**
  - `changes-list-column`: panel ≥ 640 px: `☰` hides the list (`.fp-list` not displayed), `‹ ›` appear; `›` with
    README.md selected selects the next file of the list; `☰` again shows it; reload → still folded for that session,
    another session not folded. Panel < 640 px: list folded regardless of the stored value; `☰` shows it as overlay;
    clicking a file closes the overlay and selects it; Esc in the overlay closes it only (panel stays).
  - `changes-max`: `⤢` → `.log` not displayed, composer visible, panel fills the row; Esc → side by side; `⤢` again,
    then a permission card arrives (as `drawer-permission` makes one) → log visible, the record's `maximized` false;
    in the narrow layout `⤢` is hidden.
  - `changes-both-room`: with view `both` stored, panes area < 720 px → `Both` disabled with title `Needs a wider
    panel`, diff shown, stored `view` still `both`; widen → both panes show.
- [ ] **Step 2:** Run the three → FAIL.
- [ ] **Step 3: Implement.** Esc order becomes: confirmation → list overlay → filter text → find bar → maximised
  back to side by side (`memory.set(id, { maximized: false })`) → hide the panel.
- [ ] **Step 4:** Run the three new checks and the Task 3 checks → `ok`. `npm test` → PASS.
- [ ] **Step 5:** Commit: `feat(desktop): changes panel head, foldable file list, maximise`.

### Task 5: Per-session browser memory

**Files:**
- Modify: `electron/renderer/file-preview.js` (`detach` snapshots, `attach` restores; in-memory `scrolls:
  Map<sessionId, { list, diff, file }>`; `forget` drops both)
- Modify: `electron/renderer/app.js` (delete flow: `panelMemory.delete(id)` + save, next to `filePreview.forget`)
- Test: `scripts/ui-check/checks.mjs` new check `changes-memory`

**Interfaces:**
- Consumes: Task 4 `memory.get/set`; existing `sel`, `mode`, `cur`, `filterEl`, `afterList`, `ChangesModel.pick`,
  `loadOpened(my, rel, ask = false)`.
- Snapshot on `detach` (only when attached): `memory.set(id, { sel, link: mode === "file" ? { path: cur.path, line:
  cur.line ?? null } : null, filter: filterEl.value })`; scrolls of `itemsEl`, `diffEl`, the file pane's scroller.
- Restore on `attach` for a session other than `dataOf` or after a detach: set `sel` from the record (spec call 6:
  `afterList` / `pick` decides what is selected); a `link` record restores through `mode = "file"` + its path, so
  `afterList` → `locateCur`, or, when the path is an opened row, through `loadOpened(..., false)`; filter put back
  before the list is read and hits searched (`scheduleHits(0)`); scrolls applied once the list is drawn and once the
  pane content of the restored selection is painted, only while `seq` is unchanged since the restore (a newer
  selection or a link wins).

- [ ] **Step 1: Write the check `changes-memory`:** in A select `b.txt`'s commit, type a filter `txt`, scroll the
  diff; switch to B (Changes too) and select another file; back to A → commit row active, filter `txt`, diff
  scrollTop within 2 px of before; restart the app → A's selection and filter restored, scroll not required; a link
  in A's chat to `notes.txt` while A's memory holds `b.txt` → `notes.txt` shows (the link wins); delete session B
  while it is shown → `filePreview.host === null`, B's id absent from the stored JSON.
- [ ] **Step 2:** `node scripts/ui-check/run.mjs changes-memory` → FAIL.
- [ ] **Step 3:** Implement as in Interfaces.
- [ ] **Step 4:** `node scripts/ui-check/run.mjs changes-memory changes-panel-switch changes-browser changes-opened
  link-e2e` → `ok`. `npm test` → PASS.
- [ ] **Step 5:** Commit: `feat(desktop): each session remembers its changes browser`.

### Task 6: Docs and full run

**Files:**
- Modify: `electron/README.md` (lines ~83, ~210, ~583: the browser is a panel beside the chat; per-session memory;
  ⤢; ☰ / ‹ ›; keys only while the focus is in it; the slot is per session)
- Modify: the file header comment of `electron/renderer/file-preview.js` ("Full-screen changes browser" → the panel)

- [ ] **Step 1:** Update the docs.
- [ ] **Step 2:** `npm test` → PASS (count ≥ baseline + Task 1's). `node scripts/ui-check/run.mjs` (all) → only the
  known unrelated failures (`settings-page`, `action-card`, `log-keeps-place`); list any other.
- [ ] **Step 3:** Commit: `docs(desktop): changes panel in the README`.
