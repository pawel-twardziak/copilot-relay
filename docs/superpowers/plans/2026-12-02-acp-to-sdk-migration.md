# ACP to Copilot SDK migration: master plan

**Status:** draft for the owner's review (2026-12-02). Line numbers are valid at `79041c5`.

**Goal:** every place where the product talks to Copilot through ACP (`copilot --acp --stdio`) talks through
`@microsoft/copilot-sdk` 2.0.1 instead, and the ACP code is removed.

**How to use this file:** it is the map of the whole migration, not an implementation plan with code. Each phase gets
its own spec and plan in `docs/superpowers/` when it starts (the SDK facts of Phase 0 decide the code). A task here is
one branch and one `--no-ff` merge: to `main`, or for Phase 3 to the integration branch `feat/sdk-backend` (see D2).
`main` stays releasable after every merge. Reviews, backlog files and
tags follow `CLAUDE.md`.

**Sources:** the code at `79041c5`; `scripts/sdk-probe/` and its two runs on the company PC (2026-11-24: 22
scenarios, 0 FAIL; 2026-11-30: 23 scenarios, 65 PASS / 1 FAIL / 13 INFO); the type definitions of the SDK 2.0.1
(`client.d.ts`, `session.d.ts` read in full; the method tables of `rpc.d.ts` and the parts of `types.d.ts` and
`session-events.d.ts` the app needs, see the API notes of task 0.1).

Marks used below: **[probe]** shown by a probe run, **[types]** read in the SDK's type definitions, **[open]** not
verified by anything yet (resolved in Phase 0).

---

## 1. Decisions and assumptions

