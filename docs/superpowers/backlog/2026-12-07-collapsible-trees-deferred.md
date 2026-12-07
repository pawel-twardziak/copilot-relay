# Collapsible trees: deferred findings

**Sources:** the owner's request while designing `feat/collapsible-trees` (2026-12-07); the final whole-branch review
(2026-12-07).

Spec: `docs/superpowers/specs/2026-12-07-collapsible-trees-design.md`.

## A. Worth doing first

1. **The sidebar is rebuilt in full on every status change** (`renderList`, `electron/renderer/app.js:5069`).
   - Every busy/idle switch, attention, keeper phase, held count and refresh calls `renderList()`, which rebuilds the
     list model, every row's DOM (`replaceChildren`) and every view's relation bar. The folded-parent markers of this
     feature ride on that path (approach A of the spec), so they add to how often a full redraw matters.
   - *Proposal:* keep the pure `listModel`, but update the DOM incrementally: key rows by session id and patch only
     the rows (and folded ancestors' markers) whose state changed; redraw in full only when the model's structure
     (order, sections, folds) changes. Measure first with many sessions and a busy turn, to confirm it is worth it.

## B. Window and wording

- **The fold toggle loses keyboard focus and is named by its glyph** (`item()` and `toggleFold`,
  `electron/renderer/app.js`).
  - Enter/Space on a focused `.item-fold` runs `renderList()`, which replaces every row, so focus falls to `body`. A
    keyboard user who unfolds a tree has to Tab from the top again. The pin button behaves the same way today.
  - The button's accessible name is its content `▸`; `title` ("Fold sub-sessions") is only its description, so a
    screen reader announces a triangle without the session's name.
  - *Proposal:* after the redraw, focus the new toggle of the same session (else its `.item`); put
    `aria-hidden="true"` on the glyph span and an `aria-label` such as `Fold sub-sessions of <title>`.

## C. Small behaviour

- **A fold outlives its children** (`treeRows` in `electron/renderer/ui-state.js`; only `deleteOne` prunes
  `ui.folded`).
  - Fold P, then delete or unlink all its children: the row shows no toggle, but P stays in `ui.folded` and in
    `localStorage`. When P later gets a new sub-session (e.g. through the relay), that child is hidden from the start;
    only P's markers change. Ids of sessions deleted outside the app also accumulate, as they do for pins.
  - *Proposal:* if "folded" should mean "this tree as it was", drop an id from `ui.folded` when its session is listed
    without child rows, but only after fresh links have arrived (`freshLinks`), so a cold start keeps the stored folds.
    If re-folding is intended, say so in the spec instead.

## D. Tests and housekeeping

- **`settings-page` UI check fails on `main` too** (`scripts/ui-check/checks.mjs:2181`, unrelated to this branch): it
  expects the Settings sections `Copilot, Sessions, Cache keeper, Prompts, Relay, Files`, but the page now has
  `Local models (Ollama)` after `Cache keeper`. Seen in the full UI run of this branch (149 ok, 1 FAIL); this branch
  does not touch the Settings page. *Proposal:* add the section to the expected list.
- The UI checks of this branch ran on Windows only; Linux (xvfb) and macOS were not run. The toggle's position over
  its slot is computed in CSS from fixed widths (`.branch` 8px, `.fold-slot` 12px) and checked by geometry in
  `sidebar-folds`, so a platform font that draws `└` wider than 8px is covered by that check there, not yet verified.
