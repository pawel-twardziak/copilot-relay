# Session credit limit: a per-session AI-credit cap set in the header, a chat card when it is reached

Design (project), approved by the owner 2026-12-21.

## Intent

The owner pays for Copilot in AI credits and wants to keep the cost of the sessions **they sit at** in check. Each
session gets its own credit limit, typed into a small field in the session's header. When the session reaches it,
the chat shows a card with the limit and the credits used, and asks whether to raise the limit and go on or to stop
here for now.

The limit is enforced by Copilot itself (approach 1 below), not by the app: the app sets it, shows it, and turns
Copilot's "limit reached" into the card.

## What Copilot does (probe of 2026-12-21)

Measured live on this Linux machine through `@microsoft/copilot-sdk` 2.0.1, runtime 1.0.118-1 (the version the SDK
started from `~/.local/bin/copilot`), models claude-haiku-5.5 and claude-opus-5.5. These facts, not the SDK docs, are
what the design builds on:

- **The limit:** `execution.limits.maxAiCredits`. It can be given at createSession and changed on a live session
  with `session.rpc.options.update({ execution: { limits: { maxAiCredits } } })`. `limits: null` clears it. The
  current value comes back as `sessionLimits` in the data of `session.start` and `session.resume`, in
  `session.session_limits_changed` events (`{ sessionLimits: { maxAiCredits } | null }`), and from
  `session.rpc.metadata.snapshot().sessionLimits`.
- **The runtime refuses** a value below 30 ("Minimum session limit is 30 AI credits.") and a value not above the
  credits already used ("This session has already used 8.42 AI credits. The session limit must be above 8.42.").
  `options.update` then rejects with that message.
- **It is a soft cap.** The runtime checks it between model calls, so one call can go far over it: with a cap of 30,
  one opus call left the session at 47.26.
- **Over the cap, a turn makes no model call.** Through the SDK no `session_limits_exhausted.requested` event comes.
  The turn writes `session.info` with `infoType: "session_limits"` and the message "Session limit reached. Increase
  or unset the session limit to continue.", then `assistant.turn_end` and `session.idle`. The reply is empty. The
  turn's `user.message` *is* stored in the history. When the cap is crossed during a turn, the `session.info`
  comes right after the call that crossed it, in the same turn.
