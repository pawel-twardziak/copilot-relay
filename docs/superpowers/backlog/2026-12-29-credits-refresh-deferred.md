# Credits after every model call, the 90% mark in the tooltip (feat/credits-refresh)

The header's credits are read again after every `assistant.usage` event, also a sub-agent's. Checked on Linux with the
real Copilot (runtime 1.0.126-4): the figure rose after each of a sub-agent's model calls.

## A. Worth doing first

- **The mark was not checked at 90%.** The owner saw the tools go off at just under 3100 of 3500 credits; 90% is 3150.
  A header that missed the sub-agents' calls may explain it, not confirmed. To check: a session with a limit of 30 and
  sub-agents; compare Copilot's `Info: Session limits: …` line with the header when the tools go off.

## B. Window and wording

- The tooltip says that the tools go off, not that the next model call is then the last one (the README does, in part).

## C. Small behaviour

- **File reads when Copilot gives no credits** (`electron/usage.mjs`, `liveUsageReader`, `readSessionUsage`), such as a
  session on a local model: every push reads the end of `events.jsonl`, or all of it without a checkpoint there. It
  predates the branch, which makes it more frequent. Proposal: no file read while a turn runs.

## D. Tests and housekeeping

- `handle.on("usage")` in `electron/main.mjs` (`attach`) has no automated test; it ran in the live check only.
- Not known: whether hidden work (compaction) gives `assistant.usage`; the end of the turn reads the credits anyway.
- Not run: Windows, macOS, a packaged build.
