# Flat session list and the row menu

What `feat/sidebar-flat-list` left open. Design: `../specs/2026-12-29-sidebar-flat-list-design.md`.

## A. Worth doing first

- **Manual checks in the real app** (after `npm --prefix electron run copy-relay`): the look of the list and the menu, the
  order after a real restart, the first start with the stored state of an older version, a real right click and the Menu
  key. Windows and macOS (Ctrl+click) were not run.

## B. Window and wording

- `src/mcp.mjs`, `set_pinned`: the tool's description still offers a direct child as the target. The app refuses it
  (`Only a main session can be pinned.`), but only after the tool answered "The user was asked to approve". Proposal:
  say in the description that only a main session can be pinned, and refuse in `Delegation.requestAction` when the
  target has a live parent. It was left out because the broker was a non-goal of the design.

## C. Small behaviour

- Sessions open when the app quits keep their opening date (by design): after a restart they are not on top of the rest
  if another session was closed later.

## D. Tests and housekeeping

- `action-card` fails on `main` too, at the delete card's warning text, before its later steps. With that assertion
  relaxed the rest of the check passed on this branch.
