# ACP to Copilot SDK migration — design

**Status:** task 0.5 of `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`. Gate G0: on 2026-12-03 the
owner told the work to go on through all phases without stopping at the gates; the decisions this spec makes for
the owner (section 11) stand as written until the owner changes one. Reviewed twice (2026-12-03); the second
review's findings (the tier of a new session, lost errors, prompts that could hang, steering) are worked in, with
three more measurements made for them. The reviews of the first modules built from it (translator, turn rules,
permissions, config options, history cut) changed sections 1, 3, 4.5, 5, 6 and 7 once more, with two more
measurements (a switch during a turn, the tier of a session created without a model). What the reviews left open
is in
`docs/superpowers/backlog/2026-12-03-acp-to-sdk-design-deferred.md`.

**Sources:** the master plan (decisions D1 to D7, inventory A1 to A27, B1 to B16); the API notes
`docs/superpowers/specs/2026-12-02-sdk-api-notes.md` (sections 3, 4 and 6); the code at `5a41cbf`; the probe runs
of 2026-12-02/03 on the development machine (SDK 2.0.1, Copilot CLI 1.0.119, a personal account: first on the free
plan with model `auto`, then on Copilot Pro with 17 models) and the fixtures made from them
(`electron/test/fixtures/sdk/events/`, task 0.2).

Marks: **[run]** seen in a probe run on the development machine, **[types]** read in the SDK's type definitions
only, **[company]** needs a run on the company PC (company agents and skills, managed settings, hundreds of sessions),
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
| `user_message_chunk` | `content: { type: "text", text }`, `messageId?` | renderer (shown when no prompt of its own runs), replay filter |
| `agent_message_chunk` | `content.text`, `messageId?`, owner | renderer, activity, keeper turn, reply fallback, mid-turn queue |
| `agent_thought_chunk` | `content.text`, `messageId?`, owner | renderer, activity |
| `tool_call` | `toolCallId`, `title`, `kind`, `status`, `locations[] { path, line? }`, `content[]`, `rawInput`, `rawOutput`, owner | renderer, activity, tool tracker of the queue, reply fallback, changes tracker |
| `tool_call_update` | the same fields, each optional; a present field replaces the stored one | same |
| `plan` | `entries[] { content, status }` | renderer |
| `session_info_update` | `title` | renderer (header and session list) |
| `config_option_update` | `configOptions[]` (section 6) | main (stores, rewrites with the Context select), renderer |
| `available_commands_update` | `availableCommands[] { name, description, input?: { hint } }` | renderer (command popup) |
| `usage_update` | `used`, `size` | main only (context meter, keeper) |
| `mcp_servers_update` | `servers[] { name, status, error?, toolCount?, source?, displayName?, reconnect?, own? }`, the whole list; `status` is the runtime's or the app's own `not_started` (section 3.7) | main (keeps the last for a window that reloads), renderer (the MCP chip of the header). SDK backend only (task 4.7) |

Rules that are part of the contract:

- **Owner.** An update of a sub-agent carries `_meta["github.com/copilot"].agentId`. The path stays as it is: three
  modules read it (`tool-calls.js`, `message-queue.js`, `fallback.mjs`) and a rename buys nothing. **[owner]**
- **`user_message_chunk` never has an owner.** The renderer shows every such chunk as a message of the user and
  main's replay filter treats it as the start of a turn; neither looks at an owner.
- **`messageId`** groups chunks into one bubble and is the key of `messageTimes` (`assistant.message.data.messageId`
  in `events.jsonl`). The SDK's deltas carry the same id as the stored message **[run]**, so message times keep
  working unchanged. A `user_message_chunk` of the SDK backend carries its message's id as well (new, optional;
  ACP's chunks have none): the renderer starts a new bubble for a new id, so two messages of the user with
  nothing shown between them stay two bubbles in a replay (section 3.6).
- **Tool status** is `pending`, `in_progress`, `completed` or `failed`. A finished status never goes back. The
  renderer adds `interrupted` itself.
- **Tool `kind`** is `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch` or `other`. The changes
  tracker acts on `edit`, `delete`, `move` only, and resolves every `locations[].path` and diff `path` against the
  session folder: they must be real file paths.
- **Tool `content[]`** items: `{ type: "diff", path, oldText, newText }` (`oldText: null` means nothing was
  removed) and `{ type: "content", content: { type: "text", text } }`.
- **Text conventions** the renderer parses, which the translator therefore has to produce (section 3):
  - the chunk `Info: Operation cancelled by user` is the switch point of a mid-turn send, and the line a Stop
    shows (section 4.2);
  - an owned `agent_message_chunk` without `messageId` whose text starts with `Error:` marks that sub-agent failed;
  - a task tool is a tool whose `rawInput` has `agent_type` and `prompt`; `rawInput.mode` is `background` for a
    background task and `sync` for a sync one. The model names the mode of a sync task in some calls and leaves
    it out in others **[run]** (fixture `subagents-failed` has both); the renderer links a sub-agent to its sync
    task by `mode === "sync"`, so the translator writes `sync` where the arguments have no mode;
  - a tool titled `read_agent` and the line `agent_id: <uuid> … status: <word>` in a result link a background
    sub-agent to its task; the runtime's texts have that line, and the id in it is the sub-agent's `agentId`
    **[run]**;
  - a tool titled `relay-<tool>` is a relay tool.
- **Updates outside a prompt are normal.** A turn the app did not start (section 3.5) produces the same updates;
  no consumer may assume a prompt is in flight when an update arrives.
- `current_mode_update` is not part of the contract: nobody reads it. The mode is a config option (section 6).
- An entry of `available_commands_update` may carry `aliases: string[]` (new, optional): main matches a typed
  command against names and aliases (section 4.3). The renderer ignores the field.

The other session channels keep their payloads; only the prefix changes in task 1.2: `session:replayed
{ replayId }`, `session:permission { sessionId, reqId, toolCall, options }` (section 5), `session:exit { sessionId,
code, signal, stderr }`, `session:notice { sessionId, text }`. Two channels are new with task 4.4 (section 5.1):
`session:question { sessionId, reqId, question, choices, allowFreeform, toolCall }` and `session:questionDone
{ sessionId, reqId, reason }`.

---

## 2. The backend interface

`createBackend(deps)` in `electron/backend/index.mjs` returns the one backend of the build. Names below replace the
sketch in section 4 of the master plan.

**Backend**

| Member | Result | Notes |
|---|---|---|
| `listSessions()` | `{ sessions: [{ sessionId, cwd, title, updatedAt }], complete }` | main adds `lastActivityAt` as today |
| `createSession(params)` | a handle | |
| `openSession(params)` | a handle | a session this backend closed (or saw end) before its first turn, in this run, is created again with the same id once Copilot says it stores nothing of it; any other id is resumed (section 4.6) |
| `fork(sessionId, target, { cwd, name, command })` | `{ sessionId, cwd, name, prefill }` | `target` is `{ ordinal, text, where }` (section 7); `name` is the title main shows; `command` is the session's own command, as main resolves it to open the session (section 4.1) |
| `countFrom(sessionId, target, { command })` | `{ removedUserMessages, removedEvents }` | read-only; `command` as for `fork` |
| `delete(sessionId, { command })` | `{ leftover, store }` or `{ stuck }` | today's result shape; main closes an open handle first; `command` as for `fork`; a deleted session is not created again by a later open |
| `needsLogin(error)` | boolean | |
| `stopAll()` | promise | awaited at quit; a session before its first turn is closed and deleted first, within the close's bound (section 4.6) |

`params` is `{ cwd, sessionId?, command, tier, promptText, name?, relay: { name, url, headers } | null }`.

**Session handle** (an `EventEmitter`)

