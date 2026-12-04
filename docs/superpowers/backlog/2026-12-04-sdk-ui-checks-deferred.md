# The UI checks on the SDK double: deferred findings

Branch `feat/sdk-ui-checks`, on `feat/sdk-backend` (b5bbb73; `a2ee55c` merged in for the review's fix round, tasks
4.2, 4.6 and 7.2; `c0e51e0` merged in after it, 8c2f2fd: questions of the agent 4.4, setup in place 4.7, the read
card's session option; `55b1849` last, 2b598e4: truncate in place 4.3, the model catalog fix, the MCP status, the
native queue option). Task 3.31 of the ACP to SDK migration (plan `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`,
inventory rows T2 and T3, owner decision D6): the UI-check driver launches the app on the SDK double, and the whole
suite runs there.

How the app runs on the double (`scripts/ui-check/driver.mjs`): the launch's environment names the fake SDK module
(`COPILOT_RELAY_SDK_MODULE` = `electron/test/fixtures/sdk/scripted-sdk.mjs`, which main honours only while
`!app.isPackaged`) and the scenario (`SCRIPTED_SCENARIO`), and the launch's `settings.json` gives the scripted runtime
(`electron/test/fixtures/sdk/scripted-runtime.mjs`; on Windows `"<node>" "<runtime>"`) as the Copilot command. The app
starts one runtime per command (`<command> --headless --no-auto-update --port 0`, in the home folder), and the
runtime plays the ACP scenario format as SDK events (`from-update.mjs`). `COPILOT_RELAY_UI_CHECK=1` stays on
(Windows). The runtime writes its pid file into `$SCRIPTED_PID_DIR` and the Windows driver matches `node.exe` with
`scripted-runtime.mjs` (backlog `2026-12-03-ui-check-windows-deferred.md` A3, done here). `app.runtimes()` replaces
`app.agents()` and `app.agentsIn()`; no check reads the ACP agent or its files any more (the agent itself stays
until task 3.33).

`run.mjs` knows known failures: a check with `knownFailure: { item, match }` (the backlog item, and a RegExp of the
failure it explains) prints `known` when it fails with a message `match` finds and does not fail the run; any other
failure prints `FAIL`, and a pass prints `ok?`; both fail the run, so that the item is looked at again. The run ends
with a line of counts and the time. No check is listed as a known failure now.

Fixed on this branch:
- **A close while the open of the same session waits for Copilot's resume** (`electron/main.mjs`
  `closedWhileOpening`, `openSession`, `sessions:close`). The SDK open has no handle until the resume answers, so the
  close found no entry; the late open then attached, replayed into the next open's view (every message twice) and
  was overwritten in `open` without a close (lease and session held). Found by `reopen-while-resuming`. Now main
  counts that close and drops the late open's handle. Test: `electron/test/main-sdk-backend.test.mjs`.
- **The dropped open's close ended the next open's session** (review finding, `sdk-backend.mjs` `close`,
  `heldElsewhere`, `detach`/`detached`, `open`, `lateFor`). A disconnect detaches the session id on the connection,
  not the SDK session object: after two resumes on one client and the first one's disconnect the second one's calls
  fail "Session not found for sessionId: <id>", and a disconnect while the second resume is under way cancels it
  (-32800 "session.resume was cancelled") [run, CLI 1.0.119; the first now pinned by the live smoke test]. The close
  of a handle whose session another handle or an open under way holds on the same client only gives the lease back
  (no disconnect, no delete, nothing remembered); an open of a known id waits for a disconnect of that id on its
  runtime still under way (within `closeWaitMs`); a late create or resume is disconnected under the same rule. The
  scripted runtime does the same (a detach ends the id for its connection; a resume of it under way is cancelled),
  and `reopen-while-resuming` sends a prompt after the reopen: it fails without the fix (seed-checked). Tests:
  `sdk-backend.test.mjs` (the dropped handle's lease goes back without a disconnect; an open under way holds the
  session; an open waits for a disconnect under way), `scripted-runtime.test.mjs`, `sdk-backend-live.test.mjs`.
  Design 4.6.
