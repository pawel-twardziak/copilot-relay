# SDK probe, migration scenarios: deferred findings

**Sources:** the task review and the re-review of the fix round (both Opus 5.5, high) of
`feat/sdk-probe-migration-scenarios`: plan task 0.3 of `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`,
the scenarios in `scripts/sdk-probe/scenarios-migration.mjs`, step 7b of `model-overflow` in
`scripts/sdk-probe/scenarios-llm.mjs`, and `scripts/sdk-probe/selftest.mjs`. Every SDK call of the new scenarios was
checked against the type definitions of `@microsoft/copilot-sdk` 2.0.1. Line numbers are left out: the file is new
and will move; symbols and scenario ids are given instead.

**Fixed on the branch, so not listed below:**
- `rename`: the invalid-name tests ran before the resume check and could change the stored name.
- `settle()` could wait its whole timeout after any late event (a title, a usage update).
- `headlessRuntime()` left the runtime process running when the port line never came.
- One failed lettered part ended the whole scenario (`part()` now reports it and goes on).
- `cut-positions`: the "after a compaction" verdicts did not depend on a compaction having happened.
- `delete`: the verdict could pass with no evidence about `session-store.db`; only the `sessions` table was counted.
- `tier-persist`: the long-context detection missed `billing.tokenPrices.longContext`.
- `permission-abort`: a handler that never answers ran on the shared connection.
- `model-overflow` 7b: the `runCompactionPreflight` switch was sent with a question still open.
- Verdicts that were INFO for a definite "no" (steering) or FAIL for a model that never asked (plan mode).
- Gaps against section 5 of the API notes: a session without a permission handler, an unanswered request to leave
  plan mode, a session held through ACP seen from the SDK, the image limits the models declare.
- Report privacy: `slash-commands` kept aliases, input hints and command output of company skills.
- `client.getState()` does not exist (replaced by `client.ping()`).
- From the re-review: `model-overflow` 7b went on with a session that had not come back to the first runtime;
  `tier-persist` matched models by key name; `stopClient()` in `core.mjs` waited for `forceStop()` without a limit;
  one failed `createSession` in `permission-wait` left the other two sessions running; `settle()` trusted a failed
  `isProcessing` call; `delete` gave FAIL when the session list could not be read; the port line of the headless
  runtime needed a character after the number.

**Update 2026-12-03:** the scenarios ran on the development machine (SDK 2.0.1, CLI 1.0.119, a personal account
on the free plan, model `auto`). The answers are in section 6 of
`docs/superpowers/specs/2026-12-02-sdk-api-notes.md`. Four probe defects found by that run were fixed on
`fix/sdk-probe-first-real-run`: the cut position "before its reply" was an event that is not stored; the truncate
target on a copy was found by index; `commands.enqueue` was tried right after a compaction; a session without a
permission handler waited 180 s for an event that never comes. Item A1 below is therefore narrowed to what that
run could not reach.

## A. Worth doing first

0. **Not answered by the run of 2026-12-03, because the account has one model and no company setup.**
   - `tier-persist` (V5) was skipped: no model with a long context tier. `model-overflow` 7b (V10) was not run.
   - `attachments-limits`: no model without vision, and the models declare no image limits.
   - `list-metadata`: one stored session, so the speed with hundreds of sessions is not measured.
   - `slash-commands`: only built-in commands; no company skill or prompt file was listed or invoked.
   - `tool-shapes`: `auto` resolved to a model that edits with `apply_patch`; models with other edit tools were
     not seen.
   - Proposal: on the company PC run
     `node probe.mjs --only tier-persist,attachments-limits,list-metadata,slash-commands,tool-shapes --cwd <repo>`,
     and `model-overflow` with `--overflow` when the cost is acceptable.

1. **(Before 2026-12-03) Nothing here ran against the real SDK or the Copilot CLI.**
   - Where: all of `scripts/sdk-probe/scenarios-migration.mjs`, step 7b of `model-overflow`.
   - The development machine has no Copilot CLI and no installed SDK. What was checked: syntax, every call against
     the type definitions, and a run of each scenario against the fake SDK of `selftest.mjs`. The fake answers the
     way the types suggest, so it catches crashes and misspelt RPC names, not wrong assumptions about behaviour.
     `model-overflow` 7b is not covered by the self-test at all. The fake ACP process exits at once, so both ACP
     parts of `two-runtimes` ran only their error branch. The self-test was run on Windows only.
   - The fixes of the re-review round were checked by the self-test and by reading, not by a third review.
   - Proposal: the first company-PC run is `node probe.mjs --migration --cwd <repo>`; read every FAIL named
     "the part failed" first, they are probe defects rather than answers. Fix the probe before spending a
     second full run.

