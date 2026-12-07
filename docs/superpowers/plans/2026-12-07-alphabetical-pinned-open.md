# Alphabetical Pinned and Open in app Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The sidebar's Pinned and Open in app sections list trees, and the children at every level of a tree,
alphabetically by the shown name; the project groups keep their order by activity.

**Architecture:** `UiState.listModel` (`electron/renderer/ui-state.js`) gets an optional `nameOf(s)`; for the pinned
and open trees it re-emits the members with each level's children sorted by name and sorts the trees by the root's
name. `renderList()` in `electron/renderer/app.js` passes a `nameOf` that reads the open view's title first, as
`item()` draws the row.

**Tech Stack:** Electron renderer (plain JS, classic scripts), `node:test`, the UI check (`scripts/ui-check`).

**Spec:** `docs/superpowers/specs/2026-12-07-alphabetical-pinned-open-design.md`

## Global Constraints

- Compare names with `a.localeCompare(b, undefined, { sensitivity: "base", numeric: true })`; equal names fall back to
  comparing `sessionId` (plain `<`/`>`), so the order is stable.
- Project groups do not change: groups and trees by newest activity (`byLatest`), children by link `createdAt`.
- Folding, `hidden`, `hasChildren`, `showProject` and the query rules behave as today on the reordered members.

## Review Focus

