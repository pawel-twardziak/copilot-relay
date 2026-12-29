# Flat session list and the row menu

What `feat/sidebar-flat-list` left open. Design: `../specs/2026-12-29-sidebar-flat-list-design.md`.

## A. Worth doing first

- **Manual checks in the real app** (after `npm --prefix electron run copy-relay`): the look of the list and the menu, the
  order after a real restart, the first start with the stored state of an older version, a real right click and the Menu
  key. A right click on a row must show only this menu, not Electron's edit menu too (`main.mjs` ~L3004): the checks
  send synthetic events. Windows and macOS (Ctrl+click) were not run.

## B. Window and wording

- `src/mcp.mjs`, `set_pinned`: the tool's description still offers a direct child as the target. The app refuses it
  (`Only a main session can be pinned.`), but only after the tool answered "The user was asked to approve". Proposal:
  say in the description that only a main session can be pinned, and refuse in `Delegation.requestAction` when the
  target has a live parent. It was left out because the broker was a non-goal of the design.

## C. Small behaviour

- Sessions open when the app quits keep their opening date (by design): after a restart they are not on top of the rest
  if another session was closed later.
- **A failed delete of a closed session can lose its date** (`refresh`, `app.js` ~L5136): a refresh during the delete
  leaves the session out of the known ids and prunes its `ui.moved` entry; if the delete then fails, the row goes to its
  activity's place. Proposal: prune against the unfiltered `listed` ids plus the open views.
- **Rename… of a menu opened before a turn started** (`rowAction`, `app.js` ~L6041) shows the session and does nothing
  else. Proposal: check `v.busy || v.dead` first and say why in the status line.
- `onDelegationClosed` (`app.js` ~L6612) drops a view without a date. It matters only for a discarded child you had
  already typed into: it is ordered by its opening.
- Not verified: a new sub-session under a parent the broker has never seen (one made while the relay was off).

## D. Tests and housekeeping

- `setInterval(renderList, 60_000)` (`app.js` ~L6765) was there for the "x min ago" texts, which `updateTimes` now
  refreshes every 10 s. Remove it if nothing else depends on it.
- Section keys of older versions stay in the stored `shown` set (`loadUi`). Harmless. Proposal: keep only
  `closed-children:` keys.
- `signal-kills-copilots` is unstable: it failed twice in a row on this branch, then passed 4 of 4 here and on `main`.
- `action-card` fails on `main` too, at the delete card's warning text, before its later steps. With that assertion
  relaxed the rest of the check passed on this branch.
