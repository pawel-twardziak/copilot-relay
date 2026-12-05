# Local Ollama models Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ollama models found by the Copilot runtime appear in every session's Model select, a Settings "helper model"
is offered to delegating agents, and a session pinned to a local model never silently runs on a paid one.

**Architecture:** The SDK backend runs the runtime's own Ollama discovery chain (`session.rpc.providers.*` →
`provider.add`) after each create/resume, merges the added models into the Model select, and holds every turn of a
session whose pinned local model is not available. Main keeps settings, the per-session pin store, the last discovery
result, the helper prompt part, the keeper exclusion and the `create_session` refusal. The window gets a Settings card.

**Tech Stack:** Node 24 ESM, Electron 45, `@microsoft/copilot-sdk` 2.0.1 (experimental `providers` RPCs), `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-05-ollama-local-models-design.md` (read it before any task).

## Global Constraints

- No `providers.*`, `provider.add` or Ollama call when `localModels.enabled === false`.
- Discovery never makes a model request and never fails a session: every error, unknown method (-32601) or timeout
  ends the chain with one `console.warn("[sdk] local models: …")` and the session goes on with Copilot models only.
- Chain bound: 3000 ms for the whole chain (`LOCAL_CHAIN_MS = 3000`).
- Only models with `capabilities.supports.toolCalls === true` are added.
- A local model id is provider-qualified: `isLocalModelId(id)` is `/^ollama-[^/]*\/.+/.test(id)` (the runtime names
  the provider `ollama-<scheme>-<host>-<port>`, measured: `ollama-http-127.0.0.1-11434/gemma4:12b`). Copilot ids have
  no `/`.
- Select label of a local model: `` `${name} (local, free)` ``; no reasoning-effort select for it.
- Settings key: `localModels: { enabled: boolean, helperModel: string | null }`, default `{ enabled: true, helperModel: null }`.
- A turn (prompt, command, keeper ping, compaction) of a held session is never sent to Copilot.
- Repo rules: CLAUDE.md (backlog file at finish, reviews on `model: opus` / `effort: high`, final review
  `model: fable` / `effort: medium`). Tests: `npm test` from the repo root (`node --test "electron/test/*.test.mjs"`).

## Review Focus

1. Ollama stops while a session is open on a local model: the next turn fails as a normal turn error (the runtime's
   own), it must not be retried on a Copilot model. Test in Task 4 (`a turn error on a local model does not switch`).
2. The owner picks the same local model again in the select while held: that is not "another model"; the hold stays
   until the model is back. Test in Task 4.
3. Two sessions resume at once with the feature on: discovery runs per session; no shared state may leak one
   session's added models into the other's select. Test in Task 3.
4. A stored `helperModel` not in the last discovery: the helper line is still written (Settings-only decision), and
   `create_session` with it is refused when the parent's select lacks it. Test in Task 6.
5. Settings saved with the feature off while sessions are open: open sessions keep their models; a pinned, held
   session stays held (feature off = model unavailable). Test in Task 4 (`feature off at resume holds a pinned session`).

---

## File map

| file | change |
|---|---|
| `electron/backend/sdk-local.mjs` | **new**, pure-ish: the discovery chain over an injected `rpc`, ids, labels |
| `electron/backend/sdk-backend.mjs` | chain in `#readConfig`, merged models, `local` event, the hold gate |
| `electron/backend/sdk-config.mjs` | `buildConfigOptions` takes `localModels` |
| `electron/local-models.mjs` | **new**, main side, no Electron imports: settings, helper part, pin store, discovery state |
| `electron/session-prompts.mjs` | `composePrompt` takes `helperPart` |
| `electron/delegation.mjs` | `cardStart` returns `refused` for an unavailable local model |
| `electron/main.mjs` | wiring |
| `electron/renderer/index.html`, `electron/renderer/app.js` | Settings card |
| `electron/test/fixtures/sdk/scripted-runtime.mjs` | `ollama` scenario option |
| `electron/test/sdk-backend-helper.mjs` | `spyRpc` records nested groups |
| `electron/README.md` | a "Local models (Ollama)" section |

---

### Task 1: The discovery chain (`sdk-local.mjs`)

**Files:**
- Create: `electron/backend/sdk-local.mjs`
- Test: `electron/test/sdk-local.test.mjs`

