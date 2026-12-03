# SDK event fixtures

Events of real Copilot sessions as `@microsoft/copilot-sdk` delivered them, one event envelope per line
(`{ id, timestamp, parentId, type, data, agentId?, ephemeral? }`). They are the input of the tests of the SDK event
translator (tasks 3.1 to 3.6 of `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`) and the evidence
behind `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`. `electron/test/sdk-fixtures.test.mjs` pins the
facts the design relies on.

**Source:** probe runs on the development machine: Windows 11 on ARM64, SDK 2.0.1, Copilot CLI 1.0.119, a
personal account. The column "Run" of the table says which:

- **free**: run `20261202-234341`, the account on the free plan, model `auto` (it resolved to two different GPT
  and MAI models during the run, which edit files with `apply_patch`);
- **pro**: runs `20261203-002114`, `20261203-002553` and `20261203-003846`, the same account on Copilot Pro, with
  `--model claude-haiku-5.5` (the main agent; its `explore` sub-agent ran on a GPT model), and for
  `agent-discovered` no model option, in a throw-away repository with one custom agent.

**Made by** `scripts/sdk-probe/make-fixtures.mjs` from a probe run with `--raw-events`. Do not edit a fixture by
hand; run the probe and the script again. Against the raw events a fixture differs in this:

- The `data` of events the app never reads is `{ "_dropped": true }`: Copilot's system prompt and instructions
  (`system.message`, `instruction.update`), tool, skill and agent definitions (`session.tools_updated`,
  `session.skills_loaded`, `session.custom_agents_updated`), policy and model routing
  (`session.managed_settings_resolved`, `session.auto_mode_resolved`), and the runtime's diagnostics (`model.*`,
  `prompt_cache_*`).
- Removed fields: telemetry, quota snapshots, the prompt-cache state of a checkpoint, the model's opaque reasoning
  state, Copilot's wrapping of a user message (`transformedContent`), an MCP server's own instructions. The
  figures of one request's usage and cost stay: the usage code reads them.
- The service's ids of one request are removed. `providerCallId` and the `requestId` of a compaction are
  `service-request-id`, and so is such an id where another text of the same event quotes it (the "Request ID: …"
  of an error message). A `reasoningId` that is an opaque blob is `opaque-<hash>` (equal blobs stay equal).
- The home folder is `~`, also where a streamed text cut it between two pieces. Where the session ran (`context` of `session.start`): every text field is a
  placeholder (`~/repo`, `owner/repo`, `branch`, a commit of zeros), except `hostType`.
- Random ids of sessions, interactions, messages and tool calls stay as they were.
- Of `assistant.streaming_delta` and `assistant.tool_call_delta` (progress events nobody reads) only the first three
  of a file are kept. A `parentId` may therefore name an event that is not in the file.

The script writes all fixtures or none: it refuses when a file still holds the user name, the machine or domain
name, the Copilot login, the git identity, the owner of `origin` (of this repository and of the one the probe ran
in), a token, a request id of the service or an e-mail address, and when two raw files would give the same
fixture. It stops when it cannot read a Copilot login and none was given with `--login`, and when it cannot find
the folder a probe run used (results copied from another machine, or a folder that was removed since): name that
repository with `--repo <owner>/<name>`, or `--repo none` when it had no `origin`. The run behind
`agent-discovered` used a throw-away repository without an `origin`, which is gone; hence `--repo none` below.
`--repo` adds to what the script finds by itself: a folder it can still read is always looked at. The lists of what is
dropped and replaced are in `scripts/sdk-probe/fixture-rules.mjs`; the test reads the same file.

