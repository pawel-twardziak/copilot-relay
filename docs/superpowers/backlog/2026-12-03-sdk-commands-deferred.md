# The SDK backend, third wave (tasks 3.9a, 3.15, 3.30): deferred findings

Branch `feat/sdk-commands`, on `feat/sdk-backend` (`93aa79e`): Copilot's slash commands and their list, the keeper's
compaction and the mid-turn send on the SDK path. Code: `electron/backend/sdk-commands.mjs` (new, pure:
`commandNames`, `commandCall`, `stripAnsi`, `invokeOutcome`, `compactedText`), `electron/backend/sdk-backend.mjs`
(`SdkSession`: `#listCommands`, `#showCommands`, `#readCommands`, `command`, `compact`, `#untilEnd`, `#link`,
`#interrupt`), `electron/main.mjs` (`sessions:prompt`, `attach`, `keeperRun`) and a comment in `cache-keeper.mjs`.

Tested on the fake SDK and the scripted runtime through the real `createCopilotRuntime`
(`electron/test/sdk-backend-commands.test.mjs`, `sdk-backend-midturn.test.mjs`), the pure module in
`sdk-commands.test.mjs`, and main by reading its text (`main-sdk-backend.test.mjs`). The whole suite ran once at
the end on this machine: 2054 tests, 2028 passed, 19 skipped, 7 failed, all of them the known symlink EPERM tests
(five in `file-access.test.mjs`, two in `history.test.mjs`). `job-runner` "timeout kills the whole tree" and
`scheduler` "abortAllSync…" passed in that run. No scripted runtime was left running.

Reviewed 2026-12-03 (Opus 5.5, high): nothing had to be fixed before the merge; 16 of 18 seeded faults were caught.
Fixed after the review: a slash command a person types in the relay page was queued as an ordinary relay item
(`app.js`, `command: false`), so the renderer could deliver it mid-turn; main then ran it through
`commands.invoke`, which interrupts nothing, while the renderer had marked the running task interrupted and later
sent its "continue" prompt for nothing (an extra paid turn; a Stop of that task no longer showed "Stopped."). Such
an item is now a command and waits for the end of the turn as a typed one does (text check in
`main-sdk-backend.test.mjs`). The rest of the review is in the items below.

What is open:

## A. Worth doing first

1. **Nothing of this wave was seen in a window or on a real runtime.** The app was not started, there is no
   packaged build, and no real runtime ran (the brief forbids prompts on the paid quota). Not seen:
   - the command popup filled from `commands.list` (34 built-ins and the skills, design 4.3), and a typed command
     taking the `commands.invoke` path instead of going to the model as text;
   - `/compact`, `/usage`, `/context` typed by the user: which result kind each gives on this account and how the
     window shows it (one agent chunk without a message id, or a notice);
   - a skill's `agent-prompt`: that the runtime stores `displayPrompt` as the `user.message` content (the double
     does, the design's run says so), so the bubble, the replay, `countUserMessages` and a cut see the typed text;
   - the keeper's `history.compact` (see A2);
   - a mid-turn send against a real turn: the order of `abort`, the cancellation line and the second prompt's
     `user.message` (the double plays fixture `interrupt-queued`), and the renderer's switch at that line.
   - Proposal: task 3.32's live smoke test types `/compact`, `/usage` and a skill with input, lets the keeper
     compact once with short test times (`keeperTestTimes`), and sends a message during a tool call; task 3.31's
     UI checks on the double cover the popup, a `text` result, a dialog kind's notice and a mid-turn switch.

