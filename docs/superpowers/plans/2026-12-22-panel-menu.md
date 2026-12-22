# Panel Menu Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the header's Changes, Activity and Communication buttons with one "Panel" dropdown.

**Architecture:** A pure function in `ui-state.js` says what the button and its menu show. The three existing button elements move into a menu beside `⋯`; the `⋯` menu's open/close/keyboard code becomes a helper both menus use. `layoutPanel()`, which already runs on every slot, drawer and availability change, redraws the menu.

**Tech Stack:** Electron renderer (plain JS, no framework), `node --test`, the repo's UI checks (`scripts/ui-check`).

**Spec:** `docs/superpowers/specs/2026-12-22-panel-menu-design.md`

## Global Constraints

- Copy, verbatim: `Panel ▾`, `Panel: Changes ▾`, `Panel: Activity ▾`, `Panel: Communication ▾`, items `Changes`, `Activity`, `Communication`, `Hide panel`.
- `changesBtn`, `activityBtn` and `commsBtn` stay as view properties, with `hidden` meaning "not available". Their `textContent` stays the bare name; the tick is CSS.
- The panel memory, widths, `»` / `✕` and the drawer do not change.
- No new dependencies.

## Review Focus

- An item disappears while the menu is open and focused (the child session is released): the focus moves to an item still listed, so Esc closes the menu and does not reach the page. Test in Task 2.
- Esc in the menu while a turn runs: only the menu closes, the turn goes on. Test in Task 2.
- A narrow view: the label follows the drawer, not the stored `hidden` flag. Test in Task 2.
- Another session is activated with the menu open: it closes. Test in Task 2.
- The panel is hidden from its own `»`, not from the menu: the label goes back to `Panel ▾`. Test in Task 2.

---

### Task 1: What the menu shows (pure)

**Files:**
- Modify: `electron/renderer/ui-state.js` (beside `slotPanel`, and the `UiState` export)
- Test: `electron/test/ui-state.test.mjs`

**Interfaces:**
- Produces: `UiState.panelMenu({ kind, shown, activity, comms }) -> { label: string, checked: "changes"|"activity"|"comms"|null, hidden: { changes: boolean, activity: boolean, comms: boolean, hide: boolean } }`. `kind` is the slot's tenant or null; `shown` is whether it is on screen; `activity` and `comms` are availability.

- [ ] **Step 1: Write the failing test**

```js
test("panelMenu: the label and tick follow the panel on screen, items their availability", () => {
  const { panelMenu } = UiState;
  assert.deepEqual(panelMenu({ kind: "changes", shown: true, activity: false, comms: false }), {
    label: "Panel: Changes ▾", checked: "changes", hidden: { changes: false, activity: true, comms: true, hide: false },
  });
  assert.equal(panelMenu({ kind: "activity", shown: true, activity: true, comms: true }).label, "Panel: Activity ▾");
  assert.equal(panelMenu({ kind: "comms", shown: true, activity: true, comms: true }).label, "Panel: Communication ▾");
  const closed = { label: "Panel ▾", checked: null, hidden: { changes: false, activity: false, comms: false, hide: true } };
  assert.deepEqual(panelMenu({ kind: "comms", shown: false, activity: true, comms: true }), closed, "hidden");
  assert.deepEqual(panelMenu({ kind: null, shown: true, activity: true, comms: true }), closed, "an empty slot shows nothing");
});
```

- [ ] **Step 2: Run it:** `node --test electron/test/ui-state.test.mjs`. Expected: FAIL, `panelMenu is not a function`.
- [ ] **Step 3: Implement `panelMenu`** with the signature above and add it to the `UiState` object.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(desktop): what the header's Panel menu shows`

### Task 2: The menu in the header

**Files:**
- Modify: `electron/renderer/app.js` (view constructor's `changesBtn` … `bindMoreMenu()` and `head-actions`; `layoutPanel`; `setDrawer`; `toggleMore` / `moreItems` / `bindMoreMenu`; the file preview's `hide(v)`; the three `toggleMore(false)` callers in `activate`, `dropView`, `reopenView`)
- Modify: `electron/renderer/style.css` (beside `.more-menu`)
- Modify: `electron/README.md` (lines 49–53 and 236)
- Test: `scripts/ui-check/checks.mjs`

**Interfaces:**
- Consumes: `UiState.panelMenu` (Task 1).
- Produces:
  - module function `headerMenu({ btn, menu, afterItem }) -> { toggle(open?: boolean): void, items(): HTMLButtonElement[] }`: the behaviour now in `toggleMore`, `moreItems` and `bindMoreMenu`, for any button and menu. `afterItem()` returns the element that gets the focus after an item click, under the same condition as today (the focus is in the menu or on the body).
  - on the view: `panelBtn`, `panelMenuEl`, `panelHideBtn`, `togglePanelMenu(open?)`. `toggleMore(open?)` and `moreItems()` stay, as delegates.

