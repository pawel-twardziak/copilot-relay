# Copilot SDK 2.0.1: API notes for the ACP to SDK migration

**Task:** 0.1 of `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`.

**What this is:** the exact calls, option names and event fields the migration will use, read from the type
definitions of `@microsoft/copilot-sdk` 2.0.1. It answers the open question V1 of the plan and narrows V2 to V17.

**What this is not:** proof of behaviour. Everything here is **[types]**: the definition says so. Nothing in this file
was run. A row marked **run needed** stays open until a probe run shows it. All generated RPC types carry
`@experimental`.

**Source:** `https://registry.npmjs.org/@microsoft/copilot-sdk/-/copilot-sdk-2.0.1.tgz`, sha512 equal to the
`integrity` in `electron/package-lock.json`. Files read: `dist/generated/rpc.d.ts` (48 103 lines; the method tables
`createServerRpc` at line 43764 and `createSessionRpc` at line 45180), `dist/generated/session-events.d.ts`
(17 365 lines), `dist/types.d.ts`. `client.d.ts` and `session.d.ts` were read earlier. To look a type up after
`npm ci --prefix electron`: `electron/node_modules/@microsoft/copilot-sdk/dist/generated/rpc.d.ts`.

`SDK_PROTOCOL_VERSION = 4`, `COPILOT_CLI_VERSION = "1.0.114"` (the CLI the SDK was built against).

---

## 1. What the types change in the plan

| # | Finding | Plan rows and tasks |
|---|---|---|
| F1 | **Rename is a call:** `session.rpc.name.set({ name })` (1 to 100 characters), `name.get()`. A new session can be named at creation (`CreateSessionOptions.name`), a fork too (`sessions.fork({ name })`). No `/rename` prompt, no reply line to swallow. | A14, A18; 3.14, 3.26 |
| F2 | **Compaction is a call with a result:** `session.rpc.history.compact({ customInstructions?, trigger? })` returns `{ success, tokensRemoved, messagesRemoved, summaryContent? }`. No `/compact` prompt, no search for "Compacted" in the reply. | A6; 3.15 |
| F3 | **Slash commands have their own calls:** `session.rpc.commands.list(...)`, `commands.invoke({ name, input })`, `commands.enqueue({ command: "/compact" })`. The command popup does not depend on whether a prompt that starts with `/` is run (V2). | 3.4, new task for the popup |
| F4 | **"Interrupt and run what I just sent" exists:** `session.rpc.interruptMainTurn({ flushQueued: true })` keeps the queued prompts and runs them as the next turn. That is today's mid-turn behaviour without an emulation by `abort()` + `send()`. Real steering also has calls: `send({ mode: "immediate" })`, `queue.sendNow({ id })`. | B14; 3.30, 4.7 |
| F5 | **The session list with names:** `client.rpc.sessions.list(...)` returns entries with `name` (the user-set name) and `summary`. The SDK-level `client.listSessions()` drops `name`. `metadataLimit` loads full metadata only for the newest N sessions. | A2; 3.17 |
| F6 | **The plan is a file, not a list of entries:** `session.rpc.plan.read()` gives `{ exists, content, path }`; the event `session.plan_changed` carries only `operation`. The to-do list is separate: `session.todos_changed` (no data) plus `plan.readSqlTodos()`. The `plan` update the renderer reads today (`entries`) has to be built from the to-dos. | 3.4 |
| F7 | **Tool events carry more than ACP gave:** `toolTitle`, `mcpServerName`, `mcpToolName`, `shellToolInfo.possiblePaths` at start; `fileEdits: [{ kind, path }]` at completion; a write permission request carries a unified `diff` and before/after previews. | 3.2, 3.28 |
| F8 | **The cache expiry is in the usage event:** `assistant.usage.cacheExpiresAt`, with `cacheReadTokens` and `cacheWriteTokens`. A candidate for the cache keeper's input. | 3.29, backlog |
| F9 | **Without a permission handler the types say "left pending"**, to be answered by `rpc.permissions.handlePendingPermissionRequest`. The probe thread recorded "refused at once". The two disagree: run needed. | A8; 3.11 |
| F10 | **Session options can be patched on a live session:** `session.rpc.options.update(patch)` accepts `instructions`, `agents`, `mcp`, `workingDirectory`, `model` and more, but has no `systemMessage` field. A prompt given through `instructions` may be changeable without a resume; one given through `systemMessage` is not. | A23; 3.18, 3.21 |
| F11 | **In-use detection exists:** `client.rpc.sessions.checkInUse({ sessionIds })` and `alreadyInUse` in the `session.resume` event. | V16 |
| F12 | **A mode change can also ask for a compaction decision:** `mode.set` returns `confirmation` like `model.switchTo`. | 3.13, 4.1 |

---

## 2. The open questions after the types

