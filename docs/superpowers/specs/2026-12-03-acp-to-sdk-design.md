# ACP to Copilot SDK migration — design

**Status:** draft for the owner's approval (gate G0 of the master plan). Task 0.5 of
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`. Reviewed once (2026-12-03); what that review left open
is in `docs/superpowers/backlog/2026-12-03-acp-to-sdk-design-deferred.md`.

**Sources:** the master plan (decisions D1 to D7, inventory A1 to A27, B1 to B16); the API notes
`docs/superpowers/specs/2026-12-02-sdk-api-notes.md` (sections 3, 4 and 6); the code at `5a41cbf`; the probe runs
of 2026-12-02/03 on the development machine (SDK 2.0.1, Copilot CLI 1.0.119, a personal account on the free plan,
model `auto`) and the fixtures made from them (`electron/test/fixtures/sdk/events/`, task 0.2).

Marks: **[run]** seen in a probe run on the development machine, **[types]** read in the SDK's type definitions
only, **[company]** needs a run on the company PC (other models, company agents and skills, a long context tier),
**[owner]** a choice this spec makes that the owner may want to change (all are listed in section 11).

## Intent

The desktop app talks to Copilot through one module, the backend. Today that module speaks ACP to one process per
session. After the migration it speaks the SDK to one runtime process per Copilot command. Nothing above the
backend changes its vocabulary: the renderer, the cache keeper, the reply fallback, the changes tracker and the
tests keep reading the session updates they read today. This spec fixes that vocabulary, the backend interface, and
the translation between the two sides, so that Phases 1 to 3 can be built task by task without a new decision in
each task.

## Goals

1. The **session update contract**: every update kind and every field a consumer reads, written down once
   (section 1). After Phase 1 it lives in `electron/session-updates.mjs`.
2. The **backend interface** main uses (section 2), the same for the ACP backend of Phase 1 and the SDK backend of
   Phase 3.
3. The **mapping tables**: SDK event to session update (section 3), app intent to SDK call (section 4), permission
   request to card and answer to decision (section 5), config options (section 6), history (section 7).
4. The **answers to V1 to V17** with what is still open (section 9), and the changes to the master plan that
   follow from them (section 10).

## Non-goals

- New features. Everything the SDK can do and ACP could not (model-switch dialog, questions from the agent, plan
  exit card, steering, reject with feedback) is Phase 4 and gets its own spec.
- The broker's own sessions (Phase 6) and the UI-check double (Phase 2): each has its own spec. This spec only
  says what they can reuse.
- Code. Function bodies are left to the tasks; this spec fixes shapes, names and rules.

## Anti-goals (a failure even if it works)

- A change in `electron/renderer/` that is needed only because the SDK names something differently. The
  translation belongs in the backend (D3).
- A second reader of Copilot's files where the SDK has a call, or a write to Copilot's files at all.
- An answer to a permission request that the user did not give and that today's code would not give either.
- Behaviour that depends on something only seen on the free plan (one model, no custom agents) without a
  **[company]** mark.

---

## 1. The session update contract

A session update is a plain object with a `sessionUpdate` kind. Main sends it to the window on `session:update`
(`acp:update` until task 1.2) as `{ sessionId, update }`. The six kinds of `TURN_CONTENT` are the content of a
turn; the others are session state. The fields below are all the fields any consumer reads today (inventory of
2026-12-03); a backend may send more, nobody reads them.

| Kind | Fields read | Read by |
|---|---|---|
| `user_message_chunk` | `content: { type: "text", text }` | renderer (shown when no prompt of its own runs), replay filter |
| `agent_message_chunk` | `content.text`, `messageId?`, owner | renderer, activity, keeper turn, reply fallback, mid-turn queue |
| `agent_thought_chunk` | `content.text`, `messageId?`, owner | renderer, activity |
| `tool_call` | `toolCallId`, `title`, `kind`, `status`, `locations[] { path, line? }`, `content[]`, `rawInput`, `rawOutput`, owner | renderer, activity, tool tracker of the queue, reply fallback, changes tracker |
| `tool_call_update` | the same fields, each optional; a present field replaces the stored one | same |
| `plan` | `entries[] { content, status }` | renderer |
| `session_info_update` | `title` | renderer (header and session list) |
| `config_option_update` | `configOptions[]` (section 6) | main (stores, rewrites with the Context select), renderer |
| `available_commands_update` | `availableCommands[] { name, description, input?: { hint } }` | renderer (command popup) |
| `usage_update` | `used`, `size` | main only (context meter, keeper) |

Rules that are part of the contract:

- **Owner.** An update of a sub-agent carries `_meta["github.com/copilot"].agentId`. The path stays as it is: three
  modules read it (`tool-calls.js`, `message-queue.js`, `fallback.mjs`) and a rename buys nothing. **[owner]**
- **`user_message_chunk` never has an owner.** The renderer shows every such chunk as a message of the user and
  main's replay filter treats it as the start of a turn; neither looks at an owner.
- **`messageId`** groups chunks into one bubble and is the key of `messageTimes` (`assistant.message.data.messageId`
  in `events.jsonl`). The SDK's deltas carry the same id as the stored message **[run]**, so message times keep
  working unchanged.
- **Tool status** is `pending`, `in_progress`, `completed` or `failed`. A finished status never goes back. The
  renderer adds `interrupted` itself.
- **Tool `kind`** is `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch` or `other`. The changes
  tracker acts on `edit`, `delete`, `move` only, and resolves every `locations[].path` and diff `path` against the
  session folder: they must be real file paths.
- **Tool `content[]`** items: `{ type: "diff", path, oldText, newText }` (`oldText: null` means nothing was
  removed) and `{ type: "content", content: { type: "text", text } }`.
- **Text conventions** the renderer parses, which the translator therefore has to produce (section 3):
  - the chunk `Info: Operation cancelled by user` is the switch point of a mid-turn send;
  - an owned `agent_message_chunk` without `messageId` whose text starts with `Error:` marks that sub-agent failed;
  - a task tool is a tool whose `rawInput` has `agent_type` and `prompt`; `rawInput.mode` tells sync from background;
  - a tool titled `read_agent` and the line `agent_id: <uuid> … status: <word>` in a result link a background
    sub-agent to its task;
  - a tool titled `relay-<tool>` is a relay tool.
- **Updates outside a prompt are normal.** A turn the app did not start (section 3.5) produces the same updates;
  no consumer may assume a prompt is in flight when an update arrives.
- `current_mode_update` is not part of the contract: nobody reads it. The mode is a config option (section 6).

The other session channels keep their payloads; only the prefix changes in task 1.2: `session:replayed
{ replayId }`, `session:permission { sessionId, reqId, toolCall, options }` (section 5), `session:exit { sessionId,
code, signal, stderr }`, `session:notice { sessionId, text }`.

---

## 2. The backend interface

`createBackend(deps)` in `electron/backend/index.mjs` returns the one backend of the build. Names below replace the
sketch in section 4 of the master plan.

**Backend**

| Member | Result | Notes |
|---|---|---|
| `listSessions()` | `{ sessions: [{ sessionId, cwd, title, updatedAt }], complete }` | main adds `lastActivityAt` as today |
| `createSession(params)` | a handle | |
| `openSession(params)` | a handle | |
| `fork(sessionId, target, { cwd })` | `{ sessionId, cwd, name, prefill }` | `target` is `{ ordinal, text, where }` (section 7) |
| `countFrom(sessionId, target)` | `{ removedUserMessages, removedEvents }` | read-only |
| `delete(sessionId)` | `{ leftover, store }` or `{ stuck }` | today's result shape; main closes an open handle first |
| `needsLogin(error)` | boolean | |
| `stopAll()` | promise | awaited at quit |

`params` is `{ cwd, sessionId?, command, tier, promptText, name?, relay: { name, url, headers } | null }`.

**Session handle** (an `EventEmitter`)

| Member | Result | Notes |
|---|---|---|
| `sessionId`, `configOptions`, `capabilities` | | `capabilities`: `{ images, liveContextTier, nativeHistory, modelConfirmation, commands }` |
| `start()` | promise | **A handle emits nothing before `start()`.** Main subscribes, then calls it. For an opened session the promise resolves when the whole history has been emitted; for a new one, when the events held during creation have been. |
| event `update` | a session update | |
| event `permission` | `{ reqId, toolCall, options }` | section 5 |
| event `notice` | `{ text }` | a line for the session's log |
| event `tier` | `{ tier }` | Copilot changed the context tier by itself; main stores it as `followNativeTier` does today |
| event `exit` | `{ code, signal, stderr }` | only for an end the app did not ask for |
| `pendingPermissions` | number | open requests with a card; main's "busy" facts read it |
| `liveTier` | `"default"`, `"long_context"` or `null` | what the Context select shows when it differs from the stored tier |
| `prompt(blocks)` | `"end_turn"`, `"cancelled"`, or it throws | `blocks` are today's ACP content blocks |
| `command(name, input)` | same as `prompt` | a slash command (section 4.3); `capabilities.commands` says it exists |
| `cancel()` | | open permission requests are settled by it |
| `answerPermission(reqId, optionId)` | boolean | `optionId: null` means "dismissed" |
| `setConfigOption(id, value)` | `configOptions` or `null` | |
| `setContextTier(tier)` | `{ configOptions }`, `{ reopen: true }` or `{ refused }` | |
| `setPrompt(promptText)` | `{ applied: true }` or `{ reopen: true }` | section 4.5 |
| `rename(name)` | the name as set | |
| `compact(instructions)` | `{ success, text? }` | for the keeper |
| `truncate(target)` | `{ removedUserMessages, reopen }` | section 7 |
| `close()` | promise | |
| `exited` | boolean | |

What stays in main, as today: the map of open sessions and the "already open" answer of `sessions:open` (it
resends cards and held messages and replays nothing); `session:replayed`, sent in the `finally` around
`openSession` and `start()` with the window's `replayId`, so it follows the replay also when the open fails; the
keeper, the reply fallback, the changes tracker, the replay filter and the Context select, which work on updates.

The ACP backend of Phase 1 answers `capabilities.commands: false`, `setPrompt` with `{ reopen: true }` and `truncate`
with `reopen: true`; that is today's behaviour behind the interface. Its `start()` is where `session/new` answers or
`session/load` runs.

---

## 3. SDK events to session updates

`backend/sdk-events.mjs` exports a translator: `createTranslator({ replay })` with `push(event)` returning
`{ updates: [], signals: [] }`. It is pure and holds only the small state named below, so it runs on the fixture
files of task 0.2. `signals` are for the backend (turn end, refresh a list, permission), never for the window.
Events with a type not listed are ignored; that is most of them (`model.*`, `system.message`,
`system.notification`, `instruction.update`, `assistant.streaming_delta`, `session.skills_loaded`, …).

Sessions are created with `events: { streaming: true, includeSubAgentStreamingEvents: true }`. Two rules hold for
every table below:

- **Owner.** An event with an `agentId` in its envelope belongs to a sub-agent. A content update made from it
  (text, thought, tool) carries that id as its owner.
- **Root only.** Session state and turn signals are taken from events **without** an `agentId` only: a sub-agent
  has its own `session.model_change`, `session.usage_info`, `session.error` and `user.message` **[run]**, and none
  of them is the session's.

### 3.1 Text (task 3.1)

| SDK event | Update |
|---|---|
| `assistant.message_delta { messageId, deltaContent }` | `agent_message_chunk` with that text and `messageId` |
| `assistant.message { messageId, content }` | nothing if a delta with this `messageId` was translated; otherwise one `agent_message_chunk` with the whole `content` (history replay, and a message that arrived without deltas). Empty `content` (a message that only requests tools) gives nothing. |
| `assistant.reasoning_delta { reasoningId, deltaContent }` | `agent_thought_chunk`, `messageId` = `reasoningId` |
| `assistant.reasoning { reasoningId, content }` | nothing if a delta with this `reasoningId` was translated or `content` is empty; otherwise one `agent_thought_chunk` |
| root `user.message { content }` | `user_message_chunk` with `content` |
| `user.message` with an `agentId` (the prompt of a task **[run]**) | nothing |

State: the sets of message and reasoning ids already streamed.

- A final `assistant.reasoning` either repeats the id of its deltas or has no text (its id is then an opaque blob)
  **[run]**; it is ephemeral, so a stored history has none.
- `assistant.message.reasoningText` is used in replay only, as one thought chunk before the message's text, with
  `messageId` = the message's id plus `:reasoning`. Live it is ignored: the deltas already showed it. Whether
  `session/load` showed thoughts of old turns is not known; the UI check of task 3.6 compares the two and the row is
  dropped if it did not.
- Live root `user.message` events are translated too. The renderer ignores them while its own prompt runs and
  shows them otherwise, which is what a message queued by the runtime needs.

### 3.2 Tools (task 3.2)

`backend/sdk-tools.mjs` exports `describeTool({ toolName, toolTitle, arguments, mcpServerName, shellToolInfo })`
returning `{ title, kind, locations }`, and `diffContent(unifiedDiff, paths)` returning content items.

| SDK event | Update |
|---|---|
| `tool.execution_start` | `tool_call { toolCallId, title, kind, status: "pending", rawInput: arguments, locations }` |
| `permission.completed` with a `result.kind` that starts with `approved`, for a known `toolCallId`; `tool.execution_progress`; first `tool.shell_output` | `tool_call_update { toolCallId, status: "in_progress" }`, once per tool |
| `tool.execution_complete`, `success: true` | `tool_call_update { status: "completed", content, locations?, rawOutput }` |
| `tool.execution_complete`, `success: false` | `tool_call_update { status: "failed", rawOutput: { message: error.message, code: error.code } }` |

A tool whose permission request was cancelled gets no completion event **[run]**; the renderer settles it when the
turn ends, as it does for a killed tool today.

The tool table. Tool names are those seen in runs; a name not in the table gets the last row.

| `toolName` | `kind` | `title` | `locations` | `content` at completion |
|---|---|---|---|---|
| `view` | `read` | `toolTitle` | `arguments.path` (line from `view_range[0]` when present) | `result.content` as text |
| `apply_patch` (argument is the patch text **[run]**) | `edit`; `delete` when every file of the patch is deleted; `move` when it has a `*** Move to:` line | `toolName` | at start the paths of the `*** Add File:`, `*** Update File:`, `*** Delete File:` and `*** Move to:` lines; at completion `fileEdits[].path` | `diffContent(result.detailedContent, fileEdits)` |
| other edit tools (`edit`, `create`, `str_replace_editor`, … **[company]**) | `edit` | `toolName` | `arguments.path`; `fileEdits[].path` at completion | `diffContent` when `detailedContent` holds `diff --git`, else text |
| `rg`, `grep`, `glob` | `search` | `toolTitle` | none | `result.content` as text |
| `powershell`, `bash` and the other shell tools (`shellToolInfo` present) | `execute` | `arguments.command` (first line, as ACP showed the command) | none | `result.content` as text |
| `task` | `other` | `arguments.name ?? arguments.description ?? "task"` | none | `result.content` as text |
| `read_agent` | `other` | `"read_agent"` | none | `result.content` as text |
| MCP tool (`mcpServerName` present) | `other` | `toolName`, which already is `<server>-<tool>` **[run]** | none | `result.content` as text |
| anything else (`sql`, `exit_plan_mode`, `report_intent`, …) | `other` | `toolTitle ?? toolName` | none | `result.content` as text |

- `rawInput` is always the tool's `arguments` unchanged, so a task keeps `agent_type`, `prompt` and `mode` **[run]**.
- `rawOutput` at completion is `{ content: result.content }` when `content` items were sent, so activity's
  fallback reader finds the text either way.
- **Paths never come from a diff text.** A `diff --git` text names files as `a/C:/Users/…` with forward slashes,
  `/dev/null` for a created or deleted file, and extra lines (`create file mode`, `copilot:whole-file-v1`)
  **[run]**; the changes tracker would resolve such a name to a wrong file. `locations` and every diff item's
  `path` come from the patch lines at start and from `fileEdits[].path` at completion, which are native paths
  **[run]**.
- `diffContent` splits the text at its `diff --git` lines and makes one `diff` item per part, in order, with the
  path of the `fileEdits` entry of the same position: `newText` is the added lines of the part's hunks, `oldText`
  the removed lines, or `null` when there are none. Header lines (`diff`, `index`, `create file mode`, `---`,
  `+++`, `copilot:…`, `@@`) are never content. When the number of parts and of `fileEdits` entries differ, the
  whole text is sent as one text item and the paths go into `locations` only. The renderer shows exactly these two
  blocks today.
- A `view` result is also a `diff --git` text, with context lines only **[run]**; it is sent as text
  (`result.content`), not as a diff.
- The paths of an edit must be known **at start**, before the file changes: the changes tracker takes its starting
  point there, and after "allow for the session" no permission request comes first. That is why the patch text is
  parsed.

### 3.3 Sub-agents (task 3.3)

| SDK event | Update |
|---|---|
| a text, thought or tool event with envelope `agentId` | the same update with the owner set |
| `subagent.failed { error }`, when the task's tool call (`data.toolCallId`) has **already completed** (a background task) | owned `agent_message_chunk` without `messageId`, text `Error: <error>` |
| `subagent.failed` while the task's tool call is still open (a sync task) | nothing: the `tool.execution_complete { success: false }` that follows **[run]** fails the task, and the error text is shown once |
| `subagent.started`, `subagent.completed`, `subagent.configured`, `subagent.selected` with an `agentId`, a sub-agent's `session.error` | nothing |

The task's result text is what the renderer merges into the group; the link between a task and its sub-agent stays
the renderer's own rule (one open sync task, or the `agent_id:` line). The SDK knows the link exactly
(`subagent.started` has the task's `toolCallId` and the envelope's `agentId`); using it needs a contract field and a
renderer change, so it is a Phase 4 candidate, not parity. On the free plan every sub-agent failed with "model not
supported", so a working sub-agent, a background one and `read_agent` are **[company]**.

### 3.4 Session state (task 3.4)

All rows are root only.

| SDK event | Update or signal |
|---|---|
| `session.title_changed { title }` | `session_info_update { title }` |
| `session.usage_info { currentTokens, tokenLimit }` | `usage_update { used, size }` |
| `session.model_change`, `session.mode_changed`, `session.permissions_changed`, `session.custom_agents_updated`, `subagent.selected` / `subagent.deselected` | signal `config`: the backend rebuilds the config options (section 6) and emits `config_option_update` when they changed |
| `session.todos_changed` | signal `todos`: the backend calls `plan.readSqlTodos()` and emits `plan { entries }`, one entry per row: `content` = the row's `title` (its `id` when the title is empty), `status` mapped to `pending`, `in_progress`, `completed` |
| `commands.changed`, `session.skills_loaded` | signal `commands`: the backend calls `commands.list` and emits `available_commands_update` |
| `session.compaction_complete` | nothing for the window (the context meter follows from the `session.usage_info` after it **[run]**). It may arrive after the turn's idle, so nothing waits for it inside a prompt. |

- A new session's first title is set by Copilot from the first prompt **[run]**; it arrives the same way.
- `commands.changed` carried an empty list in every run **[run]**, so the list is always read with
  `commands.list({ includeBuiltins: true, includeSkills: true })`: after create, after resume, and on the signal.
- `session.todos_changed` has no data **[run]**. The to-do rows are read on the signal and once after a replay.
  Their statuses beyond a fresh row are **[types]**; the mapping treats `done` and `completed` as `completed`,
  `in_progress` as itself and anything else as `pending`.
- The plan file (`plan.read()`) is not shown in parity scope: ACP did not show it either.

### 3.5 Turns (task 3.5)

`session.idle` is **not** the end of a turn. The runtime sends it only when nothing runs in the background: with a
shell command or a sub-agent still running, the main agent's turn ends with `assistant.idle` and `session.idle`
comes minutes later, after turns the app never asked for **[run]** (fixture `steering-immediate`: a background
shell finishes, a `system.notification` starts a new turn). And prompts queued by the runtime run one after
another with no idle of any kind between them **[run]** (fixture `queue`). So a prompt is tied to its own
message, not to the next idle.

The backend keeps the prompts in flight in the order they were sent, each with the `messageId` that `send()`
returned; the runtime repeats that id in the prompt's `user.message` **[run]**. A prompt is *waiting* until its
`user.message` arrives and *running* after it.

| SDK event (root only) | Effect |
|---|---|
| `user.message` whose `messageId` is a prompt in flight, `delivery` not `steering` | that prompt is running; a prompt that was running before it resolves `"end_turn"` (the runtime went on to the next message) |
| `assistant.idle` without `aborted` | the running prompt resolves `"end_turn"` |
| `abort { reason: "user_abort" }` (an interrupt: it follows the turn's `assistant.turn_end`) | the running prompt resolves `"cancelled"` |
| `abort { reason: "user_initiated" }` (Stop: text keeps arriving after it **[run]**) | the running prompt is marked stopped; nothing resolves yet |
| `assistant.idle { aborted: true }` | every prompt marked stopped, and every prompt `cancel()` took out of the queue, resolves `"cancelled"` |
| `session.error { message }` | the message is kept for the running prompt (see below) |
| `session.idle` | nothing for prompts; a safety net: a prompt still running here resolves as `assistant.idle` would have |
| runtime exit (section 4.6) | every prompt in flight rejects |

- **Turns the app did not start** (a background shell or sub-agent finished, an autopilot continuation) have no
  prompt. Their updates are delivered like any others. Main's `prompting` flag is false during such a turn, as it
  is today when ACP sends updates outside a prompt; a prompt sent meanwhile is queued by the runtime and resolves
  by the rules above. Showing "Copilot is working" for such a turn is not parity (ACP had no signal for it) and is
  a Phase 4 candidate.
- **Errors.** A root `session.error` does not always end the turn: after a rate limit the runtime may ask to
  switch models and go on **[types]**. So the error's message is kept, and at the turn's `assistant.idle` the
  running prompt rejects with it if no `assistant.message` arrived after the error; otherwise it resolves and the
  message is sent as a `notice`. No run has shown a root `session.error` (fixture `error` is missing, section 8);
  until one has, the backend also rejects the prompt when 15 s pass after the error without any root event and
  `session.rpc.metadata.isProcessing()` answers false.
- `stopReason` values other than these two (`max_tokens`, `refusal`) were ACP's; the SDK path reports such an end
  as `end_turn` or as a thrown error.

Seen orders **[run]**: a normal end is `assistant.turn_end`, `assistant.idle`, `session.idle`. Stop is
`abort { user_initiated }`, more deltas, `agent.interrupted`, `assistant.turn_end`, `assistant.idle { aborted }`,
`session.idle { aborted }`. An interrupt with a queued prompt is `agent.interrupted`, `assistant.turn_end`,
`abort { user_abort }`, the queued `user.message` and its turn, then `assistant.idle`, `session.idle`. Stop with
an open permission request adds `permission.completed { result: { kind: "cancelled" } }` before `abort`.

### 3.6 History replay (task 3.6)

`openSession` resumes the session; `start()` translates `session.getEvents()` with `replay: true` and emits the
updates:

- root `user.message` → `user_message_chunk`; `assistant.message` → one whole chunk with its `messageId`;
  `tool.execution_start` and `tool.execution_complete` → a `tool_call` and its final update; sub-agent events keep
  their owner. A tool without a completion (the session was killed) stays `pending`; the renderer's end-of-replay
  code settles it as it does today.
- Session state events are not replayed as updates, and the ephemeral ones (`session.usage_info`,
  `session.title_changed`, idle events) are not in the list at all **[run]**. After the replay the backend emits
  the current state once: `session_info_update` (from `name.get()` or the list entry), `available_commands_update`,
  `plan`, and `usage_update` from `metadata.contextInfo()`. The config options are in the handle.
- Events from before a compaction are still returned **[run]** and are shown, as `session/load` showed them.
- The keeper's ping turns are in the history as user messages; main's replay filter drops them as today.
- What `getEvents()` returns right after a resume has not been captured as a fixture (the fixtures are live
  streams). Task 3.6 starts by recording one with the probe.

---

## 4. App intents to SDK calls

### 4.1 Runtime, create, open (tasks 2.1, 3.7, 3.8, 3.17, 3.19)

- One runtime per Copilot command (D4), held through a lease while any session or the session list uses it. The
  session list, and a fork or delete of a session that is not open, need a runtime when no session is open: they
  take the lease of the default command.
- **Options of every session:**

  ```
  clientName: "copilot-relay-desktop"
  workingDirectory: cwd
  enableConfigDiscovery: true
  events: { streaming: true, includeSubAgentStreamingEvents: true, onEvent }
  permissions: { onRequest: () => ({ kind: "no-result" }) }        // section 5
  mcp: { servers: { relay: { type: "http", url, headers, tools: ["*"] } } }   // only when the relay is on
  instructions: { directories: [promptDir] }                       // section 4.5
  name                                                             // create only, for a delegated child
  ```

- **No `interaction` handler is registered in parity scope.** Without one the model is not offered the tools that
  ask the user (`exit_plan_mode` was never called without a handler **[run]**), and the SDK itself answers "no" to
  a request to switch models after a rate limit **[types]**. That is what ACP sessions do today. Questions from
  the agent, the plan-exit card and the automatic model switch are tasks 4.4, 4.5 and a new candidate in 4.7.
- `createSession`: `client.createSession(options)`. Events that arrive before it resolves are held (A10) and
  emitted by `start()`.
- `openSession`: `client.rpc.sessions.checkInUse({ sessionIds: [id] })` first; when the session is in use the
  handle emits a `notice` ("This session is also open in another Copilot. Changes made there are not shown here.")
  and the open goes on **[owner]**: today nothing prevents it either, and a session held through ACP is not even
  reported **[run]**. Then `client.resumeSession(id, options)`.
- `listSessions`: `client.rpc.sessions.list({ source: "local" })`; an entry becomes `{ sessionId, cwd:
  context.cwd, title: name ?? summary ?? "", updatedAt: modifiedTime }`; entries without `context.cwd` are left out
  as today; `complete: true`. `client.listSessions()` is not used: it drops `name` **[run]**. Speed with hundreds
  of sessions is **[company]**; `metadataLimit` is the lever if it is slow.
- `needsLogin`: the runtime start checks `getAuthStatus().isAuthenticated` (task 2.2); the backend maps that
  failure to today's login hint.

### 4.2 Prompt, cancel, mid-turn send (tasks 3.9, 3.10, 3.30)

- `prompt(blocks)`: text blocks are joined into `prompt`; an image block becomes `attachments: [{ type: "blob",
  data, mimeType, displayName }]`. `session.send({ prompt, attachments })` returns the message id the prompt waits
  on (section 3.5). `sendAndWait` is not used (60 s default timeout, and it waits for `session.idle`).
- `capabilities.images` is true unless the current model declares that it has no vision. Blobs of 2 MB and 8 MB
  were accepted **[run]**; a model without vision is **[company]**. The app's own size limit stays.
- `cancel()`: `queue.clear()`, then `session.abort()`. The waiting prompts are taken out of the queue and resolve
  with the running one (section 3.5). Open permission requests are cancelled by the runtime itself **[run]**; the
  backend drops its cards' entries when `permission.completed` arrives.
- **Mid-turn send.** A second `prompt()` while one is running: `session.send({ prompt, mode: "enqueue" })`, then
  `session.rpc.interruptMainTurn({ flushQueued: true })`.
  - `interrupted: true`: at the `abort { user_abort }` that follows, the backend emits the chunk `Info: Operation
    cancelled by user` (the switch marker the queue expects) and the first prompt resolves `"cancelled"`. The
    marker is emitted only for an abort the backend caused this way, never for Stop.
  - `interrupted: false` (the turn ended in between): no marker; the first prompt resolves `"end_turn"` by its own
    idle or by the second prompt's `user.message`, whichever the runtime sends.
  - Either way the second prompt resolves at the end of its own turn.

### 4.3 Slash commands (task 3.9a)

A prompt whose text is `/compact` goes to the model as plain text **[run]**, so a command has its own path.

- Main decides, in `sessions:prompt`: for the sources `app` and `human` (what the owner typed) and only then,
  when the text matches `/<name>` or `/<name> <input>` and `<name>` is a name or alias of the session's command
  list, it calls `handle.command(name, input)`. Everything else goes to `prompt()`. A message from the relay or
  the keeper never runs a command **[owner]**: a session must not be able to make another one run `/compact` or
  `/rename`. Relay messages start with a `[from …]` line today, so nothing that works now stops working.
- `command()` calls `session.rpc.commands.invoke({ name, input })` and maps the result:

  | Result `kind` | Effect |
  |---|---|
  | `agent-prompt { prompt, displayPrompt, mode? }` | `session.send({ prompt, displayPrompt, agentMode: mode })`, waited for like a prompt; the result of the turn is the command's result |
  | `text { text }` | one `agent_message_chunk` with the text (terminal colour codes removed); resolves `"end_turn"` |
  | `completed { message? }` | the message as a chunk when present; resolves `"end_turn"` |
  | any other kind (`select-subcommand`, `show-dialog`, `set-model`, …) | a `notice`: "/<name> needs Copilot's own terminal interface."; resolves `"end_turn"` |

- The renderer keeps its own commands: `/agent` (when the session has agents) and `/rename <name>`, which goes to
  `rename()`. `/model` is not one of them: it reaches `commands.invoke` and, as far as the types tell, answers with
  a kind of the last row. The header's Model select is the way to switch.
- The renderer's rule for a command that leaves no user message (it removes the bubble) keeps working: a command
  that is not an `agent-prompt` records no `user.message`.
- After an `agent-prompt` the bubble shows what the user typed while the history stores the expanded prompt.
  Whether `user.message` also keeps the display text is **[company]** (no skill or prompt file on this account).
  Until it is known, a fork or an edit at such a message finds it by its position only (section 7).
- `commands.enqueue` is never used: it answers `queued: true` and nothing happens **[run]**.

### 4.4 Rename, keeper, config (tasks 3.13, 3.14, 3.15)

- `rename(name)`: `session.rpc.name.set({ name })`; the title arrives as `session.title_changed` **[run]**. The SDK
  takes 1 to 100 characters and refuses more with a message; main allows 200 today. The backend cuts a name to 100
  characters and returns the name as set, so a long name is shortened and not refused **[owner]**. No reply line to
  swallow, so main's `renaming` filter goes away with the ACP backend.
- A delegated child is created with `name`; when the relay assigns it another final name after registration, main
  calls `rename(finalName)` as it sends `/rename` today.
- Keeper ping: `prompt()` with the ping text, as today; main's keeper filter is unchanged.
- Keeper compaction: `compact(instructions)` calls `session.rpc.history.compact({ customInstructions })` and
  answers its `success`. `tokensRemoved` may be 0 on a successful compaction **[run]** and must not be read as a
  failure. The keeper's compaction text loses its `/compact ` prefix on this path.
- `setConfigOption`: section 6.

### 4.5 Session prompt, command, context tier (tasks 3.18 to 3.21)

- **Session prompt.** The prompt is not stored with the session **[run]**, so it is passed on every create and
  resume, as a folder in `instructions.directories`.
  - The backend owns the folders: one per handle (`run/p-XXXX`, written by today's `writePromptDir`), made before
    create or resume, removed by `close()` and by `stopAll()`. Today the folder belongs to the session's process
    and dies with it; the handle takes that role. `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` is not set for a runtime: it
    would be one value for all its sessions. `instructionsEnv` goes away with the ACP backend.
  - `setPrompt(promptText)` writes a **new** folder, calls `session.rpc.options.update({ instructions:
    { directories: [newDir] } })`, removes the old folder and answers `{ applied: true }` **[run]**: no reopen. A
    new folder, not the same one rewritten, because whether the runtime reads a folder again is not known.
- **Command.** A session with another Copilot command lives on another runtime. A command change answers `{ reopen:
  true }`; the renderer's existing reopen resumes the session on the other runtime.
- **Context tier.** `setContextTier(tier)`: `session.rpc.model.switchTo({ modelId: <current>, contextTier: tier,
  requireAvailable: true })`; `{ configOptions }` when applied, `{ refused }` with the message otherwise.
  - After create and after resume the stored tier is applied the same way when `model.getCurrent().contextTier`
    differs. If that fails (the model has no such tier), the handle emits a `notice` with the reason and the
    session goes on with the tier it has; `liveTier` then makes the Context select show the truth, as today.
  - The types say the tier is restored from the session's journal on a resume **[types]**; no run has shown it
    (V5, **[company]**). The rule above is right either way.
  - A root `session.model_change` whose `contextTier` differs from the last tier the app set emits `tier`; main
    stores it, as `followNativeTier` does today.
  - `capabilities.liveContextTier` is true, so the "restarts this session's Copilot" wording and the `{ reopen:
    true }` path are unused (removed in 4.2).

### 4.6 Close, exit, quit (task 3.16)

- `close()`: `session.disconnect()`, the prompt folder is removed, the lease is released.
- A killed runtime produces no event on its sessions and no lifecycle event **[run]**. The lease reports the
  process exit; the backend then rejects the prompts in flight and emits `exit { code, signal, stderr }` on every
  handle of that runtime. A call that fails with a lost connection while the process still lives is treated the
  same way after the lease confirms the client is unusable.
- `session.shutdown { shutdownType: "error" }` on a live session emits `exit` with `errorReason` as `stderr`
  **[types]**.
- Quit: `stopAll()` as today.

---

## 5. Permissions (task 3.11)

A session without a permission handler gets no request at all: the tool call fails at once **[run]**. So every
session registers a handler, and the handler always answers `{ kind: "no-result" }`: the decision is made from the
`permission.requested` event and sent with `session.rpc.permissions.handlePendingPermissionRequest({ requestId,
result })`. One path for every request, an answer may come minutes later **[run]**, and `pendingRequests()` can
rebuild the cards if that is ever needed.

`backend/sdk-permissions.mjs` is pure: `decide(event, context)` returns `{ answer }` or `{ card }`, and
`resultFor(card, optionId)` returns the decision. `context` holds what the backend knows about the tool call from
its `tool.execution_start` (owner, MCP source), found by `toolCallId`; the start event always comes first **[run]**.

**Decided without a card**, in this order:

1. `resolvedByHook` is set: nothing to do.
2. A keeper turn is running: `{ kind: "reject" }`, and the keeper turn is stopped (today: "cancelled" and stop).
3. The relay is on, the request is `kind: "mcp"` with `serverName: "relay"`, `isRelayTool(toolName)` holds
   (`toolName` is `relay-<tool>` **[run]**), `managedApprovalRequired` is not set, **and the tool call's
   `mcpConfigSource` is the one the app's own server gets** (`"user"` for a server passed in the session options
   **[run]**): `{ kind: "approve-once" }`. With config discovery on, a repository can declare an MCP server of its
   own named `relay`; the source check keeps such a server from being approved by the app. Which of two servers
   with one name the runtime keeps is not known (section 9, open). The title map main keeps today (`toolTitles`)
   is not needed.

In `assisted` permission mode the runtime decides what it can by itself and asks for the rest; a request that
arrives is handled as above, whatever `assistedApprovalAssessment` says.

**The card** is today's payload `{ reqId, toolCall, options }`:

| Request `kind` | `toolCall.title` | `toolCall.kind` | `toolCall.locations` | `toolCall.rawInput` |
|---|---|---|---|---|
| `shell` | `fullCommandText` (first line) | `execute` | none | `{ command: fullCommandText, intention, warning? }` |
| `write` | `intention` ("Update file", "Create file", "Delete file") | `edit` | `fileName`, and the paths of `fileEdits[]` when it names more files | `{ fileName, diff }`; the `diff` without its `copilot:…` marker lines (the renderer shows a `diff` key as a coloured diff and drops the other header lines itself) |
| `read` | `intention` | `read` | `path` | `{ path }` |
| `mcp` | `toolName` (`<server>-<tool>`) | `other` | none | `args` |
| `url` | `intention ?? url` | `fetch` | none | `{ url }` |
| any other | `intention ?? kind` | `other` | none | the request without ids, sanitized to JSON |

`toolCall.toolCallId` is the request's `toolCallId`. The card's owner is the owner of that tool call (the envelope
`agentId` of its `tool.execution_start`); `permission.requested.ownerAgentId` is something else (a remote agent)
and is not used. The changes tracker reads `kind` and `locations` of a `write` card as its starting point, as
today.

| Option | `optionId` | `kind` | Shown when | Decision |
|---|---|---|---|---|
| Allow once | `allow_once` | `allow_once` | always | `{ kind: "approve-once" }` |
| Allow for this session | `allow_session` | `allow_always` | `shell` and `write` with `canOfferSessionApproval`; `read`; `mcp` | `{ kind: "approve-for-session", approval }` |
| Deny | `reject_once` | `reject_once` | always | `{ kind: "reject" }` |

`approval` is built from the request: `shell` → `{ kind: "commands", commandIdentifiers: commands[].identifier }`
**[run]**; `write` → `{ kind: "write" }`, `read` → `{ kind: "read" }`, `mcp` → `{ kind: "mcp", serverName,
toolName: <the tool's bare name> }` **[types]**: these three are checked by the live smoke test or a probe run
before task 3.11 is done. A request with `managedApprovalRequired` offers no session option.

`answerPermission(reqId, null)` (the card was dismissed: a mid-turn switch, a dead session) answers `{ kind:
"reject" }` unless the request is already settled **[owner]**. Today's answer is ACP's "cancelled", which the SDK
has no decision for; the other candidate, `user-not-available`, tells the model nobody is there, which is not what
happened. `permission.completed` for a request with a card removes the entry; a late answer is harmless (`success:
false`) **[run]**.

---

## 6. Config options (tasks 3.12, 3.13)

`backend/sdk-config.mjs` builds the array ACP used to send, in ACP's shape, from RPC results. It is rebuilt on the
`config` signal and after every set; an update is emitted only when the array changed.

An option is `{ id, name, description?, category, type: "select", currentValue, options: [{ value, name,
description?, _meta?: { copilotUsage } }] }`: the renderer shows only `type: "select"` with an `options` array.

| `id` | `name`, `category` | Values | Current value | Set by |
|---|---|---|---|---|
| `mode` | "Mode", `mode` | `interactive` ("Agent"), `plan` ("Plan"), `autopilot` ("Autopilot") | `mode.get()`, `session.mode_changed.newMode` | `mode.set({ mode })` |
| `model` | "Model", `model` | `client.listModels()` without the entries whose `policy.state` is not `enabled`: `value` = `id`, `name`; the price label in `_meta.copilotUsage`; no description (the type has none) | the id the session was set to: `model.getCurrent().modelId ?? session.model_change.newModel ?? "auto"` | `model.switchTo({ modelId, requireAvailable: true })` |
| `agent` | "Agent", `agent` | `""` (the default agent) and `agent.list()`: `value` = `name`, `name` = `displayName`, `description`; present only when the list is not empty | `agent.getCurrent()?.name ?? ""` | `agent.select({ name })`, `agent.deselect()` for `""` |
| `allow_all` | "Permissions", `permissions` | `off` ("Manual"), `auto` ("Assisted"), `on` ("Allow All") | `permissions.getMode()` | `permissions.setMode({ mode })` with `manual`, `assisted`, `allow-all` |

- The ids, categories and names are ACP's **[run]** (`mode`, `model`, `allow_all` on this account), so the header
  renders the same selects. ACP's mode values were URLs (`…/session-modes#agent`); nothing in the app stores or
  compares them, so the SDK's plain values are used.
- `allow_all` is not in the master plan's task 3.12; it is added (section 10). `auto` is offered only when
  `permissions` capabilities report assisted approval, as ACP's list did.
- **The model value is the selected id, never the resolved model.** With `auto` selected the events name the model
  that answered (`assistant.usage.model`); the option stays `auto`, as under ACP. The keeper and `usage.mjs` match
  the cache state by this id and already treat `auto` as "any model".
- `model.getCurrent()` was empty on the free plan **[run]**; the fallbacks in the table are required. `providerId`
  is not passed to `switchTo` (no custom provider in the app).
- The `agent` option, the default entry's label, the price label and the model entry fields behind it are
  **[company]**: this account has no custom agent and one model without a price. Task 3.12 is done when the header
  selects equal ACP's on the company account.
- **Set results.** `applied` → the rebuilt options. `confirmation_required` (model or mode) → the options
  unchanged, so today's "not changed" notice (`configNotApplied`) fires until task 4.1 adds the dialog.
  `deferred: true` (a switch during a turn) → the options with the requested value as current, corrected by
  `session.model_change` when it arrives **[owner]**: the alternative, reporting "not changed" for a switch that
  will happen, is worse.
- After an agent change main records `agentSetAt` as today; the reply fallback keeps reading the agent's tools
  from `events.jsonl` (task 3.27).
- The Context select stays main's synthetic option (`withContextOption`), fed with the handle's `liveTier` where
  it reads Copilot's own context option today. The helpers that looked for that option in ACP's list
  (`nativeContextOption`, `nativeValueFor`, `followedTier`) have nothing to find on this path and go away with the
  ACP backend.

---

## 7. History: fork, truncate, delete (tasks 3.22 to 3.25)

The app's cut target stays `{ ordinal, text, where }`: the user-message bubble and one of `beforeUser`,
`beforeReply`, `afterReply`.

- **`backend/history-cut.mjs`** (pure): the stored events of the session and a target give `{ eventId | null,
  removedUserMessages, removedEvents, prefill }`. It uses today's `cutIndex` and `countFrom` (they move here from
  `history.mjs`) on the events read from `events.jsonl` by today's read-only `readEvents`, and returns the `id` of
  the event at the cut index; `null` when the index is the end of the list.
