# Questions from the agent on the SDK path: deferred findings

Branch `feat/sdk-user-input`, on `feat/sdk-backend` (b5bbb73). Task 4.4 of the ACP to SDK plan: questions from the
agent (`onUserInputRequest`), a card with choices and free text, cancelled by Stop, refused in keeper turns. The
flow is design section 5.1 (`docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`).

What was built:
- `electron/backend/sdk-questions.mjs` (pure): `questionCard`, `answerFor`, `CANCELLED` (`{ answer: "", wasFreeform:
  false }`).
- `electron/backend/sdk-backend.mjs`: the handler `_userInput` (~259) at create, resume and recreate; the `question`
  and `questionDone` events; `answerQuestion` (~773), `pendingQuestions` (~349); a Stop takes the open questions at
  once and answers them with its abort (`cancel` ~715, `#cancelQuestions` ~295, `#answerStopped` ~305);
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
- what the model does with the cancel answer and with the keeper's refusal (A2);
- whether the runtime takes `{ answer: "", wasFreeform: false }` at all: it is a "choice" that is not among the
  choices, and a runtime that checks the choices when `allowFreeform` is false might reject it (A2).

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

The SDK 2.0.1 types have no cancel or decline anywhere on this path: `UserInputRequest` carries only `requestId`
besides the question, the responses are `{ answer, wasFreeform }`, and the handler gets no cancellation token. Two
other ways exist:
- throwing from the handler: the SDK answers the request with a JSON-RPC error (-32603), which the runtime probably
  turns into a failed tool call (unmeasured);
- the elicitation variant: `interaction.askUserVariant: "elicitation"` with `interaction.onElicitationRequest`, whose
  result has `action: "accept" | "decline" | "cancel"` (`types.d.ts`): a real refusal, but another handler, another
  card (a structured form) and another request.

Proposal: `""` is fine for a Stop, the close and the end (the turn ends, nobody reads it). For a dismissed card (a
mid-turn switch, the end of a turn that left a subagent's card, the Skip of B1) words are better ("The user dismissed
the question without an answer.", `wasFreeform: true`); decide after A1 shows what the model does with each, and
whether the elicitation variant is worth its card.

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
  which the view updates in place). Depends on A1 (the order may always be event first). Such a card also holds the
  mid-turn delivery of later turns if it is kept (`asking` in `toolBoundary`, app.js, skips only cards with an
  `_agentId`); a main agent's card cannot outlive its turn, so this needs B3's case and a turn that ends without a
  Stop. Fixed in task 4.5's fix round for a request and its event that both came while the handle held its events
  (before `start()`, during an open's replay): the held event gives them to the held card. Left: the request live
  before its event.
- **B6. Switching to a session with an open question card puts the focus in the composer** (`activate`, app.js
  ~3485 `v.input.focus()`), where an answer would wait in the queue. Proposal: focus the card's text box (or the
  card) when the composer is empty, by the rule of `QuestionCard.takesFocus`.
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
  (abort first). In the `queue.clear` round trip of the keeper's Stop the model can act on the keeper's words, tools
  that need no permission (reads) included. There is no double answer: the refusal removes the question before the
  Stop's `#cancelQuestions` runs. The task asked for a refusal at once with a fixed answer; to change the order, main
  would call `stopKeeperTurn` first and the backend would answer the refusal with the abort, as for a Stop.
- **C3. A question Copilot drops without `user_input.completed`** stays open until a Stop, the close or the end:
  `pendingQuestions` keeps the keeper's "busy" on. Same as an open permission request. See A1.
- **C4. `#asked` (sdk-backend.mjs, `ASKED_MAX` ~109)** keeps up to 32 `user_input.requested` events whose request
  never came (a question another client of the session answers, a session opened without this handler); they go
  at the end only.
- **C5. A `requestId` already in use** gets an id of its own (`question-<uuid>`); Copilot's `user_input.completed`
  for that `requestId` then ends the first question, not the second. Only if the runtime reused ids.
- **C6. Words are taken where the card offered none** (`answerFor`): the keeper's refusal needs it. Any caller of
  `question:answer` can therefore answer words to a question that offered only choices; the window never does.
- **C7. (fixed in the fix round)** A delete while a sub-agent's question waits after its turn now cancels first:
  `sessions:delete` (main.mjs ~1670) and the `working` count of `broker:status` read `pendingQuestions` as they read
  `pendingPermissions`.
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
  `question-card.test.mjs`, main's wiring and the window's subscriptions by text in `main-sdk-backend.test.mjs`, and
  (since the fix round) the card's wiring in `app.js` by text in `question-card.test.mjs` (`_dismiss` cancels,
  `questionDone()` takes the card away, `switchPoint` answers only permission cards as permissions, `toolBoundary`
  passes `asking`, Esc, the focus). The card's behaviour in a window (buttons, Enter, Send off while blank, the
  double click guard, the focus) waits for D1.
