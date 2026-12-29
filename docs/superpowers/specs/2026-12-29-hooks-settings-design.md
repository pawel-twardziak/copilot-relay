# Hooks: a Settings section that defines Copilot hooks

Design (project), approved by the owner 2026-12-29.

## Intent

The owner wants to use Copilot's own hook mechanism from the app: a Settings section where, for each hook event, they
define a **script** or a **prompt**, typed inline or taken from a file. A prompt is text injected into the session by
a hook whose output formally allows it. It is not a question to another model that judges something.

## What Copilot does (probe of 2026-12-29)

Measured live on Linux through the app's runtime start and session options, CLI 1.0.126-4, claude-haiku-5.5, with a
temporary `COPILOT_HOME`:

- File hooks run in SDK sessions, from `$COPILOT_HOME/hooks/*.json` and from the repository's `.github/hooks/*.json`.
- `additionalContext` reached the model from `sessionStart`, `userPromptSubmitted`, `subagentStart`, `preToolUse`,
  `postToolUse`, `postToolUseFailure` and `notification` (the last one as a message of its own, after the turn).
  The GitHub docs say the output of a file `userPromptSubmitted` hook is dropped; `copilot help hooks` and the probe
  say otherwise. The model remarked that the `postToolUse` text did not come from the user, and an earlier probe
  (2026-11-21 message queue) saw it refuse an instruction given there.
- `agentStop` and `subagentStop` with `{"decision":"block","reason"}` continue the work with the reason as the next
  message. The next stop has `stopHookActive: true` on stdin.
- `userPromptSubmitted` and `agentStop` also fire inside subagents, and `userPromptSubmitted` fires again for the
  message an `agentStop` block creates.
- `sessionStart` fires again when a session is resumed, with `source: "resume"` on stdin (`"new"` at creation).
- `preToolUse` `deny` stops the tool, and the model sees the reason. A `preToolUse` hook that cannot run also denies
  the call: a missing script file, and on Linux a hook that has only `powershell`.
- A hook file added to an open session has no effect until `session.rpc.plugins.reload()`. After it, added, edited
  and removed files all take effect. A new session reads the files as they are.
- Unknown keys starting with `_` are accepted at the top level of a file and in a hook item.
- **Repository hooks ran in a folder that is not in `trustedFolders`** (outside the temp directory too), although
  `hooks.discover` left that repository out. This is how the app's sessions already behave today.

From `copilot help hooks` and the GitHub docs, not run: the native `type: "prompt"` works only on `sessionStart` of a
new interactive session; a hook that times out lets the tool run; default timeout 30 s; a hook with only `bash` runs in
bash on Windows too. Not verified: Windows, macOS, PowerShell, the corp PC, `errorOccurred` and `preCompact`.

## Goals

