# MCP server status on the SDK path: deferred findings

Branch `feat/sdk-mcp-status`, on `feat/sdk-backend` (b5bbb73, merged again at 3dec99e: 4.2, 4.3 truncate in place,
4.4 questions, 4.6, setup in place, the read card's naming; line numbers below are of that merge). Task 4.7, the
part the owner picked: the session's MCP servers and their status (design section 3.7).

Built here:
- `electron/backend/sdk-mcp.mjs` (pure): the servers from the MCP events, the `mcp.list()` answers and the
  `mcp.listConfigured()` answers (`configured`, ~126: the app's own status `not_started`, `NOT_STARTED` ~15), the
  `mcp_servers_update`, the relay's line once per failure.
- `sdk-events.mjs`: the five `session.mcp_*` events are the root-only signal `mcp` (none in a replay).
- `sdk-backend.mjs`: `#readMcp` (`mcp.list()`, coalesced, ~208) once a new session's `start()` has played what it
  held (~521), at an opened session's first MCP event or root `user.message` (`#live` ~456), and after a reload;
  `#peekMcp` (`mcp.listConfigured()`, ~226) after an opened session's replay and held events (~563); `#showMcp`
  (~671); `reloadMcp()` (~1238). `start()` waits for neither.
- `session-updates.mjs`: `mcp_servers_update` is session state.
- `main.mjs`: `entry.mcp` (the last update, ~521), sent again to a reloaded window (`resumeSession`, alreadyOpen,
  ~737), IPC `sessions:mcpReload` (~1772: waits for the keeper, refused during a turn and on a handle without
  `reloadMcp`); `preload.cjs` `mcpReload`.
- Window: `renderer/mcp-status.js` (pure, one function scope: the chip's text, look, tooltip, the rows, the note for
  servers not started, `canReload`, `shiftInto`), the chip and its list in `app.js` (`mcpBox` ~421, `setMcp`,
  `mcpCanReload`, `setMcpReloadOff`, `toggleMcp`, `placeMcp`, `renderMcp`, `reloadMcp`, ~3245 to ~3340; `lastMcp`
  for a view not built yet, `closedIds` ~5031 for views closed in this run; cleared in `goDead` ~3771; `onNotice`
  waits for its view through `forView`), styles in `style.css` (`.mcp`, `.mcp-chip`, `.mcp-pop`, `.mcp-row`, `.mcp-note`).
- The double (`fixtures/sdk/scripted-runtime.mjs`, additive): the scenario option `mcp: { servers: [...] }`, the step
  `{ mcp: change }`, `mcp.list`, `mcp.listConfigured` (~1190, no load, no event) and `mcp.reload`; without the option
  nothing changes for older scenarios.

Live look (free calls only, two sessions per run created for it and deleted again; `session-state` 15 folders before
and after, none left; no prompt sent): the figures are in design 3.7.

Seeded faults: 33 of 33 caught (a script in the session's scratchpad, not kept). The first run missed two: a tool
count kept from `connected` to `pending` (a test added), and the backend's guard against sending an unchanged list
(removed: it repeated the state's own change check, which is seeded instead). The whole suite caught two more things:
`mcp-status.js` declared top-level names that another window script has (`statusText`: a SyntaxError in the window,
`McpStatus` undefined; now one function scope, `fallback-renderer.test.mjs` loads every window script together), and
the count of main's "Wait until Copilot finishes" refusals that read `turnRunning` (`backend-seam.test.mjs`, now 4).

## A. Worth doing first

1. **Decided, for the owner to revisit: an opened session starts no MCP server** (the coordinator's decision on the
   review's recommendation, 2026-12-04; design 3.7). A new session keeps `mcp.list()` at start (a prompt comes soon,
   and the relay's line comes before it). An opened one reads `mcp.listConfigured()` after its replay (the review
   measured 8 ms, no event, nothing started) and shows its servers "not started" (○ "MCP 0/n", the list's note
   "not started yet: they start at the first prompt, or with Reload") until the runtime starts them; `mcp.list()`
   follows at its first MCP event or root `user.message`. What follows from it:
   - The cost: an opened session's first prompt waits for the load that the open used to do in the background. The
     runtime loads at `send()`, before the `user.message`: 0.6 s with the relay up, up to 14 s with its port refused
     (the chip shows the servers connecting meanwhile).
   - An opened session's relay failure is told only at its first prompt (the load fails then), not when it opens.
   - Opening the list does not start the servers (only Reload or a prompt does): looking is not starting.
   - Reload before the first prompt (measured by the re-review): `mcp.reload()` on a session that never loaded
     starts only the relay (`pending`, `failed` after 13.8 s) and leaves the other server `not_configured`; the
     `mcp.list()` after it loads them all and tries the relay again (14.3 s more). So `reloadMcp()` is `mcp.list()`
     alone while the servers never loaded (`#mcpListed` false): one load, every server.
   - Where the decision does not hold: a session that had no turn and is opened again in the same run is created
     again (`#recreated`, no replay, `start()` ~521), takes the new session's path and so lists and starts its
     servers at the open.
   - Not verified: whether `mcp.list()` names a disabled server. `listConfigured()` names it (`enabled: false`,
     shown `disabled`); if the list leaves it out, the snapshot drops it and the chip's set changes at the first
     prompt (a free look with a disabled server in the config settles it).
   - The alternative the owner may prefer: `mcp.list()` for an opened session too (the chip right before the first
     prompt, the relay's line at once), at the cost of starting every configured server (a process per stdio
     server, up to 14 s of the runtime's work) for a session that is only read. It is one line (`#peekMcp()` ~563 →
     `#readMcp()`), and the tests say which.

2. **A broker restart and the relay's connection.** The relay restarter (`main.mjs` `restarter` ~1968) restarts the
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
   height beside the selects, the list near the right and the left edge of a narrow window (`placeMcp` moves it
   inside: `shiftInto`, 8 px; `max-width: min(460px, 80vw)`), long names, a long error (scroll box of 8 lines), the
   hollow dot of servers not started, the focus moving into the list.
2. **The runtime's error text is long and technical** ("failed to initialize MCP client: transport failure during
   send initialize request: Client error: request failed: error sending request for url (http://127.0.0.1:...)").
   The list shows all of it, the relay's line the first 300 characters. Proposal: a short sentence by
   `errorClassification` (`os_connection_refused` → "the relay broker does not answer"), the raw text in the list.
   The update does not carry `errorClassification` yet. The URL in it is the broker's (`<url>/mcp?peer=<alias>`), no
   token.
3. **Wording to confirm:** "connecting" for `pending`, "needs sign-in" for `needs-auth`, "not started" and its note,
   "app's own" as the relay's mark, the line's pointer "(MCP in the header: Reload)" instead of a button in the line;
   "MCP 0/3" for servers not started may read as a failure at a glance (the look is muted, the tooltip says why).
4. **The list is a small popover**: the focus moves into it on open (Reload, or the list itself when Reload is off);
   a Reload that goes off while focused (its click, a turn that starts) hands the focus to the list; Esc, Tab out
   (`focusout`), a click outside or on the chip close it. It is placed again when its servers change and on a
   window resize (a listener only while it is open). It has no arrow-key walk (it has one button).
   A server without a status change (no `tools_loaded`) shows no tool count.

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
7. **`not_configured` read as "not started"** in a `listConfigured` answer (what it said for every server before the
   load **[run]**). A server the runtime really cannot configure would show "not started" in an opened session until
   its first prompt, then its real status.
8. **Notices kept for a view:** a view closed in this run drops its old handle's late notices and MCP list
   (`closedIds`, cleared when the id is opened again). After a window reload, the notices of sessions main still has
   open but the window has not opened again are kept in `early` and shown when one is opened: they are that open
   session's lines, not an old handle's, so they were left as they are.
9. **The first-load hook** (`#live` ~456) reads the list at the first root `user.message` too, also for a session
   whose configured list is empty (one `mcp.list()` that answers none).
10. **Setup in place (a new command restarts Copilot, the view stays: `moved()` ~3002).** The restart closes the
    handle and opens a new one on the new runtime (`reopenInPlace` → `resumeSession` → `openSession`, a new `attach`
    entry): its state starts empty, so its first read is sent whole and replaces the chip's list (`not_started` from
    `listConfigured()` after a resume; `mcp.list()`, which starts them, after the create again of a turnless one). The
    old handle sends nothing after its close (`#showMcp` and `#emit` check `#gone`), so a late answer of the old
    process cannot overwrite it. A restart that cannot open the session again goes dead (`goDead`), which clears
    the chip. Left: until the new handle's first read answers (about 10 ms after its start) the chip shows the old
    process's list, and if that read answers no server, or fails, it keeps showing it (an empty first snapshot
    sends nothing: "a session without MCP servers gets no update"). That needs a new runtime without any server
    (the relay off, the built-in GitHub server off, none of the user's) or a broken connection, so it was left.
    Proposal if it matters: send a handle's first snapshot even when empty (`#showMcp`), and an empty list after a
    failed first read; `moved()` must not clear the chip itself, since the new handle's update may come before
    `setPrompt` answers.

## D. Tests and housekeeping

1. **UI check to add after 3.31 lands** (on the double; `scripts/ui-check/*` belongs to that work and was not
   touched here): a scenario with `mcp: { servers: [{ name: "files", status: "failed", error: "spawn files ENOENT",
   reload: { status: "connected" } }] }` and the relay on, and a prompt whose steps start with
   `{ mcp: { name: "relay", status: "failed", error: "connection refused" } }`. Check: the chip shows "MCP 1/2" with
   the warning look before the prompt; the list shows the error of `files` and the relay as the app's own; the prompt
   gives one notice line for the relay, a second prompt none; Reload makes `files` connected (the relay stays
   failed: the step's change is the double's state). Then close the session and open it again: the chip shows the
   hollow dot and "MCP 0/3", the list says "not started", no notice; its first prompt connects them (the scenario's
   statuses again: a resume starts with nothing loaded).
2. **Not measured:** a server failing in a real session (only the relay's refused port was looked at); a stdio
   server's error text; `session.mcp_server_needs_reconnect` (never seen: the rule is from the types); `needs-auth`
   and OAuth/login servers (V14); a resume: whether it loads the servers by itself and what `listConfigured` answers
   after it (a resume needs a stored session, which needs a prompt: not run here; the code shows whatever `live`
   says, and reads the list at the first MCP event); whether `mcp.list()` names a disabled server (A1);
   `session.mcp_server_removed` (never seen); the company PC with many configured servers (load time, the chip during
   a long load). Measured since (the re-review): `mcp.reload()` on servers never started (A1), two lists at once
   (one load), a list after a failed load (2 ms, no retry).
3. **The window's DOM code** (`setMcp`, `setMcpReloadOff`, `toggleMcp`, `placeMcp`, `renderMcp`, `reloadMcp` in
   `app.js`) has no unit
   test: its pure parts (`mcp-status.js`: `summary`, `rows`, `note`, `canReload`, `shiftInto`) are tested, the
   wiring by text tests (`main-sdk-backend.test.mjs`). D1 covers it.
4. **The live look is not a test.** A `COPILOT_LIVE_TEST` case could pin the measured order (lazy load, the events
   before the list's answer, the reload's pending-then-status, `listConfigured` starting nothing) for the next CLI
   version.
5. **`backend-seam.test.mjs` counts main's "Wait until Copilot finishes this turn." refusals** (now 4, with
   `sessions:mcpReload`). Another branch that adds a refusal changes the same number: the merge has to add both.

## Review (Opus 5.5, high, 2026-12-04)

Nothing must-fix. What the review verified:
- The list blocks nothing (measured live): `start()`'s own reads answered in 2 to 3 ms beside a `mcp.list()` of
  14.4 s (the relay's port refused).
- The runtime retries a refused relay port during the load: a listener started 2 s late got its request 40 ms after
  it came up. The servers load one after another.
- `mcp.listConfigured()` answered in 8 ms, sent no event and started nothing.
- The event translation matches the SDK's types; the relay's line comes once per failure; no injection (the window
  builds the list with `h()` and `textContent`); nothing new is logged beyond a failed read; Reload is refused during
  a turn; `backend-seam` 3 → 4 is right (D5).
- Its seeded faults: 29 of 36 caught.

The fix round (this file's state; the decision of A1 is the coordinator's on the review's recommendation):
1. An opened session reads `mcp.listConfigured()` and starts nothing; `mcp.list()` at its first MCP event or root
   `user.message`; a new session keeps the list at start. The app's own status `not_started` (chip, rows, note; no
   relay line for it); a snapshot no longer makes up `pending` for a server named without a status.
2. Tests that `start()` waits for neither read (a `mcp.list()` and a `mcp.listConfigured()` that never answer: the
   create, the open and a prompt still go on), on the double and on the hand-made fake.
3. A late notice or MCP list of a view closed in this run is not kept for a later view of the id (`closedIds`).
4. The list takes the focus when it opens and closes on `focusout`, as the ⋯ menu does.
5. The list is kept inside the window (`placeMcp`, `shiftInto`); the empty `.mcp` box is hidden over ACP.
6. Tests for the seeds the review missed: `reloadMcp()` without its list; the reads before the held events, on the
   new-session and the opened path (call order against a held title event, `sdk-backend-orders.test.mjs`); the
   window's Reload guard and its disabling (`canReload` in `mcp-status.js`, used in `setBusy`, `renderMcp` and
   `reloadMcp`); an error kept for any status.

Seeded faults of the fix round: 62 of 62 caught (the earlier 33, adjusted where the code moved, and 29 new ones: a
start that awaits the list, the reads before the held events, an opened session that lists, no list at the first
load, a list at every `user.message`, a configured read after the list was asked for, the reload without its list,
`not_configured` and `enabled: false` not mapped, a status made up, the error kept as given, the double's
`listConfigured` loading, the window's not-started look and note, `canReload`, `shiftInto`, each `closedIds` step, the
focus, `focusout`, the placement, the hidden box, the guard and the disabling in `app.js`, and `mcp-status.js`
without its function scope).

## Re-review (Opus 5.5, high, 2026-12-04)

Of 9ecea88 and 2bc0ea7. Nothing must-fix. What it verified:
- The decision works as described (measured live): an opened session starts nothing until its first prompt.
- ACP is unaffected (it sends no `mcp_servers_update`; the box stays hidden).
- The `closedIds` order is right (added in `dropView`, cleared after `views.set` in `openSession`); `shiftInto` is
  right.
- Its seeded faults: 16 of 22 caught.
- Live figures (CLI 1.0.119):
  - two `mcp.list()` calls at once join one load (both 14.3 s);
  - a list after a failed load answers in 2 ms and does not retry;
  - `mcp.reload()` on a session that never loaded starts only the relay (`pending` → `failed`, 13.8 s) and leaves
    the other server `not_configured`; the `mcp.list()` after it loads all and tries the relay again (14.3 s more).

Fixed in this round:
1. `#peekMcp` checks `#gone` and `#mcpListed` again after its await. `listConfigured()` answers at once also during a
   load, so an answer that came after the list's would have turned every server back to `not_started`. Test: the
   configured read held, the load's events and the list's answer, then the configured answer; the chip stays
   connected.
2. `reloadMcp()` on an opened session whose servers never loaded is `mcp.list()` alone (the figures above; A1).
3. A Reload that goes off while it has the focus (its own click, a turn that starts while the list is open) hands
   the focus to the list (`setMcpReloadOff`): a disabled button dropped it to the page, where Esc no longer closed
   the list.
4. The list is placed again when its servers change (a long error widens it from 260 to 460 px) and on a window
   resize (a listener only while it is open).
5. Tests for the seeds it missed:
   - the `idle` class: the levels now come from `McpStatus.LEVELS`, tested against `summary`;
   - the note line in `renderMcp`;
   - `#peekMcp`'s catch: a lost connection from `listConfigured` is told to the lease; after a close nothing is
     logged or told.

Seeded faults of this round: 15 new, all caught (the late configured answer, the reload before the first load, the
catch without `#lostIf` or without the close check, `LEVELS` without `idle`, the toggle without it, the note, an open
list not rendered or not placed on a change, the resize listener missing, kept or not placing, the focus handover,
`reloadMcp` and `setBusy` turning Reload off past `setMcpReloadOff`). The earlier 62 were run again: all caught.

What the decision costs and the open check are in A1 (the first prompt waits for the load; the turnless reopened
session lists at its open; whether `mcp.list()` names a disabled server).

Merge of `feat/sdk-backend` at 3dec99e (after c0e51e0 it had 4.3, truncate in place, too). The conflicts, all
"both added":
- the imports of `sdk-backend.mjs` (`RELAY_SERVER` and the questions);
- the signal list in `sdk-events.mjs`;
- the double's step docs;
- `setBusy` (Reload's line and Setup's comment);
- `goDead`, which now carries both deaths, so the chip is cleared there;
- the test files' ends, and the two `method` helpers of `main-sdk-backend.test.mjs` (one kept).

Checks after the merge:
- `backend-seam`'s count stays 4: the other branch added no refusal with that text.
- The held questions (4.4) are drained in `#drain`, before both MCP reads, as the held events were.
- A truncate in place (4.3) keeps the session and the handle, so the loaded servers and the chip stay.
- Setup in place: C10.
