# The SDK backend, third wave, history and consumers (tasks 3.22 to 3.28): deferred findings

Branch `feat/sdk-history`, on `feat/sdk-backend` (93aa79e). It adds fork, truncate, delete and the cut count on the
SDK path (design section 7), and checks that the delegated children, the reply fallback and the changes browser work
on what the SDK backend gives them.

Code:
- `electron/backend/sdk-backend.mjs`:
  - `SdkSession.truncate` (with `#refuseCut`) and the `nativeHistory` capability;
  - `readStored`, `cutOf` and `listEntry`;
  - the backend's `countFrom`, `fork` and `delete`, and `onHistoryLease`;
  - the new dependency `cutRetryMs`;
  - `unbuilt` is removed.
- `electron/main.mjs`:
  - `attach` keeps `entry.title`;
  - `sessions:fork`, `sessions:countFrom`, `sessions:truncate` with `truncateOpen`, and `sessions:delete` (with
    `settledOrAfter` and `DELETE_CANCEL_WAIT_MS`);
  - `cancelTurn` returns the handle's cancel; `keeperFacts` reads `historyBusy`; `historyOp` re-plans the keeper.
- `electron/renderer/app.js`: the truncate confirm text.

Tasks 3.26 to 3.28 needed no code change. Waves A and B had already built what they use.

Tests ran on the fake SDK and the scripted runtime through the real `createCopilotRuntime`:
- `electron/test/sdk-backend-history.test.mjs`: 16 tests.
- `electron/test/sdk-backend-consumers.test.mjs`: 4 tests.
- `sdk-backend-orders.test.mjs`: 4 new tests on the hand-made fake, and 3 more from the fix round.
- `main-sdk-backend.test.mjs`: three checks that read main's text, and 2 more from the fix round.

The whole suite ran once at the end on this machine:
- Before the review: 2052 tests: 2026 passed, 19 skipped, 7 failed.
- After the fix round: 2057 tests: 2031 passed, 19 skipped, 7 failed.
- All 7 failures are the known symlink EPERM tests of `file-access.test.mjs` (5) and `history.test.mjs` (2).

Reviewed 2026-12-03 (Opus 5.5, high). The fix round fixed:
- **A delete during a turn never sent `abort()`.** `sessions:delete` cancelled and closed at once, and the handle's
  cancel gate stops at a closed handle before `queue.clear` and `abort`. Design 7 asks for the cancel first. (The
  review took `disconnect()`, `session.detach`, to leave the turn running; a probe run measured the opposite, design
  4.6: a disconnect during a turn ends it at once. So the turn did not go on, but the cancel the design asks for was
  never sent, and `queue.clear` never ran for prompts queued in the runtime.) On a handle with
  `nativeHistory` main now waits for the cancel, at most `DELETE_CANCEL_WAIT_MS` (10 s, longer than the handle's own
  5 s wait for a send under way). This was A2 of this file.
- **A delete, fork or count of a session that is not open ran on the Settings command's runtime.** Main closes the
  handle before `backend.delete`, so `onHistoryLease` never saw the session's own command. Main now passes
  `{ command: commandFor(sessionId) }` to `countFrom`, `fork` and `delete`. The backend leases the open handle's
  command, else that one, else the Settings command. Design sections 2, 4.1 and 10 say so now.
