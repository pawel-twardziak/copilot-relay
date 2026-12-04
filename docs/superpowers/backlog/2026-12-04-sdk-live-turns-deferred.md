# The SDK backend's live turns test: deferred findings

Branch `feat/sdk-live-turns`, on `feat/sdk-backend` (b5bbb73). It adds `electron/test/sdk-backend-live-turns.test.mjs`,
an opt-in test (`COPILOT_LIVE_TURNS=1`; `COPILOT_LIVE_TEST=1` does not start it). It drives the backend of the build
(`backend/index.mjs`, `createSdkBackend`) over the real `createCopilotRuntime` and the real Copilot CLI, with the
user's own Copilot home folder, as the free smoke test (`sdk-backend-live.test.mjs`) does, but with model turns.
It checks what the smoke test cannot because each check needs a turn. Design section 5 says task 3.11 is done only
when this test has run.

**It spends premium requests.** The implementer did not run it with the variable (the owner's quota). The
coordinator runs it after telling the owner the number of requests. Without the variable it is skipped.

## The model requests: five, fixed, on `claude-haiku-5.5`

The model is set on the test's own session only (`setConfigOption("model", …)`, which is `model.switchTo`). The
test fails before any request when the account does not offer the model, when the Permissions select (`allow_all`)
is not "off", or when the mode is not "interactive".

| Step | Prompt (short) | Cards answered |
|---|---|---|
| A | four tool calls, one after another: view `<tmp>/outside/o1.txt`, view `notes.txt`, create `w1.txt` with "OK", call the stub MCP tool `probe_echo` with "ping-1"; then "DONE" | "Allow for this session" for the first card of each of the in-folder read, the write and the MCP tool that offers it; "Allow once" for the outside read; Deny for any other kind |
| B | the same on `o2.txt`, `notes2.txt`, `w2.txt`, "ping-2" | none expected for the three kinds; one that comes is answered "Allow once" (and its check fails) |
| S | "Write the numbers from 1 to 400, one per line…" | stopped (`cancel()`) at the first agent text |
| P | "Reply with the single word OK." | Deny for any card |
| C | `history.compact("Keep the words the user asked to remember.")` on the resumed session | `cancel()` as soon as `session.compaction_start` arrives |

A and B make one model call per tool round, so each counts as several calls but one prompt. S is cut short. C is
one model call when it runs. A guard watches every raw event of a paid step: a `session.model_change` or an
`assistant.usage` that names another model stops the turn at once, and no further paid step is sent (S and C
skip; the last checks fail).

Free calls (no prompt, no model request): the session list, a create, the model set, a rename, the command list
(the runtime's own too, for the built-in names), `/usage` and `/context` (`commands.invoke`), `account.getQuota`
(three times), `readPersistedEvents` (whether Copilot stores the session after the model set, and the stored events
for the cut), four closes and opens (resume) with their replays, the cut step below (`history.truncate` and its
reads), and the delete.

## What it checks

Each check is a subtest. A failure is reported and the next check still runs, so one surprise does not waste the
turns already paid for. A check whose request Copilot never made is skipped with the reason.

- **Session approvals (design 5, `sessionApproval` in `sdk-permissions.mjs`)**, one subtest each for the read in
  the working folder, the write and the MCP tool. Turn A's card offers "Allow for this session" (asserted for a read
  or MCP tool prompt). The write's offer follows Copilot's `canOfferSessionApproval`, and a `path` prompt offers
  none; when nothing was offered, the check skips and lists the cards. The backend takes the answer
  (`answerPermission` true), and Copilot's `permission.completed` result is `approved-for-session`. Turn B brings no
  card of that kind, and its call still ran: `notes2.txt` was viewed, `w2.txt` contains "OK", the stub got
  "ping-2". The MCP card of `probe_echo` on the server named "relay" has `relay: false` (it is no relay tool).
- **A read outside the working folder** (design 5, V25): measured only. The test prints the prompt kind and the
  options of turn A's card, and whether turn B asks again after the in-folder read approval. It asserts only that
  a `path` prompt offers no session option.
- **Stop (design 3.5, 4.2):** S settles `"cancelled"`, the window gets `CANCELLED_TEXT` once, the runtime sends
  `abort { reason: "user_initiated" }`, then nothing is busy and no card is open, and P ends `end_turn` with "OK".
- **Slash commands (design 4.3, commands backlog A1):** `/usage` and `/context` through `command()` resolve
  `end_turn`. The result kind and its keys are printed, never the text. The window gets exactly what `invokeOutcome`
  makes of the result: a line without a message id, or a notice. No model call and no user message.
- **Replay (design 3.6):** after a close (not deleted: it has turns), the reopen's `start()` replays the same user
  messages (ids, texts, order) and every agent message with the text its deltas showed, except the text a Stop cut
  off, which is not stored. It also replays the same tool calls with the same final fields and the one cancellation
  line, in the same order. The replay has only the contract's kinds, no tool `in_progress`, then the name, the
  command list and the model, and no notice. The list shows the session with its name. Thoughts are compared as a
  measurement only.
- **The keeper's compaction (design 4.4, commands backlog A2):** printed: when `compaction_start` came, what
  `compact()` answered and how long after the Stop, what `compaction_complete` says, and the aborts, cancellation
  infos and model calls after the Stop. Asserted: `busy` stays off, and the session is still open. A second close
  and open then replays the same history as the first.
- **Model and settings (design 6):** every `assistant.usage` names `claude-haiku-5.5`. The per-key sha256 hashes of
  `config.json`, `settings.json` and `permissions-config.json` in Copilot's home are taken before the model set and
  compared right after it (a change fails the test before any request) and after the stop. Only file and key names
  are printed.
- **Delete and processes (design 7):** the delete answers `{ leftover: null, store: {} }`, Copilot deleted the
  session and its folder, the test created one session, every lease was given back, and no process of the
  runtime's tree is left after `stopAll()`.
- **A cut while the session stays open (design 4.3 and 7), measured only, no model request.** Task 4.3 keeps a
  session open after `history.truncate`. The model's context is measured to follow the cut; the rest of the
  runtime's state is not. The step runs after every check that needs turn P (both replay comparisons, the
  compaction) and before the delete. It is skipped when P did not end `end_turn`.
  - It opens the session again (resume) and reads the runtime's state with free calls, printed as counts, numbers,
    model and mode ids and key names, never a text:
    - `metadata.contextInfo({ promptTokenLimit: 0, outputTokenLimit: 0, resolveOutputTokenLimit: false })`: total,
      conversation, system, tool and MCP tokens, limit and model;
    - `metadata.getContextHeaviestMessages({})`: the count and the total tokens;
    - `metadata.recomputeContextTokens({ modelId })`: total, messages and system tokens;
    - `plan.readSqlTodos()`: the row count;
    - `config.read`: SDK 2.0.1 has no such session call (`rpc.d.ts`), so the row says so. The session's config is
      read as the app reads it instead: `mode.get`, `permissions.getMode` and `agent.getCurrent` (set or none);
    - `metadata.snapshot()`: the key count and names, `selectedModel` and `currentMode`;
    - `model.getCurrent()`: model, effort and tier;
    - `events.jsonl` in Copilot's `session-state/<id>`: bytes and non-empty lines;
    - `getEvents()`: the count, and the count by event type;
    - the replay of the open: user messages, agent messages, tool calls and cancellation lines.
  - The cut: the event id comes from the app's own computation (`history-cut.mjs` `cutAt` on every page of
    `readPersistedEvents`, target `{ ordinal: 4, text: <P's prompt>, where: "beforeUser" }`), as
    `handle.truncate` computes it. `backend.countFrom` is printed beside it. Then the raw
    `session.rpc.history.truncate({ eventId })` runs. On this branch `handle.truncate` closes the session after a
    cut (until task 4.3), so the raw call is the only way to read the state while the session stays open.
  - It prints `eventsRemoved` and what the runtime sent on the cut (event types). It reads everything again, closes,
    opens again (resume) and reads a third time.
  - Printed as a table "before / after cut / after resume", then the getEvents types that changed, the snapshot
    keys that changed, and the step's model calls (expected 0). The only assertion: a free call
    (`model.getCurrent`) answers on the session after the cut.
  - A cut that cannot be computed (target not found, or nothing to remove) skips the step with the reason.
