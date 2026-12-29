# Hooks section in Settings: deferred findings

**Sources:** the task reviews and implementers' reports of `feat/hooks-settings` (e922a8b..93dfc57), the final
whole-branch review and its fix wave, the probe of 2026-12-29 and the live check of the finished feature on Linux (CLI
1.0.126-4, claude-haiku-5.5, a temporary `COPILOT_HOME`). Spec:
`docs/superpowers/specs/2026-12-29-hooks-settings-design.md`.

## A. Worth doing first

1. **Required before the release: the live check on Windows with PowerShell, the keeper part included.** Nothing of
   the feature has run there, and the corp PC runs Windows. The PowerShell commands (`promptPowershell` in
   `electron/hook-prompt.mjs`, `SKIP_POWERSHELL` in `electron/hook-file.mjs`) were only written; their unit tests are
   skipped without PowerShell. Same steps as on Linux: a `sessionStart` prompt in a new session; in an open session an
   `agentStop` prompt from a file and a `preToolUse` script that denies one command; none of them after deleting them;
   with the `agentStop` prompt and an `agentStop` script on, pings get one dot, nothing is added, the next ping
   follows; the compaction succeeds with a `preCompact` script on. Look also at:
   - whether `[Console]::OpenStandardInput()` gets the whole payload, and whether `$env:COPILOT_HOOK_DIR` is set for
     the `powershell` field;
   - whether setting `[Console]::OutputEncoding` fails when the hook has no console (Polish text in a prompt shows
     it);
   - the PowerShell example in `electron/README.md`, `## Hooks`;
   - `SKIP_POWERSHELL`: it is several lines in front of the script. It has no double quotes, which a command line can
     lose, but how Copilot starts the `powershell` field (`-Command`, a file, stdin) is not known, nor whether the line
     breaks survive;
   - a hook with only `bash`, or a `.sh` file, on Windows. `bash` may be missing (then a `preToolUse` one presumably
     denies every tool), it may be WSL's (which sees other paths and not the environment), and Git Bash can have its
     `$HOME` on a network drive, so without `COPILOT_HOME` the guards in `SKIP_BASH` and `PROMPT_SH` look for the markers
     in another folder than the app writes them to.
2. **Repository hooks run in folders that are not trusted.** In the probe a repository's `.github/hooks` ran in a
   session of the app although its folder was not in `trustedFolders` (whether the hooks in
   `.github/copilot/settings.json` and `.claude/settings.json` do too is untested); `copilot help hooks` says they run
   only once the folder is trusted, and `hooks.discover` left that repository out. It was so before this feature:
   opening a session in a cloned repository can run its scripts. Proposal, to be verified: load the hooks deferred
   (`deferRepoHooks`, in the SDK's `plugins.reload`; whether the session options have the like is open), ask the user
   about the folder, then call `sessions.loadDeferredRepoHooks`. `reloadHooks` in `electron/backend/sdk-backend.mjs`
   would have to pass `deferRepoHooks` for an untrusted folder as well.
3. **After a Stop during the waits before a prompt the cache keeper stays off until the next turn ends**
   (`sessions:prompt` in `electron/main.mjs`, `createKeeperRunner` in `electron/cache-keeper-runner.mjs`). The handler
   calls `keeper.activity`, which ends the pause; the Stop is checked later, and the prompt answers "unread" without a
   turn. Nothing starts a new pause, so the prompt cache expires while the user is away. Calling `keeper.turnEnded` there
   does not help: it waits for a checkpoint other than the baseline, and without a turn none is written. Proposal: check
   the Stop before `keeper.activity`, so the old pause goes on. For a Stop during the later waits (`promptBlocks`,
   `keeper.turnStarted`, `hookReloader.settled`) `keeper.activity` has to move behind them, and `keeper.whenIdle` must
   then be awaited again, as a ping may start meanwhile.

## B. Window and wording

4. **The second Save hides what changed on disk.** When the file changed while a form is open, the first Save says so
   and the second one writes. If the change was to the same hook, it is overwritten and the form does not show it
   (`rebase` in `electron/renderer/hooks-settings.js` takes only `rev` and `enabled`). Proposal: name the hook's
   changed fields in the message.
5. **Several `agentStop` hooks that ask to go on: only the last one counts.** Live, an `agentStop` prompt and an
   `agentStop` script both blocked, and the session got only the script's reason; the next stop has `stopHookActive`, so
   the prompt's text never came. This is Copilot's merge (`additionalContext` of several hooks is joined). The README
   says it, the form does not. Proposal: a hint when a scope has a second enabled `agentStop` or `subagentStop` prompt,
   or one item that joins the texts of the app's prompts (`formWarnings` in `electron/renderer/hooks-settings.js`,
   `promptCommands` in `electron/hook-file.mjs`).
