# ACP to SDK design (task 0.5): deferred findings

Spec `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`, branch `docs/acp-to-sdk-design`. Reviewed
2026-12-03 (Opus 5.5, high). The first review found that the draft ended a turn at `session.idle`, took session
state from sub-agent events, counted a sub-agent's prompt as a message of the user, refused a delete during a turn,
and took file paths from diff texts; all of that was rewritten (sections 3.5, 3, 3.1, 7, 3.2), together with the
gaps it named (the handle's `start()`, the relay approval's source check, the prompt folder per handle, the error
rule, the config option shapes). The same day the account moved to Copilot Pro and most rows that waited for the
company PC were measured here (sections 3.2, 3.3, 3.5, 3.6, 4.3, 4.5, 6, 7).

What is still open is below. Nothing here blocks Phase 1 or 2.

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

## B. Window and wording

1. A command that answers `completed` without a message (`/model` without input) gives the notice "/<name>:
   done." (section 4.3). The wording is a guess; the alternative is a line that says to use the Model select.
2. The "Default" entry of the Model select (O9): its name and tooltip are not decided.
3. The notice of a session that is open in another Copilot (section 4.1, O2) is new text; it has no UI check.
4. The titles of file tool cards are built from the SDK's generic label and the path (`Viewing <path>`); ACP's
   exact titles are known only from the app's test data. The UI checks of task 3.2 decide.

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
