# Session Credit Limit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A per-session AI-credit limit typed into the session header, enforced by Copilot, with a chat card that asks to raise it or stop when it is reached.

**Architecture:** The SDK backend sets and tracks `maxAiCredits` and turns the runtime's `session.info` / `session_limits` into an event. Main keeps one small state per open session (the limit, and the card while it is unanswered) and sends it to the window as `session:limit`. The window draws the header field and the card, and holds its message queue while that state has a card.

**Tech Stack:** Electron main (ESM `.mjs`), classic-script renderer modules (`globalThis.X` + `require()` in tests), `@microsoft/copilot-sdk` 2.0.1, `node --test`, `scripts/ui-check`.

**Spec:** `docs/superpowers/specs/2026-12-21-credit-limit-design.md`

## Global Constraints

- No new dependencies. Renderer modules are pure classic scripts, loaded by a `<script>` in `index.html` before `app.js`.
- UI texts are English and live in `renderer/credit-limit.js`, not inline in `app.js`.
- Minimum limit 30. A new limit must be above the credits used. An empty field means no limit (`limits: null`).
- The continue message is exactly `Continue.`.
- Only `Raise and continue` / `Continue` may send a message. Nothing else on the card spends credits.
- After any commit or failure the field shows the runtime's tracked value.
- Unknown `session.info` types stay ignored. A runtime without the limit calls must not break the session.
- Commands run from the worktree root `.claude/worktrees/feat+credit-limit`. Commit after each task with the session's attribution line.

## Review Focus

- `50,5` typed with a Polish decimal comma: accepted as 50.5, not refused (Task 4, `parse accepts a decimal comma`).
- Alt-Tab away while half a number is typed: nothing is committed, the text stays (Task 4, UI check `limit-field`).
- A message typed in the composer while the card is open: it waits in the queue and is delivered after the raise, not lost or blocked (Task 5, UI check `limit-card`).
- The limit raised in the header, or by the CLI's `/limit`, while the card is open: the card must not ask for a raise that already happened (Task 3, `a raise from elsewhere`; Task 5, UI check `limit-card-header`).
- The credits-used read fails or is late: the card still shows and works, without a wrong figure (Task 3, `used unknown`; Task 4, `card view without used`).

## Shared shapes

```js
// backend handle event "limitReached"
{ kind: "cut" | "finished", limit: number | null, used: number | null }
// backend handle event "creditLimit"
{ limit: number | null }
// main -> window, channel "session:limit"
// rev: grows in main with every change of any session's state (one counter for the app's run). An invoke's answer can
// overtake the events sent before it, so the window ignores a view whose rev is below the last one it applied.
// `limit:get`, `limit:set` and `limit:answer` answer with the same view (limit:answer: false when nothing was answered).
{ sessionId, rev: number, limit: number | null, card: null | {
    status: "open" | "stopped", kind: "cut" | "finished",
    limit: number | null,   // the limit that was reached, unless raised
    used: number | null,
    raised: boolean,        // cut only: the limit was raised or removed, `Continue.` not sent yet
    from: string | null,    // the name of the session whose relay message waits
    chain: null | { id: string, origin: object } // the window's fbSeq, for a view rebuilt after a reload
} }
```

---

### Task 1: Limit rules and the translator

**Files:**
- Create: `electron/backend/sdk-limits.mjs`
- Modify: `electron/backend/sdk-events.mjs` (`SIGNALS`, `createTranslator`: the `session.info` case ~221, `signals()` ~308)
- Test: `electron/test/sdk-limits.test.mjs`, `electron/test/sdk-events.test.mjs`

**Interfaces — Produces:**
- `observeLimit(limit: number | null, event) -> number | null`
- `limitPatch(value: number | null) -> { execution: { limits: { maxAiCredits: number } | null } }`
- `isLimitError(error) -> boolean`: the message contains `Session limit reached` (any case)
- `limitLine(limit: number | null) -> string`
- translator signal `{ type: "limit", kind: "cut" | "finished", event }`

- [ ] **Step 1: Link the dependencies.** The worktree has none: `ln -s ../../../node_modules node_modules` and `ln -s ../../../../electron/node_modules electron/node_modules`. Add `node_modules` to `$(git rev-parse --git-path info/exclude)`. Run `npm test` once and note the failures that exist before any change.