- **A user message is a root `user.message` that is not a keep-alive.** Today's `isUser` and the "next user
  message" of `afterReply` do not look at `agentId`, so the prompt of a task counts as a message of the user: on a
  turn that ran a sub-agent, "after the reply" cuts inside the turn and the ordinals stop matching the bubbles. The
  moved code skips events with an `agentId`, which also matches what the replay shows (section 3.1). This is a fix
  of today's behaviour and gets its own test.
- Why the file and not `session.getEvents()`: a live session also returns events that are not stored (the
  `system.message` after every user message), and `fork` refuses such an id **[run]**. The file holds exactly the
  events a cut may name, with the same ids **[run]**, and it is the list today's ordinal rules were written for.
  The SDK cuts **before** the named event in both calls **[run]**, which is `cutIndex`'s meaning.
- When the runtime writes an event to the file is not measured. Cuts are refused during a prompt, so the file is
  at rest; if the target is still not found, the backend reads the file once more after 500 ms before it answers
  with today's "not found" error.
- **Fork:** `client.rpc.sessions.fork({ sessionId, toEventId: eventId ?? undefined, name: "Fork of <name>" })`. It
  answers `{ sessionId, name? }`; `cwd` in the result is the source session's (main passes it), `name` the one
  sent, `prefill` from history-cut. The runtime copies the files; the app writes nothing.
