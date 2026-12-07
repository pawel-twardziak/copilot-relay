# Collapsible Session Trees Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Any session with sub-sessions can be folded in the sidebar, at every level; a folded row shows its hidden
descendants' markers with counts, and folds survive a restart.

**Architecture:** The pure list model (`UiState.listModel`) leaves out the rows under a folded ancestor and gives the
folded row the ids it hides; a pure `UiState.foldMarks` turns their states into counts. `app.js` keeps the folded ids
in the stored UI state, draws a toggle per parent row and the markers in a folded row's meta line, and unfolds the
ancestors of a session it activates. Every change goes through `renderList()`, as status changes do today.

**Tech Stack:** Electron renderer (plain JS, classic scripts), `node:test`, the UI check (`scripts/ui-check`).

**Spec:** `docs/superpowers/specs/2026-12-07-collapsible-trees-design.md`

## Global Constraints

- Folding hides all descendants of the folded session, at any level, in every section (📌 Pinned, Open in app, folders).
- Markers sit in the meta line, right-aligned; time and id stay on the left and are the part cut with an ellipsis.
- Markers use the session's own classes and animation: `attention` (`! N`), `dot busy` + `N`, `dot dead` + `N`,
  `keeper-mark` (`⏳ N`), `held-mark` (`⏸ N`, the sum of held messages), then a `.count`-style pill with the number of
  hidden sessions. A marker with count 0 is not drawn. Order: `!`, busy, dead, `⏳`, `⏸`, count.
- Folds are stored in `localStorage` (`UI_KEY`) as `folded: string[]`, separate from `collapsed` (folder paths).
- While filtering, every tree is shown unfolded and the stored folds are untouched; a toggle click then only sets the
  status "Clear the filter to fold or unfold sub-sessions." (as folders do).
- Activating a session unfolds its folded ancestors and saves.
- No fold animation; no incremental rendering (backlog A.1).

## Review Focus

1. A fold on a session that is itself hidden (a folded child under a folded parent): the visible folded row must count
   every hidden id once, and unfolding the parent must show the child still folded (Task 1 test "nested folds").
2. A folded session whose children all go away (deleted, unlinked): no toggle, nothing hidden, no stale `folded` flag
   (Task 1 test "a fold without listed children").
3. A child that is open or pinned under a folded parent: the tree moves to Open in app / Pinned whole and stays folded
   there; the active session must not end up hidden (Task 2: `activate` unfolds; Task 2 UI check).
4. A click on the toggle must not open the session or toggle twice through the row button (Task 2 UI check clicks the
   toggle and asserts `activeId` did not change).
5. Busy and dead on the same view: counted as dead only, as `item()` draws one dot (Task 1 test on `foldMarks`).

---

### Task 1: Fold model

**Files:**
- Modify: `electron/renderer/ui-state.js` (`listModel`, export list)
- Test: `electron/test/ui-state.test.mjs`

**Interfaces:**
- Produces: `listModel(rows, { …, folded = new Set() })`. `Row` becomes
  `{ s, depth, showProject, hasChildren, folded, hidden }`: `hasChildren` true when the row has at least one child row
  in its tree; `folded` = `hasChildren && folded.has(id) && !query`; `hidden: string[]` = the session ids of all its
  descendant rows, depth-first, when `folded`, else `[]`. Rows under a folded ancestor are left out. Group `count`
  still counts every session of the group's trees, hidden ones included.
- Produces: `foldMarks(states)`: `states` is `{ busy, dead, attention, keeper, held }[]` (booleans, `held` a number);
  returns `{ attention, busy, dead, keeper, held, hidden }` (counts; `busy` counts only entries that are not `dead`;
  `held` sums; `hidden` = `states.length`). Exported on `UiState`.

- [ ] **Step 1: Write the failing tests**

Use the file's helpers (`S`, `L`, `T`, `flat`, `allRows`). Tree for most tests: `r` with children `a`, `d`; `a` with
children `b`, `c` (all `/a`, links `L("a","r",1)`, `L("d","r",2)`, `L("b","a",3)`, `L("c","a",4)`).

