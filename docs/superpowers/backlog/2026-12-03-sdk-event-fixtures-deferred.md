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

That fix round was not reviewed again.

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

## B. Window and wording

Nothing: the task has no user interface.

## C. Small behaviour

1. `make-fixtures.mjs`, `denyWords`: words are matched as substrings. A user name that is a common word (`user`,
   `admin`, `dev`) refuses every fixture. That is loud and safe, but the only way out is to rename nothing and
   give up; a `--allow word` option would be the fix. Words of one or two characters are ignored.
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
