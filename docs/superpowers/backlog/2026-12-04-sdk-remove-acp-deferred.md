# Deleting the app's ACP code: deferred findings

Branch `feat/sdk-remove-acp`, on `feat/sdk-backend` (2f22e97). Task 3.33 of the ACP to SDK plan
(`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`, inventory items B1, B2, B5, B6, B9, B16, T1, T2): the
app's ACP code is deleted. The owner decided (2026-12-02) there is no backend switch and no ACP fallback. The design
(`docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md`) has a "Task 3.33" note at the end of section 2.

What went:
- Modules: `electron/backend/acp-backend.mjs`, `electron/acp.mjs`, `electron/session-list.mjs`.
- `electron/history.mjs`: the writers (`forkSession`, `truncateSession`, `deleteSession`, `purgeDeleted`,
  `forgetInStore`) and their helpers (`cutIndex`, `countFrom`, `describeCut`, `normalize`, `userIndex`,
  `withoutFolderLine`, `jsonl`, `yamlQuote`, `yamlSet`, `renameRetry`, `TRASH`, `FTS_TABLES`, `NOT_FOUND`). The
  readers stay (`readEvents`, `countUserMessages`, `messageTimes`, `extractMessages`, `searchMessages`,
  `sessionCreatedAt`, `sessionDir`, ...).
