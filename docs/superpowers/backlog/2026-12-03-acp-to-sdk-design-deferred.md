# ACP to SDK design (task 0.5): deferred findings

Spec `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`, branch `docs/acp-to-sdk-design`. Reviewed
2026-12-03 (Opus 5.5, high). The first review found that the draft ended a turn at `session.idle`, took session
state from sub-agent events, counted a sub-agent's prompt as a message of the user, refused a delete during a turn,
and took file paths from diff texts; all of that was rewritten (sections 3.5, 3, 3.1, 7, 3.2), together with the
gaps it named (the handle's `start()`, the relay approval's source check, the prompt folder per handle, the error
rule, the config option shapes). The same day the account moved to Copilot Pro and most rows that waited for the
company PC were measured here (sections 3.2, 3.3, 3.5, 3.6, 4.3, 4.5, 6, 7).

The revised spec was reviewed a second time (Opus 5.5, high). It found five rules that would have failed as
written: a new session could not get its stored context tier (no model to switch on), the `tier` event would have
erased the stored tier, an error could be lost or land on a prompt that was gone, prompts could hang after a
cancel, a delete or an abort with another reason, and steering had no rule. All five were rewritten (sections 3.5,
4.2, 4.5), with three more measurements on the Pro account (two prompts): `inference.contextTier` sets the tier at
create and at resume; a `switchTo` that names only the model drops the tier, while tier-only and effort-only
switches keep the other; a `cancelled` permission decision is taken from a client and reads to the model as
"nobody could answer"; `sessions.readPersistedEvents` returns the stored events with the file's ids, so
`history-cut` reads through the SDK. Its other findings are in the spec too (the `busy` flag, the keeper rule in
main, aliases, the task title and mode, the cancellation line after a Stop, section 10's missing rows).

The first modules built from the spec (the translator, the turn rules, permissions, config options, the history
cut) were each reviewed (Opus 5.5, high), and those reviews changed the spec a third time: the relay approval is
classified by the backend and applied by main, after the keeper refusal; a session approval only for a tool
prompt; every `switchTo` names the model, the tier and the effort; one translator per handle with a bounded
state; user chunks carry their message id; a prompt waiting in the send chain is `queued`. Two more measurements
were made for it (three prompts): a session created without a model and with a long tier keeps the tier through
its first turn and a resume; a `switchTo` during a turn is deferred to the turn's end, arrives with `source:
"sdk"`, and is applied with the state of the moment it was called, so a later deferred switch can undo an earlier
one.

What is still open is below, the second review's items marked (review 2), the module reviews' (review 3). Nothing
here blocks Phase 1 or 2.

## A. Worth doing first

1. **The model of a new session is unknown until its first turn (V21, section 6).** ACP names the account's
   default at once; the SDK answers `{}` to `model.getCurrent()` and sends `session.model_change { source:
   "startup" }` only with the first prompt. The spec shows a "Default" entry until then (decision O9).
   - Why it matters: the header shows less than today, and the keeper and `usage.mjs` match the cache state by the
     model id.
   - Proposal: look for a call that makes the runtime resolve the model without a prompt (a `switchTo` with no
     model? `model.list` did not do it), or create each session with an explicit model. Decide in task 3.12.

2. **ACP's usage label (`1x`, `0.33x`, `14x`) has no source in the SDK's model list on this account (V21).**
   `billing.multiplier` is in the types and not in the data. The spec leaves the label out when the field is
   missing.
   - Proposal: check the company account's list; if it has no multiplier either, ask whether the price category
     ("Low cost") in the tooltip is enough, or derive a label from `assistant.usage.cost` after the first request.

3. **Three shapes of a turn were never seen in a run** (sections 3.3 and 3.5): a background sub-agent that fails
   (the only case where `subagent.failed` becomes the "Error:" chunk), a turn that fails after it started, and a
   turn the runtime continues after a rate limit by switching models. Their rules are written from the types.
   - Proposal: test them with hand-written events (section 8), and log every root `session.error` with the
     events around it in the first releases, so a real one can be turned into a fixture.

4. **Two MCP servers named `relay` (V18, section 5).** With config discovery on, a repository can declare its own
   server named `relay`. The spec approves a relay tool only when the tool call's `mcpConfigSource` is the one of
   the app's own registration; which of the two servers the runtime keeps was not run.
   - Proposal: a probe scenario with a `.mcp.json` in the workspace that names `relay`, before task 3.11 is closed.

5. **(review 2) The order of events and RPC answers (V22, section 3.5) is measured only in part.** A run on
   2026-12-03 (three prompts, GPT-6 Luna) showed: `user.message` echoes the send's `clientTurnId` (section 3.5
   now matches prompts by it); two sends that overlap are answered and run in the other order (so the backend
   chains sends); a `send()` that a clear or an abort cuts off rejects with "Plugin admission was canceled";
   `queue.clear`'s answer, that error and the `abort` event arrived in the order the runtime handled them. Not
   seen: a `send()` answer that arrives after its prompt's `user.message`, and which of clear and abort cut the
   send off. The rules no longer depend on the first; the second only decides an error text nobody shows.
   A later run (three prompts, Claude Haiku 5.5) added: a prompt sent at a turn's `assistant.idle` is answered
   after that turn's `session.idle` and runs; and a `disconnect()` during a turn ends the turn at once (section
   4.6). Not seen: the same send while background work holds the `session.idle` back.
   - Proposal: nothing before the cut-over; keep the measuring script's cases as a probe scenario when the probe
     is next extended.

6. **(review 2) An autonomous run was never observed (V23, section 3.5).** Autopilot is a value of the Mode
   select. The spec covers it with `busy` and by dropping injected user messages (`isAutopilotContinuation`,
   `source`), both from the types. Not known: when its idles come (`IdleData.mode` says the agent may go on after
   one), and whether a prompt resolves at the first idle while the run continues.
   - Proposal: one probe run in autopilot mode with a task of two steps, before task 3.5 is closed.

7. **(review 2) The mid-turn race that stays (section 4.2).** When the first turn ends between the backend's check
   and the runtime's handling of `interruptMainTurn`, the interrupt hits the second prompt's own turn; the user's
   new message is then shown as cancelled and has to be sent again. The abort event names no message, so the
   backend cannot tell which turn it hit.
   - Proposal: measure how wide the window is in the probe (`steering-tools` has the calls); if it shows up, send
     the interrupt only after the second prompt's `delivery` is known to be `queued`.
8. **(review 3) A deferred switch and a Stop (V24, section 6).** A switch made during a turn waits in the
   runtime's queue (`queueId`), and `cancel()` empties that queue. Whether the switch is dropped was not run.
   - Why it matters: the header would show a model the session never got.
   - Proposal: the rule of section 6 (a switch still pending at the idle is sent again) covers it either way;
     run it once in the live smoke test: a switch during a turn, Stop, then `getCurrent()`.

## B. Window and wording

1. A command that answers `completed` without a message (`/model` without input) gives the notice "/<name>:
   done." (section 4.3). The wording is a guess; the alternative is a line that says to use the Model select.
2. The "Default" entry of the Model select (O9): its name and tooltip are not decided.
3. The notice of a session that is open in another Copilot (section 4.1, O2) is new text; it has no UI check.
4. The titles of file tool cards are built from the SDK's generic label and the path (`Viewing <path>`); ACP's
   exact titles are known only from the app's test data. The UI checks of task 3.2 decide.

5. (review 2) `session.info` and `session.warning` (section 4.2): only the cancellation line is shown. The
   fixtures also have `fork`, `file_created` and `search_subagent_exploration_guidance`; which lines ACP showed
   besides the cancellation is not known.
6. (review 2) The confirm text of a truncate promises `events.jsonl.bak` (`renderer/app.js`); the SDK path writes
   no backup. The new wording is not written (task 3.24). **Done in `feat/sdk-history`:** the confirm says "This
   cannot be undone." (the README still names the backup: task 7.1).
7. (review 3) The tooltips of the header selects: ACP gave every option and value a `description`; the texts
   were never captured (the probe report holds values only). Only the model entries and the "Copilot" agent
   entry have one on the SDK path (section 6).
8. (review 3) The "200k" / "1M" labels of the Context select (`context-tier.mjs`) do not match the measured
   windows (872000 and 936000 tokens on the long tier, 272000 on the default tier of GPT-6 Luna).

## C. Small behaviour

1. Read from the types only, never run: the `approval` shapes of "allow for the session" for `write`, `read` and
   `mcp` (section 5); the statuses of a to-do row beyond a fresh one (section 3.4); `session.shutdown
   { shutdownType: "error" }` (section 4.6); `confirmation_required` and `deferred` answers of a model or mode
   switch (section 6).
2. `session.usage_info.tokenLimit` was 872000 for a Claude model on the default tier in one run, where the model
   list says 200000 for that tier. The context meter shows what the event says; why they differ is not known.
3. A resumed session has no `usage_update` until its next turn (`metadata.contextInfo()` is `null`); main reads
   the file for an idle session today, which the spec keeps (section 3.6). Whether the two figures agree after a
   compaction was not compared.
4. The stored `system.message` after the first user message is a valid cut position (section 7), so a cut "before
   the reply" of the first message leaves the user message with no system message; the next turn stores a new
   one. Seen once, on one model.
5. A sub-agent may run on another model than the session; its `session.model_change` and `session.usage_info`
   are dropped (root only). The usage code reads sub-agent usage from `events.jsonl` today; whether the SDK's
   file still has what it reads is part of task 3.27, not checked here.
6. `commands.list` was read in a repository with one skill. Company skills, plugin commands and a skill with its
   own `mode` or `allowDuringAgentExecution: true` were not seen.

7. (review 2) Whether `session.abort()` also stops background sub-agents and shells was not run
   (`cancelAllBackgroundAgents` exists). The renderer's `keepCardAtTurnEnd` rule assumes today's behaviour.
8. (review 2) A background sub-agent that ends while the main agent is idle was not seen (section 3.3); the
   `system.notification` and the turn it starts are known from a background shell only (`steering-immediate`).
9. (review 2) Thoughts of old turns in a replay (V20): what `session/load` showed that `getEvents()` does not,
   and the other way round, is left to the UI check of task 3.6.
10. (review 2) A turn-fatal error that carries no `originatingMessageId` would be shown as a notice while its
    prompt resolves `end_turn` at the idle (section 3.5 treats an error without the id as session-wide, from the
    types).
11. (review 2) `agent.list({ includeBuiltInAgents: false })`, the `add-timeline-entry` result and the `notice` of
    an `agent-prompt` are read from the types only.
12. (review 2) A session created with `inference.contextTier: "long_context"` and no model runs its first turn on
    the account's default model. Measured since (review 3): the `startup` model change carries the tier, and
    `getCurrent()` and a resume name model and tier. What happens when the default model has no long tier was
    not run (the `liveTier` rule shows what the runtime reports).
13. (review 3) A session approval for a request whose prompt is a `path` or `url` prompt (V25, section 5) is not
    offered. What the runtime would do with one was not run.
14. (review 3) A tier that arrives with `source: "plan_mode"` or `"agent"` (after the app's own `mode.set` or
    `agent.select`) is stored as if Copilot had changed it by itself (section 4.5).
15. (review 3) A model change drops an effort that was chosen during the same turn for the old model: the model
    switch names no effort, and the runtime carries the live one over (section 4.5).
16. (review 3) A person's answer on a card is sent without `approvedInteractively` or a `decisionContext`; the
    SDK's notes say that is how an answer counts for assisted approval (`allow_all: auto`). Phase 4.
17. (review 3) A server named `relay` in the user's own global MCP configuration passes the relay rule (its
    source is `"user"` too). Accepted.

## D. Tests and housekeeping

1. Not verifiable on this machine: the packaged app (V17, task 0.4), an MCP server that needs a login (V14), the
   session list with hundreds of sessions (V9), company agents and managed settings, a model without vision
   (V13), a switch to a model whose window is smaller than the conversation (V10; it can be run here with
   `--overflow`, at the cost of filling a context).
2. Every measurement is from Windows on ARM64, Copilot CLI 1.0.119, SDK 2.0.1. Nothing was run on Linux or macOS,
   or against the SDK's bundled runtime (1.0.114).
3. The scratch measurements behind sections 3.6, 4.3, 6 and 7 (a resume's `getEvents()`, a skill's command,
   ACP's raw config options, cut positions from the file) were made with throw-away scripts, not with the probe;
   only their results are in the spec. If one is doubted, the probe needs a scenario for it.
4. Section 10 lists the changes to the master plan; they are applied to the plan in the commit that follows the
   spec's merge. Until then the plan's task texts are older than this spec, and the spec wins.
5. (review 2) The cut-over's release notes must say: close the old release before the new one opens a session
   (V16: nothing blocks a second holder, and the histories diverge).
6. (review 2) Phase 1 was built against section 2 before it was final; the ACP backend has members the table
   does not (`kill()`, `close({ wait })`, `canSetContextTier()`, the lister's paging, `lingering`) and lacks
   `busy`. Task 1.7 adds `busy`; the rest goes with the ACP backend in 3.33.
7. (review 2) The three measurements of the second review were made with a throw-away script
   (`inference.contextTier`, the `switchTo` variants, a `cancelled` decision, `readPersistedEvents`), on one model
   each (GPT-6 Luna, Claude Haiku 5.5).
8. (review of task 3.5) `auto_mode_switch.requested`: after a rate limit the runtime may ask whether to switch
   models. Nothing in the design answers or forwards that request; a turn that waits for it would hang. Read from
   the types, never seen.
9. (review of task 3.5) A steering message of another client joins the app's running prompt; an error for it
   would fail the app's prompt. Accepted.
10. (review 3) The measurements of the third round were made with throw-away scripts (`spec6.mjs`: three prompts
    on GPT-6 Luna and the default model). Their logs are not in the repository; the facts are in sections 4.5 and
    6 with a **[run]** mark.
