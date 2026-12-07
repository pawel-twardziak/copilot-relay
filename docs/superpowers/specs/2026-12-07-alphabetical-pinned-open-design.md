# Spec: Alphabetical order in Pinned and Open in app (`alphabetical-pinned-open`)

Implementation starts from `main` (`083a634`). The version is decided at the merge.

## Intent

The owner wants a fixed, alphabetical order in the sidebar's Pinned and Open in app sections, so a row does not move
each time one of its sessions gets a message. The project groups keep their order by last activity.

## The owner's decisions (2026-12-07)

1. In Pinned and Open in app, trees are ordered alphabetically by their root's name.
2. Inside a tree in these two sections, the children of every session are ordered alphabetically too, at every level.
3. The project groups do not change: groups and trees by their newest member's activity, children by the link's
   creation time.

Accepted proposals:

- The sort key is the name the row shows: the first non-empty line of the title, the open view's title first
  (`v?.title || s.title`, as `item()` draws it), "Untitled session" for a session without one.
- Names are compared with `localeCompare` without case (`sensitivity: "base"`), with numbers in natural order
  ("Session 2" before "Session 10"). Equal names fall back to the session id, so the order is stable.

## Approaches

- **Sort in `UiState.listModel` with a name function from `app.js` (picked).** `listModel` gets an optional
  `nameOf(s)` (default: the first non-empty line of `s.title`); `app.js` passes one that reads the open view's title
  first. For the pinned and open trees the members are emitted again with each level's children sorted by name, and
  the trees are sorted by the root's name. Unit-testable without the DOM, next to the existing `listModel` tests.
- Put the view titles into `listedSessions()`'s rows: simpler call, but it also changes what the filter matches on and
  the project groups' data, which the owner did not ask for.
- Sort in `app.js` after `listModel`: the rows are already flattened into depth-first order, so the children would
  have to be regrouped there; the tree rules belong in `listModel`.

## Left to the builder

- Folding works on the reordered members unchanged: a folded row hides the members right after it with a greater
  depth, and `hidden` lists them in the new order.
- Tests: Pinned and Open in app sort trees and children by name (case, Polish letters, numbers, untitled, equal names);
  the view-title name function is used; project groups keep activity order and creation order of children.
