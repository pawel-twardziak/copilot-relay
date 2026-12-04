# The Context select switches live on the SDK path (task 4.2): deferred findings

Branch `feat/sdk-context-live`, on `feat/sdk-backend` (b5bbb73). Task 4.2 of
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`: "Context select without the restart wording and code
path". It is proposal 1 of `2026-12-03-sdk-live-smoke-deferred.md` A1. Design: section 4.5 (and section 2,
`liveContextTier`) of `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`.

What the branch does:
- `electron/backend/sdk-config.mjs`, `tierCall` (~259): while the session's model is not known it answers
  `{ method: "options.update", params: { inference: { contextTier } } }` instead of `{ reopen: true }`. No effort is
  named: none is known before the model.
- `electron/backend/sdk-backend.mjs`:
  - `capabilities.liveContextTier` (~245) is always `true`.
  - `setContextTier` (~853) sends that call through `#tierOption` (~890). Its rules:
    - `success: true` counts as the tier set: `liveTier` takes it (~905).
    - Then the options are read again. The `getCurrent()` of that read says what runs.
    - Another tier there is `{ refused: "Copilot did not set the <tier words>: the session runs with the <tier
      words>." }`.
    - A read that fails keeps the tier of the answer.
    - `success: false` is `{ refused: "Copilot kept the setting." }`.
    - A call that throws is `{ refused }` with its message; a lost connection is told to the lease.
    - A close meanwhile rejects with "The session was closed.".
  - The handle never answers `{ reopen: true }`.
- `electron/main.mjs`:
  - `viewConfig` (~126) passes the handle's `capabilities.liveContextTier` to `withContextOption`.
  - `liveTierSwitch` (~1731) and `sessions:setContextTier` (~1704) are unchanged in code; their comments are
    updated. For an open SDK session the switch is always live, so `switchTier` never takes the reopen.
- `electron/context-tier.mjs`, `contextOption` (~82) and `withContextOption` (~105) have a new parameter
  `liveSwitch`. With it, the select's description has no restart sentence, and the option carries
  `_meta: { liveSwitch: true }`. Without it (an ACP handle without Copilot's own context option), the old wording
  stays.
- `electron/renderer/app.js`:
  - `setConfig` (~2783) passes the select's `_meta.liveSwitch` to `switchContext` (~2669).
  - The line after a live change (~2694) is "Context window changed." with the flag, and "Context window changed (no
    restart needed)." without it, as on the ACP path today.
- The double, `fixtures/sdk/scripted-runtime.mjs`, `"options.update"` (~1036): `inference.contextTier` now sets the
  session's tier, as a create does. `getCurrent()` then reports it, with no event, and the `startup` change of the
  first turn carries it. The change is additive: nothing sent `inference` there before.
- The stored tier and the keeper's rules are unchanged:
  - main stores the tier before the call and puts the old one back on a refusal (`switchTier`);
  - the keeper waits for a turn after the change (`keeper.activity`);
  - a recreate passes the stored tier as the create option (design 4.6).

Free measurement (CLI 1.0.119, SDK 2.0.1, Copilot Pro, Windows 11 ARM64, 2026-12-04): the opt-in live smoke test
(`COPILOT_LIVE_TEST=1 node --test electron/test/sdk-backend-live.test.mjs`) passed twice with the new path.
- On a new session with no turn, `setContextTier("long_context")` answered `{ configOptions }` and `liveTier` became
  `long_context`. Then `setContextTier("default")` answered `{ configOptions }` and `liveTier` became `default`.
- Each took about 3 ms, with no failed read (the test now fails on any warning there).
- The whole test took 3.5 s and 8.6 s (the first runtime start took 5.1 s). No `copilot` process was left.
- No prompt was sent. The test's sessions were deleted by their closes.

Seeded faults: 15 of 15 caught, each with the code undone in one place, the tests run, and the file restored. The
script was in the session's scratchpad and is not kept. The seeds:
- `tierCall` answering a reopen again;
- the capability false without a model;
- `setContextTier` answering a reopen instead of the options call;
- the double ignoring `inference.contextTier`;
- no read after the update;
- the lost connection not told;
- `success: false` not read;
- another tier in `getCurrent()` not refused;
- no tier from the answer when the read fails;
- a close during the update not seen;
- main not passing the capability;
- the window's line naming the restart;
- the select's flag not reaching `switchContext`;
- the description always naming the restart;
- the option without the flag.

Tests:
- The touched files and the double's own tests (`sdk-config`, `sdk-backend`, `sdk-backend-config`,
  `sdk-backend-orders`, `main-sdk-backend`, `context-tier`, `sdk-backend-live` without the variable,
  `scripted-runtime`): 251 tests, 248 passed, 3 skipped, none failed.
