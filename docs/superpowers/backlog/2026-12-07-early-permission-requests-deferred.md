# Permission requests before a session opens: deferred findings

Branch `fix/early-permission-requests`, on `main` (6b5718f). Spec
`docs/superpowers/specs/2026-12-07-early-permission-requests-design.md`, plan
`docs/superpowers/plans/2026-12-07-early-permission-requests.md`.

The bug: Copilot CLI 1.0.117 asks to start the `user:copilot-relay` extension (`permission.requested`, kind
`extension-launch`) while it creates or resumes a session in a folder without a stored approval, and answers the
create only after that request is answered. The app's handler said `no-result` and answered from the event, but the
handle holds its events until `start()`, so nobody answered: "Could not start the session: Copilot did not answer
within 60 seconds."

What the branch does, in short:
- `electron/backend/sdk-backend.mjs`, `SdkSession._permissionRequest()` (~391): `{ kind: "reject" }` while the handle
  is not attached (`#session` null), `{ kind: "no-result" }` after it (today's path). `_event` (~377) remembers the
  `requestId` of such a request (not one a hook answered) in `#refused` (~209); `#permission` (~675) gives it a notice
  instead of a card. `handleCalls` (~2351) passes the handler as `onPermission`.
- `electron/backend/sdk-options.mjs`, `sessionOptions({ ..., onPermission })` (~27): `permissions.onRequest` is the
  handle's handler, `noResult` without one.
- `electron/backend/sdk-permissions.mjs`, `earlyRefusalText(request)` (~183): the notice ("Copilot asked to start the
  extension <name> before the session was open. The app refused, because it cannot ask you until the session is
  open."), `null` for the relay's own extension (inactive in the app's sessions, `COPILOT_RELAY_MANAGED=1`).
- The handler and `_event` agree on the attach state because the SDK (2.0.1, `session.js` `_dispatchEvent` →
  `_handleBroadcastEvent` → `_executePermissionAndRespond`) calls the handler synchronously, before `onEvent`, in the
  same dispatch.

Tests: `sdk-backend-orders.test.mjs` (2, the in-process fake: a create; a resume and a recreate, with a request
between the attach and `start()` that keeps its card). Seeded fault after the review: keying both sides on `#holding`
instead of `#session` fails the second test.

Reviewed (Fable 5.2, medium, 2026-12-07): ready to merge, no Critical or Important findings. Fixed after it: the
review's Minor 1 (the attach-to-`start()` window had no test; added to the resume/recreate test).

## A. Worth doing first

1. **The live CLI was not run on this branch.**
   - Where: the whole path; the tests use the in-process fake, whose create returns without waiting for the answer
     (plan, Task 1 "Files"), so they check the answer and the notice, not that the open no longer hangs.
   - Analysis: the spike (a `reject` from the handler opened the session in 267 ms) ran on a create only. A resume
     was not run. The review also could not rule out that the CLI re-sends a pending `permission.requested` while it
     resumes a session that was closed with a card open; such a request is now refused with a notice instead of a
     card.
   - Proposal, in `C:\Users\ptwa\PROJECTS\service-finance-dotnet` (no stored approval): (a) a new session opens at
     once, without the relay notice; (b) an existing session opens; (c) a session closed while a permission card was
     open, then opened again: note whether a notice or a card comes, and record the events as a fixture.

2. **The fix depends on the SDK's dispatch order.**
   - Where: `_permissionRequest` and `_event` both read `#session`; the test helper `ask()` (sdk-backend-orders
     ~3005) copies the SDK's order (handler first, then `onEvent`).
   - Analysis: if an SDK update called the handler after an `await`, or after `onEvent` across the attach, the two
     could disagree: a refused request with a card nobody can answer, or a request answered `no-result` but given a
     notice, which hangs the open again. The tests stay green, because they use the helper, not the SDK.
   - Proposal: on every SDK bump, recheck `session.js` `_dispatchEvent`, `_handleBroadcastEvent` and
     `_executePermissionAndRespond`; or one test that drives the real SDK session class with an early request.

## B. Window and wording

1. **A missing `extensionName` gives a double space**: "to start the extension  before" (`earlyRefusalText`, ~187).
   Proposal: "an extension" when the name is missing.
2. **The notice does not say how to approve the extension.** Proposal, if the owner wants it: "Run `copilot` in this
   folder in a terminal to approve it."
3. **The notice comes on every open** in such a folder: refusals are not stored (spec).
4. **Not seen in a window.** The Electron app was not launched on this branch: the notice's place and text in a new
   and an opened session are unchecked (A1 covers it).

## C. Small behaviour

1. **Other user extensions do not start** in a folder without a stored approval; the user only gets the notice (the
   spec's trade-off). Approving them in a terminal in that folder lifts it.
2. **Only the exact name `user:copilot-relay` is silent**: a copy of the relay under another scope gets a notice.
3. **Requests during the SDK's own calls after the create answered** but before the attach (`client.js` ~2024-2036)
   are refused too: the line is the attach, on both sides.
4. **The notice carries the extension name or the command line as given**, without the control-character stripping
   the card's buttons get (the notice rendering is existing code).

## D. Tests and housekeeping

1. **No test for a handle closed before `start()`** with a refused request (review Minor 2). By reading: `#end` sets
   `#gone` and empties `#held`, so nothing is emitted. Proposal: one assertion that `seen` stays empty after
   `close()`.
2. **`#refused` is not cleared in `#end`**: unreachable after `#gone`, freed with the handle.
3. **Four test files fail at import in this checkout** (`job-runner`, `jobs`, `model-html`, `scheduler`):
   `electron/node_modules` (`marked`, `croner`) is not installed. They import none of the changed modules; the rest
   of `npm test` passes.
4. **Platforms:** the tests ran on Windows 11 x64 only; macOS and Linux were not run.
