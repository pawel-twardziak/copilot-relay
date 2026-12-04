# A session before its first turn on the SDK path: deferred findings

Branch `feat/sdk-turnless`, on `feat/sdk-backend` (ac4f39a). Owner's decisions of 2026-12-04, built here (design
section 4.6, `2026-12-03-sdk-live-smoke-deferred.md` A1 proposals 2 and 3, D3):

1. The close of a session that has had no turn deletes it, folder included.
2. A session without a turn that must be opened again (the Context select or a command change before the first
   prompt) is created again with the same id (`createSession({ sessionId, ... })`) on the runtime of the command it
   is opened with, with the open's options; the window keeps its id and its view.

Reviewed on 2026-12-04 (Opus 5.5, high reasoning effort): 20 of 20 seeded faults caught. The fix round of that
review (this file's state):
- **The recreate asks Copilot first** (the review's must-fix). A remembered id could become stored before its open:
  a first `send()` the runtime took while the connection dropped, or one Stop gave up on before its late
  `user.message`; the create with its id would then have replaced that history. `recreate()` now reads
  `client.rpc.sessions.readPersistedEvents({ sessionId, max: 1 })` on the open's lease, within the open's bound
  (`storedNow`, sdk-backend.mjs ~1163): an answer means stored (the id is forgotten, the session resumed); the
  measured words for that id (`NO_JOURNAL_TEXT` ~1156) create it; any other failure fails the open ("Copilot did not
  say whether it has kept this session, so it was not opened: ..."), creates nothing and keeps the id.
- **Maybe stored.** A `send()` that went out and was not answered (given up on, or failed) sets `#maybeStored`
  (`#link` ~559, ~571): the close neither deletes nor remembers the session, an end of the runtime does not remember
  it, its next open is a resume (`#turnless()` ~1086).
- **Delegated children** (owner's decision 1): main's `createChild` discard path (main.mjs ~1228) closes the child,
  then deletes it through `deleteDiscarded` (~1197: `backend.delete(id, { command })`,
  10 s, logged, never thrown), only when the SDK handle's `hadTurn` (sdk-backend.mjs ~274) is `false` after the
  close (~1240): a child the user typed into during the registration wait keeps that work. `hadTurn` is the facts
  of the stored rule without the name at the create (a root `user.message`, a `send()` answered, under way or maybe
  stored, a resume). ACP's handle has no `hadTurn`, so an ACP child is never deleted there (kept, as before).
  Seeded: 10 of 10 faults in the getter and the condition caught.
- The double answers the measured words also for a deleted session and an id it never had; the hand-made fake
  (`sdk-backend-orders.test.mjs`) answers them for a session before its first turn and a deleted one.
- Seeded faults of the fix round: 20 of 20 caught (a script in the session's scratchpad, not kept: the check
  skipped, taking any failure or another id's words as "nothing stored", unbounded (caught by the test's timeout)
  or run before the delete wait; the id kept or forgotten wrongly; the lost connection not told; the lease kept or
  doubled; each of the three maybe-stored lines; the double's old answer; the discard without the delete, deleting
  while an ACP process lingers, deleting before the close, without the wait, unbounded, or on the Settings command).
- The live test (`COPILOT_LIVE_TEST=1`) passes with the check on the recreate path (the open of the deleted session:
  the check and the create in 78 ms) and now pins the words for a session without a turn and a deleted one; 11.2 s,
  `session-state` 14 folders before and after.

What the branch does, in short:
- `electron/backend/sdk-backend.mjs`, `SdkSession`: `#stored` (stored when opened by a resume, created with a name,
  from the first root `user.message` ~227, from a `send()` the runtime answered, or while a `send()` is under way),
  `#maybeStored` (above), `#carry` (the name `rename()` set, the selects `setConfigOption()` set and Copilot
  applied, in the order of their last change), `close()` (~1070: disconnect, then `shared.dropTurnless` ~1254 on
  the same lease within `closeWaitMs`, logged, never thrown, then the release), `#ended` (~1108: a turnless end is
  remembered, nothing deleted), `_quit()` (~1119: a turnless handle is closed as by `close()`), `#setCarried()`
  (~417: the recreated handle's `start()` sets the selects again, then the name by `name.set`).
- The backend: `shared.turnless` (id -> carry and the close's delete), `recreate()` (~1357), `resume()` (~1393),
  `openSession` (~1470: a remembered id goes to the recreate, any other is resumed), `delete()` (~1511: forgets the
  id), `stopAll()` (~1529: waits for the turnless closes within `closeWaitMs` before the runtimes stop),
  `createSession` (~1455: a named create is stored).
- `electron/main.mjs`, `killAll()` (~2280): the handles are closed first, the runtimes stop after
  `backend.stopAll()`; `will-quit` waits for both as before. `createChild`'s discard (above). No other change in
  main: its stores stay at a turnless close, because the reopen reads them.
- The double (`fixtures/sdk/scripted-runtime.mjs`) learned the measured behaviour (header of the file).
- The live test checks the close's delete and the recreate (now through the check), and pins Copilot's own
  behaviour on a session made on the runtime directly.

Measured before the build (free calls, CLI 1.0.119, SDK 2.0.1, Copilot Pro, Windows 11 ARM64; folder count of
`session-state` the same before and after every run):
- A create with the id of a session just deleted works and keeps the id; so does one over a folder that stayed
  after a disconnect, and one with the id of a session open on the same client (no refusal).
- A session without a turn is not listed while open or after the disconnect; `readPersistedEvents` fails with
  "Persisted event journal is unavailable for session <id>"; its resume with "Failed to load session events: Session
  not found: <id>"; the folder stays until `deleteSession`. A recreated one behaves the same.
- A session named at create is not listed while open, is listed after its disconnect and resumes.
- A create with the id of a stored session replaces it: afterwards its stored events were `session.start`,
  `session.shutdown`, `session.resume` only, the name kept, still listed. So the backend recreates only ids it
  closed itself, and since the fix round only after the check.

Measured in the fix round (a free probe, same machine and versions, 15 folders before and after):
`readPersistedEvents({ sessionId, max: 1 })` fails with "Request sessions.readPersistedEvents failed with message:
Persisted event journal is unavailable for session <id>" for an id Copilot never had, a session without a turn
(open, disconnected, deleted), a session named at its create while it is open, and one deleted after it was
stored; a session named at its create answers after its disconnect (`session.start`, `hasMore: true`,
`cursorStatus: "ok"`).

## A. Worth doing first

1. **A session without a turn of an earlier run cannot be opened.**
   - Where: `sdk-backend.mjs`, `openSession` (~1470): the memory of turnless closes (`shared.turnless`) lives for one
     run. A session whose delete did not land (a delete that failed or took longer than `closeWaitMs` at the close
     or at quit, an app that was killed or crashed, a runtime that ended) keeps its folder, is not listed, and an
     open of it is a resume, which Copilot refuses with its raw words (live-smoke B1).
   - Analysis: such a session reaches the window only through a view the renderer restores or a reopen that started
     before the restart. The sidebar does not show it (Copilot does not list it). The folder stays in Copilot's home.
   - Proposal: on a resume refused with "Session not found", the backend runs the recreate's check (`storedNow`:
     the measured words mean Copilot has nothing of it, so a create cannot replace a history), then recreates it as
     in section 4.6 with main's stored options. Or it deletes the folder and words the failure ("This session was
     closed before its first prompt; Copilot did not keep it."). Owner's choice. Either needs a test on the double.

2. **A maybe-stored session that Copilot did not store fails at its open (the old A1 behaviour, for a rare case).**
   - Where: `#link` (~559, ~571), `#turnless()` (~1086). A first `send()` that Stop gave up on, or that failed
     (a lost connection included), makes the session maybe stored: its close keeps it, nothing remembers it, its
     next open is a resume.
   - Analysis: when the runtime never took that message, Copilot has nothing of the session, and the resume fails
     with "Failed to load session events: Session not found: <id>", as for any session without a turn before this
     branch; its folder stays. Rare: the first send of a session must fail or hang for longer than Stop's wait
     (5 s). Chosen over deleting it, which could remove a session that Copilot is storing.
   - Proposal: the same as A1 (a refused resume runs the check and recreates). Until then the user starts a new
     session.

3. **Main's rows of a turnless session closed for good stay.**
   - Where: `main.mjs`, the stores keyed by session id that `sessions:delete` cleans (`tiers`, `prompts`,
     `commands`, `records`, `holds`, `keeperOptOut`, ...). A close leaves them, on purpose: the reopen of a restart
     reads them (decision of this branch). A delegated child that `createChild` discards and deletes (~1228) leaves
     its rows too (`tiers`, `prompts`, `commands` set at its create).
   - Analysis: when the view of a turnless session is closed for good (not a restart), the session is gone from
     Copilot, and these rows are left until main's own clean-up, if any reads them. Harmless today (nothing shows a
     session from them), but they grow.
   - Proposal: `close()` answers whether it deleted the session (`{ deleted: true }`); main's close of a view for
     good (not `saveAndReopen`) then forgets the rows as `sessions:delete` does, and so does `deleteDiscarded`.
     Needs a look at which main paths close for good.

4. **What stores a session is partly a guess.**
   - Where: `SdkSession` `_event` (~227), `#link` (~542), `#turnless()` (~1086).
   - Measured: a root `user.message` (a turn) stores it; a name at create stores it at the disconnect; `name.set`
     does not (the live test's rename, then the refused open of earlier runs).
   - Not measured: a slash command that is not an `agent-prompt` (`/usage`, `/compact` on a new session), other
     non-skill commands, a model switch, an agent select, a `session.error` before any `user.message`. The handle
     counts a `send()` the runtime answered, or one still under way at the close, as stored, and one not answered
     as maybe stored (so it never deletes a session that is being stored); a command without a `user.message` does
     not count.
   - Effect when the guess is wrong: a session Copilot stored but the handle thinks turnless is deleted at its close
     (it would have nothing in it but a command's output); its recreate is now safe (the check resumes a stored
     one). A session the handle thinks stored that Copilot did not store keeps its folder (A1 of the live-smoke
     backlog, for that edge).
   - Proposal: measure with the paid turn test of live-smoke A2: `/usage` and `/compact` on a new session, a model
     switch, an agent select, then list, resume.

5. **The carried selects are verified live only for the mode.**
   - Where: `#setCarried()` (~417) and `setConfigOption` (the carry after an applied set).
   - The live test carries the mode and the name (the brief: no model, effort or permission set). The model, effort,
     agent and permissions are set again through the same `setConfigOption` path, tested on the double and the fake
     only. An effort is refused while the model is not known (section 6), so it is carried only after a model the
     user chose; the order of the last change keeps that. A permissions set may write Copilot's settings
     (live-smoke D1): carrying it repeats what the user did.
   - Proposal: check model, effort and agent carry in the turn test (A2 of live-smoke), or in one free run if a model
     switch is accepted as free by the owner.

## B. Window and wording

1. **Not seen in a window** (the UI checks of task 3.31 cannot run on this machine): the Context select and a
   command change of a new session before its first prompt (the view after the recreate: "No messages yet.", the
   title from the carried name, the header's selects); the notice of a carried select Copilot refuses ("Copilot did
   not set Model to M-B again after the restart: ..."); the recreate's refusal ("Copilot did not say whether it has
   kept this session, so it was not opened: ..."); a discarded delegated child (the card's answer now waits for the
   close and the delete, C5); live-smoke B2 (the sidebar row of a session without a turn, and after a refresh).
2. **"again after the restart"** in that notice fits the restart paths (tier, command). The recreate also runs for a
   view the renderer reopens in the same run for another reason; the wording was not checked there.
3. **A delete that failed at the close is only a log line** (`[sdk] could not delete the session ...`). The folder
   stays; nothing tells the user. Left so because the recreate goes over it in the same run; for a later run see A1.
   The same for a discarded child (`[delegation] could not delete the discarded session ...`).
4. **A close's delete that hangs makes the next open fail with the start-timeout text** ("Copilot did not answer
   within 60 seconds."), which does not say that the delete is what did not answer (`recreate` ~1357, C2).
   Proposal: a text of its own ("Copilot did not finish deleting this session's empty copy; try again.").

## C. Small behaviour

1. **Quit can take up to `closeWaitMs` (2 s) longer** when a turnless delete does not answer (`stopAll` ~1529). With
   several turnless sessions the deletes run side by side under one bound. After it the runtimes are stopped and a
   delete still under way may not land (A1).
2. **The recreate waits for the close's delete** within the start timeout (60 s): an open right after a close whose
   delete hangs waits that long and then fails, with the id still remembered (wording: B4). Not seen live (deletes
   took 6 to 35 ms).
3. **A turnless `close()` can take up to 2 x `closeWaitMs` (4 s)**: the disconnect's bound, then the delete's
   (`close()` ~1070, `dropTurnless` ~1254). `sessions:close`, the tier restart and the prompt-change restart await
   it (C1 covers only quit). `stopAll` (~1531) waits only `closeWaitMs` from its own start, so a slow disconnect
   followed by the delete can be cut by `runtime.stopAll()`: the session's folder stays (harmless; A1 for its open).
4. **The id is remembered only after the disconnect** (`dropTurnless` ~1264 runs after the disconnect's bound): an
   open of the id in that window takes the resume path and fails "Session not found". Main awaits the close on every
   restart path, so it cannot happen today. Proposal: remember the id, with a pending delete, before the
   disconnect; the recreate already waits for that delete.
5. **A discarded delegated child** (`createChild` ~1228): the discard now waits for the close (SDK: the
   disconnect's bound, 2 s: a named child is stored, so its close deletes nothing; ACP: as before this branch, no
   wait for the process) and for the delete (at most 10 s, then it goes on in the background) before the card gets
   its answer. Only the entry `createChild` made is deleted: a restart during the registration wait (a new tier or
   command) reopens the session under the same id as a resume, which the user may work in; that entry, or a
   session still opening, is closed but never deleted (fixed after the re-review, which found the stale handle). A child the user typed into during the relay registration wait (at most 10 s after `delegation:created`)
   has a turn and is kept: the delete runs only when the handle's `hadTurn` is `false` after the close (a send the
   close cut off counts, as maybe stored). Such a kept child is closed all the same, as before this branch, and its
   parent is told it was not created. Limits: `hadTurn` knows only what this handle saw (a turn another client ran
   on the child before any event reached it would not count; the child is minutes old at most, so not looked at);
   a slash command without a `user.message` is no turn here either (A4). An ACP child is never deleted (no
   `hadTurn` on its handle; C8). The main side is checked from main's text only (no Electron run).
6. **Two opens of the same remembered id at once:** the first claims the id, the second goes to the resume and fails
   as before. Main's map of open sessions and its "already open" answer make this unlikely; not tested.
7. **`delete()` forgets the id before the runtime answers**, so a delete that fails for a lost connection still
   leaves the id forgotten: a later open is a resume that fails.
8. **The ACP path is unchanged**, but main's `killAll()` order changed for both builds: the shared runtime (the quota
   query's CLI) now stops after `backend.stopAll()`; for ACP that call settles at once. ACP's discarded child is
   closed as before this branch (no wait for its process: it is never deleted, so nothing needs it gone) and kept:
   its handle has no
   `hadTurn`, and the conservative choice was to skip ACP's delete altogether rather than track prompts in main. The
   ACP backend goes with task 3.33.
9. **The broker's own sessions** (`src/sdk-agent.mjs`) keep the old behaviour: a session closed before its first
   turn keeps its folder. They do not use this backend; changing them was out of scope.

## D. Tests and housekeeping

1. **Tests changed because they relied on the double's old behaviour** (a session stored and listed from its
   create):
   - `scripted-runtime.test.mjs`: "a session is created with scripted- ..." (`events.jsonl` now after the first
     turn), "config options: ..." (a turn before the history file is read; it also checks that nothing is stored
     before), "a resume that fails forgets its session ..." (a turn first: a session without one has nothing to
     resume).
   - `sdk-backend-consumers.test.mjs`: "the reply fallback reads the agent's relay tools from events.jsonl ..." (a
     prompt before the agent set: the file exists from the first turn on). See D5.
   - `sdk-backend.test.mjs`: "listSessions: ..." (the named child is listed after its close, as measured; the count
     is asserted).
   - `sdk-backend-orders.test.mjs` (the hand-made fake): "stopAll releases every handle's lease, without a
     disconnect" (its sessions get a root `user.message`), "a session with its own command, closed, ..." (given a
     `user.message`, so it is the stored session the test means). "a delete during a turn, in main's order ..." is
     back to one `deleteSession` since the fix round (the given-up send leaves the session maybe stored). The fake's
     `createSession` takes `options.sessionId`, its session records its rpc calls and has `mode.set`,
     `agent.select`/`deselect`, `permissions.setMode`; since the fix round its `readPersistedEvents` answers the
     measured words for a session before its first turn (a root `user.message`, a `send()` it answered, or a
     disconnect after a name at create stores it) and for a deleted one, and logs every read.
2. **The double's guesses:** a create with a given id and no name over a session named by `name.set` keeps the name
   and stores at the disconnect (measured only for a name given at create); `sessions.fork` of a session without a
   turn is refused with the `readPersistedEvents` words (not run); what happens to a session that is open when a
   create takes its id (the double stops it; the real runtime was not looked at beyond "not refused").
3. **What the real runtime's folder holds before the first turn: measured by the re-review** (CLI 1.0.119, a free
   probe): no `events.jsonl` before the first turn, open or disconnected, nor for a named session while it is open;
   the folder holds `.workspace-fork.lock`, `checkpoints/`, `files/`, `research/`, `workspace.yaml`, plus
   `inuse.<pid>.hold`/`.lock` while open. "Persisted event journal is unavailable" matched "no `events.jsonl` on
   disk" in every case, also for a stored session open in a second runtime of the same command (it answered). So the
   reply fallback's read of `events.jsonl` for an agent's tools (`fallback.mjs`, `relayToolsAfterSet`) finds nothing
   for a delegated child with a custom agent before its first turn: D5's concern is real (it was so before this
   branch too).
