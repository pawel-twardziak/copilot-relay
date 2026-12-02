# ACP to Copilot SDK migration — design

**Status:** draft for the owner's approval (gate G0 of the master plan). Task 0.5 of
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`.

**Sources:** the master plan (decisions D1 to D7, inventory A1 to A27, B1 to B16); the API notes
`docs/superpowers/specs/2026-12-02-sdk-api-notes.md` (sections 3, 4 and 6); the code at `5a41cbf`; the probe runs
of 2026-12-02/03 on the development machine (SDK 2.0.1, Copilot CLI 1.0.119, a personal account on the free plan,
model `auto`) and their raw event files, from which the fixtures of task 0.2 are made.

Marks: **[run]** seen in a probe run on the development machine, **[types]** read in the SDK's type definitions
only, **[company]** needs a run on the company PC (other models, company agents and skills, a long context tier),
**[owner]** a choice this spec makes that the owner may want to change.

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
| `user_message_chunk` | `content: { type: "text", text }` | renderer (only for replayed history), replay filter |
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
- **`messageId`** groups chunks into one bubble and is the key of `messageTimes` (`assistant.message.data.messageId`
  in `events.jsonl`). The SDK's deltas carry the same id as the stored message **[run]**, so message times keep
  working unchanged.
- **Tool status** is `pending`, `in_progress`, `completed` or `failed`. A finished status never goes back. The
  renderer adds `interrupted` itself.
- **Tool `kind`** is `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch` or `other`. The changes
  tracker acts on `edit`, `delete`, `move` only.
- **Tool `content[]`** items: `{ type: "diff", path, oldText, newText }` (`oldText: null` means nothing was
  removed) and `{ type: "content", content: { type: "text", text } }`.
- **Text conventions** the renderer parses, which the translator therefore has to produce (section 3):
  - the chunk `Info: Operation cancelled by user` is the switch point of a mid-turn send;
  - an owned `agent_message_chunk` without `messageId` whose text starts with `Error:` marks that sub-agent failed;
  - a task tool is a tool whose `rawInput` has `agent_type` and `prompt`; `rawInput.mode` tells sync from background;
  - a tool titled `read_agent` and the line `agent_id: <uuid> … status: <word>` in a result link a background
    sub-agent to its task;
  - a tool titled `relay-<tool>` is a relay tool.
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
| `createSession(params)` | a handle | early updates are delivered after the handle exists, in order |
| `openSession(params)` | a handle | replays the history as updates, then emits `replayed` once |
| `fork(sessionId, target)` | `{ sessionId, cwd, name, prefill }` | `target` is `{ ordinal, text, where }` (section 7) |
| `countFrom(sessionId, target)` | `{ removedUserMessages, removedEvents }` | read-only |
| `delete(sessionId)` | `{ leftover, store }` or `{ refused }` / `{ stuck }` | today's result shape |
| `needsLogin(error)` | boolean | |
| `stopAll()` | promise | awaited at quit |

`params` is `{ cwd, sessionId?, command, tier, promptDir, name?, relay: { name, url, headers } | null }`.

**Session handle** (an `EventEmitter`)

| Member | Result | Notes |
|---|---|---|
| `sessionId`, `configOptions`, `capabilities` | | `capabilities`: `{ images, liveContextTier, nativeHistory, modelConfirmation, commands }` |
| event `update` | a session update | |
| event `permission` | `{ reqId, toolCall, options }` | section 5 |
| event `replayed` | | end of the history replay of `openSession` |
| event `notice` | `{ text }` | a line for the session's log |
| event `exit` | `{ code, signal, stderr }` | only for an end the app did not ask for |
| `prompt(blocks)` | `"end_turn"`, `"cancelled"`, or it throws | `blocks` are today's ACP content blocks |
| `command(name, input)` | same as `prompt` | a slash command (section 4.3); `capabilities.commands` says it exists |
| `cancel()` | | open permission requests are settled by it |
| `answerPermission(reqId, optionId)` | boolean | `optionId: null` means "dismissed" |
| `setConfigOption(id, value)` | `configOptions` or `null` | |
| `setContextTier(tier)` | `{ configOptions }`, `{ reopen: true }` or `{ refused }` | |
| `setPrompt(promptDir)` | `{ applied: true }` or `{ reopen: true }` | section 4.5 |
| `rename(name)` | the trimmed name | |
| `compact(instructions)` | `{ success, text? }` | for the keeper |
| `truncate(target)` | `{ removedUserMessages, reopen }` | section 7 |
| `close()` | promise | |
| `exited` | boolean | |

The ACP backend of Phase 1 answers `capabilities.commands: false`, `setPrompt` with `{ reopen: true }` and `truncate`
with `reopen: true`; that is today's behaviour behind the interface. The keeper, the reply fallback, the changes
tracker, the replay filter and the Context select stay in main and work on updates, as today.

---

## 3. SDK events to session updates

`backend/sdk-events.mjs` exports a translator: `createTranslator({ replay })` with `push(event)` returning
`{ updates: [], signals: [] }`. It is pure and holds only the small state named below, so it runs on the fixture
files of task 0.2. `signals` are for the backend (turn end, refresh a list, permission), never for the window.
Events with a type not listed are ignored; that is most of them (`model.*`, `system.message`,
`instruction.update`, `assistant.streaming_delta`, `session.skills_loaded`, …).

Sessions are created with `events: { streaming: true, includeSubAgentStreamingEvents: true }`. An event with an
`agentId` in its envelope belongs to a sub-agent; every update made from it carries that id as its owner.

### 3.1 Text (task 3.1)

| SDK event | Update |
|---|---|
| `assistant.message_delta { messageId, deltaContent }` | `agent_message_chunk` with that text and `messageId` |
| `assistant.message { messageId, content }` | nothing if a delta with this `messageId` was translated; otherwise one `agent_message_chunk` with the whole `content` (history replay, and a message that arrived without deltas). Empty `content` (a message that only requests tools) gives nothing. |
| `assistant.reasoning_delta { reasoningId, deltaContent }` | `agent_thought_chunk`, `messageId` = `reasoningId` |
| `assistant.reasoning { reasoningId, content }` | the same rule as `assistant.message` |
| `user.message { content }` | `user_message_chunk` with `content` (not `transformedContent`, which holds Copilot's wrapping) |

State: the set of ids already streamed. `assistant.reasoning` is not stored **[run]**, so a replayed history shows
no thoughts unless the message carries `reasoningText`; if it does, the replay emits it as one thought chunk before
the message. Live `user.message` events are translated too: the renderer ignores them while its own prompt runs and
shows them otherwise, which is what a message queued by the runtime needs.

### 3.2 Tools (task 3.2)

`backend/sdk-tools.mjs` exports `describeTool({ toolName, toolTitle, arguments, mcpServerName, shellToolInfo })`
returning `{ title, kind, locations }`, and `diffContent(unifiedDiff)` returning content items.

| SDK event | Update |
|---|---|
| `tool.execution_start` | `tool_call { toolCallId, title, kind, status: "pending", rawInput: arguments, locations }` |
| `permission.completed` with `result.kind: "approved"` for a known `toolCallId`, `tool.execution_progress`, first `tool.shell_output` | `tool_call_update { toolCallId, status: "in_progress" }`, once per tool |
| `tool.execution_complete`, `success: true` | `tool_call_update { status: "completed", content, locations?, rawOutput }` |
| `tool.execution_complete`, `success: false` | `tool_call_update { status: "failed", rawOutput: { message: error.message, code: error.code } }` |

The tool table. Tool names are those seen in runs; a name not in the table gets the last row.

| `toolName` | `kind` | `title` | `locations` | `content` at completion |
|---|---|---|---|---|
| `view` | `read` | `toolTitle` | `arguments.path` (line from `view_range[0]` when present) | `result.content` as text |
| `apply_patch` (argument is the patch text **[run]**) | `edit`; `delete` when every file of the patch is deleted | `toolName` | paths of the `*** Add File:`, `*** Update File:`, `*** Delete File:` lines at start; `fileEdits[].path` at completion | `diffContent(result.detailedContent)` |
| other edit tools (`edit`, `create`, `str_replace_editor`, … **[company]**) | `edit` | `toolName` | `arguments.path`; `fileEdits[].path` at completion | `diffContent(result.detailedContent)` when it starts with `diff --git`, else text |
| `rg`, `grep`, `glob` | `search` | `toolTitle` | none | `result.content` as text |
| `powershell`, `bash` and the other shell tools (`shellToolInfo` present) | `execute` | `arguments.command` (first line, as ACP showed the command) | none | `result.content` as text |
| `task` | `other` | `arguments.name ?? arguments.description ?? "task"` | none | `result.content` as text |
| `read_agent` | `other` | `"read_agent"` | none | `result.content` as text |
| MCP tool (`mcpServerName` present) | `other` | `toolName`, which already is `<server>-<tool>` **[run]** | none | `result.content` as text |
| anything else (`sql`, `exit_plan_mode`, `report_intent`, …) | `other` | `toolTitle ?? toolName` | none | `result.content` as text |

- `rawInput` is always the tool's `arguments` unchanged, so a task keeps `agent_type`, `prompt` and `mode` **[run]**.
- `rawOutput` at completion is `{ content: result.content }` when `content` items were sent, so activity's
  fallback reader finds the text either way.
- `diffContent` turns a `diff --git` text into one `diff` item per file: `path` from the `+++ b/` line (the
  `--- a/` line for a deleted file), `newText` the added lines of all hunks, `oldText` the removed lines, or `null`
  when there are none. The renderer shows exactly these two blocks today. A `view` result is also a `diff --git`
  text with context lines only **[run]**; it is not sent as a diff.
- The paths of an edit must be known **at start**, before the file changes: the changes tracker takes its starting
  point there, and after "allow for the session" no permission request comes first. That is why the patch text is
  parsed.
- Paths are passed as Copilot gives them (absolute, native separators).

### 3.3 Sub-agents (task 3.3)

| SDK event | Update |
|---|---|
| any translated event with envelope `agentId` | the same update with the owner set |
| `subagent.failed { error }` (envelope `agentId`) | owned `agent_message_chunk` without `messageId`, text `Error: <error>` |
| `subagent.started`, `subagent.completed`, `subagent.configured`, `subagent.selected` | nothing: the task's `tool_call` and its completion already describe the sub-agent |

`session.error` with an `agentId` belongs to the sub-agent and never ends the main prompt **[run]**. The task's
result text is what the renderer merges into the group; the link between a task and its sub-agent stays the
renderer's own rule (one open sync task, or the `agent_id:` line). The SDK knows the link exactly
(`subagent.started` has the task's `toolCallId` and the envelope's `agentId`); using it needs a contract field and a
renderer change, so it is a Phase 4 candidate, not parity. On the free plan every sub-agent failed with "model not
supported", so a working sub-agent, a background one and `read_agent` are **[company]**.

### 3.4 Session state (task 3.4)

| SDK event | Update or signal |
|---|---|
| `session.title_changed { title }` | `session_info_update { title }` |
| `session.usage_info { currentTokens, tokenLimit }` (root only) | `usage_update { used, size }` |
| `session.model_change`, `session.mode_changed`, `session.permissions_changed`, `session.custom_agents_updated`, `subagent.selected` / `subagent.deselected` without `agentId` | signal `config`: the backend rebuilds the config options (section 6) and emits `config_option_update` when they changed |
| `session.todos_changed` | signal `todos`: the backend calls `plan.readSqlTodos()` and emits `plan { entries }`, one entry per row: `content` = `title`, `status` = the row's status mapped to `pending`, `in_progress`, `completed` |
| `commands.changed`, `session.skills_loaded` | signal `commands`: the backend calls `commands.list` and emits `available_commands_update` |
| `session.compaction_complete` | nothing for the window (the context meter follows from the `session.usage_info` after it **[run]**) |

`commands.changed` carried an empty list in every run **[run]**, so the list is always read with
`commands.list({ includeBuiltins: true, includeSkills: true })`: after create, after resume, and on the signal. The
row statuses of `plan.readSqlTodos()` beyond a fresh row are **[types]**; the mapping treats `done` and `completed`
as `completed`, `in_progress` as itself and anything else as `pending`. The plan file (`plan.read()`) is not shown
in parity scope: ACP did not show it either.

### 3.5 Turn end (task 3.5)

The backend keeps, per session, the prompts in flight in the order they were sent. Signals from the translator:

| SDK event (root only) | Effect |
|---|---|
| `abort { reason }` | the oldest prompt in flight resolves `"cancelled"` |
| `session.idle` without `aborted` | the oldest prompt in flight resolves `"end_turn"` |
| `session.idle { aborted: true }` | every prompt marked as stopped by `cancel()` resolves `"cancelled"`; nothing else |
| `session.error { message }` | the oldest prompt in flight rejects with the message |
| runtime exit (section 4.6) | every prompt in flight rejects |

Seen orders **[run]**: Stop is `abort { reason: "user_initiated" }`, `agent.interrupted`, `assistant.turn_end`,
`session.idle { aborted: true }`. An interrupt with a queued prompt is `agent.interrupted`, `assistant.turn_end`,
`abort { reason: "user_abort" }`, then the queued turn, and one `session.idle` at its end. Stop with an open
permission request adds `permission.completed { result: { kind: "cancelled" } }` before `abort`. Whether
`session.idle` follows a root `session.error` is not seen yet (no failed turn of the main agent in any run): the
rule above does not depend on it, and a fixture `error` is still missing (section 8).

`stopReason` values other than these two (`max_tokens`, `refusal`) were ACP's; the SDK path reports such an end as
`end_turn` or as a thrown error.

### 3.6 History replay (task 3.6)

`openSession` resumes the session and translates `session.getEvents()` with `replay: true`:

- `user.message` → `user_message_chunk`; `assistant.message` → one whole chunk with its `messageId`;
  `tool.execution_start` and `tool.execution_complete` → a `tool_call` and its final update; sub-agent events keep
  their owner. A tool without a completion (the session was killed) stays `pending`; the renderer's end-of-replay
  code settles it as it does today.
- Session state events are not replayed as updates; after the replay the backend emits the current state once:
  config options (in the handle), `session_info_update`, `available_commands_update`, `plan`, `usage_update` (from
  `metadata.contextInfo()` when no `session.usage_info` arrived).
- Events from before a compaction are still returned **[run]** and are shown, as `session/load` showed them.
- The keeper's ping turns are in the history as user messages; main's replay filter drops them as today.
- Order: all replay updates, then `replayed`. The SDK returns the list in one call, so the "reply after the load
  answer" race of ACP is gone; the renderer's settle wait can stay.

---

## 4. App intents to SDK calls

### 4.1 Runtime, create, open (tasks 2.1, 3.7, 3.8, 3.17, 3.19)

- One runtime per Copilot command (D4), held through a lease while any session or the session list uses it. The
  session list needs a runtime when no session is open: it takes the lease of the default command.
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

- `createSession`: `client.createSession(options)`. Events that arrive before it resolves are held and delivered
  after the handle exists (A10).
- `openSession`: `client.rpc.sessions.checkInUse({ sessionIds: [id] })` first; when the session is in use the
  handle emits a `notice` ("This session is also open in another Copilot. Changes made there are not shown here.")
  and the open goes on **[owner]**: today nothing prevents it either, and a session held through ACP is not even
  reported **[run]**. Then `client.resumeSession(id, options)`, the replay of section 3.6, `replayed`.
- `listSessions`: `client.rpc.sessions.list({ source: "local" })`; an entry becomes `{ sessionId, cwd:
  context.cwd, title: name ?? summary ?? "", updatedAt: modifiedTime }`; entries without `context.cwd` are left out
  as today; `complete: true`. `client.listSessions()` is not used: it drops `name` **[run]**. Speed with hundreds
  of sessions is **[company]**; `metadataLimit` is the lever if it is slow.
- `needsLogin`: the runtime start checks `getAuthStatus().isAuthenticated` (task 2.2); the backend maps that
  failure to today's login hint.

### 4.2 Prompt, cancel, mid-turn send (tasks 3.9, 3.10, 3.30)

- `prompt(blocks)`: text blocks are joined into `prompt`; an image block becomes `attachments: [{ type: "blob",
  data, mimeType, displayName }]`. `session.send({ prompt, attachments })`, then the prompt waits for its end
  (section 3.5). `sendAndWait` is not used (60 s default timeout).
- `capabilities.images` is true unless the current model declares that it has no vision. Blobs of 2 MB and 8 MB
  were accepted **[run]**; a model without vision is **[company]**. The app's own size limit stays.
- `cancel()`: `queue.clear()`, then `session.abort()`; every prompt in flight is marked as stopped. Open permission
  requests are cancelled by the runtime itself **[run]**; the backend drops its cards' entries when
  `permission.completed` arrives.
- **Mid-turn send.** A second `prompt()` while one is in flight: `session.send({ prompt, mode: "enqueue" })`, then
  `session.rpc.interruptMainTurn({ flushQueued: true })`. At the `abort` event that follows, the backend emits the
  chunk `Info: Operation cancelled by user` (the switch marker the queue expects) and the first prompt resolves
  `"cancelled"`; the second resolves at the `session.idle` of its own turn. The marker is emitted only for an abort
  the backend caused this way, never for Stop. If `interruptMainTurn` answers `interrupted: false` (the turn ended
  in between), nothing else is needed: the queued prompt runs as the next turn.

### 4.3 Slash commands (task 3.9a)

A prompt whose text is `/compact` goes to the model as plain text **[run]**, so a command has its own path.

- Main decides, in `sessions:prompt`: for `source === "app"` only, when the text matches `/<name>` or `/<name>
  <input>` and `<name>` is a name or alias of the session's command list, it calls `handle.command(name, input)`.
  Everything else, and every prompt from the relay or the keeper, goes to `prompt()`. A relay message can never
  run a command.
- `command()` calls `session.rpc.commands.invoke({ name, input })` and maps the result:

  | Result `kind` | Effect |
  |---|---|
  | `agent-prompt { prompt, displayPrompt }` | `prompt()` with that text; the result of the turn is the command's result |
  | `text { text }` | one `agent_message_chunk` with the text; resolves `"end_turn"` |
  | `completed { message? }` | the message as a chunk when present; resolves `"end_turn"` |
  | any other kind (`select-subcommand`, `show-dialog`, `set-model`, …) | a `notice`: "/<name> needs Copilot's own terminal interface."; resolves `"end_turn"` |

- The renderer's rule for a command that leaves no user message (it removes the bubble) keeps working: a command
  that is not an `agent-prompt` records no `user.message`.
- `commands.enqueue` is never used: it answers `queued: true` and nothing happens **[run]**.
- The renderer's own commands (`/agent`, `/model`) stay in the renderer. What `commands.invoke` returns for a
  company skill or a prompt file is **[company]**.

### 4.4 Rename, keeper, config (tasks 3.13, 3.14, 3.15)

- `rename(name)`: `session.rpc.name.set({ name })`; the title arrives as `session.title_changed` **[run]**. Names
  are 1 to 100 characters; a refusal is thrown with Copilot's message. No reply line to swallow, so main's
  `renaming` filter goes away with the ACP backend.
- Keeper ping: `prompt()` with the ping text, as today; main's keeper filter is unchanged.
- Keeper compaction: `compact(instructions)` calls `session.rpc.history.compact({ customInstructions })` and
  answers its `success`. `tokensRemoved` may be 0 on a successful compaction **[run]** and must not be read as a
  failure. The keeper's compaction text loses its `/compact ` prefix on this path.
- `setConfigOption`: section 6.

### 4.5 Session prompt, command, context tier (tasks 3.18 to 3.21)

- **Session prompt.** The prompt folder the app writes today is passed as `instructions.directories` on every
  create and resume: the prompt is not stored with the session **[run]**. `setPrompt(promptDir)` rewrites nothing
  itself; main writes the folder, then the handle calls `session.rpc.options.update({ instructions: { directories:
  [promptDir] } })` and answers `{ applied: true }` **[run]**: no reopen. `instructionsEnv` goes away with the ACP
  backend; `writePromptDir` stays.
- **Command.** A session with another Copilot command lives on another runtime. A command change answers `{ reopen:
  true }`; the renderer's existing reopen resumes the session on the other runtime.
- **Context tier.** `setContextTier(tier)`: `session.rpc.model.switchTo({ modelId: <current>, contextTier: tier,
  requireAvailable: true })`; `{ configOptions }` when applied, `{ refused }` with the message otherwise. After
  create and after resume the stored tier is applied the same way when `model.getCurrent().contextTier` differs.
  Whether the tier survives a resume, and the tier-only switch, are **[company]** (V5); the rule above is right
  either way. `capabilities.liveContextTier` is true, so the "restarts this session's Copilot" wording and
  `{ reopen: true }` path are unused (removed in 4.2).

### 4.6 Close, exit, quit (task 3.16)

- `close()`: `session.disconnect()`, then the lease is released.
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
`resultFor(card, optionId)` returns the decision.

**Decided without a card**, in this order:

1. `resolvedByHook` is set: nothing to do.
2. A keeper turn is running: `{ kind: "reject" }`, and the keeper turn is stopped (today: "cancelled" and stop).
3. The relay is on, the request is `kind: "mcp"` with `serverName: "relay"`, `isRelayTool(toolName)` holds
   (`toolName` is `relay-<tool>` **[run]**) and `managedApprovalRequired` is not set: `{ kind: "approve-once" }`.
   The title map main keeps today (`toolTitles`) is not needed.

**The card** is today's payload `{ reqId, toolCall, options }`:

| Request `kind` | `toolCall.title` | `toolCall.kind` | `toolCall.locations` | `toolCall.rawInput` |
|---|---|---|---|---|
| `shell` | `fullCommandText` (first line) | `execute` | none | `{ command: fullCommandText, intention, warning? }` |
| `write` | `intention` ("Update file", "Create file", "Delete file") | `edit` | `fileName` | `{ fileName, diff }` (the renderer already shows a `diff` key as a coloured diff) |
| `read` | `intention` | `read` | `path` | `{ path }` |
| `mcp` | `toolName` (`<server>-<tool>`) | `other` | none | `args` |
| `url` | `intention ?? url` | `fetch` | none | `{ url }` |
| any other | `intention ?? kind` | `other` | none | the request without ids, sanitized to JSON |

`toolCall.toolCallId` is the request's `toolCallId`; the owner is set when the tool call is known to belong to a
sub-agent. The changes tracker reads `kind` and `locations` of a `write` card as its starting point, as today.

| Option | `optionId` | `kind` | Shown when | Decision |
|---|---|---|---|---|
| Allow once | `allow_once` | `allow_once` | always | `{ kind: "approve-once" }` |
| Allow for this session | `allow_session` | `allow_always` | `shell` and `write` with `canOfferSessionApproval`; `read`; `mcp` | `{ kind: "approve-for-session", approval }` |
| Deny | `reject_once` | `reject_once` | always | `{ kind: "reject" }` |

`approval` is built from the request: `shell` → `{ kind: "commands", commandIdentifiers: commands[].identifier }`
**[run]**; `write` → `{ kind: "write" }`, `read` → `{ kind: "read" }`, `mcp` → `{ kind: "mcp", serverName,
toolName: <the tool's bare name> }` **[types]**: these three are checked by the live smoke test or a probe run
before task 3.11 is done. A request with `managedApprovalRequired` offers no session option.

`answerPermission(reqId, null)` (the card was dismissed) answers `{ kind: "reject" }` unless the request is already
settled. `permission.completed` for a request with a card removes the entry; a late answer is harmless (`success:
false`) **[run]**.

---

## 6. Config options (tasks 3.12, 3.13)

`backend/sdk-config.mjs` builds the array ACP used to send, in ACP's shape, from RPC results. It is rebuilt on the
`config` signal and after every set; an update is emitted only when the array changed.

| `id` | `category` | Values | Current value | Set by |
|---|---|---|---|---|
| `mode` | `mode` | `interactive` ("Agent"), `plan` ("Plan"), `autopilot` ("Autopilot") | `mode.get()`, `session.mode_changed.newMode` | `mode.set({ mode })` |
| `model` | `model` | `client.listModels()`: `value` = `id`, `name`, `description`; the price label in `_meta.copilotUsage` | `model.getCurrent().modelId ?? session.model_change.newModel` | `model.switchTo({ modelId, requireAvailable: true })` |
| `agent` | `agent` | `""` (the default agent) and `agent.list()`: `value` = `name`, `name` = `displayName`, `description`; present only when the list is not empty | `agent.getCurrent()?.name ?? ""` | `agent.select({ name })`, `agent.deselect()` for `""` |
| `allow_all` | `permissions` | `off` ("Manual"), `auto` ("Assisted"), `on` ("Allow All") | `permissions.getMode()` | `permissions.setMode({ mode })` with `manual`, `assisted`, `allow-all` |

- The ids, categories and names are ACP's **[run]** (`mode`, `model`, `allow_all` on this account), so the header
  renders the same selects. ACP's mode values were URLs (`…/session-modes#agent`); nothing in the app stores or
  compares them, so the SDK's plain values are used.
- `allow_all` is not in the master plan's task 3.12; it is added (section 10). `auto` is offered only when
  `permissions` capabilities report assisted approval, as ACP's list did.
- The `agent` option, the default entry's label, the price label and the model entry fields behind it are
  **[company]**: this account has no custom agent and one model without a price. Task 3.12 is done when the header
  selects equal ACP's on the company account.
- `model.getCurrent()` was empty on the free plan **[run]**; the fallbacks in the table are required, with `auto`
  last.
- **Set results.** `applied` → the rebuilt options. `confirmation_required` (model or mode) → the options
  unchanged, so today's "not changed" notice (`configNotApplied`) fires until task 4.1 adds the dialog.
  `deferred: true` (a switch during a turn) → the options with the requested value as current, corrected by
  `session.model_change` when it arrives **[owner]**: the alternative, reporting "not changed" for a switch that
  will happen, is worse.
- After an agent change main records `agentSetAt` as today; the reply fallback keeps reading the agent's tools
  from `events.jsonl` (task 3.27).
- The Context select stays main's synthetic option (`withContextOption`). The helpers that looked for Copilot's
  own context option in ACP's list (`nativeContextOption`, `nativeValueFor`, `followedTier`) have nothing to find
  on this path and go away with the ACP backend; the live tier is read from `model.getCurrent().contextTier` and
  `session.model_change.contextTier`.

---

## 7. History: fork, truncate, delete (tasks 3.22 to 3.25)

The app's cut target stays `{ ordinal, text, where }`: the user-message bubble and one of `beforeUser`,
`beforeReply`, `afterReply`.

- **`backend/history-cut.mjs`** (pure): the stored events of the session and a target give `{ eventId | null,
  removedUserMessages, removedEvents, prefill }`. It uses today's `cutIndex` and `countFrom` (they move here from
  `history.mjs`) on the events read from `events.jsonl` by today's read-only `readEvents`, and returns the `id` of
  the event at the cut index; `null` when the index is the end of the list.
