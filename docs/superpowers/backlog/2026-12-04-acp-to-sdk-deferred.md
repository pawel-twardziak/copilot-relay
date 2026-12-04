# ACP to SDK migration: everything deferred (task 7.4)

The migration moved every place where the product talked to Copilot through ACP (`copilot --acp --stdio`) to
`@microsoft/copilot-sdk` 2.0.1, pinned exactly. The app and the broker start the installed CLI in headless mode, one
runtime per Copilot command. The ACP code of the app and of the broker is deleted.

- Plan: [`2026-12-02-acp-to-sdk-migration.md`](../plans/2026-12-02-acp-to-sdk-migration.md) (section 3.2: the open
  SDK facts V1 to V17).
- Design: [`2026-12-03-acp-to-sdk-design.md`](../specs/2026-12-03-acp-to-sdk-design.md) (section 9: the answers to
  V1 to V25; section 11: the decisions O1 to O9 made for the owner).
- API notes: [`2026-12-02-sdk-api-notes.md`](../specs/2026-12-02-sdk-api-notes.md). The broker's design:
  [`2026-12-03-broker-sdk-agent-design.md`](../specs/2026-12-03-broker-sdk-agent-design.md).

**State at `eef7d2d`** (`feat/sdk-backend`, 2026-12-04): Phases 0 to 3 except 3.34, all of Phase 4 (4.1 to 4.7),
Phase 6, and tasks 7.1 to 7.3. Open: task 3.34 (the cut-over: a build the owner uses on the company PC, the final
whole-branch review, the merge to `main`, the tag) and task 0.4 (the packaged-app check). Nothing of the migration is
on `main` or in a release. The migration's code ran on one development PC only: Windows 11 on ARM64, Copilot CLI
1.0.119, SDK 2.0.1, a personal Copilot Pro account. The company PC ran only the probe, before the design (2026-11-24
and 2026-11-30, CLI 1.0.117 on the second).

**How to read it.** This file is an index and a triage of the migration's backlog files, not a copy. An entry names
its sources as `short-name id`: `turns C3` is item C3 of `2026-12-03-sdk-turns-deferred.md` (the table below lists
every file). The source has the analysis and the code references. Line numbers here were checked at `eef7d2d` and
carry a "~"; they drift. An entry with several sources is one finding that several backlogs recorded. "(task 4.1)"
marks items of the model switch dialog's backlog. Items a later task fixed are left out of A to D and listed under
"Done since". Records with no action (a merge note, a list of changed tests) are not listed.

| Short name | File | Task |
|---|---|---|
| `probe-migration` | [2026-12-02-sdk-probe-migration-deferred.md](2026-12-02-sdk-probe-migration-deferred.md) | 0.3 |
| `event-fixtures` | [2026-12-03-sdk-event-fixtures-deferred.md](2026-12-03-sdk-event-fixtures-deferred.md) | 0.2 |
| `design` | [2026-12-03-acp-to-sdk-design-deferred.md](2026-12-03-acp-to-sdk-design-deferred.md) | 0.5 |
| `channels` | [2026-12-03-session-updates-channels-deferred.md](2026-12-03-session-updates-channels-deferred.md) | 1.1, 1.2 |
| `seam` | [2026-12-03-acp-backend-seam-deferred.md](2026-12-03-acp-backend-seam-deferred.md) | 1.3a to 1.6 |
| `leases` | [2026-12-03-runtime-leases-deferred.md](2026-12-03-runtime-leases-deferred.md) | 2.1, 2.2 |
| `double` | [2026-12-03-sdk-double-deferred.md](2026-12-03-sdk-double-deferred.md) | 2.3 to 2.7, 1.7 |
| `events` | [2026-12-03-sdk-events-deferred.md](2026-12-03-sdk-events-deferred.md) | 3.1 to 3.6 |
| `turns` | [2026-12-03-sdk-turns-deferred.md](2026-12-03-sdk-turns-deferred.md) | 3.5 |
| `pure-parts` | [2026-12-03-sdk-pure-parts-deferred.md](2026-12-03-sdk-pure-parts-deferred.md) | pure parts of 3.11 to 3.13, 3.20, 3.22 |
| `session` | [2026-12-03-sdk-session-deferred.md](2026-12-03-sdk-session-deferred.md) | 3.7 to 3.11, 3.16, 3.17 |
| `config` | [2026-12-03-sdk-config-deferred.md](2026-12-03-sdk-config-deferred.md) | 3.12 to 3.14, 3.18 to 3.21, 3.29 |
| `commands` | [2026-12-03-sdk-commands-deferred.md](2026-12-03-sdk-commands-deferred.md) | 3.9a, 3.15, 3.30 |
| `history` | [2026-12-03-sdk-history-deferred.md](2026-12-03-sdk-history-deferred.md) | 3.22 to 3.28 |
| `live-smoke` | [2026-12-03-sdk-live-smoke-deferred.md](2026-12-03-sdk-live-smoke-deferred.md) | 3.32 |
| `live-turns` | [2026-12-04-sdk-live-turns-deferred.md](2026-12-04-sdk-live-turns-deferred.md) | 3.11, the paid live test (runs 1 and 2) |
| `turnless` | [2026-12-04-sdk-turnless-deferred.md](2026-12-04-sdk-turnless-deferred.md) | fix: a session before its first turn |
| `model-catalog` | [2026-12-04-sdk-model-catalog-deferred.md](2026-12-04-sdk-model-catalog-deferred.md) | fix: the model catalog before a switch |
| `ui-check-windows` | [2026-12-03-ui-check-windows-deferred.md](2026-12-03-ui-check-windows-deferred.md) | the UI checks on Windows |
| `ui-checks` | [2026-12-04-sdk-ui-checks-deferred.md](2026-12-04-sdk-ui-checks-deferred.md) | 3.31 |
| `remove-acp` | [2026-12-04-sdk-remove-acp-deferred.md](2026-12-04-sdk-remove-acp-deferred.md) | 3.33, with 7.1 and 7.3 |
| `switch-dialog` | [2026-12-04-sdk-model-switch-dialog-deferred.md](2026-12-04-sdk-model-switch-dialog-deferred.md) | 4.1 |
| `switch-notice` | [2026-11-30-model-switch-notice-deferred.md](2026-11-30-model-switch-notice-deferred.md) | before the migration; A1 and D3 updated by 4.1 |
| `context-live` | [2026-12-04-sdk-context-live-deferred.md](2026-12-04-sdk-context-live-deferred.md) | 4.2 |
| `truncate` | [2026-12-04-sdk-truncate-in-place-deferred.md](2026-12-04-sdk-truncate-in-place-deferred.md) | 4.3 |
| `user-input` | [2026-12-04-sdk-user-input-deferred.md](2026-12-04-sdk-user-input-deferred.md) | 4.4 |
| `plan-exit` | [2026-12-04-sdk-plan-exit-deferred.md](2026-12-04-sdk-plan-exit-deferred.md) | 4.5 |
| `reject-feedback` | [2026-12-04-sdk-reject-feedback-deferred.md](2026-12-04-sdk-reject-feedback-deferred.md) | 4.6 |
| `native-queue` | [2026-12-04-sdk-native-queue-deferred.md](2026-12-04-sdk-native-queue-deferred.md) | 4.7, steering |
| `mcp-status` | [2026-12-04-sdk-mcp-status-deferred.md](2026-12-04-sdk-mcp-status-deferred.md) | 4.7, MCP status |
| `setup-in-place` | [2026-12-04-sdk-setup-in-place-deferred.md](2026-12-04-sdk-setup-in-place-deferred.md) | 4.7, setup without a reload |
| `broker-design` | [2026-12-03-broker-sdk-design-deferred.md](2026-12-03-broker-sdk-design-deferred.md) | 6.1 |
| `broker-dep` | [2026-12-03-broker-sdk-dep-deferred.md](2026-12-03-broker-sdk-dep-deferred.md) | 6.2 |
| `broker-agent` | [2026-12-03-broker-sdk-agent-deferred.md](2026-12-03-broker-sdk-agent-deferred.md) | 6.3 to 6.5 |
| `probe-scripts` | [2026-12-04-sdk-probe-scripts-deferred.md](2026-12-04-sdk-probe-scripts-deferred.md) | 7.2 |

## The open SDK facts (plan section 3.2, design section 9)

V1, V3, V4, V5, V11, V12 and V15 are answered. The rest:

