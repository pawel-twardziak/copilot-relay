# Truncate without reloading the view (task 4.3): deferred findings

Branch `feat/sdk-truncate-in-place`, on `feat/sdk-backend` (b5bbb73). On the SDK path a delete from a message, or a
message edit, cuts the history of the open session and leaves it open. The window removes the cut messages in place
and keeps its scroll position. The ACP path keeps the close and the reload until task 3.33 (design section 7).

Code (line numbers after the review's fix round):
- `electron/backend/sdk-backend.mjs`:
  - `SdkSession.truncate` (~1037) no longer closes after a cut. It answers `{ removedUserMessages, plan }`.
  - `#planAfterCut` (~1066) reads the to-do rows once, bounded by `configReadMs`, and makes them the last list
    shown (`#planShown`).
  - A cut call that failed or did not answer still closes the handle and throws.
  - `#refuseCut` (~1090) also refuses while a sub-agent runs. `#agents` (~137) counts the running sub-agents, and
    `#trackAgents` (~1100) keeps the count from the live events (fix round).
- `electron/main.mjs`:
  - `sessions:truncate` (~1599) answers `{ refused }` for a refusal while the SDK session is open (~1618). It takes
    `opts.requests`, the delegation requests the window cuts (fix round).
  - `truncateOpen` (~1627) answers `{ removedUserMessages, inPlace, plan }`.
  - `followCut` (~1646) resets `contextUsed`, the chain, the meter (forget, refresh) and the keeper (`activity`). It
    also drops the delegation requests of the cut turns (fix round).
- `electron/delegation.mjs`: `PendingRequests.dropIds` (~286), new in the fix round.
- `electron/preload.cjs`: `truncateSession(sessionId, target, opts)` (~40), new in the fix round.
- `electron/renderer/view-cut.js` (new): `cutStart`, `turnAfterCut`, `showPlan`.
- `electron/renderer/app.js`:
  - `deleteFrom` (~1264), `cutSpan` (~1323), `cutRequests` (~1333, fix round), `cutInPlace` (~1343), `sendEdit`
    (~3113);
  - `plan()` keeps `_entries` (~2423).
- `electron/renderer/activity.js`: `forget` (~191). Group ids now come from a counter (`made`), so an id is never
  given twice.
- `electron/renderer/stream-runs.js`: `drop(test)` (~31).
- `electron/renderer/index.html`: loads `view-cut.js`.

Tests, all on this machine:
- `sdk-backend-history.test.mjs` (the scripted runtime): 3 truncate tests changed to the new contract, 1 new (the
  rows after a cut). The scenario's answer ids now carry the text, because the double counts prompts again after a
  cut.
- `sdk-backend-orders.test.mjs` (the hand-made fake): 1 test changed, 4 new (1 from the fix round: the refusal while
  a sub-agent runs).
- `main-sdk-backend.test.mjs`: 2 text checks changed, 5 new. 2 of the new ones come from the fix round: the DOM half
  of the cut, and the delegation requests.
- `delegation-main.test.mjs`: 1 new (`dropIds`, fix round).
- `activity.test.mjs` and `stream-runs.test.mjs`: 1 new each.
- `view-cut.test.mjs`: new, 5 tests.
- Seeded faults: 40 of 40 caught. Each one undid a piece of the new code in turn and ran its tests.
  - First round: S1 to S20, plus S2b. The unbounded read of the rows (S5) shows as a test cancelled by its timeout.
  - Fix round: R16 to R20 (the review's five misses) and F1 to F13 (the sub-agent refusal and the delegation
    requests).
  - The first round's S6 and S11 were run again on the new text.

## A. Worth doing first

1. **Nothing of this task was seen in a window by a test.** No real runtime ran it either. The plan's check ("check
   keeps scroll position") is not done: `scripts/ui-check/*` belongs to task 3.31, which is still under way.
   - Analysis:
     - `cutInPlace` and `cutSpan` work on the DOM. The unit tests cover their pure parts (`view-cut.js`,
       `Activity.forget`, `StreamRuns.drop`) and read the text of `app.js`.
     - The reviewer drove them in a hidden Electron window and saw the scroll position kept in cases A to E.
   - The reviewer's harness is the basis for the UI check (about 60 lines, not in the unit suite):
     - a hidden `BrowserWindow` loads `renderer/index.html` with a stub `api` in place of the preload;
     - it builds a `SessionView` with a long log of marked turns, groups, tools and date lines;
     - it scrolls the log, calls `cutSpan` and `cutInPlace` as `deleteFrom` does, and reads `scrollTop`, the log's
       children and the panel.
   - Proposal: once 3.31 has landed, add a UI check on the double. It deletes a message in the middle of a long
     session. Then it checks four things:
     - the log keeps its scroll position;
     - the later messages are gone;
     - the panel has no entry of a cut group;
     - a new prompt continues the session, and its answer comes from the kept history.
     A second check edits a message in the middle and sends the new text: the view has the messages before it, then
     the new one with its answer. Each check runs once with a scroll position that is not the end, because shrinking
     to the end keeps following (ScrollFollow). A third check cuts a turn with an open delegation card: the card goes,
     a line says so, and the request can no longer be answered.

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
     - What happens to a background agent of a cut turn. `SnapshotRewindData.eventIds` suggests the runtime keeps
       its events. The cut is now refused while one runs (fix round), so this only matters if the refusal is lifted.
   - Most of this can be read without a paid prompt, on a stored multi-turn session (reviewer's proposal):
     1. Read `metadata.contextInfo(...)`, `metadata.getContextHeaviestMessages`, `metadata.recomputeContextTokens`,
        `plan.readSqlTodos`, `config.read`, `metadata.snapshot` and the size of `events.jsonl`.
     2. `history.truncate`, then read everything again.
     3. Disconnect, resume, and read a third time.
     Equal readings after the cut and after the resume prove "in place = reload". The coordinator adds these free
     reads to the paid live turns test, which has a multi-turn session of its own.
   - Proposal for the rest (files, model change): a probe scenario `truncate-state`. A turn writes a to-do list and
     switches the model, then a turn edits a file; a cut before the second turn's message; the same reads, plus
     the file and the `session.snapshot_rewind` event. Then the design states what the window follows.

3. **The changes record keeps the cut turns' changes** (main's changes tracker, per session).
   - Analysis: a reload (ACP, and the SDK before 4.3) kept them too. The tracker records files, not turns, and the
     cut does not revert files as far as anyone knows (A2). So the record is still true of the disk. It is not
     true of the history: the changes browser can list a change whose turn is gone.
   - Proposal: decide after A2. If the runtime reverts files, the tracker drops the entries of the cut turns (by
     their `toolCallId`). Otherwise keep the record and say so in the changes browser's help.

## B. Window and wording

1. **The refusal shows as an error line in the view:** "Could not delete: …" or "Could not replace the message:
   …", with main's friendly text. Before, the view reloaded and showed the same line in the new view. The words
   come from the handle and read well in place: "Wait until Copilot finishes this turn.", "Wait until Copilot's
   sub-agents have finished.", and the "not found" text. The line stays in the log until the view is reloaded.
   Better words are open.
2. **A session that is not open** (it closed between the confirm and the call) is still refused with "This session
   is not open. Open it again, then try once more." The view is reloaded as before (`2026-12-03-sdk-history-deferred.md`
   A3 and B2). Task 4.3 keeps the view only for an open session, so A3's proposal ("keep the refusal until task
   4.3") is now decided either way: keep the refusal, or truncate a closed session through a short resume.
