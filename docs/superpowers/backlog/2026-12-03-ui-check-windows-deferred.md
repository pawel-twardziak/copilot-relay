# UI checks on Windows: deferred findings

Branch `feat/ui-check-windows` (from `main` at 1773c60): the UI-check driver (`scripts/ui-check/driver.mjs`) runs
the real app on Windows, on the user's own desktop, against the scripted ACP agent. What differs from Linux is in
two objects of the driver, `linux` and `windows`:

- the app: `electron.exe` itself, with the launch's `--user-data-dir` (Windows ignores `XDG_CONFIG_HOME`; the folder
  also keeps the app's single-instance lock apart from a Copilot Sessions the user runs);
- its window: `COPILOT_RELAY_UI_CHECK=1`, read by `electron/main.mjs` only when `!app.isPackaged`, puts it at
  (-10000, -10000), shown inactive, not focusable, without a taskbar button, with `backgroundThrottling: false`
  and Chromium's `disable-backgrounding-occluded-windows` (without that switch an occluded window draws no frames:
  `requestAnimationFrame` never fires). Notifications go to the log. The driver turns on the DevTools focus
  emulation, so the page acts as a focused one;
- the processes: the scripted agents write `<pid>.json` (`{ pid, cwd }`) into `$SCRIPTED_PID_DIR`; a broker the
  app starts is found by its `ParentProcessId` (the app's main process) and a creation time at or after the
  launch's start; command lines and creation times come from one CIM query through PowerShell (about 1.5 s), run
  only when a recorded agent is still alive or the launch's broker log exists; trees are stopped with
  `taskkill /T /F`;
- the agent's command: `"<node.exe>" "<scripted-agent.mjs>"` (cmd.exe would hand a `.mjs` to its file
  association).

The checks build the command lines a user types in the shell's own syntax (`agentLine`, `agentIfFile` in
`checks.mjs`: sh on Linux, byte for byte the old strings; cmd.exe on Windows).

Reviewed on 2026-12-03 (Opus 5.5, high reasoning effort): nothing blocked the merge. The review round fixed three
findings:

- **The driver could kill a relay broker that was not its own.** `close()` (and the fallback in `app.broker.restart()`) asked
  `windows.brokersOf` for the brokers whose `ParentProcessId` is the launch's `electron.exe` and whose command line
  ends in `server.mjs`. A broker the user's Copilot CLI extension started detached (`relay-client.mjs` `#autostart`)
  keeps the pid of that Copilot as its parent after it exits; had Windows given that pid to a launch's
  `electron.exe`, `close()` would have run `taskkill /T /F` on the user's real broker on port 7777. The CIM query
  now returns `CreationDate` too (ms since the epoch), the launch records `started` (`Date.now()` just before
  `startApp`), and a broker counts only if it was created at or after `started` (`CLOCK_SLACK_MS`, 100 ms, for the
  system clock's tick). The same guard now covers the agents (D2): a recorded pid counts only if its process was
  created at or before the pid file's mtime (plus the slack). Checked with scratch scripts on this machine: the
  creation times came back 2 to 4 ms after `Date.now()` before the spawn and 70 to 110 ms before the pid file's
  mtime; `brokersOf`, cut out of `driver.mjs`, counted a child named `server.mjs` for a launch started before it
  and not for one started 500 ms after it; `winAgents` dropped a record whose file was older than its process; and
  `close()` still found and stopped a broker the app had started after its main process was killed alone. Linux is
  unchanged (`started` is recorded there too but not read).
- **`electron/test/ui-check-mode.test.mjs` missed three seeded faults in `main.mjs`**: `x`/`y` removed from
  `UI_CHECK_WINDOW`, `focusable: true` after the `...(UI_CHECK ? UI_CHECK_WINDOW : {})` spread, and `if (!n) return;`
  removed after the job notification (a check run would call `jobNotifications.add(null)` and `null.on`). The test
  now reads the options object's entries (`x` and `y` at -10000 or less), requires the spread to be the window's
  last option apart from `webPreferences` and the `backgroundThrottling` spread to be the last web preference, and
  requires every `notification(…)` result to be used as `?.` or as `const n = …;` followed by `if (!n) return;`. All
  three faults (and four more: `x: -100`, an option after `webPreferences`, `backgroundThrottling: true` after its
  spread, `.show()` without `?.`) were seeded into `main.mjs` and each made the test fail with its own reason.
- **The `new-session-start-error` assertion on Windows was weak**: it accepted any command that ended by itself with
  an exit code. It now also requires cmd's own message after the exit code, `/copilot exited \(1\): \S/` (the words
  are in the display language: "The system cannot find the path specified." in English).