2. **What `history.compact` does to the session's turn state is not known.**
   - Where: `SdkSession.compact` (`sdk-backend.mjs` line 935), main's `keeperRun` (line ~439) and the `busy`
     listener in `attach`.
   - If the runtime runs the compaction as a turn (`assistant.turn_start`, `session.idle`), the handle reports
     `busy` for a turn the app did not start, and `attach` calls `keeper.activity` and `keeper.turnStarted` for the
     keeper's own compaction. The double emits only `session.compaction_start` and `session.compaction_complete`.
   - A Stop does not end a compaction under way: `cancel()` clears the queue and aborts, but the `history.compact`
     call is waited for until the runtime answers (a close ends the wait). With ACP, `/compact` was a prompt that a
     cancel ended. A user prompt waits for it too (`keeper.whenIdle`).
   - Proposal: one probe run of `history.compact` with the event log (does a turn start, does `abort()` stop it,
     how long it takes on a long session); if it is a turn, `keeperRun` marks it so the `busy` listener leaves the
     keeper alone.
   - Half answered by fixture `compact.jsonl` (recorded with `history.compact({ trigger: "manual",
     customInstructions })`, `scripts/sdk-probe/scenarios-migration.mjs`): a compaction emits only
     `session.compaction_start`, ephemeral `model.*` events, `session.compaction_complete` and
     `session.usage_info`; no turn start, message, tool or idle event. So the turn rules never set `busy` for it and
     the `busy` listener does not take the keeper's own compaction for foreign work. The fixture's second compaction
     started during a user turn's deltas and completed after that turn's idle: the runtime runs `history.compact`
     alongside turns, so main's `keeper.whenIdle` and `busy` gating is what keeps them apart. Still open: whether
     `abort()` ends a compaction, and a Stop while one runs.

3. **The popup may now list commands the window cannot run.** The list is read with the built-ins
   (`includeBuiltins: true`, design 3.4), so built-ins that only open a terminal dialog (`select-subcommand`,
   `show-dialog`, `set-model`, `set-plan-model`) are offered, and choosing one gives "/<name> needs Copilot's own
   terminal interface.". What ACP's `available_commands_update` held is not known here.
   - Proposal: compare the two lists once on the same repository; if ACP had fewer, drop the dialog-only built-ins
     by name in `#showCommands` (the kind is only known after an invoke).
   - ACP listed about as many: `docs/superpowers/specs/2026-11-02-slash-commands-agents-design.md` says "~35
     built-in commands". So the popup keeps its size; only the dialog kinds now answer with a notice.
   - New risk: the 34 names the SDK lists were never recorded (`sdk-api-notes.md` gives the count only). One
     runtime carries every session of a command, so a built-in that acts on the whole runtime (exit, logout, login,
     if listed) would now reach the other sessions too; under ACP each session had its own process. Proposal:
     record the names in the next probe run and leave out the runtime-wide ones in `#showCommands`.
   - Recorded 2026-12-04 with a free call (CLI 1.0.119, `commands.list({ includeBuiltins: true, includeSkills:
     true })` on a new session; see the live turns backlog, `2026-12-04-sdk-live-turns-deferred.md`): 34
     built-ins, all `kind: "builtin"`: `add-dir`, `allow-all`, `permissions`, `autopilot`, `compact`,
     `blame`, `chronicle`, `context`, `cwd`, `env`, `every`, `after`, `fleet`, `index`, `init`,
     `list-dirs`, `mcp`, `memory`, `model`, `plan`, `plugin`, `rename`, `research`, `remote`,
     `reset-allowed-tools`, `review`, `rubber-duck`, `sandbox`, `security-review`, `session`, `share`,
     `skills`, `subconscious`, `usage`.
     - Aliases: `allow-all`/`yolo`, `autopilot`/`goal`, `cwd`/`cd`, `every`/`loop`, `model`/`models`,
       `session`/`sessions`.
     - Allowed during a turn (`allowDuringAgentExecution`): `add-dir`, `allow-all`, `permissions`,
       `autopilot`, `context`, `env`, `every`, `after`, `list-dirs`, `model`, `plan`, `rename`,
       `reset-allowed-tools`, `session`, `share`, `usage`.
     - `exit`, `logout` and `login` are not listed. Which of the 34 act beyond the session is not known.
       Candidates by name: `plugin` and `mcp` (user-wide configuration); `allow-all`, `permissions` and
       `reset-allowed-tools` (the permission state, per session or per runtime); `memory`, `share`, `remote`
       and `sandbox`; `init` (writes into the repository); `every` and `after` (scheduled prompts).
     - Proposal unchanged: check those before the popup offers them. The live turns test prints the names on each
       run.

## B. Window and wording

1. **Two dialog kinds carry what the window could use** (`invokeOutcome`, `sdk-commands.mjs` line 58): `set-model
   { model }` could go to the header's Model select (`setConfigOption`), and `set-plan-model { message }` has a
   confirmation line to show. Both give the design's "needs Copilot's own terminal interface." notice now.
