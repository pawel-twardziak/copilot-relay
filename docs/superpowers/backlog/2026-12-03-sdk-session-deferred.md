# The SDK backend, first wave (tasks 3.7 to 3.11, 3.16, 3.17): deferred findings

Branch `feat/sdk-session`: `electron/backend/sdk-backend.mjs` (`createSdkBackend`, handle class `SdkSession`),
`electron/backend/sdk-options.mjs`, `electron/permission-route.mjs`, and the changes in `electron/main.mjs` that let
main run on the SDK backend. `backend/index.mjs` now gives the SDK backend; `acp-backend.mjs` stays until task 3.33.

Tested on the fake SDK and the scripted runtime through the real `createCopilotRuntime`
(`electron/test/sdk-backend.test.mjs`), and on a hand-made fake runtime for the orders the double cannot produce
(`electron/test/sdk-backend-orders.test.mjs`). Reviewed 2026-12-03 (Opus 5.5, high); its fix round fixed a throwing listener of the handle, a failed start left in main's `open` map, a late
create attached to an ended runtime, a `send()` that never answers blocking the chain, the bounds of `checkInUse` and
the list, a lost connection in `getEvents()`, and a delete that closed the session before the placeholder refused.
It added tests for the faults the review's seeding showed were not pinned. The fix round's implementer was stopped
before it finished; the coordinator finished it (two more tests: a request a hook answered, the handles the backend
holds) and had it re-reviewed (Opus 5.5, high). The re-review found one bug the round had added: main's
`dropFailedStart` called `relay?.stop()` on what `relayPrepare()` gives, which has no `stop()`, so a start that failed
before `attach()` (or whose entry had already left `open`) threw a TypeError that hid its own error and skipped
`stopHandle()`. Fixed, with what the re-review also asked: `dropFailedStart` drops the held cache and the pending
requests as `closeEntry` does, the resume is bounded like a create, an ended handle's lease is given back once, and
the turn rules' header and the design say what happens to a send Stop gave up on.

What is open:

## A. Worth doing first

1. **The app was not started on the SDK backend.** `main.mjs` was checked with `node --check`, the tests that read
   its text (`backend-seam.test.mjs`, `sdk-module-switch.test.mjs`, `main-sdk-backend.test.mjs`) and reading.
   Nothing ran the window against it: the permission handler with `routePermission`, the `tracker.closed()` that
   `closeEntry` now makes itself, `dropFailedStart`, the `stopHandle()` fallbacks, and the list without pages.
   Proposal: the UI check with `COPILOT_RELAY_SDK_MODULE` pointing at the double, once the wave's tasks for the
   window are in.
2. **Cards the runtime completed stay in the window.** `permission.completed` removes the backend's entry
   (`SdkSession.#permission`), but the backend interface has no event to dismiss a card. The window dismisses cards
   only at the end of its own turn, so a card of another client's turn, or of a background sub-agent, that was
   answered elsewhere stays. Clicking it gets `false` from `answerPermission` while the window marks it done.
   Proposal: a `permission_done` event of the handle (`{ reqId }`) and a channel to the window for it.
3. **What the placeholders cost someone running the branch** (`SdkSession`, `createSdkBackend`):
   - `command` (3.9a), `compact` (3.15), `truncate` (3.24), `fork` (3.23), `countFrom` (3.22) and `delete` (3.25)
     reject with an error naming the task. Main's sessions:countFrom, fork and truncate refuse; sessions:delete
     refuses up front with `backend.unbuilt.delete`. **Done in `feat/sdk-config`:** `rename` (3.14). **Done in
     `feat/sdk-commands`:** `command` (3.9a) and `compact` (3.15). **Done in `feat/sdk-history`:** `countFrom`,
     `fork`, `truncate` and `delete` (3.22 to 3.25); `unbuilt` is gone.
   - **Done in `feat/sdk-commands`:** the keeper's compaction step (`history.compact`, task 3.15).
   - **Done in `feat/sdk-config`:** a delegated child's `resolveConfig` reads real config options, and its rename
     works.
   - The state after a replay in the design's section 3.6: **done in `feat/sdk-commands`:**
     `available_commands_update` (task 3.9a). **Done in `feat/sdk-config`:** `session_info_update` and `plan` after the replay, the `tier` event,
     `setConfigOption`, `setContextTier`, `setPrompt` and `liveTier` (see `2026-12-03-sdk-config-deferred.md`).
4. **Done in `feat/sdk-commands`:** the `commands` signal (the slash command list, task 3.9a). **Done in
   `feat/sdk-config`:** the `todos` signal (the plan) and the `config` signal (model and mode options).

## B. Window and wording

1. **Exit wording.** A `session.shutdown` of type error and a stop by `lost()` give `exit` with
   `code: null, signal: null`. The window shows "Copilot process exited (null)." and then the stderr. A wording for
   an end without a code is open.
2. A lost connection during a turn rejects the prompt with the SDK's own message ("Connection is disposed."), not
   with "Copilot stopped". The other handles of the runtime get `exit` with the runtime's code. A start failure is
   worded by `startFailureText` of `copilot-command.mjs`, as for ACP.

