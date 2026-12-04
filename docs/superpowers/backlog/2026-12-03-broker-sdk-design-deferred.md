# The broker's own sessions on the SDK, design (task 6.1): deferred findings

Branch `docs/broker-sdk-design`: `docs/superpowers/specs/2026-12-03-broker-sdk-agent-design.md`. Reviewed
2026-12-03 (Opus 5.5, high) twice.

The first review found that the planned install could not work (leaving optional packages out makes koffi's
install script build from source), and four faults the design's own pseudo-code would have had: a close that
pushed the whole queue into the dead session, a Stop that let the next prompt run into the abort, a stop during
the start that leaked the session and the lease, and a permission decision that never marked the relay's tools.
The second review played the corrected pseudo-code against the real turn rules with a harness and found that a
root `.npmrc` changes the desktop app's own npm scripts, that the Stop gate could stay shut after a failed call,
and that a `send()` which never answers blocked the agent for good. All of that is corrected in the text.

Two questions were answered by a run on a real Copilot (three prompts, Claude Haiku 5.5): a `disconnect()` during
a turn ends the turn, and a prompt sent at a turn's `assistant.idle` is answered after that turn's
`session.idle` and runs. The design dropped a wait and an `abort()` because of them.

The second fix round was not reviewed on its own. Nothing of the design is built.

What is open:

## A. Worth doing first

1. **The install without the bundled runtime is not proven** (section 3, W1, decision B8). The design's two
   flags (`--omit=optional --ignore-scripts`) follow from reading npm and koffi; no install was run (no network
   in the sessions that wrote and reviewed it). The failure of `omit=optional` alone was reproduced on a copy of
   koffi, not by an install.
   - Why it matters: "Update and restart broker" runs `npm ci` after emptying `node_modules`; an install that
     fails leaves a broker that cannot start.
   - A CI runner has CMake and compilers, so a wrong setting can pass there and fail on a user's machine.
   - Proposal: W1 as written, on Windows and on Linux, before task 6.2 is merged; if it fails, install
     everything (191 MB) and drop the flags.

2. **Done in `feat/broker-sdk-agent`** (the sequences of section 7 are `sdk-agent.test.mjs` and
   `sdk-agent-orders.test.mjs`). **The second fix round's rules were written, not played** (sections 5.3, 5.6, 5.7, 5.8): the Stop gate with
   its `finally`, the prompt a Stop does not settle (reported cancelled by the agent after 5 s, a late settle
   ignored), no events after a close, the exit's reason emitted once.
   - The second review's harness (`harness.mjs`, a literal copy of the earlier pseudo-code against
     `sdk-turns.mjs` with a hand-driven session) is the way to check them; it lived in a scratch folder and is
     not in the repository.
   - Proposal: the tests of section 7 are those sequences; task 6.3 writes them first.

3. **A prompt the agent lets go of may still run** (section 5.6). When a `send()` never answers, or answers
   after the clear and the abort, the agent reports the prompt cancelled. If the runtime runs that message
   later, its answer appears in the column as a turn nobody sent. Never observed; the alternative was a session
   that stays busy until it is closed.
   - Proposal: keep; if it is ever seen, clear the runtime's queue once more when the late answer arrives.

4. **Eight decisions wait for the owner** (section 9, B1 to B8). The ones with a visible cost: one runtime
   process for all broker sessions (a crash ends all of them), the role text as a system message (no trace of it
   in a session resumed elsewhere), the new names (start-up sessions are renamed once, models see `[broker]`),
   `autoApproveTools` for relay tools only.

## B. Window and wording

1. The permission card's option names become "Allow once", "Allow for this session", "Deny"; ACP's cards had
   Copilot's own names, which were never recorded for this page.
2. The 502 of a failed start carries the first 500 characters of the runtime module's message; that text was
   written for the desktop app (the protocol-mismatch sentence is reworded in task 6.2, the others were not
   read for the page).
3. Notices become `system` lines of the session. The notice of a missing `clientTurnId` echo is written for a
   log.
4. A card whose answer was refused (an option it did not offer) stays; the page gives no hint why.
5. A sub-agent's text is not shown on the page, its tool cards are (decision B4). What ACP showed there was
   never recorded.

## C. Small behaviour

1. After a failed start the runtime module refuses new starts for 60 s (`failureHoldMs`), also when the cause is
   gone; a start that failed because nobody is signed in is not held.
2. Copilot's stderr is no longer a session's own: `RELAY_DEBUG` shows the agent's `log` lines, and the runtime
   keeps only the end of its stderr.
3. How many sessions one runtime carries well was not measured.
4. W5: a model given as a session option, where it was a `--model` argument; an unknown id was not tried.
5. **Done in `feat/broker-sdk-agent`** for the scripted runtime on Windows: it did, and `killAllSync()` now
   runs before the exit (`docs/superpowers/backlog/2026-12-03-broker-sdk-agent-deferred.md`, A2, for what is open). W6: whether a runtime process can outlive the broker on Windows, where the tree is killed by an asynchronous
   `taskkill` and `process.exit` follows.
6. W7: a prompt sent at a turn's `assistant.idle` while background work holds that turn's `session.idle` back.
   The measured case had no background work.
7. A start-up session's messages in the message log keep their `acp:` key and no longer join the session's new
   key.
8. `electron/delegation.mjs` is loaded by the broker only for `isRelayTool`; a relay tool added later must be
   added there or it shows a card.
9. While `npm ci` runs, the old broker's `node_modules` is empty; a session created in that moment can fail on
   one of the SDK's lazy imports.
10. A Stop also clears messages the runtime queued by itself and ends a turn the runtime started by itself.

## D. Tests and housekeeping

1. **Done in `feat/broker-sdk-agent`** (`broker-sessions.test.mjs`). The broker test over HTTP needs the scripted runtime as `copilotCommand` with its scenario variable and the
   fake SDK through `COPILOT_RELAY_SDK_MODULE`; the broker reads that variable without a guard (section 7 says
   why).
2. The broker's tests are not all named `broker-*` (`comms-broker*`, `delegation-broker`).
3. The orders of events and answers during a Stop are taken from the app's design; no run was made for the
   agent's own sequence (one prompt at a time, the agent's queue kept).
4. **Built in `feat/broker-sdk-agent`** on `feat/sdk-backend`, without the translator's `start(toolCallId)` (a
   stand-in, `docs/superpowers/backlog/2026-12-03-broker-sdk-agent-deferred.md`, A3). Tasks 6.3 to 6.5 need the pure modules of Phase 3 and the translator's `start(toolCallId)`, which are on
   `feat/sdk-backend`, not on `main`.
5. Nothing was run on Linux or macOS.