```js
test("a folded root hides all its descendants", () => {
  const m = listModel(rows, { tree, folded: new Set(["r"]) });
  const g = m.groups[0];
  assert.deepEqual(flat(g.rows), ["r:0"]);
  assert.deepEqual(g.rows[0].hidden, ["a", "b", "c", "d"]);
  assert.equal(g.rows[0].folded, true);
  assert.equal(g.count, 5);
});
test("a folded child hides only its subtree", () => {
  const g = listModel(rows, { tree, folded: new Set(["a"]) }).groups[0];
  assert.deepEqual(flat(g.rows), ["r:0", "a:1", "d:1"]);
  assert.deepEqual(g.rows[1].hidden, ["b", "c"]);
  assert.deepEqual(g.rows[0].hidden, []);
});
test("nested folds: the visible fold lists every hidden id once, the inner fold is kept", () => {
  const folded = new Set(["r", "a"]);
  assert.deepEqual(listModel(rows, { tree, folded }).groups[0].rows[0].hidden, ["a", "b", "c", "d"]);
  folded.delete("r");
  const g = listModel(rows, { tree, folded }).groups[0];
  assert.deepEqual(flat(g.rows), ["r:0", "a:1", "d:1"]);
  assert.equal(g.rows[1].folded, true);
});
test("a query shows every tree unfolded and leaves the folds as they are", () => {
  const folded = new Set(["r"]);
  const g = listModel(rows, { tree, folded, query: "b" }).groups[0];
  assert.deepEqual(flat(g.rows), ["r:0", "a:1", "b:2", "c:2", "d:1"]);
  assert.ok(g.rows.every((r) => !r.folded && r.hidden.length === 0));
  assert.deepEqual([...folded], ["r"]);
});
test("a fold without listed children has no toggle and hides nothing", () => {
  const g = listModel([S("x", "/a", "2026-11-01T10:00:00Z")], { tree: T(), folded: new Set(["x"]) }).groups[0];
  assert.deepEqual(g.rows.map((r) => [r.hasChildren, r.folded, r.hidden.length]), [[false, false, 0]]);
});
test("hasChildren only on rows with child rows", () => {
  const g = listModel(rows, { tree }).groups[0];
  assert.deepEqual(g.rows.map((r) => `${r.s.sessionId}:${r.hasChildren}`), ["r:true", "a:true", "b:false", "c:false", "d:false"]);
});
test("a folded tree in Pinned stays folded there", () => {
  const m = listModel(rows, { tree, folded: new Set(["r"]), pinned: new Set(["c"]) });
  assert.deepEqual(flat(m.pinned), ["r:0"]);
  assert.deepEqual(m.pinned[0].hidden, ["a", "b", "c", "d"]);
});
test("foldMarks counts each state; busy only when not dead; held sums", () => {
  assert.deepEqual(
    foldMarks([{ busy: true }, { busy: true, dead: true }, { attention: true, held: 2 }, { keeper: true, held: 1 }, {}]),
    { attention: 1, busy: 1, dead: 1, keeper: 1, held: 3, hidden: 5 },
  );
  assert.deepEqual(foldMarks([]), { attention: 0, busy: 0, dead: 0, keeper: 0, held: 0, hidden: 0 });
});
```

Add `foldMarks` to the destructured import at the top of the test file. Existing tests that `deepEqual` whole rows
(if any) get the three new fields.

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test electron/test/ui-state.test.mjs`
Expected: the new tests FAIL (`hidden` undefined / `foldMarks is not a function`); the others pass.

- [ ] **Step 3: Implement `folded` in `listModel` and `foldMarks` in `ui-state.js`**

In `build`, record each member's parent member index so `flatten` can tell children and ancestors; in `flatten`,
skip members with a folded ancestor (only when `!query`) and give the folded row the ids of its skipped descendants.
`count` uses the members of the group's trees, not the emitted rows. Update the `listModel` doc comment for the new
option and `Row` fields.

- [ ] **Step 4: Run all unit tests**

Run: `npm test`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add electron/renderer/ui-state.js electron/test/ui-state.test.mjs
git commit -m "feat: list model folds sub-session trees; foldMarks counts the hidden states"
```

