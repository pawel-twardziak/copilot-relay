# Changes browser zoom Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The chat's text-size gestures also work in the changes browser, on the diff and the file, with a scale of their own.

**Architecture:** CSS `zoom` on the scrolled panes, from a custom property on `#file-preview`. `app.js` keeps the only
gesture listeners and hands the step to the preview while it is open. The preview owns the scale, its storage and its button.

**Tech Stack:** Electron renderer (classic scripts, no framework), `node --test`, the UI checks of `scripts/ui-check`.

**Spec:** `docs/superpowers/specs/2026-12-14-changes-zoom-design.md`

## Global Constraints

- Steps of 10 %, 70-200 %, through the existing `UiState.stepScale`; Left Ctrl only; the window never zooms.
- The chat's scale (`ui.chatScale`) and the image viewer do not change.
- The scale is a third field, `scale`, of `copilot-sessions.changes.v1`; a missing or invalid value is 1.
- The file list, the header, the find bar and the split's width do not scale.
- No new dependency. Comments in the style of the files: short, about the why.

## Measured (Electron of this repo, Chromium 156), a scroller with `zoom: z` on itself

- `scrollTop`, `clientHeight`, `offsetTop`, `offsetWidth` are in its own unzoomed pixels: the `LINE_H` arithmetic stays
  right, and a changed `zoom` keeps `scrollTop`, so the top line stays.
- `getBoundingClientRect` is in screen pixels: a difference of rects must be divided by `el.currentCSSZoom` before it is
  added to `scrollTop` / `scrollLeft`, and `clientWidth` / `offsetWidth` multiplied by it before they meet a rect.
- A `zoom` on the flex item does not change its outer width, percentages included.

## Review Focus

- **Left Ctrl pressed while the browser is already open**: the preview's keydown listener is registered first and stops
  every key, so `leftCtrl` in `app.js` never hears it. The gesture must work (Task 1, the check sends the Ctrl key itself).
- **A large windowed file, from 200 % to 70 %**: more lines fit than were rendered; no blank part may stay (Task 1).
- **A long line at 200 %**: a hit far to the right must come into view beside the sticky line numbers (Task 2).
- **A file link `name:42` at 200 %**: the marked line is in view (Task 1).
- **The file changes on disk while zoomed**: the scale and the scroll position stay (Task 1).

---

### Task 1: The gestures, the scale and its button

**Files:**
- Modify: `electron/renderer/ui-state.js` (beside `stepScale`, and the export list)
- Modify: `electron/renderer/changes-model.js` (`parsePrefs`)
- Modify: `electron/renderer/file-preview.js` (prefs, click and keydown handlers, the returned object)
- Modify: `electron/renderer/app.js` (the `wheel` and `keydown` listeners after `changeChatScale`)
- Modify: `electron/renderer/index.html` (`.fp-actions`), `electron/renderer/style.css` (after `.fp-diff`)
- Modify: `electron/README.md` ("Text size" and "File links and preview")
- Test: `electron/test/ui-state.test.mjs`, `electron/test/changes-model.test.mjs`, `scripts/ui-check/checks.mjs`

**Interfaces:**
- Produces: `UiState.readScale(value: unknown): number`; `ChangesModel.parsePrefs(text)` returns `{ view, ratio, scale }`;
  `filePreview.changeScale(dir: 1 | -1 | 0): void`; `--fp-scale` on `#file-preview`; the button `[data-act="scale"]`.

- [ ] **Step 1: Write the failing unit tests**

`ui-state.test.mjs`:

```js
test("readScale: a stored scale within 70-200 %, anything else 100 %", () => {
  assert.equal(readScale(1.3), 1.3);
  assert.equal(readScale(9), 2);
  assert.equal(readScale(0.1), 0.7);
  for (const v of [undefined, null, "1.3", Number.NaN, Infinity]) assert.equal(readScale(v), 1);
});
```

`changes-model.test.mjs`: every expected object of the `parsePrefs` test gets `scale: 1`, and one case is added:

```js
assert.deepEqual(p({ view: "file", ratio: 0.3, scale: 1.4 }), { view: "file", ratio: 0.3, scale: 1.4 });
```

- [ ] **Step 2: Run them**

Run: `node --test electron/test/ui-state.test.mjs electron/test/changes-model.test.mjs`
Expected: FAIL (`readScale is not a function`, `scale` missing)

