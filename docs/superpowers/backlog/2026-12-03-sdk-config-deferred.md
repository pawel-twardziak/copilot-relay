# The SDK backend, second wave (tasks 3.12 to 3.14, 3.18 to 3.21, 3.29, and the state of 3.4 and 3.6): deferred findings

Branch `feat/sdk-config`, on `feat/sdk-session`: the config options and their sets, the context tier, the session
prompt and command, the name, the title and the to-do rows after a replay, the `todos` signal, and the keeper's
inputs on the SDK path. Code: `electron/backend/sdk-backend.mjs` (`SdkSession`), `sdk-options.mjs` (`cutName`),
`electron/main.mjs`, `context-tier.mjs` (`withContextOption`), `session-setup.mjs` (`saveSetup`),
`copilot-command.mjs` (`RUNTIME_ARGS`), both copies of `child-command.mjs`, and two lines of the renderer
(`app.js`, `prompt-editor.js`).

Tested on the fake SDK and the scripted runtime through the real `createCopilotRuntime`
(`electron/test/sdk-backend-config.test.mjs`, helpers in `sdk-backend-helper.mjs`), on the hand-made fake of
`sdk-backend-orders.test.mjs` for the orders the double cannot produce, and by reading main's text
(`main-sdk-backend.test.mjs`). The whole suite ran once at the end on this machine: 1964 tests, 1938 passed, 19
skipped, 7 failed, all of them the known symlink EPERM tests of the file-access and history tests.

Reviewed 2026-12-03 (Opus 5.5, high): nothing had to be fixed before the merge; 32 of 36 seeded faults were
caught. Fixed after the review: the stored tier (two file reads in main) was read for every live event, streamed
deltas included, where only a root `session.model_change` needs it; a root model or mode change now wins over the
last `getCurrent()` / `mode.get()` answer until the next read succeeds (before, a read that failed after the change
left the old model for good, and the next effort or tier switch named it and undid the change); a test that a
sub-agent's `assistant.idle` sends no queued switch again; the double import of `sdk-options.mjs`. The rest of the
review is in the items below (C9 to C12, D6, D7).

What is open:

## A. Worth doing first

1. **Nothing of this wave was seen in a window.** The app was not started, there is no packaged build, and no real
   runtime ran (the brief forbids prompts on the paid quota). Not seen: the header selects built from the SDK, the
   Context select showing `liveTier`, a refused switch's "not changed" line, the notices, the setup dialog applying
   a prompt without a restart, a long rename, the plan after a replay, the keeper after a turn of another client.
   - The UI checks were not run. Five of their asserts still expect ACP's arguments (`scripts/ui-check/checks.mjs`
     lines 378, 4249, 4259, 4658, 4716: `["--tag", …, "--acp", "--stdio"]`), so they fail on the SDK backend
     until task 3.31 moves the checks to the double.
   - Proposal: task 3.31's checks on the double (`COPILOT_RELAY_SDK_MODULE`), at least one each for a model and an
     effort switch during a turn, Copilot's own tier change (the double's `switch` step), a prompt-only setup
     change, and a rename longer than 100 characters.

2. **A model switch that the runtime refuses because of its tier blocks the model change.**
   - Where: `sdk-config.mjs` `setCall` and `SdkSession.setConfigOption`.
   - Analysis: every switch names the session's tier (design 4.5). The design leaves open whether a model without
     a long context window refuses such a switch or applies it without the tier. When it applies it, the handle
     says so (`#tierKept`: a notice, and `liveTier` shows the default window). When it refuses, the model change
     never happens while the session has the long window, and the user sees only "not changed".
   - Proposal: measure it first (a probe run with a model without a long tier). If the runtime refuses, retry
     once without `contextTier` and give the tier-kept notice.

3. **A queued switch whose tier is dropped when it drains gets no notice.**
   - Where: `SdkSession.#tierKept` reads only an applied answer, and a deferred answer's `modelState` is the old
     state.
   - Analysis: a queued switch named the tier, and its drain's `session.model_change` carries `contextTier: null`.
     `liveTier` then shows the default window, so the Context select shows the difference, but no line says why.
   - Proposal: in `#track`, when `pendingSeen` ends `pending`, compare the drain's `contextTier` with the tier the
     queued params named and give the same notice as `#tierKept`.