- **Truncate:** `session.rpc.history.truncate({ eventId })` on the open session; `eventId: null` means nothing to
  remove. `checkpointCleanupFailed` in the answer is logged, not shown. The handle then closes itself and answers
  `reopen: true`, so the renderer reloads the view exactly as it does today. Keeping the view open is task 4.3.
- **After a compaction:** a cut before the compaction works and removes the compaction too **[run]**; no special
  case.
- **Delete:** as today, main cancels a running turn (which settles open requests) and closes the handle; then
  `client.deleteSession(id)`, without waiting for a process. Copilot removes the folder and every row of
  `session-store.db` **[run]**, so `forgetInStore`, `purgeDeleted`, `closeAndWait` and `lingering` are not used on
  this path. The app's own stores are cleaned as today.
- **Busy sessions:** fork and truncate are refused while a prompt is in flight, as today (`refuseWhilePrompting`).
  Delete is not refused; it cancels.

Files the app still reads (never writes) after the cut-over: `events.jsonl` for `usage.mjs`, `last-activity.mjs`,
`messageTimes`, `countUserMessages`, content search, the reply fallback's tool lists and `history-cut`;
`workspace.yaml` for `sessionCreatedAt`. All are still written by the runtime **[run]**.

---

## 8. Fixtures and tests

