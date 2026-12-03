# SDK probe

A one-off test: can the Copilot SDK (`@microsoft/copilot-sdk`) replace `copilot --acp --stdio` in copilot-relay
without losing anything the app does today (company agents, permissions, session prompts, MCP relay, queue, fork,
cut, resume, usage)? Run it on the machine and in the repository the app is really used with: company agents,
policies and the proxy only exist there.

## For an agent asked to run the probe

Run these four commands from the root of this repository, in this order:

```
git pull origin main
cd scripts/sdk-probe
npm install
node probe.mjs --no-llm --cwd C:\sciezka\do\firmowego\repo
```

- `C:\sciezka\do\firmowego\repo` is a placeholder. Replace it with the path of the company repository the owner
  names. If no path was given, ask for it; do not guess and do not use this repository.
- `--no-llm` keeps the run free: no prompts are sent. Run without it only when the owner asks for the full run.
- The run is finished when it prints `Done:` and the path of `report.md`. Show the owner the "Checks" table of
  that report, and every FAIL with its details.
- Do not commit or push anything: the results are ignored by git on purpose, and the report must be read by the
  owner before it leaves the machine.
- If a command fails, stop and report the exact error; "If it stops early" below lists the known causes.

## Run

```
cd scripts/sdk-probe
npm install
node probe.mjs --cwd C:\path\to\company\repo
```

- `npm install` downloads the SDK and its bundled runtime (about 220 MB). Node 20.19+ or 22.12+.
- `--cwd` is the repository whose agents, instructions and MCP servers are tested. **The probe never changes it**:
  sessions opened there may only read; everything that writes or runs commands happens in temporary folders.
- A full run takes about 10 minutes and sends about 35 prompts (model requests). `--no-llm` runs only the free
  scenarios (about 1 minute), `--model <id>` picks a cheaper model for the turns.
- `model-overflow` runs only with `--overflow` (or `--only model-overflow`): it fills a conversation up to the
  whole window of the smallest model, so it costs a few very large requests and one compaction.
  `--overflow-target`, `--overflow-source` and `--overflow-tokens` choose the models and the size.
- `node probe.mjs --list` shows the scenarios; `--only a,b` and `--skip a,b` select them; `--agent <name>` picks
  the company agent for the `agents` scenario.
- `--migration` runs only the scenarios added for the ACP to SDK migration (marked `[mig]` in `--list`; the table
  under "Migration scenarios" below). They send about 50 prompts and run five compactions, in about 30 minutes, of
  which `permission-wait` waits 5.5 minutes (`--permission-wait <seconds>` changes it). A full run without
  `--migration` includes them; `--only` wins when both are given.

## Results

`results/<time>/` (ignored by git):