4. **The keeper treats another client's turn like the user's.**
   - Where: `main.mjs`, `attach`, `handle.on("busy")`, and `keeperFacts`.
   - Analysis: while the handle is `busy` the keeper does not ping (good). When that turn ends, the keeper starts a
     new pause with that turn's checkpoint and may ping later, so a session that a terminal keeps using is kept
     warm by the app too. Under ACP such turns were not seen at all, and the keeper went on with its own pause.
   - Proposal: an owner decision. One option: no pause after a turn that was not the app's while `checkInUse`
     reports another client.

## B. Window and wording

1. **The setup dialog still promises a restart.** `okLabel` is "Save and restart" and the note (`RESTART_NOTE` in
   `renderer/app.js`, pinned by `checks.mjs` 27, 4580 and 4603) says "Saving restarts this session's Copilot." A
   prompt-only change no longer restarts on this path. The status during the save is still "Restarting Copilot with
   the new setup…". When it is applied live it becomes "Session prompt changed (no restart needed)."
   Settled on `feat/sdk-setup-in-place` (task 4.7, 2026-12-04): "Save", a note that names what restarts, a status that
   names a restart only for a new command; what is left is in `2026-12-04-sdk-setup-in-place-deferred.md`.
2. New lines of this wave, for a wording pass:
   - "Copilot did not set the long context window for X: the session runs with the default context window."
     (`#tierKept`)
   - "The switch to m-b (high, long_context) asked for during the turn was not applied: …" (`#resendPending`).
     It uses the raw tier id.
   - "Copilot cannot switch the context window of this session right now. Try again." (`LIVE_TIER_LOST` in
     `main.mjs`)
   - "The model of this session is not known yet: send a prompt first." (from `sdk-config.mjs`, for an effort
     before the first turn)
   - "The name can't be empty." (also thrown by the handle)
   - The confirmation text is in two places (`CONFIRMATION` in `sdk-backend.mjs` and `sdk-config.mjs`).
3. **The plan after a replay is one "Plan" block at the end of the history.** ACP's load showed each plan at its
   turn.
4. **The hints name the headless flags** (`--headless --no-auto-update --port 0`). The broker (`src/`) still starts
   its own sessions with `copilot --acp --stdio`. Its copy of the validator now refuses the headless flags too:
   both copies must stay byte-identical.
5. **A delegated child's "Unknown model" error can list `""`.** `delegation.mjs` `resolveConfig` lists the select's
   values, and that list includes `""` ("Default") while the child's model is not known.

## C. Small behaviour

