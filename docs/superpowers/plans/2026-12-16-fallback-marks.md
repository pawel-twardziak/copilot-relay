# Reply fallback marks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show in the sidebar and the Communication panel that the app answers for a session whose agent has no relay tools, and which messages it forwarded.

**Architecture:** Main keeps a per-session "no relay tools" state on disk (`fallback-state.json`) and the pending-forward counts it already has, sends both to the window as events and as a start summary. The window draws a sidebar mark from them and passes them into the Communication panel's model; the broker's existing `fallback: true` log flag is carried into the log rows.

**Tech Stack:** Electron main (ESM `.mjs`), classic-script renderer modules (`globalThis.X` + `require()` in tests), `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-16-fallback-marks-design.md`

## Global Constraints

- "No relay tools" = the current agent lacks `report_result` **or** `send_message` (`agentRelayTools` / `listRelayTools`); the default agent (no value) never does.
- Sidebar: dim `↪` for no relay tools; `↪ N` in `var(--warn)` when N forwards wait; `↪ N` wins on the same row.
- Communication panel: log row mark text `↪ app`, title `Forwarded by the app: the sender's agent has no relay tools`; node corner pill `↪`.
- State file: `fallback-state.json` in `app.getPath("userData")`, via `jsonFileMap`; shape `{ [sessionId]: { noRelay: true, agent: string, at: number } }` (only `noRelay: true` is stored; a session that has the tools has no entry).
- No scan of every session's history. No change to how forwards are decided or sent.
- Write failures of the store are logged once, never thrown (as `createPending`).
- Every renderer string lives in `fallback.js` or `comms-text.js`, not inline in `app.js` / `comms-view.js`.

## Review Focus

- Agent switched back to the default (or to one with relay tools) in an open session: the dim `↪` must disappear (store entry removed, event sent) — Task 1 test `set with noRelay false removes the entry`, Task 3 `trackRelayState` covers the default agent.
- A forward sent / dropped while the card's view is closed: the sidebar count must drop to 0 without a restart — Task 2 test `onChange reports every count change, including drop and settle`.
- A forward being sent (claimed, in flight) must not count, as `list` hides it — Task 2 test `counts excludes claimed forwards`.
- A closed session with no relay tools but also not in any tree: the Communication panel must not turn it into an online/live node only because `live[id]` now exists — Task 5 test `noRelay alone in live does not change online/busy`.
- A fork of a no-relay session and a deleted session: the fork shows the mark at once, the deleted one leaves no entry — Task 1 tests `copy` / `delete`, wired in Task 3.

---

### Task 1: The state store

**Files:**
- Create: `electron/fallback-state.mjs`
- Test: `electron/test/fallback-state.test.mjs`
- Modify: `electron/relay-tools.mjs` (add `noRelay`)
- Test: `electron/test/relay-tools.test.mjs`

**Interfaces:**
- Produces: `noRelay(tools: { report_result: boolean, send_message: boolean }) -> boolean` (relay-tools.mjs).
- Produces: `createFallbackState(file: string, { now = Date.now } = {}) -> { get(id) -> { noRelay, agent, at } | null, set(id, { noRelay: boolean, agent: string }) -> boolean /* true when it changed */, delete(id), copy(fromId, toId), all() -> { [id]: { noRelay: true, agent, at } } }`.