- The whole suite, once: 2119 tests, 2092 passed, 20 skipped (the two live tests among them), 7 failed. All 7 are
  the known symlink EPERM tests of `file-access.test.mjs` (5) and `history.test.mjs` (2).

## A. Worth doing first

1. **Not measured: that the first turn runs on the tier set before it.**
   - Measured, free: the answer of `options.update` and the `getCurrent()` after it, on a session without a turn.
   - Not measured, because it needs a turn (premium requests): that the first prompt then runs with that tier.
     Expected: its `startup` model change carries `contextTier: "long_context"`, as it carries the tier of the create
     (measured for the create, design 4.5). Also expected: the `usage_update` of the turn reports the long window's
     size.
   - What the app does if the turn ignores it:
     - The `startup` change carries the tier it really runs with, and `observe` reads it into `liveTier`. So the
       Context select would show the truth: the stored tier differs and the select shows the live one, as after a
       model change today.
     - No `tier` event comes (its source is `startup`), so the stored tier would stay the user's choice.
     - The next open passes the stored tier as the resume option, so the session would get it then.
   - So a failure would be visible in the select, not silent. The double plays the expected behaviour
     (`sdk-backend-config.test.mjs`, "setContextTier before the first turn").
   - Proposal: add it to the turn live test proposed in `2026-12-03-sdk-live-smoke-deferred.md` A2
     (`COPILOT_LIVE_TURNS=1`, cheapest model). Steps:
     1. Create a session.
     2. `setContextTier("long_context")` before the first prompt.
     3. Send one short prompt.
     4. Check the `startup` change's `contextTier`, `getCurrent()` after the turn and the size of the
        `usage_update`.
   - If it fails there, the fallback is a `switchTo` with the model and the stored tier right after the `startup`
     change (the model is known then), before the first `assistant.turn_start`. The owner decides when to spend the
     request.

2. **The UI check `header-one-context` pins the old line, and will fail once the checks run on the SDK double.**
   - Where: `scripts/ui-check/checks.mjs` ~5034:
     `` `${V}.statusEl.textContent === "Context window changed (no restart needed)." && !${V}.busy` ``.
   - Why: on the SDK path the Context select carries `_meta.liveSwitch`, so the line after a live switch is
     "Context window changed.". The check was written for ACP's own context option (`HEADER_SCENARIO`). On the double
     every session gets the SDK line.
   - This branch must not change `scripts/ui-check/*`: task 3.31, which moves the checks onto the double, owns them.
     When 3.31 and 4.2 meet (whichever merges second), the expected text there becomes "Context window changed.".
   - Proposal: also assert that the select's title has no "restarts" (`sel.title`), and that main got no
     `sessions:open` (the view object is the same: already asserted).

3. **UI check to add after 3.31 lands: the Context select of a new session switches without a restart notice, on
   the double.** This is the "check" of the plan's row 4.2.
   - Scenario: the double with a model option of value `""` and `startupModel: "m-a"`: a new session whose model is
     not known before its first turn, as on the real runtime.
   - Steps and assertions:
     1. Open a new session. The Model select shows "Default". The Context select shows "Default (200k)", and its
        title has no "restarts".
     2. Set the Context select to 1M before any prompt.
     3. The view stays the same object, with the same session id: no reopen, no `session:replayed`, no new
        `sessions:open`.
     4. The status line is "Context window changed.", and no line says "restart".
     5. The select shows 1M; `context-tiers.json` holds `long_context` for the session.
     6. The double's `scripted-runtime.json` `starts` has an `update` entry with `inference.contextTier:
        "long_context"`. No `session.create` or resume came after it.
     7. Send a prompt. Its `startup` model change carries `long_context`; afterwards the Model select shows the model
        and the Context select still shows 1M.
     8. Set the select back to "Default" after the turn: a `switchTo` with the model, again without a reopen and with
        the same line.
   - A variant on a stored session (a turn first, then the change) covers the `switchTo` path in the window.

## B. Window and wording

1. **Not seen in a window.** The UI checks cannot run on this machine, and 3.31 owns them. The window's line and the
   select's title are checked by text tests only (`main-sdk-backend.test.mjs`, `context-tier.test.mjs`). The refusal
   lines below were not seen either.
2. **The refusal lines are new.** The window shows "Could not change the context window: <reason>." with:
   - "Copilot kept the setting." (`success: false`), or
   - "Copilot did not set the long context window: the session runs with the default context window." (another tier
     in `getCurrent()`; no model name, as none is known yet), or
   - Copilot's own message when the call throws (raw words such as "Request session.options.update failed with
     message: ...").

   Proposal: leave them until a run shows one. The real runtime answered `success: true` every time.
3. **The Settings hint speaks of the Copilot process.** `electron/renderer/index.html` ~60: "Used by new sessions and
   by sessions whose Context is "Default", the next time their Copilot starts. Open sessions keep theirs."
   - On the SDK path a session has no process of its own. The Settings default reaches a session when it is next
     created or opened (the stored tier is the create or resume option).
   - Proposal for task 3.33 (when ACP goes): "... the next time they are opened. Open sessions keep theirs."
   - Whether a change of the Settings default should switch the open sessions that follow it, live, is the owner's
     choice. It is now possible on both paths of the SDK handle.
4. **The ACP wording stays behind the flag** until task 3.33. Without `liveSwitch` there are:
   - the description's "Changing it restarts this session's Copilot, unless Copilot can switch it for the current
     model.";
   - the line "Context window changed (no restart needed).";
   - the reopen of `switchContext` (`restarted(failure, "the context window")`).

   When the ACP backend is deleted, the parameter, the `_meta.liveSwitch` flag, the renderer's `live` argument and
   the ACP texts can go; the SDK wording is then the only one.
5. **Over ACP the wording follows the ACP handle's capability.** `capabilities.liveContextTier` of the ACP handle is
   true when Copilot's own context option exists. Such a session gets the SDK wording, although `canSetContextTier`
   is per tier: a tier the option has no value for still restarts, with no warning in the title. The build runs
   the SDK backend only (`backend/index.mjs`), so no window shows this today.

## C. Small behaviour

1. **A read that fails keeps the tier of the answer** (`#tierOption` ~905). If Copilot said `success: true` but did
   not apply the tier, the select shows the asked tier until the next read. That read comes with the next config
   signal, the first turn's `startup` change (which `observe` reads), or the next set. The answer said success, and
   the real runtime's read never failed in the runs, so this is accepted.
