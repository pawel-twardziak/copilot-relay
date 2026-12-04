# Copilot's own queue (steering) as a Settings option: deferred findings

Branch `feat/sdk-native-queue`, on `feat/sdk-backend` (a2ee55c, merged up to 31305e6 for the last round). Task 4.7 of
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`, the owner's pick of 2026-12-04; design section 4.2,
"Copilot's own queue (steering), the owner's option" and "A message Copilot never took is no turn".

The owner's words (translated): "Copilot's native prompt queue, but as an option in Settings (off by default), so that
it does not collide with our own queue. Messages sent during a turn go to Copilot's own queue (steering) instead of
the app's queue, which today waits for the end of the turn."

What the branch does, in short (line numbers after the last round):
- Settings: `electron/renderer/index.html` (~69) a box "Send messages during a turn to Copilot at once (steering)"
  with its hint, under the queue setting; `electron/main.mjs` `settings:get` (~1938) answers `steerMidTurn`
  (`=== true`: a file without the key keeps it off) and `steerAvailable` (`backend.steering`); `settings:set`
  (~1957) saves it off unless the form says on. `app.js` `openSettings` (~4773) disables the box where the backend
  has no such queue (the ACP path), and the window applies the option only with `steerAvailable`.
- The window: `electron/renderer/message-queue.js` `canSteer` (~271): the option on, a prompt of the view running,
  plain text (no slash command, `/agent`, `/rename`), no Stop, mid-turn switch or running slash command
  (`chain.steerBlocked()` ~160), no edit, fork/delete, deletion or dead session. `app.js` `send()` (~3227) asks it
  before the app's queue and the hold; a steering message goes to `runPrompt(..., { steer: true })` (~3412): its
  bubble at once with the line "sent during the turn" (`steerNote` ~3303, `.steer-note` in `style.css`), a record of
  the view's chain that interrupts nothing and has no switch point (`createChain().start({ steer })`), the turn's
  relay delivery and the reply fallback's chain left as they are. While a steering record is pending,
  `chain.midTurnBlocked()` (~156) keeps the app's queue from going out mid-turn. The chain shows one "Stopped." per
  chain (it showed one per cancelled record that was not interrupted: with a steering prompt that would be two); a
  steering bubble cancelled by a Stop reads "sent during the turn · stopped with the turn", or "… · still waiting when
  the turn was stopped" when Copilot never took it; a steering prompt that fails while the prompt it joined runs does
  not mark the chain failed, and the error of one run is shown once (`failed(record, text).showError` ~182).
- Main: `sessions:prompt` (~965) takes a fifth argument `options`; `steer` only for `source: "app"`, never a command,
  only on a handle with `capabilities.steering`; `preload.cjs` passes it on. It answers `"unread"` (~1008) when the
  handle called `onUnread`; the window then counts the prompt as cancelled and takes its bubble out of the turn
  count (`dropTurn` ~1093, after `view-cut.js` `ViewCut.dropTurn` ~58).
- The backend: `electron/backend/sdk-backend.mjs` `SdkSession.prompt(blocks, { steer, onUnread })` (~655), `#link`
  (~678): with `steer` and a prompt of the backend running, `send({ mode: "immediate" })` and no
  `interruptMainTurn` (~718); the handle's `capabilities.steering` and the backend's `steering` are true. Any prompt
  that settles `"cancelled"` before the runtime took its message (`sdk-turns.mjs` token `ran`) calls `onUnread`
  (~669) before its promise resolves; a steering one also sends a hedged notice, `unreadText` (~49): 'Copilot may
  not have read your message "<first 80 characters>": it was still waiting when the turn was stopped.'
