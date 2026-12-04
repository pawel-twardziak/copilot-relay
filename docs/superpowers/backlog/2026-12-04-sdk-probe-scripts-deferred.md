# SDK probe without ACP (plan task 7.2): deferred findings

Branch `chore/sdk-probe-scripts`, on `feat/sdk-backend` (b5bbb73). Plan task 7.2 of
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md` (row T5 of section 2.4): "`scripts/sdk-probe`: port
`cache-ttl.mjs --live` and `replay-vs-file.mjs` to the SDK or delete them; README." The plan's check, "no `--acp` in
`scripts/`", is met here for `scripts/sdk-probe/` only: `scripts/ui-check/` still drives the scripted ACP agent
until tasks 3.31 and 3.33. `grep -rn -- "--acp\|AcpConnection\|class Acp" scripts/sdk-probe` finds nothing.

**What the branch does, per script:**
- **`cache-ttl.mjs --live`: ported to the SDK.** The cache keeper times its pings and its compaction by the TTL the
  CLI records (`modelCacheState` of `session.usage_checkpoint`, read by `electron/usage.mjs`), and its cost case
  rests on a compaction costing no premium request, which was measured only for `/compact` over ACP
  (`docs/superpowers/specs/2026-11-25-cache-keeper-design.md`). `live()` (cache-ttl.mjs ~326) now runs as the app:
  `createCopilotRuntime().acquire(command)` (the app's headless TCP start, command from `--cli`, else
  `resolveCommand`), `client.getStatus()`, `client.listModels()`, `client.createSession(sessionOptions({ cwd,
  onEvent, create: true }))`, `session.rpc.model.switchTo({ modelId, requireAvailable: true })`, two
  `session.sendAndWait()` turns, `session.rpc.history.compact({ customInstructions: compactText({ parent: false })
  })`, `session.disconnect()`, a wait of up to 15 s for `session.shutdown` in `events.jsonl` (`fileHolds`, ~317),
  the report, `client.deleteSession()`, `runtime.stopAll()` and `killAllSync()`. The free scan and `--quota` are
  unchanged; `loadSdk()` (~265) is shared by `--quota` and `--live`.
- **`replay-vs-file.mjs`: deleted.** It compared `events.jsonl` with what ACP's `session/load` replayed (content
  search: `phase: "commentary"`, messages before a compaction). The replay is the app's own now (`getEvents()`
  through the translator), and what `getEvents()` returns was measured for the design (section 3.6 of
  `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`: the file's events in order, also those before a
  compaction).
- **The ACP baseline: removed.** `Acp` and `summarizeConfigOptions` of `lib.mjs`, `G.acp` of `core.mjs`, the
  `acp-baseline` scenario, the ACP checks of `discovery`, `sessions`, `models` and `modes` (scenarios-free.mjs), of
  `resume` (scenarios-llm.mjs ~408), step 6 of `model-overflow` (~616; the steps after it are renumbered 6, 6b, 7)
  and `cleanup` (~846), both ACP directions of `two-runtimes` (scenarios-migration.mjs ~1219), the `--acp` exit of
  the selftest's fake runtime, and the ACP command in `package.json`'s description. `discovery` (scenarios-free.mjs
  ~177) used ACP's agent list as its reference; its verdict is now "enableConfigDiscovery: true (the app's option)
  shows every custom agent another option set shows" (~227), against the union of what its option sets show.
- **README:** the intro, the two scenario tables (their middle column is "before the migration", ACP comparisons
  gone), the cache-ttl section (the SDK live test, "not run since the port", its failure messages), and a new
  section "Removed after the migration" with the reasons above.

**What ran (all free):**
- `node selftest.mjs` (the 18 migration scenarios against the fake SDK): 0 crashed; 3 FAIL in `turn-error`, the
  same 3 on b5bbb73 (D2).
- `node probe.mjs --list`, and `node --check` on every script.
- `node probe.mjs --only discovery` (with `runtime-variants` and `cleanup`) twice on the dev PC (Windows 11 ARM64,
  CLI 1.0.119, SDK 2.0.1, Copilot Pro), `--cwd` an empty scratch folder, `COPILOT_RELAY_MANAGED=1`: 0 failed
  checks. The second run had a scratch `.github/agents/*.md`: the new verdict PASS 1/1; default options 0/1,
  `enableConfigDiscovery: false` 0/1, `agents.directories` 1/1. `cleanup` deleted 5 of 5 sessions, none left on
  disk or listed; the temp root was removed. The worktree has no `scripts/sdk-probe/node_modules`: the run used the
  main checkout's install through a loader hook in the session's scratchpad (`NODE_OPTIONS=--import=...`), nothing
  was installed and nothing was added to the worktree.
- `cache-ttl.mjs --live` against a fake SDK and a fake runtime (a `.cmd` that prints the port line) in the session's
  scratchpad, not kept: the model list; `--model` (the calls in the app's order with the app's options, the report
  with its compaction row, the session deleted); an unknown model; a compaction that throws (ERROR, exit code 1,
  session deleted, temp folder removed). No fake runtime process was left.

**Not run:** anything that sends a prompt: `cache-ttl.mjs --live --model`, and, against Copilot, the scenarios that
lost ACP parts and send prompts (`resume`, `model-overflow`, `two-runtimes`; the selftest ran `two-runtimes` against
its fake). `env` was not run (it reads the SDK's `package.json`
from the probe folder, which this worktree does not have).

## A. Worth doing first

1. **`cache-ttl.mjs --live` has not run against Copilot since the port** (`live()`, cache-ttl.mjs ~326).
   Analysis: the fake run proves the order of the calls and the cleanup, not Copilot's answers. Open: (a) whether
   the `session.shutdown` that the compaction's premium Δ is read from reaches `events.jsonl` after
   `session.disconnect()` (the `turn` fixture shows one delivered at a disconnect; that it is stored within 15 s in
   this flow is not measured; without it the Δ shows `?` and the script says so); (b) whether `history.compact`
   costs a premium request (the keeper design measured 0 for 8 clean `/compact` over ACP); (c) whether the turns
   stay without tools: the app's permission handler answers `no-result`, so a tool call would wait until the turn's
   300 s limit (the prompts ask for no tool). The SDK runtime does record `modelCacheState` (fixtures: 300 s for
   `claude-sonnet-5.5`, 1800 s for `mai-code-2-flash`). Proposal: one run with a Claude model when the owner next
   measures (`node cache-ttl.mjs --live --model <id>`, 2 premium requests × the multiplier), its numbers compared
   with the keeper design's; if (a) fails, read the file after `runtime.stopAll()` and remove the session folder
   by hand there.
2. **The way back to a previous release is no longer checked by the probe.** The plan's D2 (going back = installing
   the previous release; sessions stay usable "because a session created through the SDK loads through ACP
   **[probe]**") rested on the removed check of `resume` ("A session created through the SDK loads through ACP").
   A later CLI could change what it stores, and nothing here would notice. Analysis: the check needs an ACP client;
   keeping one in the probe is what task 7.2 removes, and the previous release of the app is itself the real ACP
   client. Proposal: when a rollback matters (a release after a CLI or SDK update), open one session made by the
   new app in the previous release by hand; otherwise the guarantee stands as measured with CLI 1.0.115 and 1.0.117
   (the runs of 2026-11-24 and 2026-11-30, whose reports stayed on the company PC). Owner's call.

## B. Window and wording

1. **The keeper's compactions are listed under trigger `?`.** The app's `compact()` (sdk-backend.mjs ~1009) passes
   no `trigger` to `history.compact`, and the SDK's types say such a compaction is stored without one; the scan's
   tables group by trigger (`analyse()`, cache-ttl.mjs ~111), so the keeper's compactions (and the live test's)
   show as `?`. The README says so. The app could pass `trigger: "manual"` (app code, not this task), or the scan
   could name the row.
2. **`--cli` means two things in `cache-ttl.mjs`.** `--quota` needs a file the SDK spawns (`resolveCli`: an `.exe`,
   or the `.js` behind an npm shim); `--live` takes the app's command text and runs it through the shell. The README
   says both; a command with its own arguments works for `--live` only.
3. **Historical ACP wording left in titles and check texts:** `ask-user`'s title ("which ACP does not pass to the
   app", scenarios-llm.mjs ~561), `slash-commands`' check "(what ACP sent as available_commands_update)"
   (scenarios-migration.mjs ~925), and the README's "before the migration" columns. They describe ACP, they do not
   use it.

## C. Small behaviour

1. **`cache-ttl.mjs --live` depends on four app modules** (`electron/copilot-runtime.mjs`, `copilot-command.mjs`,
   `backend/sdk-options.mjs`, `cache-keeper.mjs`, imported in `live()` only) and on the probe folder's own SDK
   install (`package.json` pins 2.0.1, as the app does today). A renamed export or a changed signature in the app,
   or an SDK update of the app alone, shows only when the script runs; no test covers it. Proposal: keep the
   probe's SDK pin in step with `electron/package.json` when the app updates the SDK.
2. **`discovery`'s reference is the union of its own option sets.** An agent that no option set shows (one only ACP
   used to list) goes unnoticed now; before, ACP's list was an independent reference. On the company PC the 48
   agents were seen only with `enableConfigDiscovery: true`. A tie for the "best" options still picks the default
   options first (`G.best`, used by `inventory` and the turn scenarios), as before.
3. **On an error after the test session exists, `--live` writes no report for it** (only `ERROR: ...`) and deletes
   it unless `--keep`. The ACP version left the session and the temporary folder behind on an error (its cleanup
   came after the `finally`).
4. **`process.exit()` at the end of `cache-ttl.mjs`** (~420) is defensive: a client or socket of the live test must
   not keep the script running. The fake runs ended without hanging; whether the real SDK needs it is not known.

## D. Tests and housekeeping

1. **No fake run for the free and turn scenarios.** `selftest.mjs` runs only the migration scenarios. The edited
   free scenarios were checked by `node --check` and `discovery` by the real free run above; `sessions`, `models`
   and `modes` (only removals) and the turn scenarios `resume`, `model-overflow` (only removals) were not run.
2. **3 FAIL of `turn-error` in the selftest are older than this branch:** the fake has no failed turn, so "A failed
   turn reports session.error" and its two follow-ups fail against it; the same on b5bbb73.
3. **Superseded, not edited (history):** `2026-11-27-content-search-deferred.md` item 24 (the matching and options
   of `replay-vs-file.mjs`) and its "Not verified" repeat of that script on the company PC: the script is gone, the
   question moved to the SDK replay (design section 3.6, task 3.6's UI check); `2026-12-02-sdk-probe-migration-
   deferred.md` D2 (the DEP0190 warning from `Acp`): gone with the client.
4. **`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md` row 7.2 and T5** are done by this branch; the plan
   file is not ticked here.