- **A1: a delegated child's first prompt got no reply-fallback note** (`sdk-backend.mjs` `currentAgent`,
  `main.mjs` `handleRelayTools`, `relay-tools.mjs` `listRelayTools`). Copilot writes `events.jsonl` from the first
  turn on (the free probe of this round: the file does not exist before it), so main found no `subagent.selected`.
  The handle keeps `agent.select`'s answer and reads `agent.getCurrent()`; both carry the agent file's `tools`
  ([run], CLI 1.0.119: `["view", "relay/send_message"]` as written, `[]` for none, no list for no `tools:` key and
  for `["*"]`). Main's `relayToolsOf` and `fallback:note` take them and read the history only for an ACP handle.
  The five `fallback-*` checks pass (seed-checked: they fail without it). Design 6 (the reply fallback paragraph).
- **A2: "Save and restart" (now "Save") could not repair a dead view for 60 s** (`copilot-runtime.mjs`
  `claim`/`acquire` `{ retry }`, `sdk-backend.mjs` `lease`/`prepare`/`recreate`, `main.mjs` `sessions:open`
  `restart`, `preload.cjs`, `app.js` `openSession`/`reopenView`/`restarted`, the sidebar and relation-bar clicks on
  a dead view). A start the user asked for drops the held failure of its command; every other start keeps the hold.
  `session-command-repair-unchanged` passes (seed-checked). Design 4.1.
- **The Setup save of an open session did not count as the user's restart** after the merge of setup in place
  (aa1dbfd): `main.mjs` `reopenInPlace` opens the session again in main (the window keeps its view) and now passes
  `retry` (`resumeSession`/`openSession` take `inPlace` and `retry`). Test: `main-sdk-backend.test.mjs` (the in-place
  restart's text test). Design 4.1 and 4.5.
- The scripted runtime: the pid file (above); a scenario option `messagesRemoved` for `history.compact`; a step
  `{ todosRead: ms }` that holds until the app read the to-dos of the last plan step, which `panel-scenario.mjs`
  takes instead of a 100 ms pause (`scripted-runtime.test.mjs`, `from-update.test.mjs` knows the step).
- `writeStoredSession` builds the record's `configOptions` from the launch's scenario, as `newRecord` does.
- **`schedules-page` was flaky (D10), a bug of the window** (e418f32, `electron/renderer/schedules.js` `init`): the
  page hid on its dialog's `close` event, which Chromium delivers late (a probe saw `Schedules.isOpen()` still true
  after the Escape had closed the dialog, over several script evaluations). The check's notification click right
  after an Escape opened the page again before the event came, and the late event closed it. The handler now hides
  only a dialog that is closed. A probe of those steps: closed again in 13 of 20 rounds before, 0 of 20 after; the
  check alone failed 1 of 6 runs before and passed 6 of 6 after.
- `session-prompt-edit` reads the Setup dialog of setup in place ("Save", `PromptEditor.SETUP_NOTE`; 2992067).
- **The runtime log and the env file were removed after the launch** (1d3c133, `checks.mjs` `withRuntimeLog`,
  `copilot-env-managed`): a line the launch's runtime had written already was lost (the Settings command's runtime
  starts with the app, for the session list, and writes its env line only at its start). In the first full run
  after the merge `copilot-env-managed` found no file and `child-command-inherited` no `sessions.list`. Both files
  are now removed only after the app and its runtimes have stopped, so no late line reaches a later check either.
- The re-review's findings 1 to 3 and its item (c): see "Re-review" below.

## Baseline: SDK double next to ACP

Windows 11 ARM64 (10.0.28000), Electron 45.2.1, Node 24.23.0, the same machine as the ACP baseline.