- The double (`electron/test/fixtures/sdk/scripted-runtime.mjs`, additive): `send({ mode: "immediate" })` during a
  turn goes to a steering lane (~954); at the end of the turn's next model call (`steerIn` ~410) it emits
  `pending_messages.modified` and the `user.message` with `delivery: "steering"`, then plays the message's steps
  inside the running turn, several in the order sent (`player.inject` ~628); a turn that ends with something left in
  the lane runs it next, ahead of the queue (`afterTurn` ~430, the measured `queued` case); `queue.clear` and an
  interrupt without `flushQueued` empty the lane; `queue.pendingItems().steeringMessages` lists it.

Tests: `scripted-runtime.test.mjs` (5, the double; one existing assertion changed: an `immediate` send during a turn
is now in `steeringMessages`, not in `items`), `sdk-turns.test.mjs` (1, `ran`), `sdk-backend-orders.test.mjs` (7, the
settling rules and `onUnread` on the hand-made fake, which now answers `interruptMainTurn`),
`sdk-backend-midturn.test.mjs` (6, the backend on the double, two of them with the window's chain: both queue options
on, and the review's history "start the job", "ok", "ok then run the tests"), `message-queue.test.mjs` (10,
`canSteer` and the chain), `steer-setting.test.mjs` (7, new: main's, the preload's, the window's and the dialog's
text), `main-sdk-backend.test.mjs` (a regex follows `session.prompt(blocks, { steer, onUnread })`),
`sdk-backend.test.mjs` (the handle's capabilities and the backend say `steering`), `view-cut.test.mjs` (3,
`ViewCut.dropTurn`). `message-queue.test.mjs` has 11 since the last round (a slash command blocks steering). Seeded
faults (scripts in the session's scratchpad, not kept): 18 of 18 caught before the review (one, the window asking
`canSteer` after the queue and the hold, was missed at first and the text test tightened); 16 of 16 for the fix
round; 10 of 10 for the last round.

Reviewed (Opus 5.5, high, 2026-12-04): nothing must-fix; six findings, all fixed in the fix round (below, "Review").
Re-reviewed (Opus 5.5, high, 2026-12-04): nothing must-fix; three findings fixed in the last round (below,
"Re-review").

## A. Worth doing first

1. **Steering was never measured through the app (no paid turn was spent on this branch).**
   - Where: `SdkSession.#link` (sdk-backend.mjs ~678), `unreadText` (~49), the double's steering lane.
   - Analysis: what is measured comes from the probe (plan V7): fixtures `steering-immediate.jsonl` (a turn with
     tool calls: `delivery: "steering"`, the message taken after the next model call's `assistant.turn_start`) and
     `queue.jsonl` (a text-only turn: `queued`, run after the turn, ahead of an earlier `enqueue` message). Not run:
     the app's own path (the window's bubble, main, the backend's `mode: "immediate"` while its prompt runs); what
     the model sees of a steering message (a user message in its next call? wrapped by the runtime?); whether the
     answer after a steering message addresses it or only the first prompt; whether the runtime echoes
     `clientTurnId` in a steering `user.message` (the probe sent its steering message without one); where
     `events.jsonl` stores it and how the history replay then shows it (live, the bubble is where it was typed;
     replayed, where Copilot took it); a Stop with a message in Copilot's steering lane (does `queue.clear()` take
     `steeringMessages`? the types say "all pending queued items"; the double guesses yes, and the unread notice is
     hedged for it); what `interruptMainTurn({ flushQueued: true })` does to the steering lane (the window no longer
     sends one while a steering prompt is pending, but another client could); an image sent with `immediate` (the
     types allow attachments with every mode).
   - Tests that assert the double's guess, not the runtime: `scripted-runtime.test.mjs` "queue.clear empties the
     steering lane" and the `clientTurnId` of "immediate during a turn with a tool round";
     `sdk-backend-midturn.test.mjs` "steer + Stop while the message waits…" and "an unread steering message is no
     turn of the history…".
   - Proposal: one opt-in probe scenario (2 to 3 premium requests): a prompt that runs a slow shell command, a
     steering message with a `clientTurnId` ("also say STEERED-<n>") sent while the tool runs, then the reply checked
     for the token; the same with a Stop while the message waits (`pendingItems()` before and after the clear, and
     whether a `user.message` for it ever comes); record both as fixtures, then give the double the measured shape
     if it differs (D2) and drop the hedge from the notice if the clear is confirmed.