- `electron/context-tier.mjs`: `tierArgs`, `nativeContextOption`, `nativeValueFor`, `nativeTierOf`, `followedTier`.
- `electron/session-prompts.mjs`: `instructionsEnv`, `INSTRUCTIONS_VAR` (the prompt folders stay: the SDK path's).
- `electron/permission-route.mjs`: the ACP title rule (`isRelayTool(title)`); a card is the relay's only by `relay`.
- `electron/main.mjs`: `closeAndWait`, `LINGERING` and every `backend.lingering` refusal; the ACP truncate path
  (countFrom, close, `backend.truncate`, reload); the `{ stuck }` answer of a delete; `kill()` in `stopHandle`;
  `close({ wait })`; `toolTitles`; `canSetContextTier`; `res.reopen` of a live tier switch; the checks of
  `capabilities.commands`, `capabilities.steering`, `capabilities.nativeHistory`, `typeof answerQuestion /
  answerPlanExit / reloadMcp`, `"currentAgent" in handle`; `backend.settingsChanged`, `backend.purgeDeleted`,
  `backend.waitForExits`.
- `electron/renderer/app.js`: the `{ stuck }` branch of a delete. `scripts/ui-check/checks.mjs`: the asserts on it.
- Tests and fixtures: `acp.test`, `acp-backend.test`, `session-list.test`, `scripted-agent.test`,
  `fixtures/acp/{fake,graceful,stubborn,scripted}-agent.mjs`, and the tests of the deleted functions in
  `history.test`, `context-tier.test`, `session-prompts.test`. `electron/package.json` `build.files` lost `acp.mjs`
  and `session-list.mjs`.

**`configNotApplied` (task 4.1's) is untouched**, with its caller in `app.js` and its doc in `commands.js`, and so is
the SDK handle's `capabilities` getter (`sdk-backend.mjs` ~462), which 4.1 edits. The broker (`src/`, `server.mjs`)
has no ACP code left to delete: `src/sdk-agent.mjs` replaced the ACP agent in Phase 6 (see C5 for the two
compatibility names).

## A. Worth doing first

### A1. A user-visible line still says "over ACP"

Analysis: `promptBlocks` (`electron/main.mjs` ~979) adds the notice "This Copilot CLI does not accept images over
ACP; image mentions were sent as text only." when `imagesSupported` is false. On the SDK path that is the handle's
`capabilities.images`, which is false when the session's model says `supports.vision === false`
(`sdk-backend.mjs` `#vision()` ~1059). So the line is reachable today and names the wrong cause (the model, not the
CLI or the protocol). The doc comment above it (~962, "Build the ACP prompt") and the mention comment (~910-911,
"over ACP ... ACP image blocks") are stale too. It is wording, so it was left to task 7.1.

Proposal (7.1): "The model of this session does not take images; image mentions were sent as text only.", the doc
comment "Build the prompt's blocks", and the mention comment without ACP. A unit test of `promptBlocks` cannot load
main.mjs; a text test in `main-sdk-backend.test.mjs` that the line names the model is enough.

### A2. Capability flags main no longer reads

Analysis: after this task main reads `capabilities.images` and `capabilities.liveContextTier` of a handle (and 4.1
reads `modelConfirmation`). `nativeHistory`, `commands` and `steering` are always true and read only by two tests
(`sdk-backend-commands.test.mjs` ~47, `sdk-backend-orders.test.mjs` ~1799) and a comment (`sdk-backend.mjs` ~2046).
They were kept so that this branch does not touch the getter task 4.1 is changing in parallel.

Proposal: after 4.1 merges, remove the three flags from the getter and the two asserts. `backend.steering` and the
`steerAvailable` answer of `settings:get` (main ~1975) are a different case: they are the window's IPC contract, and
the window disables the option without them (`app.js` ~5044, "the ACP path has no such queue"). Either keep them as
the backend's say (one line each) or drop them with the window's disabled branch in the same change; 7.1 decides
with the wording of that comment.

### A3. The delete answer's `leftover` and `store` are always empty

Analysis: the SDK backend's `delete()` answers `{ leftover: null, store: {} }` ("today's shape, with nothing left
behind", `sdk-backend.mjs` ~2122-2134). The window still words both (`app.js` ~4456-4457): "some files could not be
removed yet (retried on the next start)" and "its entry in session-store.db could not be removed". The first is no
longer true: the retry on the next start was the ACP backend's `purgeDeleted`, which is gone. Both branches are
unreachable now, so nothing wrong is shown.

Proposal: drop `leftover` and `store` from the delete answer (main passes it through; `sessions:delete` in main
~1755) and the two lines in `app.js`, in one change with the asserts on that shape (`sdk-backend-history.test.mjs`
~366 and ~369, `sdk-backend-orders.test.mjs` ~577, the opt-in `sdk-backend-live.test.mjs` ~409 and ~435 and
`sdk-backend-live-turns.test.mjs` ~1039). Not done here because the answer's shape is the window's contract and the
change is not forced by the deletion.

## B. Window and wording

All for task 7.1 (wording), left as they are because deleting code did not force them:

- **B1. `electron/main.mjs`**: the header (line 1, "owns the `copilot --acp` processes"), ~162 ("load it even with
  --acp"), ~910-911, ~962 and ~979 (A1), ~2018-2019 (`acpSessions`, C5).
- **B2. `electron/renderer/app.js`**: comments ~424 ("always over ACP"), ~501 ("latest ACP agent config option"),
  ~3089 (`switchContext`'s doc: "ACP while Copilot's own context option is there"), ~3379 ("always over ACP"), ~5044
  (A2). Other renderer files name ACP as the update contract (`activity.js` 1, `tool-calls.js` 1 and 16,
  `stream-runs.js` 7, `mcp-status.js` 2): the update shapes stay ACP's (decision D3), so those may stay; 7.1 decides.
- **B3. `electron/renderer/commands.js` ~76-78**: `configNotApplied`'s doc speaks of ACP's
  `session/set_config_option`. Task 4.1 replaces `configNotApplied` for the SDK's confirmation; its doc goes with it
  there or in 7.1.
- **B4. `electron/context-tier.mjs` ~27-38**: `contextOption`'s restart wording ("Changing it restarts this
  session's Copilot, unless Copilot can switch it for the current model") is said to be "the ACP path's". It is
  reachable only when `viewConfig` runs without an open handle (C1).
- **B5. Comments that compare with ACP** in `electron/backend/sdk-backend.mjs` (~303, ~633, ~1246, ~1871, ~2009,
  ~2018, ~2103), `sdk-config.mjs` ("ACP's shape", ~4, ~18, ~93, ~142, ~159), `sdk-options.mjs`, `sdk-commands.mjs`,
  `sdk-turns.mjs`, `sdk-tools.mjs`, `sdk-permissions.mjs`, `session-updates.mjs` (the contract, D3),
  `history-cut.mjs` (the parity with the ACP path's rules, deliberately kept), `copilot-command.mjs` ~96,
  `child-command.mjs` ~15 (both copies). Most explain why the SDK path does what it does; 7.1 keeps those that still
  explain something.
- **B6. Package descriptions**: root `package.json` ("Copilot CLI (ACP) sessions") and `electron/package.json`
  ("sessions over ACP"); `electron/README.md` (7 mentions), `scripts/sdk-probe/README.md` (17, probe history, 7.2).

## C. Small behaviour

- **C1. `liveContextTier` and `contextOption`'s `liveSwitch` stay.** Main reads the capability (`viewConfig` ~131,
  `liveTierSwitch` ~1851); it is always true on an SDK handle, so the flag is false only when `viewConfig` runs for a
  session without an open entry. Kept: the read is one line, and the restart wording (B4) is right for a session that
  is not open. Proposal: if 7.1 finds no caller that runs without an entry, drop the parameter and the wording.
- **C2. `saveAndReopen` stays** (`context-tier.mjs`): `switchTier` uses it for a session that is not open (the tier
  is stored and the window opens the session).
- **C3. `saveSetup`'s live answer** (`session-setup.mjs` ~12-26): the type still allows `{ reopen: true }`; the SDK
  handle answers `{ applied: true }` or throws, and anything else restarts the session. The doc no longer names the
  ACP handle; `session-setup.test.mjs` ~73 and ~114 keep `{ reopen: true }` as a "not applied" answer, which still
  tests the fallback.
- **C4. The window's reload after a truncate stays** for a cut that did not happen in place (`res.inPlace` false: a
  view that does not match the history, a handle that closed during the cut). It served ACP too, but it is still the
  SDK path's fallback (design section 7).
- **C5. Broker compatibility names**: `server.mjs` ~375 still answers `acpSessions` next to `brokerSessions` ("the
  old name, for an app of the previous release: remove after one release"), and main reads it (~2019). `--acp` and
  `--stdio` stay in `APP_FLAGS` of `electron/child-command.mjs` and `src/child-command.mjs` (inventory B4): a
  delegated child's command that carries them is refused ("set by the app itself"), and the broker's sessions still
  must not get them. Both are deliberate; the first goes one release after the broker's rename.
- **C6. `readEvents` still returns `{ events, lines }`**; only `fallback.test.mjs` ~199 names `lines`. Harmless; it
  can go with a later cleanup of `history.mjs`.
- **C7. The `.deleted-*` folders of the last ACP release are never removed.** The ACP build deleted a session by
  renaming its folder to `~/.copilot/session-state/.deleted-<id>-<uuid>` and removing that; a removal that failed
  (a locked file) left the folder for `purgeDeleted` ("retried on the next start"), which main called at
  `whenReady` (`backend.purgeDeleted?.()`). Since the SDK backend became the only one (Phase 3) that call did
  nothing (the SDK backend has no `purgeDeleted`); this task deleted the dead call and the function. So such a
  folder stays for good. It is not listed as a session (the ACP delete removed `workspace.yaml` and `events.jsonl`
  first), so it costs only disk space. Proposal: a one-time cleanup at start, `history.mjs` removing the entries of
  `sessionStateDir()` that match the old `TRASH` regex (`/^\.deleted-[0-9a-f-]{36}-[0-9a-f-]{36}$/i`, a link removed
  as a link only), best effort and logged; or a known-limitation note in the release notes. The old code is in
  2f22e97 `electron/history.mjs` (`TRASH` ~330, `purgeDeleted` ~382).

## D. Tests and housekeeping

- **D1. What task 7.3 (the guard test) must cover.** `backend-seam.test.mjs` keeps the deleted names
  (`HISTORY_WRITERS`, `TIER_ACP_ONLY`, `acp.mjs`, `--acp`, ACP method strings) so they stay out of `main.mjs`, and
  `packaging.test.mjs` now checks that every file `build.files` names exists. Not guarded yet: that no module of
  `electron/` or `src/` (outside comments) imports `acp.mjs`, `session-list.mjs`, `backend/acp-backend.mjs` or
  `fixtures/acp/`, and that no module spawns Copilot with `--acp`. Proposal for 7.3: a test that walks
  `electron/**/*.mjs`, `electron/renderer/*.js`, `src/*.mjs` and `server.mjs` with `backend-seam.test`'s
  `importsOf` and `codeOf`.
- **D2. `fixtures/scenarios/backend-scenario.mjs`** was the ACP backend test's scenario; only `from-update.test.mjs`
  still reads it (its prompts are converted to SDK events). Kept, with its header saying so. Retire it when
  `from-update.test` gets a scenario of its own, or keep it as the converter's widest input.
- **D3. `history-cut.test.mjs` parity rows** are fixed values now (what `history.mjs`'s `cutIndex` and `countFrom`
  gave until this task). They pin the SDK path's cut to the rules the ACP path had.
- **D4. `copilot-command.test.mjs` ~29-41** uses `["--acp", "--stdio"]` as sample arguments of `shellLine`. The
  function is the runtime's now (`copilot-runtime.mjs`, with `RUNTIME_ARGS`); the samples could use those. 7.1 or
  7.3.
- **D5. `scripts/ui-check/checks.mjs`** keeps `.scripted-agent.json` in a check repo's `.gitignore` (~549-555, "kept
  so that the commit stays the same") and comments that compare with ACP (~708, ~744, ~1973, ~3093, ~4016, ~4201,
  ~4228, ~4576, ~4632, ~4695, ~5238, ~5508). They explain what the SDK path changed; 7.1 decides.
- **D6. `scripted-runtime.mjs`** defines the scenario format in its own header now (it pointed to the deleted
  scripted agent's header). The option list was written from the code (`load`, `uniqueIds`, `configOptions`,
  `agentTools`, `refuse`, `early`, `setDelay`, and the files of `SCRIPTED_*`); the step kinds are still described
  only by `from-update.mjs` and the scenario files.
- **D7. Not verified here.** The packaged app was not built (`electron-builder`), only `packaging.test` ran; the
  opt-in live tests (`sdk-backend-live*.test.mjs` with a real runtime) were not run (no model requests); Linux and
  macOS were not run (Windows 11 ARM64 only). The unit suite: 2248 tests, 2230 pass, 12 skipped, 6 fail (the known
  symlink EPERM tests of this machine; the seventh known one was in a deleted test file).

- **D8. Runs on this branch** (Windows 11 ARM64, 2026-12-04): the whole unit suite as above; the full UI checks
  (`node scripts/ui-check/run.mjs`) 143 ok, 0 FAIL, 0 known, 0 ok? in 502 s, with no `ui-check-*` folder left in
  %TEMP% and no process of the run left. After the review's additions (below): 2250 tests, 2232 pass, 12 skipped,
  the same 6 EPERM failures; no UI run.
- **D9. The relay mark is read as `=== true`** (`permission-route.mjs` `routePermission`). A seeded "any truthy
  `relay`" passes the tests, and is harmless: the SDK backend always sends a boolean (`sdk-permissions.mjs`
  `isRelayRequest`). No test added.

## Review (Opus 5.5, high, 2026-12-04)

The review of d2e5855..d232b1b found nothing to fix before the merge: every simplification of `main.mjs` keeps the
SDK path's behaviour. Its findings, and what was done with them:

1. **`will-quit` had no test** (should fix, done). The rewritten wait (`main.mjs` ~2572-2578) lost its only check
   with `acp-backend.test`'s `waitForExits`. `main-sdk-backend.test.mjs`'s quitting test now pins it: `killAll` sets
   `runtimeStopPending` first and clears it only when the last stop settles; `will-quit` returns unless a stop is
   pending, then `e.preventDefault()` once and `runtimeStopping.then(() => app.quit())`; `before-quit` calls
   `killAll()` once the user confirmed. Seeds caught (5 of 5): no `preventDefault`, a quit at once, no pending
   guard, the flag never set, no `killAll` in `before-quit`.
2. **`restartGuards` had no test** (a gap of the base, done). A new test in `main-sdk-backend.test.mjs` pins the
   four refusals of `restartGuards` (~1870: a turn, a delete, an open, a cut), the close marked in `historyBusy`
   (which `sessions:delete` refuses), and that `sessions:setContextTier` and `sessions:setPrompt` both ask it.
   Seeds caught (3 of 3): the delete refusal removed, the opening refusal removed, `setPrompt` without the guards.
3. **C7** (above): the `.deleted-*` folders of the last ACP release.
4. **The folder-line cut lost its test** (done). `history.test`'s "cutIndex with a folder line" (the bubble's text
   against a `[from …]\n[folder "…"]\n` message, with a wrong ordinal: the only match) went with the ACP
   `cutIndex`, and `history-cut.test` (~217) covered the folder line only for the prefill at the right ordinal.
   `history-cut.test.mjs` now has "the bubble's text matches a message with the relay's [from …] and folder lines,
   also at a wrong ordinal", with the case of two matches (refused). Seeds of `history-cut.mjs` `userIndex` caught
   (4 of 4): a whole-text match, a match at the start only, no only-match fallback, the first of several taken.
5. **D9** (above): a truthy `relay` is harmless.
6. Confirmed: the unreachable "retried on the next start" line (`app.js` ~4456) is A3.