1. **Section `Hooks`** in the Settings window, after `Prompts`; a section with a life of its own, like Schedules.
   - A scope select on top: **All repositories** (the user's hooks) or one repository out of the folders the app
     knows, reduced to their git roots. It opens on All repositories.
   - The app's hooks of that scope, grouped by event: on/off switch, name, `script` or `prompt`, `inline` or the file
     path, the matcher. **+ Add hook**, **Edit**, **Delete** (with a confirmation).
   - Below, read-only: the other hooks `hooks.discover` returns for the scope (event, origin, source, on or off),
     plus its warnings and errors. If the call fails or is unknown to the runtime, one line says so and the app's own
     hooks still work.

   ```
   Hooks                          Scope: [All repositories v]
   preToolUse
    [x] no force push     script · inline    bash|powershell   Edit  Delete
   agentStop
    [x] tests at the end  script · ~/hooks/check.sh            Edit  Delete
   sessionStart
    [ ] team rules        prompt · ~/prompts/rules.md          Edit  Delete
   [+ Add hook]
   Other hooks (read-only)
    sessionStart   user   ~/.copilot/settings.json
   ```

2. **The form:** event (each with one line on when it runs and what its output can do), name, kind (script or
   prompt), source (inline or file with a **Browse…** button), matcher (only for events that filter on one), timeout in
   seconds (default 30). It has **Save** and **Cancel**, as the schedule form does: a half-typed hook must not run.
   - An inline script has two fields, `bash` and `PowerShell`; at least one is required. The current system's field
     comes first. A hook that cannot run on the current system (only
     `powershell` outside Windows) is marked in the list. A `preToolUse` hook in a repository with only `powershell`
     gets a warning in the form: it would block the tools of people on Linux and macOS.
   - A script file is run by its extension: `.sh` through bash, `.ps1` through PowerShell, anything else is executed
     directly. A `.sh` file fills only `bash`, a `.ps1` only `powershell`.
   - Validation: name and content present, matcher a valid regular expression, timeout a whole number from 1 to 600,
     the file exists. In All repositories a file path must be absolute (`~/` is expanded on save). A file deleted
     later marks the hook in the list.
   - For `preToolUse`, the form says that a script that fails or is missing blocks the tool call. This is Copilot's
     behaviour and it stays: a guard that cannot run must not let the call through unnoticed.

3. **Events, and prompts only where the output formally allows them:**

   | Event | Script | Prompt |
   |---|---|---|
   | `sessionStart` | yes | `additionalContext`, only when `source` is not `resume` (the text is already in the history) |
   | `userPromptSubmitted`, `subagentStart`, `preToolUse`, `postToolUse`, `postToolUseFailure`, `notification` | yes | `additionalContext` |
   | `agentStop`, `subagentStop` | yes | `decision: "block"` with the prompt as `reason`, once per stop: nothing when `stopHookActive` or `stop_hook_active` is true |
   | `sessionEnd`, `permissionRequest`, `preCompact`, `errorOccurred`, `userPromptTransformed` | yes | no |

   `preMcpToolCall` is not offered: it is an SDK callback event. The form warns at the tool events that models may
   ignore instructions there, and at `userPromptSubmitted` and `agentStop` that they fire in subagents too. The native
   `type: "prompt"` is not used.

4. **Changes apply to open sessions.** After a save, switch or delete, each open session in the scope calls
   `plugins.reload` with `reloadHooks: true` and the other parts off, at once when idle, otherwise when its turn ends.
   Several changes during a turn make one reload. A failed reload shows "applies to new sessions" in the section.
   A `sessionStart` prompt has no effect on a session that has already started; the form says so. Sessions the broker
   runs (`server.mjs`) are not reloaded: they take the change when they start again, and the section says so.

5. **The cache keeper goes on pinging, and the section's hooks are skipped in its turns.** A ping keeps the prompt cache alive
   while the user is away. An `agentStop` prompt would make the agent go on after the ping, and the keeper ends the
   pause when it then calls a tool; a `userPromptSubmitted` prompt would add its text to every ping.
   - Before a keeper turn (ping or compaction) the app writes an empty marker `$COPILOT_HOME/copilot-relay/pings/<session id>`,
     and removes it when the turn has ended, however it ended. All markers are removed when the app starts.
   - The prompt helpers read `sessionId` from stdin and print nothing when that session has a marker.
   - A marker that cannot be written is logged and the ping goes out as it does today.
   - Run live on 2026-12-29: with the marker both prompts were silent and the ping was answered with one dot; without
     it, and with another session's marker, both worked.
   - Scripts of this section on `userPromptSubmitted`, `userPromptTransformed`, `agentStop` and `notification` are
     skipped too: the app puts a check of the marker in front of the command. It reads stdin only while a marker
     exists, and then gives it back to the script. Run live as well, with inline bash scripts.
   - Scripts on the other events still run: `preToolUse` and `permissionRequest` are guards, and a `preCompact` script
     may make a copy before a compaction.
   - Hooks defined elsewhere run as they do today. Copilot has no known way to skip hooks for one turn, and switching all of
     them off would drop guards too. The keeper still stops a ping's turn at its first tool call.
   - With hooks on, pings read 99% or more of the input from the cache, also after a reload of the hooks (measured).

## Storage

- One file per scope, owned by the app: `$COPILOT_HOME/hooks/copilot-relay.json` and
  `<repository>/.github/hooks/copilot-relay.json`. The app never writes any other hook file or `settings.json`.
- It is a plain Copilot hook file, so the hooks run in the terminal too. The app's fields (id, name, kind, source,
  file) are in `_relay` on each item. Switched-off hooks are in the top-level `_relay.disabled`, where
  Copilot does not run them. The text of an inline prompt is only in its `.md` file.
- A prompt hook runs a helper the app writes beside the file: `copilot-relay/prompt.sh`, called through `$COPILOT_HOOK_DIR`
  with the mode (`context`, `start` or `block`) and a text file. Its PowerShell twin goes inline into the `powershell`
  field, not into a `.ps1` file, so that it does not depend on the execution policy for script files. An inline prompt is stored as
  `copilot-relay/<id>.md`; a prompt from a file is read each time, so edits to it need no save. A missing prompt file
  gives no output and does not block a tool: a prompt is no guard. They need no
  Node, Python or `jq`, so a repository's hooks work for people without the app. (A trial `prompt.sh` in bash and awk
  escaped quotes, backslashes, control characters and Polish text correctly; the PowerShell twin is not written or run.)
- Repository scope: a file inside the repository is stored as a relative path, and the section warns when a file is
  outside it. Commands run from the repository root. The section says that these files are meant to be committed; the
  app does not commit them.
- Writes go through a temporary file and a rename. A file changed since it was read is not overwritten: the section
  reloads and says so. A file that does not parse is shown with its error and is not written. An item without `_relay`
  (added by hand) is kept and listed read-only. Deleting the last hook removes the file and the helpers.

## Non-goals

- Editing or switching hooks from other files, plugins or policy; HTTP hooks; hooks for one session only.
- Templates, a test run, and marks in the chat when a hook ran. A good next step, not part of this.
- Changing how Copilot treats repository hooks in untrusted folders. It goes to the backlog as a finding of its own.
- Creating or changing hooks from a session, the relay or MCP: only this section does it, as with Schedules.

**Anti-goal:** a file the app writes must never be malformed, take away the user's other hooks or stop a session from
starting.

## Approaches

1. **Copilot's hook files (chosen by the owner).** The hooks work in the terminal, a repository's can be committed, and
   Copilot runs them. Cost: helper scripts for prompts in two shells, and a reload for open sessions.
2. **SDK callbacks (`hooks` in the session options).** No helper scripts and easy to show in the chat, but the hooks
   exist only in the app's sessions, and the app would have to run the scripts itself.

## Checks

- Unit: the model of the hook file (read, write, foreign items, disabled, conflict), validation, commands per system,
  the helper's output for hard text, the reload queue of idle and busy sessions.
- UI check: add, edit, switch off and delete a hook; the prompt choice missing on a script-only event.
- Live, by hand: a prompt and a script from the section in a new and in an open session. A ping and a compaction of the real
  cache keeper with hooks on. The same on Windows with PowerShell before the release, because the corp PC runs Windows.

## Left to the builder

Module names, IPC names, styling, wording of the hints, test split.