| Run | Check runs | Result | Time |
| --- | --- | --- | --- |
| ACP, `main` (ui-check-windows run 4) | 143 | 143 `ok` | 534 s |
| ACP, `main` (ui-check-windows run 3) | 143 | 143 `ok` | 542 s |
| SDK double, first run (the driver ported, the checks not yet) | 143 | 90 `ok`, 53 `FAIL` | 732 s |
| SDK double, the branch as first committed (2026-12-04) | 143 | 137 `ok`, 0 `FAIL`, 6 `known`, exit 0 | 574 s |
| SDK double, after the review's fix round (2026-12-04) | 143 | 142 `ok`, 1 `FAIL` (`schedules-page`, D10), 0 `known`, exit 1 | 1027 s, the machine at about 90 % CPU from other work |
| SDK double, after the merge of `c0e51e0` and the re-review's fixes (2026-12-04) | 143 | 141 `ok`, 2 `FAIL` (`copilot-env-managed`, `child-command-inherited`: their files removed after the launch, fixed in 1d3c133) | 535 s |
| SDK double, the same with 1d3c133 (2026-12-04) | 143 | 142 `ok`, 1 `FAIL` (`panel-collapse [all]`: two animation frames did not come within 20 s; 3 of 3 `ok` alone right after) | 852 s, under load from other work |
| SDK double, after the merge of `55b1849` (2b598e4) and a495e65 (2026-12-04) | 143 | 143 `ok`, 0 `FAIL`, 0 `known`, exit 0 | 523 s |
| `feat/sdk-backend` after the merges of 4.5 (45455bb) and this branch (2f22e97) (2026-12-04) | 143 | 142 `ok`, 1 `FAIL` (`forced-scroll [all]`: "timed out waiting for the session to be idle"; 3 of 3 `ok` alone right after) | 1179 s, under load from two other agents' work |

Check by check the double is about as fast as ACP (within 10 %). No `electron.exe`, scripted runtime or broker of a
run was left, nor a `ui-check-*` folder in `%TEMP%`.

Unit tests: `node --test --test-timeout=120000 electron/test/*.test.mjs`: 2144 tests, 2117 pass, 20 skipped, 7 fail, all 7 failures `EPERM` from
`symlinkSync` (the machine's known failures). After the merge and its fixes: see "The merge of `feat/sdk-backend`".

## A. Worth doing first

1. **Two opens of the same session at once, with no close between them**, still attach both: the second replaces
   the first's entry in `open` without closing it (`main.mjs` `openSession`; the fix above covers a close between
   them). Since this round the backend would at least not detach the second one's session when the first handle is
   closed (`heldElsewhere`), but main never closes the first handle: its lease stays held until quit. The window does
   not open a session twice; turnless D6 lists the same race.
   - Proposal: in `openSession`, after the resume answers, a session already in `open` gets this open's handle
     stopped (`stopHandle`: no disconnect, since the other holds it) and the answer `alreadyOpen`. A main text test
     and a backend test with two handles, as the ones of this round.
2. **A close skipped for an open under way is never made up when that open fails** (re-review, backlog (a);
   `sdk-backend.mjs` `close` with `heldElsewhere`, `open`). The session stays loaded on its runtime, with Copilot's
   in-use lock (an open on another runtime shows "This session is also open in another Copilot"), until that runtime
   ends. A turnless one is remembered since finding 1, so its next open creates it again over the loaded id (D8).
   - Proposal: remember a skipped close per id and client (its SDK session object, turnless or not); when the last
     open under way of that id on that client fails, disconnect it (and delete a turnless one) as the close would
     have. A backend test: the reviewer's scenario, then `checkInUse` from another runtime says the id is free.

## B. Window and wording

1. **The Setup dialog's words: settled by setup in place** (merged, task 4.7: the button "Save", the note "A new
   prompt applies at once. A new command restarts this session's Copilot; the conversation stays.";
   `session-prompt-edit` asserts them). The leftovers are fixed too (a495e65): the README's Setup line and the
   Setup button's title ("This session's prompt and Copilot command (a new command restarts its Copilot)", pinned
   as `SETUP_TITLE` in `checks.mjs`). The other new lines stay for the wording pass of the setup-in-place backlog
   (`2026-12-04-sdk-setup-in-place-deferred.md` B1), whose UI checks (its A2) come after this branch.
2. **Tool titles are the tool table's** (design 3.2): a read with a path shows "Viewing b.txt" where ACP showed
   Copilot's own title ("cat b.txt", "view a.txt"). The baselines are recorded again with them (D2).
3. **A replay shows the plan after the last turn**, not where it was written: the stored history has no plan
   events, the to-do rows are read once at the end of the replay (`sdk-backend.mjs` ~408, design 3.6). Live the
   plan sits where it came. In `replay.json` the two work groups ACP split around the plan are one now.
4. **A session Copilot refuses to resume shows no history.** The history is read only after the resume
   (getEvents, design 3.6), so the dead view holds only the error line; ACP's `session/load` replayed the history
   and then failed. Checks changed for it: `failed-load-settles`, `failed-replay-ends-at-bottom`,
   `content-jump-failed-open` (the find bar over the dead view finds nothing). The content search of the sidebar
   still finds the session's text. Proposal: show the stored events read-only in such a view
   (`sessions.readPersistedEvents`), as a later task.
