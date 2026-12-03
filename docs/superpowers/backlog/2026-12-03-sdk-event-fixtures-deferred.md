# SDK event fixtures (task 0.2): deferred findings

Branch `feat/sdk-event-fixtures`, reviewed 2026-12-03 (Opus 5.5, high). The review's two blocking findings and
most of the others were fixed on the branch before the merge:

- request ids of the GitHub service were still in the fixtures (`providerCallId`, an error text, two
  `requestId`s): now replaced everywhere and refused by the script and the test;
- the Copilot login was never read (the CLI's config file has `//` comment lines): now read, and the script stops
  when it cannot read it; the git identity, the owner of `origin` and the domain name joined the deny list;
- where the session ran (`context` of `session.start`) is a placeholder; opaque `reasoningId` blobs are hashed;
- the script writes all fixtures or none, reports a bad line, lists raw files without a fixture name, has `--name`;
- the raw write of the probe has its own error message, and the run's last line names the unsanitized folder;
- test assertions that could pass on a broken fixture were tightened.

That fix round was reviewed again (Opus 5.5, high). The reviewer walked every key and value of the 16 fixtures
against the raw run and found no personal value and no service id left. Its findings were about the script on
another machine, and were fixed in a second round:

- two raw files that give one fixture are refused (they used to overwrite each other); an unknown `--only` name is
  refused;
- `--deny` no longer switches off the "no login" stop: `--login` names a login, and a missing config file stops too;
- the service's ids are replaced by their exact values in every text of the event that carries them, the
  `requestId` of a compaction always, and whatever follows "Request ID:" in a text; the shape pattern is narrower
  (five groups, the last of eight digits), so it no longer eats other colon-separated hex;
- the deny list gained the labels of the DNS domain, the hosts of the Copilot config and their first label, the
  parts of a managed login (`name_org`), the git name without diacritics, and the `origin` of the repository the
  probe ran in (`report.json`, `meta.cwd`);
- every text field of `context` is a placeholder except an allow-list (`hostType`);
- the lists moved to `scripts/sdk-probe/fixture-rules.mjs`, which the script and the test both read; the test
  checks every `context` field, every `reasoningId`, the `requestId` of a compaction and the secret shapes.

The second round was not reviewed again. Its open points are in the lists below, marked (round 2).

## A. Worth doing first

1. **No probe scenario produces the two fixtures the translator still needs.**
   - `error`, a failed turn of the main agent (task 3.5, rule for `session.error` in section 3.5 of the design):
     no run has shown a root `session.error`, so whether `session.idle` follows it is unknown.
   - A background sub-agent and `read_agent` (task 3.3): the `subagents` scenario asks for sync tasks only.
   - Proposal: two small scenarios in `scripts/sdk-probe/scenarios-migration.mjs`. `turn-error`: a turn after
     `model.switchTo` to a model id that does not exist (without `requireAvailable`), which the earlier runs showed
     is accepted; record the events to the end. `subagent-background`: a prompt that asks for a background task and
     then for its result. Both need an account where sub-agents and several models work, so they are written here
     and run on the company PC together with the command in the fixture folder's README.

2. **The deny list is only as good as the names this machine knows** (`make-fixtures.mjs`, `denyWords`).
   On the company PC the organisation, the repository and internal host names are not in it unless `--deny` names
   them; the placeholders for `context` cover the known fields only. Paths in tool arguments and tool output keep
   everything below the home folder (a project folder name, a file name).
   - Proposal: when the fixtures are made on the company PC, run the probe with `--cwd` on a throw-away clone in a
     neutral folder, pass `--deny`, and read the diff. Consider a `--deny-file` kept outside the repository.
   - (round 2) The folder names of the probe's `--cwd` are not denied when it lies outside the home folder: a
     list of path segments would hold words like `src` and refuse every file. Only the `origin` owner and name of
     that repository are denied. A project folder name outside home therefore stays in tool arguments.
   - (round 2) Not verified by any run: an enterprise login or host, a domain-joined `USERDNSDOMAIN`, a session
     over the websocket transport whose error text or compaction carries a request id in UUID form (the exact-value
     and "Request ID:" rules are written for it, no raw file has one).

## B. Window and wording

Nothing: the task has no user interface.

## C. Small behaviour

1. `make-fixtures.mjs`, `denyWords`: words are matched as substrings. A user name that is a common word (`user`,
   `admin`, `dev`) refuses every fixture. That is loud and safe, but there is no way around it short of editing
   the script; a `--allow word` option would be the fix. Words of one or two characters are ignored. (round 2)
   The new words make this more likely: a part of a managed login or a DNS label can be a common word.
2. `make-fixtures.mjs`, `homePattern`: the home folder is recognised with `\` or `/` separators, escaped any
   number of times. Not recognised: URL-encoded paths, MSYS (`/c/Users/…`) and WSL (`/mnt/c/…`) spellings, 8.3
   short names, UNC paths. Such a spelling would still be refused by the deny list as long as the user name is
   part of the path, so nothing leaks; the file is refused instead of cleaned.
3. `make-fixtures.mjs`, `THINNED`: only the first three `assistant.tool_call_delta` events of a file are kept, so
   the streaming of a later tool call's arguments is not in any fixture. The design does not read these events; a
   feature that shows arguments while they stream would need `--keep-deltas` or a fixture of its own.
4. Random ids stay as the SDK made them (`sessionId`, `interactionId`, `accounting.sourceSessionId`, message and
   tool call ids, the session-state folder in the plan file's path). The reviewer could not tell whether the
   service can map an `interactionId` to an account. If that matters, remap them consistently per file.
5. `probe.mjs --raw-events` with `--out` outside `results/` writes the raw files where `.gitignore` does not
   cover them. The README says so; the probe does not warn.
6. (round 2) `make-fixtures.mjs`, `--name`: it keys on the raw file name only. The same scenario in two results
   folders is refused, and cannot be given two fixture names in one call; run the script once per folder with
   `--only`. A `--name <folder>/<raw>=<fixture>` form would lift that.
7. (round 2) `make-fixtures.mjs`, `origin`: an Azure DevOps URL gives the owner `_git`, so the organisation of such
   a remote is not denied. `--deny` is the way until the pattern knows that host.
8. (round 2) `fixture-rules.mjs`, `SERVICE_ID`: text that happens to be five colon-separated groups of upper-case
   hex with a last group of eight digits is still rewritten. No such text was in any run.
9. (round 2) `fixture-rules.mjs`, `REQUEST_ID_IN_TEXT`: everything after "Request ID:" up to a space is replaced,
   also when a model writes those words in its own answer. Harmless in a fixture, but the text then differs from
   what the model said.

## D. Tests and housekeeping

1. `electron/test/sdk-fixtures.test.mjs`, test "tools-edit": it requires exactly the edit kinds `create`, `delete`,
   `edit` and a permission request for every tool, which is this run's script. A regeneration with a model that
   skips a step fails the test; the answer is a fixture of its own (`--name`), not a looser test.
2. The test file and the fixture README name `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`, which
   arrives with the next merge (branch `docs/acp-to-sdk-design`). If that spec is renamed, both references move.
3. The test ran on Windows only. It reads files and has no path logic, but the Linux CI run is still to come
   (`git` may check the fixtures out with other line ends; the test splits on both).
4. The fixtures of the two raw files without a name (`permission-abort-permission-abort-rpc`,
   `steering-tools-steering-sendnow`) were left out on purpose: the same facts are in `permission-pending` and
   `steering-immediate`. Add them with `--name` if a task needs them.
5. `scripts/sdk-probe/selftest.mjs` does not exercise `--raw-events` (it has its own runner); the option ran in
   the real run `20261202-234341` only.
6. (round 2) `make-fixtures.mjs` has no test of its own. Its refusals (duplicate fixture, unknown `--only`, no
   login, a bad line) were checked by hand on 2026-12-03; the fixture test only proves that the committed files
   are clean and that a re-run gives the same bytes when someone runs it.
7. (round 2) The test's blob check (`"[A-Za-z0-9+/]{65,}"`) would also refuse a legitimate value of 65 or more
   letters and digits without any other character. None exists today.