| # | State | Here |
|---|---|---|
| V2 | Answered. Not seen: a company skill with its own `mode`. | A2 |
| V6 | Answered by a script on the development PC (an answer after 330 s works). Not seen in the app. | A1 |
| V7 | Answered (`immediate` steers during tool calls). Steering through the app was never measured. | A3 |
| V8 | Answered in part. What an approval does (the mode, the tool's result) and the to-do rows' statuses come from the types. | A3 |
| V9 | The list's speed with hundreds of sessions. | A2 |
| V10 | Answered from the company run (CLI 1.0.117); task 4.1 built the dialog on it. Not run on 1.0.119; a resumed copy switched without asking (FAIL). | A4 |
| V13 | A model without vision was not run (every model of the Pro account has vision). | A2 |
| V14 | Not answered: no MCP server that needs a login was configured. | A1, C11 |
| V16 | Nothing blocks a second holder; the histories diverge. | A1 |
| V17 | Not answered (task 0.4, task 3.34). | A1 |
| V18 | Which `relay` server the runtime keeps when the options and a discovered config both name one. | C11 |
| V19 | An error in the middle of a turn, a turn continued after a rate limit: hand-written events only. | C5 |
| V20 | Replay against live: the thoughts differ (measured only). | C9 |
| V21 | The model of a new session is unknown until its first turn (O9); no source for the usage label. | B3, A2 |
| V22 | A `send()` answered after its `user.message`: not measured. | A3 |
| V23 | An autopilot run was never observed. The keeper does not act in Autopilot (final review F3). | A3, F3 |
| V24 | Does `queue.clear()` or an abort drop a deferred `switchTo`. | A3 |
| V25 | Measured: a read approval covers reads outside the folder. Writes not measured. | A5 |
| V26 | Measured on Windows: the runtime listens on loopback only and refuses a client without the token. Linux and macOS not run. | final review, "Measured, not open" |

## A. Worth doing first

### A1. The cut-over and the packaged app (the owner; tasks 3.34 and 0.4)

- What is open: task 3.34, a build of `feat/sdk-backend` ("Run workflow" of the Desktop app workflow, no tag) used by
  the owner on the company PC; then the final whole-branch review (Fable 5.2, medium effort), the `--no-ff` merge to
  `main`, and the version tag on that merge commit. Task 0.4: in an installed build on Windows and on Linux the quota
  line shows the live source (V17). Neither has run.
- Analysis: only that use shows what the development PC cannot:
  - the SDK inside the packaged Electron app and its runtime resolution inside the asar (V17), and an install without
    the optional runtime package;
  - a message sent into a running turn, against a real turn (the mid-turn send of 3.30; `live-turns` D5);
  - a permission answered after minutes, in the app (V6 was a script);
  - an MCP server that needs a login (V14);
  - the company account and CLI (A2).
- There is no fallback after the merge (plan D2): a blocker found later is fixed forward, or the user goes back to
  the previous release.
- Data loss, for the release notes (V16; `design` D5): close the old release before a session is opened in the new
  one. `checkInUse` sees SDK holders only, so a session the old release holds through ACP opens anyway and the two
  histories diverge (`probe-scripts` A3). The way back (an SDK session loads in the previous release, plan D2) is no
  longer checked since 7.2 removed the probe's scenario (`probe-scripts` A2).
- Proposal: the owner uses the 3.34 build with the checks of A2; the design records V16, V17 and the company CLI
  version; then the review, the merge and the tag.

### A2. The company account and CLI

- Analysis: the company runs a CLI of unknown version under managed settings. A difference there can refuse every
  session, or change what the selects and the popup offer. Open:
  - `auth.getStatus` for the company's login (a token in the environment, `gh`, an enterprise host): a working setup
    that answers `isAuthenticated: false` is refused on every session (`leases` C1; `copilot-runtime.mjs`
    `signedIn`).
  - The CLI version: whether it speaks protocol 4 (the only one SDK 2.0.1 accepts) and repeats `clientTurnId`
    (`turns` A2; D5).
  - Company agents and skills: a display name that differs from the name, own tools, a skill with its own `mode`
    (V2; `design` C6; `probe-migration` A3). Whether the model list has `billing.multiplier` for the usage label
    (`design` A2, V21).
  - The list's speed with hundreds of sessions (V9; `metadataLimit` is the lever).
  - Policies, `managedApprovalRequired`, the model list (`live-turns` D4); MCP servers that need a login
    (`mcp-status` D2); a model without vision (V13).
  - The probe's scenarios for the company PC: `tier-persist`, `attachments-limits`, `list-metadata`,
    `slash-commands`, `tool-shapes`; `--overflow` if its cost is accepted (`probe-migration` A0).
- Proposal: on the company PC, the free live smoke test (`COPILOT_LIVE_TEST=1`), then `node probe.mjs --only
  tier-persist,attachments-limits,list-metadata,slash-commands,tool-shapes --cwd <repo>`, and a look at the auth
  answer of the login in use. Before fixtures from that run are committed: A7.

### A3. Measurements that need premium requests

Each row decides a design point that today rests on the SDK's types or on a guess in the double. The costs are the
sources' estimates.

| # | What to measure | Cost | Decides | Sources |
|---|---|---|---|---|
| 1 | The model switch dialog's paths and the silent switch, on CLI 1.0.119 | a few requests to fill a window, one compaction | A4 | `switch-dialog` A1, A2, R8, C1 (task 4.1) |
| 2 | A write approval for the session and a later write outside the folder; a shell `commands` approval | one or two turns | A5 | `live-turns` A7, A4 |
| 3 | `history.abortManualCompaction` (in `rpc.d.ts`, unused) against a running compaction; whether `history.compact` counts as a premium request (`cache-ttl.mjs --live`) | about two requests and a compaction | A12; the keeper's cost case | `live-turns` A8; `probe-scripts` A1; `switch-dialog` A1 |
| 4 | Steering through the app: what the model sees, the `clientTurnId` echo, a Stop and `queue.clear` on the steering lane, an image sent `immediate` | two or three | the "may not have read" note; the double's lane | `native-queue` A1, C7 |
| 5 | A plan-mode exit: approve `interactive`, approve `exit_only`, Stop while waiting | three | the Mode select after an approval; the cancel answer | `plan-exit` A1, A2, A4; V8 |
| 6 | A question: answered by a choice, by words, Stop while waiting | about three | the cancel answer; the card's owner | `user-input` A1, A2, B3 |
| 7 | Deny with feedback: does the model read it; `forceReject` | one | whether task 4.6 works at all | `reject-feedback` A1 |
| 8 | Turn orders: a `send()` answered after its `user.message` (V22); how long a cut-off `send()` blocks; an autopilot run (V23) | one to three; autopilot spends on its own | the 5 s bound of `cancel()`; `busy` and cards during autopilot | `turns` A3; `design` A5, A6; `events` A2 |
| 9 | Model and tier: the first turn after a pre-turn `setContextTier("long_context")`; a switch from a long window to a model without one; `cancelled` for a disabled policy, an enablement, `auto`, BYOK, an unknown id during a turn; the catalog of a session resumed after turns; a deferred switch and a Stop (V24); the effort a deferred switch carries | one to three, some calls free | whether the fallbacks are needed; the refusal words | `context-live` A1, A4, C4 to C6; `config` A2, D3; `model-catalog` A1, A2; `double` A1; `design` A8; `pure-parts` C12 |
| 10 | What follows a cut: to-do rows, a model change in the cut part, files and `snapshot_rewind`, background agents; the parameters of `metadata.contextInfo` | one or two | what the window follows after a cut (plan, changes record) | `truncate` A2, A3, C9, C10; `live-turns` A6 |
| 11 | What stores a session before its first turn: `/usage`, `/compact`, an agent select, a `session.error` before any message | free except `/compact` | the delete-at-close rule | `turnless` A4 |
| 12 | The quota counters again, minutes after a paid run | free | A9 | `live-turns` A9 |

- Proposal: one opt-in run of the live turns test (`COPILOT_LIVE_TURNS=1`), extended by these steps. It stops
  before a request on a wrong model and counts its requests. The owner approves the count first. Keep the raw events
  as fixtures, pin the double to them (D3), and turn the design's **[types]** marks into **[run]**.

### A4. The model switch dialog on CLI 1.0.119 (task 4.1)

- Where: `sdk-backend.mjs` `confirmModelSwitch`, `#compactSwitch`, `#longContextSwitch`; `sdk-config.mjs`
  `DECISIONS`, `decisionCall`. No run of this code against the real runtime: its facts come from the company PC's
  probe of 2026-11-30 (CLI 1.0.117), whose report stayed on that machine.
- Not run on 1.0.119 (`switch-dialog` A1): the `confirmation_required` answer and when it offers
  `longContextLimit`; the compaction (its time, its premium cost, its events, whether `switchTo` answers only after
  it); the status of the decision's answer; the long context path; the other fields the handle sends with a decision;
  a `send()` and an `abort()` during that compaction. Never seen: a deferred decision (`switch-dialog` R8), a question
  at the drain of a deferred switch (C1).
- The FAIL (`switch-dialog` A2, V10): a copy resumed in a new runtime, with no turn since, switched to a smaller model
  without asking, and the conversation then did not fit. The handle cannot tell this case: it gets `applied`. A
  compaction is a model request that replaces the earlier messages and cannot be undone.
- Proposal: rerun `model-overflow --overflow` on the Pro account with a target that has a long window (both paths,
  a fork for the long one), a `switchTo` with the full parameters, and `runCompactionPreflight: true`. If the silent
  switch remains, the handle compares the conversation's last known size (`readLastContext`) with the target's
  `maxPromptTokens` and asks itself before it sends the switch. Then correct the double (`switch-dialog` D3).

### A5. "Allow for this session" on a read allows every file read

- Where: `electron/backend/sdk-permissions.mjs` `sessionApproval`, `SESSION_NAME` (~34); design section 5, V25.
- Analysis (measured, `live-turns` run 2): a read outside the working folder comes as a `read` tool prompt, and a
  session approval given for a file of the project covers it. From then on the model reads any file the process can
  read (`~/.ssh`, other projects) without a card. The app's guard (no session option for `path` and `url` prompts)
  never applies. ACP's "Allow always" was probably the same (not measured).
- Done: the option is named "Allow all file reads this session" (`e02cc8a`).
- Open: whether a write approval covers writes outside the folder; the shell's `commands` approval and its
  `commandIdentifiers` variant were never run.
- Sources: `live-turns` A7, A4; `design` C13.
- Proposal: an owner decision: keep the honest option, or offer only "Allow once" and "Deny" for reads. Measure
  writes and a shell approval (A3, row 2) before the release; if writes behave like reads, the same decision for
  writes.

### A6. The slash-command popup offers runtime-wide built-ins

- Where: `sdk-backend.mjs` `#showCommands` (~809); design section 4.3.
- Analysis: the popup lists the runtime's 34 built-ins (recorded on CLI 1.0.119). One runtime serves every session
  of a Copilot command, so a built-in that changes the runtime's state reaches the other sessions; under ACP each
  session had its own process. Candidates by name: `allow-all` (`yolo`), `permissions`, `reset-allowed-tools` (the
  permission state, per session or per runtime: unknown); `plugin`, `mcp` (user-wide configuration); `memory`,
  `share`, `remote`. `autopilot` lets the model run on and spend requests. What protects today: a command runs only
  when the owner typed it (O3), never from a relay message.
- Source: `commands` A3.
- Proposal: measure the scope with free calls (`/allow-all` in one session, then read another session's permission
  state). Until then leave the permission and configuration built-ins out of `#showCommands`, or ask before one runs.

### A7. Fixtures made on the company PC can carry company names

- Where: `scripts/sdk-probe/make-fixtures.mjs` `denyWords`, `homePattern`; `probe.mjs` `--raw-events`.
- Analysis: fixtures are committed. The deny list knows only this machine's names. The organisation, the
  repository, internal host names and folder names outside the home folder stay in tool arguments unless `--deny`
  names them. Also: an Azure DevOps origin gives the owner `_git`, and the organisation is not denied (C7); random
  ids are kept and their link to the account is unknown (C4); `--raw-events` with `--out` outside `results/` is not
  ignored by git (C5); the probe's failed-start error holds 300 characters of the CLI's output, which may name the
  account (`probe-migration` B1).
- Sources: `event-fixtures` A2, C4, C5, C7; `probe-migration` B1.
- Proposal: on the company PC, run the probe with `--cwd` on a throw-away clone in a neutral folder, pass `--deny`,
  and read the diff before any commit. Add a `--deny-file` kept outside the repository.

### A8. No Electron fuses in the packaged app (low severity, cheap)

- Where: the packaging configuration of `electron/package.json`; `main.mjs` (`COPILOT_RELAY_SDK_MODULE`, ignored when
  `app.isPackaged`).
- Analysis: no fuse is set, so `ELECTRON_RUN_AS_NODE` and `NODE_OPTIONS` load code into the shipped app. That needs
  control of the user's environment. It matters where the app is trusted more than the user's shell: a signed app,
  an allow-list on a company PC. The guard against the test's SDK module rests on `app.isPackaged`, which follows the
  executable's name.
- Source: `double` D7.
- Proposal: set the fuses at packaging (run as Node off, `NODE_OPTIONS` off, the inspect arguments off), and let the
  packaging test read them.

### A9. The quota line does not see token-priced spending

- Where: `electron/usage.mjs` `pickPool` (`tokenBased`, read nowhere else); the header's quota line.
- Analysis (measured, `live-turns` run 2): 11 model calls ("cost 11" in `assistant.usage`, on
  `claude-haiku-5.5`) left every `account.getQuota` counter at +0, and the window said "used +0". Either the counters
  lag, or such models do not count in `usedRequests`. A user who reads the line takes paid turns for free turns. The
  unit of `cost` is not known (the probe saw 15 per call on `claude-opus-5.5`).
- Sources: `live-turns` A9, C4.
- Proposal: read the quota again minutes after a paid run (free; A3, row 12). If it stays at +0, the meter shows
  spending from `assistant.usage` (`cost`, tokens) and says that the quota does not count it.

### A10. A prompt sent right after a model change runs on the old model

- Where: the send chain (`SdkSession` `#link`, `sdk-turns.mjs`), `#switch`, `#switches`, `#catalogReady` (~1204);
  the Model select's handler in `renderer/app.js` does not set busy.
- Analysis: `send` does not wait for a switch in flight. On the double the first turn ran on the old model while the
  header showed the new one: a premium request on the model the user had just left. The window is three RPCs
  (`startupAdmission`, `model.list`, `switchTo`): 10 to 20 ms on a warm runtime, about a second on a cold one. Since
  4.1 the chain waits for a compaction, not for a switch. The catalog wait has no bound either: a `model.list` that
  never answers holds every later switch until the close (`model-catalog` A3).
- Sources: `model-catalog` A4, A3.
- Proposal: the send chain waits for the handle's switches in flight, bounded by `configReadMs` (10 s), with words
  of its own ("Copilot did not list the models of this session in time. Try again."). A prefetch of the catalog when
  the Model select opens only narrows the gap.

### A11. The keeper pings after another client's turn

- Where: `main.mjs` `attach`, `handle.on("busy")`, `keeperFacts`.
- Analysis: the SDK shows the turns of another client, such as a terminal on the same session. When such a turn
  ends, the keeper starts a new pause and may ping later. The app then spends keep-alive requests, with no click, on a
  session someone else uses. Under ACP those turns were invisible.
- Source: `config` A4.
- Proposal (an owner decision): no new pause after a turn the app did not start while `checkInUse` reports another
  client.

### A12. A Stop during a compaction stops nothing

- Where: `sdk-backend.mjs` `compact()`, `cancel()`, `#compactSwitch`, `#compacting`; `main.mjs`
  `sessions:confirmModelSwitch`, `busyText` (~1649); the keeper (design section 4.4).
- Analysis: `abort()` does not stop `history.compact` (measured, `live-turns` run 2: it finished 5.4 s after the
  Stop).
  - The keeper's compaction: the window's Stop promises what it cannot do, and a message sent meanwhile waits.
  - The compaction of a model switch (task 4.1): a Stop ends the window's wait and shows the session idle, while the
    handle stays busy until Copilot answers; a message then waits in the send chain without a word. Main never sees
    that compaction end: the keeper stays idle until the next turn, the meter is not read again, `broker:status`
    leaves it out, and a delete may run during it (`switch-dialog` R6).
  - `#refuseCut` waits neither for a keeper compaction nor for a `commands.invoke` (`history`, re-review 1). A delete
    during a keeper compaction was never run (`history` D3).
  - Done in 4.1's last round: main's own refusals say "Wait until Copilot finishes compacting the conversation."
    (`busyText`).
  - `history.abortManualCompaction` exists in the SDK's `rpc.d.ts`; it is not used and was not measured.
- Sources: `live-turns` A8; `switch-dialog` A3, R6 (task 4.1); `commands` A2; `history` re-review 1, D3;
  `ui-checks` C3.
- Proposal: one "compacting" state for both compactions. The handle emits `busy` with a kind `compaction` at the
  start and at the end; at the end main replans the keeper and reads the meter; `broker:status` and a delete count it
  as work. The window shows "Copilot is compacting the conversation", and its Stop says that a compaction cannot be
  stopped, unless A3 (row 3) shows that `history.abortManualCompaction` stops one. `#refuseCut` waits for both. Design
  section 4.4 says so.

### A13. A relay message Copilot never read is acknowledged as delivered

- Where: `renderer/app.js` `runPrompt`, `delivery?.returned()` for `"unread"` (~3787).
- Analysis: a relay item sent during a turn by the app's queue (3.30), then taken out of Copilot's queue by a Stop's
  `queue.clear`, is consumed, and its sender is told it was delivered. Copilot never read it, so the message is lost
  for both sides.
- Source: `native-queue` C9.
- Proposal: for `"unread"`, put the item back at the head of the app's queue (paused, as the Stop pauses it), or
  acknowledge it as not delivered if the relay has such an answer.

### A14. Edit and Delete find the message to cut by inclusion

- Where: `electron/backend/history-cut.mjs` `userIndex` (~61).
- Analysis: a cut rewrites Copilot's stored history (`history.truncate` rewrites `events.jsonl`, measured in
  `live-turns` run 2); it cannot be undone. At the bubble's ordinal, the stored message is taken when its text
  contains the bubble's. Any drift between what the window shows and what Copilot stored cuts another message instead
  of refusing.
