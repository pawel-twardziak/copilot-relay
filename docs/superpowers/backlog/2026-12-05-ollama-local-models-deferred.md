# Local Ollama models: deferred findings

Branch `feat/ollama-local-models`, from `main` (df99d05). Design: `docs/superpowers/specs/2026-12-05-ollama-local-models-design.md`;
plan: `docs/superpowers/plans/2026-12-05-ollama-local-models.md`.

What was built:
- `electron/backend/sdk-local.mjs`: the runtime's Ollama discovery chain (`discoverLocalModels`), `isLocalModelId`,
  `localLabel`, `LOCAL_CHAIN_MS`, `LOCAL_RETRY_MS`.
- `electron/backend/sdk-backend.mjs`: the chain once per open in `#readConfig` (`#discoverLocal`), local entries in
  the Model select and in `#listed` (vision, efforts, name), the `"local"` event (null only for the owner's choice of
  a non-local model: the `leaves` flag, `#leaveQueued`), the `localPin` param, the hold of a pinned session
  (`#pinned` in `#link`, `command`, `compact`; `#checkPin`, `#restorePin`, `#switchToPin`, the retry timer), the
  `"hold"` event and `localHold`.
- `electron/local-models.mjs`, `electron/session-prompts.mjs` (`helperPart`), `electron/delegation.mjs`
  (`cardStart` `refused`), `electron/main.mjs` (pins, discovery state, keeper off while pinned, fork copies the pin,
  settings), the Settings card and the hold line in `electron/renderer/app.js`, the double's `ollama` option.
- Live test `electron/test/sdk-backend-local-live.test.mjs` (`COPILOT_LIVE_TEST=1`): passed on the dev machine, CLI
  1.0.120, Ollama 0.40.21, `gemma4:12b`, premium `usedRequests` 78 before and after.