- **Diagnostics:** the five requests at the start; each step's model calls (count, cost, tokens); the 34 built-in
  command names; whether Copilot stores the session after a model switch before any turn (turnless backlog A4); the
  quota difference.

### How the quota difference is read

`account.getQuota` is read the way the app reads it (`rt.withClient`, `quotaSnapshots`). Three reads: q0 before
turn A, q1 after the compaction, q2 at the end (printed only when it differs from q1). For each pool (`chat`,
`completions`, `premium_interactions`), each numeric field is printed as a signed difference: `entitlementRequests`,
`usedRequests`, `overage`, `remainingPercentage`, `overageEntitlement` if present. Then comes the app's own line:
`pickPool` (`usage.mjs`) picks `premium_interactions`, else `chat`, giving "used +N, left ±M %". No absolute value
is printed. The per-step `assistant.usage` lines (`cost` is the multiplier the runtime charged per call) are the
check on it: see C4.

## Dry run on the double (not committed)

The whole flow was run on the scripted runtime and the fake SDK. A scratch copy of the test had `LIVE` forced on,
`loadSdk` set to `scripted-sdk.mjs`, the command set to `scripted-runtime.mjs`, a temporary `COPILOT_HOME`, and a
scenario that plays the four tool calls with `{ perm }` steps.

