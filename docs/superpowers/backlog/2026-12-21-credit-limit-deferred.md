# Session credit limit (a per-session AI-credit cap, the card of a reached limit)

Findings of the task reviews of `feat/credit-limit` that are not fixed. Spec:
`docs/superpowers/specs/2026-12-21-credit-limit-design.md`, plan: `docs/superpowers/plans/2026-12-21-credit-limit.md`.
Line numbers are those of the branch when this file was written; `app.js` is `electron/renderer/app.js`.

## A. Worth doing first

- **A session whose Copilot ended with a raised, unanswered cut card delivers its queue when it is opened again**
  (`app.js` `goDead` ~4657, `openSession` ~4776). The dead view drops the card, and a click on the session in the list
  moves the queue to the new view unpaused, as for any dead session. The limit is raised, so Copilot runs it. Read in
  the code, not seen in a run. Setup on the dead view is a second way in (`restarted`, `reopenView`): there a held task
  without a queue goes out too. Proposal, about 3 lines for both: in `goDead`, before `dropLimitCard`, call
  `holdAfterLimitStop` for an open, cut and raised card; in `openSession`, carry `paused` over with the queue. The
  second line also keeps a queue paused by an ordinary Stop paused after a dead session is opened again (today it is
  released, and the comment at ~4768 says so): decide that on purpose and update the comment.
- **A view built again while the limit is not raised loses the chain of the cut turn** (`app.js` `reopenView` ~4922).
  Main's new state has no card, so the head of the queue goes out; Copilot blocks it for free and the card opens again.
  The cut chain is gone from main's new entry: after **Raise and continue** the first sender gets no forward. Proposal:
  keep the card and the chain in main over a restart of the same session.
- **The card can say a sender waits for a reply that cannot reach them.** Two paths:
  - main's card keeps `from` and `chain` of a chain ended by Stop or by an error (`main.mjs`
    `fallback:chainEnded` ~1910, `credit-limit.mjs` `createLimitState`). The window strips them
    (`forgetFallbackChain`), but after a window reload the "A message from … is waiting for this reply" line is back.
    Proposal: `fallback:chainEnded` clears `from` and `chain` of the session's card.
  - `cutInPlace` (`app.js` ~1524) sets `fbSeq = null` without `forgetFallbackChain`, so after a delete of messages the
    open card still names the sender. Main has ended that chain: `Continue.` then answers in no chain, and `chainPrompt`
    ignores the stale id (ruling R9, the card itself stays on purpose). Proposal: call
    `forgetFallbackChain(this.fbSeq)` there, and let main's card drop the chain as above.
- **Manual checks in the real app** (run `npm --prefix electron run copy-relay` first). No person has run any of them;
  the card and the field were checked on the scripted runtime only:
  - the whole flow against real Copilot with a session really over its limit (set 30 on a session that is near it);
  - a relay message that hits the limit gets its answer forwarded after **Raise and continue**;
  - the corporate PC (Windows, VS Code shim, Claude models): the `session.info` type `session_limits`, the refusal
    messages and the minimum of 30;
  - Windows and macOS (nothing was run there), and a packaged build.
- **Open questions about Copilot.** All but the fork need a crossed limit, which costs more than the live check's
  budget:
  - does a `history.compact` that **succeeds** while crossing the cap also give the `session_limits` info (the keeper
    would then end without `Keep cache: credit limit reached`, or a card would open for a compaction);
  - what a typed `/compact` does over the limit. It goes through `commands.invoke`, not `compact()`, so a refusal shows
    the runtime's own error and opens no card (ruling R4; `sdk-backend.mjs` `command` ~2083). If it is wanted,
    check `isLimitError` there as `compact()` does (~2175);
  - whether sub-agent calls count against the cap, and whether the runtime checks it between the calls of a long tool
    loop;
  - which limit and credits used a fork cut at an earlier message has;
  - runtime 1.0.126 and later: whether `session_limits_exhausted.requested` reaches SDK clients. If it does, the card
    should answer it with `ui.handlePendingSessionLimitsExhausted`.

## B. Window and wording

- The tooltip is **below** the field, not above as asked: the header is the window's top edge (ruling R12, spec
  amendment). The owner has not confirmed it yet.
- The card's focus rule is now written a third time (`app.js` `limitReached` ~3076, beside ~2987 and ~3313).
  Proposal: one helper.
- The field stays enabled while a live session's Copilot restarts in place; main refuses the value with "not open"
  (`app.js` `updateLimitField` ~2030).
