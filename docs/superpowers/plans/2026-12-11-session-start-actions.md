# Session start parameters and session actions — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One set of start fields (name, folder, context, agent, model, reasoning effort, prompt, command) for the
New session dialog and the delegation card, `create_session` with `reasoning_effort`, and four relay tools
(`insert_input`, `close_session`, `set_pinned`, `delete_session`) acting on the caller or its direct children on the
user's request, the last three after a card.

**Architecture:** The broker (`src/`) validates and emits control events; main (`electron/main.mjs`) keeps open
cards and wires IPC; the window (`electron/renderer/`) shows the fields and cards and runs the actions. The effort is
set as a second step after the model, checked against the options as they are after the model's set.

**Tech Stack:** Node ESM, `node:test`, Electron, `@microsoft/copilot-sdk` 2.0.1, MCP SDK + zod; UI checks with
`scripts/ui-check/run.mjs` against the scripted SDK double.

**Spec:** `docs/superpowers/specs/2026-12-11-session-start-actions-design.md` (read it first; this plan does not repeat
its reasons).

## Global Constraints

- Branch `feat/session-start-actions` (this worktree); ships as v0.44.0 (tag on the merge commit on `main` only).
- Unit tests: `npm test` from the repo root (all green before each commit). UI checks:
  `node scripts/ui-check/run.mjs <names>` (Linux runs under Xvfb). Run `npm --prefix electron run copy-relay` after
  any change to `extension/copilot-relay/relay-client.mjs` (the UI checks copy it too).
- Tool target: the caller (no `name`) or a **direct** child of the caller; nothing else.
- Every tool returns at once; no MCP call waits for the user.
- Outcomes of actions go through the broker's non-waking `#inform`, never `#notice`; a close or delete of the caller
  itself sends no outcome.
- `insert_input`: `text` 1–4000 characters; appended, never replaces, never sent.
- Named session: native name = relay final name `<slug>-<6 hex>` (`uniqueName`).
- No browser `alert`/`confirm` for any new card.
- Comments and UI copy in the repository's plain English style (see the link cards' texts).
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A card answered after its target went away (child closed, released, deleted in the sidebar) → the action is
   refused with the reason, nothing else is touched. Test in Task 6 (broker re-validation) and Task 9 (window: a
   delete whose target is no longer listed).
2. `insert_input` while the user is typing in the target's input → text appended after a separator, the typed text
   kept, nothing sent. Test in Task 9.
3. An effort chosen with the inherited/default model on a fresh session (live model unknown) → the model is set
   explicitly first and the effort then applies; no "send a prompt first" refusal. Test in Task 3.
4. The window reloaded while an action card is open → the card comes back once, not twice. Test in Task 7.
5. A self-close approved while the caller's turn still runs → the close waits for idle, the tool result is delivered
   first. Test in Task 9.

---

### Task 1: Effort per model from the SDK handle; effort as a second config step

**Files:**
- Modify: `electron/backend/sdk-backend.mjs` (handle: new `modelEfforts()`), `electron/delegation.mjs`
  (`resolveEffort`)
- Test: `electron/test/sdk-backend-config.test.mjs`, `electron/test/delegation-main.test.mjs`

**Interfaces:**
- Produces: `handle.modelEfforts(): Record<string, string[]>` — from the handle's catalog (`#cfg.models`, each
  `supportedReasoningEfforts`, `[]` when absent) plus local models (`[]`); `{}` before the catalog is known.
- Produces: `resolveEffort(options, effort): { set?: { configId: "reasoning_effort", value }, error?: string }` in
  `electron/delegation.mjs`. `effort` `""`/null → `{}`; option missing or value not listed →
  `{ error: 'Unknown reasoning effort "<e>" for this model. Valid efforts: <list>.' }` (`list` as `resolveConfig`
  formats it; `"none"` when the model lists none).
- Produces: `modelForEffort(options, { model, inheritedModel }): string` — the model to set explicitly before an
  effort: `model` || `inheritedModel` if listed || the model option's `currentValue` || its first value.

