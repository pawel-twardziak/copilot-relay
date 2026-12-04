# SDK double (tasks 2.3 to 2.7): deferred findings

Branch `feat/sdk-double`: the scripted Copilot runtime (`electron/test/fixtures/sdk/scripted-runtime.mjs`), the
fake SDK (`scripted-sdk.mjs`), the conversion of the scripted agent's scenario steps into SDK events
(`from-update.mjs`), the test-SDK switch in `main.mjs`, and a lease fix in `electron/copilot-runtime.mjs`. Reviewed
2026-12-03 (Opus 5.5, high). The review found that the double was more forgiving than the real runtime in ways a
backend could come to rely on, and all of its must-fix and should-fix items were fixed:

- the history file `session-state/<id>/events.jsonl` under `$COPILOT_HOME`, written as the runtime writes it (fork,
  truncate, delete, disconnect, bookkeeping events, a live-only `system.message`);
- one assistant turn per model call;
- relay tools as MCP tools, with the permission request before the call;
- a packaged app cannot load the test SDK, and the scenario files moved to `electron/test/fixtures/scenarios/`;
- Stop and interrupt store no partial message;
- the parent chain;
- the permission `request` flag as the SDK sends it;
- `rpc` paths limited to those of the installed SDK (`rpc-paths.json`), with the real errors;
- the surface the review listed (capabilities, model list fields, `model_change` shapes, the tier at create and
  resume, `clientTurnId`, `session.idle.mode`);
- thoughts as `reasoningText`;
- the runtime exits when its stdin pipe ends or after `--idle-exit-ms`;
- atomic per-session storage;
- a monotonic `uniqueIds`;
- per-kind converter tests and a walk of every branch of the function scenarios;
- the sub-agent frame;
- the tests the review asked for;
- B-S1: a client whose start failed by its own deadline is closed when it connects after all.

After main gained the design's revised sections 3.5, 4.2, 4.5 and 6, the double also defers a `switchTo` made
during a turn (spec6b.log).

A re-review of the fixed branch (Opus 5.5, high) found nothing that blocks the merge. It asked for three fidelity
fixes, and all three were made with tests:
- a sub-agent's tool call with nothing open is announced by that agent's message, not a root one (subagents 72);
- a queued prompt's messages name that prompt unless it was sent `immediate` (queue 221 and 252,
  interrupt-queued 87);
- a deferred switch waits in the session's queue as a `/model` command, in call order with the prompts.

Those three fixes were not reviewed on their own; the final review of the whole migration covers them.

Its other findings are below.

What is left is below. Nothing here blocks the SDK backend's tasks: the double is good enough to drive them, and
every place where it differs from the real runtime is named, so a backend test does not lean on it unknowingly.

## A. Worth doing first

1. **Guesses about the real runtime that a backend could depend on.** Each is written into the double and marked
   "a guess" in its source. Each could be measured with one probe prompt.
   - `scripted-runtime.mjs` `emit`: `session.tool_baseline` and `session.usage_record` are stored but never sent,
     and are not parents of later events. Their place in the file (after `session.start`, after each root
     `assistant.turn_end`) is a guess too.
   - `scripted-runtime.mjs` `resolveSwitch`:
     - a model change that names no tier drops the tier;
     - a switch that names the tier the session already has sends no `contextTier` key (seen only together with
       an effort, spec6b.log).
   - `scripted-runtime.mjs` `sessionCalls.abort`, `interruptMainTurn`: a Stop, and an interrupt without
     `flushQueued`, drop the deferred switches. The design (V24) leaves this open and resends a pending switch at
     the idle either way.
   - `scripted-runtime.mjs` `sessionCalls.interruptMainTurn`: with nothing queued, the turn ends with
     `session.idle { aborted: true }`.
   - `scripted-runtime.mjs` `sessionCalls.abort`: a Stop when only steps after an end step were still waiting
     sends no event.
   - `scripted-runtime.mjs` `createPlayer` (`error` step inside a turn): the order is error, turn end, idle; no
     run showed an error after a turn started.
   - `scripted-runtime.mjs` `nextQueued`, `model.switchTo`: a deferred switch waits in the session's queue as a
     `/model` command and drains in call order with the prompts. When a switch and then a prompt are queued, its
     `session.model_change` comes between the two prompts, and the second runs on the new model. This order is
     taken from the SDK's types (`ModelSwitchToResult.deferred`, `QueuePendingItemsKind`,
     `deferIfModelChangeQueued`), not from a run; spec6b.log queued no prompt behind its switches.
   - `scripted-runtime.mjs` `createPlayer` `turn()`: sub-agent content that arrives while no root turn runs opens
     a root turn. One example is the late note of `late-group-scenario`. The turn rules then report `busy` for
     that span. No recording covers a sub-agent that finishes while the session is idle.
   - `from-update.mjs` `agentTurn`: a sub-agent is linked to the earliest open sync task that has none yet. In
     `panel-scenario`'s second prompt (index 1) the PB agent (which answers for `t7`) is linked to `t6`. The real runtime names
     the task in `subagent.started`.
   - Proposal: one probe run that records an idle turn with a tool round, a Stop with a deferred switch, an
     interrupt with an empty queue and a model change without a tier; then turn the answers into fixtures and
     drop the guesses.

