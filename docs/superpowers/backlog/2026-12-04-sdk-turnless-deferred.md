# A session before its first turn on the SDK path: deferred findings

Branch `feat/sdk-turnless`, on `feat/sdk-backend` (ac4f39a). Owner's decisions of 2026-12-04, built here (design
section 4.6, `2026-12-03-sdk-live-smoke-deferred.md` A1 proposals 2 and 3, D3):

1. The close of a session that has had no turn deletes it, folder included.
2. A session without a turn that must be opened again (the Context select or a command change before the first
   prompt) is created again with the same id (`createSession({ sessionId, ... })`) on the runtime of the command it
   is opened with, with the open's options; the window keeps its id and its view.

What the branch does, in short:
- `electron/backend/sdk-backend.mjs`, `SdkSession`: `#stored` (stored when opened by a resume, created with a name,
  from the first root `user.message`, from a `send()` the runtime answered, or while a `send()` is under way:
  `#turnless()` ~1066), `#carry` (the name `rename()` set, the selects `setConfigOption()` set and Copilot applied,
  in the order of their last change), `close()` (~1051: disconnect, then `shared.dropTurnless` ~1211 on the same
  lease within `closeWaitMs`, logged, never thrown, then the release), `#ended` (~1088: a turnless end is remembered,
  nothing deleted), `_quit()` (~1099: a turnless handle is closed as by `close()`), `#setCarried()` (~403: the
  recreated handle's `start()` sets the selects again, then the name by `name.set`).
- The backend: `shared.turnless` (id -> carry and the close's delete), `recreate()` (~1309), `openSession` (~1385:
  a remembered id is recreated, any other resumed), `delete()` (~1441: forgets the id), `stopAll()` (~1459: waits
  for the turnless closes within `closeWaitMs` before the runtimes stop), `createSession` (~1374: a named create is
  stored).
- `electron/main.mjs`, `killAll()` (~2252): the handles are closed first, the runtimes stop after
  `backend.stopAll()`; `will-quit` waits for both as before. No other change in main: its stores stay at a turnless
  close, because the reopen reads them.
- The double (`fixtures/sdk/scripted-runtime.mjs`) learned the measured behaviour (header of the file).
- The live test checks the close's delete and the recreate, and pins Copilot's own behaviour on a session made on
  the runtime directly.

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
  closed itself.

## A. Worth doing first

1. **A session without a turn of an earlier run cannot be opened.**
   - Where: `sdk-backend.mjs`, `openSession` (~1385): the memory of turnless closes (`shared.turnless`) lives for one
     run. A session whose delete did not land (a delete that failed or took longer than `closeWaitMs` at the close
     or at quit, an app that was killed or crashed, a runtime that ended) keeps its folder, is not listed, and an
     open of it is a resume, which Copilot refuses with its raw words (live-smoke B1).
   - Analysis: such a session reaches the window only through a view the renderer restores or a reopen that started
     before the restart. The sidebar does not show it (Copilot does not list it). The folder stays in Copilot's home.
   - Proposal: on a resume refused with "Session not found", the backend checks that the session is not listed and
     that `readPersistedEvents` answers "Persisted event journal is unavailable" (a session without a turn, not a
     stored one: a create over a stored id is destructive), then recreates it as in section 4.6 with main's stored
     options. Or it deletes the folder and words the failure ("This session was closed before its first prompt;
     Copilot did not keep it."). Owner's choice. Either needs a test on the double for the check.

2. **Main's rows of a turnless session closed for good stay.**
   - Where: `main.mjs`, the stores keyed by session id that `sessions:delete` cleans (`tiers`, `prompts`,
     `commands`, `records`, `holds`, `keeperOptOut`, ...). A close leaves them, on purpose: the reopen of a restart
     reads them (decision of this branch).
   - Analysis: when the view of a turnless session is closed for good (not a restart), the session is gone from
     Copilot, and these rows are left until main's own clean-up, if any reads them. Harmless today (nothing shows a
     session from them), but they grow.
   - Proposal: `close()` answers whether it deleted the session (`{ deleted: true }`); main's close of a view for
     good (not `saveAndReopen`) then forgets the rows as `sessions:delete` does. Needs a look at which main paths
     close for good.

3. **What stores a session is partly a guess.**
   - Where: `SdkSession` `_event` (~225), `#link` (~550), `#turnless()` (~1066).
   - Measured: a root `user.message` (a turn) stores it; a name at create stores it at the disconnect; `name.set`
     does not (the live test's rename, then the refused open of earlier runs).
   - Not measured: a slash command that is not an `agent-prompt` (`/usage`, `/compact` on a new session), a model
     switch, an agent select, a `session.error` before any `user.message`. The handle counts a `send()` the runtime
     answered, or one still under way at the close, as stored (so it never deletes a session that is being stored);
     a command without a `user.message` does not count.
   - Effect when the guess is wrong: a session Copilot stored but the handle thinks turnless is deleted at its close
     (it would have nothing in it but a command's output); a session the handle thinks stored that Copilot did not
     store keeps its folder (A1 of the live-smoke backlog, for that edge).
   - Proposal: measure with the paid turn test of live-smoke A2: `/usage` and `/compact` on a new session, then
     list, resume.

4. **The carried selects are verified live only for the mode.**
   - Where: `#setCarried()` (~403) and `setConfigOption` (the carry after an applied set).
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
   not set Model to M-B again after the restart: ..."); live-smoke B2 (the sidebar row of a session without a turn,
   and after a refresh).
2. **"again after the restart"** in that notice fits the restart paths (tier, command). The recreate also runs for a
   view the renderer reopens in the same run for another reason; the wording was not checked there.
3. **A delete that failed at the close is only a log line** (`[sdk] could not delete the session ...`). The folder
   stays; nothing tells the user. Left so because the recreate goes over it in the same run; for a later run see A1.

## C. Small behaviour

1. **Quit can take up to `closeWaitMs` (2 s) longer** when a turnless delete does not answer (`stopAll` ~1459). With
   several turnless sessions the deletes run side by side under one bound. After it the runtimes are stopped and a
   delete still under way may not land (A1).
2. **The recreate waits for the close's delete** within the start timeout (60 s): an open right after a close whose
   delete hangs waits that long and then fails, with the id still remembered. Not seen live (deletes took 6 to 35 ms).
3. **Two opens of the same remembered id at once:** the first claims the id, the second goes to the resume and fails
   as before. Main's map of open sessions and its "already open" answer make this unlikely; not tested.
4. **`delete()` forgets the id before the runtime answers**, so a delete that fails for a lost connection still
   leaves the id forgotten: a later open is a resume that fails.
5. **The ACP path is unchanged**, but main's `killAll()` order changed for both builds: the shared runtime (the quota
   query's CLI) now stops after `backend.stopAll()`; for ACP that call settles at once.
6. **The broker's own sessions** (`src/sdk-agent.mjs`) keep the old behaviour: a session closed before its first
   turn keeps its folder. They do not use this backend; changing them was out of scope.

## D. Tests and housekeeping

1. **Tests changed because they relied on the double's old behaviour** (a session stored and listed from its
   create):
   - `scripted-runtime.test.mjs`: "a session is created with scripted- ..." (`events.jsonl` now after the first
     turn), "config options: ..." (a turn before the history file is read; it also checks that nothing is stored
     before), "a resume that fails forgets its session ..." (a turn first: a session without one has nothing to
     resume).
   - `sdk-backend-consumers.test.mjs`: "the reply fallback reads the agent's relay tools from events.jsonl ..." (a
     prompt before the agent set: the file exists from the first turn on).
   - `sdk-backend.test.mjs`: "listSessions: ..." (the named child is listed after its close, as measured; the count
     is asserted).
   - `sdk-backend-orders.test.mjs` (the hand-made fake): "stopAll releases every handle's lease, without a
     disconnect" (its sessions get a root `user.message`), "a delete during a turn, in main's order ..." (the second
     case's send was never taken, so its close deletes it before main's delete: two `deleteSession` lines), "a
     session with its own command, closed, ..." (given a `user.message`, so it is the stored session the test
     means). The fake's `createSession` now takes `options.sessionId`, and its session records its rpc calls and has
     `mode.set`, `agent.select`/`deselect`, `permissions.setMode`.
2. **The double's guesses:** a create with a given id and no name over a session named by `name.set` keeps the name
   and stores at the disconnect (measured only for a name given at create); `sessions.fork` of a session without a
   turn is refused with the `readPersistedEvents` words (not run); what happens to a session that is open when a
   create takes its id (the double stops it; the real runtime was not looked at beyond "not refused").
3. **What the real runtime's folder holds before the first turn** (`events.jsonl` or not) was not looked at. The
   reply fallback reads `events.jsonl` for an agent's tools (`fallback.mjs`, `relayToolsAfterSet`): for a delegated
   child with a custom agent, before its first turn, the file may not have the `subagent.selected` yet. That was so
   before this branch too (A1 of live-smoke); not measured.
4. **Not run:** the Electron app (`killAll`, `will-quit` and the renderer's reopen are checked from main's text and
   on the backend only), the packaged app, macOS and Linux, a quit with a turnless session live, a runtime exit of a
   turnless session live.
