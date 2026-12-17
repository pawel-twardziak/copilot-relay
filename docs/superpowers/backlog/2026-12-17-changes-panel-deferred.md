# Changes panel (the changes browser beside the chat, per-session memory)

Findings of the task reviews and the final review of `feat/changes-panel` that are not fixed. Spec:
`docs/superpowers/specs/2026-12-16-changes-panel-design.md`, plan: `docs/superpowers/plans/2026-12-16-changes-panel.md`.

Fixed on the branch (final review): the panel head wraps at the 360-px minimum panel width, so ↗ ⤢ » stay inside
the panel (`.fp-head` in `style.css`, asserted in `changes-panel-narrow`); Ctrl/Cmd+N works while the focus is in
the panel; a held Esc does one step only (`e.repeat`); `activate()` lays the view out before deciding attach or
detach; `v.opening` always settles; the `layoutPanel` comment; README wording of ↗. Fixed in task reviews: the
`UiState.CHANGES` constant, the image viewer's ✕ title, ⤢ pins the session's slot state, the ⤢ / ↗ titles, the
"Unknown session" on reopen (the attach waits for `v.opening`).

## A. Worth doing first

- **Manual checks in the real app** (Linux; run `npm --prefix electron run copy-relay` first). Nothing below was run
  by a person:
  - Windows and macOS (the Cmd+F path, `IS_MAC`), and a packaged build (a quit with the panel open and a relaunch:
    the `beforeunload` save);
  - the migration of an existing profile: `ui.rightPanel` / `ui.panelCollapsed` become `ui.slotDefault`;
  - the log's follow-the-bottom after un-maximising (⤢) while a turn streamed;
  - the look of the head at a narrow panel (title width, wrapped controls).
- **Default tenant (owner's call, spec goal 7).** One click on `Changes` in any session makes `{ changes, shown }` the
  default: every session without its own slot state (all of them right after the migration) then shows the changes
  browser instead of Activity, and reads git when activated. Hiding with » makes `{ changes, hidden }` the default, so
  Activity no longer appears by itself in those sessions. The code does what the spec says. Proposal if unwanted:
  `changes` never becomes `ui.slotDefault`'s tenant (the header button writes the session only).
- **Restored scroll on a fallback file** (`file-preview.js`, `afterList` / `afterAttach` `selected()` callback). When
  `ChangesModel.pick` falls back to another file (the stored one is gone, a link's file is no longer listed, a lost
  commit became "uncommitted"), the stored diff / file scroll is applied to unrelated content. Proposal: arm the
  scroll restore only when the resulting `sel` equals the stored one, or the link's file was restored.
- **List scroll can leak between sessions** (`lastScroll`, keyed by the persistent `.fp-items`). A session whose list
  never fired a scroll event while shown stores the previous session's position. Proposal: reset `lastScroll` for the
  list on attach (or after the restored list is drawn).
- **A link whose read answers after a session switch is dropped** (`openTarget` `reveal(v); if (view !== v) return`,
  and `askConfirm`). `v`'s slot is already Changes and stored, but the file is not shown when the user comes back.
  Proposal: store `link` in `v`'s record before returning, or do not reveal a view that is not active.
- **Prune loses memory** (`refresh` → `PanelMemory.prune`): a just-created session not yet listed whose view was
  closed; and `refresh` filters out sessions being deleted, so a failed delete loses that session's record.
- **Goal 13 has no check**: nothing asserts that the browser stays attached across Settings, Schedules and a job-run
  notification.
- **`changes-memory` gaps**: a `mode === "file"` (link) record restored across a switch and a restart; B's record after
  a detach while its list was loading; B's in-memory scrolls gone after the delete; the fixed 500-ms sleep.

## B. Window and wording

- The wide-layout title of the Changes ✕ ends in "(Esc)"; Activity's and Communication's hide titles do not.
- `layoutPanels` doc comment (`app.js` ~5198) still mentions the collapsed state, which is now per session.
- `panelLayout` doc comment (`ui-state.js`) writes 840 px / 55 % / 360 instead of naming `CHANGES.*`.
- Misleading assert message in `slot-per-session` (`checks.mjs` ~1106, "A's Communication did not move it": it did,
  through the default).
- Spec goal 12 needs the exception it got: a search hit without room for Both shows the file, not the diff (`fit`).

## C. Small behaviour

- Clicking the already-active `Diff` while Both is gated stores `diff` and drops the stored `both` (`setView`).
  Proposal: a click on the button already shown does nothing.
- The chat's find bar (Ctrl+F in the message box) can open over a log hidden by ⤢. Un-maximise first, or skip.
- `openCard` turns ⤢ off with `maximized: false` but does not pin the session's slot (⤢ itself does).
- A link opened while the browser is detached reads the list twice (attach's `reloadList` + `openTarget`'s).
- A resize-driven detach (wide → narrow with the drawer closed) drops the focus to `<body>` (same as the Activity
  drawer today).
- No hits search when the restored list read fails (the filter text shows; ⟳ brings the hits).
- The link set-up in `attach` repeats what `loadOpened` does; "Show source" is not restored.
- `afterAttach`'s guard `restore !== r` would throw if `restore` were null with `my === seq` (no path today); add `!r ||`.
- `setSlot` lays the view out twice and calls `commsRefresh()` on every non-hidden write (harmless).
- `PanelMemory` accepts any number as `link.line` (negative, fractional).
- `file-preview.js` keydown: `if (e.key === "Control") return;` is dead (the app's `trackCtrl` capture runs first).
- Ctrl+N passes the panel only without Alt; the app's handler (`app.js` ~6062) does not exclude Alt, so Ctrl+Alt+N
  works in the chat but not in the panel.
- `openSession` now catches an `activate()` error and only logs it (`console.error` → main.log) so `v.opening` settles;
  the view may stay partly activated (stale panel geometry or sidebar) until the next layout.
- `changes-panel-narrow` relies on the auto-fold under 640 px for its 360-px head measurement but does not assert the
  list is folded.

## D. Tests and housekeeping

- `PanelMemory.parseSlot`: no test for a non-boolean `hidden`, `null` or a non-object; `ChangesModel.step` backward
  from an unknown key untested.
- Unasserted: a session without its own slot follows the default live (`panelKind` after another session's choice);
  narrow-layout writes (another tenant's button stores as default; closing the drawer writes nothing); `showInPanel`
  writes the session only.
- Stepping (‹ ›) is tested over two repository files only: no collapsed group, filter, loose or opened files. Maximise
  across a session switch or a tenant change, and a fold changing the panes' width, are untested.
- `changes-search`, `changes-split`, `changes-zoom` run in a 2400-px window: Both needs ≥ 720 px of panes, about a
  1590-px window with the list folded.
- Pre-existing on main: the `comms-narrow` check fails (drawer 360 px where it expects 280).
- `signal-kills-copilots` fails when Electron / scripted-runtime processes of an earlier, interrupted ui-check run are
  still alive under the same checkout path; it passes on a clean machine. Consider killing leftovers in the runner.