- [ ] **Step 2: Write the failing tests for `sdk-limits`**

```js
const start = (d) => ({ type: "session.start", data: d });
test("observeLimit: a start or resume is a snapshot, a change says the new value", () => {
  assert.equal(observeLimit(null, start({ sessionLimits: { maxAiCredits: 50 } })), 50);
  assert.equal(observeLimit(50, { type: "session.resume", data: {} }), null);
  assert.equal(observeLimit(50, { type: "session.resume", data: { sessionLimits: null } }), null);
  assert.equal(observeLimit(50, { type: "session.session_limits_changed", data: { sessionLimits: { maxAiCredits: 80 } } }), 80);
  assert.equal(observeLimit(50, { type: "session.session_limits_changed", data: { sessionLimits: null } }), null);
});
test("observeLimit skips sub-agents, replay checkpoints and other events", () => {
  assert.equal(observeLimit(50, { ...start({}), agentId: "a" }), 50);
  assert.equal(observeLimit(50, { ...start({}), checkpoint: true }), 50);
  assert.equal(observeLimit(50, { type: "session.idle", data: {} }), 50);
});
test("limitPatch, isLimitError, limitLine", () => {
  assert.deepEqual(limitPatch(50), { execution: { limits: { maxAiCredits: 50 } } });
  assert.deepEqual(limitPatch(null), { execution: { limits: null } });
  assert.equal(isLimitError(new Error("Request session.history.compact failed with message: Session limit reached. Increase or unset the session limit to continue.")), true);
  assert.equal(isLimitError(new Error("Nothing to compact")), false);
  assert.equal(limitLine(30), "Credit limit reached (30 AI credits).");
  assert.equal(limitLine(null), "Credit limit reached.");
});
```

- [ ] **Step 3: Write the failing translator tests** in `sdk-events.test.mjs`, with root events pushed live unless noted. `INFO` is `session.info` with `{ infoType: "session_limits", message: "Session limit reached. …" }`:
  - `user.message` → `INFO`: one signal `limit`, kind `cut`, no updates.
  - `user.message` → `assistant.message` with `toolRequests: [{…}]` → `INFO`: `cut`.
  - `user.message` → `assistant.message` with `toolRequests: []` → `INFO`: `finished`.
  - a finished turn, then a new `user.message` → `INFO`: `cut` (a new root user message resets it).
  - an `assistant.message` or `INFO` with an `agentId` changes nothing and gives no signal.
  - `session.info` with `infoType: "something_new"`: no signals, no updates.
  - replay of `session.start { sessionLimits: { maxAiCredits: 30 } }` → `INFO` (id `e9`): no signals, and one `agent_message_chunk` with text `Credit limit reached (30 AI credits).` and `messageId` `e9`, so it is a bubble of its own.

- [ ] **Step 4: Run, expect FAIL:** `node --test electron/test/sdk-limits.test.mjs electron/test/sdk-events.test.mjs`

- [ ] **Step 5: Implement.** The translator keeps the root's last reply state (`null | "tools" | "answer"`) and its own `limit` through `observeLimit`, both also during a replay. `signals()` cannot decide this one from the type alone, so the `session.info` case pushes the signal itself.

- [ ] **Step 6: Run, expect PASS.** Commit: `feat(sdk): the credit limit's rules and its signal`

### Task 2: Backend handle and the scripted runtime

**Files:**
- Modify: `electron/test/fixtures/sdk/scripted-runtime.mjs` (header comment, `options.update` ~1632, `session.start` ~1709, `session.resume` ~1746, `history.compact`, prompt start, steps)
- Modify: `electron/backend/sdk-backend.mjs` (`#live`, `#track`, `#carry`, `#setCarried`, `rememberTurnless`, `compact`)
- Test: create `electron/test/sdk-backend-limits.test.mjs`