- A keeper turn that hits the limit also shows the desktop notification (ruling R8: the spec names no exception;
  `main.mjs` `watchLimit` ~616), unlike the keeper's permission and question requests.
- Not this feature, pre-existing on `main`: a message sent about 6 s after the last turn is sometimes shown as two
  user bubbles, while it was sent and stored once (seen in 1 of 4 runs). A guess: the runtime's echo of the prompt
  (`app.js`, `user_message_chunk`) arrives while the view does not count it as pending.

## C. Small behaviour

Known behaviour, by ruling or accepted:

- A typed `/compact` over the limit shows the runtime's error and opens no card (R4, see A).
- A keeper turn over the limit notifies (R8, see B).
- A delete or edit of messages with a card open leaves the card; its chain id is stale and ignored (R9, see A).
- `Continue.` leaves the cache keeper alone (R11): if it never starts, the keeper stays off until the next turn.
- A queued message delivered mid-turn in the milliseconds between main's send of the limit and the window's receipt
  goes out and is blocked by Copilot; the card opens anyway.
- The queue and the interrupted task's state live only in the window: closing the session or reloading the window
  drops them.
- A rebuilt view has no card; a kept task's continue prompt goes out at once, is blocked while the session is still
  over its limit, and the card opens again. When the lost card was raised and unanswered, the queue is paused and a task
  without a queue is given up instead.
- A delete refused by main during a click on the card leaves the limit raised and the queue going, and `Continue.` not
  sent.
- After a limit could not be set again on a recreated (turnless) session, it stays carried and is tried again at the
  next recreate (`sdk-backend.mjs`, `#carry`, `#setCarried`).
- Every turn's end awaits `limit:get` (`app.js` `chainEnded`) with the view still busy. In that gap of milliseconds,
  with steering on and the queue off, Enter shows "Wait until Copilot finishes this turn." and the text stays.
- An approved close or delete of a session waits while the limit holds queued messages (`app.js` `checkIdle` ~1623,
  its caller ~3606).

Measured by the live check:

- A fork of the whole history takes the limit **and the credits used** of its source: a fork of a session near its limit
  starts near it. A fork cut at an earlier message was not measured (see the open questions in A).

## D. Tests and housekeeping

- No runner test with a switchable `optedOut` (a session blocked in its own ping or compaction, then released).
- A restart in place is checked only with a raised cut card (`limit-card-lost`), not with one that is not raised or a
  finished one.
- `limit-field` asserts the disabled field only for a dead view, not while deleting or resuming.
- No UI check for: a crossing turn that ends with an error (only the Stop path of the same code is checked), a
  context-window reopen, a delete that succeeds during the click (a refused one is checked), and the crossing of a turn
  nobody prompted.
- Full UI-check run of 2026-12-21 (Linux): 184 ok, 3 failed, also alone, all three known on `main`:
  `log-keeps-place [all]`, `action-card [off]`, `comms-narrow [off]`. `settings-page` passed.
- The scripted runtime: `session.start` carries `sessionLimits` only when the create options name it, which the app
  never does and no test covers; a prompt queued before the crossing and started after it is blocked but has already
  used up its scenario entry.
- `continueAtLimit` (`app.js` ~3125) leaves the view busy if `runPrompt` throws before its first await (no such case is
  known). Fix: a `.catch` on the call.
- `fallback:chainEnded` (`main.mjs` ~1910) could return early while the card is open and `cut`; today only the window
  keeps that chain open.

## Live check (2026-12-21, Linux, runtime 1.0.118-1, `@microsoft/copilot-sdk` 2.0.1)

`COPILOT_LIVE_TURNS=1 node --test electron/test/sdk-backend-limits-live.test.mjs` (this file alone), model
claude-haiku-5.5, the limit never crossed. Passed. It was run twice (the second time with the limit
set before the model, to see its effect alone): 0.42 and 0.20 AI credits, 0.62 together. The switch was
`COPILOT_LIVE_TEST=1` then; the test has not been run since the switch changed and two assertions were added (the
fork's id, the reopen as a resume).

- A limit of 30, a turn, close and open: the handle reports 30, so the live `session.resume` reaches `observeLimit`.
- Clearing gives no limit; a set of 10 is refused with "Minimum session limit is 30".
- A fork of the whole history of a session limited to 30: limit 30, the same credits used.
- A limit set before the first turn does **not** store the session: in a separate probe without a turn, with a limit of
  30 and without one alike, it was not listed and its resume was refused. Its event journal does read
  `session.session_limits_changed` while it is open.
- Not run, because the limit must be crossed: see the open questions in A.