**Interfaces:**
- Produces:
  - `LOCAL_CHAIN_MS = 3000`
  - `isLocalModelId(id: unknown) => boolean`
  - `localLabel(name: string) => string` → `"gemma4:12b (local, free)"`
  - `async discoverLocalModels(rpc, { timeoutMs = LOCAL_CHAIN_MS, warn = console.warn } = {}) => { found: boolean, models: LocalModel[] }`
    where `rpc` is a session's `session.rpc` and `LocalModel = { id: string, name: string, contextWindow: number | null, entry: object }`
    (`entry`: the model entry `provider.add` answered, as the catalog lists it). Calls, in order:
    `rpc.providers.getCatalog()` → adapter with `providerKind === "ollama"` → `rpc.providers.discover({ adapterId })` →
    first instance (only when `outcome.code === "success"`) → `rpc.providers.models.list({ instance: instance.reference })`
    → keep `capabilities.supports.toolCalls === true` → `rpc.providers.models.prepareConfiguration({ instance, model })`
    each → one `rpc.provider.add({ providers, models })` with `plan.provider` once unless
    `providerDisposition === "alreadyConfigured"`, and each `plan.model` unless `modelDisposition === "alreadyConfigured"`
    → `models` from the add answer's `models` (plus, for `alreadyConfigured` ones, an entry built from the plan:
    `{ id: plan.selectionId, name: plan.model.name, capabilities: plan.model.capabilities, billing: { multiplier: 0 } }`).
    `found` is true when an instance answered, even with no tool-capable model. Skips `provider.add` when nothing is
    to add. Never throws.

- [ ] **Step 1: Write the failing tests** in `electron/test/sdk-local.test.mjs` with a fake `rpc` object (plain async
  functions recording calls). Answers copied from the spec's section 3 (gemma4:12b plan, `basal` with
  `toolCalls: false`):
  - `adds the tool-capable models`: two models listed, one without tools → `provider.add` called once with 1 provider
    and 1 model; result `{ found: true, models: [{ id: "ollama-http-127.0.0.1-11434/gemma4:12b", name: "gemma4:12b", contextWindow: 262144 }] }` (compare without `entry`).
  - `alreadyConfigured skips the add`: both dispositions `alreadyConfigured` → no `provider.add` call; the model is still returned.
  - `no ollama adapter`: catalog `{ providers: [] }` → `{ found: false, models: [] }`, no further call.
  - `discover finds nothing`: `{ outcome: { code: "success" }, instances: [] }` → `{ found: false, models: [] }`.
  - `unknown method`: `getCatalog` rejects `Object.assign(new Error("Unhandled method session.providers.getCatalog"), { code: -32601 })` → `{ found: false, models: [] }`, `warn` called once.
  - `timeout`: `models.list` never resolves, `timeoutMs: 50` → resolves `{ found: true, models: [] }` within 200 ms, `warn` once.
  - `isLocalModelId`: true for `"ollama-http-127.0.0.1-11434/gemma4:12b"`; false for `"claude-sonnet-5.5"`, `"auto"`, `""`, `null`, `"ollama"`.
  - `localLabel("gemma4:12b") === "gemma4:12b (local, free)"`.

- [ ] **Step 2: Run** `node --test electron/test/sdk-local.test.mjs` → FAIL (module not found).

- [ ] **Step 3: Implement** `electron/backend/sdk-local.mjs`. One deadline for the whole chain (`Promise.race` with a
  timer that is cleared); a late answer after the deadline is ignored, and no `provider.add` is sent after it.

- [ ] **Step 4: Run** the test file → PASS.

- [ ] **Step 5: Commit** `feat: the Ollama discovery chain of the SDK backend`.

---

### Task 2: The double learns Ollama

**Files:**
- Modify: `electron/test/fixtures/sdk/scripted-runtime.mjs` (header comment and the method table near `"model.list"`, line ~1318)
- Modify: `electron/test/sdk-backend-helper.mjs` (`spyRpc`, line ~84)
- Test: `electron/test/scripted-runtime.test.mjs`

