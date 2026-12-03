# The ACP backend behind the seam (tasks 1.3a to 1.6): deferred findings

Branch `refactor/acp-backend`, reviewed 2026-12-03 (Opus 5.5, high). The review compared old and new effect by
effect and found the backend equivalent to the code it replaced, with one exception (an empty option id of a relay
approval, fixed). Its two real findings were about the tests: eleven of thirteen seeded faults of the backend left
every test green, and the guard test could be got round. Both are fixed on the branch: each of the faults now fails
a test, `conn` is private, and the guard knows the ways round it that the review named.

What is open:

## A. Worth doing first

1. **`electron/main.mjs` never ran after the move.** This machine has no Electron binary and no display for the UI
   checks. 276 lines of main were rewired by hand and are covered by `node --check`, by the backend's own tests
   (which do not load main) and by the review's reading.
   - Why it matters: a mistake in the wiring (an event main no longer listens to, a wrong argument order) shows
     only in the running app.
   - Proposal: the UI checks on Linux (`scripts/ui-check`, all scenarios) before the next release, and one manual
     run: open, prompt, rename, compact, switch the tier live, fork, delete from a message, delete, quit.

2. **Paths of main without any test** (the implementer's list): the relay start after a session's process started
   (`relayStart`, `relayPrepare`), the keeper-turn refusal of a permission request, the relay auto-approval with a
   real relay, `createChild` with `setConfigFollowing`, the `will-quit` wait (`waitForExits`), the purge at start
   (`purgeDeleted`), the lingering path (a process that survives the forced kill) and its refusal text.
   - Proposal: they are what the UI checks `child-*`, `link`, `keeper`, `comms` cover; no new unit tests, since
     task 3.33 deletes this backend.

## B. Window and wording

Nothing: no text changed.

## C. Small behaviour

1. `backend/acp-backend.mjs`, `AcpSession`: a permission request that arrives before `session/new` answered is
   held and shown after `start()`. Before the move it was answered `-32601`, because nobody listened yet. Not seen
   with Copilot.
2. `main.mjs`, `relayPrepare`: when it throws after the session's process started, the process is left running
   (`createSession` and `openSession`). The same before the move.
3. `backend/acp-backend.mjs`, the live tier switch: its late answer now passes through `entry.update` in main, so
   the reply chain and the changes tracker see a `config_option_update`. Both ignore that kind.
4. `main.mjs`, `setConfigFollowing`: the stored tier is followed before `entry.agentSetAt` is set (the other way
   round before the move); the same microtask chain, no effect seen.
5. Request ids (`reqId`) now have gaps: a request the relay approves by itself, or a keeper turn refuses, uses one
   up. The ids are opaque to the window and the UI checks.

## D. Tests and housekeeping

1. **The interface differs from section 2 of the design**, which was finished after this branch. Kept because
   today's behaviour needs them, and named in the design's section 2: `exit` is emitted for every end of the
   process and is not held until `start()`; `params.relay` is a function called after the process started;
   `params.deadline`; `start()` resolves `{ configOptions }`; the handle has `kill()`, `close({ wait })`,
   `canSetContextTier(tier)`; the backend has `lingering(id)`, `purgeDeleted()`, `settingsChanged()`,
   `waitForExits(ms)`, `listSessions({ onPage })` and `truncate` for a session that is not open;
   `setContextTier` answers raw options or `{ refused }`. The handle has no `busy` yet (task 1.7). All of it goes
   with this backend in task 3.33.
2. Dead members in this build: `setPrompt()` and `liveTier` (main does not call them), `truncate`'s
   `reopen: true` (main drops it). `stopAll()` is `async` and only stops the lister: main stops sessions itself.
3. `electron/test/backend-seam.test.mjs`, `seamViolations`: it does not catch `require` / `createRequire`, or ACP
   reached through another module main imports; its comment stripping also drops a ` // ` inside a string on a
   code line.
4. `electron/test/acp-backend.test.mjs`: the environment check reads only what `SCRIPTED_ENV_FILE` records
   (`COPILOT_RELAY_MANAGED`); nothing asserts what the agent's environment must not have. The test of a config
   set that moves the context option relies on the scripted agent keeping its options unchanged by updates; a
   real model switch that resets the option was not reproduced.
5. POSIX process-group and kill behaviour through the backend was not run (Windows here; the nine tests of
   `acp.test.mjs` for it are skipped on Windows). The 15 s late answer runs in the tests with a 50 ms deadline
   (`liveTierTimeoutMs`), not with the real one.
6. The scripted agent gained `$SCRIPTED_LOG_FILE`, the scenario options `early` and `setDelay`; the scripted
   runtime of task 2.3 needs the same if a UI check comes to use them.
7. No packaged build was made of this branch.