2. New texts: "/<name>: done." (a `completed` or `text` result with nothing to show), "/<name>: Copilot gave no
   prompt to send." (an `agent-prompt` with an empty `prompt`), and the keeper's compaction line "Compacted
   conversation history and removed N messages." / "Compacted conversation history." (only read by the keeper's
   notice, never shown as it is).
3. A command's text result is one agent chunk without a message id: it is not stored, so a reopen does not show
   it again. What ACP's load showed for a command's output is not known.
4. The chunk and the notice of a command are emitted before `command()` resolves; that the renderer gets them
   before the IPC answer of `sessions:prompt` (so `chainEnded` and the turn's `dropTurn` see the reply) was not
   checked in a window.

## C. Small behaviour

1. **Decisions the design does not state** (the coordinator adds them to the design):

   The command list:
   - Read once after a create, beside the first config read (`start()` waits for both, each bounded by
     `configReadMs`), and emitted at the end of `start()`. Read after a replay beside `getEvents()` and emitted
     after the title and the plan, before `start()` resolves. Read again on the `commands` signal
     (`commands.changed`, `session.skills_loaded`), coalesced.
   - Only a list that differs from the last one sent is emitted; the first emitted list is never empty (an empty
     list only clears one that was sent, as the plan does).
   - A list read that fails or does not answer warns (`[sdk] commands.list: …`), tells the lease on a lost
     connection, and keeps the window's list; main then sends `/x` as prompt text, as before any list came.
   - The list reaches main before `sessions:new` answers (config backlog C10); main's `attach` already holds the
     entry, and the renderer keeps the last list per session for a view made later (`app.js`, `lastCommands`).

   Main's choice (`commandCall`, `sdk-commands.mjs` line 33):
   - Names and aliases match case-insensitively, leading slashes dropped; main passes the list's own name.
   - The input is the text after the name and the first run of white space, with its newlines; the whole text is
     trimmed first. `/name/x`, `//name` and `/ name` are prompts.
   - A command takes no images: `promptBlocks` is skipped, so an image mention in its input stays text.
   - Over ACP (`capabilities.commands` false) every text stays a prompt.

   `command()` (`sdk-backend.mjs` line 892):
   - `commands.invoke` runs outside the send chain and the cancel gate. An `agent-prompt` is sent through the
     chain with a fresh `clientTurnId`, so it waits behind a send under way and settles like a prompt.
   - `displayPrompt` falls back to `/<name> <input>` when the result has none; `mode` goes as `agentMode`; a
     `mode` or `runtimeSettingsChanged: true` reads the config options again.
   - Terminal codes are removed even when `preserveAnsi` is set; `markdown`, `entry.type`, `entry.url`,
     `prefillInput` and `reservationToken` are not used.
   - A Stop while the invoke waits does not end the wait (nothing can cancel an invoke); its `agent-prompt` is then
     not sent and the command resolves `"cancelled"`. A text result is still shown.
   - A close or the runtime's end rejects a waiting invoke or compaction with the end's error (`#untilEnd`); a
     late answer is dropped.

   `compact()` (`sdk-backend.mjs` line 935):
   - Blank instructions send `{}`; `success` is only `success === true`; `tokensRemoved`, `summaryContent` and
     `contextWindow` are not used; `trigger` and `tokenLimit` are not sent.
   - The text on success is in the words of ACP's `/compact` reply, so the keeper's notice still reads the count
     (`compactedNotice`, `cache-keeper-runner.mjs`). `keeperRun` (`main.mjs` line 461) takes it only when no reply
     streamed, so the ACP path is unchanged; a failure without text gives main's "Copilot did not confirm it.".

   The mid-turn send (`#link` line 482, `#interrupt` line 524):
   - Only a prompt sent while one of the backend's runs gets `mode: "enqueue"`; every other send has no mode.
   - The interrupt is skipped while a Stop's gate is shut (the Stop stops both prompts).
   - A Stop waits for an interrupt under way as for a `send()` (`#underWay`, at most `cancelWaitMs`, then given
     up); a close gives it up at once. A failed interrupt warns and tells the lease on a lost connection; the
     second prompt then runs when the first turn ends.

2. The race of the design's section 4.2 stays (turns backlog C3, design backlog A7): when the first turn ends
   between `canInterrupt` and the runtime's handling of the interrupt, the second prompt is shown as cancelled.
3. A Stop while an interrupt is under way: the interrupt reaches the runtime before the Stop's clear and abort, so
   a second turn shorter than the gate's clear and abort runs to its end (seen on the double with a short turn;
   the test uses a long one).