6. **In a repository's scope, "Other hooks" also lists the app's own user hooks**, as origin `user` with the path of
   `copilot-relay.json` (`otherHooks` in `electron/hook-store.mjs` drops only the scope's own file). They do run
   there, but the row does not say they are edited under All repositories.

## C. Small behaviour

7. **Marks in the chat when a hook ran** (a non-goal of the spec). An `agentStop` prompt continues the work without a
   word on why. Proposal: a line or a mark from `hook.end` events that returned something (`attach` in
   `electron/main.mjs`, from the events of `electron/backend/sdk-backend.mjs`).
8. **Old hooks for a while after a change.** While background agents run (`idle` of `hookReloader` in
   `electron/main.mjs`), the next turn still uses the hooks loaded before. So does a message delivered while a turn runs
   ("Deliver queued messages during a turn" or steering, both off by default); by default a message sent during a turn
   waits in the window and gets the new hooks. The README says so. After a stopped compaction of a model switch the
   reload waits for the next prompt, which reads the hooks before it goes out.
9. **Sessions the broker runs** (`server.mjs`) and terminal sessions read a change only when they start again. A
   reload would need a message to the broker.
10. **Windows: a script skipped in pings gives an external program empty input while another session's marker exists**
    (`SKIP_POWERSHELL`). The guard has read stdin and hands it back only as `[Console]::In`, which a child program
    does not get. Only the four events with `skipInPing`. Kept on purpose: running the script again in a child shell
    is more fragile. The README says it.
11. **A nested `"sessionId"` matches the marker.** The guards search the whole payload, and `toolArgs` is an object in
    it, so a tool call whose arguments hold the ID of a session that is being pinged right now silences a prompt on a
    tool event (`PROMPT_SH`, `promptPowershell`), once. Proposal: compare only the first `sessionId`.
12. **A `copilot-relay.json` that is a link (dotfiles) becomes a regular file** at the first save: `replaceFile` in
    `electron/hook-store.mjs` renames over it. Proposal for the user's scope: write to the link's real path.
13. **Links in a repository** (`electron/hook-store.mjs`): a `.github/hooks` that leads outside the repository also
    refuses switching off and removing (`checkInside`); an `<id>.md` that is a link is read through, so its target's text
    shows in the form (`readText`).
14. **`list` reads without checking for a regular file** (`read` in `electron/hook-store.mjs`): a cloned repository
    whose hook file or `<id>.md` links to a device such as `/dev/zero` can hang the main process. Proposal: `statSync`
    and a size limit first.
15. **Hand-edited files** (`electron/hook-file.mjs`): `switchHook` and `dropHook` do not add a missing `version`.
16. **The two prompt helpers differ a little** (`PROMPT_SH` and `promptPowershell` in `electron/hook-prompt.mjs`):
    `prompt.sh` drops only the last line feed, PowerShell all trailing
    line ends; a file with only Unicode blanks (U+00A0) is empty for PowerShell and not for `prompt.sh`.
17. **Stop on a session restarted in place while a prompt waits** (`sessions:prompt` in `electron/main.mjs`): a Stop on
    the new entry is not seen and the prompt goes out.
18. **`hooks:scopes` has no overall time limit** (`electron/main.mjs`): 5 s for each 8 folders whose git hangs. All
    repositories works meanwhile.
19. **A prompt file that is not UTF-8 is dropped without a word** (`PROMPT_SH` in `electron/hook-prompt.mjs`): bytes from
    0x80 go out as they are, so a CP1250 file gives invalid JSON. The form's hint asks for UTF-8. Proposal: check the
    file at the save and mark it in the list.
20. **A second app with another `userData` and the same `COPILOT_HOME`** removes the first one's markers when it starts
    (`keeperMarker.clearAll` in `electron/main.mjs`), so the hooks run in a ping that is under way. A quit removes only
    the app's own markers (`killAll`). Proposal: the app's process ID in the marker, and at the start only the markers
    of processes that are gone.
21. **What the mark "Edited outside the app" does not cover** (`isEdited` in `electron/hook-file.mjs`): the helper
    `prompt.sh` in a cloned repository can hold anything, and a prompt that is already on runs it without a mark. Each
    write of the app with a prompt in the file, so also switching one on, puts the app's own helper back. Proposal:
    compare the helper with `PROMPT_SH` in `list` (`electron/hook-store.mjs`).
22. **A background command that ends during a ping stops the pings of that pause** (`electron/main.mjs`, `keeperRun`;
    older than this branch): the runtime makes the model call `read_bash`, and the keeper stops at any tool call in its
    turn.

23. **A false "Edited outside the app"** (`toView` and `isEdited` in `electron/hook-file.mjs`): a script into which someone
    pastes the app's whole ping guard, on an event without the guard (`preToolUse`), reads as edited and cannot be
    switched on in a repository. A second Save clears the mark but drops the pasted guard.
24. **A `.cmd`, `.bat` or `.exe` file in a repository** cannot be saved or switched on from Linux or macOS without the
    executable bit (`checkFile` in `electron/hook-store.mjs`). The refusal is right, since the app writes a bash command
    that starts the file there, but its `chmod +x` advice does not help for such a file.
25. **The mark stays after Edit and Save in the user's scope** when the hook has an `env` or `cwd` added by hand (`merge`
    in `electron/hook-file.mjs` keeps them). It is accurate, but nothing in the window explains it; nor does the window
    say that a save in a repository drops them.