- `report.md`: the summary. PASS and FAIL are verdicts, INFO is a fact to read.
- `report.json`: everything that was recorded.
- `events/*.jsonl`: samples of the session events per scenario (the app's event layer would be built on them).
- `events-raw/*.jsonl`, only with `--raw-events`: every event, **not sanitized** (see below).

The report is written after every scenario, so an interrupted run still leaves its results.

**Read the report before it leaves the machine.** In `report.md`, `report.json` and `events/`, tokens, account
names, system prompts and the titles of your real sessions are cut, long texts are shortened. Names of agents, models, MCP servers, skills and plugins, folder
paths and the first 200 characters of tool arguments stay in it.

### Raw events and test fixtures

`--raw-events` also writes `events-raw/*.jsonl`: every event as the SDK delivered it, with nothing cut (system
prompts, whole tool output, account figures, the service's request ids). These files are the input of the app's
test fixtures and **must not leave the machine as they are**. Keep them under `results/` (ignored by git): with
`--out` somewhere else nothing keeps them out of a commit.

`node make-fixtures.mjs results/<time> [--only a,b] [--out <dir>] [--name raw=fixture] [--login <copilot login>]
[--repo <owner>/<name>,...|none] [--deny word,word]` turns them into `electron/test/fixtures/sdk/events/<name>.jsonl`:

- It drops what the app never reads and what is Copilot's own text, removes quota snapshots and the service's
  request ids, writes the home folder as `~` (also where a streamed answer, thought or tool argument cut the path
  between two pieces), and replaces the folder, repository, branch and commit of the session by placeholders.
- It writes all fixtures or none. It refuses when a file still holds the user name, the machine or domain name,
  the Copilot login, the git user name or e-mail, the owner of `origin`, a token, a request id of the service or
  an e-mail address. `--deny` adds words: on a company PC add the organisation and the repository name. It stops
  when the CLI's config file gives no Copilot login (no file, another `COPILOT_HOME`, a login by token) and
  `--login` did not name one, and when the folder the probe ran in (`report.json`, `meta.cwd`) is not on this
  machine (or was removed): its repository's owner and name are then given with `--repo <owner>/<name>`, several
  with commas (`--repo none` when it had no `origin`). A folder that can be read is looked at in any case. The
  deny words and the secret shapes are also looked for in the joined text of every stream.
- Two raw files that give the same fixture (the same scenario in two results folders) are refused: name one
  folder, or choose with `--only`. An `--only` name that no raw file gives is refused too.
- A raw file without a fixture name is listed and skipped; `--name <raw>=<fixture>` names it, or gives a second
  fixture of a scenario its own name (`--name tool-shapes-tool-shapes=tools-edit-<model>`).

The script cannot know every name that matters to you. **Read the diff of the fixture folder before you commit
it.** The fixture folder's README lists the fixtures and the ones still missing. After making fixtures again, run
`node --test electron/test/sdk-fixtures.test.mjs` from the repository root.

## What it covers

| Scenario | In the app today | Hypothetical |
|---|---|---|
| `env`, `runtime-variants` | start `copilot` (also an npm `copilot.cmd`), login | bundled runtime, runtime over TCP, in-process runtime, protocol mismatch between SDK and CLI |
| `acp-baseline` | what ACP offers: agents, models, modes, commands | |
| `discovery` | company agents, MCP servers, skills, instructions of the repository | which session options make the SDK see them; managed (company) settings |
| `inventory` | extensions (the relay extension), plugins, commands | every read-only RPC the SDK has |
| `sessions` | session list, files in `session-state` | several sessions in one runtime process, our own session IDs |
| `models`, `modes` | model, context tier, plan / autopilot, allow-all | context tier without a process restart, reasoning effort |
| `turn` | streaming, usage, `events.jsonl` on disk | |
| `agents` | select a company agent | agents passed inline or from an explicit folder |
| `prompts` | session prompt through `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` | per-session prompt (`instructions.directories`, `systemMessage`) |
| `permissions` | approve, reject, late answer | reject with feedback, remember for the session, answer through RPC, no handler |
| `mcp` | relay MCP over HTTP with headers | |
| `abort`, `queue` | cancel, queue during a turn, take back | steering into a running turn |
| `resume`, `crash` | resume after an app restart | the same session through ACP and the SDK, runtime killed mid-turn |
| `history` | fork and cut (today by editing `events.jsonl`) | native `sessions.fork` and `history.truncate` |
| `attachments`, `subagents` | pasted images, sub-session tree | file attachments |
| `ask-user` | | questions from the agent to the user |
| `model-overflow` | change the model of a session whose conversation is bigger than the new model's window (through ACP the app gets no question and no error) | the SDK's `confirmation_required` answer and the decisions: cancel, long context, compact |
| `cleanup` | delete a session (today by removing files) | native `deleteSession` |

Not covered: client mode `"empty"` (meant for multi-user servers), OAuth for MCP servers, BYOK providers, remote
(cloud) sessions.

### Migration scenarios

They answer the questions the SDK's type definitions left open for the migration plan
(`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`, tasks 0.3; what each one must show is in section 5 of
`docs/superpowers/specs/2026-12-02-sdk-api-notes.md`). Run them alone with `node probe.mjs --migration --cwd <repo>`.

| Scenario | The app does today | The question for the SDK |
|---|---|---|
| `list-metadata` | reads `workspace.yaml` of every session for the sidebar | does `rpc.sessions.list` give name, summary and folder, and how fast |
| `rename` | sends a `/rename` prompt | `name.set`, a name at creation, the name in the list and after a resume |
| `tier-persist` | restarts the process to change the context tier | is the tier kept across a resume and a runtime restart; a tier-only change |
| `tool-shapes` | builds tool cards and diffs from ACP tool updates | which fields a read, create, edit, search, shell and delete carry (`toolTitle`, `fileEdits`, `detailedContent`, the diff of a write request) |
| `prompt-resume` | passes the session prompt through an environment variable at process start | does a changed `systemMessage` or instruction folder apply on resume; `options.update` on a live session |
| `permission-wait` | a permission card may wait for minutes | an answer after 5.5 minutes through the handler, through RPC after `no-result`, and through RPC on a session without a handler |
| `permission-abort` | Stop with a permission card on screen | what `abort()` does to an open request, and whether the session works afterwards |
| `steering-tools` | cancels the turn and sends the new message | `mode: "immediate"` and `queue.sendNow` during tool calls; `interruptMainTurn({ flushQueued: true })` |
| `cut-positions` | cuts `events.jsonl` before a message, before its reply, after its reply | the same three positions through `sessions.fork` and `history.truncate`, also after a compaction |
| `compact` | sends a `/compact` prompt and waits for the word "Compacted" | `history.compact`: result, events, context kept, during a running turn |
| `slash-commands` | sends the command as prompt text | `commands.list` for the popup, `commands.invoke`, `commands.enqueue`, and what a prompt `/compact` does |
| `turn-error` | a failed prompt ends the turn with an error | what a failed turn of the main agent sends (the model is switched to an id that does not exist) |
| `subagent-background` | background sub-agents, linked to their task by the `agent_id` line of `read_agent` | a `task` in background mode: `executionMode: "background"`, the tool call returns at once with the `agent_id`, and the line `read_agent` answers with |
| `plan-mode` | shows the plan from ACP `plan` updates | where the plan and the to-do list are; the request to leave plan mode with a handler, answered through RPC, and left unanswered |
| `attachments-limits` | | an image for a model without vision; images of 2.3 MB and 8.3 MB, next to the limits the models declare |
| `runtime-death` | one process per session | the shared runtime (headless, TCP, token, as the app will start it) dies with two sessions connected |
| `two-runtimes` | | one session open in two runtimes, and through ACP at the same time in both directions (`checkInUse`, `alreadyInUse`) |
| `delete` | removes the folder and the rows of `session-store.db` by hand | does `deleteSession` remove both (rows counted in `sessions`, in every table with a key to it and in the search index); a connected session; `bulkDelete` |

`model-overflow` (opt-in) also checks the session after a runtime restart, and `runCompactionPreflight`.

- `slash-commands` lists the commands in the repository under `--cwd` (names and kinds only, read-only session).
  `--invoke a,b` also invokes those commands there with no input, to see the kind of result each returns; the report
  keeps the kind, the field names and the length of the returned text, not the text. A command may act: name only
  commands you know to be harmless.
- A scenario with lettered parts keeps going when one part fails: the failed part is a FAIL named
  "... the part failed", with the error.
- `runtime-death` starts the installed Copilot CLI itself (`--headless --port 0`), also when the run uses the
  bundled runtime; without an installed CLI it is skipped.
- `node selftest.mjs` runs these scenarios against a fake SDK in about a minute, with no install, no Copilot CLI and
  no network. It catches crashes in the scenarios themselves; it proves nothing about Copilot.

## If it stops early

- `Cannot load @microsoft/copilot-sdk`: `npm install` did not finish (registry or proxy).
- `runtime-variants` fails for every variant: the report holds the error of each one. `--runtime bundled` forces
  the runtime that came with the SDK, `--cli <path>` names another CLI.
- A scenario hangs: Ctrl+C once finishes it and runs the cleanup; `--turn-timeout <seconds>` changes the limit.
- Sessions left behind after a hard stop are named in `report.json` under the scenario that created them; the next
  full run does not remove them.

## Cache TTL and compaction cost (`cache-ttl.mjs`)

A separate, smaller check: how long the Copilot CLI keeps the prompt cache per model, and whether a compaction costs
a premium request. It needs only Node and the installed Copilot CLI (no `npm install`).

For an agent asked to run it, from the root of this repository:

```
git pull origin main
cd scripts/sdk-probe
node cache-ttl.mjs
node cache-ttl.mjs --live
npm install
node cache-ttl.mjs --quota
```

- `node cache-ttl.mjs` is free: it only reads the session history in `COPILOT_HOME` (`~/.copilot/session-state`,
  the newest 300 sessions; `--sessions <n>` changes it).
- `node cache-ttl.mjs --quota` is free too: it asks the account how it is billed (`account.getQuota` through the
  SDK, so `npm install` must have run here once). `tokenBasedBilling = true` on a pool in use means usage is billed
  by tokens (AI credits); `false` means it counts requests.
- `node cache-ttl.mjs --live` sends nothing either: it lists the models. Run the paid test only when the owner asks,
  with a Claude model from that list: `node cache-ttl.mjs --live --model <id>`. It sends two prompts and `/compact`
  in a temporary folder (2 premium requests × the model multiplier), then removes the test session (`--keep` keeps it).
- Show the owner the whole output. It is also saved to `results/cache-ttl-<time>.md`, which git ignores. It holds
  model names, endpoints and numbers only.

What to read in it: `cacheTtlSeconds` per model (300 means the cache lives 5 minutes), and in the compactions
table the `premium Δ` of the rows with "no turn in between" (0 means the compaction did not cost a premium request).

Before running it:

- Node 18 or newer (`node --version`).
- The script starts `copilot` from `PATH`, like the app does by default. If the app uses another command
  (Settings → Copilot command, or `COPILOT_PATH`), pass the same file: `--cli C:\path\to\copilot.exe` (an npm
  `copilot.cmd` works too).
- It reads the history from `COPILOT_HOME`, or `%USERPROFILE%\.copilot` when it is not set. If the app runs with
  another `COPILOT_HOME`, set the same value in the shell first (PowerShell: `$env:COPILOT_HOME = "D:\copilot-home"`).

If it fails:

- `Cannot load @microsoft/copilot-sdk` (`--quota` only): `npm install` in `scripts/sdk-probe` did not run or failed.
- `Cannot read …\session-state`: wrong `COPILOT_HOME` (see above).
- `Session history: 0 of 0 sessions`: same cause, or Copilot has never been used under this account.
- "No checkpoint with modelCacheState found": the CLI is too old to record the TTL (`copilot --version`; it was
  seen with 1.0.116). The live test needs the same.
- `timeout after … ms: ACP initialize` or `copilot --acp exited`: the CLI does not start from this shell (not logged
  in, wrong `--cli`, proxy). Run `copilot --version` and `copilot` once by hand to check.
- `unknown model <id>`: copy the id exactly as `--live` lists it.
- `Could not remove …`: the test session stayed in `session-state`; delete that folder by hand or from the app.

## Context meter on load (`context-on-load.mjs`)

Why the header meter of a reopened session can show much more than the next turn really sends (for example 120k on
open, 40k after one short message). It is free: it only reads the session history, sends nothing, and needs no
`npm install`.

For an agent asked to run it, from the root of this repository:

```
git pull origin main
cd scripts/sdk-probe
node context-on-load.mjs
node context-on-load.mjs <session-id>
```

- The first command scans the newest 100 sessions in `COPILOT_HOME` (`--sessions <n>` changes it). The second
  shows every run of one session; the owner gives the id (the app shows it in the session header and menu). Several
  ids can be given at once.
- For every reopen it runs the app's own `readLastContext` (`electron/usage.mjs`) on `events.jsonl` as it stood
  before that reopen, and compares it with the `inputTokens` of the first model call after it. A difference above
  ±20% (`--threshold <pct>`) is marked **MISMATCH**.
- Under each reopen, the "between" lines list what changed the context in between: a compaction or truncation left
  after the last call of the closed run, and a model change, compaction, truncation or cleared context before the
  first call of the reopened one.
- Show the owner the whole output. It is also saved to `results/context-on-load-<time>.md`, which git ignores. It
  holds event types, model names, times and token counts only: no prompts, answers, summaries or file names.
- Set `COPILOT_HOME` first if the app runs with another one (PowerShell: `$env:COPILOT_HOME = "D:\copilot-home"`).

What to read in it: `compaction_start` / `compaction_summarized` with no `compaction_complete` before the shutdown,
or a `truncation` before the first call, means the history changed size at the reopen and the shutdown figure is
stale. A **SIZE DIFFERS** mark means the window size changed (model or tier switch).

## replay-vs-file.mjs

Which messages of `events.jsonl` does `session/load` replay as `user_message_chunk` / `agent_message_chunk` text
(content search: `phase: "commentary"` messages, and messages from before a compaction). Free: it only loads sessions
over ACP and sends no prompt.

```
cd scripts/sdk-probe
node replay-vs-file.mjs
node replay-vs-file.mjs <session-id> [<id>...] [--fallback-cwd <dir>]
```

- Default: the newest 20 sessions (`--sessions <n>`). A session whose `cwd` (from `workspace.yaml`) no longer exists
  is skipped and listed, unless `--fallback-cwd <dir>` gives a folder to load it with.
- Per session and in total: file messages (no sub-agent events, no keep-alive prompts) found / not found in the
  replay, split by kind, `phase` and before/after the last `session.compaction_complete`.
- `--make-compacted` creates a session in a temp folder and sends two prompts and `/compact`: it costs AIU, use it
  only when asked.
- The report goes to `results/replay-vs-file-<time>.md` (ignored by git): counts only, no message text.