| Fixture | Run | Scenario of the probe | What happens in it |
|---|---|---|---|
| `turn` | free | `turn` | one prompt, a streamed text answer, no tools |
| `tools-edit` | free | `tool-shapes` | `view`, `apply_patch` (create, edit, delete), `rg`, a shell command, each with a permission request |
| `tools-edit-claude` | pro | `tool-shapes` | the same script by a Claude model: `view`, `create`, `edit`, `grep`, shell commands (the delete is one of them) |
| `permission-shell` | free | `permissions` | a shell command approved once |
| `permission-pending` | free | `permissions` | the handler answers `no-result`, the approval goes through the RPC |
| `permission-abort` | free | `permission-abort` | Stop while a permission request is open |
| `mcp` | free | `mcp` | a tool of an MCP server named `relay` (the probe's stub), with its permission request |
| `abort` | free | `abort` | Stop during a streamed answer, then a normal turn |
| `queue` | free | `queue` | prompts queued during a turn (`enqueue`), one taken back, one sent with `immediate` in a turn without tools (it arrived as `queued`) |
| `steering-immediate` | free | `steering-tools` | `send({ mode: "immediate" })` during tool calls: delivered as steering; a background shell ends later and starts a turn nobody sent |
| `interrupt-queued` | free | `steering-tools` | `interruptMainTurn({ flushQueued: true })` with one queued prompt |
| `history` | free | `history` | three turns, then a fork and a truncate |
| `compaction-history` | free | `cut-positions` | turns with a tool call, a compaction, cuts before and after it |
| `compact` | free | `compact` | `history.compact` on an idle session and during a turn |
| `plan-mode` | free | `plan-mode` | plan mode: the plan file, a to-do row, a refused exit request |
| `subagents` | pro | `subagents` | one sync `task` call; the sub-agent runs a shell command (with its own permission request) and answers |
| `subagents-failed` | free | `subagents` | two `task` calls whose sub-agents fail ("model not supported"), then a shell command |
| `subagents-background` | pro | `subagent-background` | a `task` call in background mode, then `read_agent` waits for the sub-agent |
| `error` | pro | `turn-error` | a prompt to a model that does not exist: `session.error`, then idle |
| `agent-discovered` | pro | `agents` | a custom agent of the repository is selected, answers, is deselected; the session was given no model |
| `models` | pro | `models` | on one model: context tier to long and back, then a reasoning effort |

## Missing

| Fixture | Needs | For |
|---|---|---|
| a background sub-agent that fails | a way to make one fail after its task call completed | task 3.3 (`subagent.failed` as the "Error:" chunk) |
| a background sub-agent that ends while nobody waits (`system.notification`) | a scenario that does not call `read_agent` with `wait` | task 3.5 (a turn the app did not send, after a sub-agent) |
| a failed turn after a rate limit (a request to switch models) | cannot be provoked on purpose | task 3.5 |
| `model-overflow` | `--overflow`, and the cost of filling a context | task 4.1 |
| a company agent with its own tools, company skills | the company account | tasks 3.3, 3.12 |
| `tools-edit-<model>` for other model families (Gemini, Grok, MAI) | a run with `--model` (cheap) | task 3.2, only if they use tools not seen yet |

The fixtures of this folder were made with these commands (run in `scripts/sdk-probe`, results folders as above):

```
node make-fixtures.mjs results/20261202-234341
node make-fixtures.mjs results/20261202-234341 --only subagents-failed --name subagents-subagents=subagents-failed
node make-fixtures.mjs results/20261203-002114 --only subagents,tools-edit-claude,models \
  --name tool-shapes-tool-shapes=tools-edit-claude
node make-fixtures.mjs results/20261203-002553 --only agent-discovered --repo none
node make-fixtures.mjs results/20261203-003846 --only error,subagents-background
```

The first command also writes `subagents` and `models` of the free run; the third replaces them.

On the company PC:

```
node probe.mjs --raw-events --only agents,subagents,tool-shapes --cwd <repo>
node make-fixtures.mjs results/<time> --only tools-edit-<model> \
  --name tool-shapes-tool-shapes=tools-edit-<model> --deny <organisation>,<repository name>
```

Then read the diff of this folder before committing it: the script knows the names of this machine and account,
not every name that matters to the company. A fixture made there replaces one of this folder only when the test
still passes: `tools-edit` must stay the `apply_patch` run, `subagents` a sync task that works, and so on, which is
why a second run of a scenario gets its own name. When the script cannot read the Copilot login there, name it
with `--login`.
