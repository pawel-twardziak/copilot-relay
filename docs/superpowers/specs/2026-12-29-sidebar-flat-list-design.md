# Flat session list and a row context menu

Approved by the owner in the conversation of 2026-12-29. Replaces the list structure of
`2026-12-16-sidebar-sections-design.md`, `2026-12-07-alphabetical-pinned-open-design.md` and
`2026-11-26-sidebar-trees-design.md`. The resizable sidebar and the quieter rows stay.

## Intent

The sidebar is too tangled: sections, folder groups and Open / Closed groups inside them, several sort orders. The
owner wants one flat list of main sessions with their sub-sessions under them, and one sort order.

## What the owner decided

1. **One flat list of main sessions.** No section titles, no folder groups, no folder headers.
2. **Order:** pinned, then open in the app, then the rest. Inside each: the date of the last opening or closing, newest
   first. Not activity. Opening a session puts it at the top of the open ones, closing it at the top of the rest.
3. **Sub-sessions** stay under their main session, in **Open** and **Closed · N** (collapsed by default, stored), each
   in the same order. Grandchildren stay nested under their own parent and are grouped the same way. The per-row fold
   (▸) stays.
4. **A closed main session with an open descendant** is listed with the open ones. Its place there comes from its own
   date only, so children an agent starts do not move it.
5. **Pinning is for main sessions only.** A pinned child no longer lifts its tree.
6. **Time in the row:** time since the last activity, without "ago": seconds, minutes, hours, days, months or years.
7. **The `+` of a folder header, the row's 📌 and 🗑 buttons go.** All other marks stay (state dot, `!`, ⏳, ⏸, ↪, the
   fold and its counters). A pinned main row shows 📌 as a mark, not a button.
8. **A context menu on every session row** (right click):

   ```
   📁 <folder name>            +
   ─────────────────────────────
   Pin / Unpin
   Rename…
   New sub-session…
   ─────────────────────────────
   Delete…
   ```

   - The folder's tooltip is its full path; `+` opens the New session dialog with that folder.
   - Pin / Unpin: main sessions only (absent on a child).
   - Rename… uses the existing SDK rename. It is disabled for a session that is not open, with the tooltip
     "Open the session to rename it".
   - New sub-session… opens the New session dialog with the parent's folder, which can be changed. The child starts
     without a task. Disabled when the relay is off, as the broker keeps the link.
   - Delete… is today's delete with its confirmation.
9. **A click on a session that is already open** only shows it; the order does not change.

## Non-goals

Dates kept outside this window's storage; renaming a closed session; a menu on the "In messages" search hits; changes
to the search, the header, the relation bar or the broker.

## Approaches

- **Rework `UiState.listModel`, dates in the window's stored state beside the pins (picked).** The rules stay pure and
  unit-tested; nothing but the sidebar needs the dates.
- Hide the headers with CSS: the order would still follow folders. Rejected.
- Dates in the main process: another store with no other reader. Rejected.

## My calls

- **What counts as opening:** a view is created for a session: a click on a closed or ended one, a new session or
  fork, an approved child, an approved reopen. A view the app rebuilds itself (after a history cut, a Setup change, a
  failed delete) does not count. Closing the app is not a closing: sessions open then keep their opening date.
- **No stored date yet:** the last activity stands in (Copilot's `updatedAt` without one); with neither, the session
  counts as newest. Equal dates: by session id.
- **Main session** = a row at depth 0. A child whose parent is deleted or not listed is one, and can be pinned. A
  child's stored pin is ignored, not erased: it works again if the child is released from its parent.
- **`set_pinned` on a child** (the agent tool) shows no card and answers `Only a main session can be pinned.`; unpin of
  a child answers as already unpinned.
- **Units:** `45 s`, `5 min`, `2 h`, `3 d`, `4 mo`, `1 y`, rounded down; a month is 30 days, a year 365. A time in the
  future shows `0 s`. The shown times are refreshed in place every 10 s.
- **The meta line** is folder · time · short id. A main row always shows its folder, a child only when it differs from
  its main session's. "child of …" and "parent deleted" stay as they are.
- **Rename…** shows the session and opens the header's title editor. While the session works it is disabled with
  "Wait until Copilot finishes this turn".
- **A new sub-session must register with the broker.** If it does not in time, the start fails, the session is
  discarded and the dialog stays open with the reason. Like an adopted child it has no task and still owes its parent
  a report, so the parent gets the "ended without reporting" notice when it closes without one.
- **The menu** also opens with the Menu key / Shift+F10; arrows move, Escape closes. It stays inside the window.
- Stored folder and section collapse state is dropped. While filtering, trees stay whole and are shown expanded.
