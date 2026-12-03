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

Its open points are in the lists below, marked (round 2).

**Round 3, the same day:** the account moved to Copilot Pro, so the fixtures that were waiting for the company PC
could be made here. Added: the probe scenarios `turn-error` and `subagent-background` (item A1 below, now done),
the fixtures `subagents` (a sub-agent that works; the old one is `subagents-failed`), `subagents-background`,
`error`, `tools-edit-claude`, `agent-discovered`, a `models` with tier and effort changes, and a test for each.
The first try refused `tools-edit-claude`: a home folder path was cut between two pieces of a streamed thought,
where no pattern saw it. The script now replaces the home folder in the joined text of a stream
(`make-fixtures.mjs`, `cleanStreams`). Open points of this round are marked (round 3).

**Rounds 2 and 3 were reviewed (Opus 5.5, high).** The reviewer read every string of the seven new fixtures,
searched them for the names this machine knows and compared them with the raw files: nothing personal is left,
and the five commands of the fixture README give the 21 committed files byte for byte. Its findings were fixed in
a fourth round:

- the deny step for "the repository the probe ran in" never ran: the report writes the home folder as `~`, so the
  folder was never found. `make-fixtures.mjs` (`probeCwd`) now expands it, stops when a report's folder cannot be
  found on this machine, and takes the repository by hand with `--repo <owner>/<name>` (or `--repo none`); the
  probe no longer cuts `meta.cwd` at 300 characters. No committed fixture was affected (the throw-away repository
  has no `origin`, the other runs used this repository);
- the test now joins the pieces of every stream and checks the joined text for a home folder and the secret
  shapes (`fixture-rules.mjs`, `STREAMS` and `joinedStreams`, shared with the script), so `cleanStreams` has a
  guard: a path cut between two pieces fails the test;
- a piece of a stream is no longer cleaned for the home folder a second time on its own (a piece that ended with
  the folder's name was replaced although the next piece went on with another folder's name);
- `turn-error` reports a refused `switchTo` as the cause and switches back to the model the session had;
  `subagent-background` fails, instead of skipping, when the sub-agent's events carry no `agentId`, and saves its
  events also when the turn times out;
- the "error" test says what it pins (an `originatingMessageId` is there; that it is the id of `send()` is the
  probe's check), and the `tools-edit-claude` test no longer pins the English label of a tool title.

The changed scenarios were not run again against Copilot (a run costs premium requests): `selftest.mjs` runs
them against its fake without a crash. Open points of this round are marked (round 4).

That round was reviewed again (Opus 5.5, high): no blocking finding, the 21 fixtures reproduce byte for byte.
Fixed after it: `turn-error` read the session's model from the wrong field of its own helper's answer, so the
switch back still used `--model`; `--repo` switched off the lookup for every results folder, also for one that
can be read (it adds to the lookup now, takes several repositories, and drops a `.git` ending); the script itself
now looks for the deny words and the secret shapes in the joined text of every stream, with the grouping it
shares with the test (`fixture-rules.mjs`, `streamOf`); the documented command of `agent-discovered` has
`--repo none`, because its throw-away repository is gone.

## A. Worth doing first

1. **(round 3) Three turn shapes still have no fixture** (the two this item named before, `error` and a
   background sub-agent with `read_agent`, exist since round 3).
   - A background sub-agent that **fails** after its task call completed (task 3.3: the only case where
     `subagent.failed` becomes the "Error:" chunk). `subagents-failed` has sync tasks only.
   - A background sub-agent that ends while the main agent is idle: the `system.notification` and the turn it
     starts (task 3.5). `steering-immediate` shows that shape for a background shell, not for a sub-agent.
   - A failed turn that the runtime continues (a rate limit and a request to switch models): `error` is a turn
     that fails before any model request, so it has no `user.message` and nothing after the error.
   - Proposal: for the second, a variant of `subagent-background` whose prompt forbids `read_agent` with `wait`
     and waits for `session.idle`. The first and third cannot be provoked on purpose; the translator's rules for
     them are tested with hand-written events until a real run shows one.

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

10. (round 3) `make-fixtures.mjs`, `cleanStreams`: only the home folder is looked for in the joined text of a
    stream, and only in `assistant.message_delta`, `assistant.reasoning_delta` and `assistant.tool_call_delta`.
    A denied word or a service id cut between two pieces, or a path cut between two `tool.shell_output` events,
    is not cleaned. The deny check then refuses the file; since round 4 it also reads the joined text of the
    three stream types, so a word or a token cut between their pieces is refused too (not cleaned).
11. (round 3) `scenarios-migration.mjs`, `turn-error`: the failure is "model not available", which the runtime
    reports before it records the prompt. A turn that fails in the middle (network, a refusal by the service)
    may look different: a `user.message` first, perhaps no `originatingMessageId`.
12. (round 4) `make-fixtures.mjs`, `probeCwd`: a results folder made on another machine (the company PC), or one
    whose probe folder was removed, does not resolve here, so the script stops and asks for `--repo`. The
    repositories given there are denied for every results folder of the call.
15. (round 4) `make-fixtures.mjs`, `probeCwd`: a report from another machine whose folder path also exists on
    this one resolves to this machine's folder, so this machine's `origin` (or none) is taken, without a stop.
    The report does not record which machine made it. A hand-edited relative `meta.cwd` resolves against the
    current folder (the probe always writes an absolute path).
13. (round 4) `make-fixtures.mjs`, `denyWords`: a probe folder that exists and has no `origin` adds nothing and
    says nothing. A repository whose remote has another name than `origin` is in that case too.
14. (round 4) `scenarios-migration.mjs`, `subagent-background`: when the model never calls `read_agent`, the
    background sub-agent may still run when the session is closed. Whether the runtime stops it was not looked at.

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
8. (round 3) The new scenarios ran once each, on one model (`claude-haiku-5.5`), on Windows. `selftest.mjs` runs
   them against its fake SDK without a crash, but the fake has no failing turn and no background mode, so three
   checks of `turn-error` fail there by design.
9. (round 3) The fixtures now come from four probe runs and two account plans (the fixture folder's README lists
   the commands). Making all of them again needs all four results folders, which are not in git; a fresh run on
   one plan gives other ids and texts, and the tests are written to survive that, not the files' bytes.
10. (round 4) Not verified by any run: the two changed scenarios on another model, on Linux or macOS, or on a
    runtime that validates the model id in `switchTo` (the scenario then reports that as its one failed check);
    the deny step for a probe folder outside the home folder with a real `origin` (no such run exists).
11. (round 4) `electron/test/sdk-fixtures.test.mjs`, the stream check: it looks for a home folder and the secret
    shapes in the joined text. A denied word (a login, a host) cut between two pieces is found by the script,
    which knows the words, and not by the test, which does not.
12. (round 4) The test refuses any `X:\Users\…` path in a fixture, per line and in a joined stream, also a
    harmless one (`C:\Users\Public`, an example path the model writes). Such a fixture has to be made again
    or the rule narrowed.
