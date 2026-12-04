# Truncate without reloading the view (task 4.3): deferred findings

Branch `feat/sdk-truncate-in-place`, on `feat/sdk-backend` (b5bbb73). On the SDK path a delete from a message, or a
message edit, cuts the history of the open session and leaves it open. The window removes the cut messages in place
and keeps its scroll position. The ACP path keeps the close and the reload until task 3.33 (design section 7).

Code:
- `electron/backend/sdk-backend.mjs`:
  - `SdkSession.truncate` (~1033) no longer closes after a cut. It answers `{ removedUserMessages, plan }`.
  - `#planAfterCut` (~1062) reads the to-do rows once, bounded by `configReadMs`, and makes them the last list
    shown (`#planShown`).
  - A cut call that failed or did not answer still closes the handle and throws.
- `electron/main.mjs`:
  - `sessions:truncate` (~1598) answers `{ refused }` for a refusal while the SDK session is open (~1616).
  - `truncateOpen` (~1625) answers `{ removedUserMessages, inPlace, plan }`.
  - `followCut` (~1641) resets `contextUsed`, the chain, the meter (forget, refresh) and the keeper (`activity`).
- `electron/renderer/view-cut.js` (new): `cutStart`, `turnAfterCut`, `showPlan`.
- `electron/renderer/app.js`:
  - `deleteFrom` (~1264), `cutSpan` (~1321), `cutInPlace` (~1336), `sendEdit` (~3100);
  - `plan()` keeps `_entries` (~2410).
- `electron/renderer/activity.js`: `forget` (~191). Group ids now come from a counter (`made`), so an id is never
  given twice.
- `electron/renderer/stream-runs.js`: `drop(test)` (~31).
- `electron/renderer/index.html`: loads `view-cut.js`.

Tests, all on this machine:
- `sdk-backend-history.test.mjs` (the scripted runtime): 3 truncate tests changed to the new contract, 1 new (the
  rows after a cut). The scenario's answer ids now carry the text, because the double counts prompts again after a
  cut.
- `sdk-backend-orders.test.mjs` (the hand-made fake): 1 test changed, 3 new.
- `main-sdk-backend.test.mjs`: 1 text check changed, 3 new.
- `activity.test.mjs` and `stream-runs.test.mjs`: 1 new each.
- `view-cut.test.mjs`: new, 5 tests.
- Seeded faults: 22 of 22 caught. Each new piece of code was undone in turn and its tests run (S1 to S20, plus
  S2b). The unbounded read of the rows (S5) shows as a test cancelled by its timeout.

## A. Worth doing first

1. **Nothing of this task was seen in a window.** No real runtime ran it either. The plan's check ("check keeps
   scroll position") is not done: `scripts/ui-check/*` belongs to task 3.31, which is still under way.
   - Analysis:
     - `cutInPlace` and `cutSpan` work on the DOM. The tests cover only their pure parts (`view-cut.js`,
       `Activity.forget`, `StreamRuns.drop`) and read the flows' text.
     - Nothing checks that the log really keeps its position, that the panel entries of a cut group go, or that a
       date line goes with its last message.
   - Proposal: once 3.31 has landed, add a UI check on the double. It deletes a message in the middle of a long
     session. Then it checks four things:
     - the log keeps its scroll position;
     - the later messages are gone;
     - the panel has no entry of a cut group;
     - a new prompt continues the session, and its answer comes from the kept history.
     A second check edits a message in the middle and sends the new text: the view has the messages before it, then
     the new one with its answer. Each check runs once with the session's events from the double. Each also runs
     with a scroll position that is not the end, because shrinking to the end keeps following (ScrollFollow).

2. **What the runtime does besides the cut was not measured.**
   - Measured **[run]**:
     - the probe's live cut: later turns are forgotten; `getEvents` goes from 17 to 11 (run 20261202-234341);
     - in the `history` fixture, the session goes on live after the cut;
     - the premium request count after the cut counts the cut turn (`totalPremiumRequests` 3).
   - Not measured:
     - Whether `plan.readSqlTodos()` after a cut answers the rows of the kept history. The rows live in the
       session's SQL store, and the cut may leave them. Either way the window shows what a reload would show:
       `#readState` reads the same call after its replay.
     - Whether `events.jsonl` is written again with the cut. The meter's file context (`readLastContext`, the last
       `session.usage_record`) and the sidebar's last activity read the file. If the runtime only appends, both
       show the cut turn's figures until the next turn.
     - The model and the effort after a cut that removed a model change. The Context select keeps what it shows;
       the runtime's own state was not read.
     - The title Copilot gave in a cut turn.
     - Whether `session.snapshot_rewind` ever carries `eventIds`. The `history` fixture (line 92) has
       `{ upToEventId, eventsRemoved: 7 }` and no ids. The translator drops it (`sdk-events.mjs`, its `default`),
       which is right, since the answer carries the count.
     - Whether the checkpoint restores files the cut turns changed.
   - Proposal: a probe scenario `truncate-state`:
     1. A turn that writes a to-do list and switches the model, then a turn that edits a file.
     2. A cut before the second turn's message.
     3. Read `plan.readSqlTodos`, `config.read`, the title, `events.jsonl` and the file, and record the
        `session.snapshot_rewind` event.
     Then the design states what the window follows.