- Source: `native-queue` C8.
- Proposal: at the ordinal, require equality after `normalize`; keep inclusion only for the "only match" search.
  First check which bubbles' `_matchText` differs from the stored text (notes, the reply fallback's wrapper, a relay
  message's folder line, attachments), so that none of them is refused.

### A15. A broker restart may leave the relay's tools failed in every open session

- Where: `main.mjs` `restarter` (~2075); `reloadMcp` runs only from `sessions:mcpReload`.
- Analysis: after "Update and restart broker", each session's MCP client to `relay` may stay failed, reconnect, or
  report `needs_reconnect`; nobody looked. If it stays failed, the relay's tools are gone until the user presses
  Reload in each session. Measured only: a failed relay connects at `mcp.reload()` once its port listens again.
- Source: `mcp-status` A2.
- Proposal: a free look (list, restart the stub, list again). If it stays failed, main calls `reloadMcp()` on the
  open sessions whose relay is failed, after a restart that went well.

## B. Window and wording

1. **Errors that pass Copilot's or the SDK's words through.**
   - `session` B1: "Copilot process exited (null)." for an end without a code (`renderer/app.js` `goDead`).
   - `session` B2: "Connection is disposed." for a connection lost during a turn; `switch-dialog` C3: two lines when
     the runtime ends during a compaction (task 4.1).
   - `ui-checks` B5: the prefix "Request session.resume failed with message:"; `model-catalog` B3: the JSON-RPC
     prefix of a failed list; `ui-checks` B6: a failed start's words come from the runtime module.
   - `turnless` B4: a delete that hangs at a close makes the next open fail with the generic start-timeout text.
   - `mcp-status` B2: long technical MCP errors; a short sentence by `errorClassification`.
   - `context-live` B2: the new refusal lines carry Copilot's raw words.