2. **Done in the fix round: a message Copilot never took is no turn.** The first version said a kept ordinal "most
   likely refuses rather than cutting the wrong turn"; the review showed it does cut the wrong message:
   `history-cut.mjs` `userIndex` (~62) accepts the message at the ordinal when its text contains the bubble's text.
   With the stored history "start the job", "ok", "ok then run the tests" and an unread steering "ok" between them,
   the window numbered the unread "ok" as ordinal 3, and its Delete or Edit cut before "ok then run the tests". Now
   the handle calls `onUnread`, main answers `"unread"`, the window takes the bubble out of the count and renumbers
   the later ones (design 4.2). The same path covers the 3.30 mid-turn send and a prompt still in the send chain at
   the Stop. Left open:
   - The inclusion match itself (C8): any other drift of the window's ordinals still cuts a message whose text
     contains the bubble's.
   - A message the runtime took although the backend settled it unread (a `user.message` that comes after the
     clear answered, or a send cut off by the Stop that the runtime had taken): it comes as another client's turn,
     which the window shows as a new bubble with its own ordinal; the unread bubble stays without actions. Not
     tested in the window.
   - `dropTurn`'s rules are in `view-cut.js` `ViewCut.dropTurn` and tested there; how app.js applies them to the
     elements is tested from its text only (D1).

3. **UI check to add after 3.31 lands** (3.31 owns `scripts/ui-check/*`; nothing was changed there).
   - On the double, option on: a scenario whose first prompt has a tool call with a pause (as `STEER_SCENARIO`
     "tool" in `sdk-backend-midturn.test.mjs`) and a second prompt "steer…" with no end of its own. Send the first,
     wait for the tool card, type and send the second: its bubble is there at once, with "sent during the turn", no
     queue strip appears, the composer is empty; the answer goes on with " Noted: …" in the same turn; one turn end;
     Send is enabled during the turn.
   - Option on, a Stop while the message waits (the "tool-long" prompt): one "Stopped.", the bubble reads "sent
     during the turn · still waiting when the turn was stopped" and has no Edit/Fork/Delete, the notice 'Copilot may
     not have read your message …' is shown; the next bubble's Delete removes that message only.
   - Both options on (the queue's and this one), a relay item in the app's queue: the item is not delivered at the
     tool's end while the steering message is pending; it goes after the turn.
   - Option on, a slash command typed during the turn: it is held (the "My messages while busy" switch on) or
     refused with "Wait until Copilot finishes this turn.", never steered.
   - Option off: the app's queue as before (the strip, edit/reorder/delete, the send at the turn's end); the
     Settings box unchecked on a fresh profile and on a settings file from before the option.
   - Needs the driver to set the option (a settings file in the profile, or the dialog).

## B. Window and wording

1. **Not seen in a window.** The Electron app was not launched on this branch and no UI check ran (A3): the box and
   its hint in the Settings dialog (and disabled on the ACP path), the note under a bubble, its look in the dark
   theme and the narrow layout, the notice.
2. **"My messages while busy" is bypassed by the option.** With the option on, a message you type while a prompt of
   the view runs is not held, whatever that switch says (it still holds commands and messages after a Stop). The
   Settings hint says the app's queue is not used; it does not name the switch. Proposal: one more sentence in the
   hint, or a tooltip on the switch while the option is on.
3. **The notes' wording.** "sent during the turn", "… · stopped with the turn" and "… · still waiting when the turn
   was stopped" are the implementer's. The unread bubble and the notice now say the same thing twice; once A1 has
   confirmed the clear, the notice could go.
