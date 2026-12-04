# Questions from the agent on the SDK path: deferred findings

Branch `feat/sdk-user-input`, on `feat/sdk-backend` (b5bbb73). Task 4.4 of the ACP to SDK plan: questions from the
agent (`onUserInputRequest`), a card with choices and free text, cancelled by Stop, refused in keeper turns. The
flow is design section 5.1 (`docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`).

What was built:
- `electron/backend/sdk-questions.mjs` (pure): `questionCard`, `answerFor`, `CANCELLED` (`{ answer: "", wasFreeform:
  false }`).
- `electron/backend/sdk-backend.mjs`: the handler `_userInput` (~259) at create, resume and recreate; the `question`
  and `questionDone` events; `answerQuestion` (~773), `pendingQuestions` (~349); a Stop takes the open questions at
  once and answers them after its abort went out (`cancel` ~715, `#cancelQuestions` ~295, `#answerStopped` ~305);
  `user_input.requested` names a question's tool call and owner, `user_input.completed` ends an open question
  (`#questionEvent` ~317); the close and the runtime's end answer every open question as cancelled.
- `electron/permission-route.mjs`: `routeQuestion`, `KEEPER_QUESTION_ANSWER`. `electron/main.mjs`: the `question`
  and `questionDone` handlers in `attach` (~573), `question:answer` (~1817), `pendingQuestions` in `keeperFacts`.
- `electron/renderer/question-card.js` (pure) and `question()` / `questionDone()` in `renderer/app.js` (~2372, ~2432).
- The double: the fake SDK answers the runtime's requests (`userInput.request` to the session's handler) and sends
  `interaction.requestUserInput`; the scripted runtime's `{ ask }` step (`askUser` ~690, `endQuestions` ~488) and
  its record of every answer (`scripted-runtime.json` `answers`). A scenario for the UI check:
  `electron/test/fixtures/scenarios/question-scenario.mjs`.

**No run had a question.** The live smoke test (3.32) makes no model request, and every question needs a model
turn (a premium request on the Copilot Pro account). Everything about the runtime's side is from the SDK 2.0.1
types and code, and the double's behaviour is a guess where the header of `scripted-runtime.mjs` says so.

## A. Worth doing first

### A1. Measure a question on the real runtime (needs a paid turn)

What no run has shown:
- the tool the model calls to ask (its name, its arguments, the text of its result), which the double plays as
  `ask_user` with `{ question, choices, allowFreeform }` and "User answered: <answer>";
- the order of `user_input.requested` and the `userInput.request` request (the card names its tool call and owner
  only when the event comes first; see B3);
- whether a sub-agent can ask, and the envelope `agentId` of its `user_input.requested`;
- what the runtime does with a question still waiting at `abort()` and at `interruptMainTurn()`: whether it ends the
  tool, whether it sends `user_input.completed` (the double sends `{ requestId }` without an answer), whether the
  abort waits for the answer, and what it does with an answer that comes after the abort;
- what the model does with the cancel answer and with the keeper's refusal (A2).

Proposal: one opt-in run of the live turns test the owner agreed to (2026-12-04), with a prompt that makes the
model ask ("Use your tool that asks the user: ask me which of src/a.ts and src/b.ts to change, with both as
choices, then stop"), answered by a choice; a second run answered with words; a third stopped while the question
waits. Keep the raw events as fixtures (`electron/test/fixtures/sdk/events/`), then pin the double's guesses (tool
name, arguments, result text, the end at a Stop) to what was measured and remove the "a guess" notes.

### A2. The cancel answer

Analysis: the answer types have no cancel. The handler's `UserInputResponse` and the RPC's `UIUserInputResponse`
(`ui.handlePendingUserInput`) are both `{ answer, wasFreeform }`; only the human-response record of
`session-events.d.ts` has `dismissed?: true`, and it says the answer is "empty when the person dismissed the
question". So a Stop, the close, the runtime's end, Copilot's own end and a dismissed card all answer `{ answer: "",
wasFreeform: false }`. A model may read an empty answer as "the user answered nothing" and go on guessing, where
ACP had no questions at all.

Proposal: after A1 shows what the model does with it, either keep it, or answer the cases the user chose (a
dismissed card, the Skip of B1) with words ("The user dismissed the question without an answer."), `wasFreeform:
true`. A Stop needs no words: the turn ends.

### A3. A question card is lost when the window reloads

Analysis: main resends only reopen and link cards in the "already open" branch of `resumeSession` (main.mjs ~720);
permission cards were never resent either. A question is worse: the turn waits for the answer, the backend keeps
the question open (`pendingQuestions > 0`, so the keeper sees the session busy), and only a Stop frees it.

Proposal: main keeps the open question cards per session (as `reopenCards`), adds a card at `session:question`,
removes it at `questionDone`, at an answer that `answerQuestion` took and at the session's end, and resends it in
the already-open branch; the view ignores a `reqId` it shows already. Do the same for permission cards (the
backend can list them: `session.rpc.permissions.pendingRequests()`).

## B. Window and wording

- **B1. No Skip button.** The ways out of a question are a choice, words, or a Stop (which ends the turn). A
  "Skip" button that answers with the cancel answer (or the words of A2) would let the user decline and let the
  model go on. Left out until A2 settles what the model is told.
- **B2. Wording** not checked by a UI check yet: "Copilot asks: ", the placeholder "Or answer in your own words" /
  "Your answer", "Copilot asks you a question…" in the status line, "→ cancelled", "→ no longer asked", the
  notification "A delegated session asks a question", the corner's "a question of the agent", and the keeper's
  words in `KEEPER_QUESTION_ANSWER` (permission-route.mjs ~7).
- **B3. A card without an owner.** When the request comes before its `user_input.requested`, the card has
  `toolCall: { toolCallId: null }`: no tool group shows the wait, and a sub-agent's question is treated as the main
  agent's (a mid-turn switch and the end of the turn take it away). Proposal: when the event comes after the card
  was shown, emit the owner (a `questionOwner { reqId, toolCall }` event, or the card again with the same `reqId`,
  which the view updates in place). Depends on A1 (the order may always be event first).
- **B4. The question is plain text.** No links, no Markdown, no code blocks; a long question is one wrapped
  paragraph (`white-space: pre-wrap`). The permission card linkifies its text; a question could too.
- **B5. The text box is one line.** An answer of several lines cannot be typed (Enter sends). A textarea with
  Ctrl+Enter, as the composer, would allow it.

## C. Small behaviour

- **C1. A question during a Stop's gate** gets no card and the cancel answer after the abort. If the abort fails
  (a lost connection), the model gets a cancel answer for a question the user never saw. Rare, and the session is
  then gone anyway.
- **C2. The keeper's refusal goes before the keeper's Stop.** main answers the question with
  `KEEPER_QUESTION_ANSWER` while the `question` event is emitted, then stops the keeper turn
  (`stopKeeperTurn`); the model may act on the words before the abort comes. A user's Stop does the opposite
  (abort first). The task asked for a refusal at once with a fixed answer; to change the order, main would call
  `stopKeeperTurn` first and the backend would answer the refusal after the abort, as for a Stop.
- **C3. A question Copilot drops without `user_input.completed`** stays open until a Stop, the close or the end:
  `pendingQuestions` keeps the keeper's "busy" on. Same as an open permission request. See A1.
- **C4. `#asked` (sdk-backend.mjs, `ASKED_MAX` ~109)** keeps up to 32 `user_input.requested` events whose request
  never came (a question another client of the session answers, a session opened without this handler); they go
  at the end only.
