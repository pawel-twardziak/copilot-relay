# Reject with feedback on the permission card: deferred findings

Branch `feat/sdk-reject-feedback`, on `feat/sdk-backend` (b5bbb73). Task 4.6 of
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`; design section 5, "Reject with feedback (task 4.6)".

What the branch does, in short:
- `electron/backend/sdk-permissions.mjs`, `resultFor(decided, optionId, feedback)` (~86): with `reject_once`, a
  text that is not blank goes with the reject, trimmed (`{ kind: "reject", feedback }`, the SDK's
  `PermissionDecisionReject`); a blank, missing or non-string text is a plain `{ kind: "reject" }`. Approvals and a
  dismissal (`null`) never carry one.
- `electron/backend/sdk-backend.mjs`, `SdkSession.answerPermission(reqId, optionId, feedback)` (~645): hands the
  text to `resultFor`.
- `electron/main.mjs`, `permission:answer` (~1798): a fourth argument, handed on as it came; `electron/preload.cjs`,
  `answerPermission(sessionId, reqId, optionId, feedback)`. Main's own answers (the keeper refusal, the relay
  approval) pass no text.
- `electron/renderer/app.js`, `SessionView.permission()` (~2317, `askWhy` ~2361): a "Reject with feedback…" button
  after the backend's options, shown when the card has a `reject_once` option (`ToolCalls.rejectWithFeedback`,
  `renderer/tool-calls.js` ~32). It turns the row of choices into a one-line field (1000 characters at most) with
  Reject and Back: Enter sends, Escape goes back to the choices and puts the focus on the button. The answered card
  says "→ Rejected with feedback: <text>", or the reject option's name ("Deny") for a blank text. The other buttons
  are unchanged (the change is additive; the card's payload `{ reqId, toolCall, options }` has no new field).
- The double (`electron/test/fixtures/sdk/scripted-runtime.mjs`) records every answer it gets in
  `scripted-runtime.json` `answers` (`{ requestId, result, settled }`, a late answer too). The hand-made fake of
  `sdk-backend-orders.test.mjs` now logs `permissions.handlePendingPermissionRequest` in its `calls`.
- The broker's own sessions (`src/sdk-agent.mjs`) and its page (`POST /api/permission { agent, reqId, optionId }`)
  keep a plain reject: they call `resultFor` with two arguments. The app's sessions have no remote path that answers
  a permission (only the broker's own agents are answered over HTTP).

Tests: `sdk-permissions.test.mjs` (2), `sdk-backend-orders.test.mjs` (1, the fake), `sdk-backend.test.mjs` (1, the
double through the backend), `scripted-runtime.test.mjs` (1, the double's record), `tool-calls.test.mjs` (2, the
renderer's pure part), `main-sdk-backend.test.mjs` (1, main's, the preload's and the card's text). Seeded faults:
17 of 17 caught (a script in the session's scratchpad, not kept: the text dropped, not trimmed, sent blank, put on
an approval or a dismissal; the backend, main, the preload or the card dropping it; the double recording nothing,
only settled answers, or not saving; the renderer helper not trimming, offering the choice without a reject option
or for any reject kind; Escape not going back; the keeper refusal sending a text).

Not reviewed yet when this file was written; the review adds its findings here.

## A. Worth doing first

1. **What the model does with the text is not measured.**
   - Where: `resultFor` (sdk-permissions.mjs ~86); nothing in the app reads the effect.
   - Analysis: the types say the reject carries `feedback` ("Optional feedback explaining the rejection",
     rpc.d.ts `PermissionDecisionReject`) and that the completion says `denied-interactively-by-user { feedback }`
     (session-events.d.ts). No run showed the tool's failure text the model gets, whether it contains the feedback
     (for a plan the runtime writes "Plan not approved. User feedback: ...", fixture `plan-mode`, line 96), whether
     the turn goes on after a reject (the completion type also has `forceReject`, "Whether to force-reject the
     current agent turn", which a client cannot send), or whether the runtime stores the text in `events.jsonl`.
     A free run cannot show it: the request comes only from a model's tool call.
   - Proposal: a step in the opt-in paid turn test (live-smoke A2): a shell request rejected with the feedback
     "Do not run it; reply with exactly FEEDBACK-SEEN-<n>." and the check that the reply has the token; record the
     run as a fixture (`permission-reject-feedback.jsonl`) with the `tool.execution_complete` of the rejected call,
     then give the double the measured words (D2).

2. **UI check to add after 3.31 lands** (3.31 owns `scripts/ui-check/*`; nothing was changed there).
   - What it does, on the double: a scenario whose prompt asks for a permission (the existing permission scenarios
     will do, e.g. the panel scenario's second prompt or `permission-wait-scenario.mjs`). On the card: the
     "Reject with feedback…" button is there and not `.primary` (the driver's `answerPermission` still clicks the
     first primary button); a click turns the row into the field, which has the focus, with Reject and Back; Escape
     brings the three choices and the button back, focused; a second click, the text "Use the test folder instead",
     Enter: the card is `.done` with "→ Rejected with feedback: Use the test folder instead", the turn ends.
   - The double receives the text: `answers.at(-1)` of `<COPILOT_HOME>/session-state/<id>/scripted-runtime.json` is
     `{ requestId, result: { kind: "reject", feedback: "Use the test folder instead" }, settled: true }`.
   - A second card answered with an empty field and Enter: "→ Deny", the answer `{ kind: "reject" }`.
   - Needs the driver to know the double's `COPILOT_HOME` (3.31 decides how).

## B. Window and wording

1. **"Reject with feedback…" next to "Deny".** The task and the SDK say reject, the card's own option (task 3.11)
   says "Deny": two words for one thing on one card. Kept the task's wording. Proposal: the owner picks one, e.g.
   "Deny with feedback…" (and "→ Denied: <text>"), or "Reject" for both.
2. **Not seen in a window.** The Electron app was not launched on this branch and no UI check ran (A2): the button's
   place in the row, the field in the narrow layout and the drawer, the focus moves, the placeholder ("Why? Copilot
   reads this. Enter sends, Esc goes back"), the answered card's line, a long text in it, the dark theme.
3. **One line only.** The field is an `<input>`: a pasted text with line breaks becomes one line, 1000 characters at
   most. Proposal, if the owner wants paragraphs: a textarea with Shift+Enter for a new line.

## C. Small behaviour

1. **Back drops the text.** Opening the field again starts empty.
2. **A failed answer still closes the card**, and an answer that came too late (the request was settled meanwhile:
   `answerPermission` false) is not told: the same as the other choices today.
3. **The sent text is live only.** Permission cards are not replayed, so a reopened session shows no card and not
   the text the user sent (as for every answered card). Whether Copilot keeps it in its own history is part of A1.
4. **The broker's own sessions keep a plain reject.** Candidate: a text field on the page (`public/index.html`),
   `feedback` in `POST /api/permission`, and `SdkAgent.answerPermission(reqId, optionId, feedback)` handing it to
   `resultFor` (the shared part is ready).
5. **The ACP backend ignores the text.** It is not wired since Phase 3 (`backend/index.mjs` builds the SDK backend
   only) and is deleted in task 3.33; were it wired, the window would offer the choice on its cards (they have a
   `reject_once` option) and the text would be dropped.
6. **A sub-agent's card and a delegated child's card** use the same card and path; not tested apart.

## D. Tests and housekeeping

1. **The card's DOM part is tested from app.js's text only** (`main-sdk-backend.test.mjs`: the answer with the text,
   Enter, Escape and Back, the button's condition, the other choices unchanged), not run in a DOM. A2 runs it.
2. **The double's words for a denied tool are a guess.** A `{ perm }` step plays its next step whatever the answer;
   the `{ relay }` step's denial says "The user rejected this tool call." without the feedback. After A1: the
   measured words, with the feedback if the runtime gives it to the tool's result.
3. **Merge with task 4.4** (the user-input card, built in parallel): `tool-calls.js`'s export line and the code after
   the permission card's choices in `app.js` may conflict textually; keep both.
4. **The live test** (`sdk-backend-live.test.mjs`) is not extended: the feedback needs a turn (A1).
5. **Platforms:** the unit tests ran on Windows 11 ARM64 only; macOS and Linux were not run.