- [ ] **Step 1: Write the failing tests** (follow `test/fallback-store.test.mjs`'s temp-dir helper)
  - `noRelay` : `{report_result:false, send_message:true}` → true; `{true,false}` → true; `{true,true}` → false.
  - `set stores noRelay with agent and time, readable from a new store`: `set("a",{noRelay:true,agent:"Poeta"})` with `now: () => 5` → `get("a")` deep-equals `{ noRelay: true, agent: "Poeta", at: 5 }`; a second `createFallbackState(file)` reads the same.
  - `set returns false and does not write when nothing changed`: second identical `set` → `false`; file mtime/content unchanged (compare `readFileSync`).
  - `set with noRelay false removes the entry`: after true then false → `get` is `null`, `all()` is `{}`, returns `true`.
  - `copy` gives the fork the source's entry (new `at` not required: copy as is); copy of an absent id removes the target's entry. `delete` removes.
  - `an unwritable file logs once and never throws`: point at a path under a file (e.g. `<tmpfile>/x.json`), call `set` twice, assert no throw and `console.warn` called once (mock via `t.mock.method(console, "warn")`).

- [ ] **Step 2: Run, expect FAIL** — `node --test electron/test/fallback-state.test.mjs electron/test/relay-tools.test.mjs` → module not found / `noRelay` undefined.

- [ ] **Step 3: Implement** `noRelay` in `relay-tools.mjs` (export) and `createFallbackState` in `fallback-state.mjs` with `jsonFileMap(file, "fallback-state")`; `set` compares `noRelay` and `agent` with the stored entry before writing; `all()` returns a copy of the read map filtered to well-formed entries.

- [ ] **Step 4: Run, expect PASS** — same command.

- [ ] **Step 5: Commit** — `feat(desktop): store which sessions have no relay tools`

### Task 2: Pending counts and their changes

**Files:**
- Modify: `electron/fallback.mjs` (`createPending`)
- Test: `electron/test/fallback.test.mjs`

**Interfaces:**
- Produces: `createPending({ file?, onChange?: (sessionId: string, count: number) => void })`; new method `counts() -> { [sessionId]: number }` (only sessions with count > 0; claimed/in-flight forwards excluded, as `list`).

- [ ] **Step 1: Write the failing tests**
  - `counts excludes claimed forwards`: add two to `s`, `claim` one → `counts()` deep-equals `{ s: 1 }`; `release` it → `{ s: 2 }`.
  - `onChange reports every count change, including drop and settle`: record calls; `add` → `["s",1]`; `add` → `["s",2]`; `claim` → `["s",1]`; `settle` → `["s",1]` not repeated (count unchanged after settle of a claimed one) — assert the recorded list equals `[["s",1],["s",2],["s",1]]` after add, add, claim, settle; then `take` the other → `["s",0]`; `add` + `drop` → `["s",1]`, `["s",0]`.
  - `onChange is not called when the count did not change` (a `take` of an unknown id, a `release` with only a patch on an unclaimed one).

- [ ] **Step 2: Run, expect FAIL** — `node --test electron/test/fallback.test.mjs`.

- [ ] **Step 3: Implement**: a private `count(sessionId)` = `list(sessionId).length`; every mutating method remembers the count before and calls `onChange` after when it differs. `counts()` from `bySession` keys.

- [ ] **Step 4: Run, expect PASS.**

- [ ] **Step 5: Commit** — `feat(desktop): pending forward counts and their changes`

### Task 3: Main records the state and tells the window

**Files:**
- Modify: `electron/main.mjs` (near the reply-fallback section ~L1726, `attach` ~L564, `entry.update` ~L580, `setConfigFollowing` ~L1485, fork ~L1927, delete ~L2041, `pendingForwards` ~L131)
- Modify: `electron/preload.cjs` (the file defining `api`; next to `fallbackList` / `onRelayFallback`)
- Test: `electron/test/fallback.test.mjs` (pure helper)

**Interfaces:**
- Consumes: `createFallbackState`, `noRelay` (Task 1); `createPending({ file, onChange })`, `counts()` (Task 2).
- Produces (IPC): event `fallback:state` `{ sessionId, noRelay: boolean }`; event `fallback:pending` `{ sessionId, count }`; handler `fallback:summary` → `{ [sessionId]: { noRelay: boolean, pending: number } }` (union of `fallbackState.all()` and `pendingForwards.counts()`).
- Produces (preload `api`): `fallbackSummary()`, `onFallbackState(cb)`, `onFallbackPending(cb)`.
- Produces (fallback.mjs, pure): `agentChanged(prevAgent: string | undefined, configOptions: object[]) -> { changed: boolean, agent: string }` — reads the `agent` option's `currentValue` (`""` when absent).

- [ ] **Step 1: Write the failing test** for `agentChanged`: first call with `undefined` prev → `changed: true`; same value → false; `"A"` → `""` → true with `agent: ""`; options without an `agent` option → `agent: ""`.

- [ ] **Step 2: Run, expect FAIL** — `node --test electron/test/fallback.test.mjs`.

- [ ] **Step 3: Implement `agentChanged`** in `fallback.mjs`.

- [ ] **Step 4: Wire main**
  - `const fallbackState = createFallbackState(path.join(app.getPath("userData"), "fallback-state.json"));` beside `fallbackSwitches`; `createPending({ file, onChange: (sessionId, count) => send("fallback:pending", { sessionId, count }) })`.
  - `function recordRelayState(sessionId, entry, tools)`: skips when `!entry.relay` or `open.get(sessionId) !== entry`; agent from `entry.configOptions`; `if (fallbackState.set(sessionId, { noRelay: noRelay(tools), agent })) send("fallback:state", { sessionId, noRelay: noRelay(tools) })`.
  - `async function trackRelayState(sessionId, entry)`: default agent → `recordRelayState` with both tools true; else tools = `handleRelayTools(entry, agent) ?? await relayToolsAfterSet({ agent, readEvents: () => readEvents(sessionDir(sessionId)), agentSetAt: entry.agentSetAt })`; errors logged, never thrown.
  - Call `recordRelayState` in `fallback:note` and `fallback:chainEnded` with the tools they already read (chainEnded: before the `!forward` return).
  - In `entry.update`, on `config_option_update`: `const a = agentChanged(entry.fbAgent, u.configOptions)`; when `a.changed`, `entry.fbAgent = a.agent` and `trackRelayState(...)` (not awaited). After `handle.start()` in the open paths (~L810, ~L957) and after the agent set in `setConfigFollowing`, run the same check with `entry.configOptions` (one helper `checkAgent(sessionId, entry)` for all three).
  - Fork: `fallbackState.copy(sessionId, res.sessionId)`; delete: `fallbackState.delete(sessionId)`, next to `fallbackSwitches`.
  - `handle("fallback:summary", () => ...)` per Interfaces.
  - Preload: the three `api` members.

- [ ] **Step 5: Verify** — `node --check electron/main.mjs && npm test` → all pass (no regressions; `fallback`, `delegation-broker`, `links-api` suites green).

- [ ] **Step 6: Commit** — `feat(desktop): main records sessions without relay tools and tells the window`

### Task 4: Sidebar mark

**Files:**
- Modify: `electron/renderer/fallback.js` (add `sidebarMark`, `FOLD_TITLE`)
- Modify: `electron/renderer/ui-state.js` (`foldMarks`)
- Modify: `electron/renderer/app.js` (`fbMarks` map, `item()` ~L4588, `foldMarksEl`, start + events near `api.onRelayFallback` ~L5653)
- Modify: `electron/renderer/style.css` (next to `.held-mark` ~L769)
- Test: `electron/test/fallback-renderer.test.mjs`, `electron/test/ui-state.test.mjs`

**Interfaces:**
- Consumes: `api.fallbackSummary`, `api.onFallbackState`, `api.onFallbackPending` (Task 3).
- Produces: `Fallback.sidebarMark({ noRelay: boolean, pending: number }) -> { cls: "fb-mark" | "fb-mark waiting", text: string, title: string } | null`; `UiState.foldMarks` states accept `noRelay` and `forwards` and return `noRelay` (count of sessions) and `forwards` (sum).
- Produces (app.js): `fbMarks: Map<sessionId, { noRelay: boolean, pending: number }>`, `fbMarkOf(sessionId) -> { noRelay, pending }` where an open view's `forwards.length` replaces `pending` (and its `fbCannot` true forces `noRelay`).

- [ ] **Step 1: Write the failing tests**
  - `sidebarMark`: `{noRelay:false,pending:0}` → `null`; `{noRelay:true,pending:0}` → `{ cls:"fb-mark", text:"↪", title:"This session's agent has no relay tools: the app forwards its replies" }`; `{noRelay:true,pending:2}` → `{ cls:"fb-mark waiting", text:"↪ 2", title:"2 forwarded replies wait for your approval" }`; `pending:1` → `"1 forwarded reply waits for your approval"`; `{noRelay:false,pending:1}` → waiting mark too.
  - `foldMarks` with `[{noRelay:true},{noRelay:true,forwards:2},{}]` → `noRelay: 2, forwards: 2`; existing fields unchanged.

- [ ] **Step 2: Run, expect FAIL** — `node --test electron/test/fallback-renderer.test.mjs electron/test/ui-state.test.mjs`.

- [ ] **Step 3: Implement** `sidebarMark`, `foldMarks`; in `app.js`: fill `fbMarks` from `api.fallbackSummary()` at start (then `renderList()`), update from the two events (a `pending` 0 with `noRelay` false deletes the key) and call `renderList()` + `commsRefresh()`; in `item()` after the held mark: `const fb = Fallback.sidebarMark(fbMarkOf(s.sessionId)); fb && h("span", { class: fb.cls, title: fb.title }, fb.text)`; a view's `forwards` change and `fbCannot` flip call `renderList()`. `foldMarksEl`: `m.forwards > 0` → `↪ N` waiting mark (title from `sidebarMark`), else `m.noRelay > 0` → dim `↪ N` with title `${n} without relay tools` (`Fallback.FOLD_TITLE(n)`). CSS: `.fb-mark { margin-left: 4px; font-size: 11px; color: var(--muted); } .fb-mark.waiting { color: var(--warn); }`.

- [ ] **Step 4: Run, expect PASS**; then `npm test`.

- [ ] **Step 5: Commit** — `feat(desktop): sidebar mark of sessions without relay tools and their waiting forwards`

### Task 5: Communication panel marks

**Files:**
- Modify: `electron/renderer/comms-model.js` (rows ~L252, nodes ~L146-165, `live` doc ~L58)
- Modify: `electron/renderer/comms-text.js` (`cornerOf`, `nodeWidths` counts pills via `cornerOf` already — verify; add `FORWARDED`)
- Modify: `electron/renderer/comms-view.js` (`rowEl` ~L302)
- Modify: `electron/renderer/app.js` (`commsLive` ~L5108)
- Modify: `electron/renderer/style.css` (`.cl-fb` next to `.cl-kind`)
- Test: `electron/test/comms-model.test.mjs`, `electron/test/comms-text.test.mjs`, `electron/test/comms-log.test.mjs`

**Interfaces:**
- Consumes: `fbMarks` / `fbMarkOf` (Task 4).
- Produces: rows carry `fallback: true` when the event has it (absent otherwise); `live[id].noRelay` → `node.noRelay = true`; `CommsText.cornerOf` adds `{ kind: "fallback", text: "↪", title: "This session's agent has no relay tools: the app forwards its replies" }` after `held` and `asks`; `CommsText.FORWARDED = { text: "↪ app", title: "Forwarded by the app: the sender's agent has no relay tools" }`.

- [ ] **Step 1: Write the failing tests**
  - comms-model: an event `{ kind:"message", fallback:true, ... }` → its row has `fallback: true`; one without → row has no `fallback` key.
  - comms-model `noRelay alone in live does not change online/busy`: a node whose link says `online: false` with `live[id] = { noRelay: true }` stays offline (`state` unchanged from the same model without `live`), and has `noRelay: true`.
  - comms-text: `cornerOf({ held:{}, cards:[], noRelay:true })` → `[{ kind:"fallback", text:"↪", title:… }]`; with held 1 → held pill first, fallback last.
  - comms-log: an appended `fallback: true` message read back by a new `CommsLog` on the same file keeps `fallback: true` (guards the loaded path, L216).

- [ ] **Step 2: Run, expect FAIL** — `node --test electron/test/comms-model.test.mjs electron/test/comms-text.test.mjs electron/test/comms-log.test.mjs` (the comms-log one may already pass: then keep it as a guard).

- [ ] **Step 3: Implement**: rows `...(e.fallback ? { fallback: true } : {})`; nodes `noRelay` from `live`; `cornerOf` pill; `rowEl` adds `r.fallback && h("span", { class: "cl-fb", title: CommsText.FORWARDED.title }, CommsText.FORWARDED.text)` after `cl-kind`; `commsLive` sets `noRelay: true` for every `fbMarkOf(id).noRelay`, also for ids without a view (only that key). CSS `.cl-fb { color: var(--muted); font-size: .9em; }`.

- [ ] **Step 4: Run, expect PASS**; then `npm test` and `npm --prefix electron run copy-relay` before any UI check.

- [ ] **Step 5: Commit** — `feat(desktop): communication panel marks forwarded messages and sessions without relay tools`