**Not run:** the corporate PC (owner's decision: "it will work"); a resume of a session pinned to a local model on
the real runtime; a delegated child on a local model end to end; a long multi-tool task on a local model; two
sessions on one local model at once.

## A. Worth doing first

### A1. Measure a resume of a pinned session on the real runtime (free)

Nothing measured what the real runtime does when a session whose model is a local id resumes: keeps it, deselects
it (`session.model_deselected`, the double's guess), or moves it to a Copilot model. The hold, the switch back and
the select's "(local, not available)" entry cover all three, but only the deselect is exercised by the double.
Proposal: open a session on `gemma4:12b`, close it, reopen with Ollama up, then with Ollama stopped; record the
events, the current model, the select and `account.getQuota` premium `usedRequests` before and after a prompt. Also
consider always sending `switchTo(pin)` after a resume instead of only when the current model differs.

### A2. A runtime model change inside a running turn

The hold acts between turns (`#pinned`). If the runtime switches the model by itself inside a turn (after an error
that allows a fallback), that turn may finish on a paid model; the next turn switches back first. Not measured.
Proposal: find whether the runtime has such a fallback for BYOK models (session-events types, a forced Ollama error
mid-turn) and, if it does, abort the turn on a root `model_change` away from the pin.

### A3. A deferred switch back and the queued message

When a turn is running, `switchTo(pin)` is deferred and the held turn goes on with `enqueue`. That the runtime
applies the deferred switch before it runs the queued message (spec: "no turn runs in between") is not verified and
has no test. Related: an owner's model choice deferred during a turn (in `c.pending`, not yet in `#switches`) being
overtaken by a switch back was not checked.

### A4. The switch back is unbounded

`#pinned` awaits `#pinning`, which awaits `#switchToPin` with no deadline, and a Stop does not wake a waiter there.
A `model.switchTo` that never answers blocks every later prompt and model choice of that session until close.
Proposal: bound it with `LOCAL_CHAIN_MS`, hold on timeout, and race the wait with `#wakeHeld`.

### A5. Discovery runs once per open

A session opened before Ollama started never lists local models, so its helper requests are refused until it is
reopened (the refusal text says so since the final fix wave, 6f6c3ee). Proposal: re-run the chain on a refused local model
request and when the Model select is opened.

### A6. An id in both lists

When `client.listModels()` also lists a session's BYOK model after `provider.add` (unmeasured), the Copilot entry
wins in `buildConfigOptions` (`sdk-config.mjs` ~111) and the model shows without "(local, free)". Proposal: prefer
the local entry, or keep the label for `isLocalModelId` ids.

### A7. A held session whose pin is listed but not applied

`#restorePin` holds when the switch back is not applied or its question is answered "cancel" (the conversation is
larger than the local model's window). `buildConfigOptions` shows the "(local, not available)" entry only when the
pin is *not* listed, so here the select shows the runtime's current Copilot model as current and the owner cannot
pick it (no `change` for the shown value). No turn runs, so it costs nothing, but the owner must pick a different
model. Proposal: pass the pin as current whenever the session is held, listed or not.

## B. Window and wording

- The hold notice says "start Ollama" also when the feature is off or when the conversation is too big for the local
  model (the switch back answered `cancel`). Word it per cause.
- The warning `[sdk] the cancel of a switch back to …` lacks the `local models:` prefix (`sdk-backend.mjs`
  `#switchToPin`).
- The hold line: wording omits "start Ollama"; muted styling, not the warn colour of `.queue-paused`/`.held-mark`.
- The select shows "(0x)" after "(local, free)" (the usage label from `billing.multiplier: 0`); skip `copilotUsage`
  for local entries.
- Settings status: "Found at <time>: ." when Ollama has no tool-capable model; the time has no date; an older CLI or
  a timeout reads "Ollama was not found".
- A refused local-helper request still raises the OS notification "A session asks to start a new session" with no
  card (`main.mjs` `sessionRequested`, the notification comes before the refusal).

## C. Small behaviour

- `command()`: every built-in command waits while held, even ones that make no model call (undocumented).
- `#checkPin({ discover: true })` is dropped when a non-discover check is already running (`??=`).
- `#resendPending` reads `#leaveQueued` at call time, not run time (no harmful outcome found).
- A delegated child's card model set goes through `setConfigOption("model", …)` and counts as the owner's explicit
  choice (spec silent).
- A child of a parent on a local model inherits it only if the child's own discovery listed it; otherwise it starts
  on the account default without a note (`resolveConfig`).
- A bare model name (`model: "gemma4:12b"`) in `create_session` is not treated as local: today's "not offered" note,
  and the child inherits the parent's model. Consider refusing when it matches a discovered local name.
- `isLocalModelId` is unanchored for control characters and quotes; a stored helper id lands in the system prompt.
  Anchor it and reject such characters.
- `pins.set` throws on a write failure; the pin is lost at the next reopen with only a console warning. `pins.copy`
  on fork is best effort the same way.
- `deleteDiscarded` leaves a discarded child's pin in `local-pins.json` (harmless garbage).
- `readCacheExpiry` treats a null model id as any model (pre-existing; the keeper is off while pinned).
- The fallback entry built for a model missing from the `provider.add` answer lacks `capabilities`
  (`sdk-local.mjs`).
- `cardStart` builds `models` and `currentModel` from the parent's model option, which includes the synthetic
  "(local, not available)" entry while the parent is held; an asked pin would count as offered. Unreachable today (a
  held parent runs no turn, so its agent cannot call `create_session`); filter the synthetic entry if a hold can ever
  start mid-turn.
- Since the final fix wave, `resumeSession` (alreadyOpen) returns the session's options; `openSession` applies them
  after `await replayed` and `api.messageTimes`, so a `config_option_update` in between is overwritten by the older
  answer until the next change (the normal resume path had the same small race).
- `createPinStore.get` reads the file twice; `createDiscoveryState.get` checks presence, not types, of `at`/`found`
  (a hand-damaged file can break `renderLocalSettings`).

## D. Tests and housekeeping

- `sdk-local.test.mjs`: no test of provider dedup (two tool models, one provider `create`); three tests do not fail
  on a stray warning; no test of a non-success discover outcome with instances.
- The double (`scripted-runtime.mjs`): the added entry's `provider` is not a valid `ModelProviderRef`; `provider.add`
  does not enforce the registry rules; `models.list` entries lack `DiscoveredModel` fields; `discover` answers
  `outcome.code: "unreachable"` when down (a guess). The `spyRpc` test lives in `scripted-runtime.test.mjs`.
- `sdk-backend-local.test.mjs`: no backend test that `start()` stays within `LOCAL_CHAIN_MS` when a provider call
  hangs; no test of a recreated handle carrying a local model; none that a confirmed compact/long_context switch
  from a local to a Copilot model emits `null` or that `cancel` emits nothing; none of a held `command()`/`compact()`,
  the retry stopping after the last waiter leaves, a steering prompt at the gate, the `#compacting` re-check after
  the wait (drivable through the retry `#onPin` path).
- `local-models.test.mjs` uses `ollama-local/…` ids, not the real `ollama-http-127.0.0.1-11434/…` format;
  `delete` failure and `set(id, "")` untested.
- main's wiring is covered by source-text tests only: a pin across a real resume, the settings round trip and a
  refusal reaching the relay are unverified.
- UI check `local-model-in-select` does not prove the switch reached the runtime.
- Live test: no deadline on the turn; `t.after` awaits `close()` unbounded; a `createSession` that fails after
  Copilot created the session leaves it behind; `answerPermission`'s return is unchecked; the reject feedback always
  says "Shell commands".
- Pre-existing timing flakes seen in full runs: `scheduler.test.mjs` `abortAllSync`, `job-runner` "background
  grandchild" (both pass alone).