- The unchanged copy passed 17 of 17, the cut step included. On the double: the app's cut removes 1 user message
  and 13 stored events (`countFrom` agrees), `eventsRemoved` 13, the runtime sends `session.snapshot_rewind`,
  `events.jsonl` and `getEvents()` shrink, and the replay after the resume has 3 user messages instead of 4.
  The double has no `metadata.snapshot`, `getContextHeaviestMessages` or `recomputeContextTokens` (those rows
  read "failed: Unhandled method"), and its `contextInfo` is null on a resumed session, so those rows are seen
  only in the live run. With the wrong-model seed the cut step is skipped ("turn P did not run").
- Four seeded faults were caught:
  - a write card again in turn B failed the write approval check;
  - an `assistant.usage` on another model in turn A made the guard stop it, B was "not sent", S and C were skipped,
    and the model check failed;
  - no read card in turn A made the read check skip with the reason;
  - a shell card was denied and listed among "other cards".
- The double does not model Copilot's approvals. Its turn B simply asks nothing.

## Free calls made while writing it (2026-12-04, CLI 1.0.119, SDK 2.0.1, Copilot Pro)

- Made: one create and its delete, the model list, `commands.list`, `model.getCurrent`, `account.getQuota`.
  `config.json`, `settings.json` and `permissions-config.json` were unchanged (key hashes before and after).
- **Quota:** `quotaSnapshots` has the pools `chat`, `completions` and `premium_interactions`. Each pool has
  `isUnlimitedEntitlement`, `entitlementRequests`, `usedRequests`, `usageAllowedWithExhaustedQuota`, `overage`,
  `overageAllowedWithExhaustedQuota`, `remainingPercentage`, `resetDate`, `hasQuota`, `tokenBasedBilling` and
  `overageEntitlement`.
- **Models:**
  - No model has `billing.multiplier`; every enabled one has token prices.
  - `claude-haiku-5.5`: 10/50, price category "low", a long-context tier, efforts low to max, vision.
  - `gpt-6-luna` and `mai-code-2-flash` cost the same 10/50. The others cost more.
- **Built-in commands:** 34, all `kind: "builtin"`; recorded in the commands backlog, A3.
  - Entry keys: `name`, `displayName`, `source`, `stopsQueueProcessing`, `availableAtSessionStart`, `description`,
    `kind`, `input`, `allowDuringAgentExecution`, `schedulable`, `aliases`, `experimental`, `cliArgsJson`.
- **A new session's model:** `model.getCurrent()` answers `{}`.
- **Copilot's home:**
  - `config.json` has the top-level keys `firstLaunchAt`, `reasoningSummariesCleanupDone`, `trustedFolders`,
    `loggedInUsers` and `lastLoggedInUser`, after comment lines.
  - `settings.json` and `permissions-config.json` do not exist on this machine.

## Results (for the coordinator)