3. **The status line shows "Deleting…" or "Replacing the message…" during the cut**, as before. It is reset by
   `setBusy(false)` (`showQueueStatus`). An edit goes straight on to its prompt, whose status replaces it.
4. **The sub-agent refusal comes after the confirm** (fix round). The window does not know whether a sub-agent runs.
   Its groups turn "quiet" at the end of the turn, so `activity.running()` misses a background agent that works
   without sending anything. The handle refuses, and the confirm has been answered for nothing.
   - Proposal: main sends the handle's count of running sub-agents with the `busy` event. The window then greys out
     the delete and edit actions while it is above zero.
5. **The line for a dropped delegation request:** `The request to create session "<name>" was dropped with the
   deleted messages.` Better words are open.

## C. Small behaviour

1. **Decisions the design does not state** (added to design section 7 where they are the contract):
   - A refusal answers `{ refused }` only while the session is open with `nativeHistory`. A refusal of ACP, and any
     error after which the handle has ended, are thrown as before, and the window reloads.
   - The span the cut removes is taken before the call (`cutSpan`). Invoke answers can overtake the updates sent
     before them, so nothing that arrives during the cut is removed: a late plan, a line, a notice.
   - Cards still waiting for an answer (fix round):
     - Permission, reopen and link cards are never cut. A permission card cannot belong to a cut turn: the cut is
       refused during a turn and while a sub-agent runs.
     - The broker holds reopen and link requests and asks them again at every registration (`attached`), so they
       came back after a reload too.
     - A delegation card of a cut turn goes with its turn. The window names its request in the call, main drops it
       (`PendingRequests.dropIds`) once the cut stands, and a line says so. The parent is not told: the model no
       longer knows it asked.
     - A reload dropped every delegation request of the session. Now only those of the cut turns go, because the
       window can tell them apart by where their cards sit in the log.
   - The cut is refused while a sub-agent runs (fix round). The handle counts live `subagent.started` events without
     their `subagent.completed` or `subagent.failed`. A root `session.idle` clears the count: the runtime sends it
     only when nothing runs in the background (design 3.5). A sub-agent's own `session.idle` does not count.
   - A view without the message named (`cutStart` answers -1) is closed and reloaded after the cut.
   - An edit in place sends its text as a plain prompt, as the reload path does. The replaced message's notes go
     first. Relay messages wait until the prompt has started.
   - The follow-up (a task waiting to be continued) is dropped, as `reopenView` drops it with
     `keepFollowUp: false`.
