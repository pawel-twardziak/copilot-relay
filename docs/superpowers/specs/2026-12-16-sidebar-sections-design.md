# Sidebar sections: folder groups and Open / Closed in Pinned and Open in app, resizable sidebar

Design (medium change). Builds on the sidebar trees (`2026-12-07-collapsible-trees-design.md`, `UiState.listModel`).

## Intent

Pinned and Open in app are flat lists of trees today, sorted by name, each row showing its folder. With many
sessions across several projects they get long and mixed. The owner wants them organised like the rest of the list
(by folder), and wants the sessions that are not open (finished children, pinned trees with nothing open) out of the
way by default, while staying one click away. The sidebar's fixed 300 px is too narrow for long titles: the owner
wants to widen it.

## Goals

1. **Folder groups in Pinned and Open in app.** Under the `📌 Pinned` and `Open in app` titles, trees are grouped by
   their root's folder (`cwd`), as the lower groups are. Each folder group has the same header as a lower group:
   chevron, folder name, count, `+` (new session in that folder). It collapses on its own, independently of the
   lower group of the same folder and of the same folder in the other section. Default: expanded.
2. **Open / Closed at the top level.** A folder group's trees split into **Open** (the tree has at least one session
   with an open view, parent or child, anywhere in it) and **Closed** (none). A tree is never split: it goes whole into
   one subgroup. In Open in app the Closed subgroup is always empty (the section only holds trees with an open
   member), so it never shows there; in practice it shows in Pinned.
3. **Open / Closed among children.** Inside Pinned and Open in app, the children of every session split the same way:
   a child is Open when it or any of its descendants has an open view, else Closed. A child's subtree is never split:
   it goes whole with the child. This applies at every depth.
4. **Closed is collapsible, collapsed by default**, at both levels, and its state survives a restart. A collapsed
   Closed shows a header `Closed · N` (N = sessions in it, all depths) and the same markers a folded row shows for
   the sessions it hides (`foldMarksEl`: attention, busy, dead, keeper, held `⏸`, fallback `↪`).