| # | Decision | Source |
|---|---|---|
| D1 | Everything moves to the SDK; ACP is removed at the end (the desktop app, the broker's own sessions, tests, docs). | owner, 2026-12-02 |
| D2 | No backend switch and no ACP fallback: the app is cut over in one merge. Phases 1 and 2 change no behaviour and merge to `main` task by task. Phase 3 is built on the integration branch `feat/sdk-backend` (each task a branch merged into it, `main` merged into it regularly) and reaches `main` as one merge that replaces the backend and deletes the app's ACP code. Going back after the cut-over means installing the previous release; sessions stay usable there, because a session created through the SDK loads through ACP **[probe]**. | owner, 2026-12-02 |
| D3 | The renderer is not rewritten. The update shapes it reads today (`agent_message_chunk`, `tool_call`, `config_option_update`, …) become the app's own contract ("session updates"); main translates SDK events into them. | owner, 2026-12-02 |
| D4 | One Copilot runtime process per Copilot command, shared by all sessions with that command, started through the system shell in headless TCP mode: the existing `electron/copilot-runtime.mjs`. The installed CLI is used, never the runtime bundled with the SDK. | probe thread; code |
| D5 | The SDK stays pinned to exactly `2.0.1` in `electron/` and `scripts/sdk-probe/` (protocol 4, compatible with CLI 1.0.114 to 1.0.118 **[probe]**). | probe thread |
| D6 | The UI checks keep their scenario files. A scripted runtime process plus a fake SDK module replace the scripted ACP agent (Phase 2). | owner, 2026-12-02 |
| D7 | The broker's own sessions (`server.mjs`, the web page, `startupSessions`) are migrated to the SDK, not removed. | owner, 2026-12-02 |

---

## 2. Inventory: every use of ACP

### 2.1 Desktop app, main process (`electron/main.mjs`)

| # | Lines | What it does through ACP | SDK replacement | Tasks |
|---|---|---|---|---|
| A1 | 13, 404 | `new AcpConnection(...)`: one process per session | one runtime per command, a session object per session | 1.3a, 2.1, 3.7 |
| A2 | 47, 440-447, 649-661, 1811-1812 | `lister` process and paged `session/list` (`session-list.mjs`) | `client.listSessions()` (no paging) **[types]** | 1.3f, 3.17 |
| A3 | 135-148 | login detection by ACP error `-32000` | `client.getAuthStatus().isAuthenticated` **[types]** | 1.3h, 2.2 |
| A4 | 172-178 | relay MCP server in ACP's `mcpServers` array shape | `mcp.servers.relay = { type: "http", url, headers, tools: ["*"] }` **[probe]** | 3.7 |
| A5 | 378-438 | `connect()`: spawn, prompt folder in `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`, `--context` flag, start deadline, start failure text | runtime start (2.1); prompt and tier per session (3.18, 3.20) | 1.3a, 2.1, 2.2 |
| A6 | 503-524 | keeper turn: `session/prompt` with the ping text or `/compact`, success read from the reply text ("Compacted") | `send` for the ping; `history.compact` + `session.compaction_complete` for compaction **[open]** | 1.3e, 3.15 |
| A7 | 543-575 | `session/update` notifications into `entry.update` (tool titles, usage, config options, keeper and replay filters, chain, tracker) | SDK events translated to session updates | 3.1-3.6 |
| A8 | 579-600 | `session/request_permission`: relay tools auto-approved by title and the `allow_once` option, cards by `reqId` | `permissions.onRequest` handler **[probe]** | 1.3d, 3.11 |
| A9 | 601-615 | process `exit` of one session: `acp:exit` | runtime exit ends all its sessions; `session.shutdown` / `session.error` | 3.16 |
| A10 | 669-698 | `session/new`, early updates held until the answer, `configOptions` from the answer | `client.createSession(options)` **[probe]**; config options synthesized | 1.3b, 3.7, 3.12 |
| A11 | 716-768 | `session/load`: history replayed as updates, `acp:replayed`, replay filter | `client.resumeSession` + `session.getEvents()` **[probe]** | 1.3b, 3.6, 3.8 |
| A12 | 924-960, 976 | prompt as ACP content blocks; images as base64 blocks when `agentCapabilities.promptCapabilities.image` | `send({ prompt, attachments: [{ type: "blob", … }] })` **[probe]** | 1.3g, 3.9 |
| A13 | 962-1003 | `session/prompt` resolves with `stopReason` | `session.send` + `assistant.idle` or the next prompt's `user.message` / abort / error (design, section 3.5) | 1.3c, 3.5, 3.9 |
| A14 | 1020-1046 | rename by the prompt `/rename <name>`, its reply line swallowed | a rename call **[open]**; `session.title_changed` | 1.3e, 3.14 |
| A15 | 1049-1055 | `session/cancel`, open permission requests answered "cancelled" | `session.abort()` **[probe]** | 1.3c, 3.10 |
| A16 | 1058-1073 | `session/close` then kill of the process | `session.disconnect()` | 1.3c, 3.16 |
| A17 | 1210-1225 | `session/set_config_option` (model, agent, mode, Copilot's own context option) | `rpc.model.switchTo`, `rpc.agent.select/deselect`, `rpc.mode.set` **[probe]** | 1.3e, 3.13 |
| A18 | 1233-1300 | child creation: `createSession`, config sets, `/rename` | same intents through the backend | 3.26 |
| A19 | 1533-1561, 1565-1568 | wait for the process to exit before files are changed; `lingering` | not needed: no per-session process, history calls are native | 1.4, 3.22-3.25 |
| A20 | 1584-1609 | fork and truncate by editing `events.jsonl` (`history.mjs`) | `client.rpc.sessions.fork`, `session.rpc.history.truncate` **[probe]** | 1.4, 3.22-3.24 |
| A21 | 1612-1650 | delete by removing the session folder and store rows | `client.deleteSession(id)` **[probe]** | 1.4, 3.25 |
| A22 | 1665-1743 | context tier: restart with `--context`, or Copilot's own config option when present | `switchTo` / `setModel` with `contextTier` on a live session **[probe]** | 1.5, 3.20, 4.2 |
| A23 | 1746-1758 | a new session prompt or command needs a new process | prompt: resume with new options; command: another runtime | 1.5, 3.21 |
| A24 | 1760-1767 | `permission:answer`: `optionId` into the ACP outcome | result kinds `approve-once`, `approve-for-session`, `reject` **[probe]** | 1.3d, 3.11 |
| A25 | 1827-1835 | `broker:status` reads `acpSessions` from the broker's `/health` | renamed field, old one kept for one release | 6.4 |
| A26 | 2258-2271, 2363-2370 | quit: kill every session process, wait for prompt folders | `runtime.stopAll()` (already awaited at quit) | 3.16 |
| A27 | 565, 573, 599, 614, 720, 978, 1709 | IPC channels `acp:update`, `acp:permission`, `acp:exit`, `acp:replayed`, `acp:notice` | `session:*` | 1.2 |

### 2.2 Desktop app, other modules

| # | File | ACP dependence | Tasks |
|---|---|---|---|
| B1 | `electron/acp.mjs` | the connection itself | 1.3a, 3.33 |
| B2 | `electron/session-list.mjs` | `session/list` paging loop | 1.3f, 3.33 |
| B3 | `electron/copilot-command.mjs` | comments; `shellLine` gets `--acp --stdio` from its callers | 3.19, 7.1 |
| B4 | `electron/child-command.mjs`, `src/child-command.mjs` | `isAppFlag` refuses `--acp`, `--stdio`, `--context` | 3.19 |
| B5 | `electron/context-tier.mjs` | `tierArgs`; `nativeContextOption`, `nativeValueFor`, `followedTier` read an ACP config option; `saveAndReopen` | 1.5, 3.20, 3.33, 4.2 |
| B6 | `electron/session-prompts.mjs` | `instructionsEnv`, `writePromptDir`: the prompt reaches Copilot through the process environment | 3.18, 3.33 |
| B7 | `electron/cache-keeper.mjs`, `cache-keeper-runner.mjs` | `TURN_CONTENT`, `createReplayFilter` on update kinds (stay, D3); emits `acp:notice`; compaction confirmed by reply text | 1.1, 1.2, 3.15 |
| B8 | `electron/fallback.mjs`, `repo-track.mjs`, `delegation.mjs` | read update shapes: `tool_call` titles (`relay-<tool>`), `kind`, `locations`, diff content, `_meta` agent id, `configOptions`, the abort chunk text | stay (D3); 3.2, 3.3, 3.12, 3.30 |
| B9 | `electron/history.mjs` | `forkSession`, `truncateSession`, `deleteSession`, `purgeDeleted` write Copilot's files; the read-only helpers stay | 1.4, 3.22-3.25, 3.33 |
| B10 | `electron/usage.mjs` | reads `events.jsonl` (still written under the SDK **[probe]**); context meter fed by `usage_update` | 3.4, 3.29 |
| B11 | `electron/preload.cjs` 147-154 | channel names | 1.2 |
| B12 | `electron/renderer/app.js` 2170-2216, 2767, 4405, 4567, 4570-4574 | update switch, `_meta.copilotUsage`, hint text "adds --acp --stdio", replay end, exit | 1.2, 3.12, 3.19, 7.1 |
| B13 | `electron/renderer/commands.js` 75-93 | `configNotApplied`: the notice for ACP's silent model-switch refusal | 4.1 |
| B14 | `electron/renderer/message-queue.js`, `app.js` 1679-1710 | mid-turn send: a second `session/prompt` interrupts the first, which answers "cancelled", and Copilot writes the chunk "Info: Operation cancelled by user" | 3.30, 4.9 |
| B15 | `electron/renderer/activity.js`, `tool-calls.js`, `ui-state.js`, `prompt-editor.js` 14, `broker-restart.js` 6-9 | update shapes (stay); hint text; `acpSessions` wording | 3.2, 3.3, 3.19, 6.4 |
| B16 | `electron/package.json` | `build.files` lists `acp.mjs`; description text | every task that adds a file; 3.33, 7.1 |

### 2.3 Broker and web page

| # | File | ACP dependence | Tasks |
|---|---|---|---|
| C1 | `src/acp-agent.mjs` | ACP client of the broker's own sessions | 6.3, 6.4 |
| C2 | `server.mjs` 166-272, 344, 372-408, 562-570 | `createAcpSession`, `wireAcp`, permission and cancel routes, `acpSessions` in `/health`, start-up sessions | 6.4 |
| C3 | `public/index.html` | shows chunks, tools and permission options of those sessions | 6.5 |
| C4 | `src/registry.mjs`, `src/mcp.mjs` | peer kind `"acp"`, key prefix `acp:`, comments | 6.4, 7.1 |

"The broker's own sessions" are Copilot sessions the broker process starts itself with `copilot --acp`: from the
form on its web page (`POST /api/sessions`) and from `startupSessions` in `relay.config.json`. The web page lists
them as kind "GUI". They are separate from the desktop app's sessions and from terminal sessions.

### 2.4 Tests, checks, scripts, docs

| # | Where | ACP dependence | Tasks |
|---|---|---|---|
| T1 | `electron/test/acp.test.mjs`, `fixtures/acp/{fake,graceful,stubborn}-agent.mjs` | tests of `AcpConnection` | 2.1 (same cases for the runtime), 3.33 |
| T2 | `electron/test/fixtures/acp/scripted-agent.mjs`, `scripted-agent.test.mjs`, 20 `*-scenario.mjs` files | the scripted ACP agent of the UI checks | 2.3-2.7, 3.31, 3.33 |
| T3 | `scripts/ui-check/driver.mjs`, `checks.mjs` (5404 lines) | launch the app against the scripted agent; some checks read its argv and env files | 3.31 |
| T4 | `copilot-command.test`, `context-tier.test`, `session-list.test`, `child-command.test`, `packaging.test`, `cache-keeper*.test`, `links-api.test`, `broker-restart-ui.test` | assertions on `--acp --stdio`, tier flags, paging, channel names, `acpSessions` | with the task that changes each |
| T5 | `scripts/sdk-probe/lib.mjs` (`Acp`), `scenarios-*.mjs`, `cache-ttl.mjs --live`, `replay-vs-file.mjs` | ACP used for comparison and for two side tools | 7.2 |
| T6 | `README.md`, `electron/README.md`, root and app `package.json` descriptions | wording | 7.1 |

Not affected: `extension/copilot-relay/` (the terminal extension does not use ACP), `research_notes/`, `reports/`,
the finished specs, plans and backlog files (history).

---

## 3. SDK facts

### 3.1 Verified

- **Runtime:** the SDK works with the installed CLI over TCP; login comes from the CLI's stored account **[probe]**.
  `RuntimeConnection.forTcp(host, port, { connectionToken })`, `new CopilotClient({ mode: "coding-agent", runtime })`
  **[types]**, already used by `copilot-runtime.mjs`.
- **Client:** `start`, `stop`, `forceStop`, `createSession(options)`, `resumeSession(id, options)`,
  `listSessions(filter?)` (no paging), `getSessionMetadata(id)`, `deleteSession(id)`, `listModels()`, `getStatus()`,
  `getAuthStatus()`, `onLifecycle(handler)` **[types]**.
- **Session:** `sessionId`, `send(options)` returning the message id, `abort()`, `disconnect()`, `getEvents()`,
  `on(handler)`, `setModel(model, { contextTier, reasoningEffort })`, `capabilities`, `rpc` **[types]**.
  `sendAndWait` has a 60 s default timeout, so the app uses `send`. It does **not** wait for `session.idle` (that comes only when nothing runs in the
  background): a prompt ends at `assistant.idle` or at the next prompt's `user.message` (design, section 3.5).
- **Options every session needs:** `enableConfigDiscovery: true` (without it 0 of 48 agents, 3 of 22 skills), a
  permission handler (without one a request is refused at once) **[probe]**.
- **Permissions:** results `approve-once`, `approve-for-session` (remembered only with an `approval` rule the app
  builds from the request), `reject` with `feedback`, `no-result` followed by
  `rpc.permissions.handlePendingPermissionRequest` **[probe]**.
- **Model switch:** `rpc.model.switchTo({ modelId, compactionDecision?, contextTier?, requireAvailable? })` returns
  `status: "applied" | "confirmation_required"` with `confirmation: { currentTokens, targetLimit, longContextLimit }`;
  decisions are exactly `"compact"` and `"cancel"`; long context is `"cancel"` followed by the switch with
  `contextTier: "long_context"`. `session.setModel()` returns nothing and hides the result. `switchTo` accepts an
  unknown model id unless `requireAvailable: true` **[probe]**.
- **Other calls that passed:** `rpc.agent.list/select/deselect/getCurrent`, `rpc.mode.get/set` (interactive, plan,
  autopilot), `rpc.permissions.getMode/setMode`, `rpc.queue.pendingItems/withdrawMessage`,
  `client.rpc.sessions.fork({ sessionId, toEventId, name })`, `rpc.history.truncate({ eventId })`,
  `rpc.history.listRewindPoints`, `rpc.mcp.list`, `rpc.usage.getMetrics`, `interaction.onUserInputRequest`,
  `systemMessage: { mode: "append", content }`, `instructions.directories`, attachments of type `blob` and `file`
  **[probe]**.
- **Events seen in runs:** `assistant.message_delta`, `assistant.message`, `assistant.reasoning_delta`,
  `assistant.usage`, `user.message` (with `delivery`), `tool.execution_start`, `tool.execution_complete`,
  `permission.requested`, `session.idle`, `session.start`, `session.usage_info` (`currentTokens`, `tokenLimit`),
  `session.model_change`, `session.compaction_*`, `session.mcp_servers_loaded`,
  `session.mcp_server_status_changed`, `session.custom_agents_updated`, `subagent.*` **[probe]**. The event envelope
  has `id`, `timestamp`, `parentId`, `agentId` (absent for the main agent) **[types]**.
- **Files:** `events.jsonl` and `workspace.yaml` are still written with the event names the app parses, so the
  read-only readers (`usage.mjs`, `last-activity.mjs`, `relay-tools.mjs`, content search) keep working **[probe]**.
- **Coexistence:** a session created through the SDK loads through ACP **[probe]**.

### 3.2 Open (each is a Phase 0 item)

V1 is answered by `docs/superpowers/specs/2026-12-02-sdk-api-notes.md` (task 0.1). Its section 2 says what the type
definitions answer for V2 to V17 and what still needs a run; its section 5 lists what each probe scenario must show.

| # | Question | Blocks |
|---|---|---|
| V1 | **Answered by the API notes (0.1).** The exact `client.rpc.*` and `session.rpc.*` method names, parameters and results, and the `data` fields of each event the translator needs. | all of Phase 3 |
| V2 | Slash commands: does `send({ prompt: "/compact" })` (or `/rename`, `/agent`, a custom prompt file, a skill) run the command; how the command list is read (`session.commands_changed` exists **[types]**). | 3.4, 3.14, 3.15 |
| V3 | The calls for rename and for compaction on demand (the types mention a `history.compact` API and a `name` create option), and which event confirms each. | 3.14, 3.15 |
| V4 | Session prompt on a resumed session: is `systemMessage` / `instructions.directories` given to `resumeSession` applied, and can it change between resumes. | 3.18, 3.21 |
| V5 | Context tier: is it kept across a resume; can it be set at creation; a tier-only change on the current model. | 3.20 |
| V6 | A permission answer given after minutes (only 10 s was run); what the handler must return when the turn is aborted while a request is open. | 3.10, 3.11 |
| V7 | Mid-turn messages: `mode: "immediate"` arrived as `queued` in a text-only turn. Does it inject during a turn with tool calls (`delivery: "steering"` exists **[types]**); what `abort()` followed by `send()` looks like in events. | 3.30, 4.9 |
| V8 | Plan mode: events and calls for the plan; what happens to an `exit_plan_mode` request without a handler. | 3.4, 4.6 |
| V9 | `listSessions()` metadata against today's list (title of a renamed session, update time), and its speed with hundreds of sessions. | 3.17 |
| V10 | The one FAIL: `switchTo` on a session resumed without a turn switched without asking (135k tokens into a 128k model). A copy only, or every resume? | 4.1 |
| V11 | `deleteSession`: rows in `session-store.db`; deleting a session that is connected. | 3.25 |
| V12 | Fork and truncate boundaries for the app's three cut positions (`beforeUser`, `beforeReply`, `afterReply`), with tool calls and after a compaction. | 3.22 |
| V13 | Image attachment with a model without vision; size limits of a blob. | 3.9 |
| V14 | MCP servers that need login (they stayed `pending`): does the session work, which events arrive. | backlog or 4.x |
| V15 | Runtime killed with two sessions connected: what the client and sessions report. | 3.16 |
| V16 | The same session connected from two runtimes (the app and a terminal, or the old and the new release). | 3.34, backlog |
| V17 | The SDK inside the packaged app. The live quota feature already loads it there; nobody has confirmed a session. | 3.34 |

---

## 4. Target structure

```
electron/
  session-updates.mjs        the update vocabulary (D3): kinds, typedefs, TURN_CONTENT
  backend/
    index.mjs                createBackend(deps): the one backend of this build
    acp-backend.mjs          today's behaviour behind the interface (deleted at the cut-over, 3.33)
    sdk-backend.mjs          sessions on a runtime client
    sdk-options.mjs          createSession / resumeSession options
    sdk-events.mjs           SDK event -> session update(s)
    sdk-tools.mjs            tool name + arguments -> title, kind, locations, diff content
    sdk-permissions.mjs      permission request -> card; answer -> result (+ session rule)
    sdk-config.mjs           model / agent / mode selects from RPC and events
    history-cut.mjs          the app's cut target -> event id
  copilot-runtime.mjs        + leases for sessions (2.1)
```

The interface main uses is section 2 of the design
(`docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`): the backend (`listSessions`, `createSession`,
`openSession`, `fork`, `countFrom`, `delete`, `needsLogin`, `stopAll`) and the session handle (`start()`, the
events `update`, `permission`, `notice`, `tier`, `exit`; `pendingPermissions`, `busy`, `liveTier`, `prompt`,
`command`, `cancel`, `answerPermission`, `setConfigOption`, `setContextTier`, `setPrompt`, `rename`, `compact`,
`truncate`, `close`, `exited`, `capabilities`). The sketch that stood here is replaced by it.

---

## 5. Phases and tasks

"Done when" names the proof. A task that adds a module also adds it to `electron/package.json` `build.files`
(`packaging.test.mjs` enforces it).

### Amendments from the design (2026-12-03)

The design (`docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`, task 0.5) changed what several tasks mean.
The table is its section 10. **Where a row of the phase tables below and a row here differ, the row here holds**,
together with the section of the design it comes from; the phase tables keep their original wording so that the
history of a task stays readable.

| Where | Change |
|---|---|
| section 3.1, "waits for `session.idle`" | the turn end is `assistant.idle` and the next prompt's `user.message`, not `session.idle` (section 3.5 here) |
| section 4, interface | replaced by section 2 of this spec: `start()`, `command`, `setPrompt`, `countFrom`, `fork(sessionId, target, { cwd })`, `pendingPermissions`, `busy`, `liveTier`, the `notice` and `tier` events, `promptText` and `name` in `params` |
| new 1.7 | main's refusals during a prompt (`refuseWhilePrompting`, the restart guards) also read the handle's `busy`; the ACP backend answers false |
| 1.3b | the handle's `start()` carries the held early updates and the replay; `session:replayed` stays in main |
| 1.3d | the handle exposes `pendingPermissions` |
| 1.3e | the ACP backend answers `capabilities.commands: false` and gets `compact()` |
| 1.5 | `setPrompt` joins `setContextTier`; the handle's `liveTier` and `tier` event replace main's reading of the native option |
| 2.1 | the session list, and fork or delete of a session that is not open, hold a lease too; a lease has `lost()` for a holder that finds the client unusable |
| 2.4, 2.5 | the double sends a `user.message` with the id `send()` returned, the `clientTurnId` of the send and its `delivery`, `assistant.idle` and `abort` in the shapes of section 3.5 with the `session.info` cancellation after an abort, and has `interruptMainTurn`, `queue.clear`, `commands.*`, the permission RPCs with a `no-result` handler, `readPersistedEvents`; events and answers leave it in order |
| 3.1 | a sub-agent's `user.message` is dropped; `reasoningText` only in replay; a `user_message_chunk` carries its `messageId` |
| 3.2 | paths of a patch are parsed at start; paths never come from a diff text; `diffContent(detailedContent, fileEdits)` |
| 3.3 | `subagent.failed` becomes the `Error:` chunk only for a task that already completed |
| 3.4 | every state event is root only; `commands.changed` is only a signal; the plan update comes from `plan.readSqlTodos()` |
| 3.5 | prompts are tied to their `clientTurnId` (echoed in `user.message`) and, for errors, to the message id of `send()`; one `send()` at a time; the rules of section 3.5: exactly-once settling, steering joins, any abort marks, errors kept by `originatingMessageId` or shown as a notice, a waiting prompt with an error rejects at `assistant.idle`, a waiting prompt at `session.idle` rejects as not run, another client's message ends the running prompt; `busy` for turns the app did not start; a prompt waiting in the send chain is `queued`; the message of a prompt that already settled counts as another client's |
| 3.6 | the replay input is `getEvents()`; its tests derive it from the live fixtures; no `usage_update` after a replay; one translator per handle (`replaying(on)`); a stored `abort` other than `user_abort` becomes the cancellation line |
| 3.7 | no `interaction` handler in parity scope |
| 3.8 | `checkInUse` before a resume, with a notice |
| 3.9a | required, not conditional; decided in main for the sources `app` and `human`; `/rename` stays the renderer's; skills are commands, prompt files are not |
| 3.10 | cancel waits for the send under way, then `await queue.clear()`, the waiting prompts settle, then `abort()`; every `session.info` cancellation becomes the "Operation cancelled" line; the wait for the send under way is bounded (5 s) |
| 3.11 | decisions from the event, answers by RPC, the handler answers `no-result`; the backend marks the relay's request (`relay: true`: server, tool, config source, and the start event is the request's) and main approves it after the keeper refusal; main's title rule approves nothing on this path; a session approval only for a tool prompt; a dismissed card answers `reject` (O4) |
| 3.12, 3.13 | the `allow_all` (Permissions) and `reasoning_effort` selects are added (the latter was a 4.7 candidate); the `agent` option's category is `_agent`; models without an enabled policy are left out; the model of a new session is unknown until its first turn ("Default", O9); the usage label is left out when the list has no multiplier; a switch during a turn is shown at once (O5); every `switchTo` passes the tier; every `switchTo` names the model, the tier and (for an effort or tier change) the effort, on top of a deferred switch that has not arrived; a switch still pending at the idle is sent again; descriptions other than the models' are open |
| 3.16 | `close()` rejects the prompts in flight; a `session.shutdown` of type `error` becomes `exit`; a lost connection is reported with the lease's `lost()` |
| 3.14 | a child's final name is set by `rename()` after registration; names are cut to 100 characters |
| 3.18, 3.21 | a prompt folder per handle through `instructions.directories`; a prompt change is a new folder and `options.update`, no reopen |
| 3.20 | the stored tier is passed as `inference.contextTier` at create and resume; a live change is a `switchTo`, or a reopen while the model is unknown; a tier that cannot be applied gives a notice; the `tier` event only for a real change Copilot made (section 4.5); V5 is answered; the tier a switch passes is the effective tier; a snapshot without `contextTier` means `default` |
| 3.22 | `history-cut.mjs` works on the stored events, read with `sessions.readPersistedEvents`, and skips sub-agent events and injected messages (a fix of today's rule); a cut before a skill's message is made before its `skill.invoked`; an incomplete snapshot is refused |
| 3.24 | the handle closes after a truncate so that the renderer's reload replays (until 4.3); the confirm text no longer promises a backup file |
| 3.30 | a mid-turn send is `send({ mode: "enqueue" })` and `interruptMainTurn({ flushQueued: true })`, only while the first prompt is still running; the marker is the cancellation line |
| 3.33 | the prompt folders stay (they are the SDK path's too); the ACP-only members of the handle and the backend go |
| 3.25 | delete cancels a running turn first, as today; `forgetInStore` and `purgeDeleted` are not used |
| 4.7 | new candidates: link a task to its sub-agent by `subagent.started`; show work the app did not start (background shells, notifications); the automatic model switch after a rate limit |
| 0.2, 0.3 | done on 2026-12-03 on the Pro account: the probe scenarios `turn-error` and `subagent-background` and their fixtures. Still open as probe items: a discovered server named `relay` (V18), `model-overflow` (V10) |
| section 3.2 (V5, V10, V13 rows) | V5 answered; the rows that named the company PC for other models are answered on the Pro account; V22 and V23 are new |

State on 2026-12-03: Phase 0 is on `main` except task 0.4 (the packaged app, on the owner's company PC), with the
open probe items above. Tasks 1.1 and 1.2 are on `main`. What each finished task left open is in
`docs/superpowers/backlog/`.

### Phase 0: facts and fixtures (no behaviour change)

| ID | Task | Files | Done when |
|---|---|---|---|
| 0.1 | **Done 2026-12-02.** The API notes: the calls, options, permission request and decision kinds and event `data` fields the app will use, read from the type definitions of the SDK 2.0.1 (V1). | `docs/superpowers/specs/2026-12-02-sdk-api-notes.md` | every row of section 2 names an exact call or event from the notes |
| 0.2 | Collect event samples: `events/*.jsonl` of both company runs (the owner reads them first) and of a local run; store sanitized copies as fixtures. | `electron/test/fixtures/sdk/events/*.jsonl` | fixtures exist for: turn, permission-shell, permission-pending, mcp, abort, queue, history, subagents, models, model-overflow, agent-discovered |
| 0.3a | Probe scenario `slash-commands` (V2). | `scripts/sdk-probe/scenarios-llm.mjs`, README | scenario merged; result of a company run recorded in the notes |
| 0.3b | Probe scenario `rename-compact` (V3). | same | same |
| 0.3c | Probe scenario `prompt-resume` (V4). | same | same |
| 0.3d | Probe scenario `tier-persist` (V5), free where possible. | `scenarios-free.mjs` | same |
| 0.3e | Probe scenario `permission-wait` (5 minutes) and `permission-abort` (V6). | `scenarios-llm.mjs` | same |
| 0.3f | Probe scenario `steering-tools` (V7). | same | same |
| 0.3g | Probe scenario `plan-mode` (V8). | same | same |
| 0.3h | Probe scenario `list-metadata` (V9), free. | `scenarios-free.mjs` | same |
| 0.3i | Extend `model-overflow`: resumed original after a runtime restart, and `runCompactionPreflight` (V10). | `scenarios-llm.mjs` | same |
| 0.3j | Extend `cleanup`: store rows, delete while connected (V11). | same | same |
| 0.3k | Probe scenario `cut-positions` (V12). | same | same |
| 0.3l | Extend `attachments`: model without vision, large blob (V13). | same | same |
| 0.3m | Probe scenario `runtime-death` (V15) and `two-runtimes` (V16). | same | same |
| 0.4 | Packaged-app check (V17): in an installed build on Windows and Linux the quota line shows the live source. | notes | recorded per platform |
| 0.5 | Migration spec from 0.1-0.4: the update contract, the backend interface, the mapping tables, the answers to V1-V17. | `docs/superpowers/specs/2026-12-XX-acp-to-sdk-design.md` | owner's approval (gate G0) |

State of tasks 0.3a to 0.3m on 2026-12-02: the scenarios are written and checked against the SDK's type definitions
and a fake SDK (`node selftest.mjs`), not yet run on the company PC. They are in
`scripts/sdk-probe/scenarios-migration.mjs` and run alone with `node probe.mjs --migration --cwd <repo>`. Names that
differ from the table: 0.3b is `rename` and `compact`, 0.3j is `delete`, 0.3l is `attachments-limits`; `tool-shapes`
was added for the tool mapping of task 3.2. What the reviews left open is in
`docs/superpowers/backlog/2026-12-02-sdk-probe-migration-deferred.md`.

State of task 0.2 on 2026-12-03: 21 fixtures from runs on the development machine (SDK 2.0.1, CLI 1.0.119) are in
`electron/test/fixtures/sdk/events/`, made by `scripts/sdk-probe/make-fixtures.mjs` from probe runs with
`--raw-events`; `electron/test/sdk-fixtures.test.mjs` pins the facts the design reads from them. Fifteen come from
a run on the free plan (model `auto`); after the account moved to Copilot Pro the same day, the ones that were
waiting for the company PC were made here: a sub-agent that works, a background sub-agent with `read_agent`, a
failed turn of the main agent (`error`), edits by a model without `apply_patch`, a custom agent of a repository,
`models` with a context tier and a reasoning effort. The probe gained the scenarios `turn-error` and
`subagent-background` for two of them. The company runs' event files were not used: they hold only shortened
samples (three deltas per type, texts cut at 240 characters) and are not on this machine. Still missing:
`model-overflow` (expensive, only with `--overflow`), a background sub-agent that fails or ends while nobody
waits, a turn that fails after a rate limit, and anything that needs company agents or skills. The fixture
folder's README lists them and the commands.

### Phase 1: the backend seam (refactor on ACP, no behaviour change)

Every task: unit tests and the UI checks pass unchanged.

| ID | Task | Files | Done when |
|---|---|---|---|
| 1.1 | Name the update vocabulary: kinds, typedefs, `TURN_CONTENT` moved here. | `session-updates.mjs`, `cache-keeper.mjs`, tests | importers use the new module |
| 1.2 | Rename the channels `acp:*` to `session:*` (A27, B7, B11). | `main.mjs`, `cache-keeper-runner.mjs`, `preload.cjs`, tests | no `acp:` channel left (`git grep`) |
| 1.3a | `acp-backend.mjs`: process start and stop moved out of main (`connect`, prompt folder, env, start deadline, failure text, kill, exit). `open` entries hold a handle. | `backend/acp-backend.mjs`, `backend/index.mjs`, `main.mjs` | main has no `new AcpConnection` |
| 1.3b | `createSession` / `openSession` intents (`session/new` with held early updates, `session/load` with replay). | same | main sends no `session/new`, `session/load` |
| 1.3c | `prompt`, `cancel`, `close` intents. | same | main sends no `session/prompt`, `session/cancel`, `session/close` |
| 1.3d | Permissions: the handle emits `permission` with `reqId` and takes the answer; the map of pending requests moves into it. | same | main never calls `conn.respond` |
| 1.3e | `setConfigOption`, `rename`, `compact` intents (the `/rename` reply filter and the "Compacted" check move into the backend). | same, `cache-keeper-runner.test` | main sends no `/rename` or `/compact` text |
| 1.3f | `listSessions` intent; the lister process lives in the ACP backend. | same, `session-list.mjs` | `lister` is gone from main |
| 1.3g | `capabilities` on the handle (`images`, `liveContextTier`, `nativeHistory`, `modelConfirmation`). | same | main reads no `conn.init` |
| 1.3h | `needsLogin(error)` behind the backend. | same | `ACP_AUTH_REQUIRED` is gone from main |
| 1.4 | History intents: `fork`, `truncate`, `delete` (the ACP backend keeps `history.mjs`, `closeAndWait`, `lingering`). | `main.mjs`, `acp-backend.mjs` | main imports no writing function of `history.mjs` |
| 1.5 | Tier and setup intents: `setContextTier` and a setup change answer `{ configOptions }` or `{ reopen: true }`. | `main.mjs`, `context-tier.mjs`, `session-setup.mjs` | main calls no `tierArgs`, `nativeContextOption` |
| 1.6 | Guard test: `main.mjs` does not import `acp.mjs` and holds no `"session/…"` method string. | `test/backend-seam.test.mjs` | test passes |
| 1.7 | The handle's `busy` (design, sections 2 and 3.5): main's refusals during a prompt (`refuseWhilePrompting`, the restart guards) also read it; the ACP backend answers false. | `main.mjs`, `backend/acp-backend.mjs` | a unit test of the refusal with a busy handle |

### Phase 2: runtime and test double (on `main`; the app does not use them for sessions yet)

| ID | Task | Files | Done when |
|---|---|---|---|
| 2.1 | Leases in the runtime: `acquire(command)` gives `{ client, release, onExit }`; a leased process is not stopped when idle; its exit reaches every lease with code, signal and stderr tail. The cases of `acp.test.mjs` (graceful, stubborn, group kill) are covered for the runtime. | `copilot-runtime.mjs`, `test/copilot-runtime.test.mjs` | new tests pass; quota behaviour unchanged |
| 2.2 | Start checks: protocol version against `SDK_PROTOCOL_VERSION`, `getAuthStatus()`; both end in `startFailureText` with the login hint (A3). | `copilot-runtime.mjs`, `copilot-command.mjs` | tests for mismatch and signed-out |
| 2.3 | Scripted runtime process: started with the headless arguments, prints the port line, plays the existing scenario format, writes the argv and env files. | `test/fixtures/sdk/scripted-runtime.mjs` | its own test passes (2.7) |
| 2.4 | Fake SDK module with the surface the backend uses (0.1), speaking to 2.3. | `test/fixtures/sdk/scripted-sdk.mjs` | same |
| 2.5 | Scenario steps `{ u: update }` turned into SDK events for the double; new step `{ e: event }`. | `test/fixtures/sdk/from-update.mjs` | every update kind used by the 20 scenarios converts |
| 2.6 | The seam: `COPILOT_RELAY_SDK_MODULE` (tests only) makes the runtime load that module. Scenario files move to `test/fixtures/scenarios/`. | `copilot-runtime.mjs`, `main.mjs`, `scripts/ui-check/driver.mjs` | a test starts a runtime on the double through the variable; UI checks unchanged |
| 2.7 | Tests of the double (the role of `scripted-agent.test.mjs`). | `test/scripted-runtime.test.mjs` | passes on Linux and Windows CI |

### Phase 3: SDK backend at parity, and the cut-over (on `feat/sdk-backend`)

Every task is a branch merged into `feat/sdk-backend`, reviewed as any task. From 3.7 on the branch's app runs on
the SDK backend only; `main` keeps ACP until 3.34.

Translator (pure functions, tested on the fixtures of 0.2):

| ID | Task | Done when |
|---|---|---|
| 3.1 | Text: message and reasoning deltas, final messages without duplicates, user messages. | fixture `turn` gives the expected chunks |
| 3.2 | Tools: start, progress, complete into `tool_call` / `tool_call_update`; `sdk-tools.mjs` gives title (MCP tools as `<server>-<tool>`, so `isRelayTool` holds), kind, locations, diff content, `rawInput`, `rawOutput`. | fixtures `permission-shell`, `mcp`, an edit; `repo-track` and `activity` tests fed with translated updates |
| 3.3 | Sub-agents: the envelope's `agentId` into the update's owner field; task start and end as `activity.js` expects (`isTask`, result text). | fixture `subagents` groups as today |
| 3.4 | Session state: title, usage (`used`, `size`), mode; commands from `commands.list` and `commands.changed`; the `plan` update built from the to-do rows (`session.todos_changed` + `plan.readSqlTodos()`), since the SDK's plan is a file. | one test per kind |
| 3.5 | Turn end: idle, abort, error into the prompt's result (`end_turn`, `cancelled`, a thrown error). | fixtures `abort`, an error |
| 3.6 | History for a resume: `getEvents()` into the same updates, in an order the renderer accepts; shows what `session/load` shows (commentary messages, history before a compaction). | a stored session renders as it does on `main` (UI check) |

Backend:

| ID | Task | Done when |
|---|---|---|
| 3.7 | Options builder and `createSession` (A1, A4, A10): working directory, config discovery, streaming and sub-agent events, permission handler, relay MCP server, client name. | check: new session, relay tools listed |
| 3.8 | `openSession` (A11): resume, replay (3.6), `session:replayed`, failure and slow load. | checks `failing-load`, `slow-load` |
| 3.9 | `prompt` (A12, A13): text and image blobs, waits for the turn end. | checks with text and a pasted image |
| 3.9a | Slash commands from the composer and its popup: run through `commands.invoke` (an `agent-prompt` result is sent as a prompt, a `text` or `completed` result is shown), not as prompt text, unless V2 shows that a prompt starting with `/` is run. | check of the command popup |
| 3.10 | `cancel` (A15), open requests settled as V6 says. | check `permission-wait` + Stop |
| 3.11 | Permissions (A8, A24): card from the request, options once / for the session (with the rule) / reject; relay tools approved by request kind `mcp`, server `relay` and tool name; keeper turn refused and stopped. | unit tests per request kind; checks |
| 3.12 | Config options (A10): model, agent and mode selects from RPC, refreshed on events, sent as `config_option_update`; price label. | header selects equal ACP's on the same account |
| 3.13 | `setConfigOption` (A17): model through `switchTo` with `requireAvailable`, agent, mode. A `confirmation_required` is reported as "not applied" until 4.1. | checks `header`, `child-params` |
| 3.14 | `rename` (A14) by `name.set`; a child is named at creation (`CreateSessionOptions.name`). | check rename; title in the list |
| 3.15 | Keeper turns (A6): ping by `send`; compaction by `history.compact`, confirmed by its result (`success`). | checks `keeper` |
| 3.16 | Close, exit, quit (A9, A16, A26): disconnect; a runtime exit ends its sessions with `session:exit`; quit stops runtimes. | unit tests; check of a killed runtime |
| 3.17 | Session list (A2) by `client.rpc.sessions.list` (it has `name`; `client.listSessions()` drops it): entries into `{ sessionId, cwd, title, updatedAt }`, `complete: true`. | sidebar as on `main` for the same sessions |
| 3.18 | Session prompt per session (A5, B6) as V4 says. | checks `child-prompt`, `session-prompt-edit` |
| 3.19 | Command per session (B3, B4): runtime keyed by command, no `--acp --stdio`, `isAppFlag` extended by the headless flags in both copies, hint texts. | `child-command`, `copilot-command` tests |
| 3.20 | Context tier (A22): stored tier applied after create and resume; a switch is always live. | `context-tier` tests; check |
| 3.21 | Setup change (A23): new prompt by resume, new command by moving to another runtime. | check `session-prompt-edit` |
| 3.22 | `history-cut.mjs` (A20): the cut target to an event id as V12 says. | tests on fixtures with tools and a compaction |
| 3.23 | Fork native (A20). | check fork; store copies as today |
| 3.24 | Truncate native on the live session (A19, A20); the view reloads as today. | checks delete-from-message, edit-message |
| 3.25 | Delete native (A21); app stores cleaned as today. | check delete |
| 3.26 | Delegated children (A18). | checks `child-*`, `link` |
| 3.27 | Reply fallback (B8): agent tools still read from `events.jsonl`. | check `fallback` |
| 3.28 | Changes browser (B8): tracker fed by translated tools and by the permission's paths. | check `changes` |
| 3.29 | Usage and keeper inputs (B10): context meter, checkpoints, cache expiry. | `usage` tests; check header meter |
| 3.30 | Mid-turn send (B14) as V7 says: by default `send()` then `interruptMainTurn({ flushQueued: true })` (the queued prompt runs as the next turn), with the switch marker the queue expects; `abort()` then `send()` if the run shows otherwise. | `message-queue` tests; checks of the queue |
| 3.31 | The UI-check driver launches the app on the double; the whole suite passes. Differences from `main`'s results are fixed or listed. | suite green on the branch |
| 3.32 | Live smoke test without model requests (start, list, create, options, disconnect, delete), opt-in like `copilot-runtime-live.test.mjs`. | passes locally |
| 3.33 | Delete the app's ACP code (B1, B2, B5, B6, B9, T1, T2): `acp-backend.mjs`, `acp.mjs`, `session-list.mjs`, the writing half of `history.mjs`, `tierArgs` and the native-option helpers, `instructionsEnv` and prompt folders if unused, `closeAndWait` / `lingering`, `acp.test.mjs`, the ACP fixtures and `scripted-agent`; `build.files` without them. | tests and UI checks pass; `packaging.test` |
| 3.34 | Cut-over. A build of the branch ("Run workflow" of the Desktop app workflow, no tag) is used by the owner on the company PC; V16 and V17 are recorded. Then the final whole-branch review, the merge to `main`, the tag. | gate G3: the owner approves the merge |

### Phase 4: what ACP could not do (on `main`, after the cut-over)

| ID | Task | Done when |
|---|---|---|
| 4.1 | Model-switch dialog (B13, V10): compact and switch / long context (when offered) / cancel; replaces the "not changed" notice. | check with a refusing scenario |
| 4.2 | Context select without the restart wording and code path. | check |
| 4.3 | Truncate without reloading the view. | check keeps scroll position |
| 4.4 | Questions from the agent (`onUserInputRequest`): a card with choices and free text; cancelled by Stop; refused in keeper turns. | check with an `{ e }` scenario |
| 4.5 | Plan-mode exit request card (V8), if plan mode stays in the Mode select. | check |
| 4.6 | Reject with feedback on the permission card. | check |
| 4.7 | Candidates, each to the backlog unless the owner picks it: native queue and steering (V7), reasoning effort select, MCP server status, setup change without a reload. | listed in the backlog file |

### Phase 5: (none)

There is no "SDK by default" phase: without a switch (D2) the cut-over is task 3.34.

### Phase 6: broker's own sessions

The design is `docs/superpowers/specs/2026-12-03-broker-sdk-agent-design.md` (task 6.1); where it and the rows
below differ, the design holds. From it: 6.2 also moves `killTree` into `electron/kill-tree.mjs`, adds the guard
test of the broker's import graph, the flags `--omit=optional --ignore-scripts` on the broker's two install
commands (no root `.npmrc`) and in the CI's root install, and is merged only after the install run W1 (done on
Windows, 2026-12-03); the runtime in `server.mjs`, the config key `copilotCommand` and an asynchronous `shutdown`
move to 6.3, where the broker first starts a runtime; 6.3 to 6.5 need the pure modules of Phase 3, so they are built after task 3.34 or on a
branch of `feat/sdk-backend`; 6.4 also sends `brokerSessions` to the app, removes an exited session with the
reason `"exited"` and warns about `autoApproveTools` names that are not relay tools.

| ID | Task | Files | Done when |
|---|---|---|---|
| 6.1 | (done, see above) Spec of the broker's SDK agent: how the runtime is started (the installed CLI through the shell, as the app does, so an npm `copilot.cmd` works), how the role text reaches the session (today a prefix of the first prompt), how the web page's permission options map to SDK results. | `docs/superpowers/specs/` | owner's approval |
| 6.2 | The SDK as a dependency of the broker; the runtime start shared with the app (a module both import, or a compared copy as `child-command.mjs`). The SDK's optional platform packages (about 208 MB) must stay out of the broker's install, also in the app's "Update and restart broker". | root `package.json`, `src/`, `electron/broker-restart.mjs` | broker starts a runtime; an update of the broker downloads no bundled runtime (the runtime start: 6.3) |
| 6.3 | **Built 2026-12-03** on `feat/broker-sdk-agent`, with the runtime in `server.mjs`, `copilotCommand`, the asynchronous `shutdown` and W6 (not reviewed yet; open items in `docs/superpowers/backlog/2026-12-03-broker-sdk-agent-deferred.md`). `src/sdk-agent.mjs` with the events and methods of `AcpAgent` (`status`, `update`, `queue`, `turn_end`, `permission`; `enqueue`, `answerPermission`, `cancel`, `stop`). | `src/` | unit test with the fake SDK |
| 6.4 | **Built 2026-12-03** on `feat/broker-sdk-agent` (not reviewed yet). `server.mjs` on the new agent, `src/acp-agent.mjs` deleted; peer kind and `/health` field renamed, the old field kept for one release (A25). | `server.mjs`, `src/registry.mjs`, `main.mjs`, `renderer/broker-restart.js` | broker tests |
| 6.5 | **Built 2026-12-03** on `feat/broker-sdk-agent`; the manual check is open (what to look at: the backlog file of 6.3, B1). Web page: permission options and wording. | `public/index.html` | manual check |

### Phase 7: clean-up

| ID | Task | Done when |
|---|---|---|
| 7.1 | Wording: package descriptions, both READMEs, hints, comments. | `git grep -i acp` leaves only history |
| 7.2 | `scripts/sdk-probe`: port `cache-ttl.mjs --live` and `replay-vs-file.mjs` to the SDK or delete them; README. | no `--acp` in `scripts/` |
| 7.3 | Guard test: no `--acp`, no `AcpConnection`, no `session/…` method string in `electron/`, `src/`, `server.mjs`. | test passes |
| 7.4 | Backlog file with everything deferred, the open items of section 3.2 included. | `docs/superpowers/backlog/YYYY-MM-DD-acp-to-sdk-deferred.md` merged |

---

## 6. Order and gates

```
main:             Phase 0 ──G0──┐      Phase 1 ──> Phase 2 ──┐                    ┌──> Phase 4, 6, 7
feat/sdk-backend:               └────────────────────────────┴──> Phase 3 ──G3────┘ (merge 3.34)
```

- Phase 1 does not wait for the open questions: it only moves today's code. It can start during Phase 0.
- Phase 3 starts when G0 is approved and Phases 1 and 2 are on `main`.
- Inside Phase 3: 3.1-3.6 first (pure), then 3.7-3.10 (a session that answers), then the rest in any order; 3.31 to
  3.34 last, in that order.
- While Phase 3 runs, `main` is merged into `feat/sdk-backend` at least after every release. After Phase 1 the
  session code of `main.mjs` only calls the backend interface, so new features on `main` meet the branch in
  `backend/` only when they need a new backend call; such a feature adds the call to the ACP backend on `main` and
  to the SDK backend on the branch.
- Phase 6 does not depend on Phase 3; it can run any time after Phase 2.

## 7. Risks

- **The translator's tool mapping (3.2)** carries most of the visible behaviour: titles, kinds, diffs and paths were
  given by ACP and must now be derived per tool. It needs the fixtures of 0.2 and will need new cases as tools appear.
- **One runtime for many sessions**: a crash ends all sessions of that command at once (today one).
- **Slash commands (V2)**: if the SDK does not run them from a prompt, the command popup needs its own execution path.
- **Mid-turn send (V7)** relies today on an ACP side effect; the emulation changes timing.
- **The double is not the SDK**: the UI checks prove the app against the double; the fixtures of 0.2, the live smoke
  test (3.32) and the owner's use before the merge (G3) prove it against Copilot.
- **No fallback after the cut-over (D2)**: a blocker found after 3.34 is fixed forward or answered by installing the
  previous release. G3 is the only chance to find it before users do.
- **A long-lived branch**: Phase 3 is 34 tasks while `main` keeps releasing. Phase 1 is what keeps the conflicts
  small; skipping it would put every later change of `main.mjs` in conflict with the branch.
