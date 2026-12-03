# The broker's own sessions on the SDK (tasks 6.3 to 6.5): deferred findings

Branch `feat/broker-sdk-agent`, from `feat/sdk-backend` at `f94d14c`: `src/sdk-agent.mjs` (the agent),
`killAllSync()` and the protocol-mismatch wording in `electron/copilot-runtime.mjs`, `server.mjs` on the agent
(one runtime, `copilotCommand`, the asynchronous shutdown, kind `broker`, `/health.brokerSessions`), the app's
restart question on `brokerSessions ?? acpSessions`, the import guard's one-pass scanner, the page's names, the
READMEs. `src/acp-agent.mjs` is deleted; no test used it.

Not reviewed yet when this was written. Everything ran on Windows only, on the fake SDK and the scripted runtime:
`sdk-agent.test.mjs` (16), `sdk-agent-orders.test.mjs` (25), `broker-sessions.test.mjs` (7, with W6),
`broker-imports.test.mjs` (4), and the whole suite (1913 tests: 1887 pass, 19 skipped, 7 fail, the symlink EPERM
tests of `file-access` and `history`, known failures on this machine).

W6 is closed for the scripted runtime on Windows (A2 says what is left). What is open:

## A. Worth doing first

1. **No real Copilot ran under the agent.** The session options (`systemMessage` append, `model`,
   `includeSubAgentStreamingEvents: false`, the relay as `mcp.servers.relay`), the permission requests of a real
   turn, Stop on a real turn and the exit's words with a real CLI's stderr come from the design and the app's
   fixtures, not from a run of the broker.
   - W5 (section 8 of the design): a model given as a session option where it was `--model`; whether an unknown
     id fails the start with a readable message is not known. The 502 carries whatever the SDK says.
   - Relay auto-approval needs `mcpConfigSource: "user"` on the tool's `tool.execution_start`; fixture `mcp`
     (the app's run) shows it for an `mcp.servers` entry, and `sdk-agent-orders.test.mjs` replays that fixture.
     If a real broker session shows it otherwise, relay tools get a card instead of being approved (the safe
     side).
   - Proposal: the manual run of section 7 (a session from the page, a prompt, a relay message to a terminal
     session, a permission, Stop, close) plus one start with an unknown model id. It costs a few prompts.

2. **W6 is shown for the scripted runtime on Windows only.** Measured before the fix, the scripted runtime with
   its stdin on `NUL` (as a runtime that does not watch its stdin), started through the shell: the broker's exit
   without a stop left it running 2 of 2 times, an exit right after a `stopAll()` that was not awaited 5 of 5
   times, an exit after `await stopAll()` 0 of 3 times. On Windows the job object of libuv takes only the shell
   with it. `shutdown()` now waits for `stopAll()` at most 5 s and then calls `killAllSync()` (a synchronous
   `taskkill /T /F`; on POSIX a synchronous SIGKILL of the process group). `broker-sessions.test.mjs` "W6 … with
   no time to wait" fails without that call.
   - Not verified: Linux and macOS (the CI runs the test on Ubuntu; nobody has looked at that run yet); whether
     the real CLI ends by itself when its stdin pipe ends (if it does, W6 matters less).
   - Not covered: a broker that is killed hard (Task Manager, `taskkill /F`, a crash) runs no handler; on
     Windows its runtime then lives on until something stops it. The scripted runtime ends with its stdin pipe;
     the real CLI may not.
   - Proposal: read the CI's Ubuntu run of `broker-sessions.test.mjs`; once, with a real CLI, kill a broker that
     holds a session and look for a `copilot` process left behind. If one is left, the runtime module could
     start the runtime with a watcher of the broker's pid, or the broker could kill a runtime it finds recorded
     from its previous run at start.

3. **Two shared helpers are copied, because this branch's base does not have them.** The translator's
   `start(toolCallId)` (commit `c1c79a6` on `feat/sdk-session`) and `isLostConnection` of
   `electron/backend/sdk-options.mjs` are not on `feat/sdk-backend`.
   - `src/sdk-agent.mjs` `startOf()` builds `decide()`'s `context.start` from `translator.tool(id)`; on this base
     the translator keeps no `mcpToolName`, so the card's `tool` falls back to the request's `toolName` without
     its `relay-` prefix (the same name for every relay tool).
   - `src/sdk-agent.mjs` `isLostConnection()` is a copy of the backend's regular expression.
   - Proposal: after both branches are merged, use `translator.start(id)` and import `isLostConnection` from
     `sdk-options.mjs` (the guard test then checks that module's imports too), and delete the copies.

4. **One runtime carries every broker session** (design B1). A crash of it ends all of them; each gets one red
   line "Copilot stopped …" and its column turns grey. How many sessions one runtime carries well was not
   measured (design backlog C3).
   - Proposal: keep; look again if the owner runs many start-up sessions.

## B. Window and wording

1. **The page was not opened in a browser.** A manual check must look at:
   - a session made with the form: the info line says "GUI", the state goes "start…", then "idle"; a prompt
     turns it "working", then "idle";
   - the Stop button shows on a GUI session only, with the tooltip "stop the turn"; Stop ends the turn with the
     translator's line "Info: Operation cancelled by user" in the text, and the next queued message runs;
   - × asks "Close session <name>?" and the column goes;
   - a permission card shows "Allow once", "Allow for this session" (shell, write, read and MCP requests only),
     "Deny", and the page's own "Cancel"; it goes away after an answer, after a Stop, and when the runtime ends;
   - a session whose runtime died keeps its column, greyed, "ended", with one red line "<name>: Copilot stopped
     …" (with ACP the column disappeared: the removal said "user");
   - terminal and MCP peers look as before.
2. **The card's Cancel is a second Deny.** `resultFor(decided, null)` is `{ kind: "reject" }`; ACP had a
   separate "cancelled" outcome. The design keeps the card unchanged.
   - Proposal: drop the Cancel button, or give it the tooltip "the same as Deny".
3. **A notice looks like an error.** The turn rules' notices (for example "Copilot did not run this message.")
   go out as `system` lines, which the page shows red like errors (decision, see C7).
4. **The words of a failed start were written for the app.** The 502 carries the first 500 characters of the
   runtime module's message (for example `Could not start "copilot": …` and the end of its stderr); only the
   protocol-mismatch sentence was reworded ("this Copilot speaks protocol version 3; version 4 is needed").
5. **The warning about `autoApproveTools`** goes to the broker's stderr only (and so its log file); the page shows
   nothing, and a card for that tool simply waits.

## C. Small behaviour

The design does not say these; the agent takes the reading closest to the ACP agent, or the safe one:

1. When the session ends (the runtime's exit, a shutdown of type error), every open card gets `permission_done`,
   so the page keeps no card nobody can answer (`#exit`).
2. `autoApproveTools` entries may be written as the card's title (`relay-send_message`), which the old rule
   accepted; a value that is not an array approves nothing and is not warned about (`autoApproveNames`).
3. `createSession` has no time limit, as ACP's `session/new` had none: a runtime that never answers keeps the
   `POST /api/sessions` request open.
4. `copilotCommand` is checked with `normalizeCommand` (a string without line breaks, not too long); a refused
   value falls back to `copilot` with a warning.
5. While the broker stops, `POST /api/sessions` answers 503. `/health` still answers with the old pid until the
   exit (the restart's stop step polls for 10 s; the shutdown takes at most 5 s plus a synchronous kill).
6. An answer the runtime takes as too late (`success: false`) is only logged; an answer it refuses (not a lost
   connection) becomes a red line, while the card is already gone.
7. A notice of the turn rules is a `system` line of the session, as the design's B3 says; it is not marked as a
   notice on the page.
8. A `send()` that has not answered when a Stop is through is given up with `turns.sendFailed(token, "Copilot
   did not answer the message.")`, which the turn rules settle as cancelled while a Stop runs. The design's
   pseudo-code only dropped the token; this keeps the turn rules' count of unanswered sends right. A late answer
   is ignored.
9. The next queued prompt goes out in a microtask after the settle, not inside the turn rules' callback: the page
   sees "idle" and then "working" between two queued prompts, as with ACP.
10. A start that fails does not close the agent; `createOwnSession` stops it and removes the peer (reason
    "user", as before).
11. The model id is trimmed; an empty one means no model (the account's default).
12. A message for a GUI session that arrives after the session ended goes to the registry's inbox (the agent's
    `enqueue` returns false), and the peer is removed right after, as with ACP.
13. On POSIX a runtime that ignores SIGTERM takes up to 3.5 s to stop (`killGraceMs` + 500); the shutdown waits
    for it. Not run on POSIX.

## D. Tests and housekeeping

1. Nothing ran on Linux or macOS, nothing with the real SDK (the root's `node_modules` of this checkout has no
   `@microsoft/copilot-sdk`; the broker test loads the fake one through `COPILOT_RELAY_SDK_MODULE`), and the
   packaged app was not started (the broker does not ship with it; the app's restart question reads the new
   field).
2. The 503 during the shutdown has no test: the time between the shutdown's start and the exit is too short to
   hit on Windows, where a signal ends the process at once.
3. The import guard's scanner decides whether a `/` starts a regular expression from the token before it; after
   `)` it reads a division, so `if (x) /re/.test(y)` would be misread. A misread usually ends in an unterminated
   string and fails the test with the file's name (the safe side).
4. `broker-restart-e2e.test.mjs` copies `electron/*.mjs` and `electron/backend/` into its repo copy; a new folder
   the broker reaches must be added there.
5. `broker-helper.mjs` pipes the broker's stderr (and passes it through) so a test can read the warnings.
6. The W6 tests read the runtime's pid from `SCRIPTED_LOG_FILE` and kill a runtime that outlived the test, so a
   failure leaves no process behind.
7. The message log keeps the `acp:` keys of earlier runs; a start-up session's old messages no longer join its
   `broker:` key (design backlog C7).
