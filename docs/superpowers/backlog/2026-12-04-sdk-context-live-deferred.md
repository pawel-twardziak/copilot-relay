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
  - `setContextTier` (~853) sends that call through `#tierOption` (~892). Its rules:
    - `success: true` counts as the tier set: `liveTier` takes it (~908). So does an answer without the key
      (`undefined`, `{}`): only `success: false` is a refusal.
    - Then the options are read again. The `getCurrent()` of that read says what runs.
    - Another tier there is `{ refused: "Copilot did not set the <tier words>: the session runs with the <tier
      words>." }`.
    - A read that fails keeps the tier of the answer.
    - `success: false` is `{ refused: "Copilot kept the setting." }`.
    - A call that throws is `{ refused }` with its message; a lost connection is told to the lease.
    - A close meanwhile rejects with "The session was closed.": one that cuts the call off (fix round), one that
      lands after its answer, and one during the read after it.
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
  - `setConfig` (~2784) passes the select's `_meta.liveSwitch` to `switchContext` (~2670).
  - The line after a live change (~2695) is "Context window changed." with the flag, and "Context window changed (no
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
  `scripted-runtime`): 251 tests, 248 passed, 3 skipped, none failed. After the fix round: 254 tests, 251 passed,
  3 skipped, none failed.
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

4. **A refusal after `success: true` leaves the asked tier in the runtime's options** (review).
   - Where: `sdk-backend.mjs`, `#tierOption` (~911-912): `getCurrent()` reports another tier than the one asked for,
     and the handle answers `{ refused }`; main puts the stored tier back (`switchTier`).
   - But the runtime has answered `success: true`, so its options may still hold the asked tier. The first turn may
     then run on a window the user was told was not set.
   - It would show: the first turn's `startup` change carries the tier it runs with, `observe` reads it into
     `liveTier`, and the Context select shows it when it differs from the stored tier. No `tier` event (source
     `startup`), so the stored choice stays.
   - Not seen: the real runtime's `getCurrent()` always reported the asked tier in the runs.
   - Proposal: measure first whether such a mismatch can happen at all. If it can, send `options.update` again with
     the tier `getCurrent()` reported, so the options and the answer agree, before refusing.

5. **No time limit on `options.update`, nor on `switchTo`** (review).
   - Where: `sdk-backend.mjs`, `#tierOption` (~896) and `#switch` (`setContextTier` ~860) call `#rpcCall` (~790)
     directly: not bounded, and not through `#untilEnd` (~983), which at least rejects when the handle ends.
   - Effect: a runtime that never answers keeps `historyBusy` set for the session (`liveTierSwitch`, `main.mjs`
     ~1739), so a delete and a restart of that session are refused, and the view stays on "Changing the context
     window…" (busy) until the app quits. A close during it leaves the call waiting too (the hand-made fake answers
     after the close; the real SDK's connection is the runtime's, shared, so the request may stay open).
   - ACP had a bound for this: `liveTierTimeoutMs` (`acp-backend.mjs`, `LIVE_TIER_TIMEOUT_MS` 15 s).
   - Proposal: bound both with the same limit (a `bounded` around `#rpcCall` for the tier and the selects), refusing
     with "Copilot did not answer within 15 seconds." and reading the options again, and run them through
     `#untilEnd` so a close ends the wait. A late answer is then only read by the next refresh.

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
   - Review: so on ACP every tier gets the no-restart wording (the description and the line after a live change)
     whenever Copilot's own option exists, though `canSetContextTier` (`acp-backend.mjs`) answers per tier. Left
     until task 3.33 deletes the ACP backend.

## C. Small behaviour

