# Session activity while subagents run

Remaining findings from the cross-review in `5d5e3ed`, updated for `codex/integration-session-activity`.
The branch uses the SDK agent IDs and the session activity snapshot from `1e21665`, plus the keeper
guard and rescheduling from `595421f`. The Comms turn clock and the interrupted sync task mark are fixed.

## A. Worth doing first

### A1. The broker can receive activity changes out of order

In `electron/main.mjs`, `reportActivity` publishes idle when the last subagent finishes. An autonomous
turn may start immediately afterwards. The two requests from `RelayClient.state` in
`extension/copilot-relay/relay-client.mjs` (around line 157) can finish in either order. The broker
could show idle for the rest of the turn. Serialize state posts per client or number them and have the
broker reject outdated updates. Cover the case with a delayed first request and a reconnect.

### A2. An approved self-close or self-delete can stop background work

In `electron/renderer/app.js`, `actionCard` waits for `whenIdle()` before reporting and executing the
action. `checkIdle` checks the local busy flag and the queue. Background agents and autonomous turns can
still be active. Decide whether to wait for all work or explicitly warn about stopping it. If the action
waits, check again on activity changes and just before executing it. See also A1 and A2 in
[the session actions backlog](2026-12-11-session-start-actions-deferred.md).

## B. Window and wording

- In `electron/renderer/app.js`, `setBusy` and `cancel` keep Stop and Esc disabled during autonomous
  turns and while only subagents run. The README documents this. Before enabling Stop, clarify that a
  session abort can end all subagents and decide which work the user expects to cancel.
- `refreshBg` counts SDK agents even before an activity group exists. The `bgEl.onclick` handler has no
  destination if only nested or silent agents remain. Consider a plain count until a group can be shown.
- The dot may briefly go idle between the final agent and a following autonomous turn. Consider a short
  delay on the visual transition only. Keeper eligibility still needs the actual SDK state.

## C. Small behaviour

- In `electron/main.mjs`, `keeperFacts` blocks pings and compaction while agents run. The cache may expire
  before the last agent finishes. `keeper.replan` respects the remaining time and the usual catch-up limits.
  A ping can consume a completion notification or abort the session on a tool call, so the delay is intentional.
- The supplied session has an earlier abort at 10:56:10 UTC on 2026-12-14, with 15 cancellations and no
  associated keeper ping identified. The record does not establish who requested the abort. Consider
  logging a short cancellation source at `cancelTurn` in `electron/main.mjs` without logging user content.

## D. Tests and housekeeping

- The Windows Electron checks use a scripted SDK. A live Copilot session running past a keeper deadline
  and other platforms remain unverified. The installed app and the supplied session were left untouched.
- `scripts/ui-check/checks.mjs` exercises a window reload during background work, a synchronous Stop and
  delayed keeper actions. The fixtures still rely on timed pauses. Further cases for `reportActivity` and
  `SessionView.setActivity` include an event from a replaced handle, an agent failure, process exit while
  agents run and a keeper ping staying out of the visible turn clock.
- The other review reported an intermittent failure under load in `electron/test/job-runner.test.mjs`,
  “a background grandchild holding the pipes does not delay or change the result”. It passed on reruns.