**Interfaces:**
- Produces: scenario option `ollama: { models: OllamaModel[], down?: boolean, resumeDeselects?: boolean }` where
  `OllamaModel = { name: string, toolCalls: boolean, contextWindow: number }`. With it the runtime answers
  `session.providers.getCatalog` (adapter `ollama`), `.discover` (one instance at `http://127.0.0.1:11434`, none when
  `down`), `.models.list`, `.models.prepareConfiguration` (provider name `ollama-http-127.0.0.1-11434`, selection id
  `<provider>/<name>`, dispositions from what the session already has), and `session.provider.add` (stores the
  models on the session; answers `{ models: [entry] }` with `billing: { multiplier: 0 }`). Added models are in that
  session's `model.list` and accepted by `model.switchTo`. With `resumeDeselects`, a resume of a session whose model
  is a local id emits a root `session.model_deselected` and leaves it on no model. A local model's turn plays the
  scenario's steps as any model. Without the option, `session.providers.getCatalog` answers `{ providers: [] }`.
- Produces: `spyRpc` records nested groups with the full path (`"providers.models.list"`), and `impl` may answer them.

- [ ] **Step 1: Write failing tests** in `scripted-runtime.test.mjs`: the chain against the runtime (via the fake SDK
  client used by the file's other tests): discover → list → prepare → add → `model.list` includes the selection id →
  `switchTo` `applied`; `down: true` → no instance; `resumeDeselects` → after resume `model.getCurrent()` is `{}` and the
  history has `session.model_deselected`.
- [ ] **Step 2: Run** `node --test electron/test/scripted-runtime.test.mjs` → the new tests FAIL.
- [ ] **Step 3: Implement** the runtime option and the `spyRpc` recursion.
- [ ] **Step 4: Run** the file and `npm test` → PASS (the old tests unchanged).
- [ ] **Step 5: Commit** `test: Ollama in the scripted runtime`.

---

### Task 3: Local models in the Model select

**Files:**
- Modify: `electron/backend/sdk-backend.mjs` (`createSdkBackend` deps; `#readConfig` ~1054; `#build` ~1100; the handle's public fields ~332)
- Modify: `electron/backend/sdk-config.mjs` (`buildConfigOptions` ~102)
- Test: `electron/test/sdk-backend-local.test.mjs` (new; uses `sdk-backend-helper.mjs`), `electron/test/sdk-config.test.mjs`

**Interfaces:**
- Consumes: Task 1 `discoverLocalModels`, `localLabel`, `isLocalModelId`; Task 2 `ollama` scenario option.
- Produces:
  - dep `localModels: () => { enabled: boolean }` (default `() => ({ enabled: false })`, so existing tests are unchanged).
  - dep `onLocalDiscovery: ({ at: number, found: boolean, models: { id, name, contextWindow }[] }) => void` (default no-op), called after each chain that ran.
  - handle field `localModels: { id, name, contextWindow }[]` (empty until the chain ends).
  - handle event `"local"` with `{ modelId: string | null }`: the session's current model when it becomes a local id,
    `null` when it moves from a local id to a non-local one. Emitted from the same place `observe`/`observeCurrent`
    update `modelId`.
  - `buildConfigOptions({ …, localModels: object[] })`: the add answer's entries, appended after the Copilot models,
    each named with `localLabel`; their `billing.multiplier` 0 gives `_meta.copilotUsage: "0x"` as `modelEntry` does.

- [ ] **Step 1: Write failing tests.**
  - `sdk-config.test.mjs` `local models follow the Copilot ones`: `models: [copilotA]`, `localModels: [gemmaEntry]`,
    current = gemma id → model select values `[copilotA.id, gemma id]`, gemma's name `"gemma4:12b (local, free)"`,
    no `reasoning_effort` select.
  - `sdk-backend-local.test.mjs`:
    - `a new session lists the tool-capable Ollama models` (scenario `ollama.models` gemma4:12b tools + basal no tools,
      `localModels: () => ({ enabled: true })`) → after `start()` the model option has the gemma id, not basal;
      `onLocalDiscovery` called once with `found: true` and one model.
    - `feature off makes no providers call` (spyRpc) → no recorded path starting `providers.` or `provider.`.
    - `Ollama down` (`down: true`) → only Copilot models; `onLocalDiscovery` `found: false`; `start()` resolves.
    - `a resumed session gets the chain again` → after resume the gemma id is in the select; `provider.add` not
      called a second time when the runtime reports `alreadyConfigured` for both.
    - `two sessions keep their own lists` (Review Focus 3): two creates in parallel, one with the double's `ollama`
      and the feature on, one whose `localModels` dep answers `enabled: false` → only the first lists gemma.
    - `a switch to the local model emits "local"`: `setConfigOption("model", gemmaId)` → `"local"` `{ modelId: gemmaId }`;
      switching back to a Copilot model → `{ modelId: null }`.
- [ ] **Step 2: Run** `node --test electron/test/sdk-local.test.mjs electron/test/sdk-backend-local.test.mjs electron/test/sdk-config.test.mjs` → new tests FAIL.
- [ ] **Step 3: Implement.** The chain is one more entry of `#readConfig`'s parallel reads; when it ends after
  `atMost(configReadMs)` let go, it stores `#cfg.localModels` and calls `#build()` (which already pushes a changed
  list to the window). `#catalogReady` and `switchTo` stay as they are.
- [ ] **Step 4: Run** the three files, then `npm test` → PASS.
- [ ] **Step 5: Commit** `feat: Ollama models in the session's Model select`.

---

### Task 4: The hold of a session pinned to a local model

**Files:**
- Modify: `electron/backend/sdk-backend.mjs` (`createSession`/`resumeSession` params ~2316/2338; `prompt` ~850, `command`, `compact`; `setConfigOption` ~1329)
- Test: `electron/test/sdk-backend-local.test.mjs`

**Interfaces:**
- Consumes: Task 3 `localModels`, `"local"` event, `#cfg.localModels`.
- Produces:
  - session params `localPin: string | null` (the selection id main stored; `null` = not pinned).
  - handle field `localHold: { modelId: string, name: string } | null`.
  - handle event `"hold"` with `{ held: boolean, modelId, name }` on each change.
  - `LOCAL_RETRY_MS = 30000` exported from `sdk-local.mjs`.

Behaviour (spec 5.2, owner's decision):
- After a resume's chain, with `localPin` set: pin in `#cfg.localModels` and current model ≠ pin → `model.switchTo({ modelId: pin, requireAvailable: true })` before anything else; pin not in the list (Ollama down, model gone, feature off) → hold.
- While held, `prompt`, `command` and `compact` wait (their token stays queued; a Stop settles it `"cancelled"` with `ran` false, so main reports `"unread"`). One notice per hold: `` `The local model ${name} is not available: start Ollama, or pick another model.` ``
- Released by: (a) `setConfigOption("model", v)` with `v !== pin` (the owner's explicit choice) → hold ends, the pin is dropped (`"local"` `{ modelId: null }` when `v` is not local), queued turns go on the new model; (b) a re-run of the chain (on each new `prompt`/`command` while held, and every `LOCAL_RETRY_MS` while anything waits) finds the pin → `switchTo(pin)`, then the turns go.
- `setConfigOption("model", pin)` while held changes nothing (Review Focus 2).
- A turn error on a local model is a normal turn error; nothing switches (Review Focus 1).

- [ ] **Step 1: Write failing tests** (scenario `ollama`, `resumeDeselects` where named):
  - `a pinned session resumes on its local model`: create, switch to gemma, close, resume with `localPin: gemmaId` and `resumeDeselects` → after start the current model is gemma (a `model.switchTo` recorded), `localHold` null.
  - `Ollama down at resume holds the turn`: resume with `down: true` → `localHold` set, `"hold"` `{ held: true }`, one notice with the exact text; `prompt()` stays pending (`settledState` → `"pending"`); no `send` recorded by spyRpc.
  - `a Stop settles a held turn unread`: the pending prompt, then `cancel()` → resolves `"cancelled"` and `onUnread` called.
  - `picking another model releases the hold`: held, `setConfigOption("model", copilotId)` → prompt runs on `copilotId`; `"local"` `{ modelId: null }`.
  - `picking the pinned model again keeps the hold` (Review Focus 2).
  - `the model coming back releases the hold`: held with `down: true`, flip the scenario (a scenario file the test rewrites, or a `wrap.session.rpc` impl for `providers.discover`), send another prompt → chain re-runs, `switchTo(pin)`, both prompts run on gemma.
  - `feature off at resume holds a pinned session` (Review Focus 5): `localModels: () => ({ enabled: false })`, `localPin` set → held.
  - `a turn error on a local model does not switch` (Review Focus 1): the scenario's step fails the turn → `prompt` rejects, no `model.switchTo` recorded after it.
- [ ] **Step 2: Run** `node --test electron/test/sdk-backend-local.test.mjs` → new tests FAIL.
- [ ] **Step 3: Implement** the gate in the send chain (`#link`), where every turn already passes; the retry timer is cleared on release and on close.
- [ ] **Step 4: Run** the file, then `npm test` → PASS.
- [ ] **Step 5: Commit** `feat: hold the turns of a session whose local model is gone`.

---

### Task 5: Main-side state: settings, pins, discovery, helper part

**Files:**
- Create: `electron/local-models.mjs`
- Modify: `electron/session-prompts.mjs` (`composePrompt` ~27)
- Test: `electron/test/local-models.test.mjs` (new), `electron/test/session-prompts.test.mjs`

**Interfaces:**
- Produces (`local-models.mjs`, no Electron imports):
  - `normalizeLocalModels(v) => { enabled: boolean, helperModel: string | null }` (`enabled: v?.enabled !== false`; `helperModel`: a non-empty string that `isLocalModelId` accepts, else `null`).
  - `helperPart(settings: { enabled, helperModel }) => string` → `""` when off or no helper; else exactly:
    `` `For a small, self-contained subtask (a search, a summary, a simple change), pass model "${helperModel}" to create_session: it runs on a local model and costs no premium requests, but it is slower and weaker. Keep hard or long work on your own model.` ``
  - `createPinStore(file) => { get(sessionId): string | null, set(sessionId, modelId: string | null): void, delete(sessionId): void }` on `jsonFileMap(file, "local-pins")`.
  - `createDiscoveryState(file) => { get(): { at, found, models } | null, set(result): void }` on `jsonFileMap(file, "local-discovery")`.
- Produces (`session-prompts.mjs`): `composePrompt({ defaultPart, childPart, helperPart = "", own, isChild })`; order: default, child, helper, own.

- [ ] **Step 1: Write failing tests**: `normalizeLocalModels(undefined)` → `{ enabled: true, helperModel: null }`; `({ enabled: false, helperModel: "gemma4:12b" })` → `{ enabled: false, helperModel: null }` (not a selection id); `helperPart` off/on with the exact text; pin store round-trip through a temp file and `set(id, null)` deletes; discovery state round-trip; `composePrompt` puts the helper part between child and own and drops an empty one.
- [ ] **Step 2: Run** `node --test electron/test/local-models.test.mjs electron/test/session-prompts.test.mjs` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: settings, pins and the helper part of local models`.

---

### Task 6: Wiring in main, and the `create_session` refusal

**Files:**
- Modify: `electron/delegation.mjs` (`cardStart` ~84, the model block ~150)
- Modify: `electron/main.mjs`: `createBackend` (~405), `promptFor` (~371), `keeperOn` (~505), handle wiring near `handle.on("notice"` (~579), create/resume param building (where `tier`/`command` are passed, ~691–700 and ~813), `sessionRequested` (~1187), `settings:get`/`settings:set` (~2039–2076), session deletion (where `prompts`/`commands` entries are dropped)
- Test: `electron/test/delegation-main.test.mjs` (or the existing `cardStart` tests' file), `electron/test/main-sdk-backend.test.mjs` if it covers the wiring seam

**Interfaces:**
- Consumes: Tasks 3–5.
- Produces:
  - `cardStart` result gains `refused: string | null`: set when `isLocalModelId(askedModel)` and the parent's model option lacks it, to `` `The local model "${echo(askedModel)}" is not available: Ollama is not running or the model is not installed. Do the work yourself or ask for another model.` ``; other unknown models keep today's note.
  - main: `sessionRequested` with `start.refused` → `pendingRequests.take(req.requestId)`, `tellParent(req, "rejected", start.refused)`, no card.
  - main files in `userData`: `local-pins.json`, `local-discovery.json`.
  - `settings:get` adds `localModels` (normalized) and `localDiscovery` (the state or `null`); `settings:set` saves `localModels: normalizeLocalModels(s.localModels)` only when sent.
  - backend deps: `localModels: () => normalizeLocalModels(loadSettings().localModels)`, `onLocalDiscovery: (r) => discovery.set(r)`.
  - `handle.on("local", ({ modelId }) => pins.set(sessionId, modelId))`; `handle.on("hold", (h) => send("session:hold", { sessionId, ...h }))`.
  - create/resume params get `localPin: pins.get(sessionId)` (resume; `null` on create); deleting a session drops its pin.
  - `keeperOn(sessionId)` is false while `pins.get(sessionId)` is set.
  - `promptFor` passes `helperPart: helperPart(normalizeLocalModels(s.localModels))`.

- [ ] **Step 1: Write failing tests**: `cardStart` with a parent whose model option lacks `ollama-http-127.0.0.1-11434/gemma4:12b` and a request asking for it → `refused` with the exact text; asking for an unknown Copilot id → `refused: null`, today's `notes.model`; asking for an offered local id → `model` set, `refused: null`.
- [ ] **Step 2: Run** the delegation test file → FAIL.
- [ ] **Step 3: Implement** `cardStart` and the main wiring.
- [ ] **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: Commit** `feat: wire local models into main, refuse an unavailable local helper`.

---

### Task 7: Settings card and the window

**Files:**
- Modify: `electron/renderer/index.html` (Settings dialog, after the "Copilot" card ~50)
- Modify: `electron/renderer/app.js` (Settings load ~5098, save ~5235; a handler for `session:hold`)
- Modify: `electron/preload.cjs` if channels are allow-listed there
- Modify: `scripts/ui-check/checks.mjs` (new checks)
- Modify: `electron/README.md`

**Interfaces:**
- Consumes: Task 6 `settings:get`/`settings:set` fields, `session:hold`.
- Produces: card "Local models (Ollama)": checkbox `#set-local` ("Offer local Ollama models"), select `#set-helper`
  ("Helper model for small delegated subtasks": "None" + `localDiscovery.models`; a stored helper not among them is
  kept as an entry `"<id> (not found)"`), status `#set-local-status`:
  - no discovery: `"Not checked yet: open a session."`
  - `found: false`: `` `Ollama was not found at ${time}.` ``
  - else: `` `Found at ${time}: ${names.join(", ")}.` `` (tool-capable models only).
  Hint under the select: "Only one local model fits in memory at a time; pick one helper." `session:hold` with
  `held: true` shows the notice text already sent as `session:notice` (no new UI beyond that; the select keeps working
  so the owner can pick another model).

- [ ] **Step 1: Write the UI checks** (`scripts/ui-check/checks.mjs`, scenario with the double's `ollama` option and
  settings `{ localModels: { enabled: true } }`): `local-model-in-select` (the select lists `gemma4:12b (local, free)`;
  choosing it applies); `local-settings` (the card shows the discovery line after a session opened; unchecking and
  saving stores `enabled: false`; helper select lists gemma).
- [ ] **Step 2: Run** `node scripts/ui-check/run.mjs local-model-in-select local-settings` → FAIL.
- [ ] **Step 3: Implement** the card, load/save, README section (what it does, the helper, the hold, that it needs
  Ollama running on this computer and a CLI with the built-in Ollama adapter; tested on CLI 1.0.120).
- [ ] **Step 4: Run** the two checks and `npm test` → PASS.
- [ ] **Step 5: Commit** `feat: Local models card in Settings`.

---

### Task 8: Live check on the dev machine (free)

**Files:**
- Create: `electron/test/sdk-backend-local-live.test.mjs` (skipped unless `COPILOT_LIVE_TEST=1` and Ollama answers `GET http://127.0.0.1:11434/api/version`, as `sdk-backend-live.test.mjs` gates)

- [ ] **Step 1: Write the test**: a real backend on the installed CLI; a new session with `localModels: () => ({ enabled: true })`; the model option has a local id; switch to `OLLAMA_LIVE_MODEL` (default `gemma4:12b`); one prompt "Read secret.txt and answer with the password" in a temp folder with that file, permission handler approves `read` → reply contains the password; premium `usedRequests` (`account.getQuota`) unchanged.
- [ ] **Step 2: Run** `COPILOT_LIVE_TEST=1 node --test electron/test/sdk-backend-local-live.test.mjs` → PASS (Ollama must be running; it costs no premium request).
- [ ] **Step 3: Commit** `test: live check of local models`.

---

At the end (finishing the branch): the backlog file `docs/superpowers/backlog/2026-12-05-ollama-local-models-deferred.md`
with the spec's section 8 items, every review finding not fixed, and what was not run (corporate PC, resume on the real
runtime unless Task 8 covered it, long multi-tool tasks).
