# Hooks section in Settings: deferred findings

**Sources:** the task reviews and implementers' reports of `feat/hooks-settings` (e922a8b..93dfc57), the probe of
2026-12-29 and the live check of the finished feature on Linux (CLI 1.0.126-4, claude-haiku-5.5, a temporary
`COPILOT_HOME`). Spec: `docs/superpowers/specs/2026-12-29-hooks-settings-design.md`.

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
   - the PowerShell example in `electron/README.md`, `## Hooks`.
2. **Repository hooks run in folders that are not trusted.** In the probe a repository's `.github/hooks` ran in a
   session of the app although its folder was not in `trustedFolders`; `copilot help hooks` says they run only once
   the folder is trusted, and `hooks.discover` left that repository out. It was so before this feature: opening a
   session in a cloned repository can run its scripts. Proposal, to be verified: load the hooks deferred
   (`deferRepoHooks`, in the SDK's `plugins.reload`; whether the session options have the like is open), ask the user
   about the folder, then call `sessions.loadDeferredRepoHooks`. `reloadHooks` in `electron/backend/sdk-backend.mjs`
   would have to pass `deferRepoHooks` for an untrusted folder as well.
3. **Relay notices of a prompt that never went out are lost** (`runPrompt` of the session view,
   `electron/renderer/app.js`). The prompt takes `pendingNotes` into its text. When Stop is pressed during main's
   waits, `api.prompt` answers "unread" and the notices are not put back, so the model never sees them. Proposal: in
   the `if (unread)` branch, `this.pendingNotes = [...notes, ...this.pendingNotes]`, as the branch for a Stop during
   `fallbackNote` does.

## B. Window and wording

4. **The second Save hides what changed on disk.** When the file changed while a form is open, the first Save says so
   and the second one writes. If the change was to the same hook, it is overwritten and the form does not show it
   (`rebase` in `electron/renderer/hooks-settings.js` takes only `rev` and `enabled`). Proposal: name the hook's
   changed fields in the message.
5. **Several `agentStop` hooks that ask to go on: only the last one counts.** Live, an `agentStop` prompt and an
   `agentStop` script both blocked, and the session got only the script's reason; the next stop has `stopHookActive`,
   so the prompt's text never came. This is Copilot's merge (`additionalContext` of several hooks is joined). The
   README says it, the form does not. Proposal: a hint when a scope has a second enabled `agentStop` or `subagentStop`
   prompt, or one item that joins the texts of the app's prompts.
6. **In a repository's scope, "Other hooks" also lists the app's own user hooks**, as origin `user` with the path of
   `copilot-relay.json` (`otherHooks` in `electron/hook-store.mjs` drops only the scope's own file). They do run
   there, but the row does not say they are edited under All repositories.

## C. Small behaviour

7. **Marks in the chat when a hook ran** (a non-goal of the spec). An `agentStop` prompt continues the work without a
   word on why. Proposal: a line or a mark from `hook.end` events that returned something.
8. **Old hooks for a while after a change.** While background agents run (`idle` in `electron/main.mjs`), and for a
   message queued during a turn, the next turn still uses the hooks loaded before; the README says so. After a stopped
   compaction of a model switch the reload waits for the next prompt, which reads the hooks before it goes out.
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
13. **Links in a repository:** a `.github/hooks` that leads outside the repository also refuses switching off and
    removing; an `<id>.md` that is a link is read through, so its target's text shows in the form.
14. **`list` reads without checking for a regular file** (`read` in `electron/hook-store.mjs`): a cloned repository
    whose hook file or `<id>.md` links to a device such as `/dev/zero` can hang the main process. Proposal: `statSync`
    and a size limit first.
15. **Hand-edited files:** `switchHook` and `dropHook` do not add a missing `version`; `toView` passes a `matcher`
    that is not text or a `timeoutSec` that is not a number on to the window.
16. **The two prompt helpers differ a little:** `prompt.sh` drops only the last line feed, PowerShell all trailing
    line ends; a file with only Unicode blanks (U+00A0) is empty for PowerShell and not for `prompt.sh`.
17. **Stop during the waits before a prompt** (`sessions:prompt` in `electron/main.mjs`): the prompt does not go out,
    but the cache keeper stays off until the next turn ends; and if the session was restarted in place meanwhile, a
    Stop on the new entry is not seen and the prompt goes out.
18. **`hooks:scopes` has no overall time limit:** 5 s for each 8 folders whose git hangs. All repositories works
    meanwhile.

## D. Tests and housekeeping

19. **Test gaps:** nothing pins that `onFailed` runs after the queue's state is updated (`electron/hook-reload.mjs`);
    a rejected write that keeps an earlier failed-reload line (`send` in `hooks-settings.js`; only `changed` is
    tested).
20. **Small leftovers in `hooks-settings.js`:** `formWarnings` gets an `events` argument it does not use; the form
    repeats a little of `schedules.js` (fields, confirmation).
21. **Not verified:** Windows, macOS (BSD awk, bash 3.2), the packaged app and the corp PC; `errorOccurred` and
    `permissionRequest` hooks, and `subagentStart` / `subagentStop` hooks written by the section; the native dialog
    behind **Browse…**; a screen reader. In the live check a `notification` caused by a background command that ended
    during a ping came about 0.1 s before the marker was cleared, so the section's script was skipped: one run, no
    proof for all of them. Pings alone sent no notification.