5. **The words of a refused resume carry the JSON-RPC prefix**: "Could not resume this session: Request
   session.resume failed with message: scripted load failure" (`held-typed`, `held-typed-queue`). Proposal: strip
   "Request <method> failed with message: " in the backend's error text.
6. **The words of a failed start are the runtime module's**: "Could not start "<command>": the process ended before
   it printed its port (exit code 1)" and the stderr below it, where ACP said "copilot exited (1): <stderr>"
   (`new-session-start-error`, and the POSIX-only `new-session-start-stopped`).

## C. Small behaviour

1. **The model list is the account's, the agents are per folder.** ACP's case of `child-config-retry`, a model the
   child's folder does not offer, cannot happen on the SDK path (`models.list` is account-wide); the check now asks
   for an agent the child's folder lacks. The refused child is created, then deleted (it had no turn, design 4.6):
   the check sees the create in `other-b` and the delete in the runtime's request log.
2. **A runtime holds every session of its command** (design D4): killing it in `dead-view` ends the parent's session
   as well as the child's; the check looks at the child only. `fallback-dead-dont` now gives the child a command of
   its own on the card and kills only that runtime (the parent stays alive, and nothing reaches it).
   `child-command-inherited` reads the runtime log: the child's `session.create` came from the process that took the
   parent's, and the Settings command's runtime (the session list, the quota) is another one.
3. **The keeper's compaction is `history.compact`** with its instructions (design 4.4), not a `/compact` prompt:
   the keeper checks read the runtime's request log; the count in the notice comes from the scenario's
   `messagesRemoved: 4` (the measured runs removed 3 and 7).
4. **The user's restart covers the open path only** (A2's fix; since the merge also Setup's restart in place,
   `reopenInPlace`). A start from the new-session dialog after a failure of the same command within 60 s, a
   delegated child's card (`child-card-retry` types another command), and a click in the sidebar on a session that
   has no dead view keep the held failure. Proposal, if it shows: the same `retry` for `sessions:new` when the
   dialog's command is the one that failed.
5. **The dropped open's SDK session object is never disconnected** (`sdk-backend.mjs` `close` with `heldElsewhere`):
   it holds its handlers until the client stops, while the client hands the id's events to the newer object. No
   event reaches the dropped handle (it is ended). Harmless, but not measured on the real SDK for long sessions.

## D. Tests and housekeeping

- **Flakes under load (coordinator, 2026-12-04).** One check fails now and then in a full run while other work loads the
  machine, and passes alone: `panel-collapse [all]` (two animation frames did not come within 20 s) and
  `forced-scroll [all]` ("timed out waiting for the session to be idle"), each once, each 3 of 3 `ok` alone right
  after. Proposal: let `run.mjs` run a failed check once more alone at the end of a full run and print both results
  (a flake then reads as such), and look at the two waits if either fails on a quiet machine.

