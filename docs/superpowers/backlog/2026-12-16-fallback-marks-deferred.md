# Reply fallback marks (sidebar and Communication panel)

Findings of the task reviews and the final review of `feat/fallback-marks` that are not fixed. Fixed on the branch
(final review): a delete clears the window's mark; what the window is told follows main's decision, not the file (an
unwritable `fallback-state.json` no longer leaves a sticky mark); with the relay off in Settings the summary reports no
session as lacking the tools; the comment above `fallback:summary`; the `checkAgent` doc; the README.

## A. Worth doing first

- **Manual checks of the wiring** (no automated test covers `app.js` `fbMarks` / `setFbMark` / `fbMarkOf` /
  `foldMarksEl` / `commsLive`, `comms-view.js` `rowEl`, nor main's `recordRelayState` / `checkAgent`). Run after
  `npm --prefix electron run copy-relay`:
  - agent set to one without relay tools, then back to the default: the dim `↪` appears and disappears;
  - restart with a closed no-relay session: the mark is still there;
  - `↪ N` with the view closed, then dropped by a history cut;
  - a fork of a no-relay session shows the mark at once;
  - no flicker when opening a session with waiting forwards (`fbListed`);
  - Communication panel: `↪ app` on a forwarded row, `↪` pill on a node.
  Proposal: add a `scripts/ui-check` check that feeds `fallback:state` / `fallback:pending` and asserts the row marks.

## B. Window and wording

- `comms-view.js` ~L272: the comment "what waits for you sits on the box's top right corner" now also covers the
  fallback pill, which does not wait for anything.
- `nodeWidths` (`comms-text.js`) measures pills in bold; the fallback pill is `font-weight: 400`, so the box is 1-2 px
  too wide. Harmless.
- The view's count includes a card being sent (`busy`), main's excludes in-flight ones: during a send the sidebar shows
  N instead of N-1 (`fbMarkOf`, `app.js` ~L275).

## C. Small behaviour

- **Early track waits from before the RPC** (`setConfigFollowing` / `trackRelayState`, `electron/main.mjs`). The SDK
  handle emits `config_option_update` inside `setConfigOption`, so the track it starts sees the `agentSetAt` set before
  the RPC; with an RPC over about 1.5 s it may read the history before `subagent.selected` is there and record the
  tools as present. Only the sidebar mark is wrong, until the next `fallback:note` / `fallback:chainEnded`. Mostly moot
  on the SDK backend, where `handleRelayTools` answers from `handle.currentAgent`.
- **Double agent set race**: A starts, B starts, A succeeds, B fails: B restores A's early `agentSetAt` (not the
  refreshed one), so A's wait is shorter.
- **`fallback:note` can record old tools under a new agent** (`main.mjs` ~L1841): the tools are read for the agent
  before an await of up to 2 s, `recordRelayState` reads the agent again after it. Self-heals on the next track.
- **No pruning of `fallback-state.json`**: a session deleted outside the app keeps its entry; `fallback:list` drops the
  pending forwards of a gone session but not its state.
- `comms-model.js` ~L236: the "app node" check `live[edge.to] != null` is now true for a closed session that only has
  a `noRelay` mark, so a queued edge to it shows "queued". Plausible (it is a session of this app), not tested.
- **Relay switched off in Settings sends no event** (`settings:set`, `main.mjs`): only `fallback:summary` hides the
  marks, and the window reads it once at load; marks already in `fbMarks` stay until a reload. The README line "with
  the relay off in Settings no session is marked" holds after a reload. Proposal: send a fresh summary (or a
  `fallback:reset`) when the relay setting changes.
- **Fork while the relay is off** (`sessions:fork`, `main.mjs` ~L1996): sends `noRelay: true` and records it in
  `fallbackSent` without checking `relayConfig().enabled`; the fork shows a mark until a reload.
- **Fork reads only the store**: a source whose mark lives only in `fallbackSent` (unwritable store) gives its fork
  no mark until the fork opens.
- Agent changed or agent file edited outside the app: a closed session's mark is stale until it is opened (spec).

## D. Tests and housekeeping

- `fallback-state.mjs`: `set` does not check that `agent` is a string; `id in data` follows the prototype
  (`Object.hasOwn`); `get` / `all` re-read the file on each call.
- `relay-tools.test.mjs`: the `{ false, false }` case of `noRelay` is not tested.
- `createPending` (`fallback.mjs`): a throwing `onChange` escapes after the change (claim/add lose their return); the
  JSDoc does not mention `onChange` / `counts()`; `counts()` computes each count twice; no test that a `take` of an
  in-flight id fires no `onChange`.
- `main.mjs`: the agent lookup `configOptions.find((o) => o.id === "agent")?.currentValue` is written four times, plus
  once in `agentChanged`; a `currentAgentOf` helper would remove it.
- The decision in `recordRelayState` (map, else store; send on difference) has no test: main.mjs has none for it.
  Proposal: move it into a pure helper next to `fallbackSummary`.
- Task 4's first commit has no recorded RED run (the fix round's has).

## Not verified

- Windows, macOS and the packaged app.
- A real Copilot session with an org agent that restricts tools (corp PC), on ACP and on SDK.
