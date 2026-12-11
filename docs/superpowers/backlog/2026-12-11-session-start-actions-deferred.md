# One set of start parameters, and session actions: deferred findings

Branch `feat/session-start-actions`, from `main` (0147248 is the plan commit). Design:
`docs/superpowers/specs/2026-12-11-session-start-actions-design.md`; plan:
`docs/superpowers/plans/2026-12-11-session-start-actions.md`.

What was built:
- The start fields shared by a child's card and the New session dialog (`electron/renderer/start-fields.js`): name,
  folder, context, agent, model, reasoning effort; the dialog's lists from `start:lists` (`electron/start-lists.mjs`,
  main's `catalogFor`); `sessions:new` with every field (`electron/main.mjs` ~817); a child's name and effort from the
  card (`cardStart`, `answerFields`, `resolveEffort`, `modelForEffort` in `electron/delegation.mjs`).
- The relay tools `insert_input`, `close_session`, `set_pinned`, `delete_session` (`src/mcp.mjs`,
  `src/delegation.mjs` `#actionRequests`, `answerAction`, `actionDone`), main's action cards and inserts
  (`electron/main.mjs` `action:answer` ~1419, `action:done` ~1436), the window's action cards and inserted input
  (`electron/renderer/app.js` `actionCard`, `runAction`, `insertInput`; `electron/renderer/action-card.js`).
- Reviews: task reviews on Opus 5.5 (high), final whole-branch review on Fable 5.2 (medium). The final fix wave
  fixed: `insertInput` in recall mode lost the typed draft (and now shows the slash popup); the self-close card did
  not say its open sub-sessions close too, the delete card of a working target did not say it is stopped; a throw
  in `runAction` left the card at "Approving…" with no outcome.

## A. Worth doing first

### A1. A turn can start between the idle wait and a self close or delete

