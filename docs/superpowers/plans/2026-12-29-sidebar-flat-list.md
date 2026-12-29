# Flat Session List Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the sidebar's sections and folder groups with one flat list ordered by last opening / closing, and move the row actions to a context menu.

**Architecture:** `UiState.listModel` (pure) returns one flat array of rows; `app.js` stamps openings and closings in the stored `ui` state and draws the rows. A new classic script `row-menu.js` holds the menu's pure item model and its DOM. `sessions:new` takes an optional parent for a manual sub-session.

**Tech Stack:** Electron, plain JS classic scripts in `electron/renderer`, `node --test`, `scripts/ui-check` (real app on the SDK double).

**Spec:** `docs/superpowers/specs/2026-12-29-sidebar-flat-list-design.md`

## Global Constraints

- Order: pinned, then open, then the rest; inside each by the last opening / closing, newest first, ties by session id.
- Units exactly: `45 s`, `5 min`, `2 h`, `3 d`, `4 mo`, `1 y`; no "ago".
- UI text in English. Texts: `Open the session to rename it`, `Wait until Copilot finishes this turn`, `Only a main session can be pinned.`
- No new dependencies. Every session row keeps the marks it has today except the 📌 and 🗑 buttons.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.
- UI checks that already fail on `main`: `action-card`, `comms-narrow` (and `signal-kills-copilots` is unstable). Compare with `main` before blaming the branch.

## Review Focus

- First start after the update (no stored dates, old `collapsed` / section `shown` keys, pinned children): the list shows, ordered by activity, without errors. Task 1, Task 2.
- A view rebuilt by the app (history cut, Setup change, failed delete): the row does not move. Task 2.
- Closing a parent with open children: the parent is at the top of the rest, its children in its Closed. Task 2.
- The list re-renders while the menu is open: the menu stays and acts on the session it was opened for; if that session is gone, the menu closes. Task 3.
- The broker is off when a sub-session is started: the dialog stays with the reason, no stray session remains. Task 4.

---

### Task 1: The flat list model

**Files:**
- Modify: `electron/renderer/ui-state.js` (`keys`, `folderName`, `listModel`, exports)
- Test: `electron/test/ui-state.test.mjs`

**Interfaces:**
- Produces: `UiState.listModel(rows, { pinned, open, folded, shown, moved, query, tree }) -> Row[]`, `moved: Map<sessionId, ms>`.
  `Row` = `{ kind: "session", s, depth, showProject, hasChildren, folded, hidden, main, pinned }` or
  `{ kind: "sub", which: "open" | "closed", key, depth, count, collapsed, hidden }`; `main` is `depth === 0`, `pinned` is true only on a main row.
- Produces: `UiState.keys = { closedChildren(id) }` (same string as now), `UiState.isMain(tree, id, listed: Set) -> boolean` (the root rule of `listModel`: no parent, itself, or a parent not listed), `UiState.sinceText(at, now = Date.now()) -> string` (`at`: ISO string or ms; `""` when it is not a date).
- Removes: `keys.group`, `keys.closedTop`, `sectionKey`, and options `collapsed`, `nameOf`. `folderName` stays.

