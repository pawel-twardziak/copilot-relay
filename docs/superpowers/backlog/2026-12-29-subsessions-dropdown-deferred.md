# Sub-session dropdown: deferred findings

**Sources:** the implementation and test runs of `feat/subsessions-dropdown` (18d7605) on Linux. No separate review ran.

## A. Worth doing first

1. **Manual look on Windows and macOS, and in the packaged app.** Only Linux ran. Look at the button and the list
   (`.rel-children`, `.rel-menu` in `electron/renderer/style.css`): the system scrollbar over the row ends, the drawn
   branch icon at 125% / 150% display scaling, a press outside the list, Esc.

## B. Window and wording

Nothing deferred: the `! N` of waiting sub-sessions and the hollow dot of a closed one were done on
`feat/subsessions-waiting`.

## C. Small behaviour

Nothing deferred.

## D. Tests and housekeeping

1. UI checks that fail on `main` too: `action-card [off]`, `comms-narrow [off]`; `log-keeps-place [all]` is flaky (3 of
   6 runs failed on the branch and on `main`). `signal-kills-copilots [off]` failed once in a run of ten groups at a
   time and passed when repeated.
2. `feat/relations-in-header` (the parent and the button moved into the title's line) ran on Linux only: the look of A1
   on Windows and macOS now includes that line, with a long title and a parent beside the button.
3. `electron/test/broker-sessions.test.mjs`, "a broker with a missing file for the Copilot SDK…": failed once ("the
   broker exited with 3") while the unit tests and 14 groups of UI checks ran at the same time; passed in three runs of
   its own and in the next full run. The cause was not looked into.