- **Truncate did not check again for a turn after reading the history.** A prompt that started during the read
  (the keeper's ping is the realistic one) had `history.truncate` called under it. `SdkSession.truncate` now
  checks a prompt in flight, `busy` and the cancel gate again just before the cut (`#refuseCut`). `keeperFacts`
  counts a session in `historyBusy` as busy, and `historyOp` re-plans the keeper when the session is still open
  afterwards.
- Every new test was checked against its fix undone (seeded faults): 14 seeds, all caught.

What is open:

## A. Worth doing first

1. **Nothing of this wave was seen in a window, and no real runtime ran it.**
   - The brief forbids prompts on the paid quota, and the UI checks cannot run on this machine.
   - Not run: the checks `fork`, `delete`, delete-from-message, edit-message, `child-*`, `link`, `fallback` and
     `changes`.
   - Not seen in a window:
     - the reload after a truncate;
     - the fork opening with its prefill;
     - the delete of an open session during a turn (now with the wait for the cancel).
   - Proposal: task 3.31's checks on the double (`COPILOT_RELAY_SDK_MODULE`). Run at least:
     - delete-from-message and edit-message, which cover truncate and the reload;
     - fork from a prompt and from an answer;
     - the delete of a busy session.

2. **A fork can run at the same time as a delete or a truncate of its source.**
   - Where: `main.mjs` `sessions:fork`, and `historyOp`, which only a truncate takes.
   - Analysis:
     - An ACP fork was synchronous, so nothing could run in between. An SDK fork reads and forks over the
       runtime.
     - A truncate or delete that lands in between makes the runtime refuse the cut point ("Event … not found"), or
       the source is gone. Either way an error is shown and nothing breaks.
     - A delete that finishes after the fork RPC but before main's `holds.copy(…)`, `tiers.copy(…)` and the other
       copies leaves the fork without the source's held replies, tier, prompt and command.
     - The renderer already keeps the two apart for a session open in a view: `deleteRefusal` (`app.js` ~3782,
       used by `deleteOne` ~3792) refuses while `v.historyOp` is set, and `forkFrom` (~1242) releases `historyOp`
       only after the `sessions:fork` IPC has answered. The race needs a fork of a session that is not open in a
       view, which no UI path offers.
   - Proposal: mark a fork in `historyBusy` too, or in a `forking` set that `sessions:delete` refuses on. Then
     `sessions:delete` needs a wording for "a fork is being made". Low priority while no UI path reaches it.

3. **A truncate of a session that is not open is refused on the SDK path.**
   - Where: `main.mjs` `sessions:truncate`: `if (!backend.truncate) throw …`.
   - Analysis:
     - The design puts truncate on the open handle.
     - ACP cut the file of a closed session.
     - The renderer's `deleteFrom` refuses a dead view already, so the refusal is reached only when the session
       closed between the confirm and the call. The renderer then reopens the view and shows the error, so the user
       can try again.
   - Proposal: keep the refusal until task 4.3, which keeps the view open after a truncate. Alternatively, a
     backend-level truncate that resumes the session briefly on the session's own command. That needs the relay and
     prompt options, which only main has.

4. **A session Copilot no longer lists counts as deleted, whatever is left on disk.**
   - Where: `sdk-backend.mjs`, the backend's `delete` (~1178): a `deleteSession` that fails counts as done when
     `listEntry` answers `undefined`.
   - Analysis:
     - "Not listed" is not the same as "the folder is gone". A runtime that removed `workspace.yaml` (so the list
       no longer has the session) and then failed on a locked `events.jsonl` leaves a folder behind, and the
       delete answers `{ leftover: null }`.
     - Main then forgets the session in its own stores, and the sidebar no longer shows it. The folder stays until
       someone removes it by hand. ACP's `deleteSession` reported such a folder as `leftover`.
   - Proposal: after the backend's delete, main checks the session folder (`sessionDir`, as the ACP path did) and
     reports what is still there as `leftover`, so the window's "deleted with problems" line names it. Main
     already logs `res.leftover`.

## B. Window and wording

1. **`electron/README.md` (lines 72 to 85) still describes ACP.** It says the app edits `events.jsonl` and keeps
   `events.jsonl.bak`. The SDK path keeps no backup, and the runtime cuts and copies the history itself.
   Task 7.1 (wording) should rewrite it.
2. **The refusal for a truncate of a session that is not open** reads "This session is not open. Open it again,
   then try once more." The renderer reopens the view anyway, so the line shows in a view that is open again.
   Better words are open.
3. **The confirm still says "Don't use this while the session is open in a terminal Copilot CLI."**
   - On the SDK path the runtime cuts its own history.
   - What another client that holds the session sees is not known. `sessions.checkInUse` could tell before the
     confirm.
4. **The fork's name follows the window's title** (`entry.title`, the last `session_info_update`), as the design
   says. The ACP fork took `name` from `workspace.yaml`.
   - The two differ for a session whose `workspace.yaml` has no `name` (a title from Copilot's summary, if the CLI
     writes no `name` for it). There the fork is now "Fork of <summary>" where ACP gave "Fork of session".

## C. Small behaviour

1. **Decisions the design does not state** (the coordinator adds them to the design):

   Leases (design 4.1 now states the command; the rest is here):
   - A history call on a session that is open in this backend takes a lease of that session's own command. The
     command is kept on the handle as `_command` at `prepare`. Otherwise it takes the lease of the command main
     passes (`{ command }`, from `commandFor`), else of the Settings command. A `command` without its text counts
     as none.
   - The acquire and the calls share one bound, `startTimeoutMs`, with the start's words. A lease that comes late
     is given back.
   - A lost connection is told with `lost()`.

   Reading the stored events:
   - The stored events are read forward in pages of 1000.
   - The read stops when the runtime gives no new cursor, or after 10 000 pages. `completeSnapshot` then refuses
     the read as not read to its end.
   - The second read after `cutRetryMs` (500 ms) applies to `countFrom`, `fork` and `truncate` alike.

   Fork:
   - Arguments: `fork(sessionId, target, { cwd, name, command })`, as section 2 of the design now lists them.
   - The name:
     - main's `entry.title`;
     - else the list entry's `name`, then its `summary`;
     - else "session";
     - cut by `cutName` (100 characters).
   - The cwd: main's `entry.cwd`, else the stored `session.start`'s `context.cwd`, else null. The renderer then
     uses the view's folder.
   - `toEventId` is left out when the cut names no event: the whole history is copied.
   - An answer without a `sessionId` throws.

   Truncate:
   - Refused while a prompt is in flight, while the handle is `busy`, and while a cancel is under way: before the
     history is read and again after it, just before the cut.
   - A read or cut that fails leaves the handle open.
   - Once the `history.truncate` call has been made, the handle closes whether it succeeded or failed.
   - A cut with no event id makes no call and still closes: `{ removedUserMessages: 0, reopen: true }`.

   Main's truncate:
   - For an open SDK session, main skips the `countFrom` pre-check and `closeAndWait`.
   - `truncateOpen` runs `closeEntry` in `finally` when the handle has ended.
   - `pendingForwards.drop` runs only after a cut that succeeded.
   - While it runs the keeper counts the session as busy (`historyBusy` in `keeperFacts`); `historyOp` re-plans
     the keeper afterwards when the session is still open.

   Delete:
   - A `deleteSession` that fails counts as done when Copilot's list no longer has the session (ACP's
     `missingOk`; see A4).
   - A lost connection, or a session that is still listed, throws.
   - The answer is `{ leftover: null, store: {} }`.
   - Main still runs `closeAndWait` and the `sessionDir` check. On the SDK path the close never waits and is
     never `stuck`.
   - Main now also cancels for `handle.busy`: `turnRunning(e) || pendingPermissions`.
   - On a handle with `nativeHistory`, main waits for that cancel before the close, at most 10 s. Meanwhile the
     session stays in `open` (and `deleting` refuses another delete); a cancel that does not settle in time is
     cut off by the close as before. `sessions:cancel` (Stop) still answers at once.