1. **Decisions the design does not state** (the coordinator adds them to the design):

   Config options:
   - The config reads run in parallel, and each answer is applied as it arrives. The whole read is bounded by
     `configReadMs` (10 s, a new dependency of `createSdkBackend`). A failed read keeps the old value, warns, and
     tells the lease on a lost connection.
   - `start()` waits for the first read, for a create and for an open (where it runs beside `getEvents()`). Its
     answer carries the options. `config_option_update` is emitted only after that, and only when the options or
     `liveTier` changed since the last one. A change of `liveTier` alone sends the same options again, so main
     rebuilds the Context select.
   - Refreshes are coalesced: a burst of signals reads twice at most. A set waits for the read under way and for
     one more.
   - A model switch applied with another tier than it named gives a notice from `setConfigOption`, and a
     `{ refused }` from `setContextTier`. In both cases `liveTier` shows the tier the session got.
   - A switch sent again at the root `assistant.idle` that fails or is not applied gives a notice naming the
     switch, and the options show what runs.
   - `capabilities.liveContextTier` is "a model is known or queued". `capabilities.images` is false only when that
     model's `capabilities.supports.vision` is `false`.

   Context tier:
   - The handle reads main's stored tier through `tierOf(sessionId)`, a new parameter of `createSession` and
     `openSession` (main passes `sessionTier`). It falls back to what it learned itself: the create or resume
     tier, a successful `setContextTier`, its own `tier` events.
   - `withContextOption` has a fourth parameter, `liveTier`. It is used only when Copilot's options have no
     context option of their own, so ACP is unchanged.
   - A live tier set that the handle answers with `{ reopen }` is refused by main (`LIVE_TIER_LOST`) and the
     stored tier is put back. It does not turn into a reopen.

   Session prompt and setup:
   - `setPrompt("")` sends `instructions: { directories: [] }` and keeps no folder.
   - A live prompt change goes through `saveSetup`'s new `live` step, only when the command is unchanged and the
     session is open. A failure of that step only warns; it and an ACP handle's `{ reopen }` restart the session
     with the saved prompt. The guards still refuse during a turn.
   - `RUNTIME_ARGS` is exported from `copilot-command.mjs`. The validator refuses every app flag also in its
     `--flag=value` form. That includes `--acp=…` and `--stdio=…`, which it accepted before.

   Name:
   - `rename` trims, cuts to 100 UTF-16 units, drops a high surrogate left at the cut, and trims the end. An empty
     result is refused by the handle too. The create option uses the same `cutName`.
   - A delegated child is created with its name and is still renamed to the relay's final name, also when the
     two are the same: one more `name.set`.

   The state after a replay:
   - It is emitted before `start()` resolves, as part of the replay, so main's replay filter and the changes
     tracker treat it as replayed.
   - The title comes from `name.get()`. Without a name it comes from `getSessionMetadata(id)`, its `name`, then
     its `summary`.
   - The plan is emitted only with entries. A later empty list is shown, to clear the one shown before.
   - The reads run beside `getEvents()` and are bounded by `configReadMs`.

   `busy`:
   - `busy` ({ busy }) is a new handle event. `keeperFacts.busy` reads `handle.busy`.
   - When `busy` turns on, main calls `keeper.activity`, and `keeper.turnStarted` when the keeper is on. When it
     turns off, main calls `usage.refresh` and `keeper.turnEnded`.

2. **The plan after a replay can be swallowed.** `cache-keeper.mjs` `createReplayFilter` drops `plan`
   (`TURN_CONTENT`) after a keep-alive ping, so a history that ends with a ping turn shows no plan after its replay.
3. **The model shown can lag a live change by one read** only for an answer that was already under way when the
   change came: a root model change replaces the model of the last `getCurrent()` answer at once (`#track`), and
   the refresh the `config` signal starts reads again. A `getCurrent()` sent before the change and answered after
   it still puts the old model back until that next read.
4. **Done in `feat/sdk-commands`** (task 3.9a): `available_commands_update` after create, after a replay and on
   the `commands` signal; `capabilities.commands` is `true` (see `2026-12-03-sdk-commands-deferred.md`).
5. **`assistant.usage.cacheExpiresAt` (F8) is not used.** The keeper reads the expiry from
   `session.usage_checkpoint` in `events.jsonl`, as before. The fixtures have that checkpoint before
   `assistant.idle`, so it is in the file when a prompt settles.
6. **Main's `renaming` filter stays for ACP.** An SDK rename gives no reply line.
7. **A delegated child's stored tier is not there for a moment.** Between its create and main's `tiers.set`,
   `tierOf` gives the Settings default. No switch or `tier` event can happen in that time.
8. **The double's `name.get` returns only a name the user set** (`scripted-runtime.mjs`). Whether the real one
   returns Copilot's own title is not known. The handle's fallback reads `client.getSessionMetadata`, whose
   `SessionMetadata` has no `name` in SDK 2.0.1 (`types.d.ts`): only the summary can come from there, so an
   auto-name that `name.get()` does not return is lost. The design says "the list entry" (`rpc.sessions.list`:
   name, else summary). Proposal: take the title from the list entry of this session (`SdkSession.#readState`).
