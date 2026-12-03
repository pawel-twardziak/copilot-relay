# The Copilot SDK as a dependency of the broker (task 6.2): deferred findings

Branch `feat/broker-sdk-dep`: `killTree` in `electron/kill-tree.mjs` (out of `job-runner.mjs`, which reaches
`croner` through `jobs.mjs`), the guard test `electron/test/broker-imports.test.mjs`, the SDK in the root
`package.json` and lock, `npm ci --omit=optional --ignore-scripts` in the app's "Update and restart broker", the
README's install lines and the CI's root install, and two tests in `packaging.test.mjs` (the same SDK version as
the app; no install script and no optional package in the root lock but the SDK's runtime and koffi's binary).

W1 of the broker's design was run on Windows: `npm ci` with the two flags on a clean folder installed 32 MB, no
bundled runtime and no koffi binary, and the SDK loaded from the root started a client on the installed CLI
through `electron/copilot-runtime.mjs` and read the sign-in state. Reviewed 2026-12-03 (Opus 5.5, high): nothing
had to be fixed before the merge; the CI's plain `npm ci`, the plan's and the design's 6.2 items that need a
running runtime, and a guard for the lock were fixed. The runtime in `server.mjs`, `copilotCommand`, the
asynchronous `shutdown`, the protocol-mismatch wording and W6 moved to task 6.3 (all done in
`feat/broker-sdk-agent`; W6 for Windows only, see `2026-12-03-broker-sdk-agent-deferred.md`).

What is open:

## A. Worth doing first

1. **W1 on Linux was not run.** Only Windows (ARM64). The CI now runs the flagged root install on Ubuntu and
   Windows, which covers the install; whether the SDK then starts a client on Linux is shown only by task 6.3's
   tests and the manual run.
2. **Done in `feat/broker-sdk-agent`** (a one-pass scanner, the SDK's dynamic import allowed in
   `copilot-runtime.mjs` only, `src/` walked recursively, `PLANNED` gone; `docs/superpowers/backlog/2026-12-03-broker-sdk-agent-deferred.md`, D3, for the
   one misreading it still has). **The guard test reads imports with regular expressions** (`broker-imports.test.mjs`, `importsOf`,
   `brokerEntries`, `DYNAMIC_ALLOWED`). The review found forms it misses: a string holding `/*` or `//` before an
   import on the same stretch (the comment strip eats it); `import(` with a template literal or a variable;
   `createRequire` and `require()`; `import{x}from"y"` without spaces; a file in a subfolder of `src/`. And it
   fails on an import-like text inside a template literal or after a comment that follows a quote. None of these
   forms is in the files it reaches today. Also, `import("@microsoft/copilot-sdk")` is allowed in every reached
   module, while the design allows it only in `copilot-runtime.mjs` (a second module would load the app's copy).
   - Proposal: a small scanner that skips strings, template literals and comments in one pass; any non-literal
     `import(` fails except a named allowance for `copilot-runtime.mjs`; the SDK allowance tied to that file;
     `src/` walked recursively. `PLANNED` can go once task 6.3's `src/sdk-agent.mjs` imports the backend modules.

## B. Window and wording

1. The README's first install block uses the two flags without saying why; the reason is given only in the
   laptop guide (step 3).
2. The failure text of the install step in `broker-restart.mjs` says the broker "will not start again until this
   step succeeds"; an `npm ci` that fails before it empties `node_modules` (a lock out of sync) leaves a broker
   that still starts.

## C. Small behaviour

1. **Done in `feat/broker-sdk-agent`** (both READMEs name `^20.19.0 || >=22.12.0`). The SDK declares Node
   `^20.19.0 || >=22.12.0`; the README says Node 18+. npm only warns today and nothing loads
   the SDK yet; from task 6.3 a broker started with an older `node` would fail (moved to 6.3).

## D. Tests and housekeeping

1. CI on GitHub: whether a plain `npm ci` honours the root lock's `libc` marks for the `linuxmusl` packages was not
   checked; with the flags the question no longer arises for the root.
2. One whole-suite run of the review had an eighth failure, `scheduler.test.mjs` "abortAllSync kills a job that
   ignores SIGTERM right away" (a fixed 300 ms wait); it passed five times alone and in the next whole run. The
   moved function's body is unchanged.