- A session without a title in Pinned/Open: the default `nameOf` gives `""` (sorts first, Task 1); in the app it sorts
  as "Untitled session", the name `shortTitle` shows (Task 2's `nameOf`, no separate test).
- An open view renamed before Copilot's list catches up: the row shows the view's title and must sort by it (Task 2).
- A folded tree in Pinned: `hidden` lists the descendants in the alphabetical order (Task 1).
- A tree whose root is not pinned but a child is: the tree sorts by the root's name, not the pinned child's (Task 1).
- A multi-line title: only its first non-empty line counts (Task 1).

---

### Task 1: Alphabetical trees in `listModel`

**Files:**
- Modify: `electron/renderer/ui-state.js` (`listModel`, its doc comment)
- Test: `electron/test/ui-state.test.mjs`

**Interfaces:**
- Produces: `listModel(rows, { ..., nameOf })`, `nameOf: (s) => string`, default: the first line of `s.title` with a
  non-whitespace character (as `shortTitle` in `app.js` finds it), `""` when none. Used only for Pinned and Open
  in app.

- [ ] **Step 1: Write the failing tests** in `electron/test/ui-state.test.mjs`, after "grandchildren nest depth-first
  in link order". Use the existing helpers `S`, `L`, `T`, `ids`, `flat`.

```js
test("Pinned and Open in app list trees alphabetically, not by activity", () => {
  const rows = [S("1", "/a", "2026-11-05T10:00:00Z", "beta"), S("2", "/a", "2026-11-01T10:00:00Z", "Alfa"), S("3", "/b", "2026-11-09T10:00:00Z", "gamma"),
    S("4", "/a", "2026-11-07T10:00:00Z", "Łódź"), S("5", "/a", "2026-11-02T10:00:00Z", "lato"), S("6", "/b", "2026-11-03T10:00:00Z", "Session 10"), S("7", "/b", "2026-11-04T10:00:00Z", "Session 2")];
  const m = listModel(rows, { pinned: new Set(["1", "2", "3"]), open: new Set(["4", "5", "6", "7"]) });
  assert.deepEqual(ids(m.pinned), ["2", "1", "3"]);
  assert.deepEqual(ids(m.open), ["5", "4", "7", "6"]);
});

test("children are alphabetical at every level in Pinned and Open in app, by link order in projects", () => {
  // p → z (link 1), a (link 2); a → y (link 3), b (link 4)
  const rows = [S("p", "/a", "2026-11-01T10:00:00Z", "root"), S("z", "/a", "2026-11-02T10:00:00Z", "zeta"), S("a", "/a", "2026-11-03T10:00:00Z", "alfa"),
    S("y", "/a", "2026-11-04T10:00:00Z", "ypsilon"), S("b", "/a", "2026-11-05T10:00:00Z", "beta")];
  const tree = T(L("z", "p", 1), L("a", "p", 2), L("y", "a", 3), L("b", "a", 4));
  assert.deepEqual(flat(listModel(rows, { tree, pinned: new Set(["p"]) }).pinned), ["p:0", "a:1", "b:2", "y:2", "z:1"]);
  assert.deepEqual(flat(listModel(rows, { tree, open: new Set(["b"]) }).open), ["p:0", "a:1", "b:2", "y:2", "z:1"]);
  assert.deepEqual(flat(listModel(rows, { tree }).groups[0].rows), ["p:0", "z:1", "a:1", "y:2", "b:2"]);
});

test("a tree in Pinned sorts by its root's name, folded rows hide alphabetically", () => {
  const rows = [S("p", "/a", "2026-11-01T10:00:00Z", "mid"), S("c", "/a", "2026-11-09T10:00:00Z", "aaa"), S("d", "/a", "2026-11-08T10:00:00Z", "bbb"),
    S("q", "/a", "2026-11-02T10:00:00Z", "kkk")];
  const tree = T(L("d", "p", 1), L("c", "p", 2));
  const m = listModel(rows, { tree, pinned: new Set(["c", "q"]), folded: new Set(["p"]) });
  assert.deepEqual(flat(m.pinned), ["q:0", "p:0"]);
  assert.deepEqual(m.pinned[1].hidden, ["c", "d"]);
});

test("the name is the title's first non-empty line; untitled first; equal names by id; nameOf overrides", () => {
  const rows = [S("b", "/a", "2026-11-01T10:00:00Z", "\n  \nsame\nzzz"), S("a", "/a", "2026-11-02T10:00:00Z", "same"), { sessionId: "u", cwd: "/a", title: "" },
    S("c", "/a", "2026-11-03T10:00:00Z", "x\naaa")];
  assert.deepEqual(ids(listModel(rows, { open: new Set(["a", "b", "c", "u"]) }).open), ["u", "a", "b", "c"]);
  const nameOf = (s) => ({ a: "4", b: "3", c: "2", u: "1" })[s.sessionId];
  assert.deepEqual(ids(listModel(rows, { open: new Set(["a", "b", "c", "u"]), nameOf }).open), ["u", "c", "b", "a"]);
});
```

  Also rewrite the existing test "an open session Copilot does not list yet sorts as the newest": the rule now shows
  only in the project groups, through the folder's newest session. New name and body:

```js
test("a folder with an open session Copilot does not list yet sorts first", () => {
  const rows = [S("q", "/a", "2026-11-05T10:00:00Z"), S("r", "/b", "2026-11-01T10:00:00Z"), { sessionId: "new", cwd: "/b", title: "new" }];
  const m = listModel(rows, { open: new Set(["new"]) });
  assert.deepEqual(m.groups.map((g) => g.cwd), ["/b", "/a"]);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test electron/test/ui-state.test.mjs`
Expected: the four new tests FAIL on order (activity order instead of names); the rewritten folder test PASSES
(behaviour that already exists).

- [ ] **Step 3: Implement in `listModel`**

Add `nameOf` to the options with the default above. Keep `trees` built as today (activity `latest`, link order) for the
groups. For the trees going to `top` and `opened`, re-emit the members from the root with each session's children
(`tree.childrenOf`, only those in `byId` and in this tree's members) sorted by name, depth-first, and sort those trees by
their root's name; then flatten without `byLatest`. Names compare as in Global Constraints. Update the doc comment's
"Trees (and groups) are ordered by their newest member." to say Pinned and Open in app are alphabetical (trees by the
root's name, children by name at every level) and that `nameOf` gives the name.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test`
Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/renderer/ui-state.js electron/test/ui-state.test.mjs
git commit -m "feat: Pinned and Open in app list sessions alphabetically"
```

### Task 2: The shown name in the app

**Files:**
- Modify: `electron/renderer/app.js` (`renderList()`, the `UiState.listModel(...)` call)
- Test: `scripts/ui-check/checks.mjs` (check `sidebar-trees`)

**Interfaces:**
- Consumes: `listModel(rows, { ..., nameOf })` from Task 1; `shortTitle(t)` and `views` in `app.js`.

- [ ] **Step 1: Update the UI check `sidebar-trees`**

Its second read now expects Pinned in name order: `["# 📌 Pinned", "P:0", "C:1", "Q:0", ...]` (the rest unchanged).
Add a third read in the same evaluation: put the open view's session into `sessions` as
`{ sessionId: "scripted-work", cwd: views.get("scripted-work").cwd, title: "zzz listed", updatedAt: "2026-11-22T10:00:00Z" }`, set the view's `title` to
`"AAA view"` (restore the old title in `finally`), pin it, call `renderList()`, and assert that Pinned reads
`["# 📌 Pinned", "scripted-work:0", "P:0", "C:1", "Q:0"]` as its first rows. Restore `ui.pinned` as the check does.

- [ ] **Step 2: Run the check to verify it fails**

Run: `node scripts/ui-check/run.mjs sidebar-trees`
Expected: FAIL on the third read (the view title is not used: "zzz listed" sorts last).

- [ ] **Step 3: Pass `nameOf` in `renderList()`**

`nameOf: (s) => shortTitle(views.get(s.sessionId)?.title || s.title)`, the same name `item()` draws.

- [ ] **Step 4: Run the checks to verify they pass**

Run: `node scripts/ui-check/run.mjs sidebar-trees sidebar-folds` and `npm test`
Expected: both PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/renderer/app.js scripts/ui-check/checks.mjs
git commit -m "feat: the sidebar sorts Pinned and Open in app by the shown name"
```