2. **`cutSpan` sets `planEl` to null before the call, also when the cut is then refused** (app.js ~1328). A plan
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
7. **A read of the to-do rows started before the cut can show the rows from before it** (review; `#readTodos` ~172,
   `#planAfterCut` ~1066).
   - Analysis: `#readTodos` is coalesced and runs on the runtime's `todos` signal. If one is under way when the cut
     starts, it can answer after `#planAfterCut` set `#planShown`, and then shows the rows it read before the cut.
     It needs a delete within milliseconds of a `todos` signal, and a turn sends the signal, so the window is small.
   - Proposal: a sequence number that `#planAfterCut` bumps; a `#readTodos` that began under an older one shows
     nothing.
8. **An empty "Plan" block can appear after the cut** (review). The runtime has no rows, and the kept part of the
   view shows an earlier plan: `showPlan` answers true for `[]`, and `plan([])` draws an empty block. That is what
   a live `plan` update with no rows draws too. A reload would show nothing.
   - Proposal: after a cut, an empty list removes the kept plan block (or hides it) instead of drawing a new one.
9. **A background shell started in a cut turn is not refused.** When it ends, the runtime starts a turn with a
   `system.notification` about a command the model no longer knows (design 3.5, fixture `steering-immediate`). The
   handle tracks no shells.
   - Proposal: refuse the cut between a root `assistant.idle` and the next root `session.idle`. That is "something
     runs in the background" by the runtime's own rule, and it covers sub-agents and shells alike. The risk is an
     idle that never comes, which would block cuts until the next turn ends. Measure that first.
10. **A sub-agent started before an open is not counted.** The replay does not feed `#trackAgents`, so a background
    agent that a resumed session still runs (if the runtime keeps one across a resume, which was not measured) does
    not refuse the cut.
11. **A delegation card answered during the cut** (the window is busy, but its buttons still work) is removed with
    its span. Its "→ Approved" line goes with it. Main took the request before the drop, so the child is created and
    appears in the sidebar. The click has to land within the cut's round trip.