4. **The notice names the turn's stop, not who stopped it.** A clear of Copilot's queue by another client of the
   session would settle the prompt the same way and show the same line (not seen, not tested).
5. **Copy thread / export** show the steering bubble as any message of yours, without the note.
6. **An unread mid-turn send of the app's queue (3.30) has no note.** Its bubble loses Edit/Fork/Delete (it is no
   turn) but says nothing; the steering one says "still waiting when the turn was stopped". Proposal: the same kind
   of line for it ("not sent: the turn was stopped").

## C. Small behaviour

1. **A steering message goes ahead of the app's queue.** Relay deliveries and messages already waiting in the app's
   queue are sent at the turn's end; a steering message typed later reaches Copilot first. This is what the option
   is for; noted because the queue strip may show older items that run after it. With the queue option on too, the
   queue's items wait for the turn's end while a steering message is pending (`midTurnBlocked`).
2. **Only while a prompt of the view runs.** During a turn the app did not start (a background task, another client)
   and during the keeper's ping or compaction, the view is busy but not prompting: the message takes the queue, the
   hold or the refusal as before. While the keeper runs, main also waits for it (`keeper.whenIdle`) before any
   prompt.
3. **After the owner's Stop** (`chain.steerBlocked()`), while a mid-turn send of the app's queue waits for its
   switch point and while a slash command of the view runs, a typed message is not steered: it is held, queued or
   refused as before, until the chain ends (or the command's record has returned).
4. **Each steering prompt runs main's per-prompt steps**: `keeper.turnStarted` (a checkpoint read), `beginPrompt`,
   `usage.refresh` at the end, as a mid-turn send of the app's queue does. Not a behaviour change; a candidate for
   a cheaper path if the checkpoint read shows up.
5. **The race at the turn's end.** The backend picks `immediate` when its own prompt is running at the moment the
   send goes out (`token.midTurn`); a message whose send goes out while the first prompt still waits for its
   `user.message`, or after it settled, is a plain send. When the turn ends between the check and the runtime's
   handling, Copilot gets `immediate` with nothing running and starts a turn for it (`delivery: "idle"`, on the
   double only). Either way it settles by the rules of section 3.5; the window cannot tell the difference, and the
   note still says "sent during the turn".
6. **The race while the reply fallback asks for its note** (found by the review). While prompt A waits on
   `api.fallbackNote` (`runPrompt` ~3453: a custom agent, the first prompt of a relay-origin chain) the chain is
   already active, so `prompting` is true and a typed message S can be steered. S reaches the backend first, as a
   plain send (nothing of the backend runs yet); A follows as a backend mid-turn send (`enqueue` and
   `interruptMainTurn`) that cuts S's turn: "Stopped." with no Stop pressed. Milliseconds wide; 3.30 has a similar
   race. Proposal: `canSteer` also requires that the chain's first prompt has gone out (a flag the record sets after
   the note), or `runPrompt` starts the record only after the note.
7. **Attachments.** The window's `@image` mentions are read by main as for any prompt and sent with `immediate`;
   the types allow it, no run did (A1).