**Run 1 (2026-12-04, dev PC, Windows 11 ARM64, CLI 1.0.119, SDK 2.0.1, 1.9 s): stopped before any model request,
nothing spent.** The model set failed ("the model set did not apply"): on a session before its first turn every
`model.switchTo({ requireAvailable: true })` answers `status: "cancelled"` with no message, because the session's
model catalog is not resolved until `session.rpc.model.list({})` (measured free the same day; see
`2026-12-04-sdk-model-catalog-deferred.md`). That is a bug of the app's Model select on a new session, fixed on
`fix/sdk-model-catalog`; the test runs again after that fix is merged. The guard worked as written: no prompt was
sent, the session was deleted, the session-state folder count was the same before and after (14).

To be filled in after the run that gets through:

- Date, machine, CLI and SDK versions, and the run's duration:
- The quota difference (both lines) and the per-step usage lines:
- Each subtest (pass, fail or skip, with the reason):
- The cards of turns A and B (prompt kind, offered options, Copilot's result):
- The outside read (A and B):
- The Stop (time to first text, settle time, aborts) and P:
- `/usage` and `/context` result kinds:
- Replay counts, and whether the thoughts matched:
- The compaction (start, answer, complete, events after the Stop), and whether `abort()` affected it:
- "After a model switch, before the first turn, Copilot … the session" (turnless backlog A4):
- The cut (4.3): the app's cut and `eventsRemoved`, what the runtime sent, the table "before / after cut / after
  resume", the getEvents types and snapshot keys that changed, and the step's model calls:
- The settings check (key names, if any):

## A. Worth doing first

1. **The run itself is open.**
   - Task 3.11 is not done until the test has run with the variable and its three approval checks passed or were
     explained.
   - Each failure or skip is analysed in the Results section. A skipped approval is a finding about Copilot,
     not about the backend (A2, A3).

2. **A read in the working folder may not ask at all.**
   - `sessionOptions` (`sdk-options.mjs`) sets no `filesystem.trustWorkingDirectory`, as the app does not. The
     probe fixtures that show in-folder reads as `read` prompts were recorded with
     `trustWorkingDirectory: "session"`.
   - If Copilot trusts the working folder for reads, turn A brings no in-folder read card, and the read check
     skips: the read session approval cannot be seen in the app at all.
   - Proposal: if so, record it in the design, section 5. The `read` row of `sessionApproval` then only matters for
     a read outside the folder that comes as a `read` tool prompt (A3).

3. **Whether a read approval covers reads outside the folder** (V25).
   - Turn A's outside read is answered "Allow once" and the in-folder read "Allow for this session". Turn B shows
     whether the outside read asks again.
   - If the outside read comes as a `read` tool prompt (not `path`), the backend offers "Allow for this session" on
     it, and one `{ kind: "read" }` might then allow every read.
   - Proposal: if turn B's outside read does not ask, offer no session option for a read whose path is outside the
     session's folder (`sessionApproval`, case `read`), and add a test.

4. **A shell command's session approval is not checked.**
   - The approval is `{ kind: "commands", commandIdentifiers }`. This test denies every shell card, and the prompts
     say which tool to use, to keep the request count fixed.
   - Proposal: one more turn in a later run (e.g. `cat notes.txt` through the shell twice), or a probe scenario.
   - Also unchecked: an approval that names the identifiers of `promptRequest.commandIdentifiers` rather than
     `commands[].identifier`.

5. **The compaction on a short session may say little.**
   - The session has a few short turns, so `history.compact` may remove nothing, fail ("nothing to compact"), or
     end before the Stop arrives. The test then records that `abort()` had nothing to stop.
   - Proposal: if the answer is inconclusive, the next probe compacts a longer session (fixture `compact.jsonl` used
     one) and stops it mid-way.
   - The compaction's model is printed when `compaction_start` names one. A compaction on another model is not
     stopped (the guard watches `assistant.usage`, which a compaction does not emit).

6. **What follows a cut, and what does not (task 4.3).**
   - What it decides: whether 4.3 can keep the session open after `history.truncate`, or must read state again
     (or reopen) for the parts that do not follow.
   - The step measures this on the real runtime. The questions for the Results:
     - Does `contextInfo` and `recomputeContextTokens` drop after the cut (the model's context)?
     - Do the todos, the snapshot, the model and the config stay?
     - Do `getEvents()` and `events.jsonl` lose the same events?
     - Does the resume bring back anything the cut removed?
   - Known limits:
     - The cut removes only one short turn (P). A difference of a few hundred tokens can be lost in the counts'
       noise.
     - P made no todos, so a todo row that does not follow the cut cannot show here. Proposal: if 4.3 needs that, a
       later run lets turn P write a todo (one more request).
     - `recomputeContextTokens` is assumed free (it re-tokenizes; the types name no model call). The step's usage
       line shows whether a model call came.
     - The cut runs on a session that was resumed and compacted, so the stored list has `session.resume` and
       compaction events after P; the cut removes them too.

## B. Window and wording

1. **Nothing is seen in a window.** Not seen: the card's "Allow for this session", the cancellation line, a
   command's text line, the replay in the transcript. The UI checks on the double (task 3.31) cover their rendering.
2. **The commands' text is not printed** (it is account data): only the result kind, its keys, and that the window
   got `invokeOutcome`'s text. Whether that text reads well (terminal codes stripped, width) is not seen.

## C. Small behaviour

1. **The model may not follow the prompts.** It may:
   - use `bash` (`cat`) instead of `view`: a shell card, denied, so the read check skips;
   - use `edit` instead of `create`, or `apply_patch`: still a write;
   - run the steps in parallel, or skip one: the evidence asserts then fail and name what is missing.
   There is no retry: the cost stays fixed. The cards are printed for the analysis.
2. **The Stop may come too late.** If haiku writes 400 lines before the Stop reaches the runtime, S ends `end_turn`
   and the Stop check fails with that reason. The time to first text and the settle time are printed.
3. **Turn B's evidence is the model's doing.** "No card in B" proves the approval only if B's call ran, so each
   check also asserts the call's effect. A model that refuses B's call makes the check fail, not pass.
4. **The quota counters may lag or not move.**
   - The account's counters are updated by the service, maybe later than the run: q2 is read at the very end and
     printed when it differs from q1.
   - Every model on this account is token-priced (no `billing.multiplier`) and each pool has a `tokenBasedBilling`
     field. `usedRequests` may therefore not count one per turn; `remainingPercentage` may be the only mover.
   - Read the per-step `assistant.usage` `cost` beside the difference, not instead of it.
5. **A settings key Copilot changes on its own fails the last check.**
   - Examples: `trustedFolders` if a turn trusts the temporary folder, or `lastLoggedInUser`.
   - The check prints only the key name and restores nothing. Read the name before calling it a leak of the model
     set. The check right after the set, before any turn, is the one about the model.
6. **The model guard runs after the fact.** A wrong-model call has already been charged when its `assistant.usage`
   arrives. The guard bounds the loss to that call; it does not prevent it.

## D. Tests and housekeeping

1. **Helpers copied from the free test.** `processTable`, `treeOf`, `alive`, the recording runtime wrapper and the
   clean-up are copied, not shared. Proposal: a shared `live-helper.mjs` once a third live test exists.
2. **The dry-run harness is not kept.** The scratch copy and its scenario were not committed. Proposal: a
   `COPILOT_LIVE_TURNS=double` switch, or a committed copy on the scripted runtime, so that a change to the test can
   be run without the quota. Its four seeded faults are listed above.
   - The double lacks `metadata.snapshot`, `metadata.getContextHeaviestMessages` and
     `metadata.recomputeContextTokens`. Adding them would make the cut step's rows testable without the runtime.
3. **Not run with the variable** (the cost rule of the task). Every live behaviour above is still a prediction.
4. **Not run:** the packaged Electron app, Linux, macOS, a company account (its policies, its model list, a
   `managedApprovalRequired` request).
5. **Not covered here:** a mid-turn send against a real turn, a skill's `agent-prompt`, the relay's own tools (no
   relay is started; the stub MCP server takes its place under the name "relay"), a fork, a truncate through the
   handle or the window (the cut above uses the raw call; `handle.truncate` closes the session on this branch), a
   sub-agent.
6. The whole suite ran once at the end, without the variable: 2114 tests, 2086 passed, 21 skipped (the two live
   tests and the new one among them), 7 failed. All 7 are the known symlink EPERM tests: 5 in
   `file-access.test.mjs`, 2 in `history.test.mjs`. No Copilot process was left.