- **Fixtures (task 0.2):** `electron/test/fixtures/sdk/events/<name>.jsonl`, one event envelope per line as the SDK
  delivered it, made by `scripts/sdk-probe/make-fixtures.mjs` from a probe run with `--raw-events`. Copilot's own
  prompts, tool definitions and diagnostics are dropped; the home folder is `~`, so a path in a fixture is not an
  absolute path.
- **Translator tests (3.1 to 3.6):** each feeds a fixture through `createTranslator` and compares the updates with
  an expected list written by hand for that fixture. `repo-track`, `activity`, `message-queue` and `fallback`
  tests are also fed with translated updates, so the contract is tested from both sides.
- **Turn tests (3.5):** the fixtures `turn`, `abort`, `interrupt-queued`, `queue`, `steering-immediate` (a turn
  that ends with background work running, then turns nobody sent) and `permission-abort` are played against the
  prompt rules with the message ids of their `user.message` events.
- **Missing fixtures**, each blocks only the row named:

  | Fixture | Needs | Blocks |
  |---|---|---|
  | a working sub-agent, a background one, `read_agent` | a plan where sub-agents run **[company]** | 3.3 "done" |
  | `error` (a failed turn of the main agent) | a probe scenario that provokes it | 3.5's error rule |
  | a resume: `getEvents()` of a stored session | a small probe addition (free) | 3.6 |
  | `agent-discovered`, `models` with prices and tiers, `model-overflow` | the company account | 3.12, 3.20, 4.1 |
  | edits by a model that does not use `apply_patch`; a patch with `*** Move to:` | another model **[company]** | 3.2's rows for them |
  | a slash command that answers `agent-prompt` | a skill or prompt file **[company]** | 3.9a, the cut at such a message |