1. **Not run**: Linux (xvfb); the packaged app (it ignores `COPILOT_RELAY_SDK_MODULE`, so the checks cannot run
   it); a real runtime (no Copilot runs, the checks use the double). On Linux nothing of this branch ran:
   `runtimesOf` (`launchProcesses` with `scripted-runtime.mjs`), the runtime as the command itself (its executable
   bit is set in git now), and the three POSIX-only checks, which return at once on Windows and were changed for the
   runtime: `new-session-start-deadline` and `signal-kills-copilots` find their processes by an argument
   (`processesWith`: a mark, the runtime's path) because a runtime runs in the home folder, not in the session's;
   `new-session-start-stopped` takes the runtime module's words.
2. **The baselines were recorded again** (`run.mjs --record baseline-live baseline-replay`). Every difference from
   ACP's: in `live.json` the two tool titles (B2); in `replay.json` the tool titles, the plan moved after the last
   turn and the work groups before it merged (B3). Nothing else changed.
3. **`panel-scenario.mjs` changed** (it feeds most checks): after each plan step a `{ todosRead: 2000 }` step, which
   holds until the app read the to-dos (the read follows the runtime's `session.todos_changed`), so the plan lands
   before the next tool, as it does against Copilot, whose next model call takes far longer (without it the plan
   landed after the turn, and `stop-marks` and the baselines saw one work group); and the task `t5` comes complete in
   one `tool_call`, where ACP's replay order sent its update first (SDK events are in order; from-update turned the
   early update into a stray tool "tool"). The ACP case of an update before its call is no longer in a UI check. The
   scripted ACP agent ignores `todosRead`.
4. **Every check changed, and why** (besides `agents()` to `runtimes()` and the command constants):
   - the runtime's records instead of the agent's `.scripted-agent.json`: `child-prompt`,
     `child-prompt-no-child-part`, `child-prompt-built-in-default`, `default-part-*` (4), `new-session-prompt`,
     `child-card-prompt` (per session: `scripted-runtime.json` `starts`, `events.jsonl` prompts);
   - the runtime's arguments after a command's own (`--headless --no-auto-update --port 0`):
     `child-command-inherited`, `child-command-card`, `child-card-params`, `session-command-new`,
     `session-command-setup`;
   - the tier as the create option `inference.contextTier`, not `--context`: `child-card-params`;
   - a prompt change applied live (B1): `prompt-applied`, `session-prompt-edit` (step 6: one `options.update`,
     the same view, the status line);
   - the live Context change's line (task 4.2, merged): `header-one-context` ("Context window changed.");
   - native fork and truncate on the runtime's stored history, no hand-written `events.jsonl`:
     `prompt-applied`, `session-command-fork-delete` (a turn first: Copilot forks only a stored session),
     `fallback-truncate`;
   - a stored history written as the runtime keeps it (`writeStoredSession`), opened directly:
     `replay-ends-at-bottom`, `failed-replay-ends-at-bottom`;
   - no replay on a refused resume (B4): `failed-load-settles`, `failed-replay-ends-at-bottom`,
     `content-jump-failed-open`; the error words (B5, B6): `held-typed`, `held-typed-queue`,
     `new-session-start-error`, `new-session-start-stopped`;
   - the keeper (C3): `keeper-ping-not-now`, `keeper-compact`, `keeper-prompt-waits`, `keeper-switch-off`;
   - the account's model list (C1): `child-config-retry`;
   - one runtime per command (C2): `child-command-inherited` (pids in the runtime log), `fallback-dead-dont` (the
     child's own command);
   - a prompt after the reopen: `reopen-while-resuming`;
   - processes found by argument (D1): `new-session-start-deadline`, `signal-kills-copilots`.
5. **The content checks still write `events.jsonl` by hand** over the runtime's own file (`seedHistory`,
   `content-search-*`, `content-jump-*`). It works (the runtime reads its store at a resume), but the file lacks
   the runtime's ids and bookkeeping. Proposal: `writeStoredSession` there too.
6. **The ACP agent's `.gitignore` entry stays** in `changesRepo` (`.scripted-agent.json`), so that the changes
   checks' commit is unchanged; drop it with the ACP agent in task 3.33, as well as the scenario comments that still
   name `scripted-agent.mjs`.
7. **`run.mjs` still prints `ok` for a check that returns early on the platform** (ui-check-windows A2): the three
   POSIX-only checks pass on Windows without checking anything, on the double as before.
8. **What the double does not model of a detach** (the fix of the dropped open's close, above): a resume is cancelled only while it waits in the
   scenario's `load.delay` (the double's only wait in a resume); whether the real runtime's -32800 words carry the
   JSON-RPC layer's prefix was not recorded; a second disconnect of the id on the same connection fails "Session not
   found for sessionId" in the double, which was not measured (the backend's close tolerates either). The backend
   waits for a disconnect under way before a resume, within the open's own bound since the re-review (finding 2;
   before, only `closeWaitMs`, so a slower detach let the resume go out while it was on its way). A disconnect that
   takes longer than the start timeout fails the open. What the real runtime does with a resume that arrives during
   a detach was not measured.
   The real SDK (2.0.1) and the fake differ here (re-review): the real client runs create, resume and delete one at
   a time per id (`acquireSessionInitialization`, `client.js` ~1685, ~2155), the fake `scripted-sdk.mjs`
   `resumeSession` (~453) runs two at once and registers its session object at the call; a failed resume in the real
   SDK puts the session object it replaced back in its map (~2515), the fake drops its own and leaves the id to
   nobody; `session.disconnect()` (`session.js` ~2349) is outside that ordering in both. So a late resume's object
   (lateFor) takes the id's events from a holder registered before it in the fake; in the real client the later
   open waits for the earlier one and registers last. A create over an id still loaded on the same connection (the
   recreate after finding 1) is accepted by the double and, for an existing id, by the real runtime [run]; for an id
   still loaded on the connection that was not measured.