4. Any `prompt()` while a prompt of the backend runs now interrupts it. In the app only the renderer's mid-turn
   delivery does that (commands are not delivered mid-turn: a typed one is marked a command, and since the review
   a person's slash command from the relay page too); a command's `agent-prompt` sent while a prompt runs
   would interrupt it too.
5. A command typed while another client's turn runs is invoked at once; what the runtime does then is not known,
   and `allowDuringAgentExecution` is not consulted.
6. `/rename` without a name reaches `commands.invoke` (design 4.3); `/rename <name>` stays the renderer's.
7. A prompt file is not in the list, so `/<prompt file>` goes to the model as text (design 4.3). Whether ACP ran
   prompt files as commands is not known.
8. The turns backlog's C8 (a command that makes a root `assistant.message` with no idle after it leaves `busy` on)
   is still not seen: the double's invoke emits no events.

## D. Tests and housekeeping

1. **Additions to the double** (`electron/test/fixtures/sdk/scripted-runtime.mjs`): the scenario option
   `commandResults: { name: result | (input) => result }`. Its names are listed by `commands.list` as built-ins
   (one of the double's own built-ins is listed once), and `commands.invoke` answers the given result first; a
   function may throw. Test: "commandResults: the scenario's own commands are listed as built-ins…" in
   `scripted-runtime.test.mjs`.
2. **Test helpers and files.**
   - `spyRpc` (`sdk-backend-helper.mjs`) also records and can answer the rpc's own calls (`interruptMainTurn`).
   - New: `sdk-commands.test.mjs`, `sdk-backend-commands.test.mjs`, `sdk-backend-midturn.test.mjs`.
   - Changed in `sdk-backend.test.mjs`: the first test leaves `available_commands_update` out of its comparison
     with the translator; the replay's kinds end with it; "the members not built yet" expects `commands: true` and
     no longer rejects `command` and `compact`; "two prompts in a row…" and "the cancel gate…" answer the
     interrupt with `interrupted: false`, so their second prompt stays queued as they mean.
   - `sdk-backend-orders.test.mjs`: the fake session answers `commands.list` and `commands.invoke`.
3. **Merge with `feat/sdk-history`:** both branches change the capabilities line of "the members not built yet
   answer honestly" in `sdk-backend.test.mjs` (`commands` here, `nativeHistory` there) and the "Built so far"
   comment of `sdk-backend.mjs`; take both.
4. **What only text checks cover in `main.mjs`** (`main-sdk-backend.test.mjs`): the `sessions:prompt` route, the
   names kept in `attach`, and `keeperRun`'s text. The renderer's handling of a command's reply is not run.
5. **Not verified on a real runtime:** the list after a create and after a replay; `commands.changed` and
   `session.skills_loaded` as the signal; the result kinds beyond those the design ran (`agent-prompt`, `text`,
   `completed`); `history.compact` (A2); `interruptMainTurn` beyond fixture `interrupt-queued`; a skill with its own
   `mode`.
6. **Not run:** the packaged Electron app, Linux and macOS, the UI checks (task 3.31).
7. No hand-made fake tests for the interrupt: the double with `spyRpc` answers covers `interrupted: false`, a
   failure, a slow and a missing answer, and the Stop and close during them.
8. **Seeded faults no test kills** (review): dropping `#lostIf` after a failed invoke; sending a command's
   agent-prompt outside the send chain (no test shows it waits behind a `send()` under way, which C1 claims). The
   interrupt without a give-up is caught only by the Stop test: "close while the interrupt never answers" still
   passes with the chain's link left pending (a leak no outside test sees).
9. Confirmed by reading (review): a Stop during an interrupt cannot pull back an interrupt already sent (C3);
   `#interrupt` publishes `#underWay`/`#giveUp` synchronously after the send's `finally`, so `cancel()` cannot miss
   it, and the `#gate` check skips the interrupt when a Stop overtook the mid-turn `send()`.
10. When a Stop overtakes an invoke, the agent-prompt's `notice` and the config refresh still happen, and its
    `reservationToken` is never finalised; what that does on the runtime is not known.