- [ ] **Step 1: Failing tests**
  - `sdk-backend-config.test.mjs`: "modelEfforts lists each catalog model's efforts" — scripted catalog with
    `{ id: "m1", supportedReasoningEfforts: ["low","high"] }`, `{ id: "m2" }` → after the catalog resolves,
    `deepEqual(handle.modelEfforts(), { m1: ["low","high"], m2: [] })`; before → `{}`.
  - `delegation-main.test.mjs`: "resolveEffort sets a listed effort" (`options` with a `reasoning_effort` select
    listing `low`,`high`; `"high"` → `{ set: { configId: "reasoning_effort", value: "high" } }`); "resolveEffort
    refuses an unlisted one" (`"max"` → error matching `/Unknown reasoning effort "max".*low, high/`); "resolveEffort
    without an effort option refuses" (→ `/Valid efforts: none/`); "resolveEffort with no effort is empty" (`""` →
    `{}`); "modelForEffort prefers the chosen, then inherited, then current".
- [ ] **Step 2:** `npm test` → the new tests fail (not defined).
- [ ] **Step 3:** Implement the three functions as above.
- [ ] **Step 4:** `npm test` → all pass.
- [ ] **Step 5:** Commit `feat: effort lists per model and the effort as a step after the model`.

### Task 2: `create_session` takes `reasoning_effort`; the card's start has name and effort

