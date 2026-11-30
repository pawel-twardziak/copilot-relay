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

## Results

`results/<time>/` (ignored by git):

- `report.md`: the summary. PASS and FAIL are verdicts, INFO is a fact to read.
- `report.json`: everything that was recorded.
- `events/*.jsonl`: samples of the session events per scenario (the app's event layer would be built on them).

The report is written after every scenario, so an interrupted run still leaves its results.

**Read the report before it leaves the machine.** Tokens, account names, system prompts and the titles of your
real sessions are cut, long texts are shortened. Names of agents, models, MCP servers, skills and plugins, folder
paths and the first 200 characters of tool arguments stay in it.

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
