# SDK events to session updates (tasks 3.1 to 3.6): deferred findings

Branch `feat/sdk-events`: `electron/backend/sdk-events.mjs` and `sdk-tools.mjs`, the pure translator of SDK
session events into the app's session updates. Reviewed 2026-12-03 (Opus 5.5, high) three times: the first review
found that a replay joined two user messages into one bubble after a Stop, that replay and live did not share the
translator's state, and that the state never shrank; the second found the joined bubbles in three more histories
and gaps in the tests; the third found nothing to fix before the merge. All of that is fixed on the branch: user
chunks carry their message id and the window starts a bubble per id, one translator serves a handle for its whole
life (`replaying(on)`), and the state is bounded and ends at a `session.idle` or at a sub-agent's end.

Nothing here was seen in a window: the app cannot be started on the development machine (no Electron binary), so
the translator ran on the 21 event fixtures and on hand-written events only.

What is open:

## A. Worth doing first

1. **The window never ran with the translator's updates.** One line of `electron/renderer/app.js` changed
   (`onUpdate`, `case "user_message_chunk"`: the chunk's `messageId` goes to `stream("user", …)`); it is covered
   by `node --check`, a text test and the review's reading. The bubble tests of `sdk-events.test.mjs`
   (`userBubbles`) copy the window's logic and use the real `StreamRuns` and `Activity`, they do not run `app.js`.
   - Why it matters: a wrong bubble, a card that stays open or a doubled message shows only in the running app.
   - Proposal: the UI checks on the scripted runtime (task 3.31) and one manual run with a real Copilot: a turn
     with tools, a Stop, a mid-turn send, a sub-agent, then close and reopen the session and compare the replay
     with what the live turn showed.

2. **An end that comes after the state was cleared leaves its card open** (`sdk-events.mjs`, `settle()`). At a
   root `session.idle` the root's open messages and tools are dropped, and at `subagent.completed` /
   `subagent.failed` that sub-agent's; a completion that arrives later is taken for a repeat and dropped, so the
   card stays `pending` until the window settles it.
   - No fixture has such an order. Two cases could produce it: a tool killed by a Stop that reports its end after
     `session.idle { aborted }`, and a `session.idle` with `mode: "autopilot"` that falls between two steps of a
     run that goes on (V23 of the design, never run).
   - Proposal: look at the order in the autopilot run V23 asks for; if an idle falls inside a run, do not clear at
     an idle whose `mode` is `autopilot`.

3. **`electron/history.mjs` counts messages the window never shows** (`messageTimes`, line 135; `isUser`, lines
   69 to 80): a sub-agent's stored task prompt and the runtime's injected messages are `user.message` lines too.
   In a session with a sub-agent the counts differ, and `MessageTimes.assign` then gives no user message a time;
   cut ordinals survive only because `userIndex` falls back to the text.
   - Not caused by this branch (the ACP replay had the same lines), but the SDK path makes the rule explicit:
     the translator and `history-cut.mjs` skip those messages.
   - Proposal: the readers of `history.mjs` that stay after task 3.33 (`messageTimes`, `countUserMessages`) skip
     events with an `agentId`, a `source` or `isAutopilotContinuation`, as `history-cut.mjs` does.

## B. Window and wording

1. A replay draws no "Operation cancelled" line for `abort { reason: "user_abort" }` (`sdk-events.mjs`, `case
   "abort"`): that is the app's own mid-turn switch, whose line the live window never shows. An interrupt by
   another client, or an MCP server's `user.abort` notification, has the same reason: live its line is shown, in a
   replay it is missing.
2. The text a Stop cut off is not in the stored events (no `assistant.message` follows its deltas), so a replay
   shows less of that turn than the live window did.
3. What ACP's `session/load` showed for a Stop, for a mid-turn switch, and whether its user chunks carry a
   `messageId` (the window now starts a bubble per id on both paths) could not be checked.
4. A diff item of a deleted file has `newText: ""`, which the window draws as one "+ " line (`sdk-tools.mjs`,
   `diffContent`).
5. A file deleted by a shell command (the Claude models do that) is an `execute` card, not a `delete`; the changes
   tracker does not see it.
6. In plan mode, `apply_patch` of `~\.copilot\session-state\…\plan.md` is an edit card like any other.
7. A tool that needs no approval and sends no progress is never `in_progress` (`read_agent` with `wait` stays
   `pending` until it completes).
8. Reasoning deltas of the Claude models end with an extra blank line; the thought bubble shows it.

## C. Small behaviour

1. `sdk-events.mjs`, `final()` and `RECENT = 256`: a repeated final event that arrives after more than 256 later
   ended ids shows its text again.
2. `sdk-events.mjs`, `case "subagent.started"`: one that arrives after its task's completion is ignored, so a
   later `subagent.failed` of that background sub-agent gives no `Error:` line. The real order is start, then
   completion (fixture `subagents-background`).
3. `sdk-events.mjs`, `case "subagent.failed"`: a background sub-agent that fails again after its
   `subagent.completed` (a `write_agent` follow-up, if the runtime reports it under the task's id) is not shown.
4. `sdk-events.mjs`, the `tools` map: two agents that use one tool call id share an entry; the second start is
   dropped. Ids are random, so this was not seen.
5. `sdk-tools.mjs`, `describeTool`: a task without a `mode` argument is written as `sync`; a later
   `subagent.started { executionMode: "background" }` does not correct it.
6. `sdk-events.mjs`, `case "subagent.failed"`: an `error` that cannot be turned into a string throws before the
   entry is ended. The throw becomes an `error` signal; the entry goes at the next root `session.idle`.
7. `replaying(true)` may only wrap one synchronous loop over the stored events: a live event pushed meanwhile
   loses its signals. Keeping to that is the backend's job (task 3.8).

## D. Tests and housekeeping

1. Rows tested with hand-written events only, never seen in a run: `tool.execution_progress`; the statuses of
   `planUpdate` beyond a fresh row; `commandsUpdate` against a real command list; a background sub-agent that
   fails; a `user.message` without a `messageId` (the event id is used).
2. `sdk-tools.mjs`, `diffContent`: no test with a rename or a binary file.
3. Mutations of the reviews that no test catches: a sub-agent's own `session.idle` clearing that sub-agent's
   state (a sub-agent sends none); the owner checks on `subagent.started` and `subagent.failed`; `isTaskInput`
   without `prompt`.
4. Tool names are those of the GPT, MAI and Claude families (fixtures `tools-edit`, `tools-edit-claude`); the
   Gemini and Grok families were not run. A tool not in the table still gets a card.
5. Everything ran on Windows on ARM64 only.
