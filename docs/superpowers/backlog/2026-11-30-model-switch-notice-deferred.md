# Model switch notice: deferred findings

**Sources:** the task review (Opus 5.5, high) of `fix/model-switch-notice`, and the investigation before it: Copilot CLI
1.0.118-1 `cli-main.js` (`case "set-model"`), the native `runtime.node` (`src/native/acp/config_options.rs`), and
`copilot-sdk/generated/rpc.d.ts` (`ModelSwitchToParams`, `ModelSwitchToResult`, `ModelSwitchConfirmation`).

The fix: when Copilot answers a header model change without applying it, the session shows a system line saying so
and giving the likely cause (`configNotApplied` in `electron/renderer/commands.js`, used in the select change
handler in `electron/renderer/app.js` `setConfig`). Line numbers were taken at the review and may drift.

**Fixed on the branch, so not listed below:**
- The line is for the model only. Another option (mode, permissions) may be answered first and applied a moment
  later through a `config_option_update`, which would have read as a refusal.
- The wording says "a larger context window if that model has one": a target model without a long-context tier only
  gets past the limit with /compact.

## A. Worth doing first

1. **Handle the CLI's confirmation properly (compact / long context / cancel), not only report it.**
   - Where: the whole ACP path, `sessions:setConfig` → `setConfigOption` (`electron/main.mjs`) →
     `session/set_config_option`.
   - ACP cannot do it. `session/set_config_option` takes only `{ sessionId, configId, value }`, and the native ACP
     layer has no extension methods. The CLI gets `status: "confirmation_required"` with `confirmation
     { targetModelDisplayName, currentTokens, targetLimit, longContextLimit? }` from `session.model.switchTo`, and
     answers it with `compactionDecision: "compact" | "cancel"`. For a larger window it calls "cancel" and then
     `switchTo` again with `contextTier: "long_context"`.
   - Proposal: do it as part of the SDK migration (session `copilot-sdk-vs-acp-probe`; probe scenario
     `model-overflow` on `feat/sdk-probe-model-overflow`). Use `rpc.model.switchTo`, not `session.setModel()`, which
     returns nothing. Until then, an in-app dialog could offer "Compact and switch" (/compact, then set again) and
     "Larger window" (the live context switch, then set again), based on the line this fix adds.
   - **Done on the SDK path by task 4.1** (branch `feat/sdk-model-refused`, 2026-12-04): the model switch dialog
     ("Compact and switch", "Use the long context window (<n>)" when offered, "Cancel"), through
     `rpc.model.switchTo` and `compactionDecision`; see design section 4.5 ("A model switch the conversation does not
     fit") and what is still open in `2026-12-04-sdk-model-switch-dialog-deferred.md`. The ACP path keeps this
     line until task 3.33 deletes ACP.

## B. Window and wording

1. **A "Model is still X" line written during a turn can go out of date.**
   - Where: `configNotApplied`, the `busy` branch (`electron/renderer/commands.js`).
   - If Copilot defers the switch and applies it when the turn ends, the select follows through
     `config_option_update`, but the line stays in the log. The wording says "may switch", so it is not wrong, only
     stale. Proposal: leave it, or remove or rewrite the line when a later `config_option_update` shows the requested
     model.

## C. Small behaviour

None.

## D. Tests and housekeeping

1. **Manual check on the corporate PC (open).** This machine's Copilot account lists only `auto`, so the real refusal
   was not reproduced. Load a long session, pick a model whose window it does not fit, and check that the select
   goes back and the line appears. Unverified so far: that ACP answers with success and the old `currentValue`, rather
   than with an error (an error shows the existing "Could not change Model: …" line instead) or with no
   `configOptions` (then no line appears). `main.log` does not record the `sessions:setConfig` answer, so it cannot
   tell.
2. **Manual check, during a turn:** change the model while a turn runs and check whether Copilot defers the switch
   (the "Model is still" line, then the select follows when the turn ends) or applies it at once.
3. **The UI check covers only the idle path.** `header-model-not-changed` (`scripts/ui-check/checks.mjs`) does not
   cover the `busy` wording, and it shows that an applied switch adds no line by waiting a fixed 300 ms. Since the
   UI checks run on the SDK double (task 3.31) it was replaced by `model-switch-dialog` (task 4.1, backlog
   `2026-12-04-sdk-model-switch-dialog-deferred.md` B1); the ACP line has no UI check left until 3.33 deletes it.
4. **`schedules-page` UI check is flaky:** it failed once in a full run ("timed out waiting for Schedules from the
   notification"), then passed twice alone, both with and without this fix.