| # | Answer from the types | Still needs a run |
|---|---|---|
| V1 | Sections 3 and 4 below. | no |
| V2 | Commands are listed and run by `session.rpc.commands.*` (F3). The event `commands.changed` carries `{ name, description? }[]`. | whether `send({ prompt: "/x" })` runs a command (only to know what to forbid); what `commands.invoke` returns for a prompt file and for a skill |
| V3 | F1, F2. Events: `session.title_changed { title }`, `session.compaction_start`, `session.compaction_complete { success, preCompactionTokens, postCompactionTokens, trigger }`. | whether `name.set` emits `session.title_changed`; `history.compact` during a turn |
| V4 | `systemMessage` and `instructions` are in `SessionOptionsBase`, so `resumeSession` accepts both. F10. | whether a resumed session uses the new value; whether `options.update({ instructions })` takes effect on the next turn |
| V5 | `session.resume` data has `contextTier` and `selectedModel`; `rpc.model.getCurrent()` returns `contextTier`. A tier-only change is `switchTo` with the same `modelId` and another `contextTier`; `runCompactionPreflight: true` makes the check run for "unchanged selections while idle". | that the tier survives a resume; the tier-only switch |
| V6 | Decision kinds in section 3.4. `resumeSession({ continuePendingWork: true })` keeps open permission prompts waiting for an RPC answer. | an answer after minutes; what an open request becomes on `abort()` |
| V7 | `send.mode`: `"immediate"` "interjects during an in-progress turn". `user.message.data.delivery`: `idle`, `steering`, `queued`. F4. | steering in a turn with tool calls; the event order of `interruptMainTurn({ flushQueued: true })` |
| V8 | F6. Leaving plan mode: handler `interaction.onExitPlanModeRequest`, or the event `exit_plan_mode.requested { requestId, summary, planContent, actions, recommendedAction }` answered by `rpc.ui.handlePendingExitPlanMode`. | what happens with neither; the shape of `plan.readSqlTodos()` rows in practice |
| V9 | F5. Entry fields in section 3.1. | speed with hundreds of sessions; `name` after `name.set` |
| V10 | `runCompactionPreflight` (see V5) is the candidate cause and fix of the silent switch. | yes |
| V11 | `client.rpc.sessions.bulkDelete({ sessionIds })`: "close, deactivate, and delete from disk". `client.deleteSession(id)` at the SDK level. | rows in `session-store.db`; deleting a connected session |
| V12 | Fork: `toEventId` is exclusive ("only events before this ID"). Truncate: "this event and all events after it are removed". `history.listRewindPoints()` lists root user turns with `eventId`. `history.rewind({ eventId, mode })` can also restore files. | the three cut positions on a history with tools and a compaction |
| V13 | Attachment types in section 3.2. | yes |
| V14 | Events `mcp.oauth_required`, `mcp.oauth_completed`, `session.mcp_server_status_changed`; calls `session.rpc.mcp.oauth.*`. | yes |
| V15 | `client.onLifecycle`, `session.shutdown { shutdownType: "routine" \| "error", errorReason? }`. | yes |
| V16 | F11. | yes |
| V17 | nothing in the types | yes |

---

## 3. Calls

`client.rpc` is the server-level table, `session.rpc` the session-level one. `?` marks an optional field.

### 3.1 Runtime, account, session list (plan rows A1, A2, A3, A16, A20, A21, A26)

| Call | Parameters | Result |
|---|---|---|
| `client.getStatus()` | | `{ version, protocolVersion }` |
| `client.getAuthStatus()` | | `{ isAuthenticated, authType?, host?, login?, statusMessage? }` |
| `client.rpc.account.getCurrentAuth()` | | `{ authInfo?, authErrors? }` |
| `client.rpc.sessions.list` | `{ source?: "local" \| "remote" \| "all", metadataLimit?, filter?: { cwd?, gitRoot?, repository?, branch? }, includeDetached? }` | `{ sessions }`, newest first |
| `client.rpc.sessions.fork` | `{ sessionId, toEventId?, name? }` | `{ sessionId, name? }` |
| `client.rpc.sessions.close` | `{ sessionId }` | `{}` |
| `client.rpc.sessions.bulkDelete` | `{ sessionIds }` | `{ freedBytes: { [id]: number } }`; a failed id is left out |
| `client.rpc.sessions.checkInUse` | `{ sessionIds }` | `{ inUse: string[] }` |
| `client.rpc.sessions.readPersistedEvents` | `{ sessionId, cursor?, max? (1 to 1000, default 200), direction? }` | `{ events, cursor, hasMore, cursorStatus }`: history without connecting the session |
| `client.rpc.commands.list()` | | `{ commands }` |
| `client.rpc.runtime.shutdown()` | | |

A local session entry: `{ sessionId, startTime, modifiedTime, summary?, name?, clientName?, lastClientName?,
isRemote: false, isDetached?, context?: { cwd, gitRoot?, repository?, branch? } }`. Times are ISO strings here
(`client.listSessions()` converts them to `Date` and drops `name`).