- **Backend tests** use the fake SDK module of Phase 2; the live smoke test (3.32) covers what a double cannot:
  create, list, options, the three session approvals of section 5, disconnect, delete.

---

## 9. Answers to V1 to V17

| # | Answer | Open |
|---|---|---|
| V1 | API notes, sections 3 and 4. | |
| V2 | A prompt starting with `/` is plain text; commands run through `commands.invoke`; the list comes from `commands.list`; `commands.enqueue` does nothing. Section 4.3. | results for skills and prompt files **[company]** |
| V3 | `name.set` (emits `session.title_changed`, survives a resume); `history.compact` with `success`. Section 4.4. | |
| V4 | The prompt is not stored: pass it on every create and resume; `options.update({ instructions })` changes it live. Section 4.5. | |
| V5 | Not run: no model with a long tier here. The types say the tier is restored from the session's journal on a resume. The design applies the stored tier when it differs, which is right either way. | **[company]** `tier-persist` |
| V6 | An answer after 330 s works by handler and by RPC; no handler means an immediate refusal; `abort()` cancels open requests itself. Section 5. | |
| V7 | `mode: "immediate"` steers during tool calls; `interruptMainTurn({ flushQueued: true })` gives today's mid-turn behaviour. Section 4.2. | |
| V8 | The plan is a file, no `session.plan_changed` came; to-dos are rows plus `session.todos_changed`; the exit request exists only with a handler registered. Section 3.4; the card is task 4.5. | to-do row statuses **[types]** |
| V9 | `rpc.sessions.list` has `name`; `client.listSessions()` drops it. Section 4.1. | speed with hundreds of sessions **[company]** |
| V10 | Not run. | **[company]** `model-overflow` with `--overflow` |
| V11 | `deleteSession` removes folder, list entry and store rows, also when connected. Section 7. | |
| V12 | Both calls cut before the named event; only stored events are valid; works across a compaction. Section 7. | when the event file is written |
| V13 | Blobs of 2 MB and 8 MB accepted; no limits declared. | a model without vision **[company]** |
| V14 | Not answered: no MCP server that needs a login was configured in any run. The session works while a server is `pending` (the built-in GitHub server was, for a moment, in every run). | **[company]**, else backlog (4.x) |
| V15 | No event at all when the runtime dies; the lease must watch the process. Section 4.6. | |
| V16 | `checkInUse` reports SDK holders only; nothing blocks a second resume; histories diverge. Section 4.1 warns and goes on. | the cut-over's release notes must say: close the old release first |
| V17 | Not answered. | task 0.4 **[owner]** |