- [ ] **Step 3: Implement `readScale` and the `scale` of `parsePrefs`**

`changes-model.js` reaches `UiState` as `comms-model.js` reaches `SessionTree`:
`globalThis.UiState ?? require("./ui-state.js")`. The default `prefs` in `file-preview.js` gets `scale: 1`. Run the tests
again: PASS.

- [ ] **Step 4: Write the failing UI check `changes-zoom`** (after `changes-split`; `modes: ["off"]`, `CHANGES_SCENARIO`)

Files: `README.md` (changed, 300 paragraphs), `code.js` (400 lines), `big.txt` (over 2 MB, 200000 lines: windowed).
A gesture is sent as real events on `document.activeElement`, bubbling and cancelable: keydown
`{ key: "Control", code, ctrlKey: true }`, then a `WheelEvent("wheel", { deltaY, ctrlKey: true })` or a keydown
`{ key: "+" | "-" | "0", ctrlKey: true }`, then keyup of Control. `code` is `ControlLeft`, or `ControlRight` where said.
Assertions, in this order:

- The scale button is hidden at 100 %. Wheel up once: `.fp-diff` has `currentCSSZoom` 1.1 (within 0.001), the button shows
  `110 %`, stored `scale` is 1.1, `ui.chatScale` is still 1, and the event was `defaultPrevented`.
- The same gesture with `ControlRight` changes nothing.
- `+` twenty times: `200 %`; `-` twenty times: `70 %`; `0`: the button is hidden, stored `scale` is 1.
- At 200 % a diff line is 36 px high (±0.5), while the rects of `.fp-list`, `.fp-head` and one `.fp-row` are what they
  were at 100 %.
