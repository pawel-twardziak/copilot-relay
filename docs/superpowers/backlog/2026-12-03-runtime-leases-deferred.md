# Runtime leases and start checks (tasks 2.1 and 2.2): deferred findings

Branch `feat/runtime-leases`, reviewed 2026-12-03 (Opus 5.5, high) and once more after the fix round. The review
found nothing blocking (the app does not call `acquire` yet, and the quota path is the same line by line) and
these defects of the leases, fixed on the branch:

- an `acquire` from inside an exit listener got the dead entry and failed; the listeners are told last now;
- a client whose connection was lost while its process lived kept handing out leases (every failure of the
  sign-in question counted as "cannot say"). A runtime without the call, or no answer in 10 s, still counts as
  that. For any other failure a ping decides: a client that answers it gives the lease (an error answer is an
  answer, and must not end the other sessions), one that does not is stopped. A lease has `lost()` for a holder
  that finds the client unusable; it does nothing once the lease is given back;
- a lease could be handed out on a process that was already being stopped (during `stopAll`, or by another call's
  deadline); refused now, and a deadline spares a process an `acquire` is about to take;
- a stuck client that sessions hold was never replaced: at an account call's deadline it is now asked once
  (`ping`, 5 s) and stopped when that stalls too. A process that is still starting is left to the start's own
  deadlines;
- a process is stopped once: later callers join the first stop; `stopAll` kills at once a process that another
  caller is still stopping gently (it used to return before that process was gone); a client that finishes
  connecting after its process was given up on is closed;
- no answer to the sign-in question in 10 s is checked with the same ping as an error answer (a stuck CLI used to
  get the lease);
- the error of a failed start carries `detail` (the reason alone) and, for a protocol mismatch, which side is
  behind; `startFailureText` names the remedy for that side;
- smaller: a listener that releases its own lease, the remover of a late listener, three tests that could pass
  with their behaviour broken.

What is open:

## A. Worth doing first

1. **Nothing reads `needsLogin`, `detail` or `protocolSide` yet.** `electron/copilot-runtime.mjs` sets them on its
   errors; the wording lives in main's start failure path (`startFailureText`, `LOGIN_HINT`), which today matches
   the text `copilot login` or ACP's error code.
   - Why it matters: until the SDK backend maps them, a signed-out CLI gives "Copilot ("copilot") is not signed
     in" without the login hint, and a caller that passes `e.message` as the detail prints the command twice.
   - Proposal: task 3.7 (the SDK backend's start): `needsLogin(err)` is `err.needsLogin === true`, and a failed
     start is worded with `startFailureText({ detail: e.detail, protocol: e.protocolMismatch && (e.protocolSide ??
     true), login: e.needsLogin })`. A test for both texts.

2. **The plan's "graceful, stubborn and group-kill cases are covered for the runtime" is met only with a fake
   process.** `electron/test/acp.test.mjs` runs real POSIX processes for those cases; the runtime's tests replace
   `spawn` and `killTree`, so "exit is reported only after the whole group is gone" and "SIGKILL after 3 s" are not
   shown for a real runtime.
   - Proposal: task 2.7, with the scripted runtime of task 2.3: a runtime that ignores SIGTERM, one that leaves a
     child behind, one that exits by itself, each with a lease that must hear the end.

## B. Window and wording

1. `electron/copilot-command.mjs`, `PROTOCOL`: the hints name `copilot update` (a subcommand of CLI 1.0.119, read
   from its help). A Copilot installed through a wrapper, `npx` or a package manager is updated another way; the
   hint does not say so.
2. The quota tooltip's "live query failed: …" shows the app's wording for a protocol mismatch now, not the SDK's
   message. Better, and the one text of the quota path that changed.

## C. Small behaviour

1. `copilot-runtime.mjs`, `signedIn`: what a signed-out CLI really answers to `auth.getStatus` was never run
   (`isAuthenticated: false` and a `statusMessage` are read from the types). Not known: whether a login by token
   in the environment, through `gh`, or an API-key-only setup reports `isAuthenticated: true`. A setup that
   reports `false` although it works would be refused every session.
   - Proposal: a probe scenario (sign out, ask, sign in), and the same question on the company PC, before the
     cut-over.
2. `copilot-runtime.mjs`, the exit handler: on Windows the process is `cmd.exe`; when it exits while `copilot`
   lives, the leases are told and nothing sweeps the tree (POSIX sweeps the group). Today's quota path has the
   same gap.
3. `copilot-runtime.mjs`, `answers` (used by `checkAlive` and by `acquire`): one cheap call with its own 5 s
   bound; a client that answers `ping` and nothing else is not replaced, and gets leases. A client object without
   a `ping` method counts as dead (SDK 2.0.1 has one).
4. `copilot-runtime.mjs`, `withClient`: a call that ran out of time stays pending in the SDK (it has no way to
   cancel a request); on a leased process such calls add up until the process ends.
5. `copilot-runtime.mjs`, `acquire`: the sign-in question is asked on every acquire (one RPC per session open).
   Not cached, so that a login made meanwhile is seen.
6. `copilot-runtime.mjs`, `acquire`: when the sign-in question fails with an error answer, or gets no answer in
   10 s, and the ping passes, the lease is given and the failure is dropped (not logged, not on the lease). An
   error answer that really meant "signed out" then shows only at the first session call, without `needsLogin`.
   Whether CLI 1.0.119 can answer `auth.getStatus` with an error is not known.
   - Proposal: keep the failure on the lease (`lease.authError`) for task 3.7's wording.
7. `copilot-runtime.mjs`, `lost()`: for a lost connection only. A holder that calls it for an answer of the CLI
   (signed out, a refused request) would end every session of the process; the rule is in the comment and has to
   be kept by task 3.16.
8. `copilot-runtime.mjs`, `stopAll`: a stop in progress is cut short by a kill, and `stopAll` waits for the process
   to go; whether a headless CLI that is left behind (a crash of the app) exits by itself when its connection
   closes was not run.

## D. Tests and housekeeping

1. Everything here ran against the test harness only (a fake process, a fake SDK), on Windows. No lease was ever
   taken on a real Copilot process.
2. `electron/test/copilot-runtime.test.mjs`: "told once" is tested through a late listener; that a second
   `ended()` call is ignored has no direct test.
3. The reviewer's probe scenarios (nine sequences against the harness) were not kept; the tests added after the
   review cover the five that failed.