9. **`heldElsewhere` tells a runtime by its client**: the leases of one runtime share its client in
   `copilot-runtime.mjs`, and the test helper (`sdk-backend-helper.mjs`) now wraps one client per runtime client for
   that. The fake runtime of `sdk-backend-orders.test.mjs` gives each lease a client of its own, so two handles there
   never count as one runtime's.

10. **`schedules-page` was flaky**: explained and fixed after the merge (a late `close` event of the Schedules
    dialog, `schedules.js`; see "Fixed on this branch"). The same pattern (state changed only in a dialog's `close`
    handler) was not looked for in the window's other dialogs.

## Review (Opus 5.5, high, 2026-12-04)

What the review verified on the branch as first committed: the driver on the double, the known failures A1 and A2,
the close-while-opening fix, the double's changes, and the checks changed for the SDK path. Measured by the reviewer
on CLI 1.0.119 (free, a session it created and deleted): two `resumeSession(id)` on one client, then the first one's
`disconnect()`: the second one's `name.set` and `model.getCurrent` fail "Session not found for sessionId: <id>"; a
`session.detach` sent while the second resume is under way cancels it (-32800 "session.resume was cancelled").

What this fix round did (in commit order after the merge of `a2ee55c`, 3dc0650):
- `header-one-context` takes task 4.2's line "Context window changed."; the merge kept both tests of
  `main-sdk-backend.test.mjs`. The checks of the merged areas pass (22 `ok`).