### Task 2: Fold toggle, stored folds, unfold on activate

**Files:**
- Modify: `electron/renderer/app.js` (`loadUi`, `saveUi`, `item`, `rowItems`, `renderList`, `activate`, the delete
  flow next to `ui.pinned.delete`)
- Modify: `electron/renderer/style.css` (sidebar rows, next to `.item .t .branch`)
- Test: `scripts/ui-check/checks.mjs` (new check `sidebar-folds` after `sidebar-trees`)

**Interfaces:**
- Consumes: Task 1's `listModel(…, { folded })` and `Row` fields.
- Produces: `ui.folded: Set<string>`; `toggleFold(id)`; the toggle element `button.item-fold` (with
  `aria-expanded`) in each `.item-row` whose row `hasChildren`; `.item-row.folded` on a folded row.

- [ ] **Step 1: Write the failing UI check `sidebar-folds`**

Model it on `sidebar-trees` (`modes: ["off"]`, one synchronous `app.ev` that swaps `sessions` / links / `ui.folded`
and restores them in `finally`). Rows `P` → `C` → `G` (links `C`→`P`, `G`→`C`), all `/x/a`. Assert, reading
`.item-row`s as `id:depth`:
1. With nothing folded: `P:0, C:1, G:2`; `P` and `C` have `button.item-fold` with `aria-expanded="true"`, `G` has none.
2. After `document.querySelector(<P's .item-fold>).click()`: only `P:0`; `activeId` unchanged; `ui.folded` has `P`;
   `JSON.parse(localStorage.getItem(UI_KEY)).folded` includes `"P"`; `loadUi().folded.has("P")`.
3. With `#search` set to `"g"` and `renderList()`: `P:0, C:1, G:2` and `ui.folded` still has `P`; a toggle click sets
   `#side-status` to "Clear the filter to fold or unfold sub-sessions." and changes nothing. Clear the search after.
4. Fold `C` and `P`, then call `activate("G")` (no view needed: assert the folds, not the view): `ui.folded` has
   neither `P` nor `C`. Restore `activeId` with `activate(<the previous activeId>)` in `finally`, and `ui.folded`
   and the stored UI state as they were.

- [ ] **Step 2: Run it to verify it fails**

Run: `node scripts/ui-check/run.mjs sidebar-folds`
Expected: FAIL (no `.item-fold`).

- [ ] **Step 3: Implement**

- `loadUi`: `folded: set(raw.folded)`; `saveUi`: add `folded: [...folded]`. Extend the comment above `UI_KEY`.
- `renderList`: pass `folded: ui.folded` to `listModel`. `rowItems` passes `hasChildren`, `folded`, `hidden` to `item`.
- `item()`: when `hasChildren`, a `button.item-fold` **as a sibling of `.item`** inside `.item-row` (a button cannot
  sit inside the `.item` button), placed over a fixed-width slot at the start of the title line (after `└`); rows
  without children keep the empty slot so titles of a level line up. Glyph `▸`, rotated like `.group-title .chev`
  when unfolded; `title` "Fold sub-sessions" / "Unfold sub-sessions"; `onclick: () => toggleFold(id)`.
- `toggleFold(id)`: with a non-empty `#search`, `setStatus("Clear the filter to fold or unfold sub-sessions.")` and
  return; else toggle `ui.folded`, `saveUi()`, `renderList()`. Keeping the focus on the toggle after the redraw is
  not required.
- `activate(id)`: before `renderList()`, walk `tree.parentOf` from `id` to the root (cycle-safe: stop at a seen id),
  delete each from `ui.folded`; `saveUi()` when any was deleted.
- Delete flow: `if (ui.pinned.delete(id) | ui.folded.delete(id)) saveUi();` (both run).

- [ ] **Step 4: Run the check and the sidebar checks**

