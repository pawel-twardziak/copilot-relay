# The model switch dialog on the SDK path: deferred findings

Branch `feat/sdk-model-refused`, on `feat/sdk-backend` (31305e6). Task 4.1 of the ACP to SDK plan (B13, V10): a
model switch Copilot asks to confirm (the conversation is larger than the target's context window) becomes a dialog
with "Compact and switch", "Use the long context window (<n>)" when offered, and "Cancel"; it replaces the "not
changed" line (`configNotApplied`) on the SDK path. The flow is design section 4.5, "A model switch the conversation
does not fit", and section 6, "Set results" (`docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`). Line numbers
are as of this branch after its merge of `feat/sdk-backend` 364f963 (the UI checks on the double, task 3.31) and
the fixes of the first review (section "Review" below).

What was built:
- `electron/backend/sdk-config.mjs` (pure): `DECISIONS` (~383), `confirmationOf` (~396), `tokensText` (~411, the
  meter's `formatTokens`), `overflowText` (~419), `decisionCall` (~435).
- `electron/backend/sdk-backend.mjs`: `setConfigOption(id, value, { confirm })` (~1306) keeps the question and
  answers `{ configOptions, confirm }`, or without `confirm` answers it "cancel" and throws the reason;
  `confirmModelSwitch(confirmId, decision)` (~1499) with `#compactSwitch` (~1520), `#longContextSwitch` (~1561),
  `#decided` (~1576), `#lateOutcome` (~1623), `#askSwitch` (~1638), `#dropConfirm` (~1647); the send chain waits for
  a compaction (`#link` ~866); a cut (`#refuseCut` ~1857), a model, effort or tier switch (`setConfigOption`,
  `setContextTier` ~1376) and a command (`command` ~1716) are refused meanwhile (`COMPACTING_TEXT` ~69), a cut also
  while a question is open; `busy` includes the compaction (~532), `modelQuestion` (~539) shows the open question;
  Stop ends the wait (`cancel` ~944), `close()` answers an open question "cancel" before the disconnect, or before the
  hand-over to a handle that holds the session too (~1892); `capabilities.modelConfirmation: true`.
- `electron/context-tier.mjs`: `longContextSwitch` (~227). `electron/main.mjs`: `viewSet` (~136), `waitsForUser`
  counts an open question (~440, read by `keeperFacts` ~445, the delete and broker:status), `resumeSession` answers
  it "cancel" for a window that opens the session again (~769), `setConfigFollowing(…, opts)` (~1292),
  `sessions:setConfig` passes `{ confirm: true }` (~1856), `sessions:confirmModelSwitch` (~1874).
  `electron/preload.cjs`: `confirmModelSwitch`.
- The window: `electron/renderer/model-switch.js` (pure), the `#model-switch` dialog in `index.html`,
  `confirmModelSwitch` in `renderer/app.js` (~3263) and its call in the select handler (~3238), `goDead` closes it.
- The double (`electron/test/fixtures/sdk/scripted-runtime.mjs`, additive): the scenario's `overflow` (header),
  `overflowOf` (~1140), `switchCompaction` (~1152), the decisions in `"model.switchTo"` (~1306), and every switchTo
  recorded in `scripted-runtime.json` `switches`.
- The UI check `model-switch-dialog` (`scripts/ui-check/checks.mjs` ~5246, scenario
  `electron/test/fixtures/scenarios/model-switch-scenario.mjs`), which replaced `header-model-not-changed` (below, B1).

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

`#compactSwitch` (sdk-backend.mjs ~1520): a Stop ends the wait at once (`{ stopped }`), main's `endPrompt` sets the
window idle, but the handle stays `busy` until Copilot answers the switch, and a prompt sent then waits in the send
chain without a word (a switch or a command meanwhile is refused with "Wait until Copilot finishes compacting the
conversation."). Analysis: the window has no state for "Copilot works on something the app no longer waits for";
the handle emits no `busy` event for it (main's keeper and meter would read it as a turn). The review (item R6 below)
adds what main misses at its end. Proposal: emit a `notice` at the Stop ("Copilot goes on compacting; a message
waits until it has switched"), and a `busy` event with a kind main can tell apart (R6), once A1 shows how long a
compaction takes.

## B. Window and wording

1. **The UI check (done after the merge of 3.31).** The UI checks run on the SDK double since 3.31, so
   `header-model-not-changed` (the ACP "not changed" line) opened the dialog and failed. No model switch on the SDK
   path ends in that line any more (a refusal throws, "Could not change Model: …"; a deferred switch shows the asked
   value), so the check was replaced by `model-switch-dialog`: the dialog's words, Cancel focused, Esc and Cancel
   (the select stays, no line), the long context window (the Context select follows, stored for the next start), an
   applied switch without a line, Compact and switch (busy with the status, then the line with 150k → 22k and the new
   model), the compacted conversation fitting (the next switch asks nothing), and Stop during a compaction (the
   "Stopped waiting" line, a pick meanwhile refused with the select back, then the late outcome's line); at the end
   the double's record of every `switchTo`, read once when all is quiet (the double writes its record by a rename,
   which a read at the same moment makes fail on Windows: an early version of the check that polled it broke the
   double's `switchTo` with EPERM). Two seeded faults were caught by it (main without `longContextSwitch`; Compact
   answered as Cancel). The check waits for a cancel's answer before its next pick: without that, the pick reached
   the handle first and replaced the question, and the cancel's `null` answer said "no longer open" (now silent, a
   unit test); one more flake, "timed out waiting for the long context line" with no line at all, came 4 times in
   about 40 runs before that wait and not in the runs after it; its cause was not found (the check now prints the
   dialog's state and the double's record when a line does not come). `configNotApplied` and its unit tests stay
   for an answer with an unknown status (D4); the header scenario lost its `refuse.model`, which only that check
   used. Open: the dialog's look (no screenshot baseline), and a check of the dialog when the view dies while it is
   open.
2. **No line for a cancel.** `ModelSwitch.outcome` says nothing for `{ cancelled }`: the select went back and the
   person chose it. A line ("Model not changed.") would match the ACP path's habit of saying so; left out as noise.
3. **The dialog's hint** ("Copilot first summarizes the earlier messages with a model request, which takes a while
   and cannot be undone. Cancel keeps the current model.") says nothing of the long window's price; the model list's
   `_meta.copilotUsage` names a model's multiplier but not a tier's. Proposal: add the long tier's cost once the
   catalog gives it (see `2026-12-04-sdk-model-catalog-deferred.md`).
4. **"Copilot did not set the long context window for <id>: …"** (the notice of a long context switch Copilot
   applied with another tier; the window's line is then "Model: <name>.") names the model's id, not its name
   (`#tierKept` uses the snapshot's id, as for a tier switch). Cosmetic, and a case no run produced.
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
8. **Two model picks in quick succession say "Model was not changed" falsely** (found by the UI check). The first
   pick's set reads the options again (`#refresh`) after its switch; when the second pick's switch has gone out by
   then, the answer carries the second model, and the window's `configNotApplied` compares it with the first pick's
   value: "Model was not changed: Copilot kept <second>. The session's context is probably too large…". Not new with
   this task (the same happens without a question, and on the ACP path), and it needs two picks within one switch's
   round trip; the catalog backlog's B4 (two quick selects flicker) is the same cause. Proposal: the renderer counts
   its select changes and skips the not-changed line (and the options) of an answer older than the last change; or
   the handle's set answers with the state its own switch left (the switch's `modelState`), not a later read. The UI
   check makes its picks one at a time (a turn between them).

## D. Tests and housekeeping

1. **Seeded faults**: each new test was checked by undoing its code (36 seeds, all caught; then 15 for the review's
   fixes, 14 caught, and 2 for the UI check, both caught; the script and the lists were scratch files of the
   session). Not caught: `#askSwitch` answering a question still open "cancel" before it keeps a new one (R1 below):
   defensive, no path reaches it now that a switch is refused while Copilot compacts (every other caller cancels the
   open question first).
2. **`sdk-backend-live.test.mjs`** asserts `modelConfirmation: true` (and `steering: true`, which the merged branch's
   copy lacked); it ran once on this machine after the merge (CLI 1.0.119, no model request): passed, and
   `~/.copilot/session-state` had 15 folders before and after.
3. **The double's guesses** (its header): the status of a `"cancel"` answer (`cancelled`), an unknown decision failing,
   the compaction's events for a switch and that an abort does not end them, and that a long window is offered only
   when it holds the conversation.
4. **The "not changed" line** (`configNotApplied`, `renderer/commands.js`) and its tests stay after 3.33 deleted ACP:
   on the SDK path it is left for a model answer with a status no run has shown, and it fires falsely for two picks
   in quick succession (C8). Its doc was rewritten for the SDK path (the 3.33 backlog's B3). After this merge main
   no longer checks for an ACP handle in `sessions:confirmModelSwitch` and `setConfigFollowing`; the handle's
   `modelConfirmation` flag is still read by `sessions:setConfig` (the 3.33 backlog's A2 may drop the others).

## Review (Opus 5.5, high, 2026-12-04)

The review of 28936f2 and 350366d: no must-fix; nothing starts a compaction without the user's click
(`compactionDecision: "compact"` only from `#compactSwitch`, from `confirmModelSwitch(…, "compact")`, from the
dialog's button; `pendingAfter` keeps only `SWITCH_FIELDS`; `#setCarried`, a child's sets and the setup's sets call
without `confirm`; `#lateOutcome` cancels a question after a Stop). Fixed on this branch:
- R1. A stopped compaction's late outcome cancelled the question the window showed: `#lateOutcome` drops only its
  own question (`this.#confirm?.id === out.confirm.id`), and `#askSwitch` answers a different open question
  "cancel" before it keeps a new one. Test: "a compaction whose wait a Stop ended is asked again while the options
  are read" (sdk-backend-orders.test.mjs).
- R2. While Copilot compacts for a switch, a model, effort or tier switch waited in `#switches` without a bound (the
  window's set hung without a line, a tier switch held `historyBusy`): now refused at once with "Wait until Copilot
  finishes compacting the conversation." (the select goes back). Test: "while Copilot compacts for a switch".
- R3. A slash command went out during that compaction (`command()` calls `commands.invoke` outside the send chain):
  a `/compact` after a Stop was a second model call. Now refused with the same words (a prompt still waits in the
  send chain). Same test.
- R4. An open question was invisible to the keeper (it could ping, or compact on its own, while the dialog was
  open): `waitsForUser` counts the handle's `modelQuestion`. Text test in main-sdk-backend.test.mjs.
- R5. A reloaded window lost the dialog while the handle kept the question: `resumeSession`'s `alreadyOpen` answers
  it "cancel"; and a cut is refused while a question is open ("Answer the question about the switch to <name>
  first."): a cut that shrank the conversation, then the later "cancel" `switchTo` naming the target, might apply
  the switch (not run). Tests in sdk-backend-config.test.mjs and main-sdk-backend.test.mjs.
- R7 (of the deferred list). An applied long context switch that kept another tier was reported `{ refused }`: now
  `{ applied, tierKept }`, the notice says which tier runs, the model is carried, main puts its stored tier back,
  the window says "Model: <name>.". Tests in sdk-backend-orders, context-tier and model-switch tests.
- The carry to a recreate after an applied "compact" or "long_context" answer had no test: added ("an applied answer
  is carried to a recreate as a select the app set").

Deferred:

1. **R6. After a Stop, main never sees the compaction end.** At the Stop main's `finally` in
   `sessions:confirmModelSwitch` runs `endPrompt`, `usage.refresh` and `keeper.replan` while the handle is still busy;
   nothing calls `replan` when the compaction ends (the handle emits no `busy` event), so the keeper stays idle until
   the next turn; `broker:status`'s `working` count leaves out `handle.busy`; a delete during it closes and deletes
   while the runtime may still compact. Extends A3. Proposal: the handle emits `busy` (with a kind, `compaction`) at
   the start and the end of `#compacting`; main's listener replans the keeper and refreshes the meter at its end,
   and `broker:status` and the delete count it as working.
2. **R8. A decision answered `deferred: true`** is unmeasured: `pendingAfter` queues the target without its decision,
   the resend at the idle would ask again, and a deferred "compact" says "compacted first" before any compaction ran.
   With C1 and A1: measure whether a decision can be deferred at all (no question comes during a turn).
3. **R9. The window.** A slow set can open the shared modal dialog over another session's view (the active view
   changed while the set was on its way), and the dialog does not name the session; after the answer, `setBusy(false)`
   may clear a busy state that a turn the relay started meanwhile set. Proposal: the dialog's title names the
   session when it is not the active view (or the view is activated first), and the view restores the busy state it
   found instead of clearing it.
4. **R10. Main's and the window's wiring is checked by source regexes only** (main-sdk-backend.test.mjs,
   model-switch.test.mjs's index.html part); the UI check `model-switch-dialog` now covers the main path end to end
   on the double (question, cancel, long context, compact, Stop, the refusal while compacting), not the reload's
   cancel (R5) or the keeper (R4).

## Re-review (Opus 5.5, high, 2026-12-04)

The re-review of the fix round (d2f3cbe): no must-fix; the seven fixes and the merge resolutions hold. Fixed on this
branch:
- RR1. A question no window shows stayed open: a pick, then a window reload while the set was on its way (the
  catalog read, the `switchTo`, the read after it); the new page's `sessions:open` found no question to cancel, and
  the `{ confirm }` answer went to the gone page, so the question blocked the keeper, counted as working in
  `broker:status` and refused a cut. Main now counts the window's page loads (`windowLoad`, the main frame's
  `did-start-navigation` that is not in the same document) and `sessions:setConfig` answers a question "cancel"
  itself when a load started since the set did (`main.mjs`, `sessions:setConfig`). Text test in
  main-sdk-backend.test.mjs; no UI check: the driver has no window reload (its `reload()` closes and reopens a view).
- RR2. After a Stop during a compaction, main's own refusals (the Context select and a Setup save through
  `restartGuards`, a rename, an MCP reload, a cut through `refuseWhilePrompting`) said "Wait until Copilot finishes
  this turn." with no turn running: `busyText` gives "Wait until Copilot finishes compacting the conversation." when
  the handle's new `compacting` getter says so. backend-seam.test.mjs checks that every such refusal asks
  `turnRunning`.
- RR3. Tests for seeds the re-review let through: a steered message during a compaction waits (`#link`); a close
  with a question open while another handle holds the session sends the cancel before the hand-over (`close()`);
  `modelQuestion` is null after the runtime's end (`#end`); and `#decided` now records the tier Copilot kept, not the
  long window, when a long context switch applied with another tier (only the fallback behind main's stored tier
  reads it), with its test.
- RR4. `setConfigFollowing`'s doc no longer speaks of an ACP handle.

Deferred:

1. **RR5. A delete with only a model question open** runs `cancelTurn` first (`sessions:delete`: `waitsForUser` is
   true), so the handle's `queue.clear` and `abort` go to an idle session, bounded by `DELETE_CANCEL_WAIT_MS`.
   Harmless: nothing is queued or running, and `close()` then answers the question "cancel". Proposal, if the extra
   calls matter: `sessions:delete` asks `turnRunning` and the permission/question counts, not the model question.
2. **A test of the double's record that polls it** makes the double's own write fail on Windows (EPERM on the rename
   of `scripted-runtime.json`): the UI check and the config tests read it once, at the end, and wait on what the app
   sees (the window, the client's call log). A note for later checks; the double could retry its rename instead
   (it may only change additively here).