- [ ] **Step 1: Write the failing tests.** Remove the tests of folder groups, sections and name order; keep the fold, filter, cycle and marks tests, adapted to a flat result. Add (`S`, `T`, `L`, `fmt` are the file's helpers):

```js
const D = (n) => Date.parse(`2026-12-${String(n).padStart(2, "0")}T10:00:00Z`);
const at = (o) => new Map(Object.entries(o));
const three = ["a", "b", "c", "d"].map((id) => S(id, `/${id}`, "2026-11-01T10:00:00Z"));

test("pinned, then open, then the rest, each by the last opening or closing", () => {
  const rows = [...three, S("e", "/e", "2026-11-01T10:00:00Z"), S("f", "/f", "2026-11-01T10:00:00Z")];
  const m = listModel(rows, { pinned: new Set(["a", "b"]), open: new Set(["b", "c", "d"]), moved: at({ a: D(2), b: D(1), c: D(3), d: D(4), e: D(5), f: D(6) }) });
  assert.deepEqual(m.map(fmt), ["a:0", "b:0", "d:0", "c:0", "f:0", "e:0"]);
  assert.deepEqual(m.map((r) => r.pinned), [true, true, false, false, false, false]);
});
test("without a stored date the last activity stands in; equal dates go by id", () => {
  const rows = [S("z", "/", "2026-12-03T10:00:00Z"), S("y", "/", "2026-12-03T10:00:00Z"), { ...S("x", "/", "2026-12-09T10:00:00Z"), lastActivityAt: "2026-12-01T10:00:00Z" }, S("w", "/", "2026-11-01T10:00:00Z")];
  assert.deepEqual(listModel(rows, { moved: at({ w: D(2) }) }).map(fmt), ["y:0", "z:0", "w:0", "x:0"]);
});
test("a closed parent with an open child is among the open ones, placed by its own date", () => {
  const m = listModel(three, { open: new Set(["b", "c"]), moved: at({ a: D(1), b: D(9), c: D(5), d: D(8) }), tree: T(L("a"), L("b", "a")) });
  assert.deepEqual(m.map(fmt), ["c:0", "a:0", "b:1", "d:0"]);
});
test("a pinned child does not lift its tree", () => {
  const m = listModel(three, { pinned: new Set(["b"]), moved: at({ a: D(1), c: D(5), d: D(4) }), tree: T(L("a"), L("b", "a")), shown: { has: () => true } });
  assert.deepEqual(m.map(fmt), ["c:0", "d:0", "a:0", "sub:closed:1", "b:1"]);
  assert.ok(m.every((r) => !r.pinned));
});
test("children are Open and Closed, each by date, at every level", () => {
  const rows = ["p", "k1", "k2", "k3", "k4", "g1", "g2"].map((id) => S(id, "/p", "2026-11-01T10:00:00Z"));
  const opts = { open: new Set(["p", "k1", "k2", "g1"]), moved: at({ k1: D(1), k2: D(2), k3: D(3), k4: D(4), g1: D(5), g2: D(6) }), tree: T(L("p"), L("k1", "p"), L("k2", "p"), L("k3", "p"), L("k4", "p"), L("g1", "k2"), L("g2", "k2")) };
  assert.deepEqual(listModel(rows, opts).map(fmt), ["p:0", "sub:open:1", "k2:1", "sub:open:2", "g1:2", "sub:closed:2", "k1:1", "sub:closed:1"]);
  assert.deepEqual(listModel(rows, { ...opts, shown: { has: () => true } }).slice(-3).map(fmt), ["sub:closed:1", "k4:1", "k3:1"]);
});
test("a main row shows its folder, a child only another one", () => {
  const rows = [S("p", "/p"), S("k", "/p"), S("m", "/other")];
  const m = listModel(rows, { open: new Set(["p", "k", "m"]), tree: T(L("p"), L("k", "p"), L("m", "p")) });
  assert.deepEqual(Object.fromEntries(m.map((r) => [r.s.sessionId, r.showProject])), { p: true, k: false, m: true });
});
test("isMain follows the list's roots", () => {
  const tree = T(L("a"), L("b", "a"));
  assert.equal(UiState.isMain(tree, "a", new Set(["a", "b"])), true);
  assert.equal(UiState.isMain(tree, "b", new Set(["a", "b"])), false);
  assert.equal(UiState.isMain(tree, "b", new Set(["b"])), true, "its parent is not listed");
});
test("sinceText", () => {
  const now = D(20);
  const s = 1000, d = 86400 * s;
  const cases = [[45 * s, "45 s"], [-5 * s, "0 s"], [60 * s, "1 min"], [3599 * s, "59 min"], [2 * 3600 * s, "2 h"], [3 * d, "3 d"], [30 * d, "1 mo"], [364 * d, "12 mo"], [365 * d, "1 y"]];
  for (const [ago, text] of cases) assert.equal(UiState.sinceText(now - ago, now), text);
  assert.equal(UiState.sinceText("nope", now), "");
});
```

- [ ] **Step 2:** Run `node --test electron/test/ui-state.test.mjs`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Keep the tree building and `nodeTree` / `emitList` logic, sorting by one comparator (`moved.get(id) ?? time(s)`, newest first, then id). An open node's children split into Open / Closed; a closed node's subtree is plain, as now. A closed root whose tree has no open member is a closed node: its children go under one `Closed` header (test "a pinned child…"), deeper levels are plain. `query` expands everything and keeps `shown` / `folded` untouched.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): flat session list model`. (`app.js` is adapted in Task 2; the app is broken in between.)

### Task 2: Draw the flat list, stamp openings and closings

**Files:**
- Modify: `electron/renderer/app.js` (`ago`, `loadUi`, `saveUi`, `openSession`, `newSession`, `reopenView`, `closeViewsNow`, `onDelegationCreated`, `refresh`, `togglePin`, `forgetSessionUi`, `item`, `rowItems`, `subHeader`, `listOptions`, `renderList`, `actionCard`, `runAction`, `setLinks`, `activate`), `electron/renderer/action-card.js`, `electron/renderer/style.css`
- Test: `scripts/ui-check/checks.mjs` (`sidebar-trees`, `sidebar-folds`, `sidebar-closed`; delete `sidebar-reveal`), `electron/test/action-card.test.mjs`

**Interfaces:**
- Consumes: Task 1's `listModel`, `isMain`, `sinceText`.
- Produces: `ui.moved: Map<string, number>` stored as an object under `moved`; `stampMoved(id)` (sets `Date.now()`, saves); `isMainSession(id) -> boolean`; `ActionCard.NOT_MAIN = "Only a main session can be pinned."`

- [ ] **Step 1: Write the failing checks.** `sidebar-trees` reads `.item-row` / `.sub-title` in order and asserts: no `.group-title` in an unfiltered list; pinned, open, rest by `ui.moved`; the pinned row has `.pin-mark`, no row has `.item-pin` / `.item-del`; the meta line matches `/^a · \d+ (s|min|h|d|mo|y) · /`. New check `sidebar-order` (real calls, mode `off`): open two sessions, `activate` the first: order unchanged; `closeView` one: it is the first of the rest; close a parent with an open child: the parent is the first of the rest and the child is in its `Closed · 1`; `reopenView(view)`: `ui.moved` unchanged; `loadUi()` returns the same `moved`; with a stored `UI_KEY` of the old shape (`collapsed`, section `shown` keys, no `moved`) `loadUi()` works and gives an empty map. `sidebar-closed`: only the children's Closed. `sidebar-folds`: the `m-text` pattern without "ago". `action-card.test.mjs`: the `NOT_MAIN` text.
- [ ] **Step 2:** Run `node scripts/ui-check/run.mjs sidebar-trees sidebar-order sidebar-folds sidebar-closed`. Expected: FAIL.
- [ ] **Step 3: Implement the state.** `loadUi` keeps only finite numbers in `moved`. Stamp in `openSession` when it creates a view (new option `stamp = true`; `reopenView` passes `false`), in `newSession`, in `onDelegationCreated`, and per id in `closeViewsNow` (not in `dropView`, which deletes also use). `forgetSessionUi` drops the id. `refresh` prunes `moved` for sessions that no longer exist, where it prunes `panelMemory`, under the same `complete` condition. Remove `ui.collapsed`, `toggleGroup`, `groupBlock`, `sectionKeyOf`, `revealSection` and their callers' uses; keep `unfoldAncestors`.
- [ ] **Step 4: Implement the drawing.** `renderList` appends `rowItems(listModel(...))` to `#session-list` directly, then the content results and the empty text as now. `item` shows the time in `<span class="m-time" data-at="…">` and `<span class="pin-mark" title="Pinned">📌</span>` on a pinned main row, without `.row-actions`. One `setInterval` of 10 s rewrites the text of every `.m-time`. `ago` goes when nothing uses it. Remove the CSS of what is gone; keep `.group-title` for "In messages" and the empty text.
- [ ] **Step 5: Pins of children.** `togglePin` does nothing for a child. `actionCard` answers a `pin` on a child at once with `reportAction(…, false, ActionCard.NOT_MAIN)` and an `unpin` with `alreadyText`; `runAction` gives the same two answers (the session may have become a child while the card waited).
- [ ] **Step 6:** Run the checks of Step 2 plus `content-search-sidebar`, and `npm test`. Expected: all pass.
- [ ] **Step 7: Commit** `feat(desktop): flat sidebar ordered by last opening or closing`.

