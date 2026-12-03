# The SDK backend, first wave (tasks 3.7 to 3.11, 3.16, 3.17): deferred findings

Branch `feat/sdk-session`: `electron/backend/sdk-backend.mjs` (`createSdkBackend`, handle class `SdkSession`),
`electron/backend/sdk-options.mjs`, `electron/permission-route.mjs`, and the changes in `electron/main.mjs` that let
main run on the SDK backend. `backend/index.mjs` now gives the SDK backend; `acp-backend.mjs` stays until task 3.33.

Tested on the fake SDK and the scripted runtime through the real `createCopilotRuntime`
(`electron/test/sdk-backend.test.mjs`, 29 tests); 49 seeded faults were all killed. Not reviewed yet: this file
holds what the implementer left open; the reviews add to it.

## A. Worth doing first

1. **The app was not started on the SDK backend.** `main.mjs` was checked with `node --check`, the seam tests
   (`backend-seam.test.mjs`, `sdk-module-switch.test.mjs`) and reading. Nothing ran the window against it: the
   permission handler with `routePermission`, the `tracker.closed()` that `closeEntry` now makes itself, the
   `stopHandle()` fallbacks, and the list without pages. Proposal: the UI check with `COPILOT_RELAY_SDK_MODULE`
   pointing at the double, once the wave's tasks for the window are in.
2. **A `send()` that never answers blocks the send chain until `close()`** (`SdkSession.#link`, `#chain`). The
   cancel gate waits at most `cancelWaitMs` for it, cancels the prompts queued behind it and clears the runtime's
   queue, but the stuck link stays: the next prompt waits behind it. The design is silent; the closest reading to
   ACP (where a hung `session/prompt` also hangs the session until it is closed) was taken. Proposal: after the
   gate's bounded wait, settle the stuck prompt as cancelled through `turns` and let the chain go on (the late
   answer is then ignored by `sent()` for a settled token), or a deadline on `send()` itself.
3. **Members not built in this wave answer with placeholders** (`SdkSession`, `createSdkBackend`): `command` (3.9a),
   `rename` (3.14), `compact` (3.15), `truncate` (3.24), `fork` (3.23), `countFrom` (3.22), `delete` (3.25)
   reject with an error naming the task; `setConfigOption` answers `null`, `setContextTier` and `setPrompt`
   answer `{ reopen: true }`, `configOptions` is `[]`, `liveTier` is `null`. Main's sessions:countFrom, fork,
   truncate and delete therefore refuse today; delete closes the session before the backend refuses, so the
   session is closed but not deleted (the renderer shows the error; reopening works).
4. **Not carried from the translator to the window yet**: the `commands` signal (the slash command list), the
   `todos` signal (the plan), and the `config` signal (model and mode options). The handle ignores them; a
   `console.warn` only for `error` signals. They belong to tasks 3.12, 3.13 and 3.18.

## B. Window and wording

1. `IN_USE_TEXT` (`sdk-backend.mjs`) is the implementer's wording for an open of a session another client holds;
   the design names the notice, not its text.
2. A start failure is worded by `startFailureText` of `copilot-command.mjs` as for ACP; a lost connection during a
   turn rejects the prompt with the SDK's own message ("Connection is disposed."), not with "Copilot stopped".
   The other handles of the runtime get `exit` with the runtime's code.

## C. Small behaviour

1. **Live events of an open are handed out after `start()` resolves** (`SdkSession.start`, `setImmediate` before
   `#drain`), so main treats them as live and not as replay; for a create they are handed out inside `start()`.
   A held event that `getEvents()` also returned (same `id`) is not shown twice, but its signals still run.
2. **Every live event goes to `turns.event`**, not only those with a `turn` signal, because the turn rules read
   `tool.execution_start`, which the translator gives no `turn` signal for.
3. `capabilities.images` is `true` without asking the model (no model data in this wave; task 3.18).
4. The relay server's key in the session options is always `"relay"` (`RELAY_SERVER`), whatever name the relay
   bridge gives; `decide()` relies on it.
5. The child session's `name` is passed by `sessionOptions` only on a create, but main does not hand one over yet
   (task 3.14).
6. `listSessions()` returns `complete: true` and has no pages: main also adds the folders of the returned list
   to `knownFolders` (`main.mjs`, `listSessions`).
7. `checkInUse` failing only warns; the open goes on without the notice.
8. `stopAll()` drops every handle without `exit` (as ACP's quit), then stops the runtimes.

## D. Tests and housekeeping

1. `acp-backend.test.mjs` imports `createAcpBackend` from `acp-backend.mjs` itself now; it goes with task 3.33.
2. `main.mjs` decisions that no test covers: `stopHandle()` (lines near 380, used at the failed create, the failed
   open and `killAll`), `tracker.closed()` in `closeEntry`, the `canSetContextTier` fallback in
   `liveTierSwitch`, the optional calls to `lingering`, `purgeDeleted`, `settingsChanged`, `waitForExits`, and the
   `await` on `fork`, `countFrom` and `truncate`. `routePermission` itself is tested
   (`permission-route.test.mjs`).
3. The fake SDK cannot be told to make `send()` never answer or to report a session in use by this client's own
   connection; `sdk-backend.test.mjs` wraps the lease's client for these (`wrapClient`, `wrapSession`).
4. Not run on this machine: the packaged Electron app, Linux and macOS. Known unrelated failures of the whole
   suite here: 7 symlink EPERM tests, and once `job-runner.test.mjs` "timeout kills the whole tree" (passed when
   run again alone).