## C. Small behaviour

1. **Decisions the design does not state yet** (the coordinator adds them to the design):
   - The live events of an open are handed out after `start()` resolves (`SdkSession.start`, `setImmediate`
     before `#drain`), so main takes them for live work and not for the replay. For a create they are handed out
     inside `start()`. A held event that `getEvents()` also returned (same `id`) is not shown twice, but the
     backend still acts on it.
   - Every live event goes to `turns.event`, not only those with a `turn` signal, because the turn rules read
     `tool.execution_start` (busy from another client's tool), which has no `turn` signal.
   - A create is bounded by `startTimeoutMs` (or the caller's deadline); a session that answers later is
     disconnected.
   - A shutdown of type error also disconnects the session.
   - A send that Stop gave up on (after `cancelWaitMs`) settles `"cancelled"`; its late answer is ignored by
     `sent()`, and its late `user.message` counts as another client's turn (`busy`).
2. **Done in `feat/sdk-config`:** `capabilities.images` follows the model's `capabilities.supports.vision` (false
   only when the model says so).
3. The relay server's key in the session options is always `"relay"` (`RELAY_SERVER`), whatever name the relay
   bridge gives; `decide()` relies on it.
4. **Done in `feat/sdk-config`:** main creates a delegated child with its `name` (cut to 100 characters, as
   `rename` cuts it).
5. `listSessions()` returns `complete: true` and has no pages: main also adds the folders of the returned list to
   `knownFolders` (`main.mjs`, `listSessions`).
6. `checkInUse` failing or not answering within `checkInUseMs` (5 s) only warns; the open goes on without the
   notice. The resume is bounded by `startTimeoutMs` (60 s) like a create, because main has no handle until it
   answers and nothing could close it (ACP's unbounded `session/load` ran inside `start()`, after `attach()`); a
   resumed session that answers later is disconnected. Whether a resume of a very long session can take longer on
   a real runtime is not measured. `getEvents()` is not bounded: it runs in `start()`, after `attach()`, and Close
   ends it.
8. A list that does not answer within `startTimeoutMs` gives its lease back but is not reported as a lost
   connection (`listSessions`, no `held.lost()` on the timeout), so a runtime whose CLI hangs stays the one new
   sessions get. The create bound does the same. Proposal: decide with task 3.31's checks whether a timeout of a
   cheap call (list, checkInUse) should count as lost; a slow machine must not lose all its sessions to it.
7. `stopAll()` drops every handle without `exit` (as ACP's quit), then stops the runtimes.

## D. Tests and housekeeping

1. **Where the double differs from the real runtime in what the tests touch:**
   - "the runtime killed during a turn" has the send already answered. On a real kill, a send in flight rejects
     with "Connection is disposed.".
   - The double's detach does not end a running turn; the real `disconnect()` does (measured).
2. **Not verified on a real runtime:**
   - whether `send()` can survive `queue.clear()` plus `abort()`;
   - whether `checkInUse` counts this client's own connection when a reopen follows a close whose detach went past
     the close wait;
   - live events on a real resume;
   - `client.stop()` during the quit's closes.
3. `main.mjs` decisions that no test runs (two are read from main's text by `main-sdk-backend.test.mjs`:
   `dropFailedStart` and the delete refusal): `stopHandle()`, `tracker.closed()` in `closeEntry`, the
   `canSetContextTier` fallback in `liveTierSwitch`, the optional calls to `lingering`, `purgeDeleted`,
   `settingsChanged` and `waitForExits`, and the `await` on `fork`, `countFrom` and `truncate`. `routePermission`
   itself is tested (`permission-route.test.mjs`).
4. Seeded faults no test kills, and why:
   - the gate's `while` (versus `if`) needs a second gate to open between the first gate's end and the link's
     resume, which no caller can arrange from outside;
   - `#emit` without its `#gone` check: every caller checks `#gone` itself before it emits, so the check is a
     second guard only;
   - `#drain` with `holding = false` moved after the loop, and `#end` calling `giveUp` after `turns.closed`: no
     difference in effect (`#emit` catches a listener's throw; the race settles a microtask later either way);
   - `#end` without `giveUp`: the prompt still rejects through `turns.closed`; the only effect is a link that stays
     pending (a leak), which no test can see from outside;
   - the hook check (`if (decided.answer === null) return`) is caught only by the orders test; the scripted-runtime
     test "a request a hook of Copilot answered gives no card and no entry" did not fail under that fault in the
     re-review, and why was not found;
   - `displayName` for a non-`file:` image uri and an `allow_once` option found by id rather than kind are
     equivalent for every card and block the app makes today.
5. `acp-backend.test.mjs` imports `createAcpBackend` from `acp-backend.mjs` itself now; it goes with task 3.33.
6. Not run on this machine: the packaged Electron app, Linux and macOS. Known unrelated failures of the whole
   suite here: 7 symlink EPERM tests, and sometimes `job-runner.test.mjs` "timeout kills the whole tree" (it passes
   when run again alone).