8. **The cut matches by inclusion at the ordinal** (`history-cut.mjs` `userIndex` ~62, and `history.mjs`'s for ACP):
   the stored message at the bubble's ordinal is taken when its text contains the bubble's. Since the fix round an
   unread message no longer shifts the ordinals, but any other drift (a message the window shows but Copilot did not
   store, or the reverse) cuts the wrong message instead of refusing. Proposal: at the ordinal, require equality
   after `normalize`, and keep inclusion only for the "only match" search; first check which bubbles' match text
   differs from the stored text (`_matchText` returns what was sent, notes and the reply fallback's wrapper
   included; a relay message's folder line, a prompt with attachments) so that none of them is refused.
9. **An unread relay item is still acknowledged.** `runPrompt` calls `delivery?.returned()` for `"unread"` as for
   `"cancelled"`: a relay item delivered mid-turn by the app's queue (3.30) that the Stop's clear took out of
   Copilot's queue is consumed although Copilot never read it, and its sender is told it was delivered. Proposal: for
   `"unread"`, put the item back at the head of the app's queue (paused, as the Stop pauses the queue) instead of
   acknowledging it, or acknowledge it as not delivered if the relay has such an answer.
10. **One error per run is matched by text.** `chain.failed(record, text).showError` hides an error whose text this
   chain (with a steering prompt in it) has already shown. Two separate runs of one chain (a steering message Copilot
   ran as its own turn after the first one ended) that fail with the same text show one line. Proposal: the backend
   tells which prompts settled by one run (e.g. the same `runId` on their errors) and the window matches on that.
11. **The drop of a prompt stopped while the reply fallback asked for its note** (`runPrompt` ~3465) uses no
   `replyToPrevious`: it never went out and nothing came after it so far; should output follow it (a turn still
   running), it would not be marked as the turn before's reply.
12. **The follow-up ("continue")** and the reply fallback's chain treat a steering prompt as a mid-turn one (it
   joins the running chain, `fallbackPrompt({ midTurn: true })`); no test drives a follow-up with a steering prompt
   in its chain.

## D. Tests and housekeeping

1. **The window's DOM part is tested from app.js's text only** (`steer-setting.test.mjs`), not run in a DOM: the
   bubble, the notes, the order of `send()`'s checks, the status line for a message that cannot steer, how
   `dropTurn` applies `ViewCut.dropTurn`'s plan to the elements (its rules are tested in `view-cut.test.mjs`), the
   Settings box. A3 runs it.
2. **The double's steering lane is partly a guess.** Measured: where a steering message is taken (after the next
   model call) and the `queued` case of a text-only turn. Guessed: that `queue.clear()` and an interrupt without
   `flushQueued` empty the lane, the `pending_messages.modified` event's place, the `user.message`'s fields
   (`clientTurnId`, `interactionId`, the `turnId` of the running turn), and that the message's own scripted steps
   play right after the step whose model call took it (several in the order sent). After A1: the measured shape.
3. **One existing double test changed**: `scripted-runtime.test.mjs`, "a send during a turn is queued and runs when
   the turn ends…": an `immediate` message is now listed in `pendingItems().steeringMessages`, not in `items` (the
   types' shape; the old assertion followed the double's earlier single queue).
4. **Not tested**: Edit, fork and delete on a steering bubble that Copilot took, or on the reply after it (the
   history then has a `user.message` with `delivery: "steering"` inside a turn: does `countUserMessages`, the replay
   and the cut count it as a turn?); the ACP path with the option saved on (the box is disabled, main ignores
   `steer`: by text only).
5. **`dropTurn` changed for every caller**: it handled only the latest turn (a CLI command such as `/context`, a
   prompt stopped while the reply fallback asked for its note); it now also handles an earlier one and renumbers the
   later bubbles, and the view counts on from the marks `ViewCut.dropTurn` gives (as after a truncate in place,
   `turnAfterCut`). For a CLI command after a whole turn the outcome is the same as before (the turn before keeps
   its reply: `turnReplied` true; `turnReplyEl` now names that reply instead of null, which only dropTurn and the
   cut read). After a turn without a reply element, that turn's next reply block now gets the actions.
6. **Merge with the parallel 4.x branches**: `app.js` (`send()`, `runPrompt`, `dropTurn`, `openSettings`),
   `main.mjs` (`sessions:prompt`, `settings:get/set`), `index.html` (Settings) and the double are touched by other
   branches too; the changes are small and may conflict textually.
7. **Platforms:** the unit tests ran on Windows 11 ARM64 only; macOS and Linux were not run.

## Review (Opus 5.5, high, 2026-12-04)

