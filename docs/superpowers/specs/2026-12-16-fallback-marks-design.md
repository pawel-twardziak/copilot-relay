# Reply fallback marks: sidebar and Communication panel

Short design (small change). Builds on the reply fallback (`2026-11-27-relay-fallback-design.md`).

## Intent

Today the reply fallback is visible only inside an open session's view (the "Forwarded replies" switch, the cards,
the system lines), and only after that view's first chain needed it. The owner wants to see, without opening a session,
that the app answers for it because its agent has no relay tools, and to tell in the Communication panel which
messages the app sent in place of an agent.

## Goals

- Sidebar row: a dim `↪` while the session's agent lacks the relay tools; `↪ N` (warning colour) while N forwards
  wait for approval. The second wins over the first on the same row. Both have a tooltip. A folded row counts both
  for its hidden sessions (`foldMarksEl`, `UiState.foldMarks`).
- Communication panel: a log row of a forwarded item gets a `↪ app` mark (tooltip "Forwarded by the app: the
  sender's agent has no relay tools"); a node whose session lacks the relay tools gets a `↪` corner pill next to
  `held` / `?` (`CommsText.cornerOf`).
- The state survives a restart and shows for closed sessions (last known).

## Non-goals

- No scan of every listed session's `events.jsonl` (approach 3, rejected: cost on every list refresh).
- No change to when or how forwards are made, nor to the in-view switch and cards.
- No mark on graph edges.

## Approaches

1. **Main keeps the state on disk (chosen).** `fallback-state.json` via `jsonFileMap`:
   `{ [sessionId]: { noRelay: boolean, agent: string, at: number } }`. Updated whenever main reads the tools anyway,
   and right after an agent change in an open session. Closed sessions show the last known state. Trade-off: an agent
   changed outside the app leaves a closed session's mark stale until it is opened.
2. Window only (`fbCannot` of open views + pending counts), nothing stored: the state mark vanishes on restart and for
   closed sessions. Rejected by the owner.
3. Read every listed session's history: exact, but too costly. Rejected.

## Design

**Main**
- New store (`electron/fallback-state.mjs`, no Electron imports, same style as `fallback-store.mjs`): `get`, `set(id,
  { noRelay, agent })` (writes only on change; `noRelay: false` with the default agent removes the entry), `delete`,
  `copy`, `all()`. Write failures are logged once and never thrown.
- "No relay tools" = the current agent lacks *either* `report_result` or `send_message` (`agentRelayTools`); the
  default agent never does.
- Recorded at: `fallback:note` and `fallback:chainEnded` (tools already read there); after `setConfigFollowing` sets
  `agent` (via `relayToolsAfterSet`, so the 2 s wait for `subagent.selected` applies); when a session opens (its
  `configOptions` known) and on a Copilot `config_option_update` that changes the agent. Each change sends
  `fallback:state` `{ sessionId, noRelay }` to the window.
- Pending counts: `pendingForwards` gains `counts()` (`{ [sessionId]: n }`, in-flight ones excluded as in `list`);
  every add/take/settle/release/drop sends `fallback:pending` `{ sessionId, count }`.
- `fallback:summary` IPC returns `{ [sessionId]: { noRelay, pending } }` for the window's start.
- Fork copies the state (`fallbackState.copy`), delete removes it, next to `fallbackSwitches`.
- With relay off for a session nothing is recorded (no fallback runs there).

**Window**
- `app.js` keeps a `fbMarks` map from `fallback:summary` and the two events; `item()` and `foldMarksEl` read it. An open
  view's own `forwards.length` wins over the map for its pending count (no flicker before the event).
- `CommsModel.build` carries `fallback: true` into `rows`; `live[id].noRelay` (from `fbMarks`) into nodes.
  `comms-view.js` `rowEl` draws the `↪ app` mark; `cornerOf` adds the `↪` pill (also counted in `nodeWidths`).
- Wording lives in `fallback.js` (marks' titles) and `comms-text.js` (pill title).

## Left to the builder

- CSS of the marks (reuse `.held-mark` / `.cn-pill` looks; dim = `var(--muted)`).
- Exact hook for the Copilot-side agent change (ACP `config_option_update`, SDK handle event).

## Known limitations

- An agent changed outside the app (another CLI) is not seen until the session is opened in the app.
- An agent file edited to add/remove relay tools while the session is closed: same.