2. **Shapes the double makes simpler than the recordings** (checked against `fixtures/sdk/events` once):
   - `permission.requested` (`from-update.mjs` `permissionData`):
     - the shell request has no `commandSegments`, and `shellType` is always `bash`; the recordings on Windows
       say `powershell`;
     - the data has no `assistedApprovalAssessment`, `agentMode` or `ownerSessionId`;
     - every write diff gets the `copilot:whole-file-v1` line, which the recordings show only for GPT's
       `apply_patch` (tools-edit), not for a Claude model's edit (tools-edit-claude).
   - `assistant.message_start` has no `phase`.
   - `assistant.message` has no `model`, `providerId`, `phase` or `outputTokens`.
   - The tool events have no `model`.
   - A session created without a model gets no `session.model_change { source: "startup" }` in its first turn
     (spec6.log G).
   - Sub-agent events:
     - a sub-agent's `user.message` has no `source: "agent-…"`;
     - its events have no `turnId`, `interactionId` or `originatingMessageId` (subagents 65 to 91).
   - `agent.interrupted` always says `activity: "model_call"`. permission-abort 47 has `"tool_call"`, with the
     tool call ids.
   - A drained (deferred) `session.model_change` never carries `previousReasoningEffort`.
   - At a Stop with an open permission request, the real `permission.completed` has the `abort` as its parent: it
     was emitted before the abort and delivered after it (permission-abort 44 and 45). The double chains in
     delivery order. No pure module reads `parentId`.
   - Proposal: add the fields the translator or main read, when a task reads them; until then a test of the
     backend that needs one of them uses the recorded fixtures, not the double.

3. **The fake SDK speaks one JSON object per line, not vscode-jsonrpc's `Content-Length` framing**
   (`scripted-sdk.mjs` `Connection`, `scripted-runtime.mjs` server). The real SDK therefore cannot talk to the
   scripted runtime, and the fake SDK cannot talk to a real CLI.
   - Why it matters: a bug in the framing, or in how vscode-jsonrpc orders messages, is never exercised by the
     double. The fake handles one message per macrotask to keep that order, and a test pins it.
   - Proposal: if a backend test ever needs the real SDK against the double, give the runtime the LSP framing
     behind a flag. Cheap, but not needed yet.

## B. Window and wording

1. Error and message texts that are guesses:
   - `Session not found: <id>` (`notFound`);
   - the rejected relay tool's "The user rejected this tool call." (`relay` in `createPlayer`);
   - the fork note when no name is given (`sessions.fork`);
   - "Session name must be between 1 and 100 characters" (`name.set`);
   - the `system.message` text;
   - `session.shutdown { shutdownType: "routine" }` (`detach`);
   - the refused switch's and mode change's `confirmation` figures (`model.switchTo`, `mode.set`; made up, shaped
     as `ModeSetResult` in rpc.d.ts).
2. `session.idle.mode` is the session's current mode (`settleIdle`). The recordings show only `"interactive"`.

## C. Small behaviour

1. Each tool call that follows no text gets its own empty announcing message (`from-update.mjs` `flush`). The
   real runtime puts the calls of one model answer in one message.
2. A background sub-agent never sends `subagent.completed` (`from-update.mjs` `complete`). The scenarios never end
   one.
3. The `readPersistedEvents` cursor is an index into the stored events (`sessions.readPersistedEvents`). The real
   cursor's format is the runtime's own, and an expired cursor (`cursorStatus` other than `ok`) is never given.
4. `session.start` carries `contextTier: null` when no tier was given (`session.create`), as every recording
   in `fixtures/sdk/events` does, `agent-discovered` included (checked in this checkout; the re-review read that
   file as having no key). The double omits the key from `session.resume` on the default tier (spec2.log D).
   Whether `session.start` ever comes without the key was not seen.

## D. Tests and housekeeping

1. **Not run here:**
   - the two POSIX tests of `scripted-runtime.test.mjs` (SIGTERM grace time, process-group sweep): they are
     skipped on Windows;
   - `main.mjs`: there is no Electron binary on this machine. Only `node --check` ran, plus the text check
     `electron/test/sdk-module-switch.test.mjs`, which is a text check and not a run;
   - the UI checks (`scripts/ui-check/checks.mjs`). Only their imports were loaded after the scenario move.
2. `rpc-paths.json` must be regenerated after an SDK update (`node electron/test/fixtures/sdk/make-rpc-paths.mjs`).
   A test fails while it is stale.