2. **The "list at rest" rule covers only this window's turns.** A cut is refused while this app's handle runs a turn,
   or while it is `busy` with a turn another client started on the same runtime. A session held by another
   process (a terminal Copilot) is not covered: its turn may still be writing. The retry after 500 ms is the only
   guard.
3. **The agent error lists `""`.** `resolveConfig`'s "Valid agents" list on the SDK options includes `""`
   ("Default"), as the model list does (`2026-12-03-sdk-config-deferred.md` B5). The same fix covers both.
4. **The reply fallback still reads the agent's tools from `events.jsonl`,** as the design keeps it.
   - The SDK's `agent.getCurrent()` answers an `AgentInfo` with `tools`. That could replace the file read and
     `fallback:note`'s wait of up to 2 s (`AGENT_EVENT_WAIT_MS`).
   - Not done: the design lists the tool lists among the files the app still reads.
5. **The handle field `_command` is internal,** as `_attach` and `_event` are. Task 3.33, which removes the ACP
   backend, can make it a private field passed to the constructor.
6. **The time limits of the history calls end the wait, not the work.**
   - Where: `sdk-backend.mjs` `onHistoryLease` (~1074), `readStored` (~912), `SdkSession.truncate` (~829).
   - Analysis:
     - A `sessions.fork` that answers after the 60 s bound still creates the fork in the runtime. Main never got its
       id, so it copies none of its stores (held replies, tier, prompt, command), and the window never opens it:
       an orphan fork that shows up in the list at the next refresh.
     - `readStored` keeps paging after the bound, on a lease that `onHistoryLease` has given back already: up to
       `PAGES_MAX` (10 000) pages nobody reads.
     - A truncate that times out on `history.truncate` closes the handle, while the call may still land in the
       runtime. The reload then shows the history cut or not, which the design accepts for a failed call.
   - Proposal: pass an "expired" flag (or an `AbortSignal`) into `work`, so that `readStored` stops paging and
     `fork` names a late fork in a log line (or deletes it). The truncate case needs nothing more.