## Baseline on Windows (for task 3.31)

Windows 11 ARM64 (10.0.28000), Electron 45.2.1 win32-arm64, Node 24.23.0, Git for Windows. Four full runs of
`node scripts/ui-check/run.mjs` on 2026-12-03 and 2026-12-04:

- **Run 4, after the review round** (the fixes above, nothing else running): 143 of 143 check runs `ok`, exit 0,
  534 s; `new-session-start-error`, `link-e2e` and `header-one-context` also passed on their own. The same four
  check less than on Linux as in run 3.

- **Run 3, the baseline** (the branch as committed, nothing else running): 143 of 143 check runs `ok`, exit 0,
  542 s. Four of them check less than on Linux: `new-session-start-stopped`, `new-session-start-deadline` and
  `signal-kills-copilots` return at once, and `changes-opened` leaves out its symlink part (A2).
- Run 2 (the same code; two scratch window watchers polling every 300 ms ran beside it): 142 `ok`, one
  `FAIL`: `comms-fetch-retry [off]`, "timed out after 20 s: evaluating __starts.length" (C4). It took 2016 s; the
  checks themselves summed to 456 s, so about 11 s per launch went to starting and stopping. Cause not found; the
  launch and close of single checks timed afterwards took 0.4 to 0.8 s each.
- Run 1 (before the check ports): 126 `ok`, 17 `FAIL`. Sixteen were platform reasons, fixed on this branch:
  - no `electron/relay-client.mjs` in the worktree: `child-prompt`, `child-prompt-no-child-part`,
    `child-prompt-built-in-default`, `link-e2e` ("the parent to connect to the broker"); `run.mjs` copies it now;
  - sh command lines given to cmd.exe: `child-command-inherited`, `child-command-card`, `child-command-card-empty`,
    `child-card-params`, `session-command-new`, `session-command-enter`, `session-command-setup`,
    `session-command-repair-unchanged`, `session-command-fork-delete`; `agentLine` / `agentIfFile` now;
  - the start point recorded after the file was written: `changes-records`, `changes-browser` (C2);
  - the Windows hint: `new-session-start-error` (C1).

  The seventeenth, `schedules-page`, is C3.

Unit tests: `node --test --test-timeout=120000 electron/test/*.test.mjs`: 1472 tests, 1446 pass, 19 skipped,
7 fail, all `EPERM` from `symlinkSync` (a symlink needs a privilege on Windows): the 7 known failures on this
machine. The same counts after the review round.

## A. Worth doing first

1. **Two checks replace the user's clipboard** (`header-more-menu`: Copy thread; `header-session-id`: the id, read
   back with `navigator.clipboard.readText()`). Under Xvfb the clipboard is the display's own; on Windows it is
   the user's, so a run on the owner's desktop loses what they had copied (text, an image, files).
   - Why not fixed here: the checks read the system clipboard on purpose (`main.mjs` `clipboard:write` is what
     they check). Keeping the copy in main in a check run would make them check less.
   - Proposal: the driver keeps the user's clipboard around those two checks: before the check, the page reads the
     text (`navigator.clipboard.readText()`, which works under the focus emulation); at `close()` it writes it back
     only if the clipboard still holds what the check copied (a copy the user made meanwhile wins). Formats other
     than text are still lost; say so in the README.

2. **Three POSIX-only checks pass on Windows without checking anything**, and one part of a fourth is skipped:
   `new-session-start-stopped`, `new-session-start-deadline` and `signal-kills-copilots` return at once on
   `win32` (they were written so before this branch); `changes-opened` skips its symlink part (a symlink needs a
   privilege on Windows, as in the unit tests), and its last part, the opened rows kept over a reload, then compares
   two empty lists (`listed.length > 0 || process.platform === "win32"`). `run.mjs` prints `ok` for all four, not
   `skip` (nor a note for the part `changes-opened` leaves out), so a run's 143 `ok` overstate what Windows
   checks. The README names all four (the `changes-opened` part since the review round). Windows variants that
   keep each check's meaning:
   - `new-session-start-stopped`: `cmd /c "echo bad-flag-here 1>&2 & exit 3"`, and the Windows wording of the
     hint (`stoppedHint`, as `new-session-start-error` now does).
   - `new-session-start-deadline`: a command that waits without answering (`ping -n 30 127.0.0.1 >nul`). "The
     command's process is gone" cannot be read from `/proc/<pid>/cwd` on Windows; a node one-liner that writes its
     pid into the launch folder can stand in for the sleeping command.
   - `signal-kills-copilots`: Windows has no SIGTERM; its counterpart is a hard end of the main process
     (`taskkill /pid <main> /F`, without `/T`). Whether the agents go with it is not known: libuv puts the shell
     `AcpConnection` starts (not detached on Windows) into a job object that ends with the app, but that job is
     believed to let the shell's own children break away silently (libuv's job flags, not checked here), and the
     agent is one. Its stdin closes, which ends the scripted agent; a Copilot with a child of its own, or one that
     does not stop on a closed stdin, could stay. A check would tell: `app.agents()` empty after the main process is
     gone, with a command that leaves a process behind it as the POSIX one does.
   - Proposal: write the three variants, and let `run.mjs` print `skip` rather than `ok` for a check that returns
     early on the platform.

