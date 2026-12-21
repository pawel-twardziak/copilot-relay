# Session credit limit (a per-session AI-credit cap, the card of a reached limit)

Findings of the task reviews of `feat/credit-limit` that are not fixed. Spec:
`docs/superpowers/specs/2026-12-21-credit-limit-design.md`, plan: `docs/superpowers/plans/2026-12-21-credit-limit.md`.
Line numbers are those of the branch when this file was written; `app.js` is `electron/renderer/app.js`.

## A. Worth doing first

- **A rebuilt view with a raised, unanswered cut card sends paid work without a click** (`app.js` `reopenView`
  ~4916, ~4919, ~4946). After a raise from the header the card of a cut turn offers **Continue**. A delete that fails,
  or a restart in place, rebuilds the view: main's new state has no card, so nothing holds, and the queued messages and
  the interrupted task's continue prompt (`taskHeld`) go out at once. The limit is raised, so Copilot runs them.
  Proposal: when `old.limitCard` is open and raised, rebuild with the queue paused (the "▶ resume" button), and drop
  the held task when there is no queue, as `holdAfterLimitStop` does.
- **Stop here on a finished card racing a raise lets the queue go** (`app.js` `stopAtLimit` ~3168-3186). When the
  limit is raised elsewhere under the click, main answers `false`, and that answer can overtake the `session:limit`
  event. `this.limitCard` is then still set, no pause is put on the queue, and the event that follows releases it: a
  queued message is sent although you clicked Stop here. Proposal: on `false`, read `limit:get`, apply the view, then
  call `holdAfterLimitStop` if the card is gone.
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
- **Open questions about Copilot.** Answering them needs a crossed limit, which costs more than the live check's
  budget:
  - does a `history.compact` that **succeeds** while crossing the cap also give the `session_limits` info (the keeper
    would then end without `Keep cache: credit limit reached`, or a card would open for a compaction);
  - what a typed `/compact` does over the limit. It goes through `commands.invoke`, not `compact()`, so a refusal shows
    the runtime's own error and opens no card (ruling R4; `sdk-backend.mjs` `command` ~2083). If it is wanted,
    check `isLimitError` there as `compact()` does (~2175);
  - whether sub-agent calls count against the cap, and whether the runtime checks it between the calls of a long tool
    loop;
  - runtime 1.0.126 and later: whether `session_limits_exhausted.requested` reaches SDK clients. If it does, the card
    should answer it with `ui.handlePendingSessionLimitsExhausted`.

## B. Window and wording

- The tooltip is **below** the field, not above as asked: the header is the window's top edge (ruling R12, spec
  amendment). The owner has not confirmed it yet.
- The card's focus rule is now written a third time (`app.js` `limitReached` ~3076, beside ~2989 and ~3309).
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
  over its limit, and the card opens again (see A for the raised case).
- A delete refused by main during a click on the card leaves the limit raised and the queue going, and `Continue.` not
  sent.
- After a limit could not be set again on a recreated (turnless) session, it stays carried and is tried again at the
  next recreate (`sdk-backend.mjs`, `#carry`, `#setCarried`).

Measured by the live check:

- A fork takes the limit **and the credits used** of its source: a fork of a session near its limit starts near it.

## D. Tests and housekeeping

- No runner test with a switchable `optedOut` (a session blocked in its own ping or compaction, then released).
- No behavioural test of a restart in place with an open card.
- `limit-field` asserts the disabled field only for a dead view, not while deleting or resuming.
- No UI check for: a raise landing under a **Stop here** click, a crossing turn that ends with an error (only the Stop
  path of the same code is checked), a context-window reopen, a delete of the session during the click, and the
  crossing of a turn nobody prompted.
- Full UI-check run of 2026-12-21 (Linux): 184 ok, 3 failed, also alone, all three known on `main`:
  `log-keeps-place [all]`, `action-card [off]`, `comms-narrow [off]`. `settings-page` passed.
- The scripted runtime: `session.start` carries `sessionLimits` only when the create options name it, which the app
  never does and no test covers; a prompt queued before the crossing and started after it is blocked but has already
  used up its scenario entry.
- `sdk-backend-limits-live.test.mjs` is switched on by `COPILOT_LIVE_TEST=1`, as the plan says, but it spends AI
  credits, unlike the other test with that switch (`sdk-backend-live.test.mjs`, "no model requests"). Proposal: move
  it to `COPILOT_LIVE_TURNS=1`.

## Live check (2026-12-21, Linux, runtime 1.0.118-1, `@microsoft/copilot-sdk` 2.0.1)

`COPILOT_LIVE_TEST=1 node --test electron/test/sdk-backend-limits-live.test.mjs`, model claude-haiku-5.5, the limit
never crossed. Passed. It was run twice (the second time with the limit set before the model, to see its effect alone):
0.42 and 0.20 AI credits, 0.62 together.

- A limit of 30, a turn, close and open: the handle reports 30, so the live `session.resume` reaches `observeLimit`.
- Clearing gives no limit; a set of 10 is refused with "Minimum session limit is 30".
- A fork of a session limited to 30: limit 30, the same credits used.
- A limit set before the first turn does **not** store the session: in a separate probe without a turn, with a limit of
  30 and without one alike, it was not listed and its resume was refused. Its event journal does read
  `session.session_limits_changed` while it is open.
- Not run, because the limit must be crossed: see the open questions in A.