**Files:**
- Modify: `src/mcp.mjs` (schema), the module holding `createSessionInput` (find with
  `grep -rn "export function createSessionInput" src`), `electron/delegation.mjs` (`cardStart`, `answerFields`),
  `electron/main.mjs` (where `cardStart` is called: pass the parent's live effort and `modelEfforts()`)
- Test: `electron/test/delegation-broker.test.mjs`, `electron/test/delegation-main.test.mjs`

**Interfaces:**
- Consumes: `handle.modelEfforts()` (Task 1).
- Produces: request field `reasoning_effort?: string` (≤200 chars, same refusal as agent/model over 200).
- Produces: `cardStart(request, parent, { folderState, efforts, parentEffort })` → `start` gains
  `effort: string` (`""` = model default), `from.effort`, `notes.effort`, and each `start.models[i].efforts: string[]`
  (from `efforts[value] ?? []`); `start.name = request.name`.
  Rule: the model the card starts with is `start.model || parent's current model`; if `request.reasoning_effort` is
  listed for it → taken, `from.effort = true`; else if given → `notes.effort = 'Asked for the effort "<e>", which
  <model> does not offer. Valid efforts: <list>.'`; else if `start.model === ""` (inherited) and `parentEffort` is
  listed → `parentEffort` (owner decision); else `""`.
- Produces: `answerFields(fields, ctx)` also returns `name: string` (trimmed; `""` → keep the request's name) and
  `effort: string` (`""` when not a string).

- [ ] **Step 1: Failing tests**
  - broker: "create_session forwards reasoning_effort" (in the `session_request` payload); "createSessionInput
    refuses an over-long reasoning_effort".
  - main: "cardStart takes a listed effort and marks it from the parent"; "cardStart notes an effort the model does
    not offer"; "cardStart inherits the parent's live effort with the inherited model"; "cardStart does not inherit
    the effort with another model"; "cardStart model entries carry their efforts"; "answerFields passes name and
    effort".
- [ ] **Step 2:** `npm test` → fail.
- [ ] **Step 3:** Implement; tool description of `reasoning_effort`: `"Optional reasoning effort for the new
  session's model (see its list in the model's options). Default: yours when it keeps your model. The user can change
  it before approving."`
- [ ] **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(relay): create_session takes reasoning_effort; the card starts with name and effort`.

### Task 3: Main starts a session with name, model and effort (child and New session)

**Files:**
- Modify: `electron/main.mjs` (`createChild`, `sessions:new`, a shared `applyStart(sessionId, entry, fields, deadline)`),
  `electron/preload.cjs` (`newSession(fields)`)
- Test: UI checks in `scripts/ui-check/checks.mjs` (+ scenario files under `electron/test/fixtures/scenarios/` if a
  new one is needed)

**Interfaces:**
- Consumes: `resolveConfig`, `resolveEffort`, `modelForEffort` (Task 1); `answerFields` (Task 2).
- Produces: IPC `sessions:new(fields)` with `fields = { cwd, name, tier, agent, model, effort, own, command }`
  (preload `newSession(fields)`; the old positional form goes). Returns `{ sessionId, cwd, configOptions }` as now.
- Produces: `applyStart(sessionId, entry, { agent, model, effort, inheritedModel }, deadline): Promise<{ error?: string }>`
  — agent/model via `resolveConfig` + `setConfigFollowing`; if `effort`: when no model was set, set
  `modelForEffort(...)` first; then `resolveEffort(entry.configOptions /* refreshed */, effort)` and set it.
- Behaviour: `createChild` uses `fields.name || req.name` everywhere it used `name` (create, `title`, slashRename via
  the relay's final name); `sessions:new` with a name creates with `link = { name }` and, after
  `waitRegistered`, `slashRename` to the relay's final name (as `createChild`); any `applyStart` error discards the
  new session (`createChild`'s `discard`; for `sessions:new` the same close + `deleteDiscarded` for a session without
  a turn) and throws / returns retry as `createChild` does today. A local model (`isLocalModelId`) in `sessions:new`
  goes to the pin store (`pins.set`) and `localPin` of the create, not to `resolveConfig`.

- [ ] **Step 1: Failing UI checks**
  - `new-session-fields-start`: call `api.newSession({ cwd: work, name: "fix-login", tier: "default", agent: "",
    model: "<scripted model B>", effort: "high", own: "", command: "" })` → the scripted start's `name` matches
    `/^fix-login-[0-9a-f]{6}$/` after the rename, the session's model option is B, its `reasoning_effort` is `high`.
  - `new-session-effort-only`: model `""`, effort `"high"` on a fresh session → effort applied (no "send a prompt
    first" error) and the model is the scripted default (Review Focus 3).
  - `new-session-bad-effort`: effort `"max"` not listed → `newSession` rejects with `/Unknown reasoning effort/`, no
    session left in `views`, the scripted runtime saw the session deleted.
  - extend `child-prompt` (or a sibling `child-name-effort`): `api.answerDelegation(id, true, "K", undefined,
    { name: "renamed", effort: "high", ... })` → child's relay name `/^renamed-[0-9a-f]{6}$/`, effort `high`.
- [ ] **Step 2:** `node scripts/ui-check/run.mjs new-session-fields-start new-session-effort-only new-session-bad-effort child-name-effort` → fail.
- [ ] **Step 3:** Implement as above.
- [ ] **Step 4:** Same command → pass; `npm test` → pass; also run `new-session-prompt new-session-folder new-session-start-error child-prompt` → pass.
- [ ] **Step 5:** Commit `feat(desktop): a new session or a child starts with its name, model and effort`.

### Task 4: Lists for the New session dialog (`start:lists`)

**Files:**
- Create: `electron/start-lists.mjs` (pure), `electron/test/start-lists.test.mjs`
- Modify: `electron/main.mjs` (IPC `start:lists`, catalog cache), `electron/preload.cjs` (`startLists(cwd, command)`)

**Interfaces:**
- Produces: `startLists({ catalog, discovery, localEnabled, agentOption, defaultModel }): { models: { value, name, efforts, local }[], agents: { value, name }[], defaultModel: string|null }`
  — `catalog` = `client.listModels()` result (`id`, `name`, `supportedReasoningEfforts`); `discovery` =
  `createDiscoveryState().get()` (`models[].id/name`), included only when `localEnabled` and not already in the
  catalog, named with `localLabel`, `efforts: []`, `local: true`; `agentOption` = the agent config option of an open
  session whose `cwd` equals the asked one (path-resolved), else none → `agents: []`.
- Produces: IPC `start:lists(cwd, command)` → the above; catalog per resolved command cached in main for 10 minutes
  (refetched through `runtimes.withClient(...)`, `client.listModels()`); a failed fetch → `models` from the local list
  only plus a `warning: string` field.

- [ ] **Step 1: Failing tests** in `start-lists.test.mjs`: "copilot models carry their efforts"; "local models are
  added once, labelled, without efforts"; "local models are left out when switched off"; "agents come from the
  matching open session only"; "no catalog: local models only".
- [ ] **Step 2:** `npm test` → fail.
- [ ] **Step 3:** Implement `startLists` and the IPC/caching.
- [ ] **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(desktop): the start lists for a new session`.

### Task 5: Shared start fields; the card and the New session dialog use them

**Files:**
- Create: `electron/renderer/start-fields.js` (classic script like `folder-row.js`, sets `globalThis.StartFields`,
  `module.exports` for tests), `electron/test/start-fields.test.mjs`
- Modify: `electron/renderer/index.html` (script tag before `app.js`), `electron/renderer/app.js`
  (`delegationCard`, `newSession`), `electron/renderer/style.css` if needed
- Test: also UI checks `drawer-permission`, `new-session-prompt`, `new-session-folder` (updated) and new
  `new-session-dialog-fields`, `card-name-effort`

**Interfaces:**
- Consumes: `api.startLists` (Task 4), `api.newSession(fields)` (Task 3), `start` from `cardStart` (Task 2).
- Produces: `StartFields.createStartFields({ start, mode, h, pick }): { el, values(): { name, cwd, tier, agent, model, effort }, setDisabled(on), setLists(lists), onChange(fn) }`
  - rows in order Name, Folder, Context, Agent, Model, Reasoning effort; Name is a text input (`.sf-name`,
    placeholder `optional, e.g. fix-login` in `dialog` mode; required, prefilled in `card` mode); class names kept
    from the card (`dc-context`, `dc-agent`, `dc-model`) plus `dc-effort`, `dc-name`.
  - effort select rebuilt on model change: entries `["", "default"]` + the model's efforts; with no efforts the
    select is disabled and shows only `default`.
  - `mode: "card"` shows from-marks and notes as today; `mode: "dialog"` none.
- Produces: pure `effortEntries(models, modelValue, inheritedEfforts): [value, label][]` (exported for the unit test).
- Behaviour, dialog: lists asked with `api.startLists(cwd, command)` at open and when the folder or the command
  field changes; selects show `loading…` and Start waits until they arrive; Start sends `api.newSession({ ...values(),
  own, command })`; a rejection keeps the dialog open with the reason (as `onOk` returns it today).
- Behaviour, card: Approve sends `fields = values()` (name and effort included).

- [ ] **Step 1: Failing tests**
  - unit: "effortEntries follows the model"; "effortEntries with no efforts gives only default"; "values() reads
    every field" (with the DOM-less `h` stand-in of `prompt-editor.test.mjs`).
  - UI `new-session-dialog-fields`: dialog shows the six rows in order; picking model B rebuilds the effort list to
    B's efforts; Start with name `fix-login` + effort → the session starts with them (reuse Task 3's assertions).
  - UI `card-name-effort`: a `delegationCard` with `start.models[1].efforts = ["low","high"]`, `start.effort = "low"`
    → name input editable, effort shows `low`; Approve (via `api.answerDelegation` spy) receives `{ name, effort }`.
- [ ] **Step 2:** `npm test` and `node scripts/ui-check/run.mjs new-session-dialog-fields card-name-effort` → fail.
- [ ] **Step 3:** Implement; remove the card's own field code (no second copy).
- [ ] **Step 4:** Unit + `new-session-dialog-fields card-name-effort drawer-permission new-session-prompt new-session-folder new-session-start-error child-prompt` → pass.
- [ ] **Step 5:** Commit `feat(desktop): one set of start fields for the New session dialog and the card`.

### Task 6: Broker: the action tools, their requests and outcomes

**Files:**
- Modify: `src/mcp.mjs` (four tools), `src/delegation.mjs` (`requestAction`, `answerAction`, `actionDone`,
  `#actionRequests`, target resolution, re-ask on `attached`), `src/links-api.mjs` (endpoints),
  `server.mjs` (cap `actions` → `peer.actionCards`), `src/registry.mjs` (`upsert` takes `actionCards`)
- Test: `electron/test/delegation-broker.test.mjs`, `electron/test/links-api.test.mjs`

**Interfaces:**
- Produces: tools (registered under the same gate as `adopt_session`; each description says "Use it only when the
  user has explicitly asked, in this conversation. Never on your own initiative." and the target rule):
  - `insert_input({ text: string 1..4000, name?: string })`
  - `close_session({ name?: string })`, `set_pinned({ pinned: boolean, name?: string })`, `delete_session({ name?: string })`
- Produces: `delegation.insertInput(callerKey, name, text): string` — resolves the target (must be online), emits
  `insert_input` `{ targetKey, text }` on the caller's control stream; answer `Sent to the app for the input of "<n>".`
- Produces: `delegation.requestAction(callerKey, op /* "close"|"pin"|"unpin"|"delete" */, name): string` — resolves
  the target, refuses per spec 1 (close/insert: target online; pin/delete: online or not), emits `action_request`
  `{ requestId, op, targetKey, targetName, self: boolean, callerName }`; repeat of the same `(callerKey, op, targetKey)`
  reuses its id; answer `The user was asked to approve: <op> "<n>". The outcome arrives later as a message from relay. Do not wait for it.`
- Produces: `delegation.answerAction(callerKey, requestId, approved): { result: "go"|"rejected"|"refused", text }`
  — reject → `#inform` (unless self close/delete) and drop; approve → re-validate; refused → `#inform` + drop; go →
  the request stays until `actionDone`.
- Produces: `delegation.actionDone(callerKey, requestId, { ok: boolean, text: string }): boolean` — `#inform(caller,
  text)` unless self close/delete; drops the request; also accepted for a pending (unanswered) request (the
  window's "already pinned").
- Produces: HTTP `POST /api/peer/action-answer` `{ key, requestId, approved }` and `POST /api/peer/action-done`
  `{ key, requestId, ok, text }` (404 when not pending), as `/api/peer/link-answer`.
- Target resolution helper `#actionTarget(callerKey, name)`: `name` empty → caller; else
  `this.store.childrenOf(callerKey).find((k) => this.#answersTo(k, name))`; refusals:
  `No session named "<n>" is your direct child.`, `"<n>" is not open.`, `This app version cannot do that.` (no
  `actionCards`), `You are not registered with the relay broker.`

- [ ] **Step 1: Failing tests** (broker): "an action targets the caller without a name"; "an action targets a direct
  child"; "a grandchild is refused"; "close of a closed child is refused, pin and delete of it are asked";
  "insert_input needs the target open and emits insert_input"; "a repeated request reuses its id"; "a request is
  asked again on reattach"; "approve re-validates: a released child is refused"; "reject informs without waking"
  (assert the pushed item has `wake: false` and nothing is stored); "a self delete sends no outcome"; "actionDone on a
  pending request informs and drops it"; "an app without the actions cap is refused". links-api: the two endpoints'
  200/404.
- [ ] **Step 2:** `npm test` → fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(relay): insert_input, close_session, set_pinned and delete_session`.

### Task 7: Relay client and main: action cards and input events

**Files:**
- Modify: `extension/copilot-relay/relay-client.mjs` (events `action_request`, `insert_input`; `answerAction`,
  `actionDone`), `electron/main.mjs` (`caps: ["links", "actions"]`, `actionCards` map, IPC), `electron/delegation.mjs`
  (`actionCardOf`), `electron/preload.cjs`
- Test: `electron/test/delegation-main.test.mjs`, a relay-client test if one exists for `link_request` (follow it)

**Interfaces:**
- Consumes: Task 6 events and endpoints.
- Produces: `actionCardOf(sessionId, payload): { sessionId, requestId, op, targetSessionId, targetName, self, callerName }`
  (`targetSessionId` = key without `cli:`; null for a key that is not `cli:`).
- Produces: window events `action:request` (card) and `input:insert` `{ sessionId: targetSessionId, text }`; IPC
  `action:answer(sessionId, requestId, approved)` → `{ result, text }`, `action:done(sessionId, requestId, ok, text)`;
  preload `onActionRequest`, `onInsertInput`, `answerAction`, `actionDone`.
- Behaviour: `actionCards` re-sent with link cards on a window reload (same place, `main.mjs` ~803), dropped with
  `dropLinkCards`' callers (close/exit); a repeated request with the same id replaces the stored card and is not
  sent twice to the window (Review Focus 4).

- [ ] **Step 1: Failing tests**: "actionCardOf maps the target key to a session id"; "actionCardOf keeps self".
- [ ] **Step 2:** `npm test` → fail.
- [ ] **Step 3:** Implement; `npm --prefix electron run copy-relay`.
- [ ] **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(desktop): main carries action cards and input inserts`.

### Task 8: The window: action cards and input insert

**Files:**
- Create: `electron/renderer/action-card.js` (classic script, pure parts exported: `actionText`, `insertText`),
  `electron/test/action-card.test.mjs`
- Modify: `electron/renderer/app.js` (`SessionView.actionCard`, handlers for `onActionRequest`/`onInsertInput`,
  delete without its own dialog, wait-for-idle for self), `electron/renderer/index.html`
- Test: UI checks `action-card`, `insert-input`

**Interfaces:**
- Consumes: Task 7 preload API; `closeViews`, `openDescendants`, `togglePin`/`ui.pinned`, `deleteSessionFlow`,
  `askDeleteTree`'s checkbox rows.
- Produces: `actionText({ op, targetName, self, callerName }): { title, body }` — e.g. delete:
  `{ title: "Delete a session", body: '<caller> asks to delete "<target>" from disk.' }` (self: `asks to delete
  itself`); close/pin/unpin likewise.
- Produces: `insertText(current, text): string` — `current` empty/blank → `text`; ending in a line break → `current +
  text`; else `current + " " + text` (a multi-line `text` gets `"\n"` instead of `" "`).
- Behaviour:
  - pin/unpin already in that state → no card, `api.actionDone(..., true, '"<n>" is already pinned.')`.
  - delete card embeds the sub-session rows with "Delete too" checkboxes (unchecked); Approve → `answerAction`; on
    `go` run the delete path with those choices, no second dialog; report `actionDone(ok, text)`.
  - close: on `go` → `closeViews([...openDescendants(t), t])` without `confirm`.
  - self close/delete: on `go`, wait until the view is not busy (and its queue empty), then run.
  - a target not in `sessions`/`views` any more at run time → `actionDone(false, '"<n>" is no longer there.')`.
  - `input:insert`: the target view's `input.value = insertText(...)`, `autosize()`, caret at end; no send.

- [ ] **Step 1: Failing tests**
  - unit: `actionText` for each op and self; `insertText` cases (empty, blank, ends with `\n`, plain, multi-line).
  - UI `action-card` (cards sent as main would, `modes: ["off"]`): pin card → Approve pins (`ui.pinned` has it);
    pin request for a pinned session → no card, `actionDone` called (spy); close card → the target view gone, no
    `confirm` (stub `window.confirm` to throw); delete card shows the child's "Delete too" unchecked; self close while
    busy → view stays until the turn ends, then closes (Review Focus 5); delete of a target no longer listed →
    `actionDone(false, …)` (Review Focus 1).
  - UI `insert-input`: input holds "abc" → insert "/rename x" → value `"abc /rename x"`, no new prompt in the
    scripted runtime (Review Focus 2).
- [ ] **Step 2:** `npm test` and `node scripts/ui-check/run.mjs action-card insert-input` → fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Unit + `action-card insert-input link-card held-typed-delete` → pass.
- [ ] **Step 5:** Commit `feat(desktop): action cards and inserted input`.

### Task 9: End to end through a real broker; docs

**Files:**
- Modify: `scripts/ui-check/checks.mjs` (new `action-e2e`, modelled on `link-e2e`), a scenario in
  `electron/test/fixtures/scenarios/` whose agent calls `set_pinned` and `insert_input` on its child and
  `close_session` on itself; `electron/README.md` (the dialog's fields, the card's name/effort, the four tools),
  `README.md` if it lists the relay tools
- Test: `action-e2e`

- [ ] **Step 1:** Write `action-e2e`: parent with a child (via `create_session` as `child-prompt` does); the agent
  calls `set_pinned { pinned: true, name: <child> }` → card → Approve → child pinned and the parent receives the
  `#inform` text on its next turn without being woken (no extra turn started); `insert_input` into the child → the
  child's input holds the text; `close_session` (self) → card → Approve → the parent closes after its turn.
- [ ] **Step 2:** `node scripts/ui-check/run.mjs action-e2e` → fail, then implement the scenario until pass.
- [ ] **Step 3:** Update the READMEs.
- [ ] **Step 4:** `npm test` and the full `node scripts/ui-check/run.mjs` → pass (known failures as listed).
- [ ] **Step 5:** Commit `test: session actions end to end; docs`.