- [ ] **Step 1: Write the failing check `header-panel-menu`**, after `header-more-menu`, with the setup of `comms-switch` (`modes: ["all"]`, `COMMS_SCENARIO`, `relay: true`, `broker: true`, a parent with an Activity entry and one child). Open the menu with `app.click(".session-view.active .panel-btn")` and assert, in this order:
  1. Activity on screen: the label is `Panel: Activity ▾`, the listed items are `["Changes", "Activity", "Communication", "Hide panel"]`, only `activityBtn` has `aria-checked="true"`, and the focus is on Changes.
  2. Esc closes the menu, the focus is on `panelBtn`; opened again, a click on `.log` closes it; a second click on the button closes it.
  3. Picking Communication: `slotOf` gives `kind: "comms", comms: true`; the label is `Panel: Communication ▾`; the menu is closed; the focus is on `panelBtn`.
  4. Picking Communication again hides it: label `Panel ▾`, no item ticked, `Hide panel` not listed. Picking it once more and then `Hide panel` gives the same state.
  5. Shown again and hidden with the panel head's button (`commsClose`): label `Panel ▾`.
  6. With the menu open, activating the child closes the parent's menu.
  7. With the menu open and the focus on Communication, releasing the child (as `comms-same-tree` does) removes the item; the focus is on a listed item and Esc closes the menu.
  8. After `app.resize(620, 520)`: label `Panel ▾`; picking Activity opens the drawer and the label is `Panel: Activity ▾`; closing the drawer brings `Panel ▾` back.

  In `drawer-esc`, before the drawer steps, open the Panel menu while the turn runs and press Esc in it: `state()` still has `busy: true, stops: 0`.
- [ ] **Step 2: Run it:** `node scripts/ui-check/run.mjs header-panel-menu`. Expected: FAIL, no `.panel-btn`.
- [ ] **Step 3: Extract `headerMenu`** and put `⋯` on it. Run `node scripts/ui-check/run.mjs header-more-menu`. Expected: `ok`.
- [ ] **Step 4: Build the menu.**
  - `panelBtn` has the class `panel-btn` (not `more-btn`, which the checks select), `title` "Show, switch or hide the side panel", `aria-haspopup="menu"` and `aria-expanded`.
  - `panelMenuEl` has the classes `more-menu panel-menu` and `role="menu"`. It holds the three existing buttons (`role="menuitemradio"`, `aria-checked`), an `hr`, and `panelHideBtn` (`role="menuitem"`, calls `hidePanel()`).
  - Create all of it before the constructor's `updatePanelShown()` call, which lays out the panel. `head-actions` holds the Panel menu's `.more` wrapper, then the `⋯` one.
  - `afterItem` returns `panelBtn`.
- [ ] **Step 5: Redraw it at the end of `layoutPanel()`**, outside its `if (viewWidth)`, replacing the two `.hidden` lines at its top. `shown` is `this.isNarrow() ? !!this.drawerOpen : !this.slot().hidden`. The `hr` hides with `panelHideBtn`. If the menu is open and the focused item gets hidden, focus the first listed item.
- [ ] **Step 6: Move the focus targets.** `setDrawer` and the file preview's `hide(v)` focus `panelBtn`. `activate`, `dropView` and `reopenView` also call `togglePanelMenu(false)`.
- [ ] **Step 7: Style it.** `.panel-menu [role="menuitemradio"]` keeps a fixed left gutter; `[aria-checked="true"]::before` draws `✓` in it. `Hide panel` lines up with the names. `.more-menu hr[hidden]` is not displayed. `panelBtn.open` looks like `.more-btn.open`.
- [ ] **Step 8: Update the existing checks.** Where a check asserts that `activityBtn` is on screen (`activityButton()` and `drawer`), assert `!activityBtn.hidden` instead. In `drawer-esc` and `changes-panel-keys`, expect the focus on `panelBtn`. Leave the direct `.click()` calls on the three items: they run the same handlers.
- [ ] **Step 9: Update `electron/README.md`:** panels are opened, switched and hidden from **Panel ▾** in the header, and **Changes** is an item of that menu.
- [ ] **Step 10: Run everything:** `npm test` (expected: 0 failures), then `node scripts/ui-check/run.mjs` (expected: exit code 0; `known` lines are allowed, `FAIL` and `ok?` are not).
- [ ] **Step 11: Look at it.** Take a screenshot of the open menu at 1280 px and at 620 px; the menu stays inside the window at both widths.
- [ ] **Step 12: Commit** `feat(desktop): one Panel menu in the header for Changes, Activity and Communication`

## Finishing

Review findings that are not fixed go to `docs/superpowers/backlog/2026-12-22-panel-menu-deferred.md` on this branch (repo rule), together with what was not run: Windows, macOS and the packaged app.
