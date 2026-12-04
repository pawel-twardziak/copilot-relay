# MCP server status on the SDK path: deferred findings

Branch `feat/sdk-mcp-status`, on `feat/sdk-backend` (b5bbb73). Task 4.7, the part the owner picked: the session's
MCP servers and their status (design section 3.7).

Built here:
- `electron/backend/sdk-mcp.mjs` (pure): the servers from the MCP events and the `mcp.list()` answers, the
  `mcp_servers_update`, the relay's line once per failure.
- `sdk-events.mjs`: the five `session.mcp_*` events are the root-only signal `mcp` (none in a replay).
- `sdk-backend.mjs`: `#readMcp` (`mcp.list()`, coalesced) after `start()` has played what it held (new session,
  `#start` ~392) and after the replay (~434); `#showMcp` (~542); `reloadMcp()` (~1043).
- `session-updates.mjs`: `mcp_servers_update` is session state.
- `main.mjs`: `entry.mcp` (the last update, ~513), sent again to a reloaded window (`resumeSession`, alreadyOpen,
  ~713), IPC `sessions:mcpReload` (~1692: waits for the keeper, refused during a turn and on a handle without
  `reloadMcp`); `preload.cjs` `mcpReload`.
- Window: `renderer/mcp-status.js` (pure: the chip's text, look, tooltip, the rows), the chip and its list in
  `app.js` (`setMcp`, `toggleMcp`, `renderMcp`, `reloadMcp`, ~2958 to ~3020; `lastMcp` for a view not built yet;
  `onNotice` now waits for its view through `forView`), styles in `style.css` (`.mcp-chip`, `.mcp-pop`, `.mcp-row`).
- The double (`fixtures/sdk/scripted-runtime.mjs`, additive): the scenario option `mcp: { servers: [...] }`, the step
  `{ mcp: change }`, `mcp.list` and `mcp.reload`; without the option nothing changes for older scenarios.

Live look (free calls only, two sessions per run created for it and deleted again; `session-state` 15 folders before
and after, none left; no prompt sent): the figures are in design 3.7.

Seeded faults: 33 of 33 caught (a script in the session's scratchpad, not kept). The first run missed two: a tool
count kept from `connected` to `pending` (a test added), and the backend's guard against sending an unchanged list
(removed: it repeated the state's own change check, which is seeded instead). The whole suite caught two more things:
`mcp-status.js` declared top-level names that another window script has (`statusText`: a SyntaxError in the window,
`McpStatus` undefined; now one function scope, `fallback-renderer.test.mjs` loads every window script together), and
the count of main's "Wait until Copilot finishes" refusals that read `turnRunning` (`backend-seam.test.mjs`, now 4).

## A. Worth doing first

1. **The list at start starts the servers of a session that is only looked at.**
   `#readMcp()` in `start()` (sdk-backend.mjs ~392 new, ~434 opened). The runtime loads a session's MCP servers
   lazily, at the first `send()` or the first `mcp.list()` **[run]**. The list at start makes the chip right before
   the first prompt, and the first send would wait on the same load anyway. But an opened session the user only reads
   now starts every configured server: a process per stdio server, 0.6 s to 14 s of the runtime's work (14 s when
   the relay's port refuses), on a company PC with many servers perhaps more.
   Proposal: read `mcp.listConfigured()` at start instead (measured: it answers `not_configured` per server before
   the load and does not start one; its `live` field has the status after it). Show the chip as "MCP 0/n" with a
   muted look until the first send, then read `mcp.list()` (or on a click on the chip). Or keep the list for a new
   session (a prompt comes soon) and use `listConfigured` for an opened one. Needs the owner's choice; with either,
   the relay's line comes only at the first prompt.

2. **A broker restart and the relay's connection.** The relay restarter (`main.mjs` `restarter` ~1861) restarts the
   broker; whether a session's HTTP MCP client to `relay` fails then, reconnects by itself or says
   `needs_reconnect` was not looked at. Measured only: a relay that failed connects at `mcp.reload()` once its port
   listens again. Proposal: measure it (a free look: list, restart the stub, list again); if it stays failed,
   main calls `reloadMcp()` on the open SDK sessions whose relay server is failed after a restart that went well.

3. **`needs-auth` has no sign-in.** The chip says "needs sign-in" and the relay's line "needs authentication", but
   the app offers no way to sign in (V14: no such server was configured in any run). Proposal: look in `rpc.d.ts`
   for an MCP login call and measure it with a server that needs one (company PC), then offer it in the list.

## B. Window and wording

1. **Not seen in a window.** No UI check ran (task 3.31's checks are built in parallel); the chip's and the list's
   CSS were written against the header's chips (`.usage-chip`, `.more-menu`) without a look. Check: the chip's
   height beside the selects, the list near the right edge of a narrow window (`left: 0`,
   `max-width: min(460px, 80vw)`), long names, a long error (scroll box of 8 lines).
2. **The runtime's error text is long and technical** ("failed to initialize MCP client: transport failure during
   send initialize request: Client error: request failed: error sending request for url (http://127.0.0.1:...)").
   The list shows all of it, the relay's line the first 300 characters. Proposal: a short sentence by
   `errorClassification` (`os_connection_refused` → "the relay broker does not answer"), the raw text in the list.
   The update does not carry `errorClassification` yet. The URL in it is the broker's (`<url>/mcp?peer=<alias>`), no
   token.
3. **Wording to confirm:** "connecting" for `pending`, "needs sign-in" for `needs-auth`, "app's own" as the relay's
   mark, the line's pointer "(MCP in the header: Reload)" instead of a button in the line.
4. **The list is a small popover**, closed by a click outside, Esc or a click on the chip; focus is not kept inside
   it. A server without a status change (no `tools_loaded`) shows no tool count.

## C. Small behaviour

1. **Several updates per load:** every event of a load that changes something sends the whole list (6 updates for
   the two servers of fixture `mcp`). Small objects; a coalescing per tick could cut them to one or two.
2. **The relay's line after a removal:** `ownFailure()` keeps `told` while the own server is missing. A relay
   removed while failed and listed again as failed gets no second line (only `connected` resets it). No path that
   removes the relay is known.
3. **A list that fails** (after a start or a reload) is a log line only (`coalesced`), and the chip keeps what it
   had. A reload that fails shows "Could not reload the MCP servers: <Copilot's words>" in the window.
4. **A reload during a turn** is refused by main ("Wait until Copilot finishes this turn.", also for a turn the app
   did not start: `handle.busy`), and the window's Reload is off while busy. The reload's own events come during
   the reload; a turn started right after it may meet servers still `pending` (the runtime waits for them, as at a
   first send).
5. **Fields not passed on:** the list answer's `url`, `serverMetadata` and `host` (`failedServers`,
   `needsAuthServers`, ...), and an event's `errorClassification`.
6. **The double** marks the relay of the session options as connected with one tool when the `mcp` option is on,
   and has no servers without it (so no older scenario shows a chip). A reload of a server without `reload` in its
   scenario entry ends in the status it had (a failed one fails again).

## D. Tests and housekeeping

1. **UI check to add after 3.31 lands** (on the double; `scripts/ui-check/*` belongs to that work and was not
   touched here): a scenario with `mcp: { servers: [{ name: "files", status: "failed", error: "spawn files ENOENT",
   reload: { status: "connected" } }] }` and the relay on, and a prompt whose steps start with
   `{ mcp: { name: "relay", status: "failed", error: "connection refused" } }`. Check: the chip shows "MCP 1/2" with
   the warning look before the prompt; the list shows the error of `files` and the relay as the app's own; the prompt
   gives one notice line for the relay, a second prompt none; Reload makes `files` connected (the relay stays
   failed: the step's change is the double's state).
2. **Not measured:** a server failing in a real session (only the relay's refused port was looked at); a stdio
   server's error text; `session.mcp_server_needs_reconnect` (never seen: the rule is from the types); `needs-auth`
   and OAuth/login servers (V14); whether a resume loads the servers or only the first send or list does (the code
   reads the list after the replay either way); `session.mcp_server_removed` (never seen); the company PC with many
   configured servers (load time, the chip during a long load).
3. **The window's DOM code** (`setMcp`, `toggleMcp`, `renderMcp`, `reloadMcp` in `app.js`) has no unit test: its
   pure parts (`mcp-status.js`) are tested, the wiring by text tests (`main-sdk-backend.test.mjs`). D1 covers it.
4. **The live look is not a test.** A `COPILOT_LIVE_TEST` case could pin the measured order (lazy load, the events
   before the list's answer, the reload's pending-then-status) for the next CLI version.