1. **A read that fails keeps the tier of the answer** (`#tierOption` ~908). If Copilot said `success: true` but did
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
6. **Unmeasured: whether a later `options.update({ instructions })` keeps a tier set through `options.update`**
   (review). `setPrompt` (`sdk-backend.mjs` ~953) sends one for a new session prompt. The double keeps the tier (it
   applies only the keys it is sent; `scripted-runtime.test.mjs` pins that), but the real runtime was not asked: the
   live test sets the tier back to `default` before its prompt change. Proposal: in the live test, change the prompt
   while the tier is `long_context` and read `getCurrent()` after it (free).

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
     - five on the hand-made fake in `sdk-backend-orders.test.mjs` (the order of the update and its read; the
       refusals and the failed read; a close during the update; in the fix round, a close that cuts the update off
       or comes during the read after it, and an answer without `success`);
     - one in `main-sdk-backend.test.mjs` (the capability to the select, the live switch, the window's line);
     - one in `context-tier.test.mjs` (the wording and the flag);
     - one in `scripted-runtime.test.mjs` (fix round: the double's `options.update` sets the tier, `getCurrent()`
       reports it, no event, an update without the tier keeps it, the first turn's `startup` change carries it).
2. **The double has no failing `options.update`.** Its refusals (`success: false`, a throw, another tier in
   `getCurrent()`) are tested on the hand-made fake only. A scenario option for a refusing `options.update` could be
   added to the double when a UI check needs one (additively, after 3.31).
3. **The double's guess:** the `startup` change of the first turn carries a tier set by `options.update`. This is
   A1's open measurement, and it is noted at `"options.update"` in `scripted-runtime.mjs`.
4. **Not verified:** the window (A3, B1); macOS and Linux (the tests ran on Windows 11 ARM64 only); the packaged
   Electron app; another account or CLI version (Copilot Pro, CLI 1.0.119, SDK 2.0.1 only).
5. **Test gaps, with no wrong behaviour found** (review). No test fails when one of these is removed:
   - `this.#knownTier = asked` in `#tierOption` (~913). It matters only for a handle without main's `tierOf` (the
     effective tier for the `tier` event and the next switch); main always gives one.
   - The `#refresh()` after a throw (~900) or after `success: false` (~905): the header would keep showing the
     options of the last read, which nothing changed.
   - `?? "default"` at ~911 is unreachable: `liveTier` was set to the asked tier just before, and a read sets a tier
     or the default, never `null`.

## Review (Opus 5.5, high, 2026-12-04)

Nothing must-fix. What the review verified:
- the error paths of `#tierOption` (a throw, a lost connection, `success: false`, another tier in `getCurrent()`, a
  failed read, a close);
- the keeper: `liveTierSwitch` still calls `keeper.activity` and `sessions:setContextTier` waits for
  `keeper.whenIdle`, as before;
- the recreate: a session without a turn that is closed and opened again gets the stored tier as its create option
  (main stores it before the call), so the carried selects need no tier;
- the reopen path left in main (C3) is reachable on the SDK path only in a race;
- the live smoke test: it passes, with 14 of 14 folders in Copilot's `session-state` before and after;
- seeded faults of its own: 7 caught.

Fixed in the fix round (same day):
- A close that cuts `options.update` off now rejects with "The session was closed." (the catch checks `#gone`
  first), as one that lands after its answer does; before, it answered `{ refused }` with Copilot's words. Tested,
  with a close during the read after the update (that check was untested).
- An answer without `success` counts as set: pinned by a test.
- The double's `options.update` tier: a test in `scripted-runtime.test.mjs`.
- The comment of `switchContext` (`app.js` ~2666): `_meta.liveSwitch` comes from the handle's capability, also over
  ACP, not only on the SDK path.
- Seeded faults of the fix round: 5 of 5 caught (no closed check after the read; none in the catch; an answer
  without `success` refused; the double ignoring the tier; the double clearing the tier on an update without it).

Recorded above: A4 (a refusal after `success: true`), A5 (no time limit), B5 (ACP wording per tier), C6 (a prompt
change after the tier, unmeasured), D5 (test gaps). The known merge item stays A2: task 3.31's `header-one-context`
check (`scripts/ui-check/checks.mjs` ~5034) expects "Context window changed (no restart needed)."; whichever of 3.31
and 4.2 merges second changes it to "Context window changed.".
