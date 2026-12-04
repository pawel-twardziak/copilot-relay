# Copilot's own queue (steering) as a Settings option: deferred findings

Branch `feat/sdk-native-queue`, on `feat/sdk-backend` (a2ee55c). Task 4.7 of
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`, the owner's pick of 2026-12-04; design section 4.2,
"Copilot's own queue (steering), the owner's option".

The owner's words (translated): "Copilot's native prompt queue, but as an option in Settings (off by default), so that
it does not collide with our own queue. Messages sent during a turn go to Copilot's own queue (steering) instead of
the app's queue, which today waits for the end of the turn."

What the branch does, in short:
- Settings: `electron/renderer/index.html` (~69) a box "Send messages during a turn to Copilot at once (steering)"
  with its hint, under the queue setting; `electron/main.mjs` `settings:get` (~1834) answers `steerMidTurn`
  (`=== true`: a file without the key keeps it off) and `steerAvailable` (`backend.steering`); `settings:set`
  (~1853) saves it off unless the form says on. `app.js` `openSettings` disables the box where the backend has no
  such queue (the ACP path), and the window applies the option only with `steerAvailable`.
- The window: `electron/renderer/message-queue.js` `canSteer` (~251): the option on, a prompt of the view running,
  plain text (no slash command, `/agent`, `/rename`), no Stop or mid-turn switch pending (`chain.midTurnBlocked()`),
  no edit, fork/delete, deletion or dead session. `app.js` `send()` (~2980) asks it before the app's queue and the
  hold; a steering message goes to `runPrompt(..., { steer: true })` (~3130): its bubble at once with the line "sent
  during the turn" (`steerNote` ~3049, `.steer-note` in `style.css`), a record of the view's chain that interrupts
  nothing and has no switch point (`createChain().start({ steer })`), the turn's relay delivery and the reply
  fallback's chain left as they are. The chain shows one "Stopped." per chain now (it showed one per cancelled
  record that was not interrupted: with a steering prompt that would be two); a steering bubble cancelled by a Stop
  reads "sent during the turn · stopped with the turn"; a steering prompt that fails while the prompt it joined
  runs does not mark the chain failed.
- Main: `sessions:prompt` (~940) takes a fifth argument `options`; `steer` only for `source: "app"`, never a command,
  only on a handle with `capabilities.steering`; `preload.cjs` passes it on.
- The backend: `electron/backend/sdk-backend.mjs` `SdkSession.prompt(blocks, { steer })` (~540), `#link` (~561): with
  `steer` and a prompt of the backend running, `send({ mode: "immediate" })` and no `interruptMainTurn` (~601); the
  handle's `capabilities.steering` and the backend's `steering` are true. A steering prompt that settles
  `"cancelled"` before the runtime took it (`sdk-turns.mjs` token `ran`, ~134/~293/~339) sends a notice,
  `unreadText` (~41): 'Copilot did not read your message "<first 80 characters>": the Stop took it out of its
  queue.'
- The double (`electron/test/fixtures/sdk/scripted-runtime.mjs`, additive): `send({ mode: "immediate" })` during a
  turn goes to a steering lane (~863); at the end of the turn's next model call (`steerIn` ~383) it emits
  `pending_messages.modified` and the `user.message` with `delivery: "steering"`, then plays the message's steps
  inside the running turn; a turn that ends with something left in the lane runs it next, ahead of the queue
  (`afterTurn` ~405, the measured `queued` case); `queue.clear` and an interrupt without `flushQueued` empty the
  lane; `queue.pendingItems().steeringMessages` lists it.