3. **The SDK backend's runtime is not found by the Windows driver** (task 3.31). On Windows the driver knows only
   the processes that record themselves (`$SCRIPTED_PID_DIR`) and the brokers that are children of the app's main
   process. `electron/test/fixtures/sdk/scripted-runtime.mjs`, started by `copilot-runtime.mjs` through the shell,
   records nothing, and `winAgents` only counts a `node.exe` with `scripted-agent.mjs` in its command line.
   `taskkill /T` of the main process still reaches the runtime while the app runs; a runtime left behind after the
   app exited by itself would not be stopped, and `app.agents()` / `app.agentsIn()` would be empty.
   - Proposal: the scripted runtime writes the same `<pid>.json` when `$SCRIPTED_PID_DIR` is set, and the driver's
     `agentCommand` / `winAgents` take the script name of the backend in use.

## B. Window and wording

1. The window's place: (-10000, -10000) in DIPs. At 250 % Windows clamps it to -32768 physical pixels, so the
   page saw `screenX` -13107: still off every screen. A monitor layout that reaches that far left or up would show
   it; none was seen.
2. Not checked by hand: whether the window appears in Alt+Tab or Task View. It has `WS_EX_NOACTIVATE` and neither
   `WS_EX_APPWINDOW` nor `WS_EX_TOOLWINDOW` (read from a running check). A watcher (EnumWindows every 300 ms during
   two full runs) saw no Electron window on a screen and never an Electron window in the foreground; it was a
   scratch script, not part of the repo.
3. Native dialogs are not held back in a check run: `confirmLeavingChildren` (a close with children that have not
   reported), the reload warning and the folder picker would still show. The watcher saw none in two full runs,
   `fallback-restart`'s kept close included. A check that brought one up would show it on the user's desktop.
   - Proposal: in a check run, log the dialog and answer it with its cancel button (what a blocked dialog under
     Xvfb amounts to), behind the same `UI_CHECK` guard and its text test.
4. In a check run on Windows `win.isFocused()` is always false: `notifyIfUnfocused` always reaches `notification`
   (logged, not shown), and the window's `focus` event (which refreshes the quota) never fires. No check depends
   on either.
5. The README gives the Windows run time from one run on one machine (ARM64, run 3: 542 s): about 9 minutes,
   against 4 on Linux.

## C. Small behaviour