**Interfaces:**
- Consumes: Task 1's functions and signal.
- Produces, on the session handle: `get creditLimit(): number | null`; `setCreditLimit(value: number | null): Promise<{ limit: number | null }>` (rejects with the runtime's message); events `creditLimit` and `limitReached`.

**The double, as the probe measured it:**
- `options.update` with `execution.limits`: refuses below 30 with `Minimum session limit is 30 AI credits.`, and a value not above the used credits with `This session has already used <n.nn> AI credits. The session limit must be above <n.nn>.`. Otherwise it stores the value and emits a stored `session.session_limits_changed`.
- `session.start` and `session.resume` carry `sessionLimits` when one is set.
- A new step `{ credits: n }` adds n to the session's used credits. When that takes them over the limit, it emits a stored `session.info` `session_limits`.
- `usage.getMetrics` answers `{ totalNanoAiu: used * 1e9, modelMetrics: {} }`. The credits also go into `{ checkpoint }` steps as `totalNanoAiu`.
- A prompt sent while used ≥ limit plays no steps and does not use up a scenario entry: `user.message`, `assistant.turn_start`, the info, `assistant.turn_end`, idle.
- `history.compact` over the limit fails with `Session limit reached. Increase or unset the session limit to continue.`
- Scenario option `noLimits: true`: `options.update` with `execution` fails as an unhandled method.

- [ ] **Step 1: Write the failing tests** (helpers from `sdk-backend-helper.mjs`)
  - `a limit set on a session`: `setCreditLimit(50)` resolves `{ limit: 50 }`, `creditLimit` is 50, exactly one `creditLimit` event `{ limit: 50 }`; `setCreditLimit(null)` gives null and one more event.
  - `a refusal keeps the tracked limit`: with 50 set, `setCreditLimit(10)` rejects with /Minimum session limit is 30/, and `creditLimit` stays 50.
  - `a runtime without limits`: with `noLimits`, `setCreditLimit(50)` rejects, `creditLimit` is null, and a following prompt ends `end_turn`.
  - `a stored session opens with its limit`: set 50, one turn, close, open: `creditLimit` is 50 after `start()` and the held events.
  - `the limit crossed by a finished answer`: limit 30, a turn with `{ credits: 47.26 }` after its text: `limitReached` first `{ kind: "finished", limit: 30, used: null }`, emitted before `prompt()` resolves, then `{ kind: "finished", limit: 30, used: 47.26 }`.
  - `a blocked turn`: the next prompt resolves `end_turn` with no agent text, and `limitReached` has kind `cut`.
  - `getMetrics fails`: only the first `limitReached` comes, and nothing rejects.
  - `compact over the limit`: rejects with /Session limit reached/ and emits `limitReached` kind `finished`.
  - `a limit set before the first turn survives a close and reopen`: the recreated session has `creditLimit` 50 (carried like the name and the selects).

- [ ] **Step 2: Run, expect FAIL:** `node --test electron/test/sdk-backend-limits.test.mjs`

- [ ] **Step 3: Implement the double, then the handle.**
  - `setCreditLimit` calls `rpc.options.update(limitPatch(value))`, treats `success: false` as an error, uses `#lostIf` as `setPrompt` does, and applies the value itself on success. The later event with the same value emits nothing.
  - `limitReached` goes out synchronously with `used: null`, so it is in the window before the prompt's answer. The second one follows `rpc.usage.getMetrics()` (`totalNanoAiu / 1e9`), and is dropped when the limit changed or a newer `limitReached` came meanwhile.
  - `#carry` gets `limit`, copied in `rememberTurnless` and set in `#setCarried`. A failure there is a notice.

- [ ] **Step 4: Run, expect PASS**, with the whole backend suite: `node --test "electron/test/sdk-*.test.mjs" electron/test/scripted-runtime.test.mjs`. Commit: `feat(sdk): set, track and report a session's credit limit`

### Task 3: Main's state, IPC and the keeper

**Files:**
- Create: `electron/credit-limit.mjs`
- Modify: `electron/main.mjs` (`attach`, `resumeSession` already-open branch, `keeperRun`, keeper `optedOut`, new handlers), `electron/preload.cjs`, `electron/usage.mjs` (`summarize`)
- Test: `electron/test/credit-limit.test.mjs`, `electron/test/usage.test.mjs`, and a main-level test next to `electron/test/main-sdk-backend.test.mjs`'s pattern

**Interfaces:**
- Consumes: the handle's `creditLimit`, `setCreditLimit`, and both events.
- Produces:
  - `createLimitState() -> { reached({ kind, limit, used, from, chain }), changed(limit), answered("continue" | "stop") -> boolean, view() -> { limit, card }, blocked() -> boolean }`, with `view()` in the shape of "Shared shapes".
  - `api.setCreditLimit(sessionId, value | null) -> Promise<{ limit }>` (`limit:set`), `api.limitAnswer(sessionId, "continue" | "stop") -> Promise<boolean>` (`limit:answer`), `api.onLimit(fn)` (`session:limit`).
  - `summarize(...)` also returns `creditsUsed: number | null` (the unrounded `aiCredits`).

- [ ] **Step 1: Write the failing tests for the state**
  - `reached` opens a card `{ status: "open", kind: "cut", limit: 30, used: null, raised: false, from: null, chain: null }`. A second `reached` with `used: 47.26` replaces it, and one with `used: null` keeps the known figure.
  - `a raise from elsewhere`: open `cut` card (30, 47.26) → `changed(80)`: still open, `raised: true`, card `limit: 80`. `changed(null)`: `raised: true`, card `limit: null`. `changed(40)` (not above 47.26): `raised: false`, card `limit: 40`.
  - open `finished` card → `changed(80)`: card null.
  - `answered("stop")`: status `stopped`, `blocked()` true. Then `changed(80)`: card null, `blocked()` false.
  - `answered("continue")`: true and card null when raised; false with the card unchanged when not raised.
  - `reached` on a stopped card opens it again.
  - `used unknown`: open `cut` card with `used: null`, `changed(80)` counts as raised.
  - `answered` without a card: false.

- [ ] **Step 2: Write the failing usage and main tests**
  - `summarize({ session: { aiCredits: 8.4216, … } }).creditsUsed` is 8.4216, and null without a session.
  - Main, on the double: `limit:set` 50 sends `session:limit` `{ limit: 50, card: null }`. A blocked prompt sends an open card before `sessions:prompt` answers. `sessions:open` of the already open session sends the card again. `limit:answer` "stop" keeps a `stopped` card.
  - `limit:set` refuses anything but null or a finite positive number, before the handle is called.

- [ ] **Step 3: Run, expect FAIL:** `node --test electron/test/credit-limit.test.mjs electron/test/usage.test.mjs electron/test/main-sdk-backend.test.mjs`

- [ ] **Step 4: Implement**
  - `attach` creates the entry's state, sends `session:limit` once (it clears a view the window keeps, as `session:hold` does), and sends it again on every `creditLimit` and `limitReached`.
  - `from` and `chain` come from `entry.chain.snapshot()`: `chain` is `{ id: seq, origin }` while a chain runs, `from` is `recipientName(entry, origin)` when `origin.kind === "relay"`, else null.
  - `limitReached` with `used: null` also calls `notifyIfUnfocused("A session reached its credit limit", "Open Copilot Sessions to raise it or stop.")`. The second one does not.
  - `limit:answer` "stop" on a `cut` card calls `entry.chain.start()`: the chain ends and nothing is forwarded.
  - Keeper: while `blocked()`, `optedOut` is true, and every change of `blocked()` calls `keeper.replan(sessionId)`. A `limitReached` during `entry.keeping` has kind `finished` whatever the handle said, no `from` and no `chain`. `keeperRun` then answers the error `credit limit reached`, and the session gets the notice `Keep cache: credit limit reached` once. The runner's own "Automatic compaction failed" notice is not shown for that error: add the case in `cache-keeper-runner.mjs` with a test in `cache-keeper-runner.test.mjs`.

- [ ] **Step 5: Run, expect PASS**, then `npm test`. Commit: `feat(desktop): main keeps a session's credit limit and its card`

### Task 4: The header field and its tooltip

**Files:**
- Create: `electron/renderer/credit-limit.js`, `electron/test/fixtures/scenarios/limit-scenario.mjs`
- Modify: `electron/renderer/index.html`, `electron/renderer/app.js` (constructor, `.head` ~616, `usage()` ~1859, the dead and deleting paths, the `api.on…` block ~5840), `electron/renderer/style.css`
- Test: `electron/test/credit-limit-view.test.mjs`, `scripts/ui-check/checks.mjs` (`limit-field`)

**Interfaces:**
- Consumes: `api.setCreditLimit`, `api.onLimit`, the usage view's `creditsUsed`.
- Produces `globalThis.CreditLimit`:
  - `parse(text, used: number | null) -> { value: number | null } | { error: string }`
  - `figure(n) -> string`: at most two decimals, no trailing zeros (`47.26`, `50`)
  - `tooltip({ limit, used, error }) -> string[]`, one entry per line
  - `cardView(card) -> { title, line, note, waiting, field: { value: string } | null, primary, stop }`, texts or null
  - `doneLine({ action, limit, from }) -> string`, with action `raised | removed | continued | stopped | reopened`
  - `CONTINUE = "Continue."`

- [ ] **Step 1: Write the failing tests**

```js
test("parse accepts a decimal comma, blanks around it and an empty field", () => {
  assert.deepEqual(parse(" 50,5 ", 8.42), { value: 50.5 });
  assert.deepEqual(parse("  ", 8.42), { value: null });
  assert.deepEqual(parse("50", null), { value: 50 });
});
test("parse refuses with the reason", () => {
  assert.deepEqual(parse("abc", 0), { error: "Enter a number of AI credits." });
  assert.deepEqual(parse("-5", 0), { error: "Enter a number of AI credits." });
  assert.deepEqual(parse("29.9", 0), { error: "The minimum is 30 AI credits." });
  assert.deepEqual(parse("47.26", 47.26), { error: "Already used 47.26 AI credits: enter more." });
});
test("tooltip", () => {
  const rules = ["Minimum 30, above what is used", "Soft cap: one model call can go over it", "Empty: no limit"];
  assert.deepEqual(tooltip({ limit: 50, used: 8.4216, error: null }), ["Limit 50 AI credits · used 8.42", ...rules]);
  assert.deepEqual(tooltip({ limit: null, used: null, error: "The minimum is 30 AI credits." }), ["The minimum is 30 AI credits.", "No limit", ...rules]);
});
test("card view", () => {
  const card = { status: "open", kind: "cut", limit: 30, used: 47.26, raised: false, from: "Anna", chain: null };
  assert.deepEqual(cardView(card), {
    title: "Credit limit reached", line: "Limit 30 AI credits · used 47.26", note: "Soft cap: one model call can go over it.",
    waiting: "A message from Anna is waiting for this reply.", field: { value: "78" }, primary: "Raise and continue", stop: "Stop here",
  });
  assert.equal(cardView({ ...card, kind: "finished" }).primary, "Raise limit");
  const raised = cardView({ ...card, raised: true, limit: 80 });
  assert.deepEqual([raised.field, raised.primary, raised.line], [null, "Continue", "Limit is now 80 AI credits · used 47.26"]);
  assert.equal(cardView({ ...card, raised: true, limit: null }).line, "No limit now · used 47.26");
});
test("card view without used", () => {
  const v = cardView({ status: "open", kind: "cut", limit: 30, used: null, raised: false, from: null, chain: null });
  assert.deepEqual([v.line, v.field.value, v.waiting], ["Limit 30 AI credits", "60", null]); // twice the limit
});
test("done lines", () => {
  assert.equal(doneLine({ action: "raised", limit: 80 }), "Limit raised to 80 AI credits.");
  assert.equal(doneLine({ action: "removed" }), "Credit limit removed.");
  assert.equal(doneLine({ action: "continued", limit: 80 }), "Limit raised to 80 AI credits. Continuing.");
  assert.equal(doneLine({ action: "continued", limit: null }), "Credit limit removed. Continuing.");
  assert.equal(doneLine({ action: "stopped", limit: 30, from: null }), "Stopped at the credit limit (30 AI credits).");
  assert.equal(doneLine({ action: "stopped", limit: 30, from: "Anna" }), "Stopped at the credit limit (30 AI credits). No reply was sent to Anna.");
  assert.equal(doneLine({ action: "reopened" }), "The session was reopened.");
});
```

  The field's default is `max(ceil(used + limit), 30, floor(used) + 1)`.

- [ ] **Step 2: Run, expect FAIL:** `node --test electron/test/credit-limit-view.test.mjs`. Implement the module, run, expect PASS.

- [ ] **Step 3: Write the UI check `limit-field`** (mode `off`, scenario `limit-scenario.mjs`). The scenario's first turn is a text, `{ credits: 8.42 }`, `{ checkpoint }`, end.
  - The field has the placeholder `limit`, no label, an `aria-label` `Session limit in AI credits`, and follows the usage chip in `.head`.
  - `50` + blur: the runtime record's last `update` has `execution.limits.maxAiCredits` 50, and the field shows `50`. A second blur sends nothing.
  - `60` + Escape: shows `50`, nothing sent. `70` + Enter: 70 set and the field no longer has the focus.
  - `10` + blur: nothing sent, shows `70`, the tooltip opens at once, without a hover, with the first line `The minimum is 30 AI credits.`. It goes after 4 s, on the next input, or on mouse leave.
  - Empty + blur: `limits: null` sent.
  - Half-typed `5` and a `blur` event while `document.activeElement` is still the field (the window lost the focus): nothing sent, text still `5`.
  - Hover: no tooltip after 100 ms, a visible one after 700 ms, whose top edge is below the field's bottom edge and which lies inside the window. It goes on mouse leave. It also shows on keyboard focus.
  - The session closed and opened again shows its limit.

- [ ] **Step 4: Run it, expect FAIL:** `node scripts/ui-check/run.mjs limit-field`

- [ ] **Step 5: Implement the field.** `<input type="text" inputmode="decimal">`, not `type="number"`, because of the comma. The tooltip opens after 400 ms, is one `role="tooltip"` element positioned with fixed coordinates below the field so `.head` cannot clip it, and is linked by `aria-describedby`. A `session:limit` that arrives while the field has the focus updates the stored value, not the text. The error clears on the next input. The field is disabled when the view is dead, deleting or still opening, not during a turn.

- [ ] **Step 6: Run, expect PASS**, with `header`-related checks (`grep -n 'name: ".*header' scripts/ui-check/checks.mjs`). Commit: `feat(desktop): a credit limit field in the session header`

### Task 5: The card, the held queue and the chain

**Files:**
- Modify: `electron/renderer/app.js` (`send` ~3760, `pump` ~1949, `deliverMidTurn`'s conditions ~2553, `runPrompt`, `chainEnded` ~4043, `dismissPermissions` ~3311, `setBusy`, `setActivity`, `unsentCount`'s neighbours), `electron/renderer/message-queue.js` (`canDeliverIdle`, `canDeliverMidTurn`, `canSteer`, `statusText`), `electron/renderer/fallback.js` (`chainEnds`), `electron/renderer/style.css`
- Test: `electron/test/message-queue.test.mjs`, `electron/test/fallback-renderer.test.mjs`, `scripts/ui-check/checks.mjs` (`limit-card`, `limit-card-header`, `limit-card-reload`, `limit-relay`)

**Interfaces:**
- Consumes: `session:limit`, `api.setCreditLimit`, `api.limitAnswer`, `CreditLimit`.
- Produces: the predicates take `limitHold: boolean`; `statusText` takes `limit: boolean`; `Fallback.chainEnds` takes `limitCut: boolean`.

- [ ] **Step 1: Write the failing unit tests**
  - `canDeliverIdle` and `canDeliverMidTurn`, each with an otherwise deliverable state and `limitHold: true`: false. `canSteer` the same.
  - `statusText({ busy: false, queued: 2, limit: true })` is `Credit limit reached (2 queued)`. With `queued: 0` it is `Credit limit reached`. Busy and dead texts win over it.
  - `chainEnds({ afterTurn: "none", answerDue: false, limitCut: true })` is false. With `stopped: true` or `failed: true` as well it is true.

- [ ] **Step 2: Run, expect FAIL**, implement the three pure changes, run, expect PASS:
  `node --test electron/test/message-queue.test.mjs electron/test/fallback-renderer.test.mjs`

- [ ] **Step 3: Write the UI checks** (mode `off`)
  - `limit-card`, with limit 30 and a turn that costs 47.26 and then asks for a tool (kind `cut`):
    - The card shows `cardView`'s texts and the field `78`.
    - A message typed in the composer is queued, not sent. The status is `Credit limit reached (1 queued)`.
    - `40` in the card's field + the button: the error `Already used 47.26 AI credits: enter more.` on the card, nothing sent.
    - `80` + `Raise and continue`: the runtime record shows the update, then `Continue.` as the next user message, then the queued message. The order is asserted. One user bubble `Continue.`.
    - The card's done line is `Limit raised to 80 AI credits. Continuing.`.
    - A second crossing + `Stop here`: the done line, no further prompt. A message queued before stays queued. Raising in the header delivers it.
  - `limit-card-header`, card open, kind `cut`: raise to 80 in the header. The card shows `Continue` with no field, and nothing was sent. The click sends `Continue.`. For kind `finished`: the button is `Raise limit`, a header raise turns the card into `Limit raised to 80 AI credits.`, and no prompt is sent.
  - `limit-card-reload`: a window reload with the card open, then the session opened again: the same card with the same figures.
  - `limit-relay` (`broker: true`, on `fallback-scenario.mjs`'s pattern, an agent without relay tools): a relay message is blocked by the limit. The card says `A message from <name> is waiting for this reply.` and nothing is forwarded. After `Raise and continue` the reply reaches the sender. In a second run, `Stop here` forwards nothing and the done line names the sender.

- [ ] **Step 4: Run, expect FAIL:** `node scripts/ui-check/run.mjs limit-card limit-card-header limit-card-reload limit-relay`

- [ ] **Step 5: Implement**
  - **The card** is drawn on the event, in the question card's look and with its Escape and focus rules. While the view is busy or `runtimeTurn` runs, its buttons are disabled. It is a pending card of kind `limit`, and `dismissPermissions` leaves it alone.
  - **One card:** an event with a card updates the open one in place and keeps text the user typed in its field. An event without one turns it into its done line: `raised`, `removed`, or `reopened` when the limit did not change.
  - **Raise and continue:** `parse` with the card's `used`, then `api.setCreditLimit`, then `api.limitAnswer("continue")`, then the prompt. An error at any step stays on the card and nothing is sent. The interim `raised` event must not redraw the card under the running click.
  - **`Continue.`** goes through `runPrompt(CreditLimit.CONTINUE, this.userBubble(…), "app", …)` with a new option `resume: true`, which `fallbackPrompt` treats as `isContinue`, so it carries the chain's `seq` with `first: false`. When `this.fbSeq` is null, it is first restored from `card.chain`.
  - **`limitHold`** is "the last `session:limit` had a card" (open or stopped). `Continue.` is started before the hold is lifted, so the queue cannot overtake it.
  - **The composer:** while a card is `open` and the view is idle, `send()` queues the text also with the queue setting off. While it is `stopped`, the text is sent as usual; Copilot blocks it and the card opens again.
  - **`chainEnded`:** with a card present, `followUp.afterTurn` is not asked yet (it would send the paid continue prompt or forget the waiting task). A `cut` chain stays open. A `finished` one ends as usual unless `followUp.answerDue()`. When the hold is lifted without `Continue.`, the skipped part runs then, followed by `pump()`.
  - **Stop here:** `api.limitAnswer("stop")`, then `this.fbSeq = null` for a `cut` card, without `fallbackChainEnded`.

- [ ] **Step 6: Run, expect PASS**, with the neighbours: `node scripts/ui-check/run.mjs limit-field question-card fallback-card fallback-off` and every check whose name contains `queue`. Then `npm test`. Commit: `feat(desktop): the credit limit card, the held queue and the resumed chain`

### Task 6: Docs, the live check and the backlog

**Files:**
- Modify: `README.md` (the desktop app's section on the session header)
- Create: `electron/test/sdk-backend-limits-live.test.mjs` (skipped unless enabled, by the switch `sdk-backend-live.test.mjs` uses), `docs/superpowers/backlog/2026-12-21-credit-limit-deferred.md`

- [ ] **Step 1:** README: the field, the minimum, the soft cap, the card, what happens to the queue, and that the queue is lost when the session closes.
- [ ] **Step 2:** The live test, on the cheapest model, without crossing the limit: set 30, a turn, close, open: `creditLimit` is 30 (this proves the live `session.resume` reaches `observeLimit`). Clear it: null. A set of 10 is refused with /Minimum session limit is 30/. Fork the session and print the fork's limit. Expected cost: under 2 credits.
- [ ] **Step 3:** Run it once and write the result, with the runtime's version, in the backlog file. If the resume test fails, read the limit from `rpc.metadata.snapshot()` in the handle's `#readState` and run it again.
- [ ] **Step 4:** The backlog file, in the layout `CLAUDE.md` gives: the spec's open checks (corp PC, runtime 1.0.126, sub-agent calls), Windows and macOS, the queue that lives only in memory, and every review finding not fixed.
- [ ] **Step 5:** `npm test` and the full `node scripts/ui-check/run.mjs`. Compare with the failures noted in Task 1 and the known ones on `main` (`settings-page`, `action-card`, `log-keeps-place`, `comms-narrow`). Commit: `docs: credit limit in the README, the live check and the backlog`
