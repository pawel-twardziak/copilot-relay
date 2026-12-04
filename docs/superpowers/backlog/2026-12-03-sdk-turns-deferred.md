# Turn rules of the SDK backend (task 3.5, pure part): deferred findings

Branch `feat/sdk-turns`: `electron/backend/sdk-turns.mjs`, the module that decides when each prompt settles and
how, from the calls the backend makes and the session's events. Reviewed 2026-12-03 (Opus 5.5, high) three times.

The first review found prompts that could hang (an error for a prompt whose `send()` had not answered), a lost
error, another client's message taking over the app's prompt, and a cancel that missed a send under way. The
design's section 3.5 was rewritten for it after a measurement (the runtime repeats the `clientTurnId` of a
`send()` in the prompt's `user.message`; overlapping sends are answered and run out of order), and the module
with it: prompts are matched by `clientTurnId`, a prompt the runtime did not run rejects with "Copilot did not
run this message.", and a prompt waiting in the backend's send chain has a state of its own (`queued`). The
second and third reviews found no hang and no double settle; what they found is fixed (the message of a prompt
that already settled, a held error lost by the repair for a runtime without the echo, gaps in the tests).

The last fix round (`2445753`: five tests, the held error on a claim, `send()` as the one-step form) was not
reviewed on its own; the final review of the whole branch covers it.

What is open:

## A. Worth doing first

1. **Nothing calls the module yet, and it is right only if the backend keeps to its header** (tasks 3.9, 3.10,
   3.30). The reviewer's sketch of the backend (`prompt()`, `cancel()`, mid-turn send, `close()`) gave these
   rules, which the module's header repeats:
   - One link of the send chain per prompt: `if (!turns.sending(t)) return;`, then `session.send()`, then exactly
     one of `sent()` and `sendFailed()`, then the interrupt of a mid-turn send inside the same link.
   - `cancel()` is a gate the chain awaits before each `sending()`, not a link of the chain: `cancelling()`, a
     bounded wait for the send under way, `queue.clear()`, `queueCleared()`, `abort()`, then the gate opens. As a
     link it would stay blocked by a send that hangs, and run its clear and abort later against a new turn.
   - The backend keeps the promise of the send under way itself; the module only counts unanswered sends.
   - Stored events of a replay never go to `event()`: a history has no idle events, so `busy` would stay on.
   - Proposal: the backend's tests replay the fixtures through the real chain on the fake SDK, with a `send()`
     that answers late and one that never answers.
   - **Done in `feat/sdk-commands`** (task 3.30): the interrupt of a mid-turn send runs inside the same link
     (`SdkSession.#interrupt`, tests in `sdk-backend-midturn.test.mjs`).

2. **The repair for a runtime that does not repeat `clientTurnId` was never run** (`otherClient`, `claim`): it is
   tested with hand-written events. CLI 1.0.119 repeats it; the SDK accepts protocol version 4 only, and the
   types of the CLI the SDK pins (1.0.114) have the field, but whether every CLI that speaks protocol 4 sends it
   is not known.
   - Why it matters: without the repair such a runtime would show "Copilot did not run this message." after a
     full answer.
   - Proposal: the notice the repair gives ("Copilot did not repeat the clientTurnId…") is the signal; if it ever
     shows up in a log, record that CLI's version and make a fixture from it.

3. **Orders the rules assume and no run showed** (V22 and V23 of the design): an answer of `send()` that comes
   after its `user.message`; how long a `send()` under way can block (the cut-off one failed with "Plugin
   admission was canceled"), which decides the bound of the wait in `cancel()`; an autonomous run (autopilot).
   - Proposal: the probe run the design asks for before task 3.5 is closed; the bound stays 5 s until then.

## B. Window and wording

1. "Copilot did not run this message." is new text: the error of a prompt the runtime took and never ran (a
   message taken out of the queue by something else). It has no UI check.
2. The notice of a missing echo ("Copilot did not repeat the clientTurnId of a message; its turn was found by the
   message id.") is written for a log, not for a user.

## C. Small behaviour

1. `sessionError`: an error that names a prompt which already settled, while that prompt's own turn runs as
   `busy`, becomes a notice. Nothing of the app fails on it.
2. A waiting prompt whose kept error is `eligibleForAutoSwitch` waits for a `session.idle`, which background work
   can hold back for minutes.
3. The race of the design's section 4.2 stays: when the first turn ends between the backend's check and the
   runtime's handling of the interrupt, the second prompt is shown as cancelled.
4. `userMessage`: a steering message while nothing of the app runs starts a run of its own (the design is
   silent). Only reachable once the app steers (task 4.6).
5. `userMessage`: on a runtime without the echo, a steering message that arrives before `send()` answers is
   neither matched nor remembered; its prompt rejects as not run although it ran. The parity backend never steers.
6. `userMessage`: a `user.message` that carries the `clientTurnId` of a prompt still `queued` counts as another
   client's. It cannot happen while the chain sends one at a time.
7. `byId` and `byTurn` keep the entries of settled prompts for the life of the session.
8. A slash command (`commands.invoke`) that makes a root `assistant.message` with no idle after it would leave
   `busy` on until the next idle. Not seen; could not be checked without the backend.
9. An error in the middle of a turn and a turn that goes on after a rate limit are covered by rules that were
   tested with hand-written events only (no fixture can be made on purpose).

## D. Tests and housekeeping

1. The fixtures were recorded before the echo was known, so the tests put a made-up `clientTurnId` into each
   prompt's `user.message` (`playFixture`). A fixture recorded with a real one (the measurement's script passes
   one) would pin the field's real place.
2. Mutations no test catches, each argued to behave like the code: N1, N11, N30, N35, R14, R29 (second review),
   C17, C19 (third review). The reviews agreed on all eight.
3. The property tests alone catch 12 of the second review's 37 mutations (the liveness rules); the detail rules
   (`busy`, notices, the queued state) are caught by the named tests.
4. Everything ran on Windows on ARM64 only.
