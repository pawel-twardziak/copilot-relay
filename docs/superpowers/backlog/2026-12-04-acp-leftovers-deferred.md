# The leftovers of ACP: deferred findings

Branch `chore/acp-leftovers`, on `main` (f9451dd). What went: `acpSessions` of the broker's `GET /health` and the
app's fallback to it (`broker:status`); the SDK handle's `capabilities` flags `nativeHistory`, `commands` and
`steering` (backlog `2026-12-04-sdk-remove-acp-deferred.md` A2); the empty `{ leftover, store }` answer of the
backend's `delete()` and the window's two unreachable problem lines (same backlog, A3). `backend.steering` (read by
`settings:get` as `steerAvailable`) stays: it is the window's contract.

Kept on purpose (not findings): `--acp` and `--stdio` in `APP_FLAGS` (`electron/child-command.mjs`,
`src/child-command.mjs`), the refusal of a delegated child's command; the update vocabulary in ACP's shapes
(`electron/session-updates.mjs`, decision D3 of the migration); the guard tests that name ACP on purpose.

Review: Opus 5.5, high effort. Its three nits are fixed on the branch (a test title and comment in
`sdk-backend.test.mjs`, the one-entry `problems` list of `deleteOne` in `app.js`, the ACP-era comment of
`sessions:delete` in `main.mjs`).

## A. Worth doing first

None.

## B. Window and wording

### B1. A new app beside a broker older than v0.40.0 counts no broker sessions

Analysis: `broker:status` (`electron/main.mjs` ~2094) reads only `health.brokerSessions`, which brokers ship since
v0.40.0 (13cff4b). A broker of v0.39.x or older answers only `acpSessions`, so the app counts 0 and the "Update and
restart broker" question (`electron/renderer/broker-restart.js` ~9) leaves out its warning that the web page's
sessions will end. Nothing else breaks; v0.40.x app with a new broker and a new app with a v0.40.x broker are fine.
The old name was kept for one release, as promised (v0.40.0 and v0.40.1).

Proposal: accept it; if the owner wants, a line in the next release note: "restart a broker older than v0.40.0
before updating it from the app".

## C. Small behaviour

None.

## D. Tests and housekeeping

### D1. `no-acp.test.mjs` does not guard the name `acpSessions`

Analysis: the guard (`electron/test/no-acp.test.mjs`) looks for `--acp` starts, `AcpConnection`, ACP method strings
and the deleted modules. The old `/health` name could come back unnoticed.

Proposal: add `\bacpSessions\b` to the guard's patterns, with a line in its self-test ("the guard catches each kind
of leftover").

## Not verified

- The app and the broker were not run by hand: only `npm test` (2312 pass, 13 opt-in live tests skipped, Windows 11
  ARM64). The live tests that assert the delete answer and the capabilities (`sdk-backend-live.test.mjs`,
  `sdk-backend-live-turns.test.mjs`, `COPILOT_LIVE_TEST=1`) were edited but not run.
- `scripts/ui-check` was not run; its delete checks read only `refused`, `deleted` and `text`.