7. **A close (not a delete) during a turn: no cancel first.**
   - Where: `main.mjs` `sessions:close` (it cancels only a keeper turn, `e?.keeping`, without waiting), and
     `SdkSession.close`.
   - Measured (design 4.6, the probe's spec10 run): a disconnect during a turn ends the turn at once,
     `assistant.turn_end` and `session.shutdown` are stored within milliseconds and the streamed text is not; so a
     close needs no `abort()` first. The SDK's description of `session.detach` ("can still be resumed later") is
     about the session, not the turn.
   - Open: prompts queued in the runtime (a mid-turn send's `enqueue`) at the close were not measured; whether they
     run on a later resume. Proposal: one probe run; if they survive, the close sends `queue.clear` first.
8. **The handle does not hold a prompt while `history.truncate` is under way.**
   - Where: `SdkSession.truncate` and `prompt`.
   - Analysis: after the second check the cut goes out at once, so nothing sneaks in before it. A prompt sent while
     the call is under way goes out after it and is rejected by the close that follows, while the runtime may
     already have taken it. No path of the app sends one: the window holds its queue while `historyOp` is set, and
     the keeper now sees `historyBusy`.
   - Proposal: none until a path that can send appears. Then a `#cutting` flag that the send chain waits on.

## D. Tests and housekeeping

1. **Additions to the double: none.** The scripted runtime already had `sessions.fork`,
   `sessions.readPersistedEvents`, `session.history.truncate` and `session.delete`.
   - The hand-made fake of `sdk-backend-orders.test.mjs` got:
     - `sessions.readPersistedEvents`, `sessions.fork` and `client.deleteSession`;
     - the session's `history.truncate`;
     - a stored list `STORED`.
   - Each was added next to the entries of its kind.
2. **Main's handlers have no unit test.** Main cannot be loaded without Electron, so `main-sdk-backend.test.mjs`
   reads its text. These behaviours are checked only that way:
   - the clean-up after a truncate whose call failed;
   - the cancel of a busy session before a delete, and the bounded wait for it on an SDK handle;
   - the fork's `{ cwd, name }`, and the `{ command }` of fork, delete and countFrom;
   - `historyBusy` in `keeperFacts`, and the keeper's re-plan after `historyOp`.
   - The orders test "a delete during a turn, in main's order" plays main's order on the fake; it is not main's
     code.
3. **Not verified on a real runtime:**
   - `readPersistedEvents` over more than one page: the real cursor's format (the double's is an index), and a
     `cursorStatus` of `expired` or anything else other than `ok`.
   - What the runtime does on `session.delete` while a turn runs (a detach ends it: design 4.6, measured). The fix
     waits for the cancel first, but a cancel that does not land within 10 s still ends in a detach and a delete.
   - A delete during a keeper compaction: cancel, close, then `deleteSession` while `history.compact` may still run
     in the runtime (the compaction runs alongside turns, see the commands backlog A2).
   - A delete from another runtime process: a session open in a runtime of another command, or in a terminal
     Copilot.
   - Whether a fork named by `sessions.fork({ name })` keeps that name after its first prompt, or gets Copilot's
     title. ACP set `user_named: true`.
   - Whether `history.truncate` ever answers `checkpointCleanupFailed`.
   - `subagent.selected` with `agentName` equal to the agent option's value (`agent.list`'s `name`).
     - The fixture `agent-discovered` (a probe run) shows such an event stored at the root with
       `agentName: "probe-reviewer"` and `tools: ["*"]`, and without `__copilotSelectedAgentDefinitionId`.
     - That the event is written after `agent.select` was not measured.
   - The tracker's permission path with a real `write` request whose `fileEdits` name several files.
