# SDK event fixtures

Events of real Copilot sessions as `@microsoft/copilot-sdk` delivered them, one event envelope per line
(`{ id, timestamp, parentId, type, data, agentId?, ephemeral? }`). They are the input of the tests of the SDK event
translator (tasks 3.1 to 3.6 of `docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`) and the evidence
behind `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`. `electron/test/sdk-fixtures.test.mjs` pins the
facts the design relies on.

**Source:** probe run `20261202-234341` on the development machine: Windows 11 on ARM64, SDK 2.0.1, Copilot CLI
1.0.119, a personal account on the free plan, model `auto` (it resolved to two different models during the run).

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
- The home folder is `~`. Where the session ran (`context` of `session.start`): every text field is a
  placeholder (`~/repo`, `owner/repo`, `branch`, a commit of zeros), except `hostType`.
- Random ids of sessions, interactions, messages and tool calls stay as they were.
- Of `assistant.streaming_delta` and `assistant.tool_call_delta` (progress events nobody reads) only the first three
  of a file are kept. A `parentId` may therefore name an event that is not in the file.

The script writes all fixtures or none: it refuses when a file still holds the user name, the machine or domain
name, the Copilot login, the git identity, the owner of `origin` (of this repository and of the one the probe ran
in), a token, a request id of the service or an e-mail address, and when two raw files would give the same
fixture. It stops when it cannot read a Copilot login and none was given with `--login`. The lists of what is
dropped and replaced are in `scripts/sdk-probe/fixture-rules.mjs`; the test reads the same file.

| Fixture | Scenario of the probe | What happens in it |
|---|---|---|
| `turn` | `turn` | one prompt, a streamed text answer, no tools |
| `tools-edit` | `tool-shapes` | `view`, `apply_patch` (create, edit, delete), `rg`, a shell command, each with a permission request |
| `permission-shell` | `permissions` | a shell command approved once |
| `permission-pending` | `permissions` | the handler answers `no-result`, the approval goes through the RPC |
| `permission-abort` | `permission-abort` | Stop while a permission request is open |
| `mcp` | `mcp` | a tool of an MCP server named `relay` (the probe's stub), with its permission request |
| `abort` | `abort` | Stop during a streamed answer, then a normal turn |
| `queue` | `queue` | prompts queued during a turn (`enqueue`), one taken back, one sent with `immediate` in a turn without tools (it arrived as `queued`) |
| `steering-immediate` | `steering-tools` | `send({ mode: "immediate" })` during tool calls: delivered as steering |
| `interrupt-queued` | `steering-tools` | `interruptMainTurn({ flushQueued: true })` with one queued prompt |
| `history` | `history` | three turns, then a fork and a truncate |
| `compaction-history` | `cut-positions` | turns with a tool call, a compaction, cuts before and after it |
| `compact` | `compact` | `history.compact` on an idle session and during a turn |
| `plan-mode` | `plan-mode` | plan mode: the plan file, a to-do row, a refused exit request |
| `subagents` | `subagents` | two `task` calls; **both sub-agents fail** on this account ("model not supported"), then a shell command |
| `models` | `models` | model switches on an account with one model: little to see |

## Missing

These need an account this machine does not have. Until they exist the tasks that name them cannot be closed.

| Fixture | Needs | For | Made by the command below |
|---|---|---|---|
| `subagents` with a sub-agent that works | a plan where sub-agents run | task 3.3 | yes (replaces today's `subagents`) |
| a background sub-agent, `read_agent` | the same, and a probe scenario that asks for one | task 3.3 | no: no scenario yet |
| `error`: a failed turn of the main agent | a probe scenario that provokes one | task 3.5 | no: no scenario yet |
| `agent-discovered` | custom agents (company account) | tasks 3.3, 3.12 | yes |
| `models` with several models, prices and a long context tier | the company account | tasks 3.12, 3.20 | yes (replaces today's `models`) |
| `model-overflow` | the company account, and the cost of filling a context | task 4.1 | only with `--overflow` added |
| `tools-edit-<model>`: an edit by a model that does not use `apply_patch` | another model | task 3.2 | yes, through `--name` |

On the company PC:

```
node probe.mjs --raw-events --only agents,models,subagents,tool-shapes --cwd <repo>
node make-fixtures.mjs results/<time> --only agent-discovered,models,subagents,tools-edit-<model> \
  --name tool-shapes-tool-shapes=tools-edit-<model> --deny <organisation>,<repository name>
```

Then read the diff of this folder before committing it: the script knows the names of this machine and account,
not every name that matters to the company. `tools-edit` itself must stay the `apply_patch` run (the test pins it),
which is why the second run gets its own name.
