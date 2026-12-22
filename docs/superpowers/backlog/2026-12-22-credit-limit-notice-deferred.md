# Credit limit: the reports of the credits used (fix/credit-limit-notice)

The card "Credit limit reached" opened at 18.92 of 30 credits: `electron/backend/sdk-events.mjs` (`session.info`) took
every info of type `session_limits` for a reached limit, also Copilot's reports near 50, 75 and 90%.

## A. Worth doing first

- **Not seen in a run:** the report as an SDK event. Its text and steps are from `copilot help limits` and the strings
  of runtimes 1.0.118-1 and 1.0.126-4; its type is concluded from the card it opened. To check: a session with a limit
  of 30 that passes 15 credits shows `Info: Session limits: …` and no card. Also on Windows and in a packaged build.
- **The words decide.** `isLimitReached` (`electron/backend/sdk-limits.mjs`) looks for "Session limit reached". If a
  later runtime words it differently, no card opens and its text is shown as an ordinary line. Proposal: answer
  `session_limits_exhausted.requested` once SDK clients get it.

## B. Window and wording

- From 90% on Copilot gives the model no tools. The app only shows Copilot's line; the header field and its tooltip do
  not say so, and nothing offers to raise the limit then, as the CLI does.

## C. Small behaviour

- During a cache keeper turn the report is not shown, like the rest of that turn.

## D. Tests and housekeeping

- No UI check opens a window on a report; the translator, the backend on the scripted runtime and the forwarded reply
  are tested.