2. **The new texts need one wording pass.**
   - Turns and commands: `turns` B1 ("Copilot did not run this message."), B2 (the missing-echo notice is written for
     a log); `commands` B1 (`set-model` gives the terminal-only notice) to B4; `design` B1 ("/x: done."), B3 (the
     held-elsewhere notice), B5 (info lines).
   - Steering: `native-queue` B3, B4 (the notice blames a Stop when another client cleared the queue), B6 (no note
     for an unread mid-turn send of 3.30).
   - Header and model: `config` B2 (tier kept, raw tier id, `LIVE_TIER_LOST`, model unknown, empty name);
     `model-catalog` B1 (refusals name the id, not the model); `switch-dialog` B2 (no line for a cancel), B4 (a notice
     names the id) (task 4.1); `leases` B2 (the quota tooltip).
   - Cards and dialogs: `plan-exit` B1; `user-input` B2; `reject-feedback` B1 (the owner may prefer another word than
     "Deny"); `setup-in-place` B1 to B4; `truncate` B1, B3, B5; `mcp-status` B3; `turnless` B2 ("again after the
     restart" for a reopen in the same run).
3. **The header's selects.**
   - `design` B8, `pure-parts` B2: the labels "200k" and "1M" against the measured 872k, 936k and 272k
     (`context-tier.mjs` `LABEL`).
   - `context-live` B3: the Settings hint "next time their Copilot starts" is wrong on the SDK path
     (`renderer/index.html` ~60).
   - `remove-acp` B4, C1: the Context select's restart text, shown only for a session with no open handle
     (`context-tier.mjs` `contextOption`); drop it with the `liveContextTier` flag if nothing else calls it.
   - `design` A1, B2 (O9): "Default" until the first turn names the model. `pure-parts` B1, `design` B7: no tooltips.
   - Two quick picks: the select flickers, and the second gets a false "Model was not changed" (`model-catalog` B4;
     `switch-dialog` C8, task 4.1). `configNotApplied` stays for an unknown status and blames the context size for it
     (`model-catalog` B2, `switch-dialog` D4); its "Model is still X" line during a turn can go stale
     (`switch-notice` B1).
   - `switch-dialog` B3 (the hint says nothing of the long window's price), B5 (Cancel has the focus) (task 4.1).
   - `config` B5, `history` C3: a delegated child's "Unknown model" or "Unknown agent" lists `""`
     (`delegation.mjs` `resolveConfig`).
4. **Cards.**
   - Plan exit: `plan-exit` B2 (the summary shows Markdown signs), B3 (images stay placeholders), B4 (no plain
     "Approve"), B5 (the recommended action is not first; Enter does nothing), review R1 (web images only as chips).
   - Questions and feedback: `user-input` B1 (no Skip), B4 (plain text), B5 and `reject-feedback` B3 (one-line
     boxes).
   - `plan-exit` B7, `user-input` B6: a switch to a session with an open card focuses the composer.
   - `pure-parts` B4: the sandbox-bypass fields are not shown on the permission card.
   - `broker-agent` B2: the web page card's Cancel is a second Deny.
5. **The transcript and the replay.**
   - `ui-checks` B2, `design` B4: tool titles from the app's table, not Copilot's. `ui-checks` B3, `config` B3: after
     a replay the plan shows after the last turn. `ui-checks` B4: a refused resume shows no history (read-only
     `readPersistedEvents` would).
   - `events` B1 (no cancellation line for another client's interrupt), B2 (text a Stop cut is missing from the
     replay), B4 (a deleted file's diff), B5 (a file deleted by a shell command), B6 (`plan.md` as an edit card), B7
     (never `in_progress`), B8 (a blank line after Claude's reasoning).
   - `native-queue` B5: copy and export drop the steering note. `live-turns` B2: the text of `/usage` and `/context`
     was not read for terminal codes and width.
   - `history` B3: the delete confirm warns about the terminal CLI (could use `checkInUse`); B4: a fork's name follows
     `entry.title`.
   - `truncate` B2, `history` A3, B2: a cut of a session that is not open is refused; keep that, or cut through a
     short resume. `truncate` B4: a running sub-agent refuses the cut only after the confirm.
6. **The steering setting and the MCP list.** `native-queue` B2: the option bypasses "My messages while busy", and
   its hint does not say so. `mcp-status` B4: no arrow keys in the popover; no tool count without `tools_loaded`.
7. **The broker's web page.** `broker-agent` B3 to B5 (notices in red, the 502 wording, the `autoApproveTools`
   warning on stderr only); `broker-design` B1 to B5; `broker-dep` B1 (README flags unexplained), B2 ("will not start
   again" is untrue, `broker-restart.mjs`).

## C. Small behaviour

1. **Decisions on their defaults.** The design's O1 to O9 (section 11) stand as written. Also: the broker spec's B1
   to B8 (`broker-design` A4); an opened session starts no MCP server until its first prompt, so a relay failure shows
   only then (`mcp-status` A1). The money decision of A11 is in A.
2. **Cards that outlive or miss their request.**
   - Lost on a window reload: plan exit, questions and permission cards. The turn waiting on one is not stoppable:
     the view is idle (`configOptions: null`), Stop is disabled and no card is shown; only typing a message interrupts
     it. `broker:status` reports `working: 1` and the keeper sees the session busy meanwhile. The same as before the
     migration (`plan-exit` A3, `user-input` A3; `main.mjs` `resumeSession`, the already-open branch; wording
     corrected by the final review).
   - `session` A2: a permission completed elsewhere keeps its card (`permission.completed` only deletes the entry).
   - No owner when the live request comes before its event (`plan-exit` B6, `user-input` B3; the held case is fixed).
   - A request dropped without `completed` keeps the keeper busy (`plan-exit` C3, `user-input` C3). Up to 32 orphan
     events in `#asked`, and a reused `requestId` (`plan-exit` C4, C7; `user-input` C4, C5).
   - The cancel answers, to decide after A3: `plan-exit` A2 (a dismissal answers `approved: false`), `user-input` A2,
     C1, C6. The Mode select may stay on Plan after an approval (`plan-exit` A4); an extra config read per approval
     (C1).
   - The keeper's refusal comes before the keeper's Stop (`plan-exit` C2, `user-input` C2).
   - Not sent: `decisionContext` (`plan-exit` C5, `user-input` C8), an approval's feedback (`plan-exit` C6),
     `approvedInteractively` (`pure-parts` C1, `design` C16).
   - The feedback field: `reject-feedback` C1 (Back drops the text), C2 (a late answer overwrites the dismissal line),
     C3 (the text is not replayed). `setup-in-place` C6: a sub-agent's card is dismissed at a move.
3. **Opens and closes that race.** `ui-checks` A1, `turnless` C6: two opens of one session (the second replaces the
   first, whose lease stays until quit). `ui-checks` A2, C5: a close skipped for an open under way is never made up;
   the dropped session object is never disconnected. `ui-checks` C4: the user's retry covers only the open path.
   `setup-in-place` C2, review R1: a window reload during an in-place open or a Setup save. `turnless` C4, re-review 1
   (`deleteDiscarded` is not in the `deleting` set). `history` A2: a fork can race a delete or truncate of a source
   that is not open. `session` C8: a timed-out list or create does not count as a lost connection.
4. **Sessions before their first turn.** `turnless` A1, A2: a session closed before its first turn in an earlier run
   (crash, kill, a delete that timed out) cannot be opened ("Session not found"). A3: main's per-session rows stay
   after such a session closes for good. B3: a failed delete at the close is only a log line. C1 to C3: quit and
   recreate wait for a hanging delete. C7: `delete()` forgets the id before the runtime answers. `live-smoke` C1,
   `history` A4: a refused delete counts as done and the leftover folder is not reported.
5. **Turn rules.** `turns` C1 to C9 (C4, a steering message while nothing runs, is reachable since the steering
   option). `design` A3 (three turn shapes never seen; V19), A7 and `commands` C2 to C5 (a mid-turn send at the turn's
   end shows the second prompt cancelled; a Stop during an interrupt; `allowDuringAgentExecution` unused), C7, C8
   (abort against background agents and shells), D9. `events` A2: an end after the state was cleared leaves its card
   pending. `commands` C6 to C8, D10 (a Stop over an invoke never finalises its `reservationToken`). `design` D8: an
   unanswered `auto_mode_switch.requested` would hang a turn; the types enable that request only with
   `interaction.onAutoModeSwitchRequest`, which `sessionOptions` does not register, so it probably never comes (not
   run).
6. **Steering (Copilot's own queue, off by default).** `native-queue` A2 (a message the backend settled as unread
   that the runtime then takes shows as another client's turn), C1 to C7, C10, C11.
7. **Model and tier switches.** `model-catalog` C1 (the first switch waits about a second for the list on a cold
   runtime), C2, C3 (BYOK), C4, C6, C7. `config` A3 (a queued switch whose tier is dropped gives no notice), C3, C7.
   `context-live` A5 (no time bound on `options.update` and `switchTo`; partly fixed in `ab21ddc`), C1, C2.
   `pure-parts` C9 to C11, C13. `design` C10 to C12, C14, C15. `switch-dialog` C2, C4, C5, C7, R9 (the dialog can open
   over another session's view and does not name it) (task 4.1). `setup-in-place` C1: a context-tier restart still
   rebuilds the view.
8. **History cut and fork.** `truncate` C2, C5 to C8 (C5 = `history` C8: a prompt sent during `history.truncate`
   runs on the cut session). `history` C2, C6 (a timeout ends the wait, not the work), re-review 2. `pure-parts` A3 (the
   stored order around a skill, no fixture), C4 to C8. `remove-acp` C4: the reload after a truncate stays as a
   fallback.
9. **Translator and replay.** `events` A3 (`history.mjs` counts sub-agent and injected user messages), C1 to C7.
   `design` C2 to C5, C9 (V20). `remove-acp` B11 (the edit waits for a quiet replay; `usage_update` after a resume).
   `channels` C1: main passes update kinds outside the contract.
10. **State, setup and keeper.** `config` C2 (the plan of a replay is swallowed when the history ends with a keeper
    ping), C5 (`cacheExpiresAt` unused), C8 (Copilot's own title is lost), C9 to C11. `session` C5 to C7.
    `setup-in-place` C3 to C5, C7, C8, review R3 (the meter is not kept as design 4.5 says). `truncate` C4.
    `switch-dialog` C6 (the keeper after a compaction for a switch), re-review RR5 (a delete with only a model question
    open runs a cancel first) (task 4.1). `remove-acp` C2, C7 (the `.deleted-*` folders of the last ACP release are
    never removed). `double`, task 1.7 item 3: `broker:status` `working` ignores `handle.busy`.
11. **MCP.** `mcp-status` A3 (V14: "needs sign-in" without a sign-in; `session.mcp.oauth.login` exists in
    `rpc.d.ts`, unused), C1 to C5, C7 to C10. `pure-parts` C2 (`isRelayRequest` reads `mcpServerName`), C3 and
    `design` C17 (a user's global MCP server named `relay` passes the relay rule; accepted). V18. `session` C3.
12. **Runtime and processes.** `leases` C2 (on Windows the exit of `cmd.exe` leaves the `copilot` tree), C3 to C8
    (C6: an auth failure is dropped when the ping passes; C8: an orphan CLI after a crash). `double` D5: no deadline
    covers the SDK's import. `ui-check-windows` C1 (Windows cannot tell "not found" from "stopped"), C2, C5, D8 (an
    hour off in the repeated DST hour may let `close()` kill the user's broker; a kill seconds after the lookup).
    `ui-checks` C2 (one runtime per command: its kill ends all its
    sessions; by design). `seam` C2: a throw in `relayPrepare` leaves the process running (not rechecked on the SDK
    path).
13. **Delegated children and the broker's own sessions.** `setup-in-place` A3: a delegation request dropped at a Setup
    restart or an exit; the parent model is never told. `truncate` C3, C11 (Approve still starting a child when the
    cut removes its card), C12. `turnless` C5, C9 (the broker's sessions closed before a turn keep their folder).
    `broker-agent` A2 (a runtime that outlives the broker: Linux, macOS, a hard kill), A4, C1 to C13. `broker-design`
    A3 (a prompt the agent let go of may still run), C1 to C4, C6 to C10. `reject-feedback` C4: the broker keeps a
    plain reject.
14. **Model-written HTML and images.** `plan-exit` review R3, R5 (a huge image bloats the renderer; an 8 MB data URL
    makes `marked` throw, and `md()` has no catch), R6 (`images:load` on a click reads a mapped network drive).
    Accepted: R2 (the attributes and tags kept as harmless), R4 (console noise while sanitizing).
15. **Candidates not built** (task 4.7's list, design section 10): a task linked to its sub-agent by
    `subagent.started`; work the app did not start (background shells, notifications); the automatic model switch
    after a rate limit (see C5 on `design` D8); an MCP sign-in (C11).

## D. Tests and housekeeping

1. **UI checks to add, now that the checks run on the double (3.31).** Steering (`native-queue` A3, B1); the plan
   card (`plan-exit` D1); the question card (`user-input` D1); the feedback field (`reject-feedback` A2, B2); the MCP
   chip and list (`mcp-status` D1, B1); the cut in place (`truncate` A1); Setup in place (`setup-in-place` A2,
   review R2); a new session's live tier switch (`context-live` A3, B1); the turnless paths (`turnless` B1); the
   dialog's look, a view that dies under it, a window reload (`switch-dialog` B1, re-review RR1; task 4.1); the image
   notice (`remove-acp` B12: every scripted model declares vision); the switch and rename checks of `config` A1.
2. **Window code tested as text only.** `native-queue` D1, C12, D4, D5; `plan-exit` D2; `reject-feedback` D1, C6;
   `user-input` D2; `setup-in-place` D1; `truncate` D2; `history` D2; `config` D4; `mcp-status` D3; `session` D3;
   `commands` D1 to D4, D7, D9; `double`, task 1.7 item 1; `switch-dialog` R10 (task 4.1). Proposal: commit the
   hidden-window harness the plan-exit review used (`plan-exit` D6, `COPILOT_WINDOW_TEST=1`).
3. **The double's guesses, to pin after A3's runs.** `double` A1 (32 "a guess" marks in `scripted-runtime.mjs`), A2,
   A3 (JSON lines, not Content-Length framing), B1, B2, C1 to C4, D4. `native-queue` D2, D3; `plan-exit` D3;
   `user-input` D3; `reject-feedback` D2; `turnless` D2; `ui-checks` D8, D9; `context-live` D2, D3; `config` D1, D7;
   `model-catalog` D2; `truncate` D1; `live-turns` D2; `session` D1; `mcp-status` C6; `switch-dialog` D3 (task 4.1).
4. **Flakes under load.** `ui-checks` D, first item (`panel-collapse`, `forced-scroll`; proposal: `run.mjs` reruns a
   failed check alone at the end); `ui-check-windows` C4 (`comms-fetch-retry`); `switch-dialog` B1 (the long context
   line, 4 in about 40 runs before a fix, cause not found) and re-review item 2 (a read of the double's record during
   its rename fails with EPERM; also `user-input` D5) (task 4.1); `scheduler.test.mjs` "abortAllSync kills a job"
   (`truncate` D4; its fixed 300 ms wait, `broker-dep` D2); the job runner's "timeout kills tree" (`session` D6,
   `config` D5); the late-close pattern in other dialogs (`ui-checks` D10); the live turns test's dependence on the
   model (`live-turns` C1, C2, C5). `schedules-page` is fixed (`e418f32`).
5. **CLI versions never measured.** Every run used CLI 1.0.119 (development PC) or 1.0.117 (company PC, probe only).
   SDK 2.0.1 speaks protocol 4 only (plan D5: CLI 1.0.114 to 1.0.118 by the probe); the CLI it bundles (1.0.114) never
   ran (`design` D2). Per version, unknown: the `clientTurnId` echo (`turns` A2, B2, C5), `model.list` and
   `startupAdmission` (marked `@experimental`; `model-catalog` C2, C5), the MCP load order (`mcp-status` D4), the
   built-in commands. The rollback checks are gone (`probe-scripts` A2, A3). The update hint names only `copilot
   update` (`leases` B1). Proposal: the free live smoke test on each new CLI; a probe scenario `model-catalog`
   (`model-catalog` D1); the company CLI recorded at 3.34.
6. **The live tests and their gaps.** `live-smoke` D1 (a lost connection, `needsLogin`, the agent and Permissions
   selects, a fork), D4 (side effects in `~/.copilot`), D5 (pid reuse; Ctrl+C skips `t.after`). `live-turns` C3, C6
   (the model guard acts after the charge), D1 (copied helpers: a `live-helper.mjs`), D5 (not covered: a mid-turn
   send, a skill's `agent-prompt`, the relay's tools, a fork, a cut through the window, a sub-agent).
   `reject-feedback` D4. `session` D2. `history` D3, D4 (the relay link flow). `commands` A1, D5. `events` A1, D1, D4
   (Gemini and Grok tools). `config` D3. `turnless` A5 (effort, agent and permissions carried to a recreate: double
   only). `context-live` D4. `live-turns` A5 (a compaction on another model escapes the model guard).
   `setup-in-place` A1 (an in-place restart in a window: no progress during a long resume; scroll and meter).
   `remove-acp`, review of 7.1 and 7.3 (the sub-agents and shell commands of a session moved to another command's
   runtime). `history` C7 (prompts the runtime queued when a session closes during a turn).
7. **Leftovers of the cut-over.** `remove-acp` A2: the handle's flags `nativeHistory`, `commands` and `steering`
   (`sdk-backend.mjs` ~495) are read by nothing in main (the backend's own `steering` and the handle's
   `modelConfirmation` are); remove them now that 4.1 is merged. `remove-acp` A3: the delete answer's `leftover` and
   `store` are always empty and the window's text for them is unreachable. `remove-acp` B8, B11 (ACP names in check
   and fixture comments), C3, C5 (the broker's `/health` `acpSessions` kept one release; `--acp` and `--stdio` in
   `APP_FLAGS`), C6, D2, D6. `ui-checks` D6 (the `.scripted-agent.json` ignore entry). `history` C5 (`_command` is
   public). `config` C12. `model-catalog` D6 (`isUnknownMethod` twice). `probe-scripts` B4 (ACP words in two scenario
   titles). `broker-agent` D7 (`acp:` log keys). `truncate` D3 (`cutStart`'s `afterReply` is unused).
8. **The guard tests' limits.** `remove-acp` B10 and its review of 7.1 and 7.3 (the no-ACP guard: block comments,
   strings, computed specifiers, skipped folders). `seam` D3. `channels` D3, D4. `broker-agent` D3, D10 (the import
   scanner). `double` D7 (the text check misses a computed env key). `mcp-status` D5 (`backend-seam.test.mjs` counts
   main's refusals). `remove-acp` D9 (the relay mark is checked as `=== true`; a truthy seed passes).
9. **Mutations and seeded faults no test catches.** `turns` D2, D3; `session` D4; `events` D3; `config` D6;
   `model-catalog` D5; `context-live` D5; `history` D5; `pure-parts` D2; `double` D3, D6; `commands` D8;
   `switch-dialog` D1 (task 4.1).
10. **Probe and fixture scripts.** `probe-scripts` B1 (keeper compactions under the trigger `?`), B2, B3, C1 to C4,
    D1, D2 (three `turn-error` FAILs in the self-test), D3, and its fix-round note (a comment says the catalog fix is
    not merged; it is, `1def35e`). `probe-migration` B2, C1 to C5, D1 to D3. `event-fixtures` A1 (no fixture of a
    failing background sub-agent, of one ending while idle, of a failed turn that goes on), C1 to C3, C6, C8 to C15,
    D1, D3 to D12. `turns` D1 (the fixtures carry a made-up `clientTurnId`). `events` D2. `double` D2 (regenerate
    `rpc-paths.json` after an SDK update). `pure-parts` D1 (request kinds without a fixture), D3; `design` D3, D7,
    D10 (the measurement scripts and logs were not kept).
11. **The plan and the docs.** The plan has no done marks (rows 7.2, T5, 4.7: `probe-scripts` D4,
    `setup-in-place` D3). The plan's "Amendments from the design" is section 10 as of 2026-12-03; the rows the design
    added later (4.2, 4.3, 4.5, the built part of 4.7, 3.33) are not in it (`design` D4). Decisions the
    design does not state (`commands` C1, `config` C1, `history` C1). README statements no run checked
    (`remove-acp` B11: `name.set` in the terminal CLI's list, the 5-minute idle stop, the process group,
    `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` against `instructions.directories`). Stale line numbers in the sources
    (`history` re-review 3, `mcp-status`, `model-catalog`, `turnless`).
12. **The UI-check tooling on Windows.** `ui-check-windows` A1: two checks overwrite the user's real clipboard
    (`header-more-menu`, `header-session-id`); the driver should save the text and restore it. A2, D7 and `ui-checks`
    D7: three POSIX-only checks return early on Windows and print `ok`. B1 to B4 (an off-screen window on a left
    monitor, Alt+Tab, native dialogs not suppressed, `isFocused` always false), B5, D2, D3 (no CI job for the UI
    checks), D5, D8 (the check-mode test's layout rule). `ui-checks` D3, D5.
13. **The broker's tests.** `broker-agent` A1 (no real Copilot ran under the agent), B1 (the web page was never opened
    in a browser: the manual check of task 6.5), D2, D4 to D6, D8, D9. `broker-design` D2, D3. `broker-dep` D1.
14. **Runtime and double tests.** `leases` D1 to D3. `double` D1 (the POSIX tests are skipped on Windows).

## Final review (Fable 5.2, medium, 2026-12-04): backend

Branch `fix/final-review-backend` (from `feat/sdk-backend` `25c0567`) fixed items 1 to 8 of the review's backend
part: an RPC answer is never a lost connection and `lost()` confirms with a ping; Stop bounds `queue.clear()` and
`abort()`; Close ends `start()` of an opened session; a turnless close remembers its id at once; the slash popup leaves
out `every`, `after`, `autopilot`, `allow-all`, `permissions`, `plugin`, `mcp` and `command()` refuses them; the shell
card's session option names its commands; a cut resets the translator's message state; four seeded rules are pinned.
The re-review round (Opus) added: `lost()` resolves whether it stopped the runtime and the broker agent goes on when
it did not (`src/sdk-agent.mjs`); the cut's reset before the truncate request; `reset-allowed-tools`, and only
built-ins refused; no control, bidi or zero-width characters in the shell option's name; two more pinning tests.
What it left:

### A. Worth doing first

1. **The handle main keeps can go deaf when two resumes of one id answer out of order.**
   - Where: `sdk-backend.mjs` `close()`, the `heldElsewhere` branch (~1936: only the lease is given back, the SDK
     session object is left as it is); the SDK's session map, `client.js` (~2266), points an id at the object of the
     last `resumeSession` that answered.
   - Analysis: when the resume main keeps answers before the one it drops, the client hands the id's events to the
     dropped one. Confirmed on the double: the kept handle's prompt stays pending, no error, no event. Related to
     `ui-checks` A1/A2 (an open the window closed while it waited for its resume).
   - Proposal: serialize the opens of one id per client (a second resume waits for the first and its drop), or after
     a dropped open resume the kept one again so that it is the client's last; a test on the double with the resume
     delays of `delayCalls` reversed.
2. **A late `queue.clear()` settles nothing.** `cancel()` now stops waiting for the clear after `cancelWaitMs` and
   sends the abort; a clear that answers later does not call `turns.queueCleared()` (a prompt sent after the Stop may
   wait in the queue by then). The prompts that waited in Copilot's queue at the Stop then settle only by their own
   events (or the close). Proposal: remember which prompts were waiting at the Stop and settle only those on a late
   answer; measure how long a real `queue.clear()` takes on a busy runtime (not run).
   - A late `abort()` has the same shape: the gate opens after `cancelWaitMs` even when the abort has not answered
     (`cancel()`, `sdk-backend.mjs` ~1005). If the Stop's turn is still running then, the next prompt goes out as
     `enqueue` and `#interrupt` sends `interruptMainTurn` on the turn being aborted; when the abort lands late it may
     hit the turn of that prompt instead of the stopped one. Unmeasured; measure it with the late clear (a runtime
     that holds the clear and the abort answers past 5 s), then decide whether the gate should stay shut until the
     abort's turn ended (`abort` event / `session.idle`) rather than for a fixed bound.

### B. Window and wording

1. **The refusal of a built-in names its own name, not the alias typed.** `/yolo` is refused as "/allow-all is not
   available in the app: ..." (`sdk-commands.mjs` `refusedText`, `commandCall` maps the alias to the name main passes
   to `command()`). Proposal, if it confuses: pass the typed word along.
2. **The shell option's name with long identifiers.** Over 60 characters or five identifiers it reads "Allow these
   commands this session" and the card does not say which (`sdk-permissions.mjs` `commandsName`). The window shows
   `name` as given (`electron/renderer/app.js` `permission`, ~2531); no change was needed there. Proposal: a title
   (tooltip) with the whole list, in the window.

### C. Small behaviour

1. **Two disconnects not tracked through `shared.detach`.** `#ended` with `disconnect: true` (~1994) and the
   disconnect in `open()` when the runtime ended while the create or resume was under way (~2256) call `session.disconnect()`
   directly (the late one of `lateFor` goes through `shared.detach`), so a following open of the same id
   on that runtime does not wait for them (`shared.detached`) and can lose its session to the detach [run, design
   4.6]. Found by reading; no test plays it. Proposal: route both through `shared.detach`.
2. **The refused built-ins are CLI 1.0.119's names.** Since the re-review only rows of kind `builtin` are hidden and
   refused (`sdk-commands.mjs` `isBuiltin`; a skill named `goal` or `mcp` runs), and `reset-allowed-tools` was added.
   A later CLI may add runtime-wide built-ins or rename these: the live turns test prints the list on each run, look
   at it after a CLI update (`commands` A3).
3. **Whether the refused built-ins really act runtime-wide was not measured** (`acp-to-sdk` A6). They are left out
   until it is; A6's measurement can bring some back.
4. **`lost()` now pings first.** A client that answers a ping is not stopped even when a session call failed with a
   lost connection's words; if a real runtime ever loses one session's channel while the client still answers, that
   session would stay broken until Close (not seen in any run; the SDK has one connection per client).

### D. Tests and housekeeping

1. **Flaky under load:** `sdk-backend.test.mjs` ~752, "a session before its first turn whose recreate main drops
   while another open of it resumes ..." (delays of 300 and 1000 ms with `delayCalls`): it failed in a full-suite run
   under load in the review, passed here in every run (three full runs). Proposal: hold the resume on a promise the
   test releases instead of a delay.
2. **Not run:** the real runtime for any of the eight fixes (only the double and the free live smoke test, which
   passed, with the count of `~/.copilot/session-state` the same before and after); the late `queue.clear()` on a
   real runtime; the window's look of the new option names (the UI checks pass, none reads the name).
3. **No UI check for the slash popup.** None of `scripts/ui-check/checks.mjs` opens it; the refused built-ins are
   tested in `sdk-commands.test.mjs` and `sdk-backend-commands.test.mjs` only.

## Final review (Fable 5.2, medium, 2026-12-04): app, broker, CI

The final whole-branch review's findings on main, the window, the broker, CI and the docs, after the fix branch
`fix/final-review-app` (from `feat/sdk-backend` `25c0567`). Fixed there, each with a test that fails without it:
the keeper and Autopilot (V23 in part, below), the pins of main's and the broker's rules, the broker without the SDK,
the CI timeout, the README's Phase 4 features, the UI checks `question-card`, `plan-exit-card` and `md-sanitize`, and
the driver's leftover launch folder. What is left:

### A. Worth doing first

#### F1. The cut-over gate: nothing of the migration has run on CI

- Where: `.github/workflows/test.yml` (both jobs: `ubuntu-latest`, `windows-latest`), `.github/workflows/desktop.yml`.
- Analysis: `origin/main` is v0.39.3; local `main` and `feat/sdk-backend` are not pushed, so no commit of the
  migration has run on CI. The POSIX tests are skipped on Windows and were never run (see "Not verified"). Pushing a
  `v*` tag starts the release job, which needs only `build`: a red Test job does not stop a release.
- Proposal: before any tag, push the branch, read both Test jobs to the end (also the new 20-minute bound), and run
  "Desktop app" by "Run workflow" (no tag); install that build (A1, task 0.4).

#### F2. The broker's GUI sessions never ran a real turn

- Where: `server.mjs` `createOwnSession`, `src/sdk-agent.mjs`; `broker-agent` A1 and B1 understate it.
- Analysis: the broker's own sessions ran on the scripted runtime only (`broker-sessions.test.mjs`); no real Copilot
  turn, permission card or relay tool call ran under `SdkAgent`, and the web page was never opened in a browser.
- Proposal: before the tag, the manual run of the broker design's section 7
  (`2026-12-03-broker-sdk-agent-design.md`): a few prompts on the page, a permission answered there, a relay tool
  approved by the config, Stop, a close.

#### F3. The keeper and Autopilot: the guard is built, the run is not seen (V23)

- Where: `main.mjs` `keeperFacts` (`autopilotOn(e.configOptions)` counts as busy), `keeperRun` (`entry.afterKeeper =
  true`), `attach` `handle.on("busy")`, `sessions:prompt` (`entry.afterKeeper = false`); `cache-keeper.mjs`
  `autopilotOn`.
- Fixed: the keeper does not act while the Mode select is on Autopilot, and work Copilot does by itself after a
  keeper turn starts no new pause (no turnStarted, no turnEnded) until a prompt of the window or the relay runs. So
  "ping, autonomous work, ping again" cannot repeat.
- Known limits: (1) an autonomous run that follows a ping is not stopped: its tool calls run (only the keeper's own
  turn stops at a tool call); with the Mode guard a ping in Autopilot does not happen, but a mode the runtime changes
  by itself between the ping's start and its end is not watched. (2) After a keeper turn, any turn the app did not start
  starts no pause until the app prompts again: a turn of another client (a terminal on the same session), and also
  Copilot's own background-completion turns after a ping, in any mode. Fewer pings, never more. (3)
  Leaving Autopilot starts nothing: the next pause comes with the next turn. (4) A Mode changed by Copilot itself
  (a plan approval to Autopilot) is seen through the config options; whether the runtime always sends
  `session.mode_changed` for it is a guess of the double (`plan-exit` A4).
- A11 (the keeper pings after another client's turn) is not fixed by this guard except after a keeper turn: the owner
  decision of A11 stays.
- Not verified: no Autopilot run was observed (V23). The fix has text pins only (`main-sdk-backend.test.mjs` "V23")
  and a unit test of `autopilotOn` (`cache-keeper.test.mjs`): no behavioural test sends a `busy` event after a keeper
  turn, and no UI check runs a keeper ping in Autopilot (the double has no autonomous continuation).

### B. Window and wording

1. **C2's wording was wrong** (corrected in C2 above): after a window reload, a turn waiting on a card the reload lost
   is not stoppable. The view is idle (`resumeSession`'s already-open branch answers `configOptions: null`), Stop is
   disabled, no card is shown; only typing a message interrupts the turn. `broker:status` reports `working: 1`
   meanwhile. The same as before the migration (permission cards under ACP).
2. **The release notes** of the cut-over must carry V16's warning: close the old release before a session is opened
   in the new one (A1).
3. The broker's refusal without the SDK names `npm ci --omit=optional --ignore-scripts` (the app's broker update uses
   the same; the root README's install step says `npm install` with the same flags): one wording for both.

### C. Small behaviour

1. **Slash commands from the relay page** (source `human`) trust the broker's flag that a person typed them:
   `sessions:prompt` runs a `/<name>` of the session's command list for `app` and `human`. The permission and schedule
   built-ins are refused by the backend's own change (wt-fa, same review); the rest of the runtime's commands (a
   skill, `/compact`, `/model`) still run from a message the broker marks `human`. Whoever reaches the broker's page
   can run them.
2. **The broker loads the SDK once, at its start** (`server.mjs` `SDK_MISSING`, a real `import()`): an `npm ci` after
   the start is seen only after a broker restart, which the refusal and the start warning say. A
   `COPILOT_RELAY_SDK_MODULE` that names a missing file, a folder or a module that fails to load is refused with the
   same words (the tests use it); the real package's broken-install case is covered only by the same code path.
3. **The UI-check runtime ends by itself when its launch folder is gone** (`scripted-runtime.mjs`, `SCRIPTED_PID_DIR`
   written without `recursive`): the driver's `close()` is unchanged. A runtime that starts while `close()` runs and
   was not seen by `runtimesOf` exits once it finds the folder gone; one started after the folder check and before its
   own write may still hold a handle for a moment (no folder is made).

- **The runtime under `sh -c` on Linux gets no SIGTERM grace** (`electron/copilot-runtime.mjs`, `begin()` spawns with `shell: true, detached: true`; `terminate()`; the `exit` handler's group sweep). Found by Linux CI after v0.40.0: the test "a runtime that ignores SIGTERM is killed after the grace time" ended in 50 ms. When `/bin/sh` does not exec the command it leads the group; SIGTERM ends the shell and the exit handler sweeps the group with SIGKILL at once, so Copilot is killed without its grace. The test now starts the double with `exec` (it pins the grace path); the app is unchanged. Proposal: during `terminate()` let the sweep wait for the rest of the grace, or start the command with `exec` when it is a simple command. Not run on Linux locally (no Linux here); only CI saw it.

### D. Tests and housekeeping

1. **`packaging.test.mjs` gaps**: `new URL("./search-worker.mjs", import.meta.url)` and
   `createRequire(...)("./renderer/find-text.js")` are not followed into the packaged file list; bare imports are not
   checked against `dependencies`; the renderer's `../node_modules/…` script tags are not checked; no test opens a
   built asar. `koffi` and `@koromix/*` are packaged but unused on the TCP path (about 3 MB).
2. **Flakes under load** (seen while the whole suite ran beside other work): `job-runner.test.mjs` ~112 ("took 2102
   ms" against 1500), "timeout kills the whole tree", and "the relay's failure is a notice once…". Not fixed: bounds
   to widen or a slower path to wait for.
3. **The README has no test**: `electron/README.md`'s new lines (model switch dialog, permission cards and Deny with
   feedback, questions, leaving plan mode, MCP servers, steering, web image chips) were checked against the code by
   reading only.
4. **The new UI checks** run in mode `off` only. `md-sanitize` checks one hostile reply (an `<img>` with `onerror`, a
   `<style>`, a borrowed class, `style`, `id` and `data-path`, a Markdown web image); `model-html.test.mjs` holds the
   lists. `plan-exit-card` reads the Mode select's change after an approval from the double's guess (`plan-exit` A4). `question-card` expects the
   cancel's empty answer (`""`) for the stopped question, as the code does today (`user-input` A2): a decision
   there changes the check. Their "nothing of the stopped turn played" step looks after a fixed 300 ms: a chunk that
   comes later could make it pass falsely.
5. **The new pin tests are brittle by design**: they read main's and the broker's text with exact indentation, and
   `createWindow`'s pin depends on the order of the `webPreferences` keys. A reformat fails them (none can hang: the
   backtracking regex found while seeding was replaced by a text slice).

### Measured, not open

- **The runtime's TCP listener** (V26 in the design's section 9): measured 2026-12-04 on Windows 11 ARM64, CLI
  1.0.119, no session and no model request. `copilot --headless --no-auto-update --port 0` with
  `COPILOT_CONNECTION_TOKEN` refuses an SDK client with no token and with a wrong token (`AUTHENTICATION_FAILED`),
  accepts the right one (`sessions.list` answered), and a TCP connect to the machine's LAN IPv4 address on that port
  gets `ECONNREFUSED` (bound to loopback only). Linux and macOS not run.

## Not verified

- **Platforms.** Everything ran on Windows 11 on ARM64. Not run: Windows on x64, 100 % scaling, several monitors
  (`ui-check-windows` D6); Linux and macOS, so neither the POSIX tests, nor the UI checks after the driver's move
  (`ui-check-windows` D1, `ui-checks` D1), nor the broker's client start on Linux (`broker-dep` A1), nor a real
  SIGINT (`probe-scripts`). CI runs on Ubuntu, but nobody read its results for the POSIX tests (`leases` A2,
  `broker-agent` A2).
- **The packaged app** was never built and run (V17; `remove-acp` D7; `ui-checks` D1: it ignores
  `COPILOT_RELAY_SDK_MODULE`, so the checks cannot run there).
- **The real runtime in a window.** The UI checks run on the double; nobody used the app on the real runtime yet
  (`session` A1, `events` A1, `history` A1, `live-turns` B1). That is the owner's use of A1.
- **The opt-in live tests.** `sdk-backend-live.test.mjs` (`COPILOT_LIVE_TEST=1`, free) passed after 3.33 and on 4.1's
  branch. `sdk-backend-live-turns.test.mjs` (`COPILOT_LIVE_TURNS=1`, five requests on `claude-haiku-5.5`) ran twice
  (run 2: 17 of 17, merged in `31305e6`); it has not run since 4.5, steering, the MCP status, 3.33 and 4.1 were
  merged. `cache-ttl.mjs --live` never ran (`probe-scripts` A1).
- **The company PC.** Its CLI version is not known. Nothing ran there since the probe of 2026-11-30 (A2).
- **Manual checks still open.** The broker's web page in a browser (`broker-agent` B1); Alt+Tab and Task View
  (`ui-check-windows` B2); the window after the `md()` change (`plan-exit`, not verified); every card and chip of
  Phase 4 in a real window (D1).
- **What reviewers could not check** is listed at the end of each source; the largest: the double's guesses (D3),
  the orders V22 and V23, and the company account.

## Done since

Left out of A to D: a later task fixed them, or they became moot.

- `switch-dialog` (task 4.1): R1 to R5 and R7 (its review), RR1 (a window reload's question), RR2 (`busyText`: the
  compaction's words in main's refusals), RR3 (tests for the re-review's seeds S11, S14, S15 and S16, and the kept
  tier of a long context switch), RR4.
- `switch-notice`: A1 (the dialog of 4.1 on the SDK path), D3 (replaced by the check `model-switch-dialog`), D4
  (`e418f32`). D1 and D2 are moot: ACP's refusal path is deleted, and a switch during a turn is deferred (measured for
  the design).
- `remove-acp`: A1, B1 to B3, B5, B6, D4, D5 (task 7.1, `c25b5f5`); D1 (task 7.3, `98ecb04`).
- `seam`: A1 (the app ran in the UI checks) and every item on the ACP backend (A2, C1, C3 to C6, D1, D2, D4, D6, D8,
  D9): deleted in 3.33 (`d2e5855`). `turnless` C8, `setup-in-place` C9, `reject-feedback` C5, `events` B3,
  `pure-parts` B3, `design` D6, `context-live` B5: moot for the same reason.
- `live-smoke`: A1 (`feat/sdk-turnless`, `feat/sdk-context-live`), A2 (session approvals verified in `live-turns`
  run 2), B1 (the same-run reopen; the rest is `turnless` A1), B2, D2, D3.
- `live-turns`: A1, A2, A3 (V25 measured; now A5), A5, D3, D6 (link tests with junctions, `eb9cbef`).
- `session`: A1 (the app runs in the UI checks), A3, A4, C1, C2, C4, D5. `turns`: A1.
- `config`: B1 (setup in place, `e9230c8`), B4 (the broker on the SDK, `5734454`), C4 (`b0a0836`), C6 (3.33).
- `context-live`: A2; B4 and C3 (carried to `remove-acp` B4, C1, C2). `model-catalog`: A5 (task 4.2's merge,
  `6220cc1`), D3, D4.
- `ui-check-windows`: A3 (the driver finds the double's processes), C3 (`e418f32`). `ui-checks`: B1 (`a495e65`).
- `turnless`: D3, D5 (`8adfd82`). `setup-in-place`: D2, R4. `native-queue`: D6. `reject-feedback`: D3.
- `double`: task 1.7 item 2 (a delete cancels a busy handle). `event-fixtures`: D2. `history`: B1 (task 7.1); C4 in
  part (`8adfd82`: the relay tools come from the handle's `currentAgent`, the file read stays as a fallback).
  `pure-parts`: A1, A2. `commands`: A2 (measured; now A12). `design`: B6; A4 and C1 in part (the stub named `relay`
  was not marked as the relay in run 2; the approvals are verified).
- `probe-migration`: A1, A2 (the runs of 2026-12-03). `channels`: D1. `broker-agent`: A3. `broker-dep`: A2, C1.
  `broker-design`: A1 (on Windows), A2, C5, D1, D4. `leases`: A1, A2 (`7be1c62`).