- Why the file and not `session.getEvents()`: a live session also returns events that are not stored (the
  `system.message` after every user message), and `fork` refuses such an id **[run]**. The file holds exactly the
  events a cut may name, with the same ids **[run]**, and it is the list today's ordinal rules were written for.
  The SDK cuts **before** the named event in both calls **[run]**, which is `cutIndex`'s meaning.
- **Fork:** `client.rpc.sessions.fork({ sessionId, toEventId: eventId ?? undefined, name: "Fork of <name>" })`. The
  result `{ sessionId, cwd, name, prefill }` is today's. The runtime copies the files; the app writes nothing.
- **Truncate:** `session.rpc.history.truncate({ eventId })` on the open session; `eventId: null` means nothing to
  remove. The handle then closes itself and answers `reopen: true`, so the renderer reloads the view exactly as it
  does today. Keeping the view open is task 4.3.
- **After a compaction:** a cut before the compaction works and removes the compaction too **[run]**; no special
  case.
- **Delete:** `client.deleteSession(id)`, also for a session that is connected **[run]**: the handle is closed
  first, without waiting for a process. Copilot removes the folder and every row of `session-store.db` **[run]**,
  so `forgetInStore`, `purgeDeleted`, `closeAndWait` and `lingering` are not used on this path. The app's own stores
  are cleaned as today.