### 3.2 Create, resume, send (A10, A11, A12, A13)

`client.createSession(options)` and `client.resumeSession(id, options)` share `SessionOptionsBase`:
`clientName`, `model`, `workingDirectory`, `enableConfigDiscovery`, `systemMessage: { mode?: "append", content? }`,
`instructions: { directories?, skipCustomInstructions?, organizationText? }`, `agents`, `skills`, `mcp: { servers?,
disabledServers? }`, `permissions: { onRequest?, mode?: "manual" | "assisted" | "allow-all" }`,
`interaction: { onUserInputRequest?, onExitPlanModeRequest?, onElicitationRequest?, commands? }`,
`events: { streaming?, includeSubAgentStreamingEvents?, onEvent? }`, `filesystem`, `state`, `github`.

- Create only: `sessionId?`, `name?`, `filesystem.trustWorkingDirectory`.
- Resume only: `continuePendingWork?` (default false: open tool calls and permission prompts count as interrupted),
  `suppressResumeEvent?`, `allowTranscriptRecovery?`.

`session.send(options)` (the SDK wrapper of `session.rpc.send`) returns the message id. Options: `prompt`,
`displayPrompt?`, `attachments?` (`file { path }`, `directory { path }`, `selection`, `blob { data, mimeType,
displayName? }`), `mode?: "enqueue" | "immediate"`, `agentMode?: "interactive" | "plan" | "autopilot" | "shell"`,
`source?`, `clientTurnId?`. `rpc.send` adds `prepend?`, `billable?`, `wait?`.

| Call | Parameters | Result |
|---|---|---|
| `session.rpc.abort` | `{ reason? }` | `{ success, error? }` |
| `session.rpc.interruptMainTurn` | `{ flushQueued? }` | `{ interrupted }`; background agents stay alive |
| `session.rpc.metadata.isProcessing()` | | `{ processing }` |
| `session.rpc.suspend()`, `session.rpc.shutdown({ type?, reason? })` | | |
| `session.rpc.options.update` | a patch (F10) | `{ success }` |

### 3.3 Queue (B14)

| Call | Parameters | Result |
|---|---|---|
| `queue.pendingItems()` | | `{ items: [{ id, messageId?, kind, displayText, agentMode, source? }], steeringMessages, inFlightSteeringCount?, withdrawableTurnMessageId? }` |
| `queue.withdrawMessage` | `{ messageId, expectedPrompt }` | `{ removed, interrupted }`; can take back the message of a running turn the model has not answered |
| `queue.sendNow` | `{ id }` | `{ steered }` |
| `queue.appendSteering` | `{ messageId, expectedPrompt, agentMode, prompt, displayPrompt, attachments }` | `{ updated }` |
| `queue.removeMostRecent()`, `queue.clear()`, `queue.removeAt`, `queue.updateText`, `queue.moveItem`, `queue.setDrainPaused` | | |

`messageId` is what `send` returned; `id` is the queue item's own id.

### 3.4 Permissions (A8, A24)

The handler: `permissions.onRequest(request, invocation)` with `invocation = { sessionId, promptRequest? }`. It
returns a decision, or `{ kind: "no-result" }` and the decision goes through the RPC.

| Call | Parameters | Result |
|---|---|---|
| `permissions.handlePendingPermissionRequest` | `{ requestId, result, decisionContext? }` | `{ success }`; false when already settled |
| `permissions.pendingRequests()` | | `{ items: [{ requestId, request }] }` |
| `permissions.getMode()`, `permissions.setMode({ mode })` | | `{ mode }`, `{ success, mode }` |
| `permissions.resetSessionApprovals({ includeLocation? })` | | |
| `permissions.modifyRules` | `{ scope: "session" \| "location", add?, remove?, removeAll? }`, a rule is `{ kind, argument }` | |

Decisions (`result`):

| `kind` | Extra fields |
|---|---|
| `approve-once` | |
| `approve-for-session` | `approval?`: `{ kind: "commands", commandIdentifiers }`, `{ kind: "read" }`, `{ kind: "write" }`, `{ kind: "mcp", serverName, toolName \| null }` (null covers the whole server); `domain?` for URL prompts |
| `approve-read-only-for-session` | `directories` |
| `approve-for-location` | `approval`, `locationKey` |
| `approve-permanently` | `domain` (URL prompts only) |
| `reject` | `feedback?` |
| `user-not-available` | |

Requests (`request.kind`), with the fields a card needs:

| `kind` | Fields |
|---|---|
| `shell` | `fullCommandText`, `intention`, `commands: [{ identifier, readOnly }]`, `possiblePaths`, `possibleUrls`, `hasWriteFileRedirection`, `canOfferSessionApproval`, `warning?`, `toolCallId?` |
| `write` | `fileName`, `diff` (unified), `intention`, `newFileContents?`, `fileEdits?` (before and after text), `canOfferSessionApproval`, `toolCallId?` |
| `read` | `path`, `intention`, `toolCallId?` |
| `mcp` | `serverName`, `toolName`, `toolTitle`, `args?`, `readOnly`, `toolCallId?` |
| others | `url`, `memory`, `custom-tool`, `hook`, `workflow`, extension kinds: a generic card |

Every request may carry `managedApprovalRequired`: company policy demands a person's answer, so the app must not
answer such a request by itself (relay tools included).

The prompt form (`invocation.promptRequest`, also in the event) has kinds `commands` (with `commandIdentifiers`),
`write`, `read`, `mcp`, `url`, `memory`, `custom-tool`, `path` (`paths`, `accessKind`), `hook`.

### 3.5 Model, mode, agent (A17, A22)

| Call | Parameters | Result |
|---|---|---|
| `model.list({ skipCache? })` | | `{ list: JsonValue[], modelPriceCategories?, providers? }`: entries are untyped; `client.listModels()` is the typed list |
| `model.getCurrent()` | | `{ modelId?, reasoningEffort?, contextTier? }` |
| `model.switchTo` | `{ modelId, contextTier?: "default" \| "long_context", reasoningEffort?: string \| null, compactionDecision?, runCompactionPreflight?, requireAvailable? }` | `{ status?, modelId?, deferred?, queueId?, confirmation?: { targetModelDisplayName, currentTokens, targetLimit, longContextLimit? }, message?, warning?, modelState? }` |
| `model.setReasoningEffort({ reasoningEffort })` | | `{ reasoningEffort }` |
| `mode.get()` | | `"interactive" \| "plan" \| "autopilot"` |
| `mode.set({ mode, expectedMode?, compactionDecision? })` | | `{ status, modelChanged, modeApplied?, confirmation?, message?, warning? }` |
| `agent.list({ includeBuiltInAgents?, includePrompt? })` | | `{ agents: [{ id, name, displayName, description, source?, userInvocable?, model? }] }` |
| `agent.select({ name })` | | `{ agent }` |
| `agent.deselect()` | | nothing |
| `agent.getCurrent()` | | `{ agent \| null }` |

- `switchTo` during a turn is deferred: `deferred: true` and the model changes when the queue reaches it. The app
  must not show the new model as active until `session.model_change` arrives.
- `longContextLimit` is present only when the long tier fits the conversation and policy allows it: that is the
  condition for offering "long context" in the dialog of task 4.1.
- An agent has `id` ("the stable selection identifier") and `name`; `agent.select` takes `name`.

### 3.6 Name, compaction, history, plan, commands, context (A6, A14, A20)

| Call | Parameters | Result |
|---|---|---|
| `name.get()` | | `{ name \| null }` |
| `name.set({ name })` | | nothing |
| `history.compact` | `{ customInstructions?, trigger?: "manual" \| "model_switch", tokenLimit? }` | `{ success, tokensRemoved, messagesRemoved, summaryContent?, contextWindow? }` |
| `history.abortManualCompaction()`, `history.cancelBackgroundCompaction()` | | |
| `history.truncate({ eventId })` | | `{ eventsRemoved, checkpointCleanupFailed? }` |
| `history.listRewindPoints()` | | `{ points: [{ eventId, userMessage, timestamp, canRestoreFiles, fileCount }], unavailableReason? }` |
| `history.rewind({ eventId, mode: "conversation" \| "conversation-and-files" })` | | `{ outcome, eventsRemoved?, restoredFiles, skippedFiles, error? }` |
| `plan.read()` | | `{ exists, content, path }` |
| `plan.readSqlTodos()` | | to-do rows |
| `commands.list({ includeBuiltins?, includeSkills?, includeClientCommands? })` | | `{ commands: [{ name, aliases?, description, kind: "builtin" \| "skill" \| "client", input?, allowDuringAgentExecution }] }` |
| `commands.invoke({ name, input? })` | | a result with `kind`: `text { text, markdown? }`, `agent-prompt { prompt, displayPrompt, mode? }`, `completed { message? }`, and `select-subcommand`, `add-timeline-entry`, `show-dialog`, `set-model`, `set-plan-model` |
| `commands.enqueue({ command, displayText? })` | | `{ queued, queueId }` |
| `commands.execute({ commandName, args })` | | `{ error? }` |
| `metadata.contextInfo({ promptTokenLimit: 0, outputTokenLimit: 0 })` | | `{ contextInfo: { totalTokens, limit, systemTokens, conversationTokens, toolDefinitionsTokens, compactionThreshold } \| null }` |
| `usage.getMetrics()` | | session totals |

`commands.invoke` with `kind: "agent-prompt"` does not send anything: the client sends `prompt` itself and shows
`displayPrompt`.

