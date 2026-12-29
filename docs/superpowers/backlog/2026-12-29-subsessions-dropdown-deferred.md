# Sub-session dropdown: deferred findings

**Sources:** the implementation and test runs of `feat/subsessions-dropdown` (18d7605) on Linux. No separate review ran.

## A. Worth doing first

1. **Manual look on Windows and macOS, and in the packaged app.** Only Linux ran. Look at the button and the list
   (`.rel-children`, `.rel-menu` in `electron/renderer/style.css`): the system scrollbar over the row ends, the drawn
   branch icon at 125% / 150% display scaling, a press outside the list, Esc.

## B. Window and wording

1. **The collapsed button does not say that a sub-session waits for an answer.** `renderChildren` in
   `electron/renderer/app.js` counts only the working ones; the old bar did not show it either, the sidebar does (`!`).
   Proposal: a `!N` beside the working count, from the same source as the sidebar.
2. A closed sub-session's dot is a filled grey one, not hollow: the global `.dot.off` rule of the Schedules section in
   `style.css` overrides the first one. It was so before this change. Proposal: scope that rule to the schedule rows.

## C. Small behaviour

Nothing deferred.

## D. Tests and housekeeping

1. UI checks that fail on `main` too: `action-card [off]`, `comms-narrow [off]`; `log-keeps-place [all]` is flaky (3 of
   6 runs failed on the branch and on `main`). `signal-kills-copilots [off]` failed once in a run of ten groups at a
   time and passed when repeated.
