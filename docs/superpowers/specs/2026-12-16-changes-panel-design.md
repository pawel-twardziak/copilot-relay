# Changes panel: the changes browser beside the chat, with per-session memory

Design (project). Builds on the changes browser (`electron/renderer/file-preview.js`, `changes-list.js`,
`2026-12-14-changes-zoom-design.md`, changes search v0.45.0) and the right-hand panel slot of a session view
(Activity / Communication, `SessionView.updatePanelShown`, `layoutPanel`, `UiState.panelLayout` / `slotPanel`).

## Intent

The changes browser (`#file-preview`) is a fixed overlay over the whole window (`position: fixed; inset: 0;
z-index: 1000`): while it is open the sidebar, the chat and the message box are hidden, and it takes the whole
keyboard (a capture `keydown` listener on `document` that stops every key and traps Tab). `activate()` closes it on
every session switch. The owner cannot read changes and watch or drive the session at the same time, and that is
what the owner wants to do.

The browser becomes the **third tenant of the right-hand panel slot** of a session view, beside the chat log, next to
Activity and Communication. The message box and status bar stay visible and usable under it at all times. Each
session remembers what its slot shows and what its browser showed.

## Goals

1. **Changes in the slot.** The slot holds one of `activity` | `comms` | `changes`, never two. Changes is always
   available (it needs no entries, unlike Activity and Communication). The header's existing `Changes` button
   becomes a slot button like `Activity` and `Communication` (`switchPanel("changes")`: switch the slot to Changes
   and reveal it; when it is already the shown tenant, hide / show it).
2. **The chat stays usable.** The log keeps at least `PANEL.chatMin` (480 px) beside the panel in the wide layout. The
   message box, edit bar, held / fallback cards, queue strip and status bar are outside `.chat-row` (they already
   are) and keep the full width.
3. **Own width.** Changes has its own stored width `ui.changesWidth`, separate from `ui.panelWidth` (Activity and
   Communication keep sharing that one). Unset: 55 % of the row width. Range: `CHANGES.min` (360 px) to what the
   layout leaves (row width − 480). Dragged with the same `.panel-handle`; applied to every view after the drag, as
   today.
4. **Maximise (⤢).** A button in the panel head expands Changes over the whole row: the log and the handle are hidden,
   the message box stays. A second click (or Esc, see 9) goes back to side by side. Per session (see 7). Hidden in the
   narrow layout (the drawer already takes almost the whole row).
5. **Narrow layout.** Below `chatMin + CHANGES.min` (840 px row width) Changes is a drawer over the log's right side,
   exactly as Activity is below 760 px (`drawerGap` 40 px left of it). The narrow threshold therefore depends on the
   tenant: `panelLayout` takes the tenant's geometry.
6. **File list as a foldable column** (owner's choice). Inside the panel the list (`.fp-list`: title with ⟳ and +,
   the filter, the items) is a column on the left, 260 px wide, and the diff / file panes take the rest.
   - A `☰` button in the panel head folds and unfolds the column.
   - When the panel is narrower than `CHANGES.listFoldAt` (640 px) the column is folded and `☰` opens it as an
     overlay over the panes, inside the panel (full panel height, 260 px, shadow as the drawer has). Picking a file
     or a commit in the overlay closes it; Esc closes it; a click on the panes closes it.
   - When the column is folded (either way) the head shows `‹ ›`: the previous / next file in the list's visible
     order (repository rows, then opened files; commits and search hits are skipped). Disabled at the ends and when
     nothing is selected (`›` then picks the first file).