3. Fault seeding: 48 faults were seeded into a scratch copy, 30 in the runtime, 8 in the fake SDK and 10 in the
   conversion. One survived: held events of an unanswered create were never dropped (`scripted-sdk.mjs`
   `CopilotClient.#event`). It is now pinned by the test "events of a session whose create has not answered are
   held for it, and dropped after a while". That test shortens the fake-only `CopilotClient.holdEventsMs`.
   None of the faults was equivalent. The list and the script are not in the repo; the faults covered:
   - the parent chain, live-only and bookkeeping events, the turn split and turn ids;
   - deferred switches, the tier key, the effort carried over, the tier at resume;
   - truncate, fork, paging, `checkInUse`, delete, `shutdown`;
   - Stop and interrupt, `session.idle.mode`, storage, relay rejection, the stdin exit, `clientTurnId`,
     `snapshot_rewind`;
   - the SDK's `request` flag, `rpc` before start and as a thenable, per-macrotask dispatch, resume failure,
     error codes;
   - the conversion's reasoning, `message_start`, owners, sub-agent turns and failures, background agents, MCP
     fields, permission shapes and session approval.
4. The review's minor items, checked once against `fixtures/sdk/events`:
   - `assistant.message_start`: matches, without `phase`.
   - The turn fields `turnId`, `interactionId` and `originatingMessageId` on root `assistant.message` and the tool
     events: match (turn, mcp). After the re-review's fix, a queued prompt's `originatingMessageId` matches too:
     its own id when sent `enqueue`, the prompt before it when sent `immediate` (queue 221 and 252,
     interrupt-queued 87). Sub-agent events have none of these fields (A2).
   - The fork note on the source: matches (history 91).
   - `session.snapshot_rewind` after a truncate: matches (history 92).
   - Truncate recounts the prompts: the double's own state, with no recording.
   - The `{ e }` test's `system.notification`: matches in type and storage; its data is shorter than the
     recording's (no `content`).
   - Permission data:
     - mcp and read: match;
     - shell: differs (A2);
     - write: matches, except the marker line (A2).
   - The refused mode change's `confirmation`: no recording; shaped from rpc.d.ts.
   - Held events of an unknown session dropped after a while: no recording; the double's own.
5. `electron/copilot-runtime.mjs` `begin`: no deadline covers the SDK import. After the port line the port timer
   is cleared, and the start timer is armed only once `await sdkLoading` resolves, so a `loadSdk` that never
   settles hangs `acquire`.
   - Proposal: arm the start deadline when the port line arrives.
6. The seeded `uniqueIds` fault (re-review) is caught by a hang, not by a clean failure.
   - Proposal: give the uniqueIds test its own short timeout, or bound the id loop in `session.create`.
7. The packaged-app guard has limits:
   - `app.isPackaged` follows the executable's name;
   - no Electron fuses are set, so `ELECTRON_RUN_AS_NODE` and `NODE_OPTIONS` can already load code into a
     shipped app;
   - the text check of `sdk-module-switch.test.mjs` would miss a computed key (`process.env[name]`).

   The real protection is the untouched default `loadSdk` of `createCopilotRuntime`, which a unit test pins.
   - Proposal: set the Electron fuses (`RunAsNode`, `EnableNodeOptionsEnvironmentVariable`) in the packaging
     task.

## Task 1.7 (commit 6bb4f53), reviewed with this branch

The commit is correct for its scope: `turnRunning` takes the handle's `busy` into account in the three
refusals. Gaps:

1. The plan asked for a unit test of the refusal with a busy handle. The commit has a text check of `main.mjs`
   instead.
2. `sessions:delete` cancels only when `prompting || pendingPermissions`, not for a busy handle. The design's
   section 7 says a delete cancels a busy session too. **Done in `feat/sdk-history`:** it cancels on
   `turnRunning(e) || pendingPermissions` (a text check in `main-sdk-backend.test.mjs`, no unit test).
3. `keeperFacts.busy` and the `working` count of `broker:status` ignore `handle.busy`.

Proposal: take these up in the task that wires the SDK backend's `busy` into main (the refusals, the delete and
the keeper read the same predicate), with a unit test of a busy handle for each.

## Deliberate differences from the real runtime and SDK

These are by design and are documented in the headers of `scripted-runtime.mjs` and `scripted-sdk.mjs`:

- the TCP connection only (`RuntimeConnection.forTcp`);
- no tools, hooks, canvases, `sendAndWait` or workflows;
- `capabilities` is `{}`, and `onLifecycle` registers nothing;
- the session id is chosen by the runtime (`scripted-<folder>`, or `SCRIPTED_SESSION_ID`);
- the session's own state is kept in `scripted-runtime.json` next to `events.jsonl`, and in memory without
  `$COPILOT_HOME`;
- the turns come from scenario steps;
- relay tools are called on the real MCP server given in the session options, all other tools are only
  described;
- `models.list` is made from the scenario's model option unless the scenario gives `models`.