Run: `node scripts/ui-check/run.mjs sidebar-folds sidebar-trees`
Expected: both `ok`.

- [ ] **Step 5: Commit**

```bash
git add electron/renderer/app.js electron/renderer/style.css scripts/ui-check/checks.mjs
git commit -m "feat: fold a session's sub-sessions in the sidebar, kept across restarts"
```

### Task 3: Markers of a folded row; README

**Files:**
- Modify: `electron/renderer/app.js` (`item`)
- Modify: `electron/renderer/style.css` (`.item .m`)
- Modify: `electron/README.md:11-13` (the Collapse / Pin bullet)
- Test: `scripts/ui-check/checks.mjs` (`sidebar-folds`, extended)

**Interfaces:**
- Consumes: `Row.hidden`, `Row.folded` (Task 1), `UiState.foldMarks` (Task 1), `item()` options (Task 2).
- Produces: in a folded row, `.m` holds `span.m-text` (time · id, the part that ellipsizes) and `span.fold-marks`
  (right-aligned, `flex: none`).

- [ ] **Step 1: Extend `sidebar-folds` with a failing marker assertion**

In the same check, make the open view `scripted-work` a child of `C` (a link `scripted-work`→`C`), fold `P`, and on
that view set `busy = true` and add a placeholder to `openCards` (`needsAttention` is a getter:
`!dead && openCards.size > 0`); set `heldByKey = { "cli:G": 2 }` (`G` has no view, so `HeldReplies.sidebarCount`
reads it). Restore all three in `finally`, then `renderList()`. Assert on `P`'s row, reading `.fold-marks` children in order as `className|textContent`:
`attention|! 1`, `dot busy` + `1`, `held-mark|⏸ 2`, count pill `3`, and no `dot dead` or `keeper-mark` element.
Assert `.m-text` still holds the time and the id's first 8 characters.

- [ ] **Step 2: Run it to verify it fails**

Run: `node scripts/ui-check/run.mjs sidebar-folds`
Expected: FAIL (no `.fold-marks`).

- [ ] **Step 3: Implement**

In `item()`, for a folded row build one state per hidden id from `views.get(id)` and
`HeldReplies.sidebarCount({ view, brokerHeld: heldByKey, brokerByKind: heldByKindKey, sessionId: id })`, mirroring
how `item()` reads its own markers (`busy`: `v && !v.dead && v.busy`; `dead`: `v?.dead`; `attention`:
`v?.needsAttention`; `keeper`: `v?.keeperState?.phase === "countdown"`), then `UiState.foldMarks(states)`. Draw the
markers in the Global Constraints order with a `title` each ("N waiting for your answer", "N working", "N: its Copilot
process ended", "N compacting soon", `HeldReplies.markTitle(N)`, "N hidden sub-sessions"). The busy and dead counts
are a `.dot` followed by the number. CSS: `.item .m` becomes a flex row; `.m-text` ellipsizes (`flex: 1; min-width:
0`); `.fold-marks` is `display: inline-flex; gap: 6px; flex: none`; the pill reuses the look of `.group-title .count`.
Rows that are not folded keep their meta line as today (the text may move into `.m-text` for all rows).

- [ ] **Step 4: Update `electron/README.md`**

Extend the Collapse bullet: a session with sub-sessions folds with its own ▸ / ▾ at any level; a folded session shows
in its second line how many hidden sub-sessions wait for an answer, work, ended, compact soon or hold messages, and
how many it hides; folds are remembered; filtering shows every tree unfolded; opening a hidden session unfolds its
parents.

- [ ] **Step 5: Run unit tests and the sidebar checks**

Run: `npm test; node scripts/ui-check/run.mjs sidebar-folds sidebar-trees`
Expected: all pass, both checks `ok`.

- [ ] **Step 6: Commit**

```bash
git add electron/renderer/app.js electron/renderer/style.css electron/README.md scripts/ui-check/checks.mjs
git commit -m "feat: a folded session shows its hidden sub-sessions' markers with counts"
```
