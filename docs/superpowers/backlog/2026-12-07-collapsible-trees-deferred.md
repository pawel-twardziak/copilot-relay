# Collapsible trees: deferred findings

**Sources:** the owner's request while designing `feat/collapsible-trees` (2026-12-07).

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

- None yet.

## C. Small behaviour

- None yet.

## D. Tests and housekeeping

- None yet.