5. **Open has a header only next to a non-empty Closed.** When a group (or a session's children) has both, an `Open`
   header (not collapsible) comes first, then its rows, then `Closed · N`. When there is no Closed, the open rows
   follow with no header. An empty subgroup is never drawn.
6. **Resizable sidebar**: a drag handle on its right edge, width 300 px (today's width, the minimum) to 600 px,
   stored across restarts.
7. **Quieter rows** (owner's request): a session's title in normal weight, and the line under it (relation, folder,
   time, id) dimmer so it does not distract but stays readable. Every sidebar row, every section.

## Non-goals

- The lower folder groups stay exactly as they are (their trees have no open session, by the section rules, so the
  split would only hide every child by default).
- The section rules stay: a tree with a pinned member goes to Pinned, else one with an open member to Open in app,
  else to its root folder's lower group.
- No change to the per-row fold (`▸` on a row with sub-sessions, `ui.folded`) nor to pinning, deleting, the filter
  matching, the message search results.
- The `📌 Pinned` and `Open in app` titles themselves do not collapse.
- No keyboard resizing of the sidebar (the right panel's handle has none either).

## Anti-goals

- A tree drawn in pieces (a child in one subgroup, its parent in another) at the top level: the owner rejected
  per-session splitting.
- A session you just opened (or created) hidden in the sidebar. Today it never is: Open in app does not collapse and
  `unfoldAncestors` unfolds its ancestors. With section folder groups that can be collapsed, opening a session
  reveals the direct path to it (see "Reveal on open"); nothing else expands.

## Approaches

1. **Extend `UiState.listModel` (chosen).** The pure model computes the folder groups and Open / Closed of Pinned and
   Open in app, including the children's subgroups, and still returns flat row lists in which subgroup headers are
   rows of their own (with depth, count, collapsed, hidden ids). `renderList` draws them; indentation keeps using
   `--depth`. All logic stays testable in `ui-state.test.mjs`. Cost: `listModel` and its tests change in several
   places.
2. Split at render time in `app.js`, `listModel` unchanged: less model change, but the logic moves into DOM code that
   only UI tests reach. Rejected.
3. Nested DOM (`<details>`): breaks the flat row layout, the indentation and the per-row fold. Rejected.

Sidebar width: one sensible way, the right panel's handle pattern (`dragPanel`, `.panel-handle`,
`body.panel-resizing`, `ui.panelWidth`).

## Design

### Model (`electron/renderer/ui-state.js`)

`listModel(rows, opts)` gains one option and changes the shape of `pinned` and `open`:

- New option `shown: Set<string>`: keys of Closed subgroups the user expanded (default collapsed, so the stored set
  holds the expanded ones and a new subgroup starts collapsed). Keys:
  - top level: `closed:pinned:<cwd>` (Open in app has no top-level Closed);
  - children: `closed-children:<parentSessionId>` (a session is in exactly one section, so the id is enough).
- Option `collapsed` keeps the lower groups' keys (the bare `cwd`, unchanged, so stored state carries over) and also
  holds the section folder groups' keys: `pinned:<cwd>` and `open:<cwd>`. A bare cwd never starts with those
  prefixes in practice; to be safe the builder may prefix with a character a path cannot start with (e.g.
  `\u0000pinned:` ). Builder's call, keep it consistent in model and app.

Returns `{ pinned: SectionGroup[], open: SectionGroup[], groups }` (`groups` unchanged).
`SectionGroup = { key, cwd, rows: Row[], count, collapsed }`:
- `key`: the collapse key above; `count`: every session in the group (all subgroups, folded and collapsed ones
  included); `collapsed`: `collapsed.has(key) && !query`.
- `rows`: the top level of the group, in order: [Open header] open trees' rows, [Closed header, closed trees' rows
  unless collapsed].

`Row` becomes a union with a `kind`:
- `{ kind: "session", s, depth, showProject, hasChildren, folded, hidden }`: today's row (`kind` added; existing
  rows of the lower groups also get it).
- `{ kind: "sub", which: "open" | "closed", key, depth, count, collapsed, hidden }`: a subgroup header.
  `depth`: the depth of the rows under it (0 at the top level, the parent's depth + 1 for children). `key`: as above
  (`null` for `open`, which does not collapse). `count` / `hidden`: for `closed`, the number and ids of every session
  in it (all depths), depth-first; `hidden` is what the header's markers count. `collapsed`: for `closed`,
  `!shown.has(key) && !query`; `false` for `open`.

Within a tree (Pinned and Open in app only), a session's children are emitted as: [Open header] open children (each
with its whole subtree, recursively split the same way), [Closed header, closed children with their subtrees unless
collapsed]. A Closed child subtree, once expanded, is still split recursively (its own children are all closed, so
they would come under a nested `Closed` header; the builder may skip the split inside a closed subtree, since
everything there is closed: **builder's call, but then say so in a comment**; recommended: no nested split inside
a closed subtree, its rows are emitted as today).

`hasChildren` stays "has child rows in the tree" (the per-row fold toggle). A folded row hides all its descendants,
the subgroup headers under it included; its `hidden` lists all hidden sessions, as today.

Ordering (unchanged where it exists):
- Section folder groups: by folder name (`baseName(cwd)`, then the full cwd), the same name comparison as `byName`.
  Owner did not decide; this is the design's call (a section is already sorted by name, and groups that jump while
  you work would be worse here than in the lower list).
- Trees in a subgroup: by root name (`byName`); children in a subgroup: by name. Lower groups: unchanged.
- `showProject`: in section folder groups the folder is shown only when it differs from the tree root's (as in the
  lower groups), no longer always.

Filtering (`query`): a tree stays whole when any member matches (unchanged); every folder group and every Closed is
shown expanded, the stored state untouched; empty section folder groups are not drawn.

Empty section folder groups are never drawn (unlike lower groups, which keep an empty header for their `+`).

### App (`electron/renderer/app.js`, `index.html`, `style.css`)

- `loadUi` / `saveUi`: new `shown` (string set) and `sidebarWidth` (finite number, clamped on use; default 300).
- `renderList`: under each section title, one block per `SectionGroup` (header like `groupBlock`'s, keyed by
  `g.key`; `toggleGroup` takes the key instead of the cwd); `rowItems` maps `kind: "sub"` rows to a subgroup header
  element: indented by `--depth`, muted small caps like `.group-title`; `Open` is plain text; `Closed · N` is a
  button (`aria-expanded`, chevron) that toggles `ui.shown` and re-renders (refused while filtering, with the same
  status text style as `toggleGroup` / `toggleFold`), and shows `foldMarksEl(hidden)` when collapsed.