- **Busy sessions:** fork, truncate and delete are refused while a prompt is in flight, as today.

Files the app still reads (never writes) after the cut-over: `events.jsonl` for `usage.mjs`, `last-activity.mjs`,
`messageTimes`, `countUserMessages`, content search, the reply fallback's tool lists and `history-cut`;
`workspace.yaml` for `sessionCreatedAt`. All are still written by the runtime **[run]**.

---

## 8. Fixtures and tests

- **Fixtures (task 0.2):** `electron/test/fixtures/sdk/events/<name>.jsonl`, one event envelope per line as the SDK
  delivered it, made by `scripts/sdk-probe/make-fixtures.mjs` from a probe run with `--raw-events`. Copilot's own
  prompts, tool definitions and diagnostics are dropped; the home folder is `~`.
- **Translator tests (3.1 to 3.6):** each feeds a fixture through `createTranslator` and compares the updates with
  an expected list written by hand for that fixture. `repo-track`, `activity`, `message-queue` and `fallback`
  tests are also fed with translated updates, so the contract is tested from both sides.
- **Missing fixtures**, each blocks only the row named:

  | Fixture | Needs | Blocks |
  |---|---|---|
  | a working sub-agent, a background one, `read_agent` | a plan where sub-agents run **[company]** | 3.3 "done" |
  | `error` (a failed turn of the main agent) | a way to provoke it (an unavailable model) | 3.5's error row |
  | `agent-discovered`, `models` with prices and tiers, `model-overflow` | the company account | 3.12, 3.20, 4.1 |
  | edits by a model that does not use `apply_patch` | another model **[company]** | 3.2's "other edit tools" row |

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
| V5 | Not answered: no model with a long tier here. The design applies the stored tier when it differs, which is right either way. | **[company]** `tier-persist` |
| V6 | An answer after 330 s works by handler and by RPC; no handler means an immediate refusal; `abort()` cancels open requests itself. Section 5. | |
| V7 | `mode: "immediate"` steers during tool calls; `interruptMainTurn({ flushQueued: true })` gives today's mid-turn behaviour. Section 4.2. | |
| V8 | The plan is a file, no `session.plan_changed` came; to-dos are rows plus `session.todos_changed`; the exit request exists only with a handler registered. Section 3.4; the card is task 4.5. | to-do row statuses **[types]** |
| V9 | `rpc.sessions.list` has `name`; `client.listSessions()` drops it. Section 4.1. | speed with hundreds of sessions **[company]** |
| V10 | Not run. | **[company]** `model-overflow` with `--overflow` |
| V11 | `deleteSession` removes folder, list entry and store rows, also when connected. Section 7. | |
| V12 | Both calls cut before the named event; only stored events are valid; works across a compaction. Section 7. | |
| V13 | Blobs of 2 MB and 8 MB accepted; no limits declared. | a model without vision **[company]** |
| V14 | Not answered: no MCP server that needs a login was configured in any run. The session works while a server is `pending` (the built-in GitHub server was, for a moment, in every run). | **[company]**, else backlog (4.x) |
| V15 | No event at all when the runtime dies; the lease must watch the process. Section 4.6. | |
| V16 | `checkInUse` reports SDK holders only; nothing blocks a second resume; histories diverge. Section 4.1 warns and goes on. | the cut-over's release notes must say: close the old release first |
| V17 | Not answered. | task 0.4 **[owner]** |