- **D3. The double's guesses** (header of `scripted-runtime.mjs`, `{ ask }`): the tool `ask_user` and its
  arguments, "User answered: <answer>", "Failed to get user input: <why>" with code `failure`, `user_input.completed
  { requestId }` at a Stop and an interrupt, no ask tool without a handler. Replace them with A1's measurements.
  The fake SDK sends `interaction` only when the options have it; the real SDK always sends it
  (`requestUserInput: false` without a handler, client.js). Harmless: the scripted runtime reads only
  `requestUserInput`.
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

## Review (Opus 5.5, high, 2026-12-04)

Nothing must-fix. Verified by the review: every path that ends a question (an answer, a Stop, Copilot's
`user_input.completed`, the close, the runtime's end, a question during a Stop's gate, a held card answered before
`start()`); no double answer (an answer removes the question before any other path can settle it); the card builds
its text with `h()` only (no HTML from the model); `switchPoint` is unchanged for permission cards; the ACP backend is
not affected (`question:answer` answers false, it emits no `question`); packaging (`backend/**` and `renderer/**`
are in `build.files`, `question-card.js` is loaded before `app.js`). 14 of 18 seeded faults caught; the 4 missed are
the three renderer seeds of fix 2 below and the order of the abort and the answer in `cancel()`.

**Fixed in the fix round:**
1. A delete and the broker's `working` count read `pendingQuestions` (C7), with text tests.
2. The card's wiring in `app.js` is tested by text (`question-card.test.mjs`): `switchPoint` answering every card
   as a permission, `_dismiss` no longer cancelling the question, and `questionDone()` doing nothing now fail it.
3. Nothing queued goes out mid-turn while a question card is open: `MessageQueue.canDeliverMidTurn` (message-queue.js
   ~220) takes `asking`, which `toolBoundary` (app.js) sets from the open question cards. Before, it relied on the
   ask tool being in flight, and the request may come before its tool call (A1).
4. The card takes the focus when it opens in the session shown, the composer is empty and has the focus (or nothing
   has): its text box, else its first choice (`QuestionCard.takesFocus`); a draft, a dialog or the find bar keep it.
   Esc on the card stops, as in the composer; when the card closes with the focus in it, the composer takes it back.
5. The order of the abort and the answer: the comment of `cancel()` (~710 to 750) and design 5.1 now say what holds
   (the answer waits for the abort, not before the `queue.clear` round trip; on the wire the abort comes first
   whichever of the two lines runs first). No test pins the order of the two lines, and none can: it does not
   change the wire.

Left as is (above): C2's addition, A2's addition (other ways to cancel; the empty "choice"), A1's check that the
runtime takes the cancel answer, the double's `interaction` (D3).

## Re-review of the fix round (Opus 5.5, high, 2026-12-04)

Nothing must-fix; the delete and broker change, the wiring tests, `asking` and the abort-order comment were found
right. Verified: the abort-order comment against vscode-jsonrpc (the request is written when `abort()` is called, a
handler's reply after the handler's promise settles); Esc does not reach the composer twice (the card's handler is on
the card, the composer's on the composer); `asking` is computed from the live cards at each tool boundary; a delete
with only questions open cancels first; the focus is not taken from other views, dialogs, the find bar, the rename
box, the More menu or the drawer. 13 of 15 seeds caught; the 2 missed were the focus going back to the composer and
`switchPoint`'s skip of a subagent's card, now tested.

**Fixed in the second fix round** (all with text tests in `question-card.test.mjs`, pure tests where there is a pure
part; 9 of 9 seeds caught):
1. A card without a text box takes the focus itself (`tabindex="-1"`: Esc works, Tab reaches the choices), never its
   first choice: a Space or Enter typed as the card arrives pressed it.
2. Taking the focus does not scroll a log scrolled up: `focus({ preventScroll: !this.follow })`.
3. Esc in an answer box with words clears them and goes no further (`stopPropagation`); Esc on an empty box or the
   card stops as before; nothing while an input method composes (`QuestionCard.escapeAction`).
4. A subagent's card kept from an earlier turn no longer holds the mid-turn delivery of later turns (`asking` skips
   cards with an `_agentId`, as `switchPoint` does; B3 for a card without an owner).
5. Tests for the focus going back to the composer when a card closes with the focus, and for `switchPoint`'s skip of
   a subagent's card.

Left: B6 (the focus at a switch to a session with an open card).