4. **Not verified by the review or the fix round:** real-runtime timing of the lost-connection and Stop races (the
   maybe-stored rule is tested on the fake only); whether `/compact`, other non-skill slash commands, a model switch
   or an agent select store a session (A4); whether `events.jsonl` exists before the first turn (D3); the Electron
   app itself (`killAll`, `will-quit`, a quit with a live turnless session, the renderer's reopen, a discarded
   child: checked from main's text and on the backend only); the packaged app; macOS and Linux; a runtime exit of
   a turnless session live.
5. **The reply-fallback test no longer runs in main's order.** `sdk-backend-consumers.test.mjs` "the reply fallback
   reads the agent's relay tools ..." now sends a prompt before the agent set; main's `createChild` sets the agent
   before the task prompt. If D3's guess is right (no `events.jsonl` before the first turn), a child with a limited
   custom agent gets `both()` tools (`relay-tools.mjs` ~64) and its first prompt waits 2 s in
   `relayToolsAfterSet` (`fallback.mjs` ~48). Not a regression of this branch, but the test edit hides it.
   Proposal: a test on the double in main's order (agent set, then the first prompt) that pins today's outcome,
   linked to D3 and live-smoke A1.

## Re-review of the fix round (Opus 5.5, high, 2026-12-04)

The recreate's check held: a second free probe with two runtimes of the same command found a stored session
answering `readPersistedEvents` from both runtimes (disconnected, resumed on one, resumed on both), and "unavailable"
exactly when no `events.jsonl` is on disk; an I/O failure has its own text ("Failed to read persisted event journal
for session <id> (<kind>): <detail>", from `runtime.node`'s `event_persistence.rs`), so a locked journal fails the
open closed. The runtime's texts are Rust strings, not localised. 11 seeded faults of the re-review caught. Fixed
after it:
- The discard read `hadTurn` from the handle `createChild` made but closed whatever `closeEntry` found under the id:
  a restart during the registration wait (a new tier or command) reopens the session as a resume, and the discard
  would then have deleted the session the user works in. Now only the entry `createChild` made, while no open of
  that id is under way, is deleted (`own` in the discard; main's text test pins it, and fails without it).
- `closeEntry(…, { wait: true })` in the discard guarded no delete (the SDK close ignores it, ACP never deletes) and
  only slowed ACP's card by up to about 8 s: dropped.
- The live test now also pins the other side of the check: a session named at its create, disconnected, answers
  `readPersistedEvents` (stored) and is deleted again; free.

Open:
1. During `deleteDiscarded` (up to 10 s) `deleting` is not set and the child's view stays until
   `delegation:closed`; a reopen from the view in that time could race the delete. The child has no turn, so little
   is at risk. Proposal: set the renderer's `deleting` state for the child before the delete, or send
   `delegation:closed` first.