`actionCard` → `answer` (`app.js` ~3103-3118): for the caller itself it awaits `whenIdle()`, then awaits
`reportAction(...)` (a round trip to main and the broker), then runs `runAction`. A queued message, a relay delivery
or your Enter during that await starts a new turn, and the close or delete then stops it (the anti-goal "an action
that stops work the user did not ask to stop"). Proposal: do not await the self report (fire it, then run at once),
or loop `whenIdle()` and re-check `busy` / the queue right before `runAction`.

### A2. An approved self action has no way back

Once approved, a self close or delete waits for idle with no cancel; a paused queue (`whenIdle` waits for an empty
queue, `app.js` ~1524-1533) makes it wait forever; a window reload loses it (the broker keeps the `go` request until
the caller re-attaches, then drops it in `attached` ~744-748 without a word, so the action never runs and is never
reported); `idleWaiters` of a view that closes another way are never resolved. Proposal: a "Cancel" button on the
waiting card that reports `actionDone(false, "Cancelled by the user.")`; resolve or drop the waiters in
`stopKeeper`/`dropView`; on reload main re-sends a `go` request as a card in the "approved, waiting" state, or the
broker tells the caller when it drops one.

### A3. A rejected or refused self close/delete tells the caller nothing

`src/delegation.mjs` `answerAction` (~626, ~633): `#selfEnd(request)` silences the inform for a self close or
delete on every outcome, also on reject and refusal, when the caller stays alive and would want to know. The spec
says "Closing or deleting the caller itself sends no outcome at all" (owner ruling of the final review: kept as
spec'd). Proposal: inform on reject and refusal, stay silent only on done.

### A4. The outcome of an approved action can be lost

Between "go" and `action-done` the request lives only in the broker's memory. An app stream reconnect (Task 6) or a
window reload (Task 7) in that window drops or strands it: the action ran, the caller is never told, and a
`go` request stays until the caller re-attaches. `action-done` answering 404 is treated as harmless by
`reportAction` (`app.js`), which is right, but the caller still learns nothing. Proposal: main keeps the outcome
when the relay call fails and sends it after the next registration (as it re-sends open cards).

### A5. `#actionRequests` is never pruned for a caller that goes away another way

`src/delegation.mjs` `#actionRequests` (~47) has no twin of `#dropLinkRequests` (~68, ~169): a caller forgotten or
deleted by another path (sidebar delete, `forget`) leaves its requests in memory until the broker restarts.
Harmless in size, but a later `answerAction` for it is answered against a gone caller. Proposal: a
`#dropActionRequests(pred)` called where `#dropLinkRequests` is, for `callerKey` and `targetKey`.

### A6. A failed `sessions:new` leaves buffered early events

`app.js` `early` (~5596) buffers events for a session id that has no view yet; `newSession` (~4270) flushes them only
on success. A start that fails after main created the session leaves them in the map for an id that never gets a
view. Proposal: `early.delete(id)` when `api.newSession` rejects (main would have to return the id with the error),
or age the buffer out.

## B. Window and wording

- `start:lists` starts the typed Copilot command when the command field loses focus (its `change` event,
  `app.js` `newSession` ~4305; main `start:lists` ~709), before Start. `electron/README.md` does not say so.
- `electron/README.md` ~137-141: the wording of which tools have which card (`insert_input` has none; close, pin and
  delete have the action card) could be plainer.
- The tool texts say "The target is the caller itself (no name)" (`src/mcp.mjs` ~191, ~206, ~221, ~236); "your own
  session (no name)" reads better.
- A card's name field is marked `required` but an empty name silently falls back to the request's name (cosmetic).
- A child's failure notice names only the card's name, not the name the request asked for.
- Visual check of `.start-fields` against `.perm .fields` (CSS overlap) is still open.

## C. Small behaviour

- `insertInput` in edit mode (`app.js` ~1733) appends to the edit box; your Enter then replaces the earlier message
  and cuts the history after it. Proposal: in edit mode put the text in the draft kept behind the edit, or end the
  edit first.
- `ActionCard.insertText` (`action-card.js` ~27): trailing spaces or tabs are not taken as a separator ("abc " +
  "x" gives "abc  x"); only a trailing line break is.
- The delete card's rows are built once (`actionCard`, `deleteRows`); a card re-sent before the links load (window
  reload) has no rows, so Approve deletes the target only and closes its sub-sessions (the safe default). Rebuild the
  rows on `setLinks`.
- `answerAction` re-validates the target by name, not by key (`src/delegation.mjs` `#actionRefusal`): a rename
  between card and Approve could refuse or retarget.
- `actionDone` with an empty text informs nothing; main's `action:done` (~1436) does not reject an empty or
  non-string text. The window always sends one today.
- A lost insert (no window open for the session) is not logged in main.
- `sessions:new` (`main.mjs` ~830): `tiers.set` runs outside the try, so a write failure does not discard the new
  session. The discarded session's other main rows (prompt, command, tier, pin) stay; an unnamed discarded session is
  deleted twice (check `main.log` noise).
- A named session not registered in time keeps its unsuffixed native name, and the dialog waits up to 10 s
  (known limitation); with the relay off a named session keeps the unsuffixed name and is not discarded.
- `createSession` (`main.mjs` ~758) takes 9 positional params with a trailing `retry` boolean: an options object
  would read better.
- Ctrl+Enter inside the command field starts with the previous lists (no `change` event yet); main validates.
- `catalogFor` (`main.mjs` ~699): no in-flight dedupe (two asks start two CLIs), the `catalogs` map never evicts,
  a failed fetch is not logged to `main.log`.
- `electron/delegation.mjs` `cardStart` ~193: `efforts[value]` reads prototype keys; use `Object.hasOwn`.
- `electron/delegation.mjs` `modelForEffort` ~62: `findModelOption` runs before the `if (model) return model` early
  return; with no model option at all it returns `undefined` (untested).
- Ruling kept: a parent that asks for its own current model id by name does not inherit its effort (`cardStart`
  checks `model === ""`).
- `server.mjs` ~86-88: since `isRelayTool` lists the four app-only tools, the `autoApproveTools` warning no longer
  fires for them, though they approve nothing on the web page.

## D. Tests and housekeeping

- `electron/backend/sdk-backend.mjs` ~1396 `effortsOf` duplicates `#switchState`'s and lacks the `isString` filter
  `sdk-config.mjs` ~132 has. `electron/start-lists.mjs` ~7 copies the `enabled` predicate of `sdk-config.mjs`
  (export it).
- `sdk-backend-config.test.mjs` ~79: the wrap override drops the session spy.
- `electron/delegation.mjs` tests miss "Valid efforts: none." and an asked unlisted model with an inherited, listed
  parent effort → "".
- main's wiring is untested: `parentOptionValue` for `reasoning_effort` and the `modelEfforts` guard (`main.mjs`
  ~1218, ~1238), the `start:lists` IPC and cache glue, the cwd matching of agents (test name drift), the action
  cards' repeat and reload re-send, the `action:answer` 404 path; the events test does not assert the `actions`
  capability.
- No UI check of `sessions:new` with a local model or with the agent field.
- The broker's MCP layer for the new tools is untested (pinned → unpin, the capability gate, the 1..4000 text
  bounds).
- `action-e2e` lacks a "not pinned before Approve" assertion, and its "no card for insert_input" does not count
  `.perm.action`. Not run end to end: `delete_session` through the broker, a broker restart with an open card.
- Source-text tests of the window (Task 8) are brittle.
- `main-sdk-backend.test.mjs` ~724: a weak negative regex.
- Stale comments: `src/delegation.mjs` ~42-46 (`#actionRequests`) and the `attached` doc (~731-734);
  `src/registry.mjs` ~109 "either" → "any" (three kinds of card now).
- `new-session-start-deadline` runs ~20.8 s against a 20 s margin (flaky risk).
- Pre-existing UI failures on `main` too: `settings-page` (missing "Local models (Ollama)"), `log-keeps-place [all]`.
- Process: Tasks 2 and 4 have no RED evidence in their reports.
- `electron/renderer/app.js` ~3116 (the action card's catch): `${e.message}` prints "undefined" for a thrown value
  that is not an Error (none today). The throw during a self close or delete has no check (same path as the tested
  pin).
- The spec's amended 3.1 line (~226) is wider than the file's wrap width.

## Could not verify

- Real per-model effort lists (locally the account offers only `auto`): corp PC.
- `modelForEffort` picking the first named model when the current value is "" (Default): is it the account's real
  default? Corp PC.
- Local models in the dialog were verified through Task 4's tests only, not in the running app.
- The visual check of `.start-fields` vs `.perm .fields`.
- Windows: nothing of this branch was run there.
