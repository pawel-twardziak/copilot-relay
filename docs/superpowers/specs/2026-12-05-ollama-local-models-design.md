# Local Ollama models in the desktop app: design

Date: 2026-12-05. Status: approved by the owner on 2026-12-05.

## 1. Intent

The owner pays for Copilot by premium requests (Copilot Pro, 1500 a month). A lot of work does not need a strong
model: quick questions, small delegated subtasks. The owner runs Ollama on the corporate PC, where it works well with
some models. The app should let that free local model do the cheap work:

1. **First**: Ollama models appear in a session's Model select next to the Copilot models, marked local and free, so
   the owner can pick one for a session by hand.
2. **Then**: a delegating agent can start a child session (`create_session`) on one chosen local "helper model" for
   small subtasks, and is told when to do so.

Success: small subtasks and quick questions run on Ollama, at 0 premium requests, with the same tools, permissions,
relay and history as a Copilot session.

## 2. Goals, non-goals, anti-goals

Goals
- Ollama models that can call tools appear in the Model select of every session (new, resumed, child) while the
  feature is on and Ollama is reachable.
- One "helper model" setting; the delegation instructions tell the agent to pass it as `model` for small subtasks.
- One setting switches local models off completely.

Non-goals
- Installing Ollama, pulling or deleting models, or tuning Ollama (context size, GPU) from the app.
- An Ollama server on another machine. The runtime's adapter looks on loopback only; that is enough.
- Routing keep-alive pings or compaction to Ollama: a ping must reach the session's own model to keep its prompt
  cache, and compaction runs on the session's model.
- Letting the agent pick freely among all local models (see 5.3).

Anti-goals (a failure even if it works)
- A session that fails to start, or a Model select that breaks, because Ollama is down, slow or absent.
- Any premium request spent because of this feature (discovery, listing, switching).
- Silent swapping between big local models (8 to 37 GB): every swap is tens of seconds of waiting.

## 3. What the spike measured (2026-12-05, dev machine)

Throwaway probe (not in the repo): Copilot CLI 1.0.120, SDK `@microsoft/copilot-sdk` 2.0.1, Ollama 0.40.21, model
`gemma4:12b`. All `session.rpc` calls are **experimental** in the SDK types.

| call | result |
|---|---|
| `providers.getCatalog()` | one built-in adapter `{ adapterId: "ollama", providerKind: "ollama", automaticDiscovery: { mode: "automatic", networkScope: "loopbackOnly" } }`; `discover` takes an optional `{ endpoint }` |
| `providers.discover({ adapterId: "ollama" })` | `outcome.code: "success"`, one instance, `reference.id: "ollama:http://127.0.0.1:11434"`, `inferenceEndpoint: ".../v1"`, `inferenceType: "openai"`, 1 ms |
| `providers.getStatus({ instance: reference })` | `status: "healthy"`, `version` |
| `providers.models.list({ instance: reference })` | all 5 installed models, 40 ms, each with `capabilities.supports.{ toolCalls, thinking, vision }` and `limits.max_context_window_tokens`; a completion-only model has `toolCalls: false` |
| `providers.models.prepareConfiguration({ instance, model })` | `{ provider, model, selectionId: "ollama-http-127.0.0.1-11434/gemma4:12b", providerDisposition: "create", modelDisposition: "create", warnings: [{ code: "thinkingNotConfigurable" }] }`; registers nothing |
| `provider.add({ providers: [plan.provider], models: [plan.model] })` | the model is in the session's catalog, `billing.multiplier: 0`, `max_prompt_tokens: 128000` |
| `model.list({})` | 18 entries: 17 Copilot (`provider.kind: "copilot"`) + the one added. **Nothing from Ollama is in the catalog without `provider.add`.** |
| `model.switchTo({ modelId: selectionId, requireAvailable: true })` | `status: "applied"` |
| one turn: "read secret.txt and tell me the password" | tool `view` called, the permission handler got a `read` request, correct answer, 21 s including the model load, prompt about 14k tokens, Ollama ran it with `context_length` 262144 (nothing cut) |
| `account.getQuota` premium `usedRequests` | 78 before, 78 after |