3. **The changes record keeps the cut turns' changes** (main's changes tracker, per session).
   - Analysis: a reload (ACP, and the SDK before 4.3) kept them too. The tracker records files, not turns, and the
     cut does not revert files as far as anyone knows (A2). So the record is still true of the disk. It is not
     true of the history: the changes browser can list a change whose turn is gone.
   - Proposal: decide after A2. If the runtime reverts files, the tracker drops the entries of the cut turns (by
     their `toolCallId`). Otherwise keep the record and say so in the changes browser's help.

## B. Window and wording

1. **The refusal shows as an error line in the view:** "Could not delete: …" or "Could not replace the message:
   …", with main's friendly text. Before, the view reloaded and showed the same line in the new view. The words
   come from the handle ("Wait until Copilot finishes this turn.", the "not found" text) and read well in place.
   The line stays in the log until the view is reloaded. Better words are open.
2. **A session that is not open** (it closed between the confirm and the call) is still refused with "This session
   is not open. Open it again, then try once more." The view is reloaded as before (`2026-12-03-sdk-history-deferred.md`
   A3 and B2). Task 4.3 keeps the view only for an open session, so A3's proposal ("keep the refusal until task
   4.3") is now decided either way: keep the refusal, or truncate a closed session through a short resume.
3. **The status line shows "Deleting…" or "Replacing the message…" during the cut**, as before. It is reset by
   `setBusy(false)` (`showQueueStatus`). An edit goes straight on to its prompt, whose status replaces it.

## C. Small behaviour

1. **Decisions the design does not state** (added to design section 7 where they are the contract):
   - A refusal answers `{ refused }` only while the session is open with `nativeHistory`. A refusal of ACP, and any
     error after which the handle has ended, are thrown as before, and the window reloads.
   - The span the cut removes is taken before the call (`cutSpan`). Invoke answers can overtake the updates sent
     before them, so nothing that arrives during the cut is removed: a late plan, a line, a notice.
   - A card still waiting for an answer (`openCards`) is never cut. Main still waits for it.
   - A view without the message named (`cutStart` answers -1) is closed and reloaded after the cut.
   - An edit in place sends its text as a plain prompt, as the reload path does. The replaced message's notes go
     first. Relay messages wait until the prompt has started.
   - The follow-up (a task waiting to be continued) is dropped, as `reopenView` drops it with
     `keepFollowUp: false`.
2. **`cutSpan` sets `planEl` to null before the call, also when the cut is then refused** (app.js ~1326). A plan
   update after a refusal then opens a new plan block instead of updating the one shown. It only looks different;
   the rows are right.
   - Proposal: keep the old `planEl` and put it back on a refusal.
3. **A delegated child started in a cut turn stays** in the sidebar and its link stays, as after a reload. The
   child's session is not touched.
4. **The keeper waits for the next turn after a cut** (`keeper.activity`). The cut history's prompt cache is not
   kept warm until then. That is right for a cut that removed the last turns; a ping on the cut prefix would cost a
   request for a cache the next prompt rebuilds anyway.
5. **A prompt sent while `history.truncate` is under way now runs on the cut session**
   (`2026-12-03-sdk-history-deferred.md` C8). Before, the close that followed rejected it. No path of the app sends
   one: the window holds its queue while `historyOp` is set, and the keeper sees `historyBusy`. C8's proposal (a
   `#cutting` flag that the send chain waits on) still stands for the day one appears.
6. **The turn marks count on from the last message kept** (`ViewCut.turnAfterCut`). A late reply of an earlier
   turn, after the last message kept, does not count as that message's reply. That matches `markTurn`. A turn
   whose reply was cut gets the fork and delete actions on its next reply.

## D. Tests and housekeeping

1. **Additions to the double: none.**
   - The double does not cut its to-do rows. The test overrides `plan.readSqlTodos` through `spyRpc`.
   - After a cut the double counts the prompts again, so a scenario's answer id can repeat (`"a" + n`). The test's
     scenario puts the text in the id. A real runtime never gives an id twice.
   - If 3.31's UI check needs distinct ids, the double could number its answers from the stored count. That is an
     additive change.
2. **Main's handlers have no unit test.** Main cannot be loaded without Electron. `main-sdk-backend.test.mjs` reads
   the text of `sessions:truncate`, `truncateOpen` and `followCut`, and the renderer's flows. The order in
   `followCut` matters: `usage.forget` before `refresh`, or the last turn's live figures stay.
3. **`ViewCut.cutStart`'s `afterReply` is not used by a cut today.** A fork names it, and a fork cuts nothing.
   `cutStart` keeps it so that the target's three positions all have a meaning, and the tests cover it.
4. **The whole suite ran once on this machine at the end:** 2127 tests: 2100 passed, 20 skipped, 7 failed. The 7
   are the known symlink EPERM tests (`file-access`, `history`), which need Developer Mode.
5. **Not verified:**
   - a real runtime (A2);
   - a window (A1);
   - a second window or the relay sending during a cut (C5);
   - packaged Electron (as for the whole migration, `sdk-migration-open-gaps`).