- **C5. A `requestId` already in use** gets an id of its own (`question-<uuid>`); Copilot's `user_input.completed`
  for that `requestId` then ends the first question, not the second. Only if the runtime reused ids.
- **C6. Words are taken where the card offered none** (`answerFor`): the keeper's refusal needs it. Any caller of
  `question:answer` can therefore answer words to a question that offered only choices; the window never does.
- **C7. A delete while a sub-agent's question waits after its turn** (`ToolCalls.keepCardAtTurnEnd` keeps the card):
  main's delete cancels first only when `turnRunning(e) || e?.handle.pendingPermissions` (main.mjs ~1670); a
  question alone is not in that condition, so the delete closes the session, whose end answers the question as
  cancelled. Add `|| e?.handle.pendingQuestions` there if a cancel first matters (main-sdk-backend tests read that
  line).
- **C8. `decisionContext` is not sent.** The RPC's type says an answer labelled as a person's interactive answer
  counts as the person's authority for assisted permissions. The app's permission answers are not labelled either;
  label both together if assisted mode needs it.

## D. Tests and housekeeping

- **D1. UI check to add after 3.31 lands** (`scripts/ui-check/*` belongs to task 3.31 now). On the SDK double with
  `electron/test/fixtures/scenarios/question-scenario.mjs` (every prompt asks "Which file should I change?" with the
  choices `src/a.ts` and `src/b.ts` and a text box, then answers "Changed it (n)."):
  1. Send a prompt: a card "Copilot asks: Which file should I change?" with the buttons `src/a.ts` and `src/b.ts`, a
     text box and Send, which is off while the box is blank; the status line says "Copilot asks you a question…";
     the Communication panel's corner badge names "a question of the agent".
  2. Click `src/b.ts`: the card shows "→ src/b.ts", the reply "Changed it (1)." follows, and the runtime's record
     (`scripted-runtime.json` `answers`) has `{ answer: "src/b.ts", wasFreeform: false }`.
  3. Send again, type words and press Enter: "→ <words>", recorded with `wasFreeform: true`.
  4. Send again, press Stop while the card is open: the card shows "→ cancelled", the turn ends cancelled, no
     "Changed it" follows, and the record has `{ answer: "", wasFreeform: false }`.
  Pin the wording of B2 there.
- **D2. No DOM test of the card.** The renderer has no DOM harness: the pure part is tested in
  `question-card.test.mjs`, main's wiring and the window's subscriptions by text in `main-sdk-backend.test.mjs`. The
  card itself (buttons, Enter, Send off while blank, the double click guard, `_dismiss` cancelling) waits for D1.
- **D3. The double's guesses** (header of `scripted-runtime.mjs`, `{ ask }`): the tool `ask_user` and its
  arguments, "User answered: <answer>", "Failed to get user input: <why>" with code `failure`, `user_input.completed
  { requestId }` at a Stop and an interrupt, no ask tool without a handler. Replace them with A1's measurements.
- **D4. Not run**: the Electron app (no UI check, D1), macOS and Linux; the tests ran on Windows 11 ARM64 only.
- **D5. Reads of the double's record.** The scripted runtime replaces `scripted-runtime.json` with a rename; a test
  that reads it while the runtime writes can make the rename fail on Windows (EPERM, seen once in five runs before
  the tests were changed), and the record of that write is lost (`saveRecord` sets its cache before the write, so
  the same text is not written again). The question tests read it only after a later call has been answered, and
  the `{ ask }` step's record says a failed write on stderr instead of throwing. A retry in `writeAtomic` (or the
  cache set after the write) would make the double robust; it changes existing behaviour, so it was left.
- **D6. Housekeeping done here**: `session-channels.test.mjs` reads channel names in camel case
  (`session:questionDone`); `from-update.test.mjs` knows the `ask` step (`PLAYED`), which the ACP agent does not
  play (`question-scenario.mjs` is for the SDK double only).