Not verified (owner's decision: not needed): the corporate PC, its CLI version, a resumed session, a child session,
`client.listModels()` after `provider.add`, a long multi-tool task on a local model, two sessions on Ollama at once.

## 4. Approaches

1. **Runtime discovery (chosen).** The SDK backend asks the Copilot runtime's built-in Ollama adapter
   (`providers.discover` → `models.list` → `prepareConfiguration` → `provider.add`) for every session. The runtime
   then does everything else: inference, tools, permissions, events, history. Least code; the runtime knows the
   models' windows and tool support. Risk: an experimental surface that can change with the CLI.
2. *The app queries Ollama itself* (`GET /api/tags`) and builds `providers` / `models` for the session options.
   More code that repeats the runtime's adapter and guesses capabilities. Kept only as a fallback if a CLI version
   lacks the adapter; not built now.
3. *A separate backend on the `ollama` npm package.* Rejected: tools, permissions, relay and history would have to be
   rebuilt; the SDK gives them already.

The owner chose 1, and chose to build it without a probe on the corporate PC.

## 5. The design

### 5.1 Settings (`settings.json`, Settings dialog, card "Copilot" or a new card "Local models")

- `localModels: { enabled: boolean, helperModel: string | null }`. Default `{ enabled: true, helperModel: null }`
  (builder's call on the default of `enabled`; see 7).
- **Local models (Ollama)** checkbox. Off: the backend makes no `providers.*` call, nothing local is added, and the
  helper line is not in any prompt. Sessions already open keep what they had until their Copilot restarts (as the
  other settings do).
- **Helper model** select: the tool-capable models of the last discovery, plus "None". Its hint says it is used for
  small delegated subtasks and that only one local model at a time fits in memory. A stored helper that is no longer
  installed shows as missing in the select. The helper line is decided from Settings alone (5.3), so it stays in the
  prompt; a `create_session` that asks for the unavailable local model is refused (5.3).
- The dialog lists what discovery found so the owner can see why the select is empty. Discovery runs only inside a
  session (the SDK has no server-level discover), so main keeps the **last result** of any session's discovery, with
  its time, in a small state file next to `settings.json` (designer's call). The dialog shows it ("found at <time>:
  …", or "Ollama was not found at <time>"); with no result yet it says "not checked yet: open a session". No hidden
  probe session is started.

### 5.2 Part 1: local models in every session

In the SDK backend (`electron/backend/sdk-backend.mjs`), after a session is created or resumed and before its first
config build:

1. If `localModels.enabled` is false: skip.
2. `providers.getCatalog()`; find the adapter whose `providerKind` is `ollama`. None: skip (an older CLI).
3. `providers.discover({ adapterId })`; take the instance(s) with `outcome.code === "success"`. None: skip.
4. `providers.models.list({ instance: instance.reference })`; keep models with
   `capabilities.supports.toolCalls === true`.
5. For each: `prepareConfiguration({ instance, model })`; collect `plan.provider` (once, unless
   `providerDisposition === "alreadyConfigured"`) and `plan.model` (unless `modelDisposition === "alreadyConfigured"`).
6. One `provider.add({ providers, models })`.
7. Keep `{ selectionId, name, contextWindow }` of each added model on the handle (`localModels`), for the config
   build and for main.

Every step has a short timeout (the whole chain well under a second when Ollama is up; builder picks the bound, e.g.
3 s) and any error, an unknown method or a timeout ends the chain quietly with one `console.warn`; the session goes on
with Copilot models only. The chain must not delay `start()`'s answer beyond that bound.

Model list for the select: today `buildConfigOptions` (`electron/backend/sdk-config.mjs`) reads `client.listModels()`,
which is the Copilot catalog and is not known to include session BYOK models. The local models from step 7 are merged
into that list (after the Copilot models), each named `"<name> (local, free)"` (exact wording: builder). They have no
reasoning-effort values (`thinkingNotConfigurable`), so the effort select is empty or hidden for them.

Switching to a local model goes through the existing `model.switchTo` path (`requireAvailable: true`, after
`#catalogReady`). The existing confirmation path for a conversation larger than the target's window applies unchanged
(the local models report their window: 128k prompt tokens for `gemma4:12b`).

Resume: a resumed session gets the same chain (the probe did not check whether the runtime keeps BYOK models across a
resume; `alreadyConfigured` dispositions make a second add harmless).

**A session that ran on a local model stays on it (owner's decision, 2026-12-05).** The app remembers per session
that its model is local (the selection id, in main's per-session state, as it keeps tiers and commands). After a
resume and the chain, if that model is not back in the session's catalog (Ollama down, model removed, feature
switched off) or the runtime moved the session to another model (`session.model_deselected`, a `model_change` it did
not ask for):

- the app sends **no turn** on that session: a prompt from the window, a relay message, a scheduled prompt or a
  keep-alive is held, as held text is today, not sent to a Copilot model;
- the session shows a notice: "The local model <name> is not available: start Ollama, or pick another model";
- the hold ends when the owner picks another model in the select (an explicit choice, which may be a paid one), or
  when a later check finds the local model again and the app switches back to it (`model.switchTo`, then the held
  messages go). When that later check runs (on send, on a "Retry" button, on a timer) is the builder's call.
- A relay sender gets the usual answer for a held message; it is not refused.

If the runtime switched the model before the app could see it, the app switches back to the local model first when
it is available; no turn runs in between.

### 5.3 Part 2: the helper model for delegation

- `create_session` already takes `model` and checks it against the parent's Model select values
  (`electron/delegation.mjs`, `resolveConfig` and the card's `askedModel`). Local models are in that list after 5.2,
  so a child can already start on one; the child session itself gets local models through 5.2.
- When `localModels.enabled` and `helperModel` is set, a generated line is added to the parent's system prompt
  (designer's call: decided from Settings alone, because main writes the prompt before the session exists and its
  discovery runs; whether the runtime rereads a changed instructions folder is not known). **Not** added to the
  editable default part (an owner who edited it would never get
  the line). Text, roughly: "For a small, self-contained subtask (a search, a summary, a simple change), pass
  `model: "<selectionId>"` to `create_session`: it runs on a local model, costs no premium requests, but is slower
  and weaker; keep hard or long work on your own model." Composed in `composePrompt`
  (`electron/session-prompts.mjs`) as its own part.
- One helper, not a free choice among local models: the models take 8 to 37 GB; switching between them reloads
  them each time. Several children on the helper at once will in practice run one after another inside Ollama; the
  line does not need to say so, the owner knows.
- The child approval card shows the model as today; the owner can change it there.
- **No silent fallback to a paid model** (designer's call, from the anti-goal): today an asked model that is not
  offered becomes "" and the child inherits the parent's model. For an asked model that is local (a provider-qualified
  id of an Ollama provider, or the helper's id) and not offered, `create_session` is refused with the reason ("the
  local model … is not available here: Ollama is not running, the model is not installed, or this session was opened
  before Ollama started (reopen it)"), so the agent can do the
  work itself or ask with another model. Other unknown models keep today's behaviour.

### 5.4 Other parts of the app

- Cache keeper (`electron/cache-keeper*.mjs`): off for a session whose current model is local (there is no premium
  prompt cache to keep; pings would only load the GPU). Builder's call, see 7.
- Usage and context meter: local models report `session.usage_info` (`tokenLimit`, `currentTokens`) like Copilot
  ones; nothing special expected. Premium counters stay unchanged.
- Relay, permissions, fallback, history: unchanged; the probe's turn went through the normal permission handler.

## 6. Tests

- Unit (pure): the chain's decisions as a pure function from the RPC answers to `{ providers, models, local }`
  (filtering on `toolCalls`, dispositions, error and timeout cases, the feature off); `buildConfigOptions` with local
  models merged; the helper prompt part present/absent; settings normalization.
- The SDK double (the scripted runtime, `electron/test/fixtures/sdk/scripted-runtime.mjs`) gets `providers.*` and
  `provider.add` answers shaped as in section 3.
- UI check (`scripts/ui-check`): a local model in the select, a switch to it, the Settings toggle and helper select.
- A free live check on the dev machine (Ollama is installed): one session, discovery, a switch and one tool call, as
  the spike did.

## 7. Left to the builder (marked as the designer's calls, the owner may override)

- Default of `localModels.enabled`: `true` (discovery is loopback-only, free and fast; off only adds one setting
  to find). If the owner prefers opt-in, flip it.
- The timeout bound of the chain and whether discovery runs in parallel with the other config reads.
- Exact labels and the Settings layout.
- Cache keeper off for local models (5.4).
- Whether the discovery result is cached per runtime for a few seconds so that opening many sessions does not
  repeat `models.list` (cheap either way: 40 ms).

## 8. Known limitations and open checks (go to the backlog when the branch finishes)

- The `providers.*` and `provider.add` RPCs are experimental; a CLI update can change or remove them. Then local
  models silently disappear (5.2 degrades quietly); approach 2 is the fallback.
- Not run on the corporate PC (owner's decision); not checked there: the CLI version's adapter, Ollama's default
  context on that machine.
- Not checked: what the runtime does on resume with a local model (keeps it, deselects it, or picks a Copilot one), a child on a local model end to end, `client.listModels()` after
  `provider.add`, a long multi-tool task, two sessions on one local model.