2. **The tier of the answer is set before the read.** A `config_option_update` built in between by another refresh (a
   config signal at the same moment) can show the asked tier for one read's time, before `getCurrent()` corrects it.
   It matters only on the refusal path, where main also puts the stored tier back.
3. **The reopen path stays in main for a session that is not open.** `liveTierSwitch` (~1731) returns `null` without
   an entry in `open`, so `switchTier` stores the tier, closes nothing and answers `{ reopen: true }`, and the window
   reopens the view.
   - On the SDK path this can only happen in a race: the window refuses the change on a dead view.
   - The `LIVE_TIER_LOST` guard (~1727) stays for an ACP handle whose option lost the tier's value.
   - Both are for task 3.33 to remove or keep.
4. **`options.update`'s `inference` with only `contextTier`.** The SDK's type says of `reasoningEffort`: "When
   omitted, no effort override is applied". Whether a patch without it clears an effort set before was not measured.
   It does not matter here: before the model is known the app cannot set an effort (`setCall` refuses it), so there
   is none to lose. If the options call is ever used on a session with a model, measure this first.
5. **A model withdrawn after turns also takes the options path.** A `session.model_deselected` clears the tracked
   model, and when `getCurrent()` then names none, the tier goes through `options.update`. This was not measured on a
   session that had turns (A1 of the live smoke test measured one without).

## D. Tests and housekeeping

1. **Tests changed and added.**
   - Changed, because they pinned the reopen:
     - `sdk-config.test.mjs`, the `tierCall` test: the options call while the model is unknown, an unknown tier
       refused first;
     - `sdk-backend.test.mjs`, "every member is built": the capability true, the tier live without a model;
     - `sdk-backend-config.test.mjs`: the reopen test is replaced by two tests, the options path to the first turn
       and the refusals of the `switchTo` path;
     - `sdk-backend-live.test.mjs`: the capability, the tier both ways, no warning;
     - `main-sdk-backend.test.mjs`: the `viewConfig` text.
   - New:
     - three on the hand-made fake in `sdk-backend-orders.test.mjs` (the order of the update and its read; the
       refusals and the failed read; a close during the update);
     - one in `main-sdk-backend.test.mjs` (the capability to the select, the live switch, the window's line);
     - one in `context-tier.test.mjs` (the wording and the flag).
2. **The double has no failing `options.update`.** Its refusals (`success: false`, a throw, another tier in
   `getCurrent()`) are tested on the hand-made fake only. A scenario option for a refusing `options.update` could be
   added to the double when a UI check needs one (additively, after 3.31).
3. **The double's guess:** the `startup` change of the first turn carries a tier set by `options.update`. This is
   A1's open measurement, and it is noted at `"options.update"` in `scripted-runtime.mjs`.
4. **Not verified:** the window (A3, B1); macOS and Linux (the tests ran on Windows 11 ARM64 only); the packaged
   Electron app; another account or CLI version (Copilot Pro, CLI 1.0.119, SDK 2.0.1 only).