### Task 3: The context menu

**Files:**
- Create: `electron/renderer/row-menu.js`, `electron/test/row-menu.test.mjs`
- Modify: `electron/renderer/index.html` (script before `app.js`), `electron/renderer/app.js` (`item`, `renderList`), `electron/renderer/style.css`
- Test: `scripts/ui-check/checks.mjs` (new check `sidebar-menu`)

**Interfaces:**
- Produces: `RowMenu.rowMenuItems({ cwd, main, pinned, open, dead, busy, deleting, relayOn }) -> Item[]`, `Item = { id: "folder" | "pin" | "rename" | "child" | "delete", label, title?, disabled }`; `RowMenu.openRowMenu({ items, x, y, h, onPick(id), onClose() }) -> { el, close() }`.
- Consumes: `newSession(cwd)`; Task 4 adds `newSession(cwd, { parentId })`. In this task `child` is listed and always disabled with the title `Sub-sessions need the relay (Settings → Relay)`.

- [ ] **Step 1: Write the failing unit tests.**

```js
const base = { cwd: "/x/web-app", main: true, pinned: false, open: true, dead: false, busy: false, deleting: false, relayOn: true };
const by = (o) => Object.fromEntries(rowMenuItems({ ...base, ...o }).map((i) => [i.id, i]));
test("a main session's items in order", () => assert.deepEqual(rowMenuItems(base).map((i) => [i.id, i.label, i.disabled]), [["folder", "web-app", false], ["pin", "Pin", false], ["rename", "Rename…", false], ["child", "New sub-session…", false], ["delete", "Delete…", false]]));
test("a child has no pin; a pinned one unpins", () => { assert.equal(by({ main: false }).pin, undefined); assert.equal(by({ pinned: true }).pin.label, "Unpin"); });
test("rename needs an open, idle session", () => {
  assert.deepEqual([by({ open: false }).rename.disabled, by({ open: false }).rename.title], [true, "Open the session to rename it"]);
  assert.equal(by({ dead: true }).rename.title, "Open the session to rename it");
  assert.equal(by({ busy: true }).rename.title, "Wait until Copilot finishes this turn");
});
test("no relay, no sub-session", () => assert.deepEqual([by({ relayOn: false }).child.disabled, by({ relayOn: false }).child.title], [true, "Sub-sessions need the relay (Settings → Relay)"]));
test("a session being deleted takes nothing but its folder", () => assert.deepEqual(rowMenuItems({ ...base, deleting: true }).filter((i) => !i.disabled).map((i) => i.id), ["folder"]));
test("no folder, no folder line", () => assert.equal(by({ cwd: undefined }).folder, undefined));
```

