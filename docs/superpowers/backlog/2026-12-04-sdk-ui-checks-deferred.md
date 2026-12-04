# The UI checks on the SDK double: deferred findings

Branch `feat/sdk-ui-checks`, on `feat/sdk-backend` (b5bbb73). Task 3.31 of the ACP to SDK migration (plan
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`, inventory rows T2 and T3, owner decision D6): the UI-check
driver launches the app on the SDK double, and the whole suite runs there.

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

`run.mjs` knows known failures now: a check with `knownFailure: "<backlog item>"` prints `known` when it fails and
does not fail the run; when it passes it prints `ok?` and fails the run, so that the item is looked at again. The run
ends with a line of counts and the time.

Fixed on this branch:
- **A close while the open of the same session waits for Copilot's resume** (`fix(sdk)`, `electron/main.mjs`
  `closedWhileOpening` ~695, `openSession`, `sessions:close` ~1069). The SDK open has no handle until the resume
  answers, so the close found no entry; the late open then attached, replayed into the next open's view (every
  message twice) and was overwritten in `open` without a close (lease and session held). Found by
  `reopen-while-resuming`. Test: `electron/test/main-sdk-backend.test.mjs` (main's text, as the other main tests).
- The scripted runtime: the pid file (above), and a scenario option `messagesRemoved` for `history.compact`
  (`electron/test/scripted-runtime.test.mjs`).

## Baseline: SDK double next to ACP

Windows 11 ARM64 (10.0.28000), Electron 45.2.1, Node 24.23.0, the same machine as the ACP baseline.

| Run | Check runs | Result | Time |
| --- | --- | --- | --- |
| ACP, `main` (ui-check-windows run 4) | 143 | 143 `ok` | 534 s |
| ACP, `main` (ui-check-windows run 3) | 143 | 143 `ok` | 542 s |
| SDK double, first run (the driver ported, the checks not yet) | 143 | 90 `ok`, 53 `FAIL` | 732 s |
| SDK double, the branch as committed (2026-12-04) | 143 | 137 `ok`, 0 `FAIL`, 6 `known`, exit 0 | 574 s |

The six `known` are A1 (five) and A2 (one). Check by check the double is about as fast as ACP (within 10 %); the
run is 40 s longer. After that run only two assertion messages changed: `dead-view` and `fallback-dead-dont`
passed again on their own. No `electron.exe`, scripted runtime or broker of a run was left, nor a `ui-check-*`
folder in `%TEMP%`.

Unit tests: `node --test --test-timeout=120000 electron/test/*.test.mjs`: 2115 tests, 2088 pass, 20 skipped, 7 fail,
all `EPERM` from `symlinkSync` (the machine's 7 known failures).

## A. Worth doing first

1. **A delegated child's first prompt gets no reply-fallback note** (known failure of `fallback-card`,
   `fallback-off`, `fallback-midturn`, `fallback-replay`, `fallback-settings`).
   - What happens: main reads the relay tools of the session's agent from `events.jsonl` (`relayToolsOf` ~1412,
     `fallback:note` ~1449, `relay-tools.mjs` `agentRelayTools`). On the SDK path Copilot writes that file from
     the first turn on, or at the disconnect of a session named at its create (design 4.6; the double does so,
     `markStored` / `storeAtDetach`). `createChild` (~1239) sets the child's agent before its task prompt, so the
     `subagent.selected` with the agent's tools is not in a file yet when the window asks for the note:
     `relayToolsAfterSet` (`fallback.mjs` ~48) waits up to 2 s (`AGENT_EVENT_WAIT_MS`), then answers "both tools",
     and the first prompt goes without the note. The child's view also gets no "Forwarded replies" switch during
     that turn (`fbCannot`, `app.js` ~3104, is set by the note).
   - What still works: after the first turn the file exists, and the turn-end forward finds the agent's tools. Run
     once with the note assertion taken out (not kept): `fallback-card`, `fallback-midturn`, `fallback-replay` and
     `fallback-settings` passed; `fallback-off` still timed out on the switch during the child's turn.
   - Foreseen by `2026-12-04-sdk-turnless-deferred.md` D5 and `2026-12-03-sdk-history-deferred.md` B4; this is the
     first run that shows it in the window.
   - Proposal: on the SDK path read the current agent's tools from Copilot, not from the file: `agent.getCurrent()`
     answers an `AgentInfo` with `tools` (rpc.d.ts). A handle method (`agentTools()`) for `fallback:note` and
     `relayToolsOf`, the file read kept for ACP until task 3.33. Needs a live run first: the names a real agent file
     gives in `tools` (`relay-report_result`, `relay/report_result`, a `relay/*` pattern) and whether a session
     without a turn has an `events.jsonl` at all (turnless D3).

2. **"Save and restart" with unchanged values cannot repair a dead view for 60 s** (known failure of
   `session-command-repair-unchanged`).
   - What happens: a failed start of a command is held for 60 s (`copilot-runtime.mjs` `failureHoldMs` ~59, `claim`
     ~292), also when its cause is gone (`2026-12-03-broker-sdk-design-deferred.md` C1). The check makes the
     command fail (its flag file missing), creates the flag, and presses Save and restart in Setup with nothing
     changed: the open gets the held error and the view stays dead. ACP started a new process on every open.
   - Proposal: an explicit restart by the user (Setup's Save and restart; the reopen of a dead view) drops the held
     failure of its command first (`runtime.forgetFailure(command)`, through the backend), while automatic starts
     (delegated children, the session list, the quota) keep the hold. Then remove `knownFailure` from the check.

## B. Window and wording

1. **The Setup dialog still says that saving restarts Copilot.** On the SDK path a change of the session's prompt
   is applied live (`options.update`, design 4.5): no restart, the status line says "Session prompt changed (no
   restart needed).". The dialog's note ("Saving restarts this session's Copilot. The history stays.",
   `app.js` `RESTART_NOTE`) and its button ("Save and restart") are ACP's words. A command change still reopens
   the session (another command, another runtime). `session-prompt-edit` and `prompt-applied` keep asserting the
   old words. Proposal: the note and the button by what changed (the prompt alone: "Saving applies the new prompt
   to this session."; the command: the restart words).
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
2. **Two opens of the same session at once, with no close between them**, still attach both: the second replaces
   the first's entry in `open` without closing it (the fix above covers a close between them). The window does not
   open a session twice; turnless D6 lists the same race. Proposal: after the resume, a session already in `open`
   gets this open's handle stopped and the answer `alreadyOpen`.
3. **A runtime holds every session of its command**: killing it in `dead-view` and `fallback-dead-dont` ends the
   parent's session as well as the child's (design D4); the checks look at the child only. The Settings command's
   runtime also runs beside a session's own command (the session list, the quota), so `child-command-inherited` no
   longer asserts one runtime.
4. **The keeper's compaction is `history.compact`** with its instructions (design 4.4), not a `/compact` prompt:
   the keeper checks read the runtime's request log; the count in the notice comes from the scenario's
   `messagesRemoved: 4` (the measured runs removed 3 and 7).

## D. Tests and housekeeping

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
3. **`panel-scenario.mjs` changed** (it feeds most checks): a pause of 100 ms after each plan step, so that the
   async to-do read lands before the next tool, as it does against Copilot, whose next model call takes far longer
   (without it the plan landed after the turn, and `stop-marks` and the baselines saw one work group); and the task
   `t5` comes complete in one `tool_call`, where ACP's replay order sent its update first (SDK events are in order;
   from-update turned the early update into a stray tool "tool"). The ACP case of an update before its call is no
   longer in a UI check.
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
   - native fork and truncate on the runtime's stored history, no hand-written `events.jsonl`:
     `prompt-applied`, `session-command-fork-delete` (a turn first: Copilot forks only a stored session),
     `fallback-truncate`;
   - a stored history written as the runtime keeps it (`writeStoredSession`), opened directly:
     `replay-ends-at-bottom`, `failed-replay-ends-at-bottom`;
   - no replay on a refused resume (B4): `failed-load-settles`, `failed-replay-ends-at-bottom`,
     `content-jump-failed-open`; the error words (B5, B6): `held-typed`, `held-typed-queue`,
     `new-session-start-error`, `new-session-start-stopped`;
   - the keeper (C4): `keeper-ping-not-now`, `keeper-compact`, `keeper-prompt-waits`, `keeper-switch-off`;
   - the account's model list (C1): `child-config-retry`;
   - processes found by argument (D1): `new-session-start-deadline`, `signal-kills-copilots`;
   - known failures: A1 (five `fallback-*`), A2 (`session-command-repair-unchanged`).
5. **The content checks still write `events.jsonl` by hand** over the runtime's own file (`seedHistory`,
   `content-search-*`, `content-jump-*`). It works (the runtime reads its store at a resume), but the file lacks
   the runtime's ids and bookkeeping. Proposal: `writeStoredSession` there too.
6. **The ACP agent's `.gitignore` entry stays** in `changesRepo` (`.scripted-agent.json`), so that the changes
   checks' commit is unchanged; drop it with the ACP agent in task 3.33, as well as the scenario comments that still
   name `scripted-agent.mjs`.
7. **`run.mjs` still prints `ok` for a check that returns early on the platform** (ui-check-windows A2): the three
   POSIX-only checks pass on Windows without checking anything, on the double as before.