2. **Only a real run shows these; the scenarios record them as INFO or may give a misleading verdict.**
   - Whether the runtime compacts a small conversation at all (`cut-positions`, `compact`, `slash-commands`): the
     filler is 24k characters, which may still be under the runtime's own threshold.
   - Whether `send({ prompt: "/compact" })` ends with a `session.idle` (`slash-commands` (c) waits up to 180 s).
   - Whether `exit_plan_mode.requested` is emitted when a handler is registered (`plan-mode` (a) uses it to tell
     "the handler was skipped" from "the model never asked").
   - Whether the lock behind `sessions.checkInUse` is released on disconnect (`two-runtimes`).
   - Whether the runtime has its own permission timeout longer than 330 s (`permission-wait`).
   - What `--headless` prints at start on the installed CLI version (`headlessRuntime()` waits for
     `listening on port <n>`), and whether `taskkill /T /F` reaches the runtime behind an npm `copilot.cmd` shim.

3. **Result kinds of `commands.invoke` for a skill and for a prompt file are observed only with `--invoke`.**
   - Where: `slash-commands`, the first part (plan task 0.3a).
   - Without `--invoke <names>` the scenario invokes only `/compact`. Invoking a company command with no input may
     act, so it is the owner's choice.
   - Proposal: on the company PC name one harmless skill and one prompt file:
     `node probe.mjs --only slash-commands --invoke <skill>,<prompt> --cwd <repo>`.

## B. Window and wording

1. **The error of a runtime that fails to start carries 300 characters of its output.**
   - Where: `headlessRuntime()` (both error messages), and the same pattern in `Acp` of `lib.mjs`.
   - The output may name the account. It stays because it is the only diagnosis of a failed start; the owner reads
     the report before it leaves the machine.
   - Proposal: leave, or pass the output through the report's sanitizer for account names.

2. **`--only` silently wins over `--migration`.** Documented in the help text and the README; not combined.

## C. Small behaviour

1. **`listed()` reads the whole session list on every call** (nine calls in `rename` and `delete`). A filter by
   `cwd` would be faster, but how the runtime compares paths (case, real path on Windows) is not known, and a miss
   would read as "not listed". Proposal: switch after `list-metadata` has shown what `filter: { cwd }` returns.

2. **`settle()` still waits its whole timeout when a turn never reaches `session.idle`** (for example an open
   request that nothing answers). The callers bound it (`G.opt.turnTimeout`, twice that in `steering-tools` and
   `plan-mode`), so the cost is minutes, not a hang. Proposal: after the first real run, shorten the limits to what
   the turns needed.

3. **`attachments-limits`: `open()` is outside `attempt()`**, so a model that cannot be selected at session creation
   ends the scenario instead of being reported. Proposal: move the two parts into `part()`.

4. **Scenarios without lettered parts still end at the first throw** (`tier-persist`, `tool-shapes`, `cut-positions`,
   `compact`, `two-runtimes`, `runtime-death`). Their steps depend on each other, so this is by design; the report
   names the error.

5. **A part that throws is a FAIL, not an INFO.** The reviewer proposed INFO; FAIL was chosen so that an unanswered
   question is not overlooked in the report. The check name ends with "the part failed".

## D. Tests and housekeeping

1. **`selftest.mjs` checks names, not shapes.** An RPC path without a handler in the fake is reported
   ("RPC calls the fake does not know") and fails the run, but a wrong parameter name or a wrong result field is
   not seen. Proposal: when the SDK is installed, generate the fake's handler list from `rpc.d.ts`.
   The fake also hides three things by being too kind: its `forceStop()` returns at once, it emits `session.idle`
   after a `/compact` prompt, and its `model.list` entries carry no tier keys.

2. **`DEP0190` warning** ("Passing args to a child process with shell option true") from `Acp` in `lib.mjs` when the
   CLI is an npm `.cmd` shim (older code; `headlessRuntime()` already builds one command line).

3. **`README.md` run time and prompt count of the migration scenarios are estimates** (about 50 prompts, five
   compactions, 30 minutes). Proposal: replace them with the numbers of the first real run.