7. **Per-session memory** (owner's request). Each session has its own:
   - **slot state**: which tenant (`activity` | `comms` | `changes`) and whether the slot is hidden (wide layout) —
     replaces the global `ui.rightPanel` and `ui.panelCollapsed`. A session without a stored state gets the last
     state you chose in any session (`ui.slotDefault`, updated on every choice). Stored across restarts.
     The narrow drawer's open state stays per view and unstored (as today).
   - **maximised** (4). Stored across restarts.
   - **list column folded** (6, wide panel only; the auto-fold under 640 px does not change it). Stored across
     restarts.
   - **selection**: the selected row's key and version (`sel` = `{ key, version }`, uncommitted or a commit sha), or
     the file opened from a link (`mode === "file"`: its path and line). Stored across restarts.
   - **filter text**: the filter field's text; the content hits are searched again when it is restored. Stored across
     restarts.
   - **scroll positions** of the list, the diff pane and the file pane. In memory only (lost on restart: the list and
     the files will have changed).
   - Already per session today and unchanged: folded repository groups (`collapsed`) and files showing their commits
     (`unfolded`).
   Global and unchanged: the view (Diff / File / Both), the Diff/File split ratio, the text size (`PREFS_KEY`), the
   Changes width.
8. **Session switch.** `activate(id)` no longer closes the browser. When the new active view's slot shows Changes,
   the single browser element is moved into that view's slot and restores that session's memory: the list is read
   again (`loadList`), then the stored selection is restored (see calls 3 and 6), the filter is put back, and the scroll positions are applied once the
   list and the pane content are drawn. Before it moves away, the state of the session it leaves is saved.
   When the new view's slot shows another tenant, the browser is detached (no file watched, no list read) until a
   view shows it again.
9. **Keyboard only inside the panel.** The browser's key handling applies only while the focus is inside it; no
   global capture, no Tab trap (Tab moves through the page normally). Inside the panel:
   - Ctrl+F (Cmd+F on macOS) opens the browser's find bar (as today); outside it Ctrl+F opens the chat's find bar.
   - Text size (Left Ctrl + +/−/0, Left Ctrl + wheel) changes the browser's size when the focus is in the panel
     (keys) or the pointer is over it (wheel); otherwise the chat's.
   - Ctrl+A selects the focused pane (as today).
   - Esc, one step at a time: the confirmation box → the list overlay (6) → the filter's text → the find bar →
     maximised back to side by side → hide the panel (wide: collapsed; narrow: drawer closed). When the panel hides,
     the focus goes to the header's `Changes` button (not the message box, where the next Esc would stop the turn).
10. **Chat file links open in the panel.** A link to a text file in the chat (`filePreview.open(v, href, base)`) sets
    the view's slot to Changes, reveals it (un-collapses or opens the drawer) and shows the file there, as today's
    "file" mode. Non-text files still go to the system app. The outside-the-folder confirmation (`.fp-confirm`) shows
    inside the panel (absolute over it, not over the window).
11. **Panel head.** One head row for the panel (the browser's `.fp-head` takes the role of `.panel-head`):
    `☰ ‹ › name (path under it, ellipsised; full path in its title) … [scale] [md] [Diff|File|Both] [↗] [⤢] [»/✕]`.
    `↗` is today's "Open in the system app" as an icon button with that title. `»` hides the panel in the wide layout,
    `✕` closes the drawer in the narrow one (as the other tenants). The list column keeps its own title row
    (`Changes ⟳ +`).
12. **Both needs room.** The `Both` view (diff and file side by side) is offered only while the panes area is at
    least `CHANGES.bothMin` (720 px) wide. Narrower, the `Both` button is disabled (title: "Needs a wider panel") and
    the panes show the diff (the stored view stays `both` and comes back when there is room).
13. **Other pages leave it alone.** Settings, Schedules and a notification's job run no longer close the browser
    (they are modal pages over the whole window, the panel is under them). The image viewer is unchanged.
14. **Deleting a session** removes its memory (stored and in-memory) and, when it is shown, detaches the browser
    (`forget`, extended).

## Non-goals

- No second window, no detaching the browser from the app window.
- No two tenants at once (Changes and Activity side by side).
- No per-session browser instance: one browser, moved (owner's choice, see Approaches).
- No change to what the list contains, to the diff view, the search, the commits or the main-process `changes:*`
  records.
- No resizable list column width (fixed 260 px).
- No keyboard shortcut for ‹ › or for opening the panel (buttons only).

## Anti-goals

- The chat must never lose its message box or status bar because of the browser.
- Keys typed in the message box must never reach the browser (and the browser's keys must not stop a turn).
- A background session must not read git or watch files because its browser state is remembered.

## Constraints

- One `createFilePreview` instance and one `#file-preview` element; its internal state (`data`, `dataOf`, `sel`,
  `seq` counters) keeps the current "one session at a time" model; the per-session memory is a snapshot taken when
  leaving a session and applied when showing one.
- Stored state lives in `localStorage` (renderer), as `ui` does (`UI_KEY`), in a separate key
  (`copilot-sessions.changes-sessions.v1`) for the per-session memory, so `ui` stays small. Entries of sessions that
  no longer exist are dropped when the session list is loaded (`refresh`) and on delete.
- `PREFS_KEY` (`view`, `ratio`, `scale`) stays as it is.
- Existing `scripts/ui-check` checks for the browser (`changes-browser`, `changes-search`, `changes-split`,
  `changes-zoom`, `changes-opened`, `link-e2e`, `link-card`, `panel-links`) assume the overlay: they are updated to
  the panel, not deleted. Unit tests: `electron/test/changes-list.test.mjs` and `ui-state` tests.

## Approaches

1. **One browser moved into the active session's slot (picked).** The `#file-preview` element and the state in
   `createFilePreview` stay single; `activate()` moves the element into the new view's `.chat-row` and the browser
   re-reads the list for that session (the `dataOf !== v.sessionId` path already exists). Per-session memory is a
   snapshot map. Smallest change, one file watched at a time, tested behaviour kept.
2. **One browser per session view.** Full state per session for free, but `file-preview.js` uses
   `document.querySelector`, shared prefs and global key handling, so it needs a large refactor, and several watchers
   and lists would run at once (more memory, more git reads in the background). Rejected.
3. **The overlay kept `fixed`, positioned over the panel's rectangle.** Fragile with resizing, the drawer and
   scrolling. Dropped.

## Decided with the owner

- Changes is the third tenant of the slot (not a second window, not a toggled overlay).
- The list is a foldable column on the left of the panel (not a list above the diff).
- One browser moved between sessions (approach 1).
- Per-session memory of the browser, and the slot's tenant chosen per session.
- The rest of the proposal as listed in Goals (own width, ⤢, Esc order, links into the panel, keyboard scoped, Both
  needs room, other pages leave it alone).

## Calls made after the builder check (not decided by the owner)

1. **Changes is never a fallback tenant.** It shows only when the session's choice is `changes`; then it always
   shows (it never falls back to another tenant). When the choice is `activity` or `comms` and that panel has
   nothing, the existing fallback applies between those two only, else the slot is empty and the log takes the row.
   `slotPanel(choice, activity, comms)` returns `"changes"` for choice `changes`, unchanged otherwise.
2. **The Changes drawer is wide**: in the narrow layout its width is the row minus `drawerGap` (40 px), whatever the
   stored width. (Activity and Communication keep their clamped width.) Hence ⤢ is hidden there.
3. **Hidden means detached.** The browser is attached only while it is on screen: the active view's slot shows
   Changes and is not collapsed (wide) or its drawer is open (narrow). Hiding it (», ✕, Esc, a card closing the
   drawer, switching the tenant, switching the session) saves the session's snapshot and detaches it (no list read,
   no file watched). Showing it again attaches it, reads the list again and restores the snapshot — the same work
   that opening the browser does today.
4. **What is stored as the session's slot state**: every change of what its slot shows that comes from you — the
   header's slot buttons, » / ✕ / Esc hiding, ⤢, a chat file link (sets Changes), a click that shows a group in the
   Activity panel (`showInPanel`, sets Activity). `ui.slotDefault` (what a session with no stored state shows) is
   updated only by the header's slot buttons and by hiding with » / ✕ / Esc — not by links, `showInPanel` or ⤢. A
   session without a stored state follows `ui.slotDefault` as it changes, until it has its own. The narrow drawer's
   open state stays unstored.
5. **A card that needs an answer un-maximises.** `openCard` already closes the drawer so the question is visible; it
   also turns ⤢ off for that session (stored), since the card is in the log.
6. **Restoring the selection uses today's rule.** The stored selection is restored through the existing
   `ChangesModel.pick` / `afterList` path: still listed → selected; moved between the changes list and the opened
   files → followed; gone → the first repository file, then loose file, then opened file (today's fallback). A
   session with no stored selection shows what today's first open shows. A link-opened file (`mode === "file"`) is
   restored through its opened row (`loadOpened(..., ask = false)`); when it is no longer listed, today's fallback.
   (This replaces "nothing is selected" in goal 8.)

## Left to the builder

- Exact names and placement of the new geometry constants (`CHANGES = { min: 360, def: 0.55, listFoldAt: 640,
  bothMin: 720, list: 260 }` is a proposal) and how `panelLayout` takes a tenant's geometry, as long as the numbers
  above hold.
- How the snapshot is captured (scroll positions, filter) and when exactly scroll is re-applied (after the list and
  the pane content are drawn; a windowed code view may need the line rather than pixels).
- Migration of the stored `ui.rightPanel` / `ui.panelCollapsed`: they become the initial `ui.slotDefault`.
- Wording of titles and tooltips, in the app's existing style.
- How the moved element is re-attached (`append` into the row after the comms panel; the handle stays the view's).