9. **A set can wait longer than "two reads at most".** `coalesced` makes a caller who arrives during a run wait for
   every extra run, so under a steady stream of `config` signals a set can wait past 2 × `configReadMs`.
10. **The live events of a new session reach main before `sessions:new` answers.** `#start` hands out the held
    events before the first config read (up to `configReadMs`, 10 s). It matters once task 3.9a sends
    `available_commands_update` after a create. **For the command list, checked in `feat/sdk-commands`:** main's
    entry exists by then, and the renderer keeps the last list for a view made later (`lastCommands`).
11. A `#readConfig` answer that arrives after close is applied to the handle's state (harmless: `#build` checks
    `#gone` and emits nothing).
12. Comments: `sdk-config.mjs` (around lines 108 and 322) says the backend shows a queued switch with
    `withCurrentValue`; it uses `pending` in `buildConfigOptions`, and `withCurrentValue` is unused. `CONFIRMATION`
    is defined twice (B2).

## D. Tests and housekeeping

1. **Additions to the double** (`electron/test/fixtures/sdk/scripted-runtime.mjs`), each with a test in
   `scripted-runtime.test.mjs`:
   - The scenario option `startupModel`: a session whose model option has the value `""` runs on no named model
     until its first prompt. Then a root `session.model_change { previousModel: null, newModel, source: "startup",
     contextTier }` comes before the `user.message`. Test: "startupModel: a session on no named model learns it at
     its first prompt…".
   - The step `{ switch: { modelId?, contextTier?, reasoningEffort?, source = "automatic" } }`: Copilot changes
     the model state by itself, and one root `session.model_change` tells it. The shape is a guess: no run showed
     such a change. Test: "a switch step: Copilot changes the model state by itself…".
   - Not added: a model without a long context window. The tests answer `switchTo` in the double's place
     (`spyRpc` in `sdk-backend-helper.mjs`).
2. **The test files changed shape.**
   - The helpers of `sdk-backend.test.mjs` moved to `sdk-backend-helper.mjs`, with a new `spyRpc` (it records the
     session RPCs and can answer one in the double's place).
   - The fake session of `sdk-backend-orders.test.mjs` answers the config, name, plan and options calls, and the
     fake client answers `listModels` and `getSessionMetadata`.
3. **Not verified on a real runtime:**
   - that `options.update` with a new instructions folder reaches the next turn. What `directories: []` does is
     stated by the SDK's types (`rpc.d.ts`, `SessionUpdateInstructionOptions.directories`): null and omission are
     the same, and `[]` clears only the SDK's own contribution, which is what `setPrompt("")` means;
   - a model without a long tier;
   - a queued tier switch;
   - Copilot changing the tier or the model by itself (the sources `automatic`, `agent`, `plan_mode`);
   - that the headless runtime's `session.usage_record` lines carry the figures `readLastContext` reads. The
     double writes them without figures, so the meter's file fallback is untested on this path.
4. **What only text checks cover in `main.mjs`** (`main-sdk-backend.test.mjs`):
   - `viewConfig` with `liveTier`, `tierOf: sessionTier`, `LIVE_TIER_LOST`;
   - the live `setPrompt` step, rename's return value, the child's `name`;
   - the `busy` wiring and `keeperFacts.busy`.

   The renderer's "Session prompt changed" line is not run.
5. **Not run:** the packaged Electron app, Linux and macOS, the UI checks. The known failures of the whole suite
   here are 7 symlink EPERM tests. `job-runner.test.mjs` "timeout kills the whole tree" and `scheduler.test.mjs`
   "abortAllSync…" can fail under load; both passed in the final run.
6. **Seeded faults no test kills** (review): `#effectiveTier` ignoring `tierOf` (only the handle's known tier),
   and `setContextTier` not updating the known tier: no test makes the stored tier and the handle's tier differ.
   Proposal: a test where main's stored tier changes behind the handle and a root `model_change` brings that tier.
7. The ordering of answers against events assumes the SDK calls `onEvent` synchronously from the transport's
   notification handler (vscode-jsonrpc 10 handles one message per `setImmediate`); read, not measured.