4. **The relay link flow (`link`) was not tested on the SDK path.** It does not depend on the backend apart from
   the permission route of the relay's own tools, which `permission-route.mjs` and wave A's tests cover.
5. **Gaps the review's seeded faults found in the tests.**
   - No test catches dropping the `res.sessionId` check in `fork` (~1169): the double and the fake always answer
     one. Proposal: an orders test whose `sessions.fork` answers `{}`.
   - The first closed-handle check of `truncate` (now the first `#refuseCut()`) is redundant for the result: on a
     closed handle the read runs and the second check throws the same "closed" error. No test can tell them apart,
     except one that counts the reads.
   - `sdk-backend-consumers.test.mjs` (line 72) asserts `Valid agents: "" (default), limited, open.`, which writes
     the C3 quirk into the test. The fix of C3 must change that line.

## Re-review of the fix round (Opus 5.5, high, 2026-12-04)

All three fixes held, 18 seeded faults were caught, nothing had to be fixed before the merge. The wording that a
detach leaves the turn running was corrected in `main.mjs` (`sessions:delete`) and design section 7 as well. The
re-review ran a delete during a mid-turn interrupt that never answers (`send one`, `send two`, `interrupt`, `clear`,
`abort`, `disconnect`, `deleteSession`: the interrupt given up after `cancelWaitMs`) and during a command's invoke
(`clear`, `abort`, `disconnect`, `deleteSession`; a late `agent-prompt` sends nothing). Open:

1. **`#refuseCut` does not see a command's `commands.invoke` or a keeper `history.compact` under way** (`SdkSession`,
   `sdk-backend.mjs` ~987 on `feat/sdk-backend`). Both wait in `#waits` and make no turn token; in a scratch test a
   truncate that read the history while one of them ran still called `history.truncate`. Main covers both today:
   `refuseWhilePrompting` sees `entry.prompting` before `historyOp`; the keeper is busy during the read
   (`historyBusy`) and `fire`, `act` and `keeperRun` run with no await in between; the window holds its queue while
   `historyOp` is set. Defence in depth only. Proposal: add `this.#waits.size > 0` to `#refuseCut`, and name
   commands and compactions in C1 ("Truncate") and C8.
2. **`onHistoryLease` has no fallback when the session's own command cannot start** (~1204). A session whose stored
   command points to a CLI that was uninstalled or moved can no longer be deleted or forked ("Could not start …")
   until the user edits its command; before the round the Settings runtime deleted it, and ACP's delete needed no
   runtime at all. Proposal: on a start failure (not a lost connection), `delete` retries on `settingsCommand()`.
3. The line references in A4 and C6 (~1178, ~1074, ~912, ~829) are those of `feat/sdk-history`; on `feat/sdk-backend`
   they are about 130 lines further down (`onHistoryLease` at ~1204).