- **`history.compact` is refused over the cap** ("Session limit reached. Increase or unset the session limit to
  continue.").
- **The limit and the credits survive** a runtime restart and resume. They do not reset on compaction. The used
  credits (`usage.getMetrics().totalNanoAiu / 1e9`) include compaction calls.

Not verified: sub-agent calls counting against the cap; the check between calls of a long tool loop (only the
crossing call followed by the info was seen); runtime 1.0.126; Windows and the corp PC.

## Goals

1. **Limit field in the header.**
   - **What and where:** a small number input in `.session-view .head`, right after `usageChip` (`app.js` ~616).
     It has no label: the placeholder is `limit`. Its value is the session's current `maxAiCredits`, empty when
     there is none.
   - **Commit:** blur commits the value, and so does Enter, which blurs the field. Esc puts back the current
     value and blurs. An unchanged value sends nothing.
   - **What a commit sends:**
     - a number sets the limit (`options.update`);
     - an empty field clears it (`limits: null`).
   - **Check before sending:** the renderer refuses a value that is not a positive number, is below 30, or is
     not above the credits used, with the reason in the tooltip (goal 2). The field goes back to the current
     value. A refusal by the runtime is handled the same way, with the runtime's message.
   - **The value stays with the session.** The runtime keeps it. When a session is reopened, the field shows the
     value from `session.resume`.
   - **When the field is disabled:** while the session is not open (a dead session, while it starts). A running
     turn does **not** disable it: the runtime takes the new value for its next call.
2. **The field's tooltip.**
   - **The tooltip itself:** a small custom tooltip, shown **below** the field (see the amendment) after about 400 ms of hover, and
     also on keyboard focus. The app's tooltips today are native `title`s, which cannot be placed or timed, so
     this one is new.
   - **Its content:**
     - the session's limit and the credits used (`Limit 50 AI credits · used 8.42`, or `No limit · used 8.42`);
     - `Minimum 30, above what is used`;
     - `Soft cap: one model call can go over it`;
     - `Empty: no limit`;
     - when a value was just refused: the reason, as its first line.
   - **Where the numbers come from:** the credits used are the usage view's figure. That is the
     `session.usage_checkpoint` of `events.jsonl`, the same as the usage chip's.
3. **The chat card when the limit is reached.**
   - **When it appears:** when a live turn of the session ends with the `session.info` `session_limits` (goal 4).
     It sits at the end of the conversation, like the question card. A replayed history does not show a card
     (goal 6).
   - **What it shows:**
     - title `Credit limit reached`;
     - the line `Limit 30 AI credits · used 47.26`;
     - the note that the cap is soft and one call can go over it;
     - a number field `New limit`, filled with `ceil(used + current limit)`, and at least `max(30, floor(used) + 1)`;
     - the buttons `Raise and continue` and `Stop here`.
   - **Two kinds of card.** The runtime gives the info after any call that crosses the cap, also after a complete
     answer (probe: the reply "BIG" was stored, then the info). The backend tells the two cases apart from the
     turn's events:
     - **cut**: the turn made no model call, or its last root `assistant.message` asked for tools
       (`toolRequests` not empty), so the work stopped mid-way. The card offers `Raise and continue`.
     - **finished**: the turn's last root `assistant.message` has no tool requests. Nothing waits, so the card
       offers `Raise limit` instead, which sets the limit and sends nothing.
   - **Raise and continue (cut):**
     - checks the field like goal 1 does: the value must be a number above `used` and at least 30;
     - sets the limit (`options.update`);
     - then sends `Continue.` to the session as an ordinary user message, shown as a user bubble. The model then
       answers the waiting message that hit the limit, or goes on with the work the cap cut off.
     - If the blocked turn belonged to a chain (goal 4a), `Continue.` goes into that chain.
     - If `options.update` fails, the card stays and shows the error. Nothing is sent.
   - **Raise limit (finished):** the same check and `options.update`, then the done line
     `Limit raised to 80 AI credits.`.
   - **Stop here:** closes the card with the line `Stopped at the credit limit (30 AI credits).`. The session stays
     open and idle. The owner can raise the limit in the header later and write on. A chain the blocked turn
     belonged to ends with no forward, and the done line adds `No reply was sent to <name>.`
   - **After any answer** the card becomes its done line, the way the question card does. One card at a time:
     a new `session_limits` info while a card is open replaces its figures and does not stack a second card.
   - **The card is kept by main** (like `pendingQuestions`), per session, until it is answered. A view rebuilt
     after a switch or a window reload shows it again. It is dropped when the session closes.
   - **A notification:** when the limit is reached in a session whose window is not focused, a desktop
     notification comes, the way `notifyIfUnfocused` does for a delegated session's question.
3a. **The message queue waits.** While a limit card is open, the session's message queue (`message-queue.js`:
    typed messages, relay messages, the continue prompt after queued messages) delivers nothing.
    - After `Raise and continue`, `Continue.` goes first, then the queue delivers as usual.
    - After `Raise limit` the queue delivers as usual.
    - After `Stop here` the queue stays held and visible. It is released when the limit is raised from the header
      field, or cleared.
    - Known limitation, unchanged by this work: the queue lives only in the window's memory, so closing the session
      or reloading the window drops it.
4. **The backend turns the info into a signal.**
   - **In the translator:** `sdk-events.mjs` (the `session.info` case, ~221) recognises a root `session.info`
     with `infoType: "session_limits"` in a live turn and gives main a signal carrying the limit and the credits
     used.
   - **Amendment 2026-12-22:** the same type also reports the credits used near 50, 75 and 90% of the limit
     (`Session limits: 15/30 AI credits used.`). Only the text `Session limit reached` is the signal; a report is a
     line in the conversation, live and in a reopened session, and is left out of a reply that is forwarded.
   - **The figures:** the limit is the backend's tracked one (goal 5). The used credits come from
     `usage.getMetrics()` at that moment, so they do not wait for the file checkpoint.
   - **The kind:** the signal also says whether the turn was cut or finished (goal 3).
   - **The rest goes through existing paths:** main sends the signal to the window, the way the question card
     comes. The answers come back through two handle methods: `setCreditLimit(value | null)` and the existing
     `prompt()` for `Continue.`.