26. **Relay notices are lost when `api.prompt` rejects** (the catch branch of `runPrompt` in `electron/renderer/app.js`,
    older than this branch), even when the prompt never went out. `returnNotes` could serve there too, once it is clear
    that Copilot did not read the prompt.

## D. Tests and housekeeping

27. **Test gaps:** nothing pins that `onFailed` runs after the queue's state is updated (`electron/hook-reload.mjs`);
    a rejected write that keeps an earlier failed-reload line (`send` in `hooks-settings.js`; only `changed` is
    tested).
28. **Small leftovers in `hooks-settings.js`:** `formWarnings` gets an `events` argument it does not use; the form
    repeats a little of `schedules.js` (fields, confirmation). A failed-reload line already seen can be said once more in
    two narrow cases: a form opened from the list and then hidden, and the section hidden while a refused write runs
    (`hide`, `send`).
29. **`schedules.js` disables Save while it saves** (`electron/renderer/schedules.js:260`, older than this branch), so a
    refused save probably loses the focus. Not verified. The Hooks form keeps the button enabled for this reason.
30. **Not verified:**
    - Windows (A1), macOS (BSD awk, where an old one may read `\v` as the letter v; bash 3.2), the packaged app and the
      corp PC;
    - on the real runtime: editing a hook and its on/off switch (the UI check covers them on the double); sessions of
      the relay's web page and a terminal session, for which the README promises that the hooks work and that a change
      waits for the next start; a `preToolUse` timeout letting the call through, for which Copilot's help is the only
      source;
    - scripts on `userPromptTransformed` and `sessionEnd`; `errorOccurred` and `permissionRequest` hooks; hooks written
      by the section on `postToolUse`, `postToolUseFailure`, `subagentStart` and `subagentStop`;
    - whether the payload of `userPromptTransformed` has the `sessionId` that the ping guard needs;
    - a reload that coincides with the start of a ping (`keeperRun` in `electron/main.mjs` does not wait for
      `hookReloader.settled`);
    - the native dialog behind **Browse…**, and a screen reader;
    - `notification` in pings: in the live check one caused by a background command that ended during a ping came about
      0.1 s before the marker was cleared, and the section's script did not run. That is one run without a positive
      control: the script never ran outside a ping either. Pings alone sent no notification.