1. **On Windows the app cannot tell "program not found" from "program stopped"**: cmd.exe ends with 1 and "The
   system cannot find the path specified." for `/nonexistent/copilot-ui-check` (`copilot-command.mjs`
   `isNotFoundExit` is POSIX only, by design). `new-session-start-error` now expects the Windows hint there ("The
   command stopped (see above). Check that the program is installed…") and, since the review round, cmd's own
   message after `copilot exited (1):`, which is what tells the user the program is missing.
   - The exit code is no signal: the review's probe (`launch` with three Copilot commands) saw cmd end with 1 for a
     bare name not on PATH as well (`nonexistent-copilot-ui-check`: "'nonexistent-copilot-ui-check' is not
     recognized as an internal or external command, operable program or batch file."). 9009 is the `%ERRORLEVEL%`
     inside cmd, not the exit code of `cmd /d /s /c` (checked with Node's `spawnSync(line, { shell: true })`: exit
     1, while `… & call echo %^ERRORLEVEL%` printed 9009), so mapping it (the first proposal here) would never fire.
     Reading the errorlevel would mean adding to the user's line, which changes what it does. cmd's message is no
     signal either: Windows words it in the display language (MUI), and no switch or code page makes it English.
   - Proposal, if wanted: look the program up before the start, on Windows only, as cmd would: when the command's
     first word is a plain program (quoted or not; not a cmd built-in such as `set`, `call`, `start`, and the line
     has no `&`, `|`, `<`, `>`, `^` or `%`), search the session folder, then each `PATH` entry, with the name as given
     and with each `PATHEXT` extension; a path is checked the same way (as `shellLine` does already). If nothing is
     found, the start fails at once with the not-found text and nothing is spawned. The lookup must count App
     Execution Aliases (`%LOCALAPPDATA%\Microsoft\WindowsApps\*.exe`, reparse points that `statSync` may not read)
     as found, or a Copilot installed through winget or the Store would be refused; `existsSync` or `lstatSync`
     instead of `isFile`. Any line the lookup does not cover keeps today's text.
2. **The changes start point is taken after the turn can be over.** `repo-track.mjs` records a repository in the
   background (`git rev-parse`, `git status`); with git on Windows a file written right after the agent's first
   turn was counted as dirty at start (`changes-records`, `changes-browser`: `dirtyAtStart: true`, the ⏱ mark).
   The checks now wait for the record before they write the file (`notesWritten`). For a user it means an edit made
   in the first moment of a session may be marked as changed before it.
3. `schedules-page` failed once in the first full run ("timed out waiting for Schedules from the notification":
   `openJobRun` left `#schedules` closed) and passed in eleven runs on its own and in the second full run. Cause not
   found. A guess: under load, the `close` event of the dialog closed by Escape a few steps earlier comes after
   `openJobRun` showed it again, and its listener (`schedules.js` `hide`) closes it.
4. `comms-fetch-retry` failed once, in run 2: a plain `Runtime.evaluate` of `__starts.length` got no answer in
   20 s, right after the check's 6.5 s wait. It passed in run 3 and on its own (18.8 s). Run 2 was slow as a whole
   (see the baseline), so a page that did not answer under load is the likely reason; not shown.
5. **Who can turn the check mode on.** `main.mjs` reads `COPILOT_RELAY_UI_CHECK` once, at module load (`UI_CHECK`,
   ~l.51), behind `!app.isPackaged`, and adds the Chromium switch there, before `ready`. A packaged build never reads
   it. `!app.isPackaged` also covers `npm run app` (and `npm start`) from source: a user who has
   `COPILOT_RELAY_UI_CHECK=1` set there gets a window off every screen that cannot be focused and has no taskbar
   button, and no notifications (only `[ui-check] notification not shown: …` lines in the log). Only the driver sets
   it, and the name says what it is for, so this was left as is. The variable also reaches the Copilot CLI the app
   starts and the brokers it starts, through the inherited environment; nothing there reads it (harmless).
   - Proposal, if wanted: a line in the log at start when the mode is on (`[ui-check] check mode: window off the
     screen, notifications only logged`), so such a user can find why the window is not there.

## D. Tests and housekeeping

1. **Not run after the change: Linux.** The Linux path was moved, not rewritten: the old functions are the members
   of `linux` in `driver.mjs` (`agentsIn` is the former `agentPids` of `checks.mjs`, moved verbatim), and
   `agentLine` / `agentIfFile` return the old strings on Linux (read, not run). Changed for Linux too: `run.mjs`
   copies `extension/copilot-relay/relay-client.mjs` into `electron/` before the checks (as `npm start` does; a
   fresh worktree has no copy, and every check with a broker fails without it), `close()` removes the launch
   folder with retries and removes `agent-pids/`, `notesWritten` waits for the start point, and the idle error
   names both platforms. One Linux run of the whole suite is needed before this is relied on there.
2. The process lookups on Windows have known limits:
   - the guard against a reused pid (done in the review round, see the top): a recorded agent counts only if a
     `node.exe` running `scripted-agent.mjs` has its pid and was created at or before its pid file's mtime plus
     `CLOCK_SLACK_MS` (100 ms); a broker only if it was created at or after the launch's `started` minus the slack.
     Left open: another run's agent that got a recorded pid less than 100 ms after the file was written would still
     match; a step of the system clock (an NTP correction) between the two stamps could drop a real agent or broker
     (left running, not killed);
   - a broker started by anything other than the app's main process (for example by a Copilot extension inside the
     agent, which `COPILOT_RELAY_MANAGED` keeps out) would not be found;
   - `agentsIn` compares folders case-insensitively on Windows, exactly on Linux.
3. No CI job runs the UI checks on Windows (or on Linux). Proposal: a `windows-latest` job once the suite is
   stable there; it needs the Electron binary download and about 9 minutes.
4. After each full run here (run 4 and the review round's scratch launches included): no `electron.exe`,
   `scripted-agent` or `server.mjs` process from this worktree was left, and no `ui-check-*` folder in `%TEMP%`.
5. The scratch scripts used to check the window and the run (an EnumWindows watcher, a window-style reader, a run
   that times launch, check and close apart, a check run that prints the logged notifications) are not in the repo.
   The notification log was seen once by hand: `held-e2e` logged four `[ui-check] notification not shown: …` lines
   to `main.log` and showed none. The review round's scratch scripts are not in the repo either: the creation-time
   probe, `brokersOf` and `winAgents` cut out of `driver.mjs` and run against real processes, the orphaned-broker
   launch, and the script that seeded the faults into `main.mjs`. The guards have no unit test: `driver.mjs` keeps
   them inside `windows`, unexported.
6. Not run on Windows x64, nor at 100 % scaling, nor with more than one monitor.
7. Not verified by the review (Opus 5.5, 2026-12-03) either:
   - a Linux run (D1);
   - whether `taskkill /T` follows a reused parent pid. `stopApp` runs `taskkill /T /F` on the launch's
     `electron.exe` while it runs; if taskkill builds the tree from `ParentProcessId` alone, a process whose dead
     parent had the pid the launch's `electron.exe` got (the user's broker of the first finding at the top) is in that
     tree, and the creation-time guard of `brokersOf` does not cover this path. The app's own `killTree`
     (`electron/kill-tree.mjs`, `taskkill /T` of each Copilot and of the quota CLI) has the same exposure.
     **Measured once by the re-review** (Windows 11 ARM64, build 28000): a node process P started a detached
     `PING.EXE` (C) and exited; after 8113 spawns a new `PING.EXE` (X) got P's pid; `taskkill /pid X /T /F` killed X
     and its own conhost, and C survived. So taskkill appears to check creation times, and this path is covered by
     taskkill itself. One run, one build: not a guarantee;
   - what happens to the agents when the app's main process dies first (A2, `signal-kills-copilots`);
   - whether the window shows in Alt+Tab or Task View (B2);
   - Windows x64, other scaling and more than one monitor (D6).
8. **Found by the re-review of the fix round** (Opus 5.5, high, 2026-12-04; nothing to fix before the merge):
   - The creation time can be an hour off in the repeated hour of the autumn clock change. `driver.mjs`
     `winProcesses` (~l.185) reads CIM's `CreationDate`, a local time, through `[DateTimeOffset]`; in the hour that
     happens twice .NET takes the winter offset, so a process created in the first 02:xx is dated an hour later.
     Then a user's detached broker created in that hour, whose parent pid a launch's `electron.exe` gets in the next
     hour, looks "created after `started`", and `close()` kills it. In `winAgents` the same error only leaves a real
     agent running. Proposal: build the time from UTC (`[System.Diagnostics.Process]::GetProcessById(pid).StartTime
     .ToUniversalTime()`, or the raw FILETIME); not verified that this avoids it.
   - `ui-check-mode.test.mjs` `problems()` is strict about layout. Harmless rewrites fail, each with a reason
     that names the line: `x: -10_000` (`offScreen` uses `/^-\d+$/`), a `const n = notification({` call over several
     lines, `if (!n) { return; }`, `if (n === null) return;`, `let n = notification(…)`, and any `BrowserWindow`
     option written after `webPreferences`. And one loophole: the `/\bnotification\(.*\)\?\./` rule accepts any
     `)?.` on the line, so `notification({ title, body: describe(body)?.text }).show();` passes with no null check.
     Proposal: match the call's own closing parenthesis (a small parser, or require `notification(...)?.` with the
     arguments on one line).
   - Two timing gaps older than this branch, milliseconds to seconds wide: `electron/kill-tree.mjs` `killTree`
     checks `exitCode` and then runs taskkill, so an `electron.exe` that died before its `exit` event arrived leaves a
     pid another process may get; `driver.mjs` `stopPid`/`winKillTree` kill a pid about 1.5 s after the CIM query
     that found it, without checking the creation time again. Proposal: pass the creation time found to the kill and
     check it again just before (`taskkill` has no such option: a `Get-Process` check and `Stop-Process` in one
     PowerShell call).