## D. Tests and housekeeping

1. **Additions to the double: none.**
   - The double does not cut its to-do rows. The test overrides `plan.readSqlTodos` through `spyRpc`.
   - After a cut the double counts the prompts again, so a scenario's answer id can repeat (`"a" + n`). The test's
     scenario puts the text in the id. A real runtime never gives an id twice.
   - The double sends no `subagent.*` events, so the sub-agent refusal is tested on the hand-made fake.
   - If 3.31's UI check needs distinct ids or a background agent, the double could number its answers from the
     stored count and gain a background task. Both are additive changes.
2. **Main's handlers and the window's DOM work have no unit test.** Main cannot be loaded without Electron, and the
   unit suite has no DOM. `main-sdk-backend.test.mjs` reads the text of `sessions:truncate`, `truncateOpen`,
   `followCut`, `preload.cjs` and the window's flows (`deleteFrom`, `sendEdit`, `cutSpan`, `cutRequests`,
   `cutInPlace`). The fix round added checks for the date-line clean-up, the recall restore, the tool and group
   maps, `cutSpan`'s plan block and `scheduleRefresh`. These text checks fail when a step is removed. They do not
   show that it works: that is A1's job. The order in `followCut` matters: `usage.forget` before `refresh`, or the
   last turn's live figures stay.
3. **`ViewCut.cutStart`'s `afterReply` is not used by a cut today.** A fork names it, and a fork cuts nothing.
   `cutStart` keeps it so that the target's three positions all have a meaning, and the tests cover it.
4. **The whole suite ran once on this machine at the end of the fix round:** 2131 tests: 2104 passed, 20 skipped,
   7 failed. The 7 are the known symlink EPERM tests (`file-access`, `history`), which need Developer Mode. Before
   the review: 2127 tests, 2100 passed, the same 7 failed.
5. **Not verified:**
   - a real runtime (A2);
   - a window driven by a test of the repository (A1);
   - a second window or the relay sending during a cut (C5);
   - packaged Electron (as for the whole migration, `sdk-migration-open-gaps`).
6. **`feat/sdk-backend` moved on** (e9230c8: tasks 4.2, 4.6, 7.2 and setup in place). This branch was not merged
   with it; the coordinator resolves that at the merge. The line numbers above are this branch's.

## Review (Opus 5.5, high, 2026-12-04)

Nothing must-fix. What the review verified:
- The model's context follows the cut. In the `history` fixture, after the live truncate the next turn answers
  only "ALPHA-1", and `messagesLength` is 6 before and after.
- The old close and reopen was a staging choice (design row 3.24, "until 4.3"), not a need of the runtime.
- The scroll position is kept in cases A to E, driven in a hidden Electron window (A1).
- Group ids stay unique after `Activity.forget`.
- Main's `followCut` resets what a reopen would.
- The ACP path is unchanged.
- Seeded faults: 19 of 24 caught. The five misses were all in the DOM half of the cut: the date-line clean-up, the
  recall restore, `this.tools.delete`, `cutSpan`'s `planEl = null` and `scheduleRefresh()`.

Fixed in the fix round:
1. **Should fix: a background sub-agent of a cut turn came back as a stray group still marked running.** The
   handle's `busy` ignores sub-agent events, so the cut went through. Its later events made a new top-level work
   group and a standalone sub-agent group, and its result could reach the model as the result of a task it no
   longer knew. Now the handle refuses the cut while a sub-agent runs (C1). The window side and shells are B4 and
   C9.
2. **Should fix: the DOM half of the cut was not guarded.** Text checks now fail on each of the five misses (D2).
   The reviewer's hidden-window harness is described in A1 as the UI check's basis. It is not in the unit suite.
3. **Decide and fix: delegation, reopen and link cards from cut turns stayed open.** Delegation requests of the cut
   turns are now dropped, with a line. Reopen and link cards stay, because the broker asks them again after a
   reload too (C1).

Left open from the review: C7 (a read of the rows started before the cut), C8 (an empty plan block), and A2's free
reads.