- [ ] **Step 2:** Run `node --test electron/test/row-menu.test.mjs`. Expected: FAIL, module missing.
- [ ] **Step 3: Implement `row-menu.js`** as a classic script with the same export pattern as `folder-row.js`. The menu is appended to `document.body` (`role="menu"`, class `row-menu`), clamped inside the window, first enabled item focused; ArrowUp / ArrowDown / Home / End, Escape, a click outside, a scroll of the list, a window blur or resize close it. The folder line is text with the path as its title and a `+` button (`role="menuitem"`, `aria-label` `New session in <cwd>`). Folder names are set as text.
- [ ] **Step 4: Write the failing check `sidebar-menu`:** a `contextmenu` event on a row opens the menu with that session's items; Pin moves the row to the top with `.pin-mark` and Unpin back; a child's menu has no Pin; Rename… activates the session and focuses `.title-rename`; `+` calls `newSession` with the row's cwd; `renderList()` while it is open keeps it; dropping the session from the list closes it; Escape closes it and focuses the row; at the window's bottom edge the menu stays inside; Delete… calls `deleteSessionFlow`.
- [ ] **Step 5: Wire it in `app.js`.** `oncontextmenu` on `.item-row`; for the keyboard's event (no pointer position) the menu opens at the row's bottom left. Actions look the session up by id when picked. Rename: `activate(id)`, then `views.get(id).renameSession()`.
- [ ] **Step 6:** Run `npm test` and `node scripts/ui-check/run.mjs sidebar-menu sidebar-trees sidebar-order`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(desktop): context menu on session rows`.

### Task 4: New sub-session by hand

**Files:**
- Modify: `electron/main.mjs` (`sessions:new`), `electron/preload.cjs` (comment), `electron/renderer/app.js` (`newSession`, the menu's `child`, the settings load and save for `relayOn`)
- Test: `electron/test/main-sdk-backend.test.mjs`, `scripts/ui-check/checks.mjs` (new check `new-subsession`, with a broker)

**Interfaces:**
- Consumes: `createSession(cwd, link = { name?, parentKey? }, …)`, `waitRegistered`, `closeDiscarded`.
- Produces: `sessions:new` fields take `parentSessionId?: string`; `newSession(cwd, { parentId } = {})`.

- [ ] **Step 1: Write the failing tests.** Unit: `sessions:new` with a `parentSessionId` that is not a session id throws `Not a session id.` and starts nothing; with the relay off it throws `The relay is switched off in this app, so the new session cannot be linked to its parent.` and leaves no session. UI check: with a broker, New sub-session… on an open and on a closed parent gives a view with `parentSessionId`, the row at depth 1 under the parent and an empty chat (no task sent); with the broker stopped the dialog stays open with `it did not connect to the relay broker in time` in its error and no new session is listed.
- [ ] **Step 2:** Run both. Expected: FAIL.
- [ ] **Step 3: Implement main.** With a parent: `link.parentKey = "cli:" + parentSessionId`; refuse early when the relay is off; after `applyStart`, `waitRegistered` is required (named or not), else throw `The new session was not started: it did not connect to the relay broker in time.` inside the existing `try`, so its `catch` discards the session and forgets the link. Without a parent nothing changes.
- [ ] **Step 4: Implement the window.** The dialog's title is `New sub-session of "<parent's name>"`, the folder is the parent's, and the prompt editor gets `childPart: s.promptChild ?? s.childPartDefault ?? ""`. The view is created with `parentSessionId: parentId`, activated and stamped. `relayOn` = `s.relay && s.relayAvailable`, read at start and after a settings change; it enables the menu item.
- [ ] **Step 5:** Run `npm test` and `node scripts/ui-check/run.mjs new-subsession sidebar-menu new-session-folder`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(desktop): start a sub-session by hand from the list`.

### Task 5: Docs, full run, backlog

**Files:**
- Modify: `electron/README.md` (lines ~8-35: the grouping, `+`, Collapse / Pin, Fold; the `set_pinned` text ~362)
- Create: `docs/superpowers/backlog/2026-12-29-sidebar-flat-list-deferred.md`

- [ ] **Step 1:** Rewrite the README parts to the new list, order, times and menu. Search the README for "Pinned", "Open in app", "folder in the list" and "+": nothing may describe the old list.
- [ ] **Step 2:** Run `npm test` and `node scripts/ui-check/run.mjs`. Expected: no failure that `main` does not have.
- [ ] **Step 3:** Write the backlog file in the A-D layout: review findings not fixed, plus the open manual checks (look of the list and the menu in the real app, order after a restart, Windows and macOS).
- [ ] **Step 4: Commit** `docs(desktop): flat session list`.
