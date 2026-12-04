# The session's model catalog before a model switch on the SDK path: deferred findings

Branch `fix/sdk-model-catalog`, on `feat/sdk-backend` (b5bbb73). The bug: on the real runtime the Model select of a
new session did nothing (outcome "not_applied", the window's "Model was not changed: … context is probably too
large" line), and the opt-in live turns test failed at its model set. Copilot (CLI 1.0.119) answers every
`model.switchTo({ …, requireAvailable: true })` with `{ status: "cancelled", deferred: false, modelState: {} }` and
no message until the session's own model catalog is resolved, which only `session.rpc.model.list` (or a turn) does.

What the branch does (design 4.5 "The session's model catalog comes first", section 6 "Set results"):
- `electron/backend/sdk-backend.mjs`, `SdkSession`: `#catalogReady()` (~811) and `#resolveCatalog()` (~820). Before
  every `model.switchTo` the session sends (`#switch` ~852: the Model and Reasoning Effort selects of
  `setConfigOption` ~887, the live tier of `setContextTier` ~930, the carry to a recreate through `#setCarried`
  ~421, and `#resendPending` ~966), once per handle: `model.startupAdmission({})`, then `model.list({})` when it
  says `catalogReady: false`. One promise shared by concurrent callers (`#catalog` ~162), kept once it succeeded,
  dropped when it failed (the next switch tries again). A list that fails refuses the change with "Copilot could
  not list the models of this session: <its message>" and sends nothing (`pending` stays); a lost connection is
  told (`#lostIf`). A failed `startupAdmission` only leads to the list; a runtime without `model.list` (method not
  found, `isUnknownMethod` of `sdk-options.mjs` ~98) lets the switch go. A close or an end while it runs rejects the
  caller (`#untilEnd`); `setContextTier` now rejects as closed there instead of answering `{ refused }`. No
  prefetch at the open: most sessions never switch, and the list is a fetch. `requireAvailable: true` stays.
  The switches of a handle go one at a time (`#switches` ~163), each made when its turn comes, from the state the
  answers before it left; a `cancelled` answer changes nothing the handle knows (both from the review, below).
- `electron/backend/sdk-config.mjs`: `outcomeOf(id, result, params)` (~340) answers a `cancelled` switch of the
  model, the effort or the tier `{ status: "not_applied", refused }` with `cancelledText(params.modelId)` (~320):
  "<model> is not available to this session (Copilot cancelled the switch)." (Copilot's message when it gives
  one). `setConfigOption` throws it (the window shows "Could not change Model: …" and puts the select back: its own
  `configNotApplied` line blames the context size, which is wrong for `cancelled`), `setContextTier` answers
  `{ refused }` with it, the resend at the idle and the carry to a recreate name it in their notice; nothing is
  carried.
- The double (`fixtures/sdk/scripted-runtime.mjs`, header and ~880 to ~905): `model.startupAdmission`, `model.list`
  (the real answer's keys, made-up values) and `model.switchTo` with `requireAvailable` answer as measured; a turn
  resolves the catalog (~508); a scenario's `catalogReady: true` keeps it ready from the start (no suite needs it
  today). The old throw "Model … is not available." for an unknown id is gone: only `scripted-runtime.test.mjs` used
  it. The hand-made fake of `sdk-backend-orders.test.mjs` answers the same way (`fakeSession`'s `catalog`).
- The live smoke test (`sdk-backend-live.test.mjs`, `COPILOT_LIVE_TEST=1`, no model request) sets the model of its
  new session before any turn (the first option that is not `auto`) and pins `catalogReady` false before and true
  after; the recreate sets the carried model again. This answers the model part of A5 of
  `2026-12-04-sdk-turnless-deferred.md` (the carry of a model, live).

Measured (free calls only, CLI 1.0.119, SDK 2.0.1, Copilot Pro, Windows 11 ARM64; `~/.copilot/session-state` held
14 folders before and after every run; every session made was deleted):
- New session: `startupAdmission` `{ catalogReady: false, requiresEnablement: false, claimedEnablement: false }`;
  `getCurrent()` `{}`; `switchTo` with `requireAvailable` `{ status: "cancelled", deferred: false, modelState: {} }`.
- `model.list({})`: 923 ms on a fresh runtime (about 10 ms in the live test, where `client.listModels()` ran
  before); keys `list, modelPriceCategories, quotaSnapshots, resolvedAuthLogin, auto, providers`; 17 entries, `auto`
  first; two lists at once both answered. Then `catalogReady: true`; a known model applied (`status: "applied",
  deferred: false, modelState: { modelId }`, a `message` "Model changed to: …"); an unknown id answered `{ status:
  "cancelled", deferred: false, modelId: <current>, modelState: { modelId: <current> } }`, no message, no event.
- **Resumed in a fresh runtime, before any turn** (sessions named at their create, so stored at the disconnect;
  the runtime stopped and a new one started): one with a model applied before: `startupAdmission` `{ selectedModel,
  catalogReady: false, … }`, `getCurrent()` names the model, `switchTo` with `requireAvailable` to another known
  model `{ status: "cancelled", deferred: false, modelId: <current>, modelState: { modelId: <current> } }`; after
  `model.list` `catalogReady: true` and the switch applied. One without a model: `catalogReady: false`, `switchTo`
  `{ status: "cancelled", deferred: false, modelState: {} }`.
- The live smoke test passes (3.3 s); with the gate removed it fails at the model set with "claude-sonnet-5.5 is not
  available to this session (Copilot cancelled the switch).", the real answer through the new words.

Seeded faults (each undone, run, restored; a script in the session's scratchpad, not kept): 22 of 22 caught. The
backend: no gate in `#switch` (13 tests, and the live test), a promise not shared, `startupAdmission` ignored, a
failed list swallowed, a failed list kept, no wait for the end (caught by the test timeout), `cancelled` not
refused, an unknown method refused, a close in `setContextTier` answered as a refusal, the refusal not thrown, the
list's lost connection not told, the switch's parameters not passed for the words, the tier's refusal words; the
double: no catalog check, a list that resolves nothing, a turn that resolves nothing. Not seedable: the gate in
`#resendPending`: a switch is pending only after `#switch` resolved the catalog of the same handle, so the gate is
always settled there (kept so that every `switchTo` goes through it).

## Review (Opus 5.5, high, 2026-12-04)

No must-fix, no should-fix. Verified by the review: every `switchTo` goes through the gate (the selects, the tier,
the carry, the resend); the promise is shared, and dropped when the list fails; `#untilEnd` covers a close during
the wait; `isUnknownMethod` does not match CAPI failures; the window's refusal lines; the double matches the
measurements; the live smoke test (14 of 14 folders, the list 16 ms). Its seeded faults: 7 of 12 caught; the misses
are covered by the fix round below and listed in D5.

Fixed in a fix round on this branch:
1. **A switch made before the gate undid the one before it.** Model to m-b, then Reasoning Effort to high while
   the list was held, sent `{ modelId: "m-b" }` and then `{ modelId: "m-a", reasoningEffort: "high" }` (both made at
   the ask, from the state before either): the session ended on m-a, and the user's change was silently undone.
   `setContextTier` had the same problem. Now the switches of a handle go one at a time, in the order asked for
   (`#switch` ~852, `#switches` ~163): each goes out once the one before it is answered and the catalog is
   resolved, and its `build()` (setCall / tierCall on `#switchState`) runs then, on the state that answer left. A
   change that is no longer valid then (an effort the new model lacks) is refused and nothing is sent; the resend
   at the idle sends nothing when a switch before it ended the queue. Making the call after the gate alone would
   not do: the waiters resume in the same tick, and the second would be made before the first one's answer.
2. **A `cancelled` answer was read as a snapshot** (`observeResult`, `current = modelState`, in `#switch` and in
   `#resendPending`): its `modelState` names the running model only, so the effort was dropped and `liveTier` set
   to the default window until the next read, and a switch made in that gap (now the next one in the chain) sent
   the default window or no effort. Now a `cancelled` answer changes nothing known; `pending` is handled as before
   (the answer ends the queue). The resend no longer tells a lost connection twice (`#switch` tells it).
3. **Tests** (`sdk-backend-orders.test.mjs`): the final state of the three waiting switches (m-b, effort high, the
   long context window); a switch waits for the answer of an unanswered one; an effort asked for during a model
   change is checked against that model; after a cancelled switch the next one keeps the tier and the effort; the
   refusal reads the options again (the refused branch's `await this.#refresh()`); the resend at the idle answered
   `cancelled` (its notice carries the refusal's words).

Seeded faults of the fix round (each undone, run, restored): 9 of 9 caught. `setConfigOption` making its call at
the ask; `setContextTier` the same; no chain (only the catalog wait); a `cancelled` answer read into `tracked`;
read into `current`; the resend's `why = notAppliedReason(result)` (the reviewer's seed that passed); the refused
branch without its read; the resend's `pending` built on the old queue; the call made in its turn not checked again.

## A. Worth doing first

1. **A session resumed in a fresh runtime after turns is not measured.**
   - Where: `#resolveCatalog()` (~820); design 4.5.
   - Analysis: measured only for sessions without a turn (new, and named at their create then resumed). Whether a
     stored history makes the runtime resolve the catalog at the resume is unknown; the types say only a list or a
     turn does. The backend does not depend on it: `startupAdmission` says whether the list is needed, so either
     answer works. What stays open is the cost: a list (about a second on a cold runtime) before the first switch
     of such a session.
   - Proposal: in the paid turn test (live-smoke A2), after its turn: stop the runtime, resume, read
     `startupAdmission`, then one `switchTo` with `requireAvailable` before any list. Pin the answer in that test.

2. **What else Copilot answers `cancelled` for is not measured.**
   - Where: `outcomeOf` (`sdk-config.mjs` ~340), `cancelledText` (~320).
   - Analysis: measured: an id the session's catalog does not have, and any id before the catalog is resolved.
     Not measured: a model whose policy is not enabled (the select leaves those out, but a policy may change while a
     session is open), a model that needs enablement (`startupAdmission`'s `requiresEnablement`, `modelToEnable`,
     `claimEnablement`), `auto`, a BYOK or alternate-provider session (the types: `model.list` answers an empty list
     there and caches no catalog, so `catalogReady` stays false and every `requireAvailable` switch would be
     cancelled). The words "is not available to this session" fit the measured cases; for the others they may be
     wrong or the switch may need the enablement claim.
   - Also not measured: what Copilot answers **during a turn** for a model it does not have. The double answers
     `cancelled` at once (as when idle). If the runtime defers it instead and drops it at the drain, `pending`
     survives and the resend at the idle shows a notice (right). And a `cancelled` answer during a turn ends
     `pending` (`pendingAfter`) while a switch deferred before it may still be in the runtime's queue: the header
     then shows the live model until that switch's `session.model_change` arrives.
   - Proposal: free calls on a session after its list: `switchTo("auto")`, a model the account lists as disabled if
     there is one; read `requiresEnablement` for each listed model. If enablement shows up, a design decision on
     `claimEnablement` (an interactive host's prompt) before task 4.1. The mid-turn case needs a turn running: in
     the paid turns test (A1), or on a model the plan counts at 0 premium requests if the account has one: one
     deferred switch to a known model, then one to an unknown id, then the drain's events.

3. **The catalog wait has no bound.**
   - Where: `#catalogReady()` (~811), `#switch` (~852).
   - Analysis: `model.list` is a fetch (CAPI). One that never answers holds the select change until the session
     closes; the select shows the chosen value meanwhile and nothing says why. The `switchTo` itself was unbounded
     before this branch too, but it is a local call. Since the fix round the switches go one at a time, so one
     whose answer never comes also holds every later switch of the handle (each rejects at the close).
   - Proposal: bound the list with `configReadMs` (10 s) and refuse with words of its own ("Copilot did not list the
     models of this session in time. Try again."); the dropped promise lets the next switch try again. Bound the
     wait for the switch before it the same way.

4. **A prompt overtakes a switch** (found by the review).
   - Where: `send()` / `prompt()` and the send chain (`sdk-turns.mjs`), `#switch` (~852); the select's change
     handler (`renderer/app.js` ~2781) does not set busy.
   - Analysis: a prompt sent while the catalog check runs goes out before the switch: `send` does not wait for a
     switch in flight. On the double with the list held the order was `user.message`, `assistant.turn_end`,
     `session.model_change` to m-b: the first turn ran on m-a while the header showed m-b, a premium request on the
     model the user had just changed away from. The race existed over one RPC before this branch; now it spans
     three (`startupAdmission`, the list, the switch): about 10 to 20 ms on a warm runtime, about a second on a
     cold one, where a select change followed by a quick Enter is plausible.
   - Proposal: the send chain waits for the handle's switches in flight (`#switches`, bounded as in A3) before it
     sends; or `#catalogReady()` starts when the Model select is first opened (a prefetch on intent, which keeps
     the open free of the list). The first is the fix, the second only narrows the gap.

## B. Window and wording

1. **The refusal's words were not reviewed by the owner and not seen in a window.** "Could not change Model:
   m-b is not available to this session (Copilot cancelled the switch).", the same after "Could not change
   Reasoning Effort:" and "Could not change the context window:", the resend's notice ("The switch to m-b (default)
   asked for during the turn was not applied: …") and the carry's ("Copilot did not set Model to M-B again after the
   restart: …"). They name the model id, not its display name. For an effort or tier change on the current model
   ("Could not change Reasoning Effort: m-a is not available to this session (Copilot cancelled the switch).")
   the sentence reads oddly, though it is what Copilot's answer means; it shows only when the current model is
   missing from the session's catalog (a policy change, a BYOK session: A2). The UI checks on the double (task 3.31, another branch) have no check for it; the double
   answers an unknown id this way, so one can be written (`scripts/ui-check/checks.mjs`, not touched here).
2. **The window's own "not changed" line** (`configNotApplied`, `renderer/commands.js` ~81) still fires for every
   other model switch that is not applied (`confirmation_required`, an unknown status) and still blames the context
   size; right for `confirmation_required`, a guess for anything else. Unchanged on the ACP path.
3. **The list's failure** reads "Copilot could not list the models of this session: Request session.model.list
   failed with message: <why>", with the JSON-RPC layer's prefix in the middle.

## C. Small behaviour

1. **The first switch of a session waits for the list**: about a second on a runtime that has not listed the
   account's models, about 10 ms on one that has (the app's start reads `client.listModels()`, so usually the
   latter). Not prefetched at the open (see above); a prefetch on the first open of the Model select would hide it.
2. **A runtime without `model.list`** (method not found) is logged once per handle and the switch goes out; its
   answer decides (on the measured runtime that would be `cancelled`, refused with the words above).
3. **A BYOK or alternate-provider session** (A2): the handle lists once, `catalogReady` stays false, the handle does
   not ask again, and each switch gets whatever Copilot answers.
4. **The catalog is per handle**: a reopen, a recreate (design 4.6) or a resume asks again, which is right (a new
   session in the runtime) and cheap after the first (`startupAdmission`, a read).
5. **`model.startupAdmission` and `model.list` are `@experimental`** in the SDK types. The live smoke test pins
   `catalogReady` false before the first switch and true after it, so a change of either shows there.

## D. Tests and housekeeping

1. **No fixture of the measured answers.** The repository's SDK fixtures are event recordings made by
   `scripts/sdk-probe/make-fixtures.mjs` from probe runs (`fixtures/sdk/events`, "do not edit by hand"); RPC answers
   are not kept as fixtures. The measured answers are in design 4.5 and this file, the double answers them, and
   `scripted-runtime.test.mjs` ("the session's model catalog: …") pins its shapes. The probe that measured them
   lived in the session's scratchpad. Proposal: a free scenario `model-catalog` in `scripts/sdk-probe` (a new
   session; a named one resumed in a fresh runtime), so a newer CLI can be measured again.
2. **The double's `model.list` values are made up** (`auto.defaultTier: "standard"`, a `providers` entry of kind
   `copilot`, `quotaSnapshots: {}`); only the keys are measured. Its `list` entries are its `models.list` entries
   (the real ones also have `provider`). Its catalog is resolved when a turn starts (the types say a turn resolves
   it; when exactly is not measured), and a resume in the same runtime process starts without one (measured only
   for a fresh runtime).
3. **The paid live turns test** (`2026-12-04` owner's opt-in) failed at its model set before this branch; it was not
   run here (no model requests). Run it once on this branch.
4. Test runs on this branch: the touched files 180 tests, 177 pass, 3 skipped (the live test without
   `COPILOT_LIVE_TEST`, two POSIX-only tests); the live test passes with `COPILOT_LIVE_TEST=1`; the whole unit suite
   2121 tests, 2094 pass, 20 skipped, 7 fail: the known symlink EPERM failures of this machine (no symlink right).
   After the fix round: the touched files (`sdk-backend-orders`, `-config`, `sdk-backend`, `-live`,
   `scripted-runtime`, `sdk-config`, `sdk-options`) 224 tests, 221 pass, 3 skipped; the whole unit suite 2125
   tests, 2098 pass, 20 skipped, 7 fail (the same symlink EPERM failures).
   The live smoke test was not run again: the fix round changes when a switch is made, not which calls go out.
5. **Test gaps the review left open** (no seed catches them): the `#gone` check after the gate in `#switch` (~856;
   reachable only within one tick between the gate and the call); `#lostIf` on a failed `startupAdmission` (~826;
   redundant with the list's, which follows); the gate for the resend at the idle (a switch is pending only after
   `#switch` resolved the catalog of the same handle).
6. **`isUnknownMethod` is written twice**: `sdk-options.mjs` ~98 and `electron/copilot-runtime.mjs` ~44 (the same
   test). The runtime could import the shared one.