- Diff scrolled to the top of line 100, then 100 % to 200 %: the line at the top of the pane is still that one (its rect's
  top within 2 px of the pane's). The same in `code.js` shown as File (`scrollTop` unchanged).
- Both: the two panes have the same `currentCSSZoom`, and their widths are what they were at 100 %.
- `big.txt` as File, at 200 %, `scrollTop = 100000 * 18`, then down to 70 %: after two frames the rendered
  `.fp-win` covers the pane (its rect's top ≤ the pane's top, its bottom ≥ the pane's bottom).
- At 200 % the link of a file with `:300` opens with the `.fp-mark` inside the pane (call
  `filePreview.open(view, "code.js:300")` through the page).
- At 200 % a line is appended to `code.js` on disk: once it shows, `scrollTop` and `currentCSSZoom` are unchanged.
- A click on the button: 100 %, hidden, and the focus is inside `#file-preview`.
- The "outside the session folder" question on show (`.fp-confirm` not hidden): the gesture changes nothing.
- The browser closed: the gesture changes `ui.chatScale`, not the stored `scale`.
- `scale` 1.5, then the app closed with `keep` and launched again (as at the end of `changes-split`): `150 %`.

`changes-split` compares the whole stored value: add `scale: 1` to its expected object.

- [ ] **Step 5: Run it**

Run: `node scripts/ui-check/run.mjs changes-zoom`
Expected: FAIL at the first gesture (the zoom stays 1)

- [ ] **Step 6: Implement**

- `style.css`: `.fp-diff, .fp-content > * { zoom: var(--fp-scale, 1); }` (so messages scale in both panes alike).
- `index.html`: first in `.fp-actions`,
  `<button data-act="scale" hidden title="Text size: click for 100 % (Left Ctrl + 0)"></button>`.
- `file-preview.js`, `changeScale(dir)`: nothing while closed or while `confirmEl` shows; else
  `prefs.scale = UiState.stepScale(prefs.scale, dir)`, `savePrefs()`, `applyScale()`. `applyScale()` (also called once at
  creation) sets `--fp-scale` on `el`, the button's text (`120 %`) and its `hidden`, then dispatches a `scroll` event on
  `diffEl` and on `.fp-scroll` if there is one: the windowed view renders and the find bar marks again from their
  existing scroll listeners.
- The button calls `changeScale(0)` and focuses the pane on show, as the find bar's `onClose` does (share that code).
- The keydown listener lets the Control key itself through (`e.key === "Control"`: return before
  `stopImmediatePropagation`), and the numeric keypad's codes as `ZOOM_KEYS` in `app.js` has them.
- `app.js`: both listeners call one `changeTextScale(dir)`: the image viewer open, nothing; the preview open,
  `filePreview.changeScale(dir)`; else `changeChatScale(dir)`. Update the comment above them.

- [ ] **Step 7: Run the checks**

Run: `node scripts/ui-check/run.mjs changes-zoom changes-split changes-browser changes-search changes-opened find-bar panel-width`
Expected: `ok` for each

- [ ] **Step 8: README**

In "File links and preview", after the **Diff**, **File** and **Both** item: the gestures, 70-200 %, what scales, that the
scale is separate from the chat's and kept for all sessions, and the button. "Text size" refers to it in one sentence.

- [ ] **Step 9: Commit**

`git commit -m "feat(desktop): text size of the changes browser"`

### Task 2: Ctrl+F reaches its match at any scale

**Files:**
- Modify: `electron/renderer/pane-find.js` (`PaneFind.reveal`)
- Test: `scripts/ui-check/checks.mjs` (`changes-zoom`)

**Interfaces:**
- Consumes: `--fp-scale` and the gestures of Task 1.

- [ ] **Step 1: Extend `changes-zoom` with the failing part**

For the scales 0.7 and 2, with the `current(pane)` helper of `changes-search` moved to module level and shared
(`fpCurrent(app, pane)`), each match must have `inView: true`:

- the diff of `README.md`: the match `para 250`, then `para 5` again from the bottom;
- `README.md` rendered (File): `para 250`;
- `code.js` as File, whose line 300 is 400 characters and then `Needle`: the match is in view, and its left edge is at or
  right of the right edge of `.fp-gutter`;
- `big.txt` (windowed): `needle 150000`, and its middle is within 40 px of the pane's middle.

- [ ] **Step 2: Run it**

Run: `node scripts/ui-check/run.mjs changes-zoom`
Expected: FAIL with a match out of view

- [ ] **Step 3: Correct `reveal()`**

Per the "Measured" section: the vertical delta divided by `scroller.currentCSSZoom`; in the sideways loop
`inset()` and `p.clientWidth` multiplied by `p.currentCSSZoom`, and what is added to `p.scrollLeft` divided by it.
`inView` and `firstInView` compare rects with rects and stay.

- [ ] **Step 4: Run the checks**

Run: `node scripts/ui-check/run.mjs changes-zoom changes-search && npm test`
Expected: `ok` for both, all unit tests pass

- [ ] **Step 5: Commit**

`git commit -m "fix(desktop): scroll to a match in the changes browser at any text size"`

### Task 3: The chat's Ctrl+F reaches its match at any scale

Added at the plan's approval (2026-12-14): the chat's find bar has the same mixed pixels. Outside the spec's scope.

**Files:**
- Modify: `electron/renderer/find-bar.js` (`FindBar.reveal`)
- Test: `scripts/ui-check/checks.mjs` (new check `find-bar-scale`, after `find-bar`)

- [ ] **Step 1: Write the failing check**: a view whose log holds 200 extra agent bubbles of text, `match 1` … `match 200`;
  for `ui.chatScale` 1, 0.7 and 2, from the top of the log, the match `match 150` ends with its middle within 40 px of the
  log's middle.
- [ ] **Step 2: Run it**: `node scripts/ui-check/run.mjs find-bar-scale`. Expected: FAIL at 0.7, not at 1.
- [ ] **Step 3: Divide the delta in `reveal()` by `this.log.currentCSSZoom`.**
- [ ] **Step 4: Run** `node scripts/ui-check/run.mjs find-bar-scale find-bar find-bar-switch changes-search`. Expected: `ok`
  for each.
- [ ] **Step 5: Commit**: `git commit -m "fix(desktop): Ctrl+F in the chat scrolls to its match at any text size"`

## After the tasks

- The full UI suite once (`node scripts/ui-check/run.mjs`), then the final review.
- `docs/superpowers/backlog/2026-12-14-changes-zoom-deferred.md`, in the layout of the files there: what the review leaves
  open, and this one, known now:
  - Chromium limits an element's height (about 33.5 million px): at 200 % the end of a file of more than about 930000
    lines may be out of reach (at 100 %: about 1.86 million). Not measured.