- Delete: removing a session also removes its `closed-children:<id>` key from `ui.shown` (as it does for `folded`).
- **Reveal on open (owner's decision): only the direct path to the session expands.** Wherever a session is opened
  or created (`openSession`, `newSession` including a group's `+`, a message-search hit, the relation bar, the
  Communication panel, a child created by its parent: every path that already calls `unfoldAncestors`), the app also
  removes from `ui.collapsed` the key of the one section folder group that will hold the session's tree
  (`pinned:<root cwd>` when the tree has a pinned member, else `open:<root cwd>`; root = the top of its tree by
  `tree.parentOf`, the same rule as `listModel`; a pure helper in `UiState` computes the key so model and app agree),
  and saves if it changed. `unfoldAncestors` keeps unfolding its folded ancestors. No Closed needs expanding: the
  session has an open view, so it and every ancestor are Open, and the whole path lies in Open subgroups. Other
  folder groups, siblings and every Closed keep their stored state.
- Sidebar width: `UiState.SIDEBAR = { min: 300, max: 600 }`, `UiState.sidebarWidth(stored)` clamps a stored value
  (non-finite → min). A `.side-handle` element on the sidebar's right edge (same look as `.panel-handle`: 1 px
  border line, wider invisible grab area, accent on hover and while dragging, `col-resize`); pointer drag as in
  `dragPanel`: width follows the pointer clamped live, stored and saved on pointerup / pointercancel, then
  `layoutPanels()` so the views' right panels re-lay out. `#sidebar` loses the CSS `width: 300px`; the width is set
  from `ui.sidebarWidth` at start and on drag. In a window too narrow for the chosen width the
  rendered sidebar is capped (`max-width: calc(100vw - 460px)`, 300 px at the 760 px minimum window) and the stored
  width is kept (amended after the final review: flex shrinking did not work, `#main` shrank first). Double-click on the handle resets to 300 px
  (design's call). The sidebar's existing `border-right` becomes the handle's line (no double border).

- Quieter rows (`style.css`): `.item .t b` gets `font-weight: 400` (was 500). A new variable `--faint: #6e7681`
  (the same value as `--edge`, kept separate so text and graph lines can change apart) colours `.item .m .m-text`
  (was `--muted` `#8b949e`): contrast on `--panel` drops from about 5.9:1 to about 3.6:1. The folded row's markers
  (`.fold-marks`: dots, counts, `⏸`, `↪`) keep their colours. The subgroup headers (`Open`, `Closed · N`) use
  `--muted`, like `.group-title`.

### Tests

- `electron/test/ui-state.test.mjs`: section folder groups (grouping by root cwd, order by name, count, collapse key,
  independence from the lower group of the same cwd); top-level Open / Closed in Pinned (tree with an open child
  goes whole to Open; Closed collapsed by default; `shown` expands; no Open header without Closed); Open in app never
  has a top-level Closed; children split at depth 1 and deeper (a child whose grandchild is open is Open); a folded
  row hides subgroup headers below it and its `hidden` lists all; filtering expands everything and drops empty
  groups; lower groups unchanged (existing tests keep passing, with `kind: "session"` added); `sidebarWidth` clamp.
- UI check (`scripts/ui-check/checks.mjs`, as the sidebar trees feature did): Pinned shows a folder
  group with an expanded Open and a collapsed `Closed · N`, clicking it expands and survives a reload; dragging the
  handle widens the sidebar within 300–600 px and the width survives a reload; with its Open in app folder group
  collapsed, a new session from that group's `+` (or an opened session of that folder) expands that group and only
  it (another collapsed group and a collapsed Closed stay collapsed). The existing `sidebar-trees` check gets its
  expected rows updated (e.g. a pinned session with no open view now sits in a collapsed Closed).
- `ui-state.test.mjs` also covers the reveal helper (section key for a pinned tree, an open tree, a child whose root
  has another cwd).

## Left to the builder

- Prefix for the section collapse keys (see Model); the nested split inside a closed subtree (recommended: none).
- Exact CSS of the subgroup header and of the indented section folder headers.
- Whether `groupBlock` is generalised or a sibling function is added for section groups.
