# Spec: Collapse a session's sub-sessions at any level (`collapsible-trees`)

Implementation starts from `main` (`d40023a`). The version is decided at the merge.

## Intent

The owner wants to fold away long sub-session trees in the sidebar. Any session with children can hide all its
descendants, at every level of the tree (a child that has children of its own too). Folding must not hide anything
urgent: a folded parent shows the status of what it hides, with counts.

## The owner's decisions (2026-12-07)

1. Every session with children has a toggle; folding hides all its descendants, not only direct children.
2. A folded parent shows its hidden descendants' markers **in its second line (the meta line), right-aligned**, with
   the time and id staying on the left.
3. The markers are the **same icons as a session's own markers, animated the same way**: `!` (waiting for your
   answer), the busy dot (pulsing), the dead ring (its Copilot process ended), `⏳` (compacting soon), `⏸` (held
   messages). Each shows a count: the number of hidden sessions in that state, for `⏸` the sum of held messages. A
   marker with count 0 is not shown. The number of hidden sessions closes the group (a `.count`-style pill).
4. Folded trees stay folded after an app restart.

Accepted proposals:

- While filtering (search), every tree is shown unfolded; the stored state is untouched (as for project folders).
- Opening a hidden session from elsewhere (relation bar, link, relay) unfolds its ancestors so the active row is
  visible. This changes the stored state. A new link that puts the shown session under a folded session unfolds it
  too. Folding the shown session's parent yourself is allowed and kept, as collapsing its folder is.
- The toggle (`▸`/`▾`) sits before the title; rows without children keep an empty slot of the same width, so the
  titles of one level line up.
- When the meta line is short (deep levels: 14 px of indent per level), the time and id are cut with an ellipsis, the
  markers never.

Mockups: `.superpowers/brainstorm/1293-1796651274/content/collapsed-parent-v2.html` (local, not committed).

## Approaches

- **A. Hide in the model, redraw the whole list (picked).** `UiState.listModel` gets the set of folded sessions and
  leaves out their descendants' rows; a folded row carries the ids it hides, and `item()` builds the markers from the
  views' state. The toggle calls `renderList()`, the path every status change takes today, so the counts are always
  current. The rules are unit-testable without the DOM. No fold animation (folders have one).
- B. Nested DOM, animated like folders: each parent's descendants in a collapsible container toggled in place. Smooth,
  but the flat row list (`listModel`, `rowItems`) becomes a DOM tree, a much larger change, and the counts still have
  to be redrawn on every `renderList()`.

Cost of A: hidden rows are not built at all, so folding makes a redraw cheaper than today. Each hidden session is
counted once, by its nearest visible folded ancestor (linear in the number of sessions). The full-list redraw on every
status change stays as it is; optimising it is a separate follow-up (backlog
`docs/superpowers/backlog/2026-12-07-collapsible-trees-deferred.md`, A.1).

## Design

**State.** A new set of folded session ids, `ui.folded` (name is the builder's call), stored with `pinned` and
`collapsed` in the `localStorage` UI key. It is separate from `ui.collapsed`, which holds folder paths. A deleted
session leaves the set where its pin is dropped today (`togglePin` / the delete flow).

**Model.** `listModel(rows, { …, folded })`: a member under a folded ancestor gets no row; the folded row gets
`hidden: string[]` (its descendants' ids, those that would have had a row). With a query, `folded` is ignored. A row's
`hasChildren` tells `item()` to draw the toggle. Group counts stay the number of sessions in the group's trees, hidden
ones included (the builder may decide otherwise if it reads wrong; say so).

**Row.** `item()` draws the toggle before the title (a button with `aria-expanded`, its click does not open the
session) and, for a folded row, the markers in the meta line, right-aligned, built with the existing classes (`dot`,
`dot busy`, `dot dead`, `attention`, `keeper-mark`, `held-mark`) and a tooltip per marker.

**Unfold on open.** Activating a session unfolds its folded ancestors (`tree.parentOf` up to the root) and saves.
`setLinks` does the same for the shown session's ancestors that the new links added (not for those it already had, so
a later broadcast keeps your own fold).

## Non-goals

- No animation of folding.
- No change to project folders, pins, the relation bar, or deleting sub-sessions.
- No incremental sidebar rendering (follow-up A.1).

## Left to the builder

The set's name and storage key field, how the hidden ids reach `item()`, the toggle's exact glyph and size, and the
markers' order (proposed: `!`, busy, dead, `⏳`, `⏸`, count).

## Tests

Unit tests in `electron/test/ui-state.test.mjs`: a folded root hides all descendants and lists them in `hidden`; a
folded child at level 2 hides only its subtree; nested folds (a folded parent with a folded child) list every hidden
id once on the visible folded row; a query ignores `folded` and does not change it; `hasChildren` only on rows with
listed children. A UI check (`scripts/ui-check/checks.mjs`) for toggling, the markers on a folded parent, persistence
across reload and unfold on open.