4a. **A message from another session hits the limit.** This covers a relay message, a delegated child's report and
    a reply-fallback chain (`chainPrompt` in `main.mjs`, `createChainState` in `fallback.mjs`).
    - **The chain stays open:** the blocked turn must not end the chain. No forward is decided on its empty reply
      (`decideForward` is not called for that turn's end).
    - **`Continue.` joins the chain:** it is sent with the chain's meta (`seq` of the running chain,
      `first: false`), like the queue's continue prompt. So the chain's end after it decides the forward as usual,
      and the sender gets the answer. Agents with relay tools answer by themselves, as today.
    - **The card shows who waits:** a line `A message from <name> is waiting for this reply.`
    - **Stop here** ends the chain without a forward (goal 3).
5. **Tracking the limit.**
   - **The source:** the backend keeps the session's current `maxAiCredits` from the root events
     `session.start`, `session.resume` (snapshots: a missing or null `sessionLimits` means none) and
     `session.session_limits_changed`. This follows `sdk-config.mjs` `observe()`.
   - **Who hears about it:** main and the window learn every change, including one made by another client
     (for example the CLI's `/limit` on the same session).
   - **`setCreditLimit`:** it is `options.update`, and its error is passed through unchanged.
6. **History.** When a session is reopened, a stored `session.info` `session_limits` shows as a plain line in the
   conversation (`Credit limit reached (30 AI credits).`), not as a card. If the session is still over its limit,
   the next message is blocked again and then shows the card.
7. **Sessions the app runs on its own.** A cache-keeper ping or compaction that the cap blocks gives up for that
   session instead of retrying, and shows the card only if the session's view is open. A blocked keeper `/compact`
   is a refused `history.compact`, not a `session.info`. In both cases the keeper's own status line says why:
   `Keep cache: credit limit reached`.
8. **Tests.**
   - **Unit tests for the pure parts:**
     - the field's parse and checks;
     - the card's view (its texts and the default `New limit`);
     - the translator's mapping of `session_limits` (live: a signal, cut or finished; replay: a line);
     - the queue rule that holds delivery while a limit card is open;
     - the chain staying open over a blocked turn, and `Continue.` carrying the chain's meta;
     - the tracker's reading of start, resume and changed events.
   - **The scripted-agent fixtures:** a session that reaches the limit, and one that is resumed with a limit.
   - **A UI check:**
     - set a limit by blur;
     - a turn ends with `session_limits`;
     - the card shows, and again after a window reload;
     - Raise and continue sends `options.update` and then the `Continue.` prompt;
     - a relay message that hits the limit gets its answer forwarded after Raise and continue.

## Non-goals

- No token limit (decided against: token counts do not follow the cost, see the probe notes in memory).
- No default limit for new sessions in Settings, no limit fields on the new-session card. No limit handed from a
  parent to a delegated child, and no limit on scheduled jobs. Each of these can come later on the same signal.
- No app-side enforcement or pre-send check: Copilot enforces the limit (approach 1).
- No change to how the usage chip computes the credits.

## Anti-goals

- **The card must never spend credits by itself.** Only `Raise and continue` sends a message.
- **A refused value must never quietly leave a different limit** than the field shows. After any commit or failure,
  the field shows the runtime's tracked value.
- **The app must not crash, or show an empty reply as a normal answer, when a runtime sends a different
  `infoType`.** Unknown `session.info` types keep being ignored as today.

## Constraints

- No new dependencies. The renderer stays plain classic scripts with pure view modules (`question-card.js`,
  `model-switch.js` pattern) that tests load with `require()`.
- App UI texts are English, like the rest of the app.
- The SDK calls are `@experimental` (`execution.limits`, `options.update`). A runtime without them must not break
  the session: if `options.update` throws "unknown method" or similar, the field shows the error in its tooltip and
  the rest of the session works.
- The runtime is the one the user's Copilot command starts (1.0.118 here). The corp PC runs the VS Code shim.

## Approaches

1. **Copilot enforces the limit (chosen by the owner).** `maxAiCredits` is set through `options.update` and its
   `session_limits` info is turned into the card. Copilot checks before every model call, including mid-turn tool
   loops and compaction, and keeps the limit across resumes. The app keeps no state of its own. The costs: a
   minimum of 30, a soft cap, and detection through an info event whose wording or type may change in a later CLI.
2. **The app enforces it.** The app counts credits from `assistant.usage` and blocks the send or stops the turn.
   That allows any minimum and blocks before the message enters the history. But it can only Stop a running tool
   loop, the keeper and delegated children bypass it unless each path is guarded, it needs its own persisted
   limit, and it duplicates what Copilot already does.
3. **Both.** The native limit, plus an app check at Send that shows the card at once when used ≥ limit. This keeps a
   blocked message out of the history, at the price of a second path, which `Continue.` (goal 3) makes unneeded.

## Decided by the owner

- Only a credit limit, no token limit.
- The field sits in the session's header, with no label: a placeholder and a delayed tooltip shown above it. The
  explanations go in the tooltip, to save room. Blur commits, and the value is used from then on in that session.
- The chat card when the limit is reached shows the current limit and that it is exhausted, a field for the new
  limit, and the choice of raising the limit and continuing or stopping here for now.
- Continue sends a short "continue" message (option A), not the blocked message again.
- Copilot enforces the limit (approach 1).
- A message from another session that hits the limit: Raise and continue resumes its chain, so the reply reaches
  the sender (goal 4a).
- The message queue waits while the card is open, delivers after Raise and continue, and stays held after Stop
  here until the limit is raised (goal 3a).

## Calls made in this design (the owner may change them)

- An empty field means no limit. Enter commits like blur, Esc reverts.
- The renderer pre-checks (minimum 30, above what is used) so the reason shows at once.
- The tooltip delay is about 400 ms, and the tooltip also shows on keyboard focus.
- **Amendment during the build (2026-12-21), for the owner to confirm:** the owner asked for the tooltip above the
  field. The header is the window's top edge (the field starts about 10 px from it), so nothing fits above it. The
  tooltip is shown right below the field, drawn on top of the chat.
- After a refused value the tooltip opens at once, without the delay, so the reason is seen without hovering.
- The card's default new limit is used + the current limit, rounded up.
- The continue message is `Continue.`, shown as a normal user bubble.
- In a reopened history the limit shows as a line, not a card.
- The keeper gives up on a blocked ping or compaction (goal 7).
- The field stays enabled during a running turn.
- A turn that finished its answer and then crossed the cap gets a `Raise limit` card that sends nothing. Only a cut
  turn gets `Raise and continue`.
- Main keeps the open card per session, so it survives a view switch and a window reload. A desktop notification
  comes when the window is not focused.
- Stop here ends a chain without a forward, and the done line says that the sender got no reply.

## Left to the builder

- The names and shape of the signal and of the IPC calls (following the question card's path).
- The tooltip's markup and style, within the app's existing look.
- Where in `sdk-backend.mjs` the tracker lives, as long as it reads the same events as `observe()`.
- The scripted-agent fixture format for the new events.

## Open checks (cannot be done here)

- Corp PC (Windows, VS Code shim, Claude models): the same `session.info` type and messages, and the minimum of 30.
- Runtime 1.0.126 and later: whether a `session_limits_exhausted.requested` appears for SDK clients. If it does,
  the card should answer it through `ui.handlePendingSessionLimitsExhausted` instead of a separate `options.update`.
- Sub-agent calls: whether they count against the cap.