The open rows do not block Phase 1 or 2. V5, V10 and the **[company]** rows of sections 3 and 6 must be answered
before the tasks that name them are closed; V17 before 3.34.

---

## 10. Changes to the master plan

To be applied to `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md` when this spec is approved.

| Where | Change |
|---|---|
| section 4, interface | replaced by section 2 of this spec: `command`, `setPrompt`, `countFrom`, the `replayed` and `notice` events, `promptDir` and `name` in `params` |
| 1.3e | the ACP backend also gets `command()` absent (`capabilities.commands: false`) and `compact()` |
| 1.5 | `setPrompt` joins `setContextTier` |
| 2.1 | the session list holds a lease too |
| 3.2 | paths of a patch are parsed at start; `diffContent` from `detailedContent` |
| 3.4 | `commands.changed` is only a signal; the plan update comes from `plan.readSqlTodos()` |
| 3.5 | prompts in flight are an ordered list; the rules of section 3.5 |
| 3.8 | `checkInUse` before a resume, with a notice |
| 3.9a | required, not conditional; the decision is made in main for `source === "app"` only |
| 3.11 | decisions from the event, answers by RPC, the handler answers `no-result` |
| 3.12, 3.13 | the `allow_all` (Permissions) select is added |
| 3.18, 3.21 | the prompt goes through `instructions.directories`; a prompt change is `options.update`, no reopen |
| 3.22 | `history-cut.mjs` works on the stored events of the file |
| 3.24 | the handle closes after a truncate so that the renderer's reload replays (until 4.3) |
| 3.25 | `forgetInStore` and `purgeDeleted` are not used |
| 4.7 | new candidate: link a task to its sub-agent by `subagent.started` instead of the text rules |
| 0.2 | done for what this account can produce; the missing fixtures of section 8 stay open |

## Left to the builder

- The exact text of notices and option labels (the UI checks pin today's where they exist).
- Whether `tool_call` starts as `pending` or `in_progress` when no permission request can follow (a tool already
  approved for the session): the fixtures show the order, the renderer accepts both.
- The translator's handling of `assistant.message.phase` (`commentary` against `final_answer`): today's history
  shows both; keep both unless a UI check shows a duplicate.
- How the backend learns that a tool call belongs to a sub-agent for the permission card's owner (the tool's
  `tool.execution_start` envelope is the natural source).