Range a2ee55c..d0389be. Verdict: nothing must-fix. Verified by the review: with the option off nothing changes (old
and new `createChain` fuzzed against each other over about 1.75 million reachable sequences: no difference; every
other touched path checked with `steer` false); the collision of finding 1 reproduced on the double. Its seeded
faults: 21 of 22 caught; the gap it named (removing the status line "Wait until Copilot finishes this turn." for a
message that cannot steer was caught by no test) is tested now.

Fixed in the fix round (after merging `feat/sdk-backend` 3730f13: tasks 4.2, 4.4, 4.6 and the setup in place; the one
conflict was both sides appending tests to `sdk-backend-orders.test.mjs`):
1. Both queue options on: the app's own mid-turn send collided with a steered message (A runs, S waits in Copilot's
   steering lane, a relay item R delivered mid-turn: A cancelled, S run as its own turn, then R, S's answer under R's
   bubble). Now `midTurnBlocked()` is true while a steering record of the chain is pending (`steerBlocked()` keeps
   the old rule for `canSteer`), and `steerStopped` needs a record that was not interrupted. Tested on the double
   with the window's chain and in `message-queue.test.mjs`.
2. An unread steering message kept its turn ordinal and a cut could remove the wrong message (A2 above). Fixed for
   every prompt through `onUnread` / `"unread"` / `dropTurn`; tested on the double with the review's history.
3. A steering prompt that joined a turn that failed showed the turn's error twice (each `runPrompt` catch). Now
   once per chain with a steering prompt (`failed(record, text).showError`).
4. The unread notice rested on a guess: hedged ("may not have read … still waiting when the turn was stopped"), and
   the tests that assert the double's guesses say so (A1).
5. The double played two steering messages taken at one model call in reverse order; `player.inject` keeps an
   insert cursor now; a two-message test.
6. The status line for a message that cannot steer was untested; tested now.
Not fixed: the race while the reply fallback asks for its note (C6).

## Re-review (Opus 5.5, high, 2026-12-04)

Range e422312..656e509. Verdict: nothing must-fix. Verified by the re-review: with the option off the chain is
unchanged (old and new fuzzed over about 1.98 million steps: no difference), and the only option-off change,
`"unread"` leading to `dropTurn`, is a real fix in each case; `onUnread` is never called for a prompt Copilot took
(`ran` is set in `start()` and `claim()` before any settle; matches the fixtures `queue`, `steering-immediate` and
`interrupt-queued`); ACP, the keeper, the children and the reply fallback's chain are unaffected. Its seeded faults:
17 of 18 caught; the one missed is finding 2.

Fixed in the last round (after merging `feat/sdk-backend` 31305e6: 4.3 truncate in place, the model catalog fix,
the read card naming, the paid live turns test; conflicts only in headers, the double's session fields and the plan
table):
1. A message typed while a slash command of the view ran was steered (option on, since the first version): the
   backend ran no prompt, so it went as a turn of its own, and the window's count of stored messages around a
   command that stores none (`/compact`) took it for the command's, or never ran: the command's bubble kept its
   ordinal and a later Delete could cut the wrong message. Now a command's chain record (`start({ command })`)
   blocks steering (`steerBlocked()`); the message is held, queued or refused as before. Tested in
   `message-queue.test.mjs` and by app.js's text.
2. `dropTurn`'s handling of an earlier turn was checked by regex only (removing `if (!latest) return;` cleared the
   latest turn's reply mark: with two steered messages left unread, the second one's reply never got Fork/Delete).
   Its rules are now the pure `ViewCut.dropTurn` (`view-cut.js`), tested with two unread steered messages.
3. Dropping the latest turn set `turnReplied` and left the turn before without a reply mark (S steered before A
   showed any reply, then a Stop, S unread: A's output was never marked as A's reply). Now the view counts on from
   the marks of the latest turn left, and for an unread message the output after it becomes the turn before's
   reply when that turn has none yet (`replyToPrevious`).
Added to the backlog: C9 (an unread relay item is still acknowledged), C10 (one error per run matched by text), C11.