| Member | Result | Notes |
|---|---|---|
| `sessionId`, `configOptions`, `capabilities` | | `capabilities`: `{ images, liveContextTier, nativeHistory, modelConfirmation, commands, steering }`, read when needed (see below) |
| `start()` | promise | **A handle emits nothing before `start()`.** Main subscribes, then calls it. For an opened session the promise resolves when the whole history has been emitted; for a new one, when the events held during creation have been. |
| event `update` | a session update | |
| event `permission` | `{ reqId, toolCall, options }` | section 5 |
| event `question` | `{ reqId, question, choices, allowFreeform, toolCall }` | SDK handle only: a question of the agent (section 5.1) |
| event `questionDone` | `{ reqId, reason }` | SDK handle only: a question shown is no longer asked; `reason` is `"cancelled"` (a Stop) or `"ended"` (Copilot ended it) |
| event `notice` | `{ text }` | a line for the session's log |
| event `tier` | `{ tier }` | Copilot changed the context tier by itself; main stores it as `followNativeTier` does today |
| event `exit` | `{ code, signal, stderr }` | only for an end the app did not ask for |
| `pendingPermissions` | number | open requests with a card; main's "busy" facts read it |
| `pendingQuestions` | number | SDK handle only: questions of the agent not answered; main's "busy" facts read it (section 5.1) |
| `busy` | boolean | Copilot is working on the session although no prompt of the app is in flight (section 3.5); main's refusals read `prompting || busy` |
| `liveTier` | `"default"`, `"long_context"` or `null` | what the Context select shows when it differs from the stored tier |
| `prompt(blocks, { steer, onUnread }?)` | `"end_turn"`, `"cancelled"`, or it throws | `blocks` are today's ACP content blocks; it settles exactly once (section 3.5); `steer`: Copilot's own queue for a message typed during a turn, behind the owner's option (section 4.2, task 4.7); `onUnread()`: called before a `"cancelled"` resolves when Copilot never took the message (section 4.2) |
| `command(name, input)` | same as `prompt` | a slash command (section 4.3); `capabilities.commands` says it exists |
| `cancel()` | a promise that never rejects (ACP's: nothing) | open permission requests are settled by it; a delete waits for it on a handle with `nativeHistory` (section 7) |
| `answerPermission(reqId, optionId, feedback?)` | boolean | `optionId: null` means "dismissed"; `feedback` is the text of "Reject with feedback" (section 5, task 4.6) |
| `answerQuestion(reqId, answer)` | boolean | SDK handle only: `answer` is `{ answer, wasFreeform }`, or `null` to cancel; false when the question is not open or the answer is none it takes (section 5.1) |
| `setConfigOption(id, value, { confirm }?)` | `configOptions` or `null`; with `confirm` on the SDK handle also `{ configOptions, confirm }` | `confirm`: the caller can show a model switch's question (the window, task 4.1, section 4.5); `confirm` in the answer is that question, `{ id, modelId, name, currentTokens, targetLimit, longContextLimit }`; without `confirm` such a switch is answered "cancel" and refused with the reason |
| `confirmModelSwitch(confirmId, decision)` | `{ applied, compacted?, deferred?, tierKept? }`, `{ cancelled }`, `{ refused }`, `{ confirm }` (asked again) or `{ stopped }`, each with `configOptions`; `null` when the question is not open | SDK handle only: `decision` is `"compact"`, `"long_context"` (only when offered) or `"cancel"` (section 4.5, task 4.1) |
| `setContextTier(tier)` | `{ configOptions }`, `{ reopen: true }` or `{ refused }` | the SDK handle never answers `reopen` (section 4.5, task 4.2) |
| `setPrompt(promptText)` | `{ applied: true }` or `{ reopen: true }` | section 4.5 |
| `rename(name)` | the name as set | |
| `compact(instructions)` | `{ success, text? }` | for the keeper |
| `truncate(target)` | ACP: `{ removedUserMessages, reopen }`; SDK: `{ removedUserMessages, plan }`, the session stays open | section 7 |
| `close()` | promise | prompts in flight reject, as they do today when the session's process is killed; a session before its first turn is deleted after the disconnect (section 4.6); never rejects |
| `exited` | boolean | |
| `hadTurn` | boolean | SDK handle only: the session had a turn as far as the handle knows (section 4.6); main deletes a delegated child it discards only when this is `false` |
| `reloadMcp()` | promise | SDK handle only: the session's MCP servers connect again (section 3.7); main refuses it during a turn |

`capabilities` is a getter, because two of its fields follow the session's state:

- `images`: the current model takes images. It changes with the model, so main reads it per prompt.
- `liveContextTier`: `setContextTier` can change the tier without a reopen right now. Always true on the SDK handle
  (task 4.2: before the first turn through the session's options, section 4.5); the ACP handle's is true only while
  Copilot's own context option is there. Main passes it to the Context select, whose wording speaks of a restart
  only without it.
- `nativeHistory`: fork, truncate and delete are calls of the backend that need no closed session and no wait
  for a process (main skips `closeAndWait` and the `lingering` refusals).
- `modelConfirmation`: a model switch can answer "confirmation required", and the handle shows it as a question
  (`setConfigOption` with `confirm`, `confirmModelSwitch`; the dialog of task 4.1). True on the SDK handle, false on
  the ACP one (ACP keeps the old model without a word: the window's "not changed" line).
- `commands`: `command()` exists.
- `steering`: `prompt()` takes `{ steer: true }` (section 4.2, task 4.7). The SDK handle's is true; the ACP handle has
  none, and main ignores the window's request there. The SDK backend object also says `steering: true`, which is how
  `settings:get` tells the window that the option can apply.

What stays in main, as today: the map of open sessions and the "already open" answer of `sessions:open` (it
resends cards and held messages and replays nothing); `session:replayed`, sent in the `finally` around
`openSession` and `start()` with the window's `replayId`, so it follows the replay also when the open fails; the
keeper, the reply fallback, the changes tracker, the replay filter and the Context select, which work on updates.

The ACP backend of Phase 1 answers `capabilities.commands: false`, `setPrompt` with `{ reopen: true }` and `truncate`
with `reopen: true`; that is today's behaviour behind the interface. Its `start()` is where `session/new` answers or
`session/load` runs. Its `busy` is always false: ACP has no signal for work the app did not start.

Phase 1 was built before this section was final, and keeps a few members this table does not have, because
today's behaviour needs them (`kill()`, `close({ wait })`, `canSetContextTier()`, an `exit` for every end of the
process, `truncate` on the backend for a session that is not open, the lister's paging). They are ACP's; the SDK
backend implements the table, and the extras main still called went with the ACP backend in task 3.33. The
keeper-turn refusal and the relay approval of a permission request stayed in main in Phase 1, behind the
`permission` event; section 5 says where each lives on the SDK path.

**Task 3.33 (2026-12-04).** The ACP backend is deleted: `backend/acp-backend.mjs`, `acp.mjs`, `session-list.mjs`,
the writers of `history.mjs` (fork, truncate, delete, `purgeDeleted`, `forgetInStore`), the ACP tier helpers of
`context-tier.mjs` (`tierArgs`, `nativeContextOption` and its siblings), `instructionsEnv`, and main's
`closeAndWait`, `lingering` and every branch that served only an ACP handle (`kill()`, `close({ wait })`,
`canSetContextTier()`, `truncate` of a session that is not open, `waitForExits`, `purgeDeleted`, `settingsChanged`,
the permission title rule, the checks for members an ACP handle lacked). Their tests, the ACP fixtures and the
scripted agent went with them; the scenario files stay, played by the scripted runtime. The prompt folders stay
(they are the SDK path's). The capability flags main no longer reads (`nativeHistory`, `commands`, `steering`) stay
in the SDK handle for now; what was kept and why is in the backlog `2026-12-04-sdk-remove-acp-deferred.md`.

---

## 3. SDK events to session updates

`backend/sdk-events.mjs` exports a translator: `createTranslator()` with `push(event)` returning
`{ updates: [], signals: [] }`, `replaying(on)`, `tool(toolCallId)` (what a tool call's start event said: its
name, owner and MCP source) and `start(toolCallId)` (the same in the shape of the start event, `{ agentId, data: {
toolCallId, toolName, mcpServerName, mcpConfigSource, mcpToolName } }`, which is what `decide` of section 5
reads; no arguments are kept). The backend gives every live event to the turn rules (section 3.5 also reads events that carry no `turn`
signal, such as a `tool.execution_start` of a turn the app did not start); the signals are for its other
duties. It is pure and holds only the small state named below, so it runs on
the fixture files of task 0.2.

- **One translator per handle**, for its whole life: the replay and the live events share its state, so an event
  the replay showed is not shown again. `replaying(true)` may only wrap the synchronous loop over the stored
  events (section 3.6): while it is on no signal is made and no tool is `in_progress`, and a live event pushed
  meanwhile would lose its signals.
- **Signals** are `{ type, event }`, for the backend and never for the window: `turn` (the events of section
  3.5), `config`, `todos`, `commands` (section 3.4), `permission` (section 5), `session` (a root `session.start`,
  `session.resume` or `session.shutdown`: sections 4.5, 4.6 and 6 read them), `mcp` (an MCP server's status,
  tools or removal, or the summary of all: section 3.7) and `error` (translating this event
  threw; the event's other signals are still given, so a turn cannot hang on a broken tool card).
- Events with a type not listed are ignored; that is most of them (`model.*`, `system.message`,
  `system.notification`, `instruction.update`, `assistant.streaming_delta`, …).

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
| root `user.message { content, messageId }` | `user_message_chunk` with `content` and `messageId` |
| `user.message` with an `agentId` (the prompt of a task **[run]**) | nothing |
| root `user.message` with a `source`, or with `isAutopilotContinuation` (a message the runtime injected: a skill's hidden text, an autopilot continuation **[types]**; every message of the user in the fixtures has neither **[run]**) | nothing |

State, bounded: the message and reasoning ids that were streamed, each until its final event; for every open tool
call its tool name, owner and what its completion needs of the start (a completion carries no tool name), never
its arguments; a completed task for as long as its sub-agent runs (section 3.3 needs to know whether a task had
completed when its sub-agent failed); and the last 256 ids that ended, so a late or repeated event of one of them
is dropped. A root `session.idle` drops what the root still holds open: a message cut by a Stop gets no final
event and a cancelled tool no completion **[run]**. A sub-agent's end (`subagent.completed`, `subagent.failed`)
drops what that sub-agent holds open. An end that arrives after that is taken for a repeat and its card stays
open; no run showed such an order (backlog).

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

Every update of a tool carries the owner of its start event, whatever envelope the later event has. `in_progress`
is a live status only: in a replay a tool goes from `pending` to its final update. A failed completion that has
`fileEdits` still carries `locations` and the edit `kind`: the changes tracker must see a file a failed patch may
have touched.

The tool table. Tool names are those seen in runs; a name not in the table gets the last row.

| `toolName` | `kind` | `title` | `locations` | `content` at completion |
|---|---|---|---|---|
| `view` | `read` | `Viewing <path>` | `arguments.path` (line from `view_range[0]` when present) | `result.content` as text |
| `apply_patch` (argument is the patch text **[run]**) | `edit`; `delete` when every file of the patch is deleted; `move` when it has a `*** Move to:` line | `toolName` | at start the paths of the `*** Add File:`, `*** Update File:`, `*** Delete File:` and `*** Move to:` lines; at completion `fileEdits[].path` | `diffContent(result.detailedContent, fileEdits)` |
| `create { path, file_text }`, `edit { path, old_str, new_str }` (Claude models **[run]**), and any other tool whose completion has `fileEdits` | `edit` | `Creating <path>`, `Editing <path>`; else `toolName` | `arguments.path`; `fileEdits[].path` at completion | `diffContent` when `detailedContent` holds `diff --git`, else text |
| `rg`, `grep`, `glob` | `search` | `toolTitle` | none | `result.content` as text |
| `powershell`, `bash` and the other shell tools (`shellToolInfo` present) | `execute` | `arguments.command` (first line, as ACP showed the command) | none | `result.content` as text |
| `task` | `other` | `arguments.description ?? arguments.name ?? "task"` (ACP's title was the description; the name is a slug) | none | `result.content` as text |
| `read_agent` | `other` | `"read_agent"` | none | `result.content` as text |
| MCP tool (`mcpServerName` present) | `other` | `toolName`, which already is `<server>-<tool>` **[run]** | none | `result.content` as text |
| anything else (`sql`, `exit_plan_mode`, `report_intent`, …) | `other` | `toolTitle ?? toolName` | none | `result.content` as text |

- Which tools a turn uses depends on the model: the GPT and MAI models edit with `apply_patch` and search with
  `rg`; the Claude models use `create`, `edit` and `grep`, and delete a file with a shell command **[run]**
  (fixtures `tools-edit` and `tools-edit-claude`). Other families were not run; a tool not in the table still gets
  a card, and an `edit` kind when its completion has `fileEdits`.
- `toolTitle` is a generic label (`Viewing file`, `Editing file`, `Running command`) **[run]**. ACP's titles named
  the file or the command (the app's test data has `Viewing /tmp`, `apply_patch`, `echo ok`), so the file tools
  get the label's verb and the path, and a shell tool its command. `task` and `read_agent` have no `toolTitle`
  **[run]**.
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
| `subagent.failed { error }`, when the task's tool call (`data.toolCallId`) has **already completed** (a background task) | owned `agent_message_chunk` without `messageId`, text `Error: <error>`, once per sub-agent; the owner is the event's envelope `agentId`, and an event without one gives nothing |
| `subagent.failed` while the task's tool call is still open (a sync task) | nothing: the `tool.execution_complete { success: false }` that follows **[run]** fails the task, and the error text is shown once |
| `subagent.started`, `subagent.completed`, `subagent.configured`, `subagent.selected` with an `agentId`, a sub-agent's `session.error` | nothing |

The task's result text is what the renderer merges into the group; the link between a task and its sub-agent stays
the renderer's own rule (one open sync task, or the `agent_id:` line). The SDK knows the link exactly
(`subagent.started` has the task's `toolCallId` and the envelope's `agentId`); using it needs a contract field and a
renderer change, so it is a Phase 4 candidate, not parity.

Seen **[run]** (fixtures `subagents`, `subagents-failed`, `subagents-background`):

- A sync task: `tool.execution_start` (`task`), `subagent.started { toolCallId, executionMode: "sync" }`, the
  sub-agent's events (its own `session.model_change`, a stored `user.message` with the task's prompt, turns, tools
  and their `permission.requested`, all with the `agentId`), `subagent.completed`, then the task's
  `tool.execution_complete` with the answer as `result.content`. A sub-agent sends no `assistant.idle`.
- A sub-agent may run on another model than the session (the `explore` agent ran on a GPT model under a Claude
  main agent), so its tool names and tool call ids follow that model.
- A background task: `subagent.started { executionMode: "background" }`, then at once the task's
  `tool.execution_complete` with "Agent started in background with agent_id: <agentId>. …"; the sub-agent's events
  follow; `read_agent { agent_id, wait, timeout }` answers "…. agent_id: <agentId>, agent_type: …, status: idle,
  … [Turn 0] <text>". With `wait` the main turn holds until the sub-agent is done, so no notification turn
  follows.
- A failed sync task: `subagent.failed { error }`, then the task's completion with `success: false`.

Not seen: a background sub-agent that fails, and one that ends while the main agent is idle (the
`system.notification` turn of section 3.5 is known for a background shell only).

### 3.4 Session state (task 3.4)

All rows are root only.

| SDK event | Update or signal |
|---|---|
| `session.title_changed { title }` | `session_info_update { title }` |
| `session.usage_info { currentTokens, tokenLimit }` | `usage_update { used, size }` |
| `session.model_change`, `session.mode_changed`, `session.permissions_changed`, `session.custom_agents_updated`, `subagent.selected` / `subagent.deselected` | signal `config`: the backend rebuilds the config options (section 6) and emits `config_option_update` when they changed |
| `session.todos_changed` | signal `todos`: the backend calls `plan.readSqlTodos()` and emits `plan { entries }`, one entry per row: `content` = the row's `title` (its `id` when the title is empty), `status` mapped to `pending`, `in_progress`, `completed` |
| `commands.changed`, `session.skills_loaded` | signal `commands`: the backend calls `commands.list` and emits `available_commands_update` |
| `session.start`, `session.resume`, `session.shutdown` | signal `session`: the backend reads the model and the tier from the first two (sections 4.5, 6) and ends the handle on a shutdown of type `error` (section 4.6) |
| `session.compaction_complete` | nothing for the window (the context meter follows from the `session.usage_info` after it **[run]**). It may arrive after the turn's idle, so nothing waits for it inside a prompt. |

- A new session's first title is set by Copilot from the first prompt **[run]**; it arrives the same way.
- A session created without a model learns its model at the first turn: a root `session.model_change
  { previousModel: null, newModel, source: "startup" }` arrives before the turn's `user.message` **[run]**. Before
  that, nothing names it (section 6).
- A change of the context tier or of the reasoning effort is a `session.model_change` with the same model as
  `previousModel` and `newModel` **[run]** (fixture `models`).
- `commands.changed` carried an empty list in every run **[run]**, so the list is always read with
  `commands.list({ includeBuiltins: true, includeSkills: true })`: after create, after resume, and on the signal.
- `session.todos_changed` has no data **[run]**. The to-do rows are read on the signal and once after a replay.
  Their statuses beyond a fresh row are **[types]**; the mapping treats `done` and `completed` as `completed`,
  `in_progress` as itself and anything else as `pending`.
- The plan file (`plan.read()`) is not shown in parity scope: ACP did not show it either. The plan-exit card
  (section 5.2) shows the plan the request carries (`planContent`, the file's content), not a read of the file.

### 3.5 Turns (task 3.5)

`session.idle` is **not** the end of a turn. The runtime sends it only when nothing runs in the background: with a
shell command or a sub-agent still running, the main agent's turn ends with `assistant.idle` and `session.idle`
comes minutes later, after turns the app never asked for **[run]** (fixture `steering-immediate`: a background
shell finishes, a `system.notification` starts a new turn). And prompts queued by the runtime run one after
another with no idle of any kind between them **[run]** (fixture `queue`). So a prompt is tied to its own
message, not to the next idle.

The backend keeps the prompts in flight. Each has a `clientTurnId`, a UUID the backend makes and passes to
`session.send({ prompt, clientTurnId })`; the runtime repeats it in the prompt's root `user.message`, for a
message that starts a turn and for one drained from the queue **[run]**, and for one consumed as steering
**[types]**. That is how a `user.message` is known to be a prompt of the app, whether `send()` has answered or
not. `send()` answers the message id, which the `user.message` also carries (`messageId`) **[run]**; errors name
a prompt by that id. A prompt is *waiting* until its `user.message` arrives, *running* after it, and *settled*
once: it resolves or rejects exactly one time, and every later event for it is ignored. One exception: a
non-steering `user.message` of a prompt that has already settled (its `send()` failed after the runtime took the
message, or the runtime ran it although the queue was cleared) is handled as another client's message, the third
row of the table: the running prompt settles there and the turn is `busy`, instead of prolonging that prompt.

**One `send()` at a time.** Two sends that overlap are not kept in order: of two sent back to back, the second
was answered first and ran first, and the first ran after it as a queued message **[run]**. So the backend sends
the next prompt of a session only when the previous `send()` has answered (a chain per session). In every run the
answer came before the prompt's `user.message` **[run]**, but nothing depends on that. A prompt that waits in
the chain is *queued*: a `cancel()` settles it `"cancelled"` at once, a close rejects it, and whether it is a
mid-turn send (section 4.2) is decided when its `send()` goes out, not when `prompt()` was called.

Stored events of a replay are never given to these rules: a history has no idle events (section 3.6), so `busy`
would never end.

A prompt that settles **rejects with its kept error** when it has one (see Errors), resolves `"cancelled"` when
it was marked stopped, and resolves `"end_turn"` otherwise. "Settles" below means that.

| SDK event (root only) | Effect |
|---|---|
| `user.message` whose `clientTurnId` is a prompt in flight, `delivery` not `steering` | that prompt is running; the prompt that was running before it settles (the runtime went on to the next message) |
| `user.message` with `delivery: "steering"` whose `clientTurnId` is a prompt in flight | that prompt joins the running prompt and settles with it, the same way. The backend sends in a mode that steers only behind the owner's option (section 4.2, task 4.7) |
| any other `user.message` that is not injected (section 3.1: no `source`, no `isAutopilotContinuation`) and not steering: a message of another client of the session | the running prompt settles (the runtime went on); the turn that starts is not the app's, so nothing is running and the handle is `busy` |
| `abort` (any `reason`: `user_initiated` for Stop, `user_abort` for an interrupt, `remote_command`, `autopilot_credit_limit` **[types]**) | the running prompt is marked stopped; nothing settles yet (after a Stop text keeps arriving **[run]**) |
| `assistant.idle` | the running prompt settles; with `aborted: true` it is marked stopped first, whether an `abort` was seen or not. Every waiting prompt that has a kept error rejects too (it could not start; see Errors) |
| `session.error { message, originatingMessageId? }` | see Errors |
| `session.idle` | the safety net: the running prompt settles (`aborted: true` marks it first). A waiting prompt whose `send()` has answered **rejects** with "Copilot did not run this message.": the runtime says it has nothing left to do, so the message was lost or taken out of the queue, and `end_turn` would show an answer that never came. Not when the idle's `mode` is `autopilot`: that idle may be a boundary of a run that goes on **[types]** (V23), and waiting prompts stay |
| runtime exit (section 4.6), `close()` | every prompt in flight rejects |

- An interrupt with a queued prompt is `abort { user_abort }` and then the queued prompt's `user.message`, with
  no idle between them **[run]**: the first row settles the interrupted prompt, as `"cancelled"` because the
  abort marked it.
- **`cancel()`** (section 4.2) first lets the `send()` that is under way answer (it waits 5 s at most), then empties the queue: when
  `queue.clear()` has answered, every prompt still waiting settles `"cancelled"` at once, because the runtime no
  longer has it. The running prompt settles by the rows above; when nothing was running, nothing is left to
  settle. A `send()` that is cut off by a clear or an abort rejects ("Plugin admission was canceled" **[run]**);
  a `send()` that fails while a cancel is under way settles its prompt `"cancelled"`, any other failed `send()`
  rejects the prompt with its error.
- **Order.** The rules assume that events and RPC answers of one connection arrive in the order the runtime sent
  them (V22): a `user.message` of a prompt the runtime had already started comes before the answer of the
  `queue.clear()` that followed it, and a `session.idle` that comes after the answer of a `send()` was sent after
  the runtime took that message. One run agrees (`queue.clear`'s answer, then the cut-off `send()`'s error, then
  the `abort` event, in the order the runtime handled them **[run]**); answers of *overlapping* requests are not
  in request order, which is why sends are chained.
- **A prompt sent at the end of the turn before it.** The window's queue sends its next message when a prompt
  settles, which is at the root `assistant.idle`. One run did exactly that: `assistant.idle`, the turn's
  `session.idle`, then the answer of the new `send()`, then its `user.message` **[run]**. At that
  `session.idle` the new prompt is still unanswered, not waiting, so the safety net leaves it alone.
- **`busy`.** The handle's `busy` is true while the runtime works on a turn that is not a running prompt of the
  backend: from a root `assistant.turn_start`, `assistant.message` or `tool.execution_start` that arrives while
  no prompt of the backend is running, to the next root `assistant.idle` (or `session.idle`, or the close). That
  is a turn the app did not start: a background shell or sub-agent finished (fixture `steering-immediate`: a
  message and a tool call come even before that turn's `assistant.turn_start` **[run]**), an autopilot
  continuation, another client's message. The updates of such a turn are delivered like any others, and a prompt
  sent meanwhile is queued by the runtime and settles by the rules above. Main refuses what it refuses during a
  prompt (fork, truncate, a tier, prompt or command change) also while `busy`, because the runtime is writing the
  history then; it does not show "Copilot is working" for it (ACP had no signal for it; a Phase 4 candidate).
  Autopilot is a value of the Mode select, so a whole autonomous run is covered by this rule; it was not run
  (backlog).
- **Errors.** A turn that cannot run (its model is not available) sends a root `session.error { errorType,
  message, originatingMessageId }`, then a plain `assistant.idle` and `session.idle`; the prompt never becomes a
  `user.message`, and `originatingMessageId` is the id `send()` returned **[run]** (fixture `error`).
  - The error is kept for the prompt in flight that `originatingMessageId` names. An error that arrives while a
    `send()` is unanswered and names no known prompt is held until that answer: it may be that prompt's.
  - That id can be an earlier message of a chain of turns (in the fixture `queue` the turn of a message sent
    with `immediate` names the first prompt, and the turn of a message sent with `enqueue` names that message
    itself **[run]**), so when it names a prompt of the backend that has settled, the error
    is kept for the running prompt.
  - An error without `originatingMessageId` is session-wide **[types]**; an error whose id is no prompt the
    backend ever sent is another client's; and an error that finds no prompt to keep it has nobody to fail: all
    three become a `notice` with the message. So does a second error for a prompt that already keeps one.
  - A prompt with a kept error rejects with the message when it settles, by whichever row settles it. A
    *waiting* prompt with a kept error will never start, so it rejects at the next root `assistant.idle` (the
    fixture `error` has one right after the error **[run]**) and does not wait for a `session.idle` that
    background work can hold back for minutes. If that idle has passed when the `send()` answers (the error was
    held), the prompt rejects at the answer. The exception is an error with `eligibleForAutoSwitch: true` (a rate
    limit after which the runtime may switch models and go on **[types]**): it waits for the rows of the table.
  - One exception: when a root `assistant.message` arrived after the error **while that prompt was running**, the
    turn went on (after a rate limit the runtime may switch models by itself **[types]**); the kept error is
    dropped and its message is sent as a `notice`.
  - An error in the middle of a turn (the network, a refusal by the service) was not seen; the rules cover it as
    long as any of the settling rows follows.
- `stopReason` values other than these two (`max_tokens`, `refusal`) were ACP's; the SDK path reports such an end
  as `end_turn` or as a thrown error.

Seen orders **[run]**: a normal end is `assistant.turn_end`, `assistant.idle`, `session.idle`. A failed prompt is
`session.error`, `assistant.idle`, `session.idle`, with no turn events at all. Stop is
`abort { user_initiated }`, more deltas, `agent.interrupted`, `assistant.turn_end`, `assistant.idle { aborted }`,
`session.idle { aborted }`. An interrupt with a queued prompt is `agent.interrupted`, `assistant.turn_end`,
`abort { user_abort }`, the queued `user.message` and its turn, then `assistant.idle`, `session.idle`. Stop with
an open permission request adds `permission.completed { result: { kind: "cancelled" } }` before `abort`. Every
`abort` is followed at once by a root, ephemeral `session.info { infoType: "cancellation", message: "Operation
cancelled by user" }` **[run]** (fixtures `abort`, `interrupt-queued`, `permission-abort`).

### 3.6 History replay (task 3.6)

`openSession` resumes the session; `start()` puts `session.getEvents()` through the handle's translator, in one
synchronous loop between `replaying(true)` and `replaying(false)`, and emits the updates:

- root `user.message` → `user_message_chunk`; `assistant.message` → one whole chunk with its `messageId`;
  `tool.execution_start` and `tool.execution_complete` → a `tool_call` and its final update; sub-agent events keep
  their owner. A tool without a completion (the session was killed) stays `pending`; the renderer's end-of-replay
  code settles it as it does today.
- Session state events are not replayed as updates, and the ephemeral ones (`session.usage_info`,
  `session.title_changed`, idle events) are not in the list at all **[run]**. After the replay the backend emits
  the current state once: `session_info_update` (from `name.get()` or the list entry), `available_commands_update`
  and `plan`. The config options are in the handle.
- `metadata.contextInfo()` (called without parameters **[run]**) answers `null` on a resumed session until its
  first turn **[run]**, so no `usage_update` follows a replay; the first `session.usage_info` of the next turn brings it. Main's context meter
  reads the usage of an idle session from `events.jsonl` today and keeps doing so.
- A stored `session.error` (a failed prompt has no other trace) is not shown in a replay.
- A stored root `abort` becomes the chunk `Info: Operation cancelled by user`, where the live turn showed it
  **[run]** (the `session.info` that made the live line is ephemeral). Not for `abort { user_abort }`: that is
  the reason of `interruptMainTurn`, the app's own mid-turn switch, whose line the live window uses as a marker
  and never shows (section 4.2). Another client's interrupt has the same reason and loses its line in a replay
  (backlog). The
  text a Stop cut off is not stored (no `assistant.message` follows its deltas **[run]**), so a replay shows less
  of that turn than the live window did.
- Every `user_message_chunk` carries its `messageId` and the renderer starts a new bubble per id: two messages
  with nothing shown between them (a turn that left only an error, an app killed during a turn) stay two bubbles.
- Events from before a compaction are still returned **[run]** and are shown, as `session/load` showed them.
- The keeper's ping turns are in the history as user messages; main's replay filter drops them as today.
- What `getEvents()` returns right after a resume **[run]**: the events of `events.jsonl` in the file's order and
  with the file's ids, without two bookkeeping types (`session.tool_baseline`, `session.usage_record`), plus the
  `session.resume` of this open. No event is flagged ephemeral. A resume delivers only `session.resume` and a few
  state events to `onEvent`; the history comes from `getEvents()` alone. So a live fixture without its ephemeral
  events is a fair replay input, and the tests of 3.6 are made that way (section 8).

### 3.7 MCP servers (task 4.7)

The session's MCP servers and their status, for the header of the session window. All rows are root only. Every
MCP event is ephemeral **[run]**: a replay has none, so the list is read after it.

| SDK event or call | Signal and what the backend does |
|---|---|
| `session.mcp_server_status_changed { serverName, status, error?, errorClassification?, configSource? }` | `mcp`: the server's status; the error is kept for `failed` and `needs-auth` only; `configSource` (not `unknown`) is its source; it ends a reconnect mark |
| `session.mcp_server_tools_loaded { serverName, toolCount }` | `mcp`: the tool count of the server's current connection |
| `session.mcp_servers_loaded { servers[] { name, status, source?, error? } }` | `mcp`: a snapshot of the whole set; a server it does not name is gone |
| `session.mcp_server_removed { serverName }` | `mcp`: the server is gone |
| `session.mcp_server_needs_reconnect { serverName }` | `mcp`: a known server gets `reconnect: true` until its next status event **[types]** |
| `rpc.mcp.list()` → `{ servers[] { name, status, source?, displayName?, error?, … }, host }` | starts the servers that are not running and answers once they loaded. Read once a new session's `start()` has played what it held; for an opened session at its first MCP event or root `user.message` (the runtime is starting them: a prompt, a turn from elsewhere); and after a reload. A snapshot as above. Nothing waits for it |
| `rpc.mcp.listConfigured()` → `{ servers[] { name, enabled, source?, displayName?, live?: { status, error?, toolsLoaded? } } }` | an opened session only, after the replay and the held events, unless the list was asked for already: starts nothing. Each server is `not_started` (the app's own status) while `live` is missing or `not_configured`, `disabled` when `enabled` is false, else its `live.status`. A snapshot as above; a server named without a status gets none made up. Its answer is dropped when the list was asked for while it was out: it answers at once also during a load, so it may come after the list's answer |
| `rpc.mcp.reload()` → `{}` | the window's Reload (IPC `sessions:mcpReload`, main refuses it during a turn), then `mcp.list()`. On an opened session whose servers never loaded the Reload is `mcp.list()` alone: a reload there starts only the relay, and the list after it would wait for the relay again (below) |

The state is pure (`backend/sdk-mcp.mjs`). The backend sends `mcp_servers_update` with the whole list when it changed
(a summary that repeats what is known sends nothing): the app's own server first, then by name. A tool count belongs
to a connection: it goes when the server leaves `connected` or fails.

**An opened session starts no server** (decision of the migration's coordinator on the review of 2026-12-04, the
owner may revisit it): a session opened only to read it does not start the user's MCP servers (a process per stdio
server, up to 14 s of the runtime's work). It shows them `not_started` from `mcp.listConfigured()` (measured by the
review: 8 ms, no event, nothing started) until its first prompt starts them. A new session keeps `mcp.list()` at
start: a prompt comes soon, and the relay's line comes before it. Neither read is awaited by `start()` (measured by the
review: `start()`'s own reads answered in 2 to 3 ms beside a list of 14.4 s).

What the decision costs and where it does not hold:

- An opened session's first prompt waits for the load that the open used to do in the background: the runtime loads
  at `send()`, before the `user.message`, so the turn starts 0.6 s later with the relay up, up to 14 s with its port
  refused (the chip shows the servers connecting meanwhile).
- A session that had no turn and is opened again in the same run is created again (`#recreated`, no replay): it takes
  the new session's path and so lists and starts its servers at the open.
- Not verified: whether `mcp.list()` names a disabled server. `listConfigured()` names it (`enabled: false`, shown
  `disabled`); if the list leaves it out, the snapshot drops it, and the chip's set changes at the first prompt.

Measured on CLI 1.0.119 **[run]** (free calls only, on sessions created for the look and deleted again):

- The servers load lazily: at the first `send()` or the first `mcp.list()`, never at the create (before it,
  `mcp.listConfigured()` says `not_configured` for each). The load's status events arrive during the call, before
  its answer; a `tools_loaded` may come after the answer, or before `connected`. A resume was not looked at.
- `mcp.list()` took 0.6 s with the relay up and 14 s when the relay's port refused (the relay `failed`,
  `errorClassification: "os_connection_refused"`, an error text that names the URL); a second list took 2 ms.
- `mcp.reload()`: every server `pending`, then each one's status and tools; it answered `{}` after 0.6 to 0.8 s. A
  relay that had failed and listens again connects at the reload.
- The list answer has no tool count, and the relay's entry no `source` (its events say `configSource: "user"`).
  In the fixtures a prompt's `user.message` follows a `session.mcp_servers_loaded`.
- (The review's look) During a load the runtime retries a refused relay port: a listener started 2 s late got its
  request 40 ms after it came up. The servers load one after another.
- (The re-review's look) Two `mcp.list()` calls at once join one load (both answered after 14.3 s). After a failed
  load a list answers in 2 ms and does not try again. `mcp.reload()` on a session that never loaded starts only the
  relay (`pending`, then `failed` after 13.8 s) and leaves the other server `not_configured`; the `mcp.list()` after
  it loads them all and tries the relay again (14.3 s more). Hence Reload's list alone on such a session.

**The relay's line.** With the relay on, the server named `relay` is the app's own (`own: true`). When it is `failed`
or `needs-auth`, the conversation gets one notice: "The relay's MCP server failed: <error, at most 300 characters>.
The relay tools and delegation do not work in this session until it connects again (MCP in the header: Reload)."
Once per failure: not again for a summary, a list or a reload that fails again; again after it was `connected`.
Another server's failure is shown only in the window.

**The window.** A chip before the header's selects: "MCP 4/5" (connected, of the servers not `disabled` or
`not_configured`), with a warning look when one failed, needs a sign-in or a reconnect, a muted dot while one
connects, a hollow one while servers are not started (with the line "not started yet: they start at the first prompt,
or with Reload"). A click opens the list and moves the focus into it (Esc, Tab out or a click elsewhere close it; a
Reload that goes off while it has the focus hands it to the list; the list is kept inside the window, placed again
when its servers change and when the window is resized): the name (the display name when there is one), "app's own" for the relay, the status in
words, the tool count, the error text, and Reload (off during a turn, in a dead view and while one runs). ACP sends no
`mcp_servers_update`, so nothing is shown there (not even an empty slot). Main keeps the last update of each open
session and sends it again when a reloaded window opens a session that is still open, since it comes only when the
list changes. A list or a notice that comes for a view closed in this run is not kept for a later view of the id.
A death of the view clears the chip; a restart for a new setup (section 4.5: the view stays) opens a new handle,
whose first read replaces the list (backlog C10: until then, or when that read finds none, the old list stays).

---

## 4. App intents to SDK calls

### 4.1 Runtime, create, open (tasks 2.1, 3.7, 3.8, 3.17, 3.19)

- One runtime per Copilot command (D4), held through a lease while any session or the session list uses it. The
  session list needs a runtime when no session is open: it takes the lease of the default command. A history call
  (`fork`, `countFrom`, `delete`) of a session that is open here takes the lease of its handle's command; of a
  session that is not open (a delete always: main closes the handle first), the lease of the session's own command,
  which main passes as `{ command }` (the command an open of the session would start), else of the default command.
  The ACP backend ignores `command`.
- A start of a command that failed is held for 60 s (`copilot-runtime.mjs` `failureHoldMs`): a lease of that
  command meanwhile gets the same failure without a new process. A start the user asked for (a Setup save, the
  context window's restart, a click that reopens a dead view) is not held back: main passes `retry` to the backend's
  `openSession`, and the lease (`acquire(command, { retry })`) drops the held failure and starts the command again
  (task 3.31). A Setup save of an open session restarts it in main (`reopenInPlace`, section 4.5, "Command."); the
  window's own reopens (a dead view's Setup, a context window's restart, the click) carry `restart` in
  `sessions:open`. Every other start keeps the hold (delegated children, the session list, the quota, an open from
  the sidebar of a session without a dead view).
- **Options of every session:**

  ```
  clientName: "copilot-relay-desktop"
  workingDirectory: cwd
  enableConfigDiscovery: true
  events: { streaming: true, includeSubAgentStreamingEvents: true, onEvent }
  permissions: { onRequest: () => ({ kind: "no-result" }) }        // section 5
  mcp: { servers: { relay: { type: "http", url, headers, tools: ["*"] } } }   // only when the relay is on
  instructions: { directories: [promptDir] }                       // section 4.5
  inference: { contextTier }                                       // the session's stored tier, section 4.5
  name                                                             // create only, for a delegated child
  sessionId                                                        // the create again of section 4.6 only
  ```

  No `model` is passed: a new session runs on the account's default, as an ACP session does today (section 6
  says how the Model select learns it).

- **No `interaction` handler is registered in parity scope.** Without one the model is not offered the tools that
  ask the user (`exit_plan_mode` was never called without a handler **[run]**), and the SDK itself answers "no" to
  a request to switch models after a rate limit **[types]**. That is what ACP sessions do today. Questions from
  the agent, the plan-exit card and the automatic model switch are tasks 4.4, 4.5 and a new candidate in 4.7.
  Task 4.4 registers the user-input handler (`interaction.onUserInputRequest`) at every create, resume and
  recreate (section 5.1), task 4.5 the exit-plan-mode handler (`interaction.onExitPlanModeRequest`, section 5.2):
  with it the model is offered `exit_plan_mode`, so a session in plan mode can ask to leave it. Only the automatic
  model switch's handler is still not registered.
- `createSession`: `client.createSession(options)`, bounded by the start timeout (ACP's `session/new` had no
  bound). Events that arrive before it resolves are held (A10) and emitted by `start()`.
- `openSession`: `client.rpc.sessions.checkInUse({ sessionIds: [id] })` first; when the session is in use the
  handle emits a `notice` ("This session is also open in another Copilot. Changes made there are not shown here.")
  and the open goes on **[owner]**: today nothing prevents it either, and a session held through ACP is not even
  reported **[run]**. The check only warns, so it may not hold an open up: it is given 5 s, and a check that
  fails or does not answer is skipped without the notice. Then `client.resumeSession(id, options)`. A session
  this backend closed (or saw end) before its first turn, in this run, has nothing Copilot could resume: its open
  is a create with the same id instead, after Copilot has said that it stores nothing of it (section 4.6). Any
  other id is resumed, and a resume Copilot refuses fails as before.
- **Live events during an open** are held and handed out after `start()` has resolved (in a later task of the
  event loop, so main has ended its replay state and sent `session:replayed` first), in order. One that the
  replay already showed (the same event id) is not shown again; its signals still run. A resume and the read of
  the history are not bounded, as `session/load` was not.
- A listener of the handle that throws must not stop the backend: the throw is logged, and the event's turn
  rules and signals still run.
- `listSessions`: `client.rpc.sessions.list({ source: "local" })`; an entry becomes `{ sessionId, cwd:
  context.cwd, title: name ?? summary ?? "", updatedAt: modifiedTime }`; entries without `context.cwd` are left out
  as today; `complete: true`. `client.listSessions()` is not used: it drops `name` **[run]**. Speed with hundreds
  of sessions is **[company]**; `metadataLimit` is the lever if it is slow.
- `needsLogin`: the runtime start checks `getAuthStatus().isAuthenticated` (task 2.2); the backend maps that
  failure to today's login hint.

### 4.2 Prompt, cancel, mid-turn send (tasks 3.9, 3.10, 3.30, 4.7)

- `prompt(blocks)`: text blocks are joined into `prompt`; an image block becomes `attachments: [{ type: "blob",
  data, mimeType, displayName }]`. `session.send({ prompt, attachments })` returns the message id the prompt waits
  on (section 3.5). `sendAndWait` is not used (60 s default timeout, and it waits for `session.idle`).
- `capabilities.images` is true unless the current model declares that it has no vision. Blobs of 2 MB and 8 MB
  were accepted **[run]**. Every model of the Pro account declares vision (`capabilities.supports.vision`, with
  `limits.vision.max_prompt_image_size` of 3 MB and 1 to 10 images), so a model without it was never run. The
  app's own size limit stays.
- `prompt()` sends with a new `clientTurnId` and through the session's send chain: one `send()` at a time
  (section 3.5).
- `cancel()`: the prompts still queued in the send chain settle `"cancelled"`; wait for the `send()` that is
  under way to answer or fail, 5 s at most (a send that fails later is covered by the cut-off rule of
  section 3.5; one that has not answered when the wait ends is given up: its prompt settles `"cancelled"`, a
  late answer is ignored, and if the runtime runs the message after all, it is a turn of another client);
  `await queue.clear()`, then
  `session.abort()`. The prompts that were still waiting settle `"cancelled"` when `clear()` has answered, the
  running one by the abort (section 3.5). Open permission requests
  are cancelled by the runtime itself **[run]**; the backend drops its cards' entries when `permission.completed`
  arrives. Whether `abort()` also stops background sub-agents and shells was not run (backlog).
- **The cancellation line.** Every root `session.info { infoType: "cancellation" }` becomes the chunk `Info:
  Operation cancelled by user`: an abort of any kind is followed by one **[run]**. That is the line a Stop shows
  today, and the switch marker of a mid-turn send; the renderer consumes it as a marker only while a switch is
  pending (`message-queue.js`). The other `session.info` types seen (`fork`, `file_created`,
  `search_subagent_exploration_guidance`) and `session.warning` are not shown: which of them ACP showed is not
  known (backlog).
- **Mid-turn send.** A `prompt()` while a prompt of the backend is *running* (not merely in flight):
  `session.send({ prompt, mode: "enqueue" })`, then, only if the first prompt is still running and the new one
  still waiting when `send()` has answered, `session.rpc.interruptMainTurn({ flushQueued: true })`.
  - `interrupted: true`: the runtime sends `abort { user_abort }`, the cancellation line and the second prompt's
    `user.message`; the first prompt settles `"cancelled"` (section 3.5).
  - `interrupted: false` (the turn ended in between): no line; the first prompt settles by its own idle or by the
    second prompt's `user.message`, whichever the runtime sends.
  - Either way the second prompt settles at the end of its own turn.
  - The check and the interrupt run inside the send chain, when the send goes out: an interrupt cannot overlap
    the `send()` of the prompt after it.
  - A `prompt()` while the backend has no running prompt (the session is idle, or busy with a turn the app did not
    start, or an earlier prompt is still waiting) is a plain `send()`: nothing is interrupted.
  - A narrow race stays: when the first turn ends between the check and the runtime's handling of the interrupt,
    the interrupt hits the second prompt's own turn, which is then shown as cancelled (backlog).
- The parity backend sends every prompt with `mode: "enqueue"` or none: never `immediate`, never
  `queue.sendNow`, unless the owner's option below is on.
- **Copilot's own queue (steering), the owner's option (task 4.7, 2026-12-04).** Settings → Sessions, "Send
  messages during a turn to Copilot at once (steering)", stored as `steerMidTurn`, off by default (a settings file
  without the key keeps it off; `settings:set` saves it off unless the form says on). With it off nothing changes.
  With it on, on the SDK path (`settings:get` answers `steerAvailable` from the backend), a message the owner types
  in the window while a prompt of that view runs goes to Copilot at once instead of the window's queue
  (`message-queue.js` `canSteer`):
  - The window shows it as the owner's message at once, with the line "sent during the turn" under it; it joins the
    view's chain of prompts (one turn), interrupts nothing, has no switch point, takes neither the turn's relay
    delivery nor a reply-fallback chain of its own. The app's queue, the hold of "My messages while busy" and the
    edit/reorder/delete of queued items are not used for it.
  - With the queue option on too: while a steering prompt of the view's chain is pending, nothing of the app's
    queue goes out mid-turn (`chain.midTurnBlocked()`); it goes when the turn has ended. The interrupt of a mid-turn
    send would end the turn with the steering message in it, or (on the double) run a waiting one as a turn of its
    own before the queue's item (review of 4.7).
  - Main passes `{ steer: true }` to `prompt()` only for `source: "app"`, never for a slash command, and only on a
    handle with `capabilities.steering`.
  - The backend sends it, in the send chain as any prompt, with `mode: "immediate"` when a prompt of the backend is
    running at the time its `send()` goes out, and as a plain send otherwise; it never calls `interruptMainTurn`
    for it. Copilot takes it into the running turn at the turn's next model call (`delivery: "steering"`, fixture
    `steering-immediate`, a turn with tool calls **[run]**): it joins the running prompt and settles with it
    (section 3.5). A turn that makes no more model call (text only) leaves it waiting: it runs right after that
    turn as a turn of its own, ahead of the queue (`delivery: "queued"`, fixture `queue` **[run]**): the running
    prompt settles at its `user.message`, it settles at its own turn's end. Attachments go with it: the types
    allow them with `immediate` **[types]**; no run sent one.
  - Not steered, handled as before (the app's queue, the hold, or today's "Wait until Copilot finishes this turn."):
    slash commands (`/agent` and `/rename` included), relay deliveries and the relay page's messages, the keeper's
    turns (main's `whenIdle` holds a typed prompt until a ping ends), a turn the app did not start (the window is
    not prompting then: the message is a plain prompt that Copilot queues), a message typed during an edit, a
    fork/delete, a mid-turn send of the app's queue waiting for its switch point, or after the owner's Stop. Nor
    while a slash command of the view runs (`chain.steerBlocked()`): the backend runs no prompt then, so the
    message would be a turn of its own, and the window's count of stored messages around a command that stores none
    (`/compact`, `/context`) would take it for the command's (re-review of 4.7).
  - Stop is the same `cancel()`: `queue.clear()` then `abort()`. A steering prompt still waiting in Copilot's queue
    settles `"cancelled"` at the clear; the running one and every prompt that joined it settle `"cancelled"` by the
    abort. The window shows one "Stopped." for the chain and marks the bubble "sent during the turn · stopped with
    the turn" (not for one an interruption cancelled). When the steering prompt settled `"cancelled"` before
    Copilot took it (`sdk-turns` token `ran` false), the bubble says "sent during the turn · still waiting when the
    turn was stopped", and the handle sends a hedged `notice`: Copilot may not have read the message, it was still
    waiting when the turn was stopped. Hedged because whether `queue.clear()` takes steering messages at all was not
    run (the types say "all pending queued items"); the double assumes it does.
  - The prompts of one run reject with the turn's one error; in a chain with a steering prompt the window shows it
    once (`chain.failed(record, text).showError`).
  - Not measured (no paid turn was spent on it): steering on the real runtime through the app, what the model sees
    of a steering message, a Stop with a message in Copilot's steering lane, an image sent with `immediate`
    (backlog `2026-12-04-sdk-native-queue-deferred.md`).
- **A message Copilot never took is no turn (review of 4.7).** For every prompt, not only a steering one: when it
  settles `"cancelled"` and its message never reached Copilot (still in the send chain at the Stop, a waiting
  steering message or a 3.30 mid-turn send that the clear took, a send the Stop cut off), the handle calls
  `onUnread`, and `sessions:prompt` answers `"unread"` instead of `"cancelled"`. The window counts it as cancelled
  and takes its bubble out of the turn count (`dropTurn`, after `view-cut.js` `ViewCut.dropTurn`: the later bubbles'
  ordinals move down by one, the output after it becomes the turn before's reply when that turn has none yet, and the
  view counts on from the latest turn left with its reply mark): the history has no `user.message` for it, and a cut
  matches the bubble's text by inclusion at its ordinal (`history-cut.mjs` `userIndex`), so a kept ordinal could cut
  the wrong message (a short "ok" against a later "ok then run the tests"). Should the runtime still run such a
  message later, its `user.message` is another client's turn and the window shows it as a new bubble with its own
  ordinal.

### 4.3 Slash commands (task 3.9a)

A prompt whose text is `/compact` goes to the model as plain text **[run]**, so a command has its own path.

- Main decides, in `sessions:prompt`: for the sources `app` and `human` (what the owner typed) and only then,
  when the text matches `/<name>` or `/<name> <input>` and `<name>` is a name or alias of the session's command
  list (main keeps the names and aliases of the session's last `available_commands_update`), it calls
  `handle.command(name, input)`. Everything else goes to `prompt()`. A message from the relay or
  the keeper never runs a command **[owner]**: a session must not be able to make another one run `/compact` or
  `/rename`. Relay messages start with a `[from …]` line today, so nothing that works now stops working.
- `command()` calls `session.rpc.commands.invoke({ name, input })` and maps the result:

  | Result `kind` | Effect |
  |---|---|
  | `agent-prompt { prompt, displayPrompt, mode?, notice? }` (a skill **[run]**) | `session.send({ prompt, displayPrompt, agentMode: mode })`, waited for like a prompt; the result of the turn is the command's result; a `notice` in the answer is emitted as a `notice` **[types]** |
  | `add-timeline-entry { entry }` **[types]** | one `agent_message_chunk` with `entry.text`; resolves `"end_turn"` |
  | `text { text, preserveAnsi? }` (`/usage`, `/session`, `/cwd`, `/context` **[run]**) | one `agent_message_chunk` with the text (terminal colour codes removed); resolves `"end_turn"` |
  | `completed { message? }` (`/model` without input **[run]**) | the message as a chunk when present, else a `notice` "/<name>: done."; resolves `"end_turn"` |
  | any other kind (`select-subcommand`, `show-dialog`, `set-model`, …) | a `notice`: "/<name> needs Copilot's own terminal interface."; resolves `"end_turn"` |

- The renderer keeps its own commands: `/agent` (when the session has agents) and `/rename <name>`, which goes to
  `rename()`. `/rename` without a name is not the renderer's: it reaches `commands.invoke` like any other command
  and is shown by the table above. `/model` is not one of them: it reaches `commands.invoke`, which answers `completed` and shows
  nothing **[run]** (Copilot's picker is a terminal dialog). The header's Model select is the way to switch.
- The list **[run]**: 34 built-in commands (`kind: "builtin"`) and one entry per skill (`kind: "skill"`, `source:
  "project"`, `input.hint`); each has `name`, `description`, `allowDuringAgentExecution`. A prompt file
  (`.github/prompts/*.prompt.md`) is not a command: invoking its name fails with "Unknown slash command".
- The renderer's rule for a command that leaves no user message (it removes the bubble) keeps working: a command
  that is not an `agent-prompt` records no `user.message`.
- After an `agent-prompt` the stored `user.message.content` is the `displayPrompt`, which is the text the user
  typed (`/probe-greet hello there`) **[run]**; the expanded prompt is not in the message, and a `skill.invoked`
  event is stored before it. So the bubble, the replay and a cut at such a message (section 7) all see the same
  text. A command of the company (with its own `mode`) is **[company]**.
- `commands.enqueue` is never used: it answers `queued: true` and nothing happens **[run]**.

### 4.4 Rename, keeper, config (tasks 3.13, 3.14, 3.15)

- `rename(name)`: `session.rpc.name.set({ name })`; the title arrives as `session.title_changed` **[run]**. The SDK
  takes 1 to 100 characters and refuses more with a message; main allows 200 today. The backend cuts a name to 100
  characters and returns the name as set, so a long name is shortened and not refused **[owner]**. No reply line to
  swallow, so main's `renaming` filter went with the ACP backend.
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
    would be one value for all its sessions. `instructionsEnv` went with the ACP backend (task 3.33).
  - `setPrompt(promptText)` writes a **new** folder, calls `session.rpc.options.update({ instructions:
    { directories: [newDir] } })`, removes the old folder and answers `{ applied: true }` **[run]**: no reopen. A
    new folder, not the same one rewritten, because whether the runtime reads a folder again is not known.
- **Command.** A session with another Copilot command lives on another runtime. A command change, and a prompt
  change the open handle could not apply live, restart the session's Copilot in main, and the window keeps its view
  (task 4.7, "setup change without a reload"; the replay into a new view is gone from this path).
  - `sessions:setPrompt` saves both (`saveSetup`), closes the entry (`restartGuards`: refused during a turn, a
    delete, a cut or an open in flight; `historyBusy` while the close runs) and opens the session again at once on
    the command now stored (`reopenInPlace`): `resumeSession` with `inPlace`, the path of the window's
    `sessions:open` with its guards, and with `retry`: the save is the user's restart (section 4.1, the held failure). So a stored session is resumed on the other runtime, and a session before its
    first turn is deleted by the close and created again there with the same id (section 4.6). Nothing is awaited
    between the close and the open.
  - Of that open's replay main passes only the session's state to the window (`STATE_ONLY`: `session_info_update`,
    `config_option_update`, `available_commands_update`, `usage_update`); the turns and the to-do rows (`plan`), which
    the view shows already, stay out of it. main's own reads of the replay (the command names, the title, the
    context figure) still run.
  - The answer is `{ moved: true, configOptions }`. The view keeps its messages, scroll position, to-do rows and
    meter, and its header takes the new handle's options. What belonged to the old connection ends: its permission
    cards are dismissed, its sub-agents settled, and the delegation cards whose requests main dropped at the close
    end ("This request is no longer open."). The reopen and link cards stay: the broker asks them again at the new
    registration, with the ids the view knows. The view tells main's keeper again whether its queue or box holds
    text. A view that was marked dead during the save (its runtime ended) is alive again.
  - When that open fails, the session stays closed and the new setup saved: `{ closed: <reason> }`. The view
    stays, dead, with "Could not resume this session with the new setup: <reason>"; a click on the session in the
    list, or Setup, opens it again and builds the view again from the history, as for any dead view.
  - A session that is not open (a dead view) answers `{ reopen: true }`: the window builds its view again from the
    history and starts it, as before.
  - The dialog's button is "Save", its note "A new prompt applies at once. A new command restarts this session's
    Copilot; the conversation stays." While it saves, the status names a restart only for a new command
    ("Restarting this session's Copilot with the new command…", else "Saving the setup…"); after it, "Session
    prompt changed (no restart needed)." or "Copilot restarted with the new setup. The conversation stays."
  - Not run on a real runtime (backlog `2026-12-04-sdk-setup-in-place-deferred.md`). The context tier's reopen
    (below) still builds the view again.
- **Context tier.**
  - **At create and at resume** the session's stored tier is passed as `inference: { contextTier }`. At create it
    sets the tier at once, also for a session without a model (`session.start` and `model.getCurrent()` then
    carry `contextTier`, and so does the `startup` model change of its first turn **[run]**); at resume it
    replaces the tier the session was left with **[run]**. So the
    app's stored tier is what a session starts with, as `--context` does today, and no `switchTo` is needed for
    it. Without the option a resume keeps the session's own tier **[run]** (V5).
  - **`setContextTier(tier)`** on a live session: `session.rpc.model.switchTo({ modelId: <current>, contextTier:
    tier, requireAvailable: true })`; `{ configOptions }` when applied, `{ refused }` with the message otherwise.
    A tier-only change works both ways and keeps the reasoning effort **[run]**.
  - **Before the model is known** (a new session before its first turn, section 6) `switchTo` cannot be used: it
    needs a `modelId` **[run]**. The session's options take the tier instead (task 4.2):
    `session.rpc.options.update({ inference: { contextTier: tier } })`. On a session without a turn it answers
    `{ success: true }`, and `model.getCurrent()` then reports the tier; no event comes **[run]** (CLI 1.0.119, both
    ways, also through the backend in the live smoke test). So the handle:
    - takes `success: true` as the tier set (`liveTier`), then reads the options again, whose `getCurrent()` says
      what runs: another tier there is `{ refused }`, worded as for a switch that kept another tier; a read that
      fails keeps the tier of the answer;
    - answers `{ refused: "Copilot kept the setting." }` for `success: false`, and `{ refused }` with the message
      when the call throws (a lost connection is told to the lease);
    - names no effort (none is known before the model) and calls no `switchTo`;
    - sends it in the order of the handle's switches (below): it waits for the switches asked for before it (not for
      the catalog, which it does not need), sets `liveTier` as soon as the answer is not `success: false`, and a
      model switch asked for after it waits for that answer and names the tier. A tier asked for without a model
      whose turn comes after a switch that gave the session one is made as a `switchTo` on that model (through the
      catalog).

    So `capabilities.liveContextTier` is always true on the SDK handle and `setContextTier` never answers
    `{ reopen: true }`: main's `liveTierSwitch` always switches an open SDK session live, and the window's line after
    it names no restart (the Context select carries `_meta.liveSwitch`). The stored tier and its rules stay: main
    stores it before the call and puts the old one back on a refusal; a recreate (section 4.6) passes it as the
    create option. Not measured, because it needs a turn: that the first turn then runs on that tier, its `startup`
    model change carrying it as it carries the tier of the create (backlog
    `2026-12-04-sdk-context-live-deferred.md`, A1). The double does so.
  - **Every `switchTo` of the backend names everything the app wants**: the model, the tier, and for an effort
    or a tier change the effort.
    - A switch that names only the model drops the tier to the default, with `contextTier: null` in its event
      **[run]**. An effort-only switch keeps the tier while the session is idle **[run]**, but not always: a
      switch made during a turn is deferred (section 6), and a deferred switch is applied with the state of the
      moment it was **called**. Of two deferred switches, a tier change and then an effort change, the second put
      the old tier back **[run]**.
    - A model change passes `{ modelId, contextTier }`; the runtime carries the effort over to the new model
      **[run]**. When an effort change is still pending and the new model lists that effort, the model change
      names it too: a deferred switch takes the effort of the moment of its call, which is the old one. A model that has no such tier answers by refusing or by a `model_change` without it; `liveTier`
      then shows the truth.
    - An effort change passes `{ modelId, reasoningEffort, contextTier }`, a tier change `{ modelId, contextTier }`
      and the effort when one is known. All three in one call are accepted **[run]**.
    - What a call does not change is taken from the last deferred switch that has not arrived yet (`pending`,
      section 6), else from the live state. The tier is the session's **effective** tier
      (`effectiveTier(override, default)`), not the stored override, which is `null` for a session that follows
      the Settings default; without one, `liveTier`.
  - `switchTo` without `requireAvailable` accepts a model id that does not exist and the next prompt fails
    **[run]**: every `switchTo` passes `requireAvailable: true`.
  - **The session's model catalog comes first** (measured on CLI 1.0.119 with free calls, 2026-12-04). With
    `requireAvailable` a `switchTo` checks the model against the session's own model catalog, and a session has
    none until `session.rpc.model.list({})` resolves it or a turn runs (the types: "`session.model.list` is the
    prerequisite and the signal"). Until then every such `switchTo` answers `{ status: "cancelled", deferred:
    false, modelState: <the state as it is> }` (and `modelId: <the model that runs>` when there is one), with no
    message and no event **[run]**: on a new session, and on a session resumed in a fresh runtime before a turn
    there (named at its create and resumed, with a model and without) **[run]**. `client.listModels()` does not
    resolve it **[run]**. `model.startupAdmission({})` reads it without a fetch: `{ selectedModel?, catalogReady,
    requiresEnablement, claimedEnablement }`, `catalogReady: false` until the list **[run]**. After `model.list`
    (keys `list, modelPriceCategories, quotaSnapshots, resolvedAuthLogin, auto, providers`; about one second on a
    fresh runtime, about 10 ms once the runtime has the account's list; no model request **[run]**)
    `catalogReady` is true and a known model applies, with `contextTier` too **[run]**. Two lists at once both
    answer **[run]**.
    - So before every `switchTo` (the Model and Reasoning Effort selects, the live tier, the resend at the idle,
      the carry to a recreate of section 4.6) the backend makes sure of the catalog, once per handle:
      `startupAdmission`, then `model.list` when it says `catalogReady: false`. Concurrent switches share the one
      call, and a resolved catalog is kept. A list that fails refuses the change with "Copilot could not list the
      models of this session: <its message>" (a lost connection is told) and sends nothing; the next switch tries
      again. A failed `startupAdmission` only leads to the list; a runtime without `model.list` (method not found)
      leaves the switch to answer for itself. A close while it runs rejects the change as closed. It is not done
      at the open: most sessions never switch, and the list is a fetch.
    - The switches of a handle go one at a time, in the order they were asked for, and each is made when its turn
      comes, from the state the answers before it left: a call made at the ask, while another switch waited for the
      catalog, would name the state before that switch and undo it (Model, then Reasoning Effort during the list
      sent the effort with the old model). A change that is no longer valid then (an effort the new model lacks,
      or any effort on a listed model that names none: the Effort select offers none for it) is refused, and
      nothing is sent. A switch never answered rejects at the handle's end with the end's words (closed, or
      Copilot stopped), and so do the switches behind it. The tier of a session without a model (`options.update`,
      above) is one of them, without the catalog wait.
    - The tier a switch names while a live tier switch runs: main stores the new tier before it asks for the live
      switch and puts its old one back only once a refusal returned (`switchTier`, context-tier.mjs), while a switch
      queued behind the tier switch is made as soon as that answer came. So from the tier switch's ask until a
      macrotask after it returned, a switch names the tier the session runs with (`liveTier`) instead of the store
      (`#switchTier`). Without that, Context 1M on a model without it and then Model m-b at once sent m-b with 1M:
      the session ran 1M while main's store said 200k.
    - **A model the catalog does not have** answers `{ status: "cancelled", deferred: false, modelId: <the model
      that runs>, modelState: { modelId: <it> } }`: no error, no message **[run]**. The backend refuses a
      `cancelled` switch with "<model> is not available to this session (Copilot cancelled the switch)." (Copilot's
      message instead when it gives one): `setConfigOption` throws it, so the window says "Could not change Model:
      …" and puts the select back, instead of its own "not changed" line, which blames the context size;
      `setContextTier` answers `{ refused }` with it; the resend at the idle and the carry to a recreate name it in
      their notice. Nothing is carried, and nothing the backend knows changes: the answer's `modelState` names the
      running model only (or nothing), so it is not read as a snapshot (it would drop the effort and set the default
      window); the read after the refusal says what runs.
    - Not measured: a session resumed in a fresh runtime **after** turns (a turn costs a premium request); the
      backend treats it the same way (`startupAdmission` says whether it needs the list).
  - **`liveTier`** is the tier of the session as the runtime last reported it; `null` while nothing reported one.
    - A snapshot reports it by its `contextTier`: `model.getCurrent()`, the `modelState` of an applied
      `switchTo`, the data of `session.start` / `session.resume`. A snapshot without the key, or with `null`,
      means `default` **[run]** (after a model-only switch and after a resume of a session on the default tier
      the key is absent and the window is the default one).
    - A root `session.model_change` reports it only when it has the key (`null` there means `default`). A change
      that leaves the tier alone, such as an effort change on an idle session, has no key **[run]** and changes
      nothing.
    - The `modelState` of a deferred result is the state before the switch **[run]** and is not read.
  - **The `tier` event** (Copilot changed the tier by itself; main stores it, as `followNativeTier` does today)
    is emitted only for a root `session.model_change` whose `contextTier` is `default` or `long_context`, whose
    `previousModel` equals `newModel`, whose `source` is neither `"sdk"` (a `switchTo` of the app **[run]**) nor
    `"startup"`, and whose tier differs from the session's effective tier. A change of the model, an event
    without the key and a `null` never touch the stored tier: `tiers.set(id, null)` would delete the user's
    choice. A deferred switch of the app arrives with `source: "sdk"` too **[run]**. The sources `plan_mode` and
    `agent` follow the app's own `mode.set` and `agent.select`; a tier they bring counts as Copilot's own change
    and is stored, which is a known limit of the rule.
  - A tier that could not be applied (the model has none) gives a `notice` with the reason; the session goes on
    with the tier it has.
- **A model switch the conversation does not fit** (task 4.1, B13, V10). Measured on the company PC on 2026-11-30
  (CLI 1.0.117, the probe's `model-overflow`; the report stays on that machine, no fixture in the repo): a
  `switchTo` to a model whose window is smaller than the conversation (136k tokens into a 128k model) answers
  `{ status: "confirmation_required", confirmation: { targetModelDisplayName, currentTokens, targetLimit,
  longContextLimit? } }` and switches nothing **[run]**. It is answered by the same `switchTo` with
  `compactionDecision`, which takes exactly `"compact"` and `"cancel"` (the values the CLI's own model picker sends)
  **[run]**: `"compact"` compacted 135k down to 22k tokens, then switched, and the next turn worked; `"cancel"`
  leaves the model **[run]**. A long context window is no decision: the CLI's picker sends `"cancel"`, then the
  switch again with `contextTier: "long_context"` and no decision; that path was not run (the target offered no
  long window). ACP in the same case kept the old model with no error (the silent failure of B13). A resumed copy
  with no turn since its load switched without asking **[run, FAIL]** (backlog).
  - **The question.** `setConfigOption("model", …, { confirm: true })` (main passes it for the window's select;
    `capabilities.modelConfirmation`) answers `{ configOptions, confirm }`: the options as they are (the Model select
    shows the model that runs) and the question `{ id, modelId, name, currentTokens, targetLimit, longContextLimit
    }`, kept open by the handle. `longContextLimit` is the offer of the target's long window: the types say Copilot
    sends it only when that tier fits the conversation and policy permits it; the model list names no tiers, so it
    is the only source, and one below the conversation's size is no offer. Without `confirm` (the carry to a
    recreate, a delegated child's sets: nobody to ask; neither has a conversation that could overflow) the question
    is answered `"cancel"` and the set throws "Copilot did not switch to <name>: the conversation (<n> tokens) is
    larger than its context window (<n>)." The answer's `modelState`, if any, is not read as a snapshot.
  - **The answer**, `confirmModelSwitch(id, decision)`, goes through the handle's switches (`#switch`) in the order
    asked for, from the state the switches before it left (`decisionCall`, sdk-config.mjs): `"cancel"` sends
    `{ modelId, compactionDecision: "cancel", requireAvailable }`; `"compact"` the switch as a select makes it (the
    tier, a queued effort) with `compactionDecision: "compact"`; `"long_context"` (only when offered) the `"cancel"`
    and then the switch with `contextTier: "long_context"` and no decision, asked back to back. Copilot may answer
    the compaction with a new question (`{ confirm }`: the window shows it again), cancel it (`{ refused }` with its
    words, else "Copilot cancelled the switch to <name>."), or apply it (`{ applied, compacted: { before, after } }`,
    the figures of the root `session.compaction_complete` with trigger `model_switch`). An applied answer is carried
    to a recreate as any select is. A switch or a tier switch asked for while a question is open answers it
    `"cancel"` first; `close()` answers it `"cancel"` on the connection before the disconnect, without waiting; after
    the runtime's end there is nobody to answer. A question id that is not open answers `null`. While a question is
    open (`modelQuestion`, a copy) main counts the session as waiting for the user (`waitsForUser`: the keeper pings
    and compacts nothing, broker:status counts it working), a cut is refused ("Answer the question about the switch
    to <name> first."), and a window that opens the session again (it has no live view, so the dialog went with the
    old one: a reload) gets it answered `"cancel"` (`resumeSession`'s `alreadyOpen`); so does a question whose set
    comes back after the window started a new page load (`sessions:setConfig` compares main's count of the page
    loads, `windowLoad`): the new page's open may have come before the question was asked.
  - **The compaction takes a while and is a model call.** While its switch is unanswered (`#compacting`) the handle
    is `busy`, a cut, a model, effort or tier switch and a command are refused ("Wait until Copilot finishes
    compacting the conversation.": a switch would wait in the handle's switches for as long as the compaction takes,
    and a `/compact` goes out at once, outside the send chain, as a second model call; main's own refusals of a
    restart, a rename, an MCP reload or a cut say the same, from the handle's `compacting`: `busyText`), and a
    prompt sent meanwhile (a steered one too) waits in the send chain until Copilot answered the switch: what the
    runtime does with a message sent during a compaction for a switch was not run. Main counts the call as a prompt (`beginPrompt`, as the keeper's own
    compaction), so the window and main's refusals see the session working. **Stop** ends the wait at once
    (`{ stopped }`), not the compaction: an `abort()` does not stop `history.compact` **[run, live turns run 2]**, and
    nothing says it stops a compaction for a switch either, so the handle does not pretend it does. It stays `busy`,
    the prompt waits (a Stop cancels a prompt that waited, as any queued one), and the switch's outcome, when it
    comes, is a `notice` (a question Copilot asks then is answered `"cancel"`, nobody sees it; only that question:
    one the window asked meanwhile stays open). A close or the
    runtime's end rejects the wait with the end's words (a connection lost before the exit is seen answers
    `{ refused }` with its words, as a live tier switch does). The wait settles once.
  - **The long context window** follows the live tier switch: main stores `long_context` for the session before it
    asks and puts the old tier back unless the answer is `applied` (`longContextSwitch`, context-tier.mjs), so the
    Context select follows it; while the switch runs and until a macrotask after, a switch asked after it names the
    tier the session runs with (`#tierAsked`, as for `setContextTier`). A switch Copilot applied with another tier
    (`#tierKept`) is applied, with `tierKept` and the notice that says which tier runs: the model is carried, main
    puts its stored tier back, the window says "Model: <name>.". Otherwise the handle learns the tier (`#knownTier`).
  - Effort, tier and mode switches answered `confirmation_required` keep their notice "… was not changed: Copilot
    asks for a confirmation that this window cannot show yet." (never seen; backlog).

### 4.6 Close, exit, quit (task 3.16)

- `close()`: `session.disconnect()`, the prompt folder is removed, the lease is released. A session before its
  first turn is deleted between the disconnect and the release (below).
- **A disconnect ends the session id on the client**, not only the SDK session object that sends it: the runtime
  holds one session per id and connection. After two resumes of one session on one client and the first one's
  disconnect, the second one's calls fail "Session not found for sessionId: <id>"; a disconnect that comes while
  another resume of the id on that client is under way cancels it (code -32800, "session.resume was cancelled")
  **[run]** (CLI 1.0.119; the first pinned by the live smoke test). Two holders of one session on one runtime come
  from a close the window sends while the view's open still waits for Copilot's resume (main has no handle before
  the answer, 4.1), followed by a new open: main counts that close and drops the first open's handle when its answer
  comes instead of attaching it (`closedWhileOpening`, `stopHandle`). So:
  - the `close()` of a handle whose session another handle, or an open of a known id under way (a resume, a
    recreate), holds on the same runtime (the same client) only gives the lease back: no disconnect, no delete of
    a turnless session. A turnless session is still remembered for a recreate: the other holder may be a resume,
    which fails for a session without a turn, and the next open must create it again (the recreate asks
    `storedNow` first). The SDK session object is left as it is; the client hands the id's events to the newer one.
    Otherwise the close disconnects as above;
  - an open of a known id asks Copilot only once a disconnect of that id on its runtime that is still under way has
    ended, within the open's own bound (the start timeout, not the close's `closeWaitMs`): a resume sent while the
    detach is on its way would be cancelled or lose its session; a disconnect that does not end fails the open;
  - a create or resume that answers after its bound is disconnected under the same rule.
  The scripted runtime does the same (a detach ends the id for its connection, a resume of it under way is
  cancelled), so the UI check `reopen-while-resuming` (with a prompt after the reopen) fails without the rule.
- **A session before its first turn** (owner's decision of 2026-12-04). Copilot (CLI 1.0.119) stores a session
  from its first turn on. Before it the session is not listed, also while it is open; `resumeSession` fails with
  "Failed to load session events: Session not found: <id>"; `readPersistedEvents` fails with "Persisted event
  journal is unavailable for session <id>" (the same words for a deleted session and for an id Copilot never had
  **[run]**); and its folder `session-state/<id>` stays after the disconnect until a delete **[run]**. A name at
  create makes Copilot store it at its disconnect (listed after it, not before; the resume works; its persisted
  events answer from then on, not while it is open) **[run]**; a later `name.set` does not **[run]**. Such a
  session would be left behind by every close, and its window could not be opened again.
  - **What counts as stored** (the handle's rule): a session opened by a resume or created with a name; a new one
    from its first root `user.message` on (also of a turn the app did not start; a sub-agent's does not count),
    or from a `send()` the runtime answered, or while a `send()` is still under way (the runtime may take it while
    the handle ends). Everything else is *turnless*. Whether a command (`/compact`, a skill), a model switch or a
    `session.error` without a `user.message` stores a session was not run (backlog).
  - **Maybe stored:** a `send()` that went out and was not answered (Stop gave up on it after its wait, or it
    failed, a lost connection included) may have reached the runtime, which then stores the session although the
    handle never hears of it. Such a session is not turnless: its close does not delete it, neither its close nor
    an end of its runtime remembers it, and its next open is a resume. When Copilot did not store it after all, that
    resume fails as for any id Copilot does not have (the behaviour of live-smoke A1, for this rare case).
  - **Its close deletes it**: after the disconnect, `client.deleteSession(id)` on the handle's own lease, within
    the close's wait (`closeWaitMs`); a delete that fails or does not answer is logged, never thrown; then the lease
    is released. Copilot removes the folder with it **[run]**.
  - **Its open creates it again.** The backend remembers, for this run only, every id it closed turnless (or saw
    end turnless: a runtime exit or a shutdown of type error, which delete nothing; the folder that stays is no
    obstacle **[run]**), with what the handle carried. An open of such an id is `client.createSession({ ...options,
    sessionId })` on the lease of the command the open passes, with the open's options (tier, prompt, relay) and
    no `name` (a name at create would make Copilot store it). A create with a given id works for a deleted id, over
    a kept folder and for an id that is open on the same client **[run]**. It waits for the close's delete first,
    within the start timeout: a delete that lands after the create would remove the new session. Then it asks
    Copilot whether it stores the session after all (a message the runtime took although the handle never heard
    of it): `client.rpc.sessions.readPersistedEvents({ sessionId, max: 1 })` on the open's lease, within the same
    bound. An answer means stored: the id is forgotten and the session is resumed as any other. A failure with
    exactly the measured words for that id ("Persisted event journal is unavailable for session <id>") means
    nothing stored: the create goes on. Any other failure (other words, a lost connection, no answer) fails the
    open with "Copilot did not say whether it has kept this session, so it was not opened: <reason>", creates
    nothing and keeps the id remembered. Its `start()` replays nothing and sets again what the handle carried: the
    selects the app set and Copilot applied (mode, model, effort, agent, permissions), in the order of their last
    change, through `setConfigOption`; then the name through `name.set`. A select Copilot refuses then is a
    `notice`. The window keeps its id and its view; main's stores, keyed by the id, need no change. The new handle
    is turnless again, so its close deletes it again. A create that fails leaves the id remembered for the next
    open; `delete()` forgets it.
  - **Only ids the backend closed itself, and only when Copilot has nothing of them.** A create with the id of a
    stored session replaces its history (its stored events after it were `session.start`, `session.shutdown`,
    `session.resume`, the name kept) **[run]**, so an id that is not remembered is always resumed, a remembered one
    is created again only after the check above, and a resume Copilot refuses stays a failure: a turnless session
    of an earlier run (one whose delete did not land) cannot be opened.
  - **A delegated child discarded before its task.** main's `createChild` names a child at its create, so Copilot
    stores it. A child it discards before the task prompt (the card's agent or model refused, the relay not
    registered in time, a setup error) normally has had no turn, so main deletes it after closing it, folder
    included (owner's decision of 2026-12-04): `closeEntry(id)`, then `backend.delete(id, { command })` on the
    child's own command's runtime, only for the entry `createChild` made (a restart during the registration wait
    opened the session again under the same id as a resume, which is closed but never deleted, nor is a session
    still opening),
    within 10 s; a failure or no answer is logged, never thrown. Only when the handle's `hadTurn` is `false`, read
    after the close: the user may have typed into the child's view during the relay registration wait, and that
    work stays. `hadTurn` (SDK handle only) is the facts of the stored rule without the name at the create: a root
    `user.message`, a `send()` answered, under way or not answered (maybe stored), a resume. ACP's handle has no
    such field, so an ACP child is never deleted here (kept, as before). Main's own rows of the child stay, as at
    any close.
  - Main keeps its own stores at a turnless close (tier, prompt, command, records): the reopen reads them, and
    none of them shows a session by itself (the sidebar lists Copilot's sessions and the open views). A turnless
    session that is closed and not opened again leaves its rows until main's own clean-up (backlog).
  - The broker's own sessions (`src/sdk-agent.mjs`) keep the old behaviour: they do not use this backend.
- A disconnect during a turn ends the turn at once, although the runtime stays up: `assistant.turn_end` and
  `session.shutdown` are stored within milliseconds, the text streamed so far is not stored (as after a Stop) and
  no `abort` is **[run]**. So `close()` needs no `abort()` first, and a session closed during a turn reopens
  without that turn's answer.
- A killed runtime produces no event on its sessions and no lifecycle event **[run]**. The lease reports the
  process exit; the backend then rejects the prompts in flight and emits `exit { code, signal, stderr }` on every
  handle of that runtime. A call that fails with a lost connection while the process still lives is treated the
  same way after the lease confirms the client is unusable.
- `session.shutdown { shutdownType: "error" }` on a live session emits `exit` with `errorReason` as `stderr`
  **[types]**; the backend disconnects the session and releases its lease.
- A session whose runtime ended while its create or resume was still in flight is not handed out: the call
  fails with the end's text.
- Quit: `stopAll()`. A turnless handle is closed, and so deleted, as by `close()`; every other handle is dropped
  without a disconnect (prompts in flight reject, prompt folders go). The runtimes stop when those closes, and the
  closes main started just before (its `killAll()` closes its handles first), have ended, or after `closeWaitMs`.
  Main stops its own runtimes after the backend's `stopAll()`, and `will-quit` waits for both. A turnless session
  whose delete did not land before the stop keeps its folder, and the next run cannot open it (backlog).

---

## 5. Permissions (tasks 3.11, 4.6)

A session without a permission handler gets no request at all: the tool call fails at once **[run]**. So every
session registers a handler, and the handler always answers `{ kind: "no-result" }`: the decision is made from the
`permission.requested` event and sent with `session.rpc.permissions.handlePendingPermissionRequest({ requestId,
result })`. One path for every request, an answer may come minutes later **[run]**, and `pendingRequests()` can
rebuild the cards if that is ever needed. The one exception: a request that comes before the create, resume or
recreate answered is refused by the handler (`reject`), and `start()` shows a notice instead of a card
(`2026-12-07-early-permission-requests-design.md`).

`backend/sdk-permissions.mjs` is pure: `decide(event, context)` returns `{ answer: null }` (nothing to do) or
`{ card, approval, relay }`, and `resultFor(decided, optionId, feedback)` returns the decision. `context` is `{ relay, start }`: `relay`
says that the session has the app's relay server (without it no card is marked), `start` is what the backend
knows about the tool call from its `tool.execution_start` (owner, MCP source), the translator's
`start(toolCallId)`; the start event always comes first **[run]**. The handle's `permission` event is `{ reqId, toolCall, options, relay }`.

**Decided without showing a card**, in this order:

1. `resolvedByHook` is set: nothing to do.
2. (in main, not in the backend) A keeper turn is running: main answers the card's request with `reject_once`
   through `answerPermission` and stops the keeper turn, as it does today. Only main knows which prompt is the
   keeper's, so the backend emits the `permission` event and main decides before it reaches the window.
3. (classified by the backend, applied by main) The request is the relay's: `kind: "mcp"` with `serverName: "relay"`, `isRelayTool(toolName)` holds
   (`toolName` is `relay-<tool>` **[run]**), `managedApprovalRequired` is not set, **and the tool call's
   `mcpConfigSource` is the one the app's own server gets** (`"user"` for a server passed in the session options
   **[run]**), and the start event is this request's (its `mcpServerName` and tool are the request's). The backend
   marks such a card `relay: true`; main, after rule 2 and when the relay is on, answers it `allow_once` without
   showing it, and tells the keeper about the activity first, as today. With config discovery on, a repository can declare an MCP server of its
   own named `relay`; the source check keeps such a server from being approved by the app. Which of two servers
   with one name the runtime keeps is not known (section 9, open). The title map main keeps today (`toolTitles`)
   is not needed, and main's rule on a card's title (`isRelayTool(title)`) must not approve anything on this
   path: a repository's own server named `relay` gets the same title. Main approves a card only by `relay: true`;
   the title rule served the ACP backend, whose cards had no such field, and went with it (task 3.33).
   - The approval is not made inside the backend, because rule 2 has to come first: a relay tool called during a
     keeper turn is refused today and stays refused.
   - `"user"` is also the source of a server in the user's own global MCP configuration; a server named `relay`
     there passes the rule. That is the user's own doing and is accepted.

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
| any other | `intention ?? kind`; the tool's name for `custom-tool` and `hook`, the subject or fact for `memory` | `other` | none | the request without ids, sanitized to JSON |

`toolCall.toolCallId` is the request's `toolCallId`. The card's owner is the owner of that tool call (the envelope
`agentId` of its `tool.execution_start`); `permission.requested.ownerAgentId` is something else (a remote agent)
and is not used. The changes tracker reads `kind` and `locations` of a `write` card as its starting point, as
today.

| Option | `optionId` | `kind` | Shown when | Decision |
|---|---|---|---|---|
| Allow once | `allow_once` | `allow_once` | always | `{ kind: "approve-once" }` |
| Allow for this session | `allow_session` | `allow_always` | `shell` and `write` with `canOfferSessionApproval`; `read`; `mcp`; each only when the request's `promptRequest` is a tool prompt (`commands`, `write`, `read`, `mcp`) | `{ kind: "approve-for-session", approval }` |
| Deny | `reject_once` | `reject_once` | always | `{ kind: "reject" }` |

`approval` is built from the request: `shell` → `{ kind: "commands", commandIdentifiers }` with the identifiers of
`promptRequest.commandIdentifiers` (what the runtime says the approval covers **[types]**), else of
`commands[].identifier` **[run]**; `write` → `{ kind: "write" }`, `read` → `{ kind: "read" }`, `mcp` → `{ kind: "mcp", serverName,
toolName: <the tool's bare name> }` **[types]**: these three need a turn, so the live smoke test (3.32, no model
request) cannot check them; the opt-in live turns test the owner agreed to (2026-12-04) or a probe run checks them,
and task 3.11 is done only then. A request with `managedApprovalRequired` offers no session option. Nor does a
request whose prompt is a `path` or `url` prompt: the types give a session approval no `approval` for those, and
a `{ kind: "read" }` sent for one path outside the workspace could allow every read (V25). The prompt's own
`canOfferSessionApproval: false` wins over the request's flag, and a shell approval that would name no command is
not offered.

**A read approval covers every read (measured 2026-12-04, live turns run 2).** Copilot asks for a read outside the
working folder with a `read` tool prompt, not a `path` prompt, and offers the session option on it; once a
`{ kind: "read" }` approval is given (here for a file in the folder), a later read outside the folder asks nothing
and runs. So the option on a read card says what it does: "Allow all file reads this session" (`SESSION_NAME` in
`sdk-permissions.mjs`; the owner's choice, 2026-12-04, over dropping the option for reads). The write and MCP
cards keep "Allow for this session"; whether a write approval also covers writes outside the folder was not
measured (backlog `2026-12-04-sdk-live-turns-deferred.md` A7).

`answerPermission(reqId, null)` (the card was dismissed: a mid-turn switch, a dead session) answers `{ kind:
"reject" }` unless the request is already settled **[owner]**. Today's answer is ACP's "cancelled". The SDK has a
decision of that name and takes it from a client, but it does not end anything: the tool call fails with
"Permission denied and could not request permission from user … no one could answer" and the model goes on
**[run]**. That is the text of `user-not-available`, which is not what happened, so `reject` stays. `permission.completed` for a request with a card removes the entry; a late answer is harmless (`success:
false`) **[run]**.

**Reject with feedback (task 4.6).** The SDK's reject takes a text for the model: `{ kind: "reject", feedback? }`,
"Optional feedback explaining the rejection" (`PermissionDecisionReject`, rpc.d.ts); the runtime's
`permission.completed` then says `{ kind: "denied-interactively-by-user", feedback? }` **[types]**.

- The card: after the backend's options, a "Deny with feedback…" button, shown when the card has an option of kind
  `reject_once` (`ToolCalls.rejectWithFeedback` in `renderer/tool-calls.js`). It turns the row of choices into a
  one-line text field (at most 1000 characters) with Deny and Back: Enter sends, Escape goes back to the choices
  (the button gets the focus again). The other choices are unchanged; the answered card says
  "→ Deny with feedback: <text>", or "→ Deny" for a blank text. Every label takes the reject option's own name
  ("Deny" on an SDK card), so the card says one word for the one decision.
- The answer: the window sends the reject option with the text as a fourth argument of `permission:answer`; main
  hands it to `answerPermission(reqId, optionId, feedback)` as it came. `resultFor` puts it on the reject only,
  trimmed and cut at `FEEDBACK_MAX` (1000) code points, as many as the field takes: a blank or missing text, or one
  that is not a string, is a plain `{ kind: "reject" }`. Every other answer
  carries none: an approval, a dismissal (`null`), main's keeper refusal and its relay approval (main passes no
  text on those).
- The card's payload stays `{ reqId, toolCall, options }`: no new field. The window offers the choice on every card
  with a `reject_once` option, which on this build is every SDK card. The ACP backend (not wired since Phase 3,
  deleted in task 3.33) ignored the text: its reject stayed plain.
- The broker's own sessions (`src/sdk-agent.mjs`) keep a plain reject: they call `resultFor` with two arguments, and
  the page's `POST /api/permission { agent, reqId, optionId }` has no text. The app's sessions have no remote path
  that answers a permission (a relay tool of the app's own server is approved by main, never by the broker).
- What the model does with the text is not measured: it needs a paid turn (backlog
  `2026-12-04-sdk-reject-feedback-deferred.md`). The double records every answer it gets (`answers` in its
  `scripted-runtime.json`), so a UI check can read the text the runtime got.

### 5.1 Questions from the agent (task 4.4)

No run had a question: everything below is from the SDK's types and code **[types]**, and checked on the double.

**The request.** With `interaction.onUserInputRequest` in the session options, the SDK sends
`interaction: { requestUserInput: true }` at create and resume, and the runtime offers the model its tool that asks
the user. When the model calls it, the runtime sends the client the JSON-RPC request `userInput.request { sessionId,
requestId, question, choices?, allowFreeform? }`; the SDK checks it and calls the handler with `{ question, choices,
allowFreeform, requestId }` (`allowFreeform` defaults to true) and `{ sessionId }`. The handler's answer
`{ answer, wasFreeform }` is the request's result. The runtime also sends `user_input.requested { requestId,
question, choices?, allowFreeform?, toolCallId? }` and `user_input.completed { requestId, answer?, wasFreeform? }`,
both ephemeral. The SDK passes no cancellation to the handler. `ui.handlePendingUserInput` (an answer by RPC, as for
permissions) exists, but the handler path is the one the SDK documents, so the backend uses it.

**The handle** (`backend/sdk-questions.mjs` is the pure part):

- The handler (`_userInput`) keeps the question open and emits `question { reqId, question, choices, allowFreeform,
  toolCall }`, held like an event until `start()` has run. `reqId` is the request's `requestId` (a new id when it
  has none or it is in use). `choices` are the texts that are not blank, each once; `allowFreeform` is true also
  when there are no choices (nothing else could answer). `toolCall` is `{ toolCallId, _meta? }`: the tool call and
  its owner from the question's `user_input.requested`, when that event came before the request (which names
  neither), also when both came while the events were held (before `start()`, during an open's replay: the held
  event gives them to the held card, task 4.5's fix round); else `{ toolCallId: null }`. The window treats the card
  like a permission card of that tool call.
- `answerQuestion(reqId, answer)` sends `{ answer, wasFreeform: false }` for one of the card's choices, or
  `{ answer, wasFreeform: true }` for words that are not blank (also where the card offered no text box: the
  keeper's refusal is words). `null` cancels.
- **The cancel answer** is `{ answer: "", wasFreeform: false }`: the legacy answer type has no cancel, and the
  human-response record of the types says the answer is "empty when the person dismissed the question". What the
  model is told then was not measured.
- **Stop**: every open question is no longer open at once, its card goes (`questionDone { reqId, reason:
  "cancelled" }`), and its cancel answer waits for the Stop's abort and goes with it, not before the `queue.clear`
  round trip, so the model does not go on with an answer before the abort comes. On the wire the abort comes first
  (the SDK writes its request when `abort()` is called, a handler's reply microtasks later). A question that
  arrives while the Stop's gate is shut gets no card and the same answer.
- **Copilot's end**: `user_input.completed` for a question still open (another client answered it, the runtime
  ended it) settles it with the cancel answer (the runtime has its answer already) and emits `questionDone { reqId,
  reason: "ended" }`.
- **Close and the runtime's end** answer every open question with the cancel answer; a question after them gets it
  at once. No `questionDone`: the view goes with the session.
- `pendingQuestions` counts the open questions; main's keeper "busy" facts read it, as `pendingPermissions`.

**Main**: the `question` event goes through `routeQuestion` (`permission-route.mjs`). In a keeper turn the question is
answered at once with fixed words (`KEEPER_QUESTION_ANSWER`, `wasFreeform: true`: nobody is there, end the turn),
no card and no notification, and the keeper turn is stopped, as for a permission request. Otherwise the keeper
hears the activity, a delegated session's question notifies when the window is not focused, and the window gets
`session:question`. `question:answer` (the preload's `answerQuestion`) calls `answerQuestion`; an ACP handle has
none and answers false. `questionDone` becomes `session:questionDone`.

**The window** (`renderer/question-card.js` is the pure part): a card "Copilot asks: <question>" with a button per
choice and, when it takes words, a text box with Send (Enter sends; Send is off while the box is blank). The question
is plain text. It shares the permission card's machinery (`_dismiss`, the tool call's group shows it is waiting, the
Communication panel's corner names "a question of the agent"): a Stop or the end of the turn takes it away and
cancels the question, a mid-turn switch does for a main agent's question, a dead session does. `session:questionDone`
takes it away with "→ cancelled" or "→ no longer asked". An answered card shows "→ <answer>". The card takes the
focus when it opens in the session shown and the composer is empty and has the focus or nothing has (an answer
typed in the composer would wait in the queue): its text box, else the card itself (`tabindex="-1"`), never a
choice a stray Space or Enter would press; a log scrolled up is not scrolled (`preventScroll` unless it follows).
Esc in an answer box with words clears them; else Esc on the card stops, as in the composer. While a main agent's
question card is open nothing queued goes out mid-turn (`MessageQueue.canDeliverMidTurn` reads `asking`): its
interrupt must not run while Copilot waits for the answer. A subagent's card kept from an earlier turn does not
count.

**Not built**: the cards are not sent again when the window reloads or opens an open session again (nor are
permission cards: main resends only reopen and link cards); no Skip button (the Stop is the way out);
`decisionContext` is not sent. The backlog `2026-12-04-sdk-user-input-deferred.md` lists these and what a paid run
has to measure.

### 5.2 Plan-mode exit requests (task 4.5)

Plan mode is in the Mode select on the SDK path (`interactive` "Agent", `plan` "Plan", `autopilot` "Autopilot",
section 6), and a session set to it plans: no edits, a plan file and to-do rows **[run]** (fixture `plan-mode`). It
leaves plan mode when the model calls `exit_plan_mode` and the user approves. Without a handler the model is never
offered that tool **[run]** (section 4.1), so before this task a session in plan mode stayed there until the user
changed the select. One run had a request, answered with a refusal and feedback **[run]**; no run approved one.

**The request.** With `interaction.onExitPlanModeRequest` in the session options the SDK sends
`interaction.requestExitPlanMode: true` at create and resume. When the model calls `exit_plan_mode` (a tool call of
kind `other`, titled "Plan ready for review" **[run]**) the runtime sends `exit_plan_mode.requested { requestId,
summary, planContent, actions, recommendedAction, toolCallId, model? }` (ephemeral; `toolCallId` is not in the types
but was in the run **[run]**) and the JSON-RPC request `exitPlanMode.request { sessionId, requestId, summary,
planContent, actions, recommendedAction }`; the SDK checks it and calls the handler with `{ summary, planContent,
actions, recommendedAction, requestId }` (client.js `handleExitPlanModeRequest`). In the run `actions` was
`["autopilot", "interactive", "exit_only"]` and `recommendedAction` `interactive`; the types add `autopilot_fleet`
**[types]**. The handler's answer is `ExitPlanModeResult { approved, selectedAction?, feedback? }`. Then the runtime
sends `exit_plan_mode.completed { requestId, approved?, selectedAction?, feedback? }` (ephemeral) and completes the
tool; for a refusal with feedback the result was "Plan not approved. User feedback:\n\n<feedback>\n\nPlease update the
plan based on this feedback and try again." **[run]**, and the session stayed in plan mode **[run]**. A session
without the handler that still got a request would be approved by the SDK itself (`{ approved: true }`, session.js).
`ui.handlePendingExitPlanMode` (an answer by RPC, with `autoApproveEdits`) exists; the handler path is the one the
SDK documents and the one 5.1 uses, so the backend uses it.

**The handle** (`backend/sdk-plan-exit.mjs` is the pure part) uses the questions' machinery of section 5.1: one map
of what the agent asks (`#asks`, by kind, `ASKS` in `sdk-backend.mjs`), one hold until `start()`, one Stop path.

- The handler (`_exitPlanMode`) keeps the request open and emits `planExit { reqId, summary, planContent, actions,
  recommendedAction, toolCall }`. `reqId` is the request's `requestId` (a new id `plan-exit-<uuid>` when it has none
  or it is in use). `actions` are the texts that are not blank, each once, in order; `recommendedAction` is the
  request's when it is one of them, else null. `toolCall` as a question's: the tool call and owner from the request's
  `exit_plan_mode.requested`, when that event came first (held or not).
- `answerPlanExit(reqId, decision)` takes exactly what `ExitPlanModeResult` allows (`decisionFor`): `{ approved: true,
  selectedAction }` with one of the card's actions (`{ approved: true }` without one only for a card that offers
  none); `{ approved: false, feedback? }`, the words trimmed and cut at `FEEDBACK_MAX` (1000) code points as the
  permission card's (`feedbackText`, section 5), blank words none; `null` cancels. An approval carries no words.
  Anything else is no decision: false, and the request stays open. A question's id is not a plan exit's: each
  answer call settles its own kind only.
- **The cancel answer** is `{ approved: false }`: the plan is kept, the session stays in plan mode. The result has no
  cancel; what the model is told for a refusal without words was not measured.
- **Stop, Copilot's end, the close, the runtime's end** as for a question (section 5.1): a Stop takes every open
  request at once (`planExitDone { reqId, reason: "cancelled" }`) and its cancel answer goes with the abort; one that
  arrives during the Stop's gate gets no card and the same answer; `exit_plan_mode.completed` for a request still open
  settles it with the cancel answer and emits `planExitDone { reqId, reason: "ended" }`; the close and the runtime's
  end answer it as cancelled without `planExitDone`.
- **The Mode select follows an approval.** The runtime is expected to change the session's mode and say so with
  `session.mode_changed` (as `mode.set` does **[run]**), which rebuilds the config options (section 6). No run approved
  a plan, so the backend also reads the config options again on a root `exit_plan_mode.completed` with `approved:
  true` (also one another client approved): the select follows even if the event does not come, as long as the mode
  has changed by the time `mode.get()` answers. The double changes the mode by the action (`interactive` and
  `exit_only` to `interactive`, `autopilot` and `autopilot_fleet` to `autopilot`: a guess).
- `pendingPlanExits` counts the open requests; main reads it with `pendingPermissions` and `pendingQuestions`
  (`waitsForUser` in main.mjs): the keeper's "busy" facts, the delete's cancel first, the broker's `working` count.

**Main**: the `planExit` event goes through `routePlanExit` (`permission-route.mjs`). In a keeper turn the request is
answered at once with `KEEPER_PLAN_EXIT_ANSWER` (`{ approved: false, feedback: "Nobody can answer now: this is an
automatic keep-alive turn and the user is away. Stay in plan mode and end the turn." }`), no card and no
notification, and the keeper turn is stopped, as for a question. Otherwise the keeper hears the activity, a delegated
session's request notifies when the window is not focused ("A delegated session asks to leave plan mode"), and the
window gets `session:planExit`. `planExit:answer` (the preload's `answerPlanExit`) calls `answerPlanExit`; an ACP
handle has none and answers false. `planExitDone` becomes `session:planExitDone`.

**The window** (`renderer/plan-exit-card.js` is the pure part): a card "Copilot wants to leave plan mode" with the
summary as plain text and the plan as Markdown, rendered as the agent's replies are (`md()`: marked, then
DOMPurify with the options of `renderer/model-html.js`, below), in a box that scrolls. A button per offered action, the recommended one primary: "Implement in Agent
mode" (`interactive`), "Implement on Autopilot" (`autopilot`), "Implement on Autopilot, in parallel"
(`autopilot_fleet`), "Leave plan mode only" (`exit_only`), "Approve: <action>" for one the window has no words for,
and one "Approve" for a request that offers none. "Keep planning with feedback…" turns the row of buttons into a
one-line field (at most 1000 characters) with "Keep planning" and "Back", as the permission card's "Deny with
feedback…" (section 5): Enter sends, a blank line keeps the plan without words. The done card says "→ <button>",
"→ Keep planning with feedback: <words>" or "→ Keep planning"; `session:planExitDone` takes it away with "→
cancelled" or "→ no longer asked". It shares the question card's ways out (a Stop, the end of the turn, a mid-turn
switch for a main agent's card, a dead session cancel it), its focus rule (the card itself takes the focus when it
opens in the session shown and the composer is empty and has the focus or nothing has; never a button; a log
scrolled up is not scrolled; a card that closes with the focus gives it to the composer) and Esc: on the buttons Esc
stops, as in the composer; in the feedback line Esc clears the words, and on an empty line goes back to the buttons;
nothing while an input method composes. While a main agent's card is open nothing queued goes out mid-turn
(`asking` in `toolBoundary`). The Communication panel's corner names "a plan to approve".

**Model-written HTML** (task 4.5's fix round). `md()` (app.js) renders every Markdown the app did not write: the
agent's replies, the plan on this card, a scheduled run's details and a Markdown file in the preview. DOMPurify
(3.4.17) with its defaults removes scripts, event handlers and `javascript:` links, but keeps what lets a reply or a
plan written under a prompt injection pose as the app: a `<style>` element (when it is not the first element) and the
`style` attribute restyle every card (the words of a button, an overlay with `pointer-events: none`), form controls
look like the app's own, a `<label for>` clicks one of the app's controls by its id (the settings' checkboxes), an
`id` shadows one the app looks up, an open `<dialog>` is positioned over the log, and a raw `<img src="https://…">`
sends data to a server as it renders. A class borrowed from the app's style sheet does what a `style` would (the
second review measured `fp-confirm` covering the whole window and `toast`, fixed with `pointer-events: none`, over
"Implement on Autopilot"), and a `data-path` opens a file as a link does (`bindLinks`). `md()` therefore forbids
these elements (`style`, `link`, `button`, `input`, `select`, `textarea`, `option`, `optgroup`, `datalist`, `form`,
`fieldset`, `label`, `output`, `dialog`, `font`, `marquee`, `blink`, `meter`, `progress`, `img`, `picture`, `source`,
`video`, `audio`, `track`, `svg`, `math`, `image`, and `iframe`, `object`, `embed` in case a caller adds them), these
attributes (`style`, `id`, `for`, `tabindex`, `role`, `bgcolor`, `src`, `srcset`, `background`, `poster`) and every
ARIA attribute; a caller's lists add to them (the file preview forbids more). Its DOMPurify hook
(`ModelHtml.attributeHook`) keeps a `class` only where Markdown makes one (`language-…` on a `code`, `img-ref` on the
image placeholder's `span`), `data-*` only the placeholder's `data-src` and `data-alt`, and a link's `file:` href
(opened by main on a click). marked's renderers make the `.img-ref` placeholder of an image (`ModelHtml.imageRef`)
and a ☐ or ☑ for a task list's checkbox (`ModelHtml.checkbox`; DOMPurify would drop marked's disabled `<input>`).
Links, code blocks, tables and `<details>` render as before.

**Web images are not loaded by the window.** A finished reply turns each placeholder into a thumbnail (`imageRefs`):
a `data:` image of a raster type is shown as it is, a local one is read by main (`images:load`, a click for one
outside the session folder), and an `http(s)` image is an "Open <name> in the browser" chip: the window never
fetches it (a reply's or a plan's image URL could carry data out with no click), the user's click opens it with
`open:link` (`UiState.imageSource`, `loadImage`). The CSP allows `img-src data:` only; every image the window shows
is a data URL (thumbnails, pasted images, the viewer). Checked with the real `index.html` in a hidden Electron window
(32 cases and a layout probe: no class survives, `elementFromPoint` at the card's buttons hits the buttons, no
request leaves the window); the unit tests check the options, the hook on DOMPurify's hook events, DOMPurify's
default lists, marked's output, the CSP and `app.js`'s use of them (no DOM library is installed).

**Not built**: the card is not sent again when the window reloads (nor are question and permission cards, 5.1);
`decisionContext` is not sent; `autoApproveEdits` (the RPC path's) is not offered; the plan box does not show
Markdown images (the reply's thumbnails are made when a reply ends); a web image is not shown inline anywhere. The backlog
`2026-12-04-sdk-plan-exit-deferred.md` lists these and what a paid run has to measure.

---

## 6. Config options (tasks 3.12, 3.13)

`backend/sdk-config.mjs` builds the array ACP used to send, in ACP's shape, from RPC results. It is rebuilt on the
`config` signal and after every set; an update is emitted only when the array changed.

An option is `{ id, name, description?, category, type: "select", currentValue, options: [{ value, name,
description?, _meta?: { copilotUsage } }] }`: the renderer shows only `type: "select"` with an `options` array.

| `id` | `name`, `category` | Values | Current value | Set by |
|---|---|---|---|---|
| `mode` | "Mode", `mode` | `interactive` ("Agent"), `plan` ("Plan"), `autopilot` ("Autopilot") | `mode.get()`, `session.mode_changed.newMode` | `mode.set({ mode })` |
| `model` | "Model", `model` | `client.listModels()` without the entries whose `policy.state` is set and not `enabled`: `value` = `id`, `name`, `description` = "<picker category> · <price category> cost" | see "The current model" below | `model.switchTo({ modelId, contextTier: <the session's tier>, requireAvailable: true })` (section 4.5: without the tier the switch drops it), once the session's model catalog is resolved (section 4.5: before it Copilot cancels every switch **[run]**) |
| `reasoning_effort` | "Reasoning Effort", `thought_level` | the current model's `supportedReasoningEfforts` (`value` = `name`); present only when the model has any | `model.getCurrent().reasoningEffort ?? <the model's defaultReasoningEffort>` | `model.switchTo({ modelId: <current>, reasoningEffort, contextTier: <the session's tier>, requireAvailable: true })` (section 4.5), once the session's model catalog is resolved |
| `agent` | "Agent", `_agent` | `""` ("Copilot", "Default Copilot agent") and `agent.list({ includeBuiltInAgents: false })` **[types]**: `value` = `name`, `name` = `displayName`, `description`; present only when the list is not empty | `agent.getCurrent().agent?.name ?? ""` | `agent.select({ name })`, `agent.deselect()` for `""` |
| `allow_all` | "Permissions", `permissions` | `off` ("Manual"), `auto` ("Assisted"), `on` ("Allow All") | `permissions.getMode()` | `permissions.setMode({ mode })` with `manual`, `assisted`, `allow-all` |

The order is ACP's: `mode`, `model`, `reasoning_effort`, `agent`, `allow_all` **[run]**. ACP also gave each option and
each value a `description` (the header shows it as a tooltip). Those texts were never captured (the probe report
holds the values only), so only the model entries and the "Copilot" agent entry have one; the rest is open
(backlog).

- The ids, categories and names are ACP's **[run]** (all five were read from ACP sessions on the Pro account, the
  `agent` option in a repository with a custom agent), so the header renders the same selects. ACP's mode values were URLs (`…/session-modes#agent`); nothing in the app stores or
  compares them, so the SDK's plain values are used.
- `allow_all` and `reasoning_effort` are not in the master plan's task 3.12; they are added (section 10). ACP
  drops `reasoning_effort` for a model without efforts (Claude Haiku 4.5, `auto`) and lists `none` first for the
  models that have it **[run]**; both follow from the model's own list. `auto` is offered only when
  `permissions` capabilities report assisted approval, as ACP's list did.
- **The model value is the selected id, never the resolved model.** With `auto` selected the events name the model
  that answered (`assistant.usage.model`); the option stays `auto`, as under ACP. The keeper and `usage.mjs` match
  the cache state by this id and already treat `auto` as "any model".
- **The current model.** `model.getCurrent().modelId` when it names one; else whichever came last of the
  `selectedModel` of the session's `session.start` / `session.resume` and the `newModel` of a root
  `session.model_change`. A root `session.model_deselected` (a provider withdrew the model **[types]**) clears
  what the events said. After the first turn `getCurrent()` and a later resume name the model **[run]**. A session
  created without a model has none of them until its first turn (section 3.4): `getCurrent()` answers `{}` and
  `session.start` has no `selectedModel` **[run]**, while ACP names the account's default at once (Claude Sonnet
  5.5 here; the model list's `is_chat_default` flag points at another model, so it cannot be computed from the
  list). Until the model is known the option has `currentValue: ""` and a first entry `{ value: "", name:
  "Default" }`, which goes away with the first `session.model_change` **[owner]**. Choosing a model before the
  first turn works as always, because the backend resolves the session's model catalog before the switch: without
  it Copilot cancels every switch of such a session **[run]** (section 4.5). The keeper and `usage.mjs` treat the `""` value like `auto`: any model (today they
  know `undefined`, `null` and `"auto"`).
- `providerId` is not passed to `switchTo` (no custom provider in the app). A `switchTo` answers `{ status:
  "applied", modelState: { modelId, reasoningEffort?, contextTier? } }` and `getCurrent()` then has the same
  fields **[run]**.
- **The model entries.** ACP's entry is `{ value, name, description: "Versatile · Medium cost", _meta: {
  copilotUsage: "1x", copilotEnablement: "enabled", copilotPriceCategory: "medium" } }` **[run]**. `listModels()`
  has `modelPickerCategory` and `modelPickerPriceCategory` for the description. It has **no** source for the usage
  label on this account: `billing.multiplier` is in the types and not in the data, and ACP's labels (`1x`, `0.33x`,
  `14x`) do not follow from the token prices. So `_meta.copilotUsage` is set from `billing.multiplier` when the
  list has one and left out otherwise; the renderer then shows the name alone. ACP lists `auto` twice (the
  renderer keeps the first); the SDK list has it once.
- **[company]**: a company agent's entry (a display name that differs from its name, its own tools), and whether
  the company account's list has `billing.multiplier`. Task 3.12 is done when the header selects equal ACP's there,
  except for the usage label if no source for it exists.
- **Set results.** `applied` → the rebuilt options. `confirmation_required` → the options unchanged. For the
  model the window asks (task 4.1, section 4.5): main's set passes `confirm`, the handle answers `{ configOptions,
  confirm }`, and the window shows the model switch dialog ("Compact and switch", "Use the long context window
  (<n>)" when offered, "Cancel") instead of the "not changed" line (`configNotApplied`), which stays for any other
  answer that kept the old model (none seen). That line knows only the model, so for an effort, tier
  or mode change that was not applied the handle emits a `notice` itself.
  A result's `deprecationWarnings` and `persistenceError` are added to the notice. `cancelled` (a model the
  session's catalog does not have **[run]**) → the change is refused with the reason (section 4.5): that notice's
  words about the context size would be wrong for it.
- **A switch during a turn is deferred** **[run]**: the answer is `{ status: "applied", deferred: true, queueId,
  modelState: <the state before the switch> }`, `getCurrent()` does not change, and the change arrives as a root
  `session.model_change { source: "sdk" }` after the turn's last `assistant.turn_end` and before its
  `assistant.idle`.
  - The handle keeps the call's parameters as `pending` and shows the requested value as current **[owner]**: the
    alternative, reporting "not changed" for a switch that will happen, is worse. The next switch builds on
    `pending` (section 4.5), and a rebuild of the options while it is set shows its values, with the effort list
    of the pending model.
  - Each deferred switch drains as one root `session.model_change { source: "sdk" }` **[run]**. `pending` is
    cleared when as many of them have arrived as switches were queued; the events are counted, not compared (a
    change that leaves the tier alone has no tier key, so a comparison cannot tell the first drain from the
    last). A switch that is answered without `deferred`, or that throws, ends `pending` as well: it named
    everything the app wants, and a `pending` left behind would send the next change back to an old model.
  - If the root `assistant.idle` comes and `pending` is still there (a Stop empties the queue the switch waits in
    **[types]**, V24; the model was not available at the drain), the backend sends the switch once more: the
    session is idle, so it applies at once or fails. Then the options are rebuilt from `getCurrent()`, and a
    failure gives the "not changed" notice.
- The reply fallback takes the agent's tools from the handle (`currentAgent`: `{ name, tools }`), not from
  `events.jsonl`: Copilot writes that file from the first turn on (4.6), so a delegated child's first prompt found no
  `subagent.selected` there and went without the note (task 3.31). `agent.select` answers the agent with its
  `tools`, and so does `agent.getCurrent()`, as the agent file lists them: `["view", "relay/send_message"]`; `[]`
  for none; no list for a file without `tools:` and for `tools: ["*"]` (all tools) **[run]** (CLI 1.0.119; the live
  `subagent.selected` says `["*"]` for both). The handle reads `getCurrent()` at start and after every set (a
  resumed session) and takes its answer as it is, a missing list too; the select's answer only while that read
  fails. Main reads the relay tools from that list with the names
  `agentRelayTools` knows (`relay/*`, `relay/<tool>`, `relay-<tool>`, `*`) and reads the history only for an ACP
  handle. `agentSetAt` and its wait stay for ACP.
- ACP has a sixth option for some models: `contextTier` ("Context Size", values `default (272K)` and
  `long_context (872K)`), present for GPT-6 Luna and absent for Claude Sonnet 5.5 on this account **[run]**,
  although the SDK accepts `contextTier: "long_context"` for a Claude model and reports a larger window
  **[run]**. The window never shows that option today (`context-tier.mjs`), and the SDK backend does not build it.
- The Context select stays main's synthetic option (`withContextOption`), fed with the handle's `liveTier` where
  it reads Copilot's own context option today (`withContextOption` gets a parameter for it in task 3.20). The helpers that looked for that option in ACP's list
  (`nativeContextOption`, `nativeValueFor`, `followedTier`) have nothing to find on this path and went with the
  ACP backend (task 3.33).

---

## 7. History: fork, truncate, delete (tasks 3.22 to 3.25)

The app's cut target stays `{ ordinal, text, where }`: the user-message bubble and one of `beforeUser`,
`beforeReply`, `afterReply`.

- **`backend/history-cut.mjs`** (pure): the stored events of the session and a target give `{ eventId | null,
  removedUserMessages, removedEvents, prefill }`. It uses today's `cutIndex` and `countFrom` (copied from
  `history.mjs`, which kept its own until task 3.33 deleted them) and returns the `id` of the event at the cut index; `null` when the index is the end of the
  list.
- **The stored events come from the SDK**, not from a second reader of the file:
  `client.rpc.sessions.readPersistedEvents({ sessionId })`, paged by its `cursor` while `hasMore`. It answers
  with the events of `events.jsonl` in the file's order and with the file's ids, the two bookkeeping types
  included, and it works for a session that is connected and for one that is not **[run]**, once Copilot has
  stored the session: before its first turn the call fails ("Persisted event journal is unavailable for session
  <id>" **[run]**, also after a delete and for an id Copilot never had, section 4.6), and so do `fork`,
  `countFrom` and `truncate` of such a session, which has no
  message to cut at. `fork`, `countFrom` and `truncate` read the list this way. The list is complete only when every page says `cursorStatus: "ok"` and
  the last one `hasMore: false` (an expired cursor answers an empty last page **[types]**); anything else is
  refused, because a cut on a short list finds "nothing to remove" and a fork would then copy everything. As
  `history.mjs` does, the cut also refuses a list that does not start with `session.start` and a cut at its first
  event.
- **A user message is a root `user.message` that is not a keep-alive and that the runtime did not inject** (no
  `source`, no `isAutopilotContinuation`: the rule of section 3.1, so the ordinals match the bubbles). Today's `isUser` and the "next user
  message" of `afterReply` do not look at `agentId`, so the prompt of a task counts as a message of the user: on a
  turn that ran a sub-agent, "after the reply" cuts inside the turn and the ordinals stop matching the bubbles. The
  moved code skips events with an `agentId`, which also matches what the replay shows (section 3.1). This is a fix
  of today's behaviour and gets its own test.
- Why the stored events and not `session.getEvents()`: a live session also returns events that are not stored
  (the `system.message` after every user message), and `fork` refuses such an id **[run]**. The stored list holds
  exactly the events a cut may name, with the same ids **[run]**, and it is the list today's ordinal rules were
  written for. The SDK cuts **before** the named event in both calls **[run]**, which is `cutIndex`'s meaning.
- The runtime stores an event as it happens: at a turn's idle the list is complete, and a disconnect only adds
  `session.shutdown` **[run]**. Cuts are refused during a prompt and while the handle is `busy`, so the list is
  at rest; if the target is still not found, the backend reads it once more after 500 ms before it answers with
  today's "not found" error.
- Which events are stored **[run]**: the `system.message` after a user message is stored when the history holds
  none (the first turn, and the first turn after a truncate that removed it) and is live-only otherwise, with an id
  no call accepts. `cutIndex` reads the stored list, so it only ever names stored events: after the first user message
  the cut "before the reply" names the stored `system.message`, after a later one the `assistant.turn_start`;
  `fork` and `truncate` took both **[run]**.
- A slash command's message is stored with the text the user typed (section 4.3), so the `text` of a target
  matches it like any other message. A skill's `skill.invoked` is stored before its `user.message` (section 4.3),
  so a cut before such a message is made before that event: the kept history must not end with a `skill.invoked`
  nobody answers. No fixture has a skill; the rule is tested with hand-written events.
- **Fork:** `client.rpc.sessions.fork({ sessionId, toEventId: eventId ?? undefined, name: "Fork of <name>" })`,
  where `<name>` is the title main shows for the session (it passes it, as it passes `cwd`). It
  answers `{ sessionId, name? }`; `cwd` in the result is the source session's (main passes it), `name` the one
  sent, `prefill` from history-cut. The runtime copies the files; the app writes nothing.
- **Truncate:** `session.rpc.history.truncate({ eventId })` on the open session; `eventId: null` means nothing to
  remove (no call). `checkpointCleanupFailed` in the answer is logged, not shown. The session stays open (task
  4.3): the runtime forgets the turns cut and a next prompt goes on after the messages kept, on the same session
  **[run]** (the probe's live cut, and the `history` fixture: a turn after the cut answers from the kept history).
  The handle then reads `plan.readSqlTodos()` once, bounded as a config read, and answers
  `{ removedUserMessages, plan }`: `plan` is the to-do list as a plan update carries it (null when the read failed,
  did not answer in time, or nothing was cut), and it becomes the last list shown, so the runtime's next signal
  with the same rows shows nothing. The rows come in the answer, not as an update: an invoke answer can overtake
  the updates sent before it, so the window could not tell which plans the cut removed. Whether the runtime cuts
  its to-do rows with the history was not measured (backlog).
  - Main answers the window `{ removedUserMessages, inPlace: true, plan, dropped }` and follows the cut as a reopen
    would start: the usage meter forgets the live figures and reads the cut file, the keeper waits for the next
    turn, the keeper's minimum context and the reply fallback's chain start over, the forwards waiting for approval
    are dropped. The delegation requests whose cards the window cuts with their turns (it names every card not
    answered yet, at most 100) are dropped, as the reload dropped every one: the model no longer knows it asked.
    `dropped` lists the ids main really dropped; the window takes only those open cards away. A request whose Approve
    is still starting the child is marked instead: a start that then fails ends it, since no card is left to answer
    it. Reopen and link cards stay answerable: the broker holds those requests and asks them again at every
    registration, so they came back after a reload too. A refusal before anything was cut (a turn, a target not found, a history not read whole, main's own
    refusals) answers `{ refused }` while the session is open, and the window keeps its view (an edit keeps its
    text). A cut call that failed or did not answer may have cut or not: the handle closes itself and throws, main
    cleans up as for a close (`closeEntry`), and the window reloads the view from the history.
  - The window takes what the cut removes before it asks for the cut (`ViewCut.cutStart` on the turn marks:
    `beforeUser` from the message on, `beforeReply` after it, `afterReply` from the next message), without the
    cards still waiting for an answer other than a delegation request's, so what arrives meanwhile stays. After
    the answer the elements leave the log at its scroll position, with their panel entries, tools, groups
    (`Activity.forget`) and text blocks (`StreamRuns.drop`), a date line left without messages, and a recalled
    message; a line tells each delegation request dropped; the turn marks count on from
    the last message kept (`ViewCut.turnAfterCut`); the follow-up, the fallback's sequence and the forwards are
    cleared; the rows of the answer are shown when they differ from the last plan kept (`ViewCut.showPlan`). A view
    without the message named (or closed meanwhile) is reloaded instead. An edit sends its text in the cut view.
  - The ACP path kept the close and the reload until task 3.33 deleted it. The confirm text of a truncate promises a backup
    file (`events.jsonl.bak`), which this path does not write: the text changes with task 3.24.
- **After a compaction:** a cut before the compaction works and removes the compaction too **[run]**; no special
  case.
- **Delete:** as today, main cancels a running turn (which settles open requests) and closes the handle (a
  `close()` rejects whatever prompt is still in flight, section 3.5, so nothing waits for an event that cannot
  come). On a handle with `nativeHistory` main waits for the cancel before the close, at most 10 s (longer than
  the 5 s the cancel waits for a send under way, section 4.2): a closed handle sends no `queue.clear` or `abort`,
  and the cancel comes first. (A disconnect during a turn ends the turn, section 4.6; what the runtime has queued
  at that moment was not measured.) Then `client.deleteSession(id)` on
  the lease of the session's own command (section 4.1), without waiting for a process. Copilot removes the folder
  and every row of `session-store.db` **[run]**, so `forgetInStore`, `purgeDeleted`, `closeAndWait` and
  `lingering` are not used on this path. The app's own stores are cleaned as today. A session before its first
  turn was already deleted by the close (section 4.6): Copilot refuses the second delete, which counts as done
  for a session it does not list, and the backend forgets the id, so a later open does not create it again.
- **Busy sessions:** fork and truncate are refused while a prompt is in flight, as today (`refuseWhilePrompting`),
  and while the handle is `busy` with a turn the app did not start (section 3.5). Delete is not refused; it
  cancels. The handle's `truncate` checks again after it has read the history, just before the cut (a prompt, the
  keeper's ping or a cancel may have started during the read), and the keeper counts a session whose history is
  being cut (main's `historyBusy`) as busy. A truncate is also refused while a sub-agent runs (task 4.3): the
  session stays open after the cut, and a sub-agent of a cut turn would go on, its events and its result reaching a
  view and a model that no longer know its task. `busy` does not see it (the turn rules ignore sub-agent events,
  and a background task's turn ends while it runs): the handle counts the live `subagent.started` without its
  `subagent.completed` or `subagent.failed`, and a root `session.idle` (nothing runs in the background) clears
  them. A `checkpoint: true` record counts for nothing, as for the config state.

Files the app still reads (never writes) after the cut-over: `events.jsonl` for `usage.mjs`, `last-activity.mjs`,
`messageTimes`, `countUserMessages`, content search and the reply fallback's tool lists;
`workspace.yaml` for `sessionCreatedAt`. All are still written by the runtime **[run]**, the events from the
session's first turn on (section 4.6; the double then writes the events so far). What the real runtime's folder
holds before the first turn was not looked at (backlog).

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
  that ends with background work running, then turns nobody sent), `permission-abort` and `error` are played
  against the prompt rules with the message ids of their `user.message` events (for `error`, of its
  `session.error`). A fixture holds no `send()` calls, so each test names, for every prompt, the index of the
  event before which it was sent: a prompt is in flight only from there (in `abort` the second prompt is sent
  after the first one's idle, or the Stop would take it out of the queue). In `steering-immediate` the steering
  message's prompt joins the running one.
- **Replay tests (3.6):** a live fixture without its ephemeral events, its live-only `system.message` events and
  the two bookkeeping types is what `getEvents()` returns for that session (section 3.6); the tests derive their
  input that way and compare the replayed updates with the live ones of the same fixture.
- **Fixtures by task:** 3.1 `turn`, `abort`; 3.2 `tools-edit`, `tools-edit-claude`, `mcp`, `permission-shell`;
  3.3 `subagents`, `subagents-failed`, `subagents-background`; 3.4 `plan-mode`, `compact`, `models`,
  `agent-discovered`; 3.11 `permission-shell`, `permission-pending`, `permission-abort`, `mcp`; 3.22 `history`,
  `compaction-history`.
- **Missing fixtures**, each blocks only the row named:

  | Fixture | Needs | Blocks |
  |---|---|---|
  | a background sub-agent that fails | cannot be provoked on purpose | 3.3: the `Error:` chunk is tested with hand-written events |
  | a background sub-agent or shell that ends while nobody waits, for a sub-agent | a variant of the probe's `subagent-background` | nothing: `steering-immediate` has the shape for a shell |
  | a turn that fails after it started, or goes on after a rate limit | cannot be provoked on purpose | 3.5: the exception of the error rule is tested with hand-written events |
  | `model-overflow` | `--overflow`, and the cost of filling a context | 4.1 |
  | a company agent, a company skill with a `mode` | the company account **[company]** | 3.12 and 3.9a "done" on the company account |
  | edits by the Gemini, Grok and MAI families | a cheap run with `--model` | 3.2 only if they use tools not seen yet |

- **Backend tests** use the fake SDK module of Phase 2; the live smoke test (3.32, no model request) covers what a
  double cannot: create, list, options, disconnect, delete. The three session approvals of section 5 need a turn:
  an opt-in live turns test on the cheapest model covers them (`electron/test/sdk-backend-live-turns.test.mjs`,
  `COPILOT_LIVE_TURNS=1`, five model requests on `claude-haiku-5.5`).

---

## 9. Answers to V1 to V17

| # | Answer | Open |
|---|---|---|
| V1 | API notes, sections 3 and 4. | |
| V2 | A prompt starting with `/` is plain text; commands run through `commands.invoke`; the list comes from `commands.list`; `commands.enqueue` does nothing. A skill answers `agent-prompt` and is stored with the typed text; a prompt file is not a command. Section 4.3. | a company skill with its own `mode` **[company]** |
| V3 | `name.set` (emits `session.title_changed`, survives a resume); `history.compact` with `success`. Section 4.4. | |
| V4 | The prompt is not stored: pass it on every create and resume; `options.update({ instructions })` changes it live. Section 4.5. | |
| V5 | The tier is kept across a disconnect and a runtime restart; a tier-only change works on the current model; it can be set at creation and at a resume with `inference.contextTier`; a model-only switch drops it. Section 4.5. | |
| V6 | An answer after 330 s works by handler and by RPC; no handler means an immediate refusal; `abort()` cancels open requests itself. Section 5. | |
| V7 | `mode: "immediate"` steers during tool calls; `interruptMainTurn({ flushQueued: true })` gives today's mid-turn behaviour. Section 4.2. | |
| V8 | The plan is a file, no `session.plan_changed` came; to-dos are rows plus `session.todos_changed`; the exit request exists only with a handler registered. Section 3.4; the card is section 5.2 (task 4.5). | to-do row statuses **[types]**; what an approval does (the mode change, the tool's result) **[types]** |
| V9 | `rpc.sessions.list` has `name`; `client.listSessions()` drops it. Section 4.1. | speed with hundreds of sessions **[company]** |
| V10 | Run on the company PC on 2026-11-30 (CLI 1.0.117, `model-overflow --overflow`; the report stays on that machine, no fixture): 136k tokens into a 128k model answers `confirmation_required` with `{ targetModelDisplayName, currentTokens, targetLimit }` and switches nothing; `compactionDecision` takes `"compact"` (135k down to 22k tokens, then the switch, and the next turn worked) and `"cancel"` (the model stays); ACP kept the old model with no error. Task 4.1 built the dialog on it (section 4.5). | on CLI 1.0.119: the same answer; the compaction's model call and how long it takes; the long context path (cancel, then `contextTier: "long_context"`: the target offered none); a resumed copy with no turn switched without asking **[run, FAIL]**; a send and an abort during the compaction (backlog 2026-12-04-sdk-model-switch-dialog-deferred) |
| V11 | `deleteSession` removes folder, list entry and store rows, also when connected. Section 7. | |
| V12 | Both calls cut before the named event; only stored events are valid; works across a compaction; the file is complete at a turn's idle. Section 7. | |
| V13 | Blobs of 2 MB and 8 MB accepted; the models declare `vision.max_prompt_image_size` (3 MB) and `max_prompt_images` (1 to 10). | every model of the Pro account has vision: a model without it was not run |
| V14 | Not answered: no MCP server that needs a login was configured in any run. The session works while a server is `pending` (the built-in GitHub server was, for a moment, in every run). Task 4.7 shows a server's `needs-auth` in the window (section 3.7); a sign-in is not built. | **[company]**, else backlog (`2026-12-04-sdk-mcp-status-deferred.md`) |
| V15 | No event at all when the runtime dies; the lease must watch the process. Section 4.6. | |
| V16 | `checkInUse` reports SDK holders only; nothing blocks a second resume; histories diverge. Section 4.1 warns and goes on. | the cut-over's release notes must say: close the old release first |
| V17 | Not answered. | task 0.4 **[owner]** |

Found while writing this spec, not in the plan's list:

| # | Question | Blocks |
|---|---|---|
| V18 | Which MCP server the runtime keeps when the session options and a discovered config both name one `relay`. | 3.11 (the source check of section 5 is safe either way) |
| V19 | A root `session.error`: answered for a prompt that cannot start (section 3.5). Open: an error in the middle of a turn, and a turn the runtime continues after a rate limit. | nothing: the rule covers both, untested against a real run |
| V20 | `getEvents()` on a resume: answered (section 3.6). Open: what `session/load` showed that the replay does not, and the other way round (thoughts of old turns). | 3.6's UI check |
| V21 | Which model a session without a model option will run on, before its first turn; and the source of ACP's usage label (`1x`, `0.33x`). | 3.12 (section 6 shows "Default" and no label until then) |
| V22 | Do events and RPC answers of one connection arrive in the order the runtime sent them? Section 3.5 assumes it (the queue rule of `cancel()`, the safety net of `session.idle`). Measured so far: `user.message` echoes `clientTurnId`; overlapping sends are answered and run out of order (so sends are chained); `queue.clear`'s answer, a cut-off `send()`'s error and the `abort` event came in the runtime's order. A prompt sent at a turn's `assistant.idle` is answered after that turn's `session.idle` (section 3.5). Not measured: a `send()` answer after its `user.message`. | 3.5 and 3.10: the double of Phase 2 keeps the order and echoes `clientTurnId`; nothing in 3.5 depends on the open case |
| V23 | What an autonomous run (Mode `autopilot`) sends: its continuation messages, its idles, and whether `busy` covers it. | 3.5: run it once before the task is closed |
| V24 | Does `queue.clear()` or an abort drop a deferred `switchTo` (it has a `queueId`)? | nothing: section 6 sends a pending switch again at the idle either way |
| V25 | What a session approval does for a request whose prompt is a `path` or `url` prompt (a path outside the workspace). | nothing: section 5 offers none. Measured (live turns run 2): a read outside the folder comes as a `read` prompt, and a read approval covers it; the read card names the option "Allow all file reads this session" |
| V26 | Is the runtime's TCP listener (`copilot --headless --no-auto-update --port 0` with `COPILOT_CONNECTION_TOKEN`) reachable from other machines, and does it take a client without the token? | nothing. Measured 2026-12-04 on Windows 11 ARM64, CLI 1.0.119, no session and no model request: an SDK client with no token and with a wrong one is refused (`AUTHENTICATION_FAILED`), the right one is answered (`sessions.list`); a TCP connect to the machine's LAN IPv4 address on that port gets `ECONNREFUSED` (bound to loopback only). Linux and macOS not run |

The open rows do not block Phase 1 or 2. V10 was answered before task 4.1 (its open items are a paid run's), V17
must be before 3.34. The **[company]**
rows are checks on the company account before the cut-over is released there; none of them changes a rule of this
spec.

---

## 10. Changes to the master plan

To be applied to `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md` when this spec is approved.

| Where | Change |
|---|---|
| section 3.1, "waits for `session.idle`" | the turn end is `assistant.idle` and the next prompt's `user.message`, not `session.idle` (section 3.5 here) |
| section 4, interface | replaced by section 2 of this spec: `start()`, `command`, `setPrompt`, `countFrom(sessionId, target, { command })`, `fork(sessionId, target, { cwd, name, command })`, `delete(sessionId, { command })`, `pendingPermissions`, `busy`, `liveTier`, the `notice` and `tier` events, `promptText` and `name` in `params` |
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
| 3.20 | the stored tier is passed as `inference.contextTier` at create and resume; a live change is a `switchTo`, or a reopen while the model is unknown (replaced by 4.2); a tier that cannot be applied gives a notice; the `tier` event only for a real change Copilot made (section 4.5); V5 is answered; the tier a switch passes is the effective tier; a snapshot without `contextTier` means `default` |
| 4.2 | while the model is unknown the tier goes to `options.update({ inference: { contextTier } })`, and `getCurrent()` after it gives `liveTier`; `capabilities.liveContextTier` is always true, no reopen; the Context select's wording follows the capability (section 4.5) |
| 3.22 | `history-cut.mjs` works on the stored events, read with `sessions.readPersistedEvents`, and skips sub-agent events and injected messages (a fix of today's rule); a cut before a skill's message is made before its `skill.invoked`; an incomplete snapshot is refused |
| 3.24 | the handle closes after a truncate so that the renderer's reload replays (until 4.3); the confirm text no longer promises a backup file |
| 3.30 | a mid-turn send is `send({ mode: "enqueue" })` and `interruptMainTurn({ flushQueued: true })`, only while the first prompt is still running; the marker is the cancellation line |
| 3.33 | the prompt folders stay (they are the SDK path's too); the ACP-only members of the handle and the backend go |
| 3.25 | delete cancels a running turn first, as today; `forgetInStore` and `purgeDeleted` are not used |
| 4.5 | plan mode stays in the Mode select, so the card is built (section 5.2): the exit-plan-mode handler at every create, resume and recreate, the questions' machinery for both kinds, a config read after an approval; its UI check waits for 3.31 (backlog `2026-12-04-sdk-plan-exit-deferred.md`, D1) |
| 4.3 | the SDK's truncate leaves the session open and answers the to-do rows after the cut; main answers `{ removedUserMessages, inPlace, plan, dropped }` or `{ refused }` and follows the cut (meter, keeper, fallback chain, forwards, the delegation requests of the cut turns); a truncate is refused while a sub-agent runs; the window cuts its view in place at its scroll position (`view-cut.js`); ACP kept the reload until 3.33 deleted it (section 7) |
| 4.7 | new candidates: link a task to its sub-agent by `subagent.started`; show work the app did not start (background shells, notifications); the automatic model switch after a rate limit. Built (the owner's pick, 2026-12-04): Copilot's own queue (steering) as a Settings option, off by default (section 4.2) |
| 0.2, 0.3 | done on 2026-12-03 on the Pro account: the probe scenarios `turn-error` and `subagent-background` and their fixtures. Still open as probe items: a discovered server named `relay` (V18); `model-overflow` (V10) ran on the company PC on 2026-11-30 (CLI 1.0.117), its long context path and a rerun on 1.0.119 are open |
| section 3.2 (V5, V10, V13 rows) | V5 answered; the rows that named the company PC for other models are answered on the Pro account; V22 and V23 are new |

## 11. Decisions for the owner

| # | Decision in this spec | Alternative |
|---|---|---|
| O1 | The owner field keeps ACP's path `_meta["github.com/copilot"].agentId` (section 1). | A field of the app's own (`ownerAgentId`): cleaner name, touches three modules and every scenario file. |
| O2 | A session that is in use elsewhere opens anyway, with a notice (section 4.1). | Refuse to open it, or ask first. Safer against diverging histories, but a stale lock would lock the user out. |
| O3 | Slash commands run only for what the owner typed; a relay message never runs one (section 4.3). | Run them from any source, as ACP would for a message that starts with `/`. |
| O4 | A dismissed permission card answers `reject` (section 5). | `cancelled` or `user-not-available`: both tell the model that nobody could answer, and it may try another way **[run]**. |
| O5 | A model switch asked during a turn is shown as done at once and corrected by the event (section 6). | Show the old model until the switch happens, with a notice. |
| O6 | A name over 100 characters is cut, not refused (section 4.4). | Refuse with Copilot's message; or lower main's limit from 200 to 100 in the rename box. |
| O7 | Turns the app did not start show their updates without a "working" state (section 3.5). | Add a busy state for them now; it changes the renderer, so it was left for Phase 4. |
| O8 | No questions from the agent, no plan-exit card, no automatic model switch until Phase 4 (section 4.1). Task 4.4 built the questions (section 5.1), task 4.5 the plan-exit card (section 5.2). | Pull task 4.4 or 4.5 into Phase 3. |
| O9 | The Model select of a new session shows "Default" until the first turn names the model (section 6). | Create every session with an explicit model (the one the user chose last), so the select is right from the start; it changes which model a new session uses. |

## Left to the builder

- The exact text of notices and option labels (the UI checks pin today's where they exist).
- Whether `tool_call` starts as `pending` or `in_progress` when no permission request can follow (a tool already
  approved for the session): the fixtures show the order, the renderer accepts both.
- The translator's handling of `assistant.message.phase` (`commentary` against `final_answer`): today's history
  shows both; keep both unless a UI check shows a duplicate.
- The exact titles of the file tools (`Viewing <path>` and the like): the UI checks pin what the cards show today.