Found while writing this spec, not in the plan's list:

| # | Question | Blocks |
|---|---|---|
| V18 | Which MCP server the runtime keeps when the session options and a discovered config both name one `relay`. | 3.11 (the source check of section 5 is safe either way) |
| V19 | A root `session.error`: what follows it (an idle, a request to switch models, nothing). | 3.5 |
| V20 | What `session/load` shows that `getEvents()` does not, and the other way round (thoughts, sub-agent prompts). | 3.6 |

The open rows do not block Phase 1 or 2. V5, V10 and the **[company]** rows of sections 3 and 6 must be answered
before the tasks that name them are closed; V17 before 3.34.

---

## 10. Changes to the master plan

To be applied to `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md` when this spec is approved.

| Where | Change |
|---|---|
| section 3.1, "waits for `session.idle`" | the turn end is `assistant.idle` and the next prompt's `user.message`, not `session.idle` (section 3.5 here) |
| section 4, interface | replaced by section 2 of this spec: `start()`, `command`, `setPrompt`, `countFrom`, `pendingPermissions`, `liveTier`, the `notice` and `tier` events, `promptText` and `name` in `params` |
| 1.3b | the handle's `start()` carries the held early updates and the replay; `session:replayed` stays in main |
| 1.3d | the handle exposes `pendingPermissions` |
| 1.3e | the ACP backend answers `capabilities.commands: false` and gets `compact()` |
| 1.5 | `setPrompt` joins `setContextTier`; the handle's `liveTier` and `tier` event replace main's reading of the native option |
| 2.1 | the session list, and fork or delete of a session that is not open, hold a lease too |
| 3.1 | a sub-agent's `user.message` is dropped; `reasoningText` only in replay |
| 3.2 | paths of a patch are parsed at start; paths never come from a diff text; `diffContent(detailedContent, fileEdits)` |
| 3.3 | `subagent.failed` becomes the `Error:` chunk only for a task that already completed |
| 3.4 | every state event is root only; `commands.changed` is only a signal; the plan update comes from `plan.readSqlTodos()` |
| 3.5 | prompts are tied to the message id of `send()`; the rules of section 3.5; turns the app did not start |
| 3.6 | starts with a recorded `getEvents()` of a resumed session |
| 3.7 | no `interaction` handler in parity scope |
| 3.8 | `checkInUse` before a resume, with a notice |
| 3.9a | required, not conditional; decided in main for the sources `app` and `human`; `/rename` stays the renderer's |
| 3.11 | decisions from the event, answers by RPC, the handler answers `no-result`; the relay approval also checks the server's source |
| 3.12, 3.13 | the `allow_all` (Permissions) select is added; models without an enabled policy are left out |
| 3.14 | a child's final name is set by `rename()` after registration; names are cut to 100 characters |
| 3.18, 3.21 | a prompt folder per handle through `instructions.directories`; a prompt change is a new folder and `options.update`, no reopen |
| 3.20 | a tier that cannot be applied gives a notice; a tier Copilot changed is stored through the `tier` event |
| 3.22 | `history-cut.mjs` works on the stored events of the file and skips sub-agent events (a fix of today's rule) |
| 3.24 | the handle closes after a truncate so that the renderer's reload replays (until 4.3) |
| 3.25 | delete cancels a running turn first, as today; `forgetInStore` and `purgeDeleted` are not used |
| 4.7 | new candidates: link a task to its sub-agent by `subagent.started`; show work the app did not start (background shells, notifications); the automatic model switch after a rate limit |
| 0.2, 0.3 | new probe items: a failed main turn (V19), a resume's `getEvents()` (V20), a discovered server named `relay` (V18), a background sub-agent |

## 11. Decisions for the owner

| # | Decision in this spec | Alternative |
|---|---|---|
| O1 | The owner field keeps ACP's path `_meta["github.com/copilot"].agentId` (section 1). | A field of the app's own (`ownerAgentId`): cleaner name, touches three modules and every scenario file. |
| O2 | A session that is in use elsewhere opens anyway, with a notice (section 4.1). | Refuse to open it, or ask first. Safer against diverging histories, but a stale lock would lock the user out. |
| O3 | Slash commands run only for what the owner typed; a relay message never runs one (section 4.3). | Run them from any source, as ACP would for a message that starts with `/`. |
| O4 | A dismissed permission card answers `reject` (section 5). | `user-not-available`: the model is told nobody answered and may try another way. |
| O5 | A model switch asked during a turn is shown as done at once and corrected by the event (section 6). | Show the old model until the switch happens, with a notice. |
| O6 | A name over 100 characters is cut, not refused (section 4.4). | Refuse with Copilot's message; or lower main's limit from 200 to 100 in the rename box. |
| O7 | Turns the app did not start show their updates without a "working" state (section 3.5). | Add a busy state for them now; it changes the renderer, so it was left for Phase 4. |
| O8 | No questions from the agent, no plan-exit card, no automatic model switch until Phase 4 (section 4.1). | Pull task 4.4 or 4.5 into Phase 3. |

## Left to the builder

- The exact text of notices and option labels (the UI checks pin today's where they exist).
- Whether `tool_call` starts as `pending` or `in_progress` when no permission request can follow (a tool already
  approved for the session): the fixtures show the order, the renderer accepts both.
- The translator's handling of `assistant.message.phase` (`commentary` against `final_answer`): today's history
  shows both; keep both unless a UI check shows a duplicate.
- Whether `commands.invoke` needs `commands.finalizeInvocationEffect` for the three result kinds the app handles
  (the types do not say; the smoke test of 3.9a shows it).
