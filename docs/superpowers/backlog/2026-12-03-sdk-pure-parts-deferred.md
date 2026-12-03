# SDK permissions, config options and history cut (pure parts of tasks 3.11, 3.12, 3.13, 3.20, 3.22): deferred findings

Branch `feat/sdk-pure-parts`: `electron/backend/sdk-permissions.mjs`, `sdk-config.mjs` and `history-cut.mjs`, three
modules without I/O that the SDK backend will call, and one line of `electron/usage.mjs` (a model `""` is read
like `auto`). Each was reviewed 2026-12-03 (Opus 5.5, high) and reviewed again after its fix round, the config
module a third time.

What the reviews changed: the backend only marks the relay's request and main approves it, after the keeper
refusal (a relay tool called during a keeper turn would otherwise have been approved with nobody there); a
session approval is offered only for a tool prompt and never against the prompt's own word; a model switch no
longer drops the long context of a session that follows the Settings default; every `switchTo` names the model,
the tier and the effort, on top of a switch that is still queued; a queued switch is counted, not matched; a cut
before a command's message removes its `skill.invoked`; an incomplete read of the stored events is refused.

Nothing here is wired yet: no backend calls these modules, and none of it was seen in a window.

What is open:

## A. Worth doing first

1. **The modules are right only if the backend keeps to their rules** (tasks 3.11, 3.13, 3.20, 3.22). From the
   reviews, for the briefs of those tasks:
   - Config, per handle: `tracked` (through `observe`), the last `getCurrent()`, and `pending` (`{ params, count }`
     or `null`).
   - The `state` of every `setCall` / `tierCall`: `modelId` is the live model (`currentModelId(current, tracked)`),
     never the header's value; `effort` is `getCurrent().reasoningEffort`; `tier` is `effectiveTier(override,
     default)`; `liveTier`; `pending`; `efforts` (the base model's list, the queued model's while `pending` is
     set); for a model change `targetEfforts` (the target model's list: without it a queued effort is dropped).
   - After every `model.switchTo` answer: `pending = pendingAfter(pending, call, answer)`, `tracked =
     observeResult(tracked, answer)`, and `outcomeOf` decides what the window sees (`deferred` shows the requested
     value). When the call throws: `pending = null`, and the error goes on to the window.
   - On every root live event: `observe`, `pendingSeen`, `tierEvent`; a config signal rebuilds with
     `buildConfigOptions({ …, pending })`. Stored events of a replay are never given to them.
   - At the root `assistant.idle` with `pending` still set: send `pending.params` once more, `pending =
     pendingAfter(null, thatCall, itsAnswer)`, rebuild from `getCurrent()`; a failure gives the "not changed"
     notice.
   - The Context select of main shows `pending?.params.contextTier ?? liveTier`. **Done in `feat/sdk-config`:**
     the handle's `liveTier` is that, and `withContextOption` takes it as a fourth parameter. The config rules
     above are followed by `SdkSession` there (`2026-12-03-sdk-config-deferred.md`).
   - Permissions: `decide(event, { relay: <the session has the relay>, start: translator.start(toolCallId) })`
     (`start()` gives the start in the event shape `decide` reads; `tool()` is the translator's flat record, which
     `decide` cannot read: the card would lose its owner and `relay` would always be false); the handle's
     `permission` event carries
     `relay`; main refuses during a keeper turn first, then answers a card marked `relay: true` with `allow_once`
     when the relay is on, and its title rule (`isRelayTool(title)`) approves nothing on this path.
   - History cut: the stored events are read with `sessions.readPersistedEvents`, forward, every page given to
     `completeSnapshot`; a cut is made only on its result.

2. **Three session approvals and one prompt kind were never run** (`sdk-permissions.mjs`, `sessionApproval`):
   the `approval` of a `write`, a `read` and an `mcp` request are read from the types; what the runtime does with
   a session approval for a `path` or `url` prompt is not known, so none is offered (V25 of the design).
   - Proposal: the live smoke test of task 3.32 approves one request of each kind for the session and checks
     that the next one does not ask.

3. **The stored order around a slash command is assumed** (`history-cut.mjs`, `messageStart`): the cut walks back
   over the `skill.invoked` events directly in front of the message. No fixture has a skill. If the runtime
   stores anything between the two (a hidden message with a `source`, a `session.info`), the walk stops and the
   kept history ends with a `skill.invoked` nobody answers, as it did before the fix.
   - Proposal: a fixture from the probe's `slash-commands` scenario with a skill; then walk back over what it
     shows.

## B. Window and wording

1. The header selects have no tooltips except the model entries and the "Copilot" agent entry
   (`sdk-config.mjs`, `buildConfigOptions`, `modelEntry`): ACP's `description` texts were never captured.
2. The "200k" / "1M" labels of the Context select (`context-tier.mjs`) do not match the measured windows (272000
   on the default tier of GPT-6 Luna; 872000 and 936000 on the long tier).
3. The permission card was not compared with ACP's (title, `rawInput`, option names): no recorded ACP request
   exists. A shell card now shows the request's `intention` where ACP's `rawInput` had its own text.
4. The request's sandbox-bypass fields are not shown on the card (`sdk-permissions.mjs`, `describe`). The app
   does not ask for sandbox bypass, so they should not arrive.

## C. Small behaviour

1. `sdk-permissions.mjs`, `resultFor`: a person's answer is sent without `approvedInteractively` and without a
   `decisionContext`; the SDK's notes say that is how an answer counts for assisted approval. Phase 4.
2. `sdk-permissions.mjs`, `isRelayRequest`: the start event's `mcpServerName` is compared with the request's
   server; the types say old events may carry a display name there and name `mcpConfigServerName` as the one to
   read. The worst case is a relay tool that shows a card.
3. `sdk-permissions.mjs`, `isRelayRequest`: a server named `relay` in the user's own global MCP configuration has
   the source `"user"` too and passes the rule. Accepted.
4. `history-cut.mjs`, `cutIndex`: a cut before a steering message leaves an open turn (fixture
   `steering-immediate`, index 15). The parity backend never steers; another client can.
5. `history-cut.mjs`, `isUserMessage`: records flagged `checkpoint: true` are not handled; if
   `readPersistedEvents` ever returns such copies of a `user.message`, the ordinals shift.
6. `history-cut.mjs`, `isInjected`: any `source` makes a message an injected one (seen: `agent-<uuid>` on a
   sub-agent's prompt). A runtime that stamped ordinary messages would make every cut "not found".
7. `history-cut.mjs`, `cutAt`: a history that does not start with `session.start` (a rotated journal, if there is
   such a thing) is refused.
8. `history-cut.mjs`, `completeSnapshot`: pages read backward cannot be told from pages read forward.
9. `sdk-config.mjs`, `tierEvent`: a tier that arrives with `source: "plan_mode"` or `"agent"` (after the app's own
   `mode.set` or `agent.select`) is stored as if Copilot had changed it by itself.
10. `sdk-config.mjs`, `pendingSeen`: a `source: "sdk"` change made by another SDK client of the session counts as
    a drain; and a drain that arrived after an applied answer ended `pending` would be counted against the next
    queue. The resend at the idle is then lost and the header shows the live values.
11. `sdk-config.mjs`, `pendingSeen`: "one event per queued switch" was measured for switches that change
    something. If a switch that changes nothing sends no event, the count stays up until the idle and the resend
    is a harmless repeat.
12. `sdk-config.mjs`, `setCall("model")`: that a deferred model switch carries over the effort of the moment of
    its call is derived from the measured rule, not measured.
13. `sdk-config.mjs`, `observe`: `session.model_deselected` (a provider withdrew the model) is read from the
    types only.

## D. Tests and housekeeping

1. Request kinds without a fixture are tested with hand-written events shaped like the SDK's types: `read`,
   `url`, `memory`, `custom-tool`, `hook` and the extension kinds; so are the `path` prompt, a moved file and a
   sub-agent's skill.
2. Code that no test can reach or tell apart: the `idx <= 0` guard of `history-cut.mjs` `cutAt` (the
   `session.start` check comes first); the `!TOOL_PROMPT[request.kind]` test of `sessionApproval`.
3. The measurements behind the config rules were made with throw-away scripts (three prompts on Copilot Pro);
   their logs are not in the repository, the sequences are written out in `sdk-config.test.mjs`.
4. Everything ran on Windows on ARM64 only.