Tests (all new ones seed-checked): `scripted-runtime.test.mjs` (4, the double; one existing assertion changed: an
`immediate` send during a turn is now in `steeringMessages`, not in `items`), `sdk-turns.test.mjs` (1, `ran`),
`sdk-backend-orders.test.mjs` (6, the settling rules on the hand-made fake, which now answers `interruptMainTurn`),
`sdk-backend-midturn.test.mjs` (4, the backend on the double), `message-queue.test.mjs` (7, `canSteer` and the
chain), `steer-setting.test.mjs` (5, new: main's, the preload's, the window's and the dialog's text),
`main-sdk-backend.test.mjs` (a regex follows `session.prompt(blocks, { steer })`), `sdk-backend.test.mjs` (the
handle's capabilities and the backend say `steering`). Seeded faults: 18 of 18 caught (a
script in the session's scratchpad, not kept); one (the window asking `canSteer` after the queue and the hold) was
missed at first, and the text test was tightened.

Not reviewed yet.

## A. Worth doing first

1. **Steering was never measured through the app (no paid turn was spent on this branch).**
   - Where: `SdkSession.#link` (sdk-backend.mjs ~561), the double's steering lane.
   - Analysis: what is measured comes from the probe (plan V7): fixtures `steering-immediate.jsonl` (a turn with
     tool calls: `delivery: "steering"`, the message taken after the next model call's `assistant.turn_start`) and
     `queue.jsonl` (a text-only turn: `queued`, run after the turn, ahead of an earlier `enqueue` message). Not run:
     the app's own path (the window's bubble, main, the backend's `mode: "immediate"` while its prompt runs); what
     the model sees of a steering message (a user message in its next call? wrapped by the runtime?); whether the
     answer after a steering message addresses it or only the first prompt; where `events.jsonl` stores it and how
     the history replay then shows it (live, the bubble is where it was typed; replayed, where Copilot took it);
     a Stop with a message in Copilot's steering lane (does `queue.clear()` take `steeringMessages`? the types say
     "all pending queued items"; the double guesses yes); an image sent with `immediate` (the types allow
     attachments with every mode).
   - Proposal: one opt-in probe scenario (2 to 3 premium requests): a prompt that runs a slow shell command, a
     steering message ("also say STEERED-<n>") sent while the tool runs, then the reply checked for the token; the
     same with a Stop while the message waits (`pendingItems()` before and after the clear); record both as
     fixtures, then give the double the measured shape if it differs (D2).

2. **A steering message Copilot never read leaves a bubble that counts as a turn.**
   - Where: `app.js` `markTurn` (~1063, the window numbers user/relay bubbles as `events.jsonl` turn ordinals),
     `runPrompt` (~3130).
   - Analysis: a Stop that takes the message out of Copilot's queue settles it `"cancelled"` with no `user.message`
     in the history; the window keeps the bubble (marked "stopped with the turn") and the notice says Copilot did not
     read it. Every later bubble's ordinal is one too high until the session is opened again: Edit, fork and delete
     on them aim at the wrong turn. The cut also checks the message's text (`{ ordinal, text, where }`), so a
     mismatch most likely refuses rather than cutting the wrong turn; not tested. The app's own mid-turn send
     (3.30) has the same gap when a Stop comes before its `user.message`.
   - Proposal: the backend knows (token `ran`). Let `prompt()` tell it (main returns `{ stop, unread: true }` or a
     `session:unread` event with the window's prompt id); the window then takes the bubble out of the turn count
     (class `unread`, no `_turn`, no Edit/fork/delete) or removes it and puts its text back in the composer.

3. **UI check to add after 3.31 lands** (3.31 owns `scripts/ui-check/*`; nothing was changed there).
   - On the double, option on: a scenario whose first prompt has a tool call with a pause (as `STEER_SCENARIO`
     "tool" in `sdk-backend-midturn.test.mjs`) and a second prompt "steer…" with no end of its own. Send the first,
     wait for the tool card, type and send the second: its bubble is there at once, with "sent during the turn", no
     queue strip appears, the composer is empty; the answer goes on with " Noted: …" in the same turn; one turn end;
     Send is enabled during the turn.
   - Option on, a Stop while the message waits (the "tool-long" prompt): one "Stopped.", the bubble reads "sent
     during the turn · stopped with the turn", the notice 'Copilot did not read your message …' is shown.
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
3. **The note's wording.** "sent during the turn" and "sent during the turn · stopped with the turn" are the
   implementer's; the second does not say whether Copilot read it (the notice does). After A2 the unread one could
   read "not read: the Stop took it out of Copilot's queue" on the bubble itself, and the notice could go.
4. **The notice's wording assumes the app's Stop.** `unreadText` names the Stop; a clear of Copilot's queue by
   another client of the session would settle the prompt the same way and show the same line (not seen, not
   tested).
5. **Copy thread / export** show the steering bubble as any message of yours, without the note.

## C. Small behaviour

1. **A steering message goes ahead of the app's queue.** Relay deliveries and messages already waiting in the app's
   queue are sent at the turn's end; a steering message typed later reaches Copilot first. This is what the option
   is for; noted because the queue strip may show older items that run after it.
2. **Only while a prompt of the view runs.** During a turn the app did not start (a background task, another client)
   and during the keeper's ping or compaction, the view is busy but not prompting: the message takes the queue, the
   hold or the refusal as before. While the keeper runs, main also waits for it (`keeper.whenIdle`) before any
   prompt.
3. **After the owner's Stop** (`chain.midTurnBlocked()`) and while a mid-turn send of the app's queue waits for its
   switch point, a typed message is not steered: it is held, queued or refused as before, until the chain ends.
4. **Each steering prompt runs main's per-prompt steps**: `keeper.turnStarted` (a checkpoint read), `beginPrompt`,
   `usage.refresh` at the end, as a mid-turn send of the app's queue does. Not a behaviour change; a candidate for
   a cheaper path if the checkpoint read shows up.
5. **The race at the turn's end.** The backend picks `immediate` when its own prompt is running at the moment the
   send goes out (`token.midTurn`); a message whose send goes out while the first prompt still waits for its
   `user.message`, or after it settled, is a plain send. When the turn ends between the check and the runtime's
   handling, Copilot gets `immediate` with nothing running and starts a turn for it (`delivery: "idle"`, on the
   double only). Either way it settles by the rules of section 3.5; the window cannot tell the difference, and the
   note still says "sent during the turn".
6. **Attachments.** The window's `@image` mentions are read by main as for any prompt and sent with `immediate`;
   the types allow it, no run did (A1).
7. **The follow-up ("continue")** and the reply fallback's chain treat a steering prompt as a mid-turn one (it
   joins the running chain, `fallbackPrompt({ midTurn: true })`); no test drives a follow-up with a steering prompt
   in its chain.

## D. Tests and housekeeping

1. **The window's DOM part is tested from app.js's text only** (`steer-setting.test.mjs`), not run in a DOM: the
   bubble, the note, the order of `send()`'s checks, the Settings box. A3 runs it.
2. **The double's steering lane is partly a guess.** Measured: where a steering message is taken (after the next
   model call) and the `queued` case of a text-only turn. Guessed: that `queue.clear()` and an interrupt without
   `flushQueued` empty the lane, the `pending_messages.modified` event's place, the `user.message`'s fields
   (`interactionId`, the `turnId` of the running turn), and that the message's own scripted steps play right after
   the step whose model call took it. After A1: the measured shape.
3. **One existing double test changed**: `scripted-runtime.test.mjs`, "a send during a turn is queued and runs when
   the turn ends…": an `immediate` message is now listed in `pendingItems().steeringMessages`, not in `items` (the
   types' shape; the old assertion followed the double's earlier single queue).
4. **Not tested**: Edit, fork and delete on a steering bubble or on the reply after it (the history then has a
   `user.message` with `delivery: "steering"` inside a turn: does `countUserMessages`, the replay and the cut count
   it as a turn?); two steering messages in one turn (the double takes both at the next model call); the ACP path
   with the option saved on (the box is disabled, main ignores `steer`: by text only).
5. **Merge with the parallel 4.x branches**: `app.js` (`send()`, `runPrompt`, `openSettings`), `main.mjs`
   (`sessions:prompt`, `settings:get/set`), `index.html` (Settings) and the double are touched by other branches too;
   the changes are small and additive and may conflict textually.
6. **Platforms:** the unit tests ran on Windows 11 ARM64 only; macOS and Linux were not run.