### 3.7 Questions and plan-mode exit (tasks 4.4, 4.5)

| Path | Shape |
|---|---|
| handler `interaction.onUserInputRequest(request)` | request `{ question, choices?, allowFreeform?, requestId? }`, answer `{ answer, wasFreeform }` |
| event `user_input.requested` + `ui.handlePendingUserInput({ requestId, response: { answer, wasFreeform } })` | result `{ success }` |
| handler `interaction.onExitPlanModeRequest(request)` | request `{ summary, planContent?, actions, recommendedAction, requestId? }`, answer `{ approved, selectedAction?, feedback? }` |
| event `exit_plan_mode.requested` + `ui.handlePendingExitPlanMode({ requestId, response: { approved, selectedAction?, autoApproveEdits?, feedback? } })` | actions: `exit_only`, `interactive`, `autopilot`, `autopilot_fleet` |

---

## 4. Events

Envelope of every event: `{ id, timestamp, parentId, type, data, agentId?, ephemeral?, checkpoint? }`. `agentId` is
absent for the main agent. `ephemeral` events are not written to `events.jsonl`. `parentId` is the previous event.

### 4.1 Turn and text (tasks 3.1, 3.5)

| Event | Data fields the translator uses |
|---|---|
| `user.message` | `content`, `messageId?`, `delivery?: "idle" \| "steering" \| "queued"`, `source?`, `attachments?`, `agentMode?`, `turnId?`, `clientTurnId?`, `isAutopilotContinuation?` |
| `assistant.turn_start`, `assistant.turn_end` | `turnId`, `model?`, `parentToolCallId?` (set for a sub-agent's turn) |
| `assistant.message_delta` | `messageId`, `deltaContent` |
| `assistant.message` | `messageId`, `content`, `model?`, `toolRequests?: [{ toolCallId, name, arguments?, toolTitle?, mcpServerName?, mcpToolName?, intentionSummary? }]`, `phase?`, `reasoningText?` |
| `assistant.reasoning_delta` | `reasoningId`, `deltaContent` |
| `assistant.reasoning` | `reasoningId`, `content` |
| `assistant.streaming_delta` | `totalResponseSizeBytes` |
| `assistant.usage` | `model`, `inputTokens?`, `outputTokens?`, `cacheReadTokens?`, `cacheWriteTokens?`, `cacheExpiresAt?`, `cost?`, `reasoningTokens?`, `copilotUsage?`, `finishReason?`, `maxPromptTokens?` |
| `session.idle` | `aborted?`, `mode?` |
| `abort` | `reason: "user_initiated" \| "remote_command" \| "user_abort" \| "autopilot_credit_limit"` |
| `session.error` | `errorType`, `message`, `statusCode?`, `errorCode?`, `originatingMessageId?` |
| `session.task_complete` | `success?`, `summary?`, `reason?` |

The prompt's result: `session.idle` without `aborted` is `end_turn`; with `aborted: true` (or after `abort`) it is
`cancelled`; `session.error` rejects. Which of `abort` and `session.idle` arrives, and in what order, is a run item.

### 4.2 Tools and sub-agents (tasks 3.2, 3.3)

| Event | Data fields |
|---|---|
| `tool.execution_start` | `toolCallId`, `toolName`, `toolTitle?`, `arguments?`, `mcpServerName?`, `mcpToolName?`, `readOnly?`, `shellToolInfo?: { displayCommand?, possiblePaths, hasWriteFileRedirection }`, `turnId?` |
| `tool.execution_progress` | `toolCallId`, `progressMessage` |
| `tool.shell_output` | `toolCallId`, `text`, `stream?`, `sequence` |
| `tool.execution_complete` | `toolCallId`, `success`, `result?: { content, detailedContent?, contents? }`, `error?: { message, code? }`, `fileEdits?: [{ kind: "create" \| "edit" \| "delete", path }]`, `shellExecution?`, `isUserRequested?` |
| `subagent.started` | `toolCallId`, `agentName`, `agentDisplayName`, `agentDescription`, `agentType?`, `model?`, `parentId?` |
| `subagent.completed` | `toolCallId`, `agentName`, `durationMs?`, `totalTokens?`, `totalToolCalls?`, `cancelled?` |
| `subagent.failed` | `toolCallId`, `agentName`, `error` |
| `subagent.selected`, `subagent.deselected` | `agentName`, `agentDisplayName`, `tools` |
| `skill.invoked` | `name`, `path`, `description?`, `trigger?` |

For the translator: the relay tools are recognised by `mcpServerName === "relay"` and `mcpToolName`, not by a title.
The paths of an edit come from `fileEdits` at completion and from `shellToolInfo.possiblePaths` at start. Whether
`result.detailedContent` holds the diff of an edit is a run item; the write permission request does hold it.

### 4.3 Permissions and requests (tasks 3.11, 4.4, 4.5)

| Event | Data fields |
|---|---|
| `permission.requested` | `requestId`, `permissionRequest` (section 3.4), `promptRequest?`, `permissionMode?`, `resolvedByHook?`, `ownerAgentId?` |
| `permission.completed` | `requestId`, `result`, `toolCallId?`, `decisionSource?` |
| `user_input.requested` | `requestId`, `question`, `choices?`, `allowFreeform?`, `toolCallId?` |
| `user_input.completed` | `requestId`, `answer?`, `wasFreeform?` |
| `exit_plan_mode.requested` | `requestId`, `summary`, `planContent`, `actions`, `recommendedAction`, `model?` |
| `exit_plan_mode.completed` | `requestId`, `approved?`, `selectedAction?`, `feedback?` |

### 4.4 Session state (tasks 3.4, 3.12, 3.16, 3.20)

| Event | Data fields |
|---|---|
| `session.start` | context and configuration of the new session |
| `session.resume` | `eventCount`, `resumeTime`, `selectedModel?`, `contextTier?`, `reasoningEffort?`, `alreadyInUse?`, `sessionWasActive?`, `context?` |
| `session.shutdown` | `shutdownType: "routine" \| "error"`, `errorReason?`, `currentModel?`, `currentTokens?`, metrics |
| `session.title_changed` | `title` |
| `session.usage_info` | `currentTokens`, `tokenLimit`, `conversationTokens?`, `systemTokens?`, `toolDefinitionsTokens?`, `messagesLength`, `isInitial?` |
| `session.model_change` | `newModel`, `previousModel?`, `contextTier?`, `reasoningEffort?`, `cause?`, `source?` |
| `session.mode_changed` | `newMode`, `previousMode` |
| `session.plan_changed` | `operation: "create" \| "update" \| "delete"` |
| `session.todos_changed` | none |
| `commands.changed` | `commands: [{ name, description? }]` |
| `session.compaction_start` | `trigger?: "threshold" \| "context_limit_retry" \| "manual" \| "memory_pressure" \| "model_switch"`, `currentTokens?`, `tokenLimit?` |
| `session.compaction_complete` | `success`, `preCompactionTokens?`, `postCompactionTokens?`, `tokensRemoved?`, `messagesRemoved?`, `summaryContent?`, `error?`, `trigger?` |
| `session.truncation` | `tokensRemovedDuringTruncation`, `messagesRemovedDuringTruncation`, `performedBy` |
| `command.queued`, `command.execute`, `command.completed` | `requestId`; `command` on the first two; `commandName`, `args` on `command.execute` |
| `pending_messages.modified` | none: read `queue.pendingItems()` |
| `session.custom_agents_updated`, `session.mcp_servers_loaded`, `session.mcp_server_status_changed`, `session.skills_loaded`, `session.tools_updated`, `session.permissions_changed` | refresh the matching list |

---

## 5. What the probe scenarios of tasks 0.3 must show

Each line is one observation with the call that produces it.

| Scenario | Observations |
|---|---|
| `slash-commands` (0.3a) | `commands.list()` contents on the company account (built-in, skills, prompt files); `commands.invoke` result kinds for `/compact`, a skill, a prompt file; what `send({ prompt: "/compact" })` does |
| `rename-compact` (0.3b) | `name.set` then `name.get`, `sessions.list` entry, events emitted; `history.compact` result and events, and the context size after it |
| `prompt-resume` (0.3c) | a marker in `systemMessage` and another in `instructions.directories`, changed between two resumes; `options.update({ instructions })` on a live session |
| `tier-persist` (0.3d) | `getCurrent().contextTier` after `switchTo(long_context)`, after `disconnect` + `resumeSession`, after a runtime restart; `session.resume` data |
| `permission-wait`, `permission-abort` (0.3e) | an answer after 5 minutes through the handler and through the RPC; `abort()` with an open request: `permission.completed` result, `session.idle` data; no handler at all (F9) |
| `steering-tools` (0.3f) | `send({ mode: "immediate" })` during a turn with shell calls: `delivery` of the `user.message`; `queue.sendNow`; `interruptMainTurn({ flushQueued: true })` with one queued prompt: event order |
| `plan-mode` (0.3g) | `mode.set("plan")`, a turn, `plan.read()`, `plan.readSqlTodos()`, events; the exit request with a handler, with the RPC, with neither |
| `list-metadata` (0.3h) | `rpc.sessions.list` time and entry fields with and without `metadataLimit`; count of sessions |
| `model-overflow` (0.3i) | the resumed original after a runtime restart; the same with `runCompactionPreflight: true` |
| `cleanup` (0.3j) | `deleteSession` and `bulkDelete`: folder, rows in `session-store.db`; deleting a connected session |
| `cut-positions` (0.3k) | `fork({ toEventId })` and `truncate({ eventId })` for the id of a user message, of the first event after it, of the next user message; with tool calls; after a compaction; `listRewindPoints()` |
| `attachments` (0.3l) | an image blob with a model without vision; a blob of several megabytes |
| `runtime-death`, `two-runtimes` (0.3m) | kill the runtime with two sessions connected: what `client` and the sessions report; `checkInUse` and `session.resume.alreadyInUse` with the session open in a second runtime and in ACP |
| any turn scenario | the full event list of one turn with an edit, to fill the tool mapping: `toolName`, `arguments`, `result.detailedContent`, `fileEdits` per built-in tool |

## 6. Results of the first run of the migration scenarios (2026-12-03)

Run on the development machine, not on the company PC: Windows 11 on ARM64, SDK 2.0.1, installed Copilot CLI
1.0.119 (protocol 4), a personal account on the free plan with the single model `auto` (it resolved to a model
that edits with `apply_patch`). So nothing here says anything about company agents, skills, policies, a long
context tier or a choice of model; those rows wait for a company run. Reports: `scripts/sdk-probe/results/`
(git-ignored) `20261202-230843` (free), `-231014`, `-231124`, `-232632` and one more run of `slash-commands`.

About 70 prompts and eight compactions used 6 of the account's 200 monthly chat requests.

| Question | Answer of the run | For the plan |
|---|---|---|
| V2 slash commands | `commands.list` gives 34 built-in commands with `name`, `description`, `kind`, `input`, `allowDuringAgentExecution`, `aliases`; no `commands.changed` event arrived. `commands.invoke({ name: "compact" })` compacts and returns `{ kind: "text", text }`. A prompt with the text `/compact` is **sent to the model as plain text**. `commands.enqueue({ command: "/compact" })` answers `queued: true` and then nothing happens (no queue item, no command event, no compaction within a minute). | 3.9a is required, not optional: a slash command typed in the app must go through `commands.invoke`. Read the list with `commands.list` (3.4). Do not use `commands.enqueue`. |
| V3 rename, compaction | A session created with `name` is stored and listed without a turn. `name.set` renames, emits `session.title_changed`, and the name survives a resume. An empty name and a name over 100 characters are refused with a message. `history.compact` returns `success`, `messagesRemoved`, `tokensRemoved`, `summaryContent`, `contextWindow`; events `session.compaction_start` and `session.compaction_complete` (with `outcome`, token counts, `compactionTokensUsed`). The context is kept afterwards. Called during a running turn it answered after 8 s with `success: true`. On a small conversation `tokensRemoved` was 0 and the context grew slightly. | 3.14 and 3.15 as planned. The keeper must not read `tokensRemoved` as "worth it". |
| V4 prompt on resume | A different `systemMessage` given to `resumeSession` replaces the old one; without one the session has none (the prompt is not stored with the session). The same for `instructions.directories`. `options.update({ instructions })` changes the prompt of a live session. | 3.7, 3.8: pass the session prompt on every create and resume. 3.21: a prompt change can go through `options.update`, no resume needed. |
| V5 tier | not answered: the account has no model with a long context tier (`tier-persist` skipped). | company run |
| V6 permissions | An approval after 330 s works through the handler, and through `handlePendingPermissionRequest` after the handler returned `no-result` (`pendingRequests` lists the request meanwhile). **A session without a permission handler gets no `permission.requested` event at all: the tool call fails at once** with "Permission denied and could not request permission from user". `abort()` with an open request ends the turn: `permission.completed { result: { kind: "cancelled", reason: "Session aborted" } }`, then `abort`, `session.idle { aborted: true }`; nothing stays pending, a late answer returns `success: false`, the next turn works. | 3.11: always register a handler; to answer later, return `no-result` and answer by RPC. The types' "left pending" (F9) is wrong for this runtime. Stop with a card on screen needs no extra call. |
| V7 mid-turn messages | `send({ mode: "immediate" })` during tool calls arrives as `user.message { delivery: "steering" }` after the running tool call, and the answer follows it. `queue.sendNow({ id })` returns `steered: true` and delivers the same way. `interruptMainTurn({ flushQueued: true })` returns `interrupted: true`; events `agent.interrupted`, `assistant.turn_end`, `abort { reason: "user_abort" }`, then the queued message as a new turn (its answer came 2.6 s after the call), one `session.idle` at the end. | 3.30 as planned (`send` with `enqueue`, then `interruptMainTurn`). Steering is available for a later feature. |
| V8 plan mode | `mode.set({ mode: "plan" })` returns `status: "unchanged"`, `modeApplied: true` and emits `session.mode_changed`. The plan is a file `plan.md` in the session's `session-state` folder, read by `plan.read()`; **no `session.plan_changed` event came** (the model wrote the file with `apply_patch`). To-dos are rows of `plan.readSqlTodos()` (`id`, `title`, `description`, `status`, `createdAt`), with `session.todos_changed`. With a handler, the model's `exit_plan_mode` tool calls `onExitPlanModeRequest` (`summary`, `planContent`, `actions: ["autopilot", "interactive", "exit_only"]`, `recommendedAction`) and also emits `exit_plan_mode.requested` and `.completed`; a refusal keeps plan mode. **Without a handler the model never called `exit_plan_mode`** in two runs (tools used: `apply_patch`, `sql`), so the tool is most likely not offered: no request, the turn just ends in plan mode. | 3.4: read the plan with `plan.read()` after tool calls and at the end of a turn, not on `session.plan_changed`. 4.5: the handler must be registered at session creation for the request to exist at all. |
| V9 session list | `rpc.sessions.list` entries: `sessionId`, `startTime`, `modifiedTime` (strings), `summary`, `name`, `lastClientName`, `isRemote`, `isDetached`, `context`. `client.listSessions()` has `Date` objects and no `name`. Speed is not measured: this machine has one stored session. | 3.17 uses `rpc.sessions.list`. Speed: company run. |
| V10 model overflow | not run (opt-in, and the account has one model). | company run |
| V11 delete | `deleteSession` removes the folder, the list entry and every row in `session-store.db` (`sessions`, `turns`, `assistant_usage_events`, `search_index`). It is accepted on a connected session; later calls on that session fail with "Session not found". `sessions.bulkDelete` does the same and reports freed bytes. | 3.25: the app's own `forgetInStore` is not needed on the SDK path. |
| V12 cut positions | Event ids are kept in a fork. `fork({ toEventId })` and `history.truncate({ eventId })` both cut **before** the named event, for a user message and for `assistant.turn_start`, with a tool call inside the turn. **`getEvents()` of a live session also returns events that are not stored** (`system.message`, one after each user message): `fork` refuses such an id ("Event ... not found in session"). After a compaction `getEvents()` still returns the old messages; a fork at a message from before the compaction works and the copy remembers only what was before the cut; a truncate there removes the compaction as well. `listRewindPoints` lists the user messages by event id. | 3.22: "before a message" = the id of its `user.message`; "before its reply" = the id of the first **stored** event after it (`assistant.turn_start`), never `system.message`; "after its reply" = the id of the next `user.message` (for the last turn: fork without `toEventId`). |
| V13 attachments | PNG blobs of 2.3 MB and 8.3 MB were accepted (about 15.7k input tokens each). The model list of this account declares no vision limits and has no model without vision. | The app's own size limit can stay. Model without vision: company run. |
| V15 runtime death | A runtime started as the app will start it (`--headless --no-auto-update --port 0`, `COPILOT_CONNECTION_TOKEN`) serves sessions over `RuntimeConnection.forTcp`. After the process is killed: **no event on the sessions and no lifecycle event about the lost connection**; calls fail at once ("Connection is disposed.", "Client not connected", `ECONNREFUSED`). Both sessions resume in a new runtime, names intact. | 2.1, 3.16: the lease must watch the process exit itself and end its sessions; the SDK will not tell. |
| V16 two runtimes | `sessions.checkInUse` from another runtime lists a session an SDK runtime holds (the holder's own call returns an empty list), and stops listing it after `disconnect`. Nothing prevents a second runtime from resuming it (`session.resume.alreadyInUse` was not set), the first runtime sees none of the second's events, and each keeps its own view of the history. ACP `session/load` of a held session is allowed too. **A session held through ACP is not reported by `checkInUse`.** | 3.8: call `checkInUse` before resuming and refuse or warn. It does not protect against an older, ACP-based release of the app running at the same time: say so in the release notes of the cut-over. |
| tool mapping (3.2) | Tools of one turn: `view`, `apply_patch`, `rg`, `powershell`. `tool.execution_start` has `toolName`, `toolTitle` ("Viewing file", "Applying patch", "Searching files", "Running command"), `arguments`, `turnId`, `model`, and `shellToolInfo` for the shell. **The argument of `apply_patch` is one string (the patch), not an object.** `tool.execution_complete` has `result.content`, `result.detailedContent` (a `diff --git` text for `view` and `apply_patch`), `fileEdits [{ path, kind }]` for patches, `shellExecution` and `result.contents` for the shell; one `tool.shell_output` per command. A write permission request has `fileName`, `diff`, `newFileContents`, `fileEdits`; a shell request has `fullCommandText`, `commands`, `commandSegments`, `shellType`, `possiblePaths`, `possibleUrls`. | `sdk-tools.mjs` must take the diff from `detailedContent` or the permission request, and paths from `fileEdits`, not from `arguments`. Other models use other edit tools: the company run will show them. |

Probe defects this run found and fixed (branch `fix/sdk-probe-first-real-run`): the cut position "before its reply"
took an event that is not stored; the truncate target on a copy was found by index; `commands.enqueue` was tried
right after a compaction; a session without a handler waited 180 s for an event that never comes.