- MUST FIX, the dropped open's close (951eed5): above, "The dropped open's close ended the next open's session".
  The live smoke test ran once (`COPILOT_LIVE_TEST=1`, 1 pass; the second resume's call: "Request
  session.model.getCurrent failed with message: Session not found for sessionId: <id>"); `~/.copilot/session-state`
  had 14 folders before and after.
- A1 (8adfd82): the agent's tools from Copilot's answers; the five `fallback-*` known failures dropped. A free probe
  (a session in a temp folder with four scratch agents, deleted again; 14 folders before and after) measured the
  `tools` of `agent.select` and `agent.getCurrent()` (above).
- A2 (dc7a561): the user's restart starts a held failed command again; `session-command-repair-unchanged` no longer
  listed.
- `knownFailure: { item, match }` (787726a), checked by hand both ways with a seeded failure (`known` for a matching
  message, `FAIL` naming the item for another one); `child-command-inherited` asserts the child's create by the
  runtime's pid; `fallback-dead-dont` kills only the child's own runtime.
- The deterministic plan step and `writeStoredSession`'s options (a1ba23b, 00838a0).
- Docs: design 4.1 (the held failure and the user's restart), 4.6 (a disconnect ends the id on the client), 6 (the
  reply fallback's tools); `electron/README.md` (`knownFailure: { item, match }`).
- Runs: the touched unit tests, then the whole unit suite once (2144 tests, 2117 pass, 20 skipped, 7 `EPERM`); the
  whole UI-check suite once (142 `ok`, 1 `FAIL` `schedules-page`, D10; 1027 s under load). Every fix was
  seed-checked: its UI check or unit test fails with the fix taken out.

Not verified by anyone: Linux; the packaged app; the real runtime's behaviour when a resume arrives while a detach
of the id is being handled (the backend avoids it, D8).

## Re-review (Opus 5.5, high, 2026-12-04)

Of 156f531 (the fix round). Verdict: one regression to fix before the merge; A1, A2, the known-failure matching and
the check changes right; no UI check got weaker (it ran `reopen-while-resuming`, `session-command-repair-unchanged`,
`fallback-card`, `fallback-dead-dont`: all `ok`; of its seeds 7 of 9 were caught, the other two are finding 3).
Fixed after the merge of `c0e51e0`, each with a test that fails without the fix (seed-checked):

1. (should fix) **A session before its first turn could no longer be opened** (5224dff; `sdk-backend.mjs`
   `close`, `recreate`, `open`): closed (deleted, remembered), opened again (a recreate, which claims the id), and
   while the recreate ran closed and opened by the window; that second open was a resume and counted as under
   way, so the dropped recreate's close saw `heldElsewhere` and remembered nothing; the resume failed ("Failed to
   load session events"), the session stayed loaded with its folder, and every later open was a failing resume.
   Such a close now remembers a turnless session (no delete, no disconnect); the next open creates it again
   (`storedNow` first). Test from the reviewer's scratch test (`sdk-backend.test.mjs`, "still remembered").
2. (should fix) **The wait for a disconnect of the id still on its way was bounded by `closeWaitMs`** (2 s;
   d925b9d, `shared.detached`): a slower detach let the resume go out while it was on its way. Now within the
   open's own bound (the start timeout); a disconnect that does not end fails the open. D8 corrected. Test: without
   the fix the reopened session's first call fails "Session not found for sessionId".
3. (tests) **`lateFor`'s rule and the client comparison in `heldElsewhere` had no test** (49396f9): a resume that
   answers after its bound while another handle holds the id on the runtime is not disconnected; a handle on
   another runtime does not hold the id on this one. The seeds "lateFor ignores heldElsewhere" and
   "heldElsewhere ignores the client" each fail their test now.

Its backlog: (a) is A2 above; (b) is in D8; (c), `currentAgent` going stale, was cheap and is done (277832e):
`agent.getCurrent()`'s answer is used as it is, a missing list too, and `agent.select`'s answer only while that
read fails (`sdk-backend-config.test.mjs`).

## The merge of `feat/sdk-backend` (`55b1849`, 2026-12-04)

2b598e4. Conflicts in `sdk-backend.mjs` `setConfigOption` (the select's answer for `currentAgent` is kept after the
switch chain's unchanged and refused checks; the recreate's `#setCarried` goes through it, so a carried agent
sets it too), the double (its MCP section beside the to-do read wait; `plan.readSqlTodos` counts the reads beside
the MCP methods; both header paragraphs), and three test files (both sides' tests kept). Nothing broke: the whole
unit suite, 2313 tests, 2285 pass, 21 skipped, 7 `EPERM`; the whole UI-check suite, 143 `ok` (the baseline
table). The MCP reads at the start and the open and the switch chain need nothing of the open and close rules
(a handle main drops is never started). `from-update.test.mjs` passes as merged (`PLAYED` needed no new kind).
With it, B1's leftovers (a495e65).

## The merge of `feat/sdk-backend` (`c0e51e0`, 2026-12-04)

8c2f2fd. Conflicts in `sdk-backend.mjs` (the handle keeps `currentAgent` and gets `pendingQuestions`; the create
again of a turnless session takes the question handler and keeps `lateFor` and the open's registration),
`main.mjs` (`resumeSession`/`openSession` take `inPlace` and `retry`), the double (the session's `questions` map
beside the detach and to-do read fields) and `from-update.test.mjs` (`PLAYED` lists `todosRead` and `ask`).
Then, a commit each: the Setup save of an open session passes the user's restart (`reopenInPlace` `retry`,
aa1dbfd); `session-prompt-edit` reads the new Setup words (2992067); the Schedules page's late close event
(e418f32, D10); the re-review's findings (above); the runtime log and env file (1d3c133).

Runs: the UI checks of the merged areas (header and context, Setup and the command repair, the permission card in
the drawer, every `fallback-*`, `reopen-while-resuming`, `child-command-*`, `child-config-retry`, `dead-view`,
`held-e2e`, `failed-load-settles`): 35 `ok`, 1 `FAIL` (`session-prompt-edit`, the old Setup words), then `ok`.
The whole unit suite after the merge: 2185 tests, 2158 pass, 20 skipped, 7 `EPERM`; after the fixes: 2189 tests,
2161 pass, 20 skipped, 8 fail: the 7 `EPERM` and `job-runner.test.mjs` "abort({ force: true }) kills a job that
ignores SIGTERM at once" ("took 1577 ms" against its 1500 ms, while UI checks of other agents ran; it passes
alone; nothing of this branch touches the job runner). The whole UI-check suite: see the baseline table.
Nothing of the questions of the agent (4.4), setup in place or the live Context change has a UI check of its own
yet: `2026-12-04-sdk-user-input-deferred.md` D1, `2026-12-04-sdk-setup-in-place-deferred.md` A2 and
`2026-12-04-sdk-context-live-deferred.md` A3 list the Phase 4 checks to add after this branch (a separate task).
