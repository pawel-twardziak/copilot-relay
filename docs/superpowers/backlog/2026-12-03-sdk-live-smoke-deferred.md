# The SDK backend's live smoke test (task 3.32): deferred findings

Branch `feat/sdk-live-smoke`, on `feat/sdk-backend` (1c28972). It adds `electron/test/sdk-backend-live.test.mjs`, an
opt-in test (`COPILOT_LIVE_TEST=1`, like `copilot-runtime-live.test.mjs`). It drives the backend of the build
(`backend/index.mjs`, `createSdkBackend`) over the real `createCopilotRuntime` and the real Copilot CLI, with the
user's own Copilot home folder, the way main does. No model request: no `prompt()`, `command()` or `compact()`.

What it runs, in order:
- the session list (it starts the runtime);
- a create in a fresh temporary folder, its `start()`, the config options, the command list and the handle's state;
- `setContextTier("long_context")` (answers `{ reopen: true }`, no call; since task 4.2 `long_context` and back to
  `default` through the session's options, see A1), the mode `plan` and back to `interactive`, a rename, a prompt
  change;
- the list again, a close, an open of the closed session;
- a delete, the list, a second delete;
- `stopAll()`, then a check that no process of the runtime's tree is left.

The clean-up runs in `t.after`, also when the test fails. It closes the open handles, deletes every session the SDK
created for the test (a recording wrapper keeps their ids), stops the runtime and removes the temporary folder.
An injected failure after the create was checked: the session's folder, the temporary folder and the processes were
gone.

Live runs on 2026-12-03:
- Machine: Windows 11 ARM64, Node 24.23.0, Copilot CLI 1.0.119, SDK 2.0.1, a Copilot Pro account.
- The test passes in about 3.2 s. Times of the last run:

  | Step | Time |
  |---|---|
  | runtime start and the list | 426 ms |
  | create | 61 ms |
  | `start()` (options and commands) | 957 ms |
  | each mode set | 3 to 5 ms |
  | rename | 22 ms |
  | prompt change | 5 ms |
  | close | 13 ms |
  | the refused open | 20 ms |
  | delete | 19 ms |
  | stop, until no process runs | 175 ms |

- The runtime's process tree had 3 processes: the shell and Copilot under it.
- No `copilot` process was left after any run.
- Without the variable the test is skipped.

The whole suite ran once at the end, without the variable: 2087 tests, 2060 passed, 20 skipped (the two live tests
among them), 7 failed. All 7 failures are the known symlink EPERM tests of `file-access.test.mjs` (5) and
`history.test.mjs` (2).

What held as the design says: sections 2, 3.4, 4.1, 4.4, 4.5, 4.6, 6 and 7, as listed in the test file's header.
What did not hold, or is not in the design: A1. What the test cannot check: A2 and D1.

## A. Worth doing first

1. **A session before its first turn is not stored: Copilot does not list it, cannot resume it, and keeps its folder
   after the close.**
   - Measured with CLI 1.0.119, three runs:
     - After the create, a mode change, a rename and a prompt change, `rpc.sessions.list` has no entry for the
       session, also 3 s after the close.
     - `resumeSession` fails with code -32603. The message was "Request session.resume failed with message: Failed to
       load session events: Session not found: <id>", once "Session <id> has no saved events to resume" with
       `data.resumeResult { stage: "construction", outcome: "failed", reason: "hydration" }`.
     - The folder `session-state/<id>` (`workspace.yaml`, `checkpoints`, `files`, `research`) stays after the
       disconnect. `deleteSession` removes it.
   - The design does not say this. It assumes that a session can be reopened at any time:
     - Section 4.5: while the model of a session is not known, `setContextTier` answers `{ reopen: true }`, "and the
       reopen applies the tier through the resume option".
     - Section 4.5: a command change answers `{ reopen: true }`.
     - But the model is not known exactly while the session has had no turn (section 3.4: the first turn names it).
   - Effect in the app, read from the code, not seen in a window:
     - The Context select of a new session, changed before the first prompt: `liveTierSwitch` (`main.mjs` ~1688)
       finds `capabilities.liveContextTier` false (`sdk-backend.mjs` ~221), so `sessions:setContextTier` (~1659)
       closes the session and the renderer reopens it. The reopen fails with the text above, and the session is
       gone from the window.
     - The same for a new command in the prompt dialog (`sessions:setPrompt`, ~1741, through `saveSetup` and
       `restartGuards`).
     - A new session closed before its first prompt does not come back in the sidebar after a refresh. Its folder
       stays in Copilot's home, and nothing in the app removes it.
     - **ACP behaved the same on this CLI** (measured 2026-12-03 by the coordinator, two free runs of
       `copilot --acp --stdio` 1.0.119 with no prompt: `session/new`, `session/list` while open, kill, a new
       process, `session/list`, `session/load`): the session was listed neither while open nor after the restart,
       `session/load` failed with -32002 "Resource not found: Session <id> not found", and the folder
       (`workspace.yaml`, `checkpoints`, `files`, `research`) stayed after the kill. A new ACP session's options
       are `mode`, `model`, `reasoning_effort`, `allow_all`: no context option, so `canSetContextTier` was false
       and the Context select restarted and reloaded the session, which failed the same way. So none of the three
       effects is a regression of the SDK path: the app on `main` has them today.
   - Measured for the proposal: on a session without a turn, `session.rpc.options.update({ inference:
     { contextTier: "long_context" } })` answers `{ success: true }`. `model.getCurrent()` then answers
     `{ contextTier: "long_context" }`, with no event. `model.switchTo` without `modelId` is refused ("missing string
     parameter 'modelId'").
   - Proposal (proposal 1 belongs to task 4.2, "the Context select without the restart wording and code path";
     2 and 3 are the owner's choice and change behaviour the app has on ACP today):
     1. While the model is not known, `setContextTier` sends `options.update({ inference: { contextTier } })` and
        answers `{ configOptions }`. `liveTier` follows from a `getCurrent()` after it, and
        `capabilities.liveContextTier` is true. To measure with one paid turn: that the first turn runs on that tier
        (its `startup` model change carries the `contextTier`).
     2. A command change of a session without a turn: main closes it and creates a new session with the new command
        in the same folder (there is no history to lose), or refuses with a sentence. Either way not the reopen.
        Owner's choice.
     3. A close of a session without a turn deletes it (`deleteSession`), so no folder is left behind. Or this is
        left as it is and written down. Owner's choice.
     4. The double (D3) learns the real behaviour, so the UI checks of task 3.31 see this case.
   - The test asserts the measured behaviour: not listed, the folder kept after the close, the open refused, and the
     refused open leaves nothing behind. Each assertion message points here. When a later CLI stores a session at
     create, the test fails there. Then the open with the replay can be checked live (D2).
   - **Status 2026-12-04: proposals 2 and 3 decided by the owner and done** (branch `feat/sdk-turnless`, design
     section 4.6; what is still open is in `2026-12-04-sdk-turnless-deferred.md`):
     - Proposal 3: the close of a session that has had no turn deletes it, folder included (after the disconnect,
       on the handle's lease, bounded, logged on failure, never thrown). A quit does the same within the close's
       bound.
     - Proposal 2, decided as: an open of such a session in the same run creates it again with the same id
       (`createSession({ sessionId, ... })`) on the runtime of the command it is opened with, with the open's
       options, and sets again the selects and the name it had. The window keeps its id and its view. So the
       Context select and a command change of a session without a turn reopen it as before, without the failure.
       Measured first (free calls, CLI 1.0.119): a create with the id of a session just deleted works and keeps the
       id; so does one over a kept folder and one with the id of a session open on the same client; a create with
       the id of a stored session replaces its history, so only ids the backend closed itself are created again.
     - Proposal 4 (D3): done, see D3.
     - Proposal 1 stays with task 4.2.
     - The live test now checks: the close deletes the session and its folder; the open creates it again with the
       same id, replays nothing, sets the mode and the name again, the session is still not listed, and its close
       deletes it again. The pins of this finding (not listed while open and after the disconnect, the folder kept,
       the resume refused with "Failed to load session events: Session not found") run on a session the test makes
       on the runtime itself, through `rpc.sessions.list` and `resumeSession` directly (D5).
   - **Status 2026-12-04: proposal 1 done** (task 4.2, branch `feat/sdk-context-live`, design section 4.5): while the
     model is not known, `setContextTier` sends `options.update({ inference: { contextTier } })`, reads the options
     again (`getCurrent()` gives `liveTier`) and answers `{ configOptions }`; `capabilities.liveContextTier` is always
     true, so the Context select of a new session switches live, with no reopen and no restart wording. The live test
     now checks it both ways (`long_context`, then `default`): each answered `{ configOptions }` and `liveTier`
     followed, with no failed read (CLI 1.0.119, 2026-12-04, about 3 ms each). Still not measured, because it needs a
     turn: that the first turn then runs on that tier (its `startup` model change carrying it); carried to
     `2026-12-04-sdk-context-live-deferred.md`, A1.

2. **The three session approvals of section 5 are still not run.**
   - Section 8 of the design gives them to this test: "the live smoke test (3.32) covers … the three session
     approvals of section 5". Section 5 says they are "checked by the live smoke test or a probe run before task
     3.11 is done".
   - A permission request needs a turn, and this test makes no model request (the brief). So the `approval` of a
     `write`, a `read` and an `mcp` request (`sdk-permissions.mjs`, `sessionApproval`) is still read from the types
     only. Task 3.11 is not done by that measure.
   - The same holds for the earlier proposals that named this test, all needing turns:
     - `2026-12-03-sdk-pure-parts-deferred.md` A2 (the session approvals);
     - `2026-12-03-sdk-commands-deferred.md` A1 (`/compact`, `/usage`, a skill, the keeper's compaction, a mid-turn
       send);
     - `2026-12-03-acp-to-sdk-design-deferred.md` A8 (a deferred switch and a Stop).
   - Proposal: a second opt-in live test for turns, behind its own variable (for example `COPILOT_LIVE_TURNS=1`),
     on the cheapest model of the account. It would run one turn per request kind with "allow for this session",
     then the same kind again (no request may come), a `/usage`, a Stop, and the replay of the session it made. Or
     a probe scenario. Either way the owner decides when to spend the premium requests.

## B. Window and wording

1. **A refused reopen shows Copilot's raw words.** "Request session.resume failed with message: Failed to load
   session events: Session not found: <id>" is no sentence for the user. It goes away with A1's proposal. If a
   reopen of such a session can still happen, the backend's `openSession` could word it ("This session was closed
   before its first prompt; Copilot did not keep it.").
   - Status 2026-12-04: a reopen in the same run no longer gets there (A1, proposal 2). It still can for a session
     without a turn of an earlier run whose delete did not land; carried to `2026-12-04-sdk-turnless-deferred.md`.

2. **Not seen in a window:** whether the sidebar shows a new session's row before its first turn, and what the row
   does after a refresh that no longer lists it (A1). The UI checks cannot run on this machine, and the double lists
   such a session (D3).
   - Status 2026-12-04: the double no longer lists it (D3 done); the window itself is still not seen (carried to
     `2026-12-04-sdk-turnless-deferred.md`).

## C. Small behaviour

1. **Any refused delete of a session without a turn counts as done.**
   - Where: `sdk-backend.mjs`, the backend's `delete` (~1308): a `deleteSession` that fails counts as done when
     `listEntry` answers `undefined`.
   - Analysis: a session without a turn is never listed (A1), so every refusal of its delete counts as done. A delete
     refused for another reason (a lock) leaves the folder and answers `{ leftover: null }`.
   - The second delete of the test shows the rule working as meant: Copilot refuses an id it no longer has ("Session
     file not found for <id>"), and the backend answers `{ leftover: null, store: {} }`.
   - Proposal: the check of `2026-12-03-sdk-history-deferred.md` C4 (main looks at the session folder after the
     delete and reports what is left) covers this case too.

## D. Tests and housekeeping

1. **What the test does not cover.**
   - Turns of any kind: prompt, Stop, mid-turn send, slash commands, compaction, the keeper, `busy`.
   - Permission requests (A2), the relay's MCP server (`relay: null`), and `checkInUse`'s notice: the open was
     refused, so its notice was not reached.
   - Fork, truncate and `countFrom`: they need a session with messages.
   - The model and effort selects. A model switch was left out on purpose, because its answer can carry a
     `persistenceError` and so may write Copilot's settings. The Permissions select was left alone too, for the same
     reason (not checked whether it is per session). The agent select was not offered on this account, so the
     test's `agent` branch did not run.
   - A runtime that ends by itself, a lost connection, and a CLI that is not signed in (`needsLogin`).
   - The packaged Electron app: the test runs in plain Node.
   - Platforms: Windows 11 ARM64 only. macOS and Linux were not run; there the process table comes from `ps`,
     which no run exercised.
   - One account (Copilot Pro, no company agents or skills), CLI 1.0.119 and SDK 2.0.1 only, and the default
     `COPILOT_HOME`.

2. **The open with the replay is not checked live.** A1 makes it impossible without a turn. Once a session with a
   turn exists (A2's turn test, or a CLI that stores sessions at create), check: no content updates of an empty
   session, `session_info_update` with the name, the command list, the options after a resume, the tier of the
   resume option, and no in-use notice.

3. **The double lists and resumes a session without a turn.** `fixtures/sdk/scripted-runtime.mjs`,
   `"sessions.list"` (~1113) and `"session.resume"` (~1083), works from its record, written at create. The real
   runtime has neither. Proposal: the double lists a session only once it has stored a `user.message`, and refuses
   its resume with the measured text, so the backend tests and the UI checks see A1.
   - **Done 2026-12-04** (branch `feat/sdk-turnless`): the double stores a session from its first root
     `user.message` on (writing `events.jsonl` then, with the events so far), or at its disconnect when it was named
     at the create. Before that it does not list it, refuses its resume ("Failed to load session events: Session not
     found: <id>") and its `readPersistedEvents` and `fork` ("Persisted event journal is unavailable for session
     <id>"), and keeps its folder until a delete. A create takes a given `sessionId` and refuses no id that exists,
     as measured. Tests that relied on the old behaviour were changed to give their session a turn first (listed in
     `2026-12-04-sdk-turnless-deferred.md`, D).

4. **Side effects of a live run in Copilot's home folder.** The CLI rewrites its own `config.json` at every start
   (the file says "managed automatically"; `trustedFolders` did not get the temporary folder), and touches
   `.session-operation-locks` in `session-state` at the delete. The test changes no setting of the user, and
   `copilot-runtime-live.test.mjs` starts the CLI the same way. Also (review): each run leaves a new CLI log file
   in `~/.copilot/logs` (about 3 KB) and writes `session-store.db` with its `-wal` and `-shm`; and
   `enableConfigDiscovery: true` (`sdk-options.mjs`) starts the user's own configured MCP servers for the session,
   with whatever side effects they have (none on this account: the tree had 3 processes; main does the same, and
   the tree check would count their processes).

5. **Limits of the test's own checks.**
   - Pinned values: the built-in commands `/compact` and `/model`, the mode values and names, and the models'
     "Default" entry. A CLI that renames them fails the test.
   - The process check compares process ids. An id reused within the seconds after the stop would show as a
     process left. On Windows the process table is read through PowerShell's `Get-CimInstance` (about 0.5 s each,
     two reads).
   - A create that the runtime made but never answered is not cleaned up: the wrapper records only the ids the SDK
     returned, and finding another one would mean reading other sessions' files. Nor is one that answered after
     the backend's limit or the test's timeout, when `t.after` may already have run (review).
   - The process check can fail falsely on Windows, never miss a leftover (review): Windows never updates
     `ParentProcessId`, so a process whose stale parent id equals a recycled id in the tree is taken for part of
     it (`treeOf`); a process started after the second snapshot, during the stop, is not checked. Proposal:
     count a child only if its `CreationDate` is later than its parent's.
   - "Not listed" goes through `sessionEntries`, which drops entries without `context.cwd`: a later CLI that lists
     a session without a turn but without a `cwd` would still pass. Calling `rpc.sessions.list` directly would pin
     A1 at the level described (review). Done 2026-12-04: the pins of A1 call `rpc.sessions.list` directly.
   - Ctrl+C on the test process skips `t.after`.
