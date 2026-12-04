# The model switch dialog on the SDK path: deferred findings

Branch `feat/sdk-model-refused`, on `feat/sdk-backend` (31305e6). Task 4.1 of the ACP to SDK plan (B13, V10): a
model switch Copilot asks to confirm (the conversation is larger than the target's context window) becomes a dialog
with "Compact and switch", "Use the long context window (<n>)" when offered, and "Cancel"; it replaces the "not
changed" line (`configNotApplied`) on the SDK path. The flow is design section 4.5, "A model switch the conversation
does not fit", and section 6, "Set results" (`docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`). Line numbers
are as of this branch.

What was built:
- `electron/backend/sdk-config.mjs` (pure): `DECISIONS` (~383), `confirmationOf` (~396), `tokensText` (~411, the
  meter's `formatTokens`), `overflowText` (~419), `decisionCall` (~435).
- `electron/backend/sdk-backend.mjs`: `setConfigOption(id, value, { confirm })` (~1110) keeps the question and
  answers `{ configOptions, confirm }`, or without `confirm` answers it "cancel" and throws the reason;
  `confirmModelSwitch(confirmId, decision)` (~1296) with `#compactSwitch` (~1317), `#longContextSwitch` (~1358),
  `#decided` (~1373), `#lateOutcome` (~1414), `#ask` (~1427), `#dropConfirm` (~1435); the send chain waits for a
  compaction (`#link` ~685), a cut is refused meanwhile (`#refuseCut` ~1624), `busy` includes it (~389), Stop ends the
  wait (`cancel` ~759), `close()` answers an open question "cancel" before the disconnect (~1648);
  `capabilities.modelConfirmation: true`.
- `electron/context-tier.mjs`: `longContextSwitch` (~227). `electron/main.mjs`: `viewSet` (~136),
  `setConfigFollowing(…, opts)` (~1231), `sessions:setConfig` passes `{ confirm: true }` (~1773),
  `sessions:confirmModelSwitch` (~1791). `electron/preload.cjs`: `confirmModelSwitch`.
- The window: `electron/renderer/model-switch.js` (pure), the `#model-switch` dialog in `index.html`,
  `confirmModelSwitch` in `renderer/app.js` (~3093) and its call in the select handler (~3068), `goDead` closes it.
- The double (`electron/test/fixtures/sdk/scripted-runtime.mjs`, additive): the scenario's `overflow` (header),
  `overflowOf` (~865), `switchCompaction` (~877), the decisions in `"model.switchTo"` (~1023), and every switchTo
  recorded in `scripted-runtime.json` `switches`.

**No run of this code against the real runtime.** The facts it rests on are from the company PC's probe run of
2026-11-30 (CLI 1.0.117, `model-overflow`; the report stays on that machine, there is no fixture in the repo); no
model request was made for this task. Where the double plays something no run showed, its header says so.

## A. Worth doing first

### A1. Measure the dialog's three paths on CLI 1.0.119 (needs a paid run)

What no run has shown on the CLI this app uses now (1.0.119), each needing a conversation larger than a target's
window, so a few premium requests to fill it, and one more for the compaction:
- the question itself: that 1.0.119 still answers `confirmation_required` with the same fields, and when it sends
  `longContextLimit` (the 1.0.117 run's target offered none);
- the compaction: how long it takes, whether it counts as a premium request, the events it sends (the double plays
  `session.compaction_start` / `session.compaction_complete` with `trigger: "model_switch"` and the types' fields
  `switchTargetModel`, `targetPromptTokenLimit`, then `session.usage_info`; the figures in the dialog's line come
  from `compaction_complete`'s `preCompactionTokens` / `postCompactionTokens`), and whether the `switchTo` answers
  only after the compaction and the switch (the probe waited up to 240 s for the `model_change` after the call
  returned, so the answer may come first: then the handle's wait ends early, `#compacting` with it, and a prompt
  sent next could meet the compaction);
- the status of the decision's answer: `applied`, or `deferred`, or another; and what `"cancel"` answers (the double
  answers `cancelled`, a guess; the handle treats any non-question answer to a cancel as done);
- the long context path: `"cancel"`, then `switchTo` with `contextTier: "long_context"` and no decision, applies at
  once without a compaction, and the session then runs that tier (`getCurrent()`, `model_change`);
- whether the decision calls take the other fields the handle sends with them (`contextTier`, a queued
  `reasoningEffort`, `requireAvailable: true`): the probe sent only `modelId` and `compactionDecision`;
- what the runtime does with a `send()` while it compacts for a switch (the handle holds it back, so the app never
  sends one; a prompt from another client could), and whether `abort()` or `history.abortManualCompaction` stops
  that compaction (the paid live turns run 2 showed `abort()` does not stop `history.compact`).

Proposal: a probe scenario `model-overflow` rerun on the Pro account with a target that has a long context window
(both paths in one run: a fork for the long one, as the probe already does), plus a `switchTo` with the full
parameters; then adjust the double where it guessed and turn the guesses in the design into **[run]** marks.

### A2. A resumed session with no turn since its load switched without asking (FAIL on 1.0.117)

The 1.0.117 run: a copy resumed in a new runtime, with no turn since, switched to the small model without a
question, and the conversation then did not fit. The handle cannot tell this case: it gets `applied`. Analysis: the
runtime seems to learn the conversation's size from a turn (`usage_info`); before one it has no figure to compare.
Proposal: measure on 1.0.119 (with `runCompactionPreflight: true`, which the probe also tried); if it still
switches, the handle could compare the conversation's last known size (the meter's figure, `readLastContext`) with
the target's `maxPromptTokens` from the model list and ask itself before it sends the switch, or warn after it.

### A3. After a Stop the window shows the session idle while Copilot still compacts

`#compactSwitch` (sdk-backend.mjs ~1317): a Stop ends the wait at once (`{ stopped }`), main's `endPrompt` sets the
window idle, but the handle stays `busy` until Copilot answers the switch, and a prompt sent then waits in the send
chain without a word. Analysis: the window has no state for "Copilot works on something the app no longer waits
for"; the handle emits no `busy` event for it (main's keeper and meter would read it as a turn). Proposal: emit a
`notice` at the Stop ("Copilot goes on compacting; a message waits until it has switched"), or a `busy` event with a
kind main can tell apart, once A1 shows how long a compaction takes.

## B. Window and wording

1. **UI check to add after 3.31 lands** (the UI checks on the double; `scripts/ui-check/*` is 3.31's on another
   branch and was not touched here). The checks still run the ACP scripted agent, where `header-model-not-changed`
   (`checks.mjs` ~5103, scenario `electron/test/fixtures/scenarios/header-scenario.mjs`, `refuse.model:
   ["small-128k"]`) keeps passing: the ACP handle answers `modelConfirmation: false`. On the SDK double the same pick
   opens the dialog instead, so that check must become ACP-only (until 3.33) and a new one cover the dialog:
   `header-model-switch-dialog` with `overflow: { longContext: { "small-128k": 1000000 }, compactMs: 300 }`: pick
   the model; the dialog's title and text, Cancel focused, the long context button shown; Esc → no line, the select
   on the old model; pick again → "Use the long context window (1M)" → the Context select on 1M; pick a third time
   on a model without the offer → "Compact and switch" → the view busy with "Compacting the conversation for …",
   then the line "Model: …. Copilot compacted the conversation first (150k → 22k tokens)."; and Stop during the
   compaction (the "Stopped waiting" line, then the notice). The double records every switchTo in
   `scripted-runtime.json` `switches` for the check to read.
2. **No line for a cancel.** `ModelSwitch.outcome` says nothing for `{ cancelled }`: the select went back and the
   person chose it. A line ("Model not changed.") would match the ACP path's habit of saying so; left out as noise.
3. **The dialog's hint** ("Copilot first summarizes the earlier messages with a model request, which takes a while
   and cannot be undone. Cancel keeps the current model.") says nothing of the long window's price; the model list's
   `_meta.copilotUsage` names a model's multiplier but not a tier's. Proposal: add the long tier's cost once the
   catalog gives it (see `2026-12-04-sdk-model-catalog-deferred.md`).
4. **"Could not change Model: Copilot did not set the long context window for <id>: …"** names the model's id, not
   its name (`#tierKept` uses the snapshot's id, as for a tier switch). Cosmetic, and a case no run produced (an
   applied long context switch that kept another tier: the runtime would rather have asked again).
5. **Default focus is Cancel** (the dialog's `autofocus`): the other two answers cost something that cannot be taken
   back (a compaction is a model request that replaces the earlier messages with a summary; a long window may count
   more per request), so a stray Enter must not choose one. It is also the delete dialog's choice. If people find it
   slow, "Compact and switch" could take the focus when the long window is not offered.

## C. Small behaviour

1. **A switch Copilot asks to confirm during a turn** was not seen: a switch during a turn is deferred (`applied,
   deferred: true`), so no question comes then; what the runtime does at the drain of a deferred switch that does not
   fit is not known (the resend at the idle, `#resendPending`, would get `confirmation_required` and report "not
   applied" in a notice with the "cannot show yet" words). Proposal: when A1 shows it, let `#resendPending` hand the
   question to the window as a `confirm` event.
2. **Effort, tier and mode switches answered `confirmation_required`** keep their notice "… was not changed: Copilot
   asks for a confirmation that this window cannot show yet." (`outcomeOf`). A tier switch to a smaller window could
   ask in the same way; never seen. Proposal: route it through the same question when a run shows one.
3. **The runtime's end during a compaction** answers the window `{ refused: "Connection is disposed." }` when the
   lost connection is seen before the exit (then the exit's line follows), else rejects with "Copilot stopped …". The
   same holds for a live tier switch; both say something true, but two lines.
4. **A question still open when another view's dialog is open** is answered "cancel" with an error line
   (`confirmModelSwitch` in app.js). The dialog is modal, so this needs a question that arrives on its own; none does
   today (a question only answers a select change).
5. **Closing the window's tab (not the session) while the dialog is open** is not possible (the dialog is modal); a
   session closed by main (goDead) closes the dialog as a cancel, and the handle's `close()` sent the cancel.
6. **The keeper after a compaction for a switch**: main calls `keeper.replan` (as after a rename) and the meter reads
   again; the keeper's own checkpoint view of a history the runtime compacted was not checked (the keeper's own
   compaction is the closest case).
7. **The carry to a recreate and a delegated child's sets** never see a question (their session has no conversation);
   they answer it "cancel" and fail with the reason if one comes. `setCarried` turns that into its notice; a child's
   setup fails and is discarded.

## D. Tests and housekeeping

1. **Seeded faults**: each new test was checked by undoing its code (36 seeds, all caught; the script and the list
   were scratch files of the session).
2. **`sdk-backend-live.test.mjs`** asserts `modelConfirmation: true` now; it needs the real runtime and was not run
   here (no model request was allowed; the live smoke makes none, but it was not run on this branch).
3. **The double's guesses** (its header): the status of a `"cancel"` answer (`cancelled`), an unknown decision failing,
   the compaction's events for a switch and that an abort does not end them, and that a long window is offered only
   when it holds the conversation.
4. **The ACP path's line** (`configNotApplied`) and its tests stay until task 3.33 deletes ACP; its comment now says
   so.
