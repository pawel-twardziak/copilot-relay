# The broker's own sessions on the Copilot SDK: design (task 6.1)

Status: draft after two reviews (Opus 5.5, high), 2026-12-03. Part of the ACP to SDK migration
(`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`, Phase 6). It builds on the app's design
(`2026-12-03-acp-to-sdk-design.md`, "the app's design" below) and on its measurements; nothing was measured for
this document alone, except the two runs of section 8. Marks: **[run]** measured on CLI 1.0.119 for the app's design, **[types]** read from the
types or the code of SDK 2.0.1, **[code]** read from this repository, **[owner]** a decision the owner can change
(section 9), **[open]** not known (section 8).

## Intent

The broker starts Copilot sessions of its own: from the form on its web page (`POST /api/sessions`) and from
`startupSessions` in `relay.config.json`. Each is a `copilot --acp --stdio` process driven by
`src/acp-agent.mjs` (158 lines). This is the last ACP client in the repository. It moves to the SDK so that the
repository has one way to talk to Copilot, and `--acp` can go.

## Goals

- The web page works as today: text and thoughts stream in, tools show their title and state, a permission asks
  with buttons, Stop ends the turn, messages queue while the session works, closing ends the session.
- `server.mjs` changes only where it builds, names and wires the agent: the new agent has the events and
  methods of `AcpAgent`, plus two events (`notice`, `permission_done`).
- The broker's install does not grow by the runtime bundled with the SDK (191 MB on Windows ARM64 **[run]**),
  if that can be had without making the install fragile (section 3).
- A broker without the desktop app's dependencies installed (`electron/node_modules`) still starts.

## Non-goals

- New features on the web page (questions from the agent, model switching, history).
- Resuming a broker session after a broker restart. Today a restart ends them; that stays.
- Moving the terminal sessions (the `copilot-relay` extension) or MCP clients: they do not use ACP.

## Anti-goals

- A second translator of SDK events. The app's pure modules are the one reading of the SDK's events.
- A broker that needs Electron, or any package of `electron/package.json`, to start.
- An install that works only on a machine with a compiler.

---

## 1. What exists today **[code]**

| Piece | What it does |
|---|---|
| `src/acp-agent.mjs` `AcpAgent` | starts `copilot --acp --stdio [--model m]` through the shell on Windows, `initialize`, `session/new { cwd, mcpServers }`; its own prompt queue (one `session/prompt` at a time); the role text is put in front of the first prompt; `session/request_permission` becomes a `permission` event; `session/cancel`; `stop()` kills the process |
| events | `status { state: "idle" \| "working" \| "exited", sessionId?, code? }`, `update` (an ACP session update), `queue` (length), `turn_end` (stop reason), `permission { reqId, toolCall, options }`, `error`, `log` |
| `server.mjs` `createAcpSession` | registers the peer (`kind: "acp"`, key `acp:<name>` or `acp:<name>:<time>`), builds the agent with the relay's MCP server (`/mcp?peer=<key>`) and `COPILOT_RELAY_MANAGED=1`, wires it; a failed start closes the session and answers 502 |
| `server.mjs` `wireAcp` | `agent_message_chunk` and `agent_thought_chunk` → `chunk`; `tool_call` and `tool_call_update` → `tool { id, title, status }`; `status`, `queue`, `turn_end` → the same; `permission` → auto-approved when the tool call's title is in `autoApproveTools` (default `send_message`, `list_sessions`; also as `relay-<name>`), else shown; `error` → a `system` line; `log` → stderr with `RELAY_DEBUG` |
| routes | `POST /api/permission { agent, reqId, optionId }` (a `null` option is "cancelled"; it broadcasts `permission_done` whatever the agent answered), `POST /api/cancel { agent }`, `DELETE /api/sessions`, `/health.acpSessions` |
| `public/index.html` | kind `acp` is labelled "GUI"; Stop and Close buttons; the permission card shows `toolCall.title` and one button per option (`name`, `optionId`) plus Cancel; a peer removed with reason `"user"` loses its column, any other reason greys it out |
| the app | `main.mjs` reads `acpSessions` from `/health` for the "Update and restart broker" question (`renderer/broker-restart.js`) |

Two faults of today that the new agent does not keep: a message that arrives while the session starts waits
until the next message (`start()` never pumps); and a session whose process exits is removed with reason
`"user"`, so its column and its error line vanish.

## 2. Shared code **[owner]**

The broker imports the app's modules from `electron/`; nothing is copied.

| Module | Used for |
|---|---|
| `electron/copilot-runtime.mjs` | the runtime process and its leases (the app's design, D4 and section 4.1) |
| `electron/backend/sdk-events.mjs`, `sdk-tools.mjs` | SDK events → session updates |
| `electron/backend/sdk-turns.mjs` | when a prompt ends |
| `electron/backend/sdk-permissions.mjs` | a permission request → card, an answer → decision |

- Why not a copy, as `child-command.mjs` has: that file is small and frozen; these are about 2000 lines that
  will change with every SDK release, and a compared copy would have to change in step each time.
- Why they live in `electron/`: the packaged app ships only that folder. The broker always runs from a checkout
  of the repository ("Update and restart broker" checks for `server.mjs` in the top folder of a git repository),
  so `electron/` is beside it.
- The cost: a change made for the app (the wording of a card, a turn rule) changes the broker too. The agent's
  tests run the shared modules, in the same suite, so such a change shows there.
- **The rule that makes it safe:** a module of `electron/` that `server.mjs` or a file of `src/` imports
  (statically or dynamically; today that is `./electron/main-log.mjs`), and everything it imports, may import
  only Node's built-ins and other such modules. A guard test walks the static imports from every such import
  and fails on any other specifier. Dynamic imports inside those modules are not walked, with one known case:
  `copilot-runtime.mjs` names `@microsoft/copilot-sdk` in its default loader, which the broker does not use (see
  `loadSdk` below); the test fails on any other dynamic import of a package there.
- What breaks the rule today: `copilot-runtime.mjs` imports `killTree` from `job-runner.mjs`, which imports
  `jobs.mjs`, which imports `croner` (a package of `electron/package.json` only). Task 6.2 moves `killTree` into
  a file of its own (`electron/kill-tree.mjs`, added to `build.files` of `electron/package.json`);
  `job-runner.mjs` imports it from there. `sdk-permissions.mjs` imports `isRelayTool` from `delegation.mjs`,
  whose own imports (`child-command.mjs`, `context-tier.mjs`, `file-access.mjs`, `paths.mjs`) are Node-only
  **[code]**; the guard test keeps it so. None of the modules has side effects at import or reads the app's
  paths **[code]**.
- The SDK is loaded by the caller: `createCopilotRuntime({ loadSdk })`. The broker passes its own
  `() => import("@microsoft/copilot-sdk")`, written in `server.mjs`, so the copy is the one of the root
  `package.json`. It does not use the runtime module's default loader (that one looks in `electron/node_modules`
  first).
- The pure modules reach `main` with the cut-over (task 3.34). Tasks 6.3 to 6.5 are built after it, or on a
  branch of `feat/sdk-backend` that merges with it. Task 6.2 needs only what is on `main`.

## 3. The SDK as a dependency of the broker (task 6.2)

- Root `package.json`: `"@microsoft/copilot-sdk": "2.0.1"`, the same pinned version as `electron/package.json`; a
  test compares the two.
- What the SDK brings **[types]**:
  - eight platform packages as `optionalDependencies` (`@microsoft/copilot-sdk-<os>-<cpu>`, the bundled runtime,
    191 MB here). The broker never uses a bundled runtime: it connects to the installed CLI (D4). At load the
    SDK imports its own files, `vscode-jsonrpc` and Node's built-ins (`lossless-json` lazily); the platform
    package is resolved only on the paths that start a bundled runtime, never for a client connected over TCP.
  - `koffi` (a native FFI library, 1.9 MB) as a regular dependency, with an install script and 20 optional
    native packages (`@koromix/koffi-<os>-<cpu>`). It is imported only by the SDK's in-process FFI host, which
    is loaded dynamically on that path alone; nothing touches it at import time or over TCP.
- **Keeping the bundled runtime out [owner].** `omit=optional` alone breaks the install: npm leaves koffi's
  native package out too, koffi's install script then tries to build from source and fails where no CMake is
  installed (reproduced by the review on a copy of koffi). So two flags go together, `--omit=optional
  --ignore-scripts`, and only on the command line:
  - `electron/broker-restart.mjs` `npmCommand` adds them to its `npm ci` (both return sites;
    `broker-restart.test.mjs` pins the arguments);
  - the README's install line for the broker becomes `npm install --omit=optional --ignore-scripts`, with one
    sentence on why.
  - **No root `.npmrc`.** npm hands every setting of a project `.npmrc` on to the scripts it runs, so the file
    would also change `npm run app:install` and `npm run app` (they run npm in `electron/`): the app's install
    would lose its optional packages and install scripts, and `npm run app` would skip the `prestart` that
    copies `relay-client.mjs`, leaving the relay silently off (reproduced by the review).
  - The costs: someone who runs a plain `npm install` gets the 191 MB (nothing breaks); koffi is installed but
    cannot be loaded (nothing loads it); a later dependency of the broker that needs an install script or an
    optional package would silently not work after an update from the app. The root lock file has neither today
    (no optional package: its three `optional` marks are peer dependencies; no `hasInstallScript`) **[code]**.
  - **This is proven by an install run before it is merged** (W1). If the run fails, or the owner prefers a
    plain install, the fallback is to install everything: no flags in `broker-restart.mjs` and none in the
    README.
- `npm ci` runs while the old broker still runs and empties `node_modules` first. The SDK imports some of its
  files lazily, so a broker that is creating a session at that moment can fail; the update stops the broker
  right after the install anyway. The comment in `broker-restart.mjs` that says the running broker is not
  affected is corrected.
- The installs of this task need the network, so the owner runs them.

## 4. The runtime (task 6.3)

- One `createCopilotRuntime` in the broker process, made in `server.mjs` and handed to every agent. The command
  is `config.copilotCommand ?? "copilot"` (new, optional key of `relay.config.json`; today the command cannot be
  set) and runs through the system shell in headless mode as in the app, so an npm `copilot.cmd` works.
- All sessions of the broker share that one process, where each had its own **[owner]**. What follows from it:
  - A runtime that dies ends every broker session at once (section 5.8 says what the page shows).
  - `--model` was an argument of the process; it becomes the session option `model` (section 5.1).
  - Copilot's stderr is no longer a session's own: `RELAY_DEBUG` prints the agent's `log` lines; the runtime
    keeps only the end of its stderr, which the agent adds to the error of a failed start or an exit.
  - After a start that failed, the runtime module refuses new starts for 60 s (`failureHoldMs`), also when the
    cause is gone; a failure because nobody is signed in is not held **[code]**.
  - How many sessions one runtime carries well was not measured.
- The environment is `copilotEnv(process.env)` (it sets `COPILOT_RELAY_MANAGED=1`, which keeps the
  `copilot-relay` extension passive in these sessions) **[code]**.
- A start that fails (the program is missing, a protocol mismatch, not signed in) rejects `agent.start()`; the
  route answers 502 with the first 500 characters of the runtime's message. The runtime module's
  protocol-mismatch text says "the app needs …"; it is reworded there to name no reader ("needs …").
- `shutdown()` of the broker becomes asynchronous and is reached three ways (the socket close of
  `/api/shutdown`, its timer, a signal), so it runs once: the agents are stopped, `runtime.stopAll()` is awaited
  for at most 5 s (the runtime's own kill escalation takes up to 3.5 s **[code]**), then `process.exit(0)`.
  Whether a runtime process can outlive the broker on Windows, where the tree is killed by an asynchronous
  `taskkill`, is W6.

## 5. `src/sdk-agent.mjs` (task 6.3)

`new SdkAgent({ name, role, cwd, model, relay: { url }, runtime, command })`, an `EventEmitter` with the events
of section 1 and the same methods (`start`, `enqueue`, `answerPermission`, `cancel`, `stop`), plus:

- `notice` (a text): something the user should read that fails no prompt. `server.mjs` shows it as a `system`
  line of the session, like `error`.
- `permission_done { reqId }`: a request ended without an answer from the page (the runtime completed it: a
  Stop, a hook). `server.mjs` broadcasts `permission_done`, so the card goes away.

`log` lines end with a newline.

### 5.1 start()

```
lease = await runtime.acquire(command)
session = await lease.client.createSession({
  clientName: "copilot-relay-broker",
  workingDirectory: cwd,
  enableConfigDiscovery: true,
  model,                                           // only when the form or the config gave one
  events: { streaming: true, includeSubAgentStreamingEvents: false, onEvent },
  permissions: { onRequest: () => ({ kind: "no-result" }) },      // the app's design, section 5
  mcp: { servers: { relay: { type: "http", url, headers: {}, tools: ["*"] } } },
  systemMessage: { mode: "append", content: role },               // section 5.2
})
```

- `includeSubAgentStreamingEvents` is `true` by default **[types]**; the page shows no sub-agent text
  (section 5.4), so it is turned off.
- Events that arrive before `createSession` resolves are held and handled after it, as in the app's design (A10).
- **A stop during the start.** `stop()` can run while `acquire` or `createSession` is pending (the page's ×
  while the column says "start…", the 502 path, a shutdown). `start()` checks a `stopped` flag after each
  `await`: when set, it disconnects the session it got, releases the lease and rejects. A start that fails
  after `acquire` releases the lease itself.
- Then `status { state: "idle", sessionId }`, and `pump()`: messages that arrived during the start are sent.
- No `interaction` handler: the model is not offered the tools that ask the user **[run]**.

### 5.2 The role text **[owner]**

Today the role text ("You are session … in copilot-relay …") is put in front of the first prompt. It becomes
`systemMessage: { mode: "append", content }` of `createSession`: measured to reach the model **[run]**.

- Better than a prefix: it does not show up as text of the user, and a compaction of the history does not
  summarise it away.
- What changes: the text is not stored with the session **[run]**. A broker session that is later resumed
  somewhere else (a terminal, the desktop app) has no trace of it, where today it is the first message forever.
  The desktop app gives its own session prompt to a session it opens; a terminal session gets the relay's hint
  from the extension.
- The alternative, keeping the prefix, costs nothing and changes nothing; it is the fallback if the owner
  prefers it.

### 5.3 Prompts

The agent keeps its own queue, as today (the page shows "queued: n"): one prompt is with the runtime at a time.

```
enqueue(text):  if (closed) return false
                queue.push(text); emit queue; pump(); return true
pump():  if (closed || cancelling || active || !session || queue.length === 0) return
         text = queue.shift(); emit queue
         t = turns.send(id)                       // id: a fresh clientTurnId
         active = t; show()
         sendUnderWay = session.send({ prompt: text, clientTurnId: id }).then(m => turns.sent(t, m), e => turns.sendFailed(t, e))
onSettle(t, outcome):  if (closed || t !== active) return
                       outcome.result ? emit turn_end(outcome.result) : emit error(outcome.error)
                       active = null; show(); pump()
onBusy():  show()
show():  state = active || turns.busy ? "working" : "idle"; emit status when it changed
```

- `turns` is `createTurns` of `sdk-turns.mjs` (the app's design, section 3.5); every live event goes to
  `turns.event()`. The stop reasons are `end_turn` and `cancelled`, as ACP's.
- `sendUnderWay` never rejects (both outcomes are handled where it is made), so whoever waits for it cannot be
  thrown at.
- **The shown state is `active || turns.busy`**, never one of the two alone: a turn the runtime starts by
  itself (a background shell that ends starts one, fixture `steering-immediate`) sets `turns.busy`, and its end
  must not show "idle" while a prompt of the agent runs or waits.
- **The next prompt goes out at the settle**, which is the root `assistant.idle` of the turn before it. The
  turn rules take a prompt that is still waiting at a `session.idle` for one the runtime did not run, and that
  turn's `session.idle` follows within 1 to 5 ms in the recordings. One run did exactly this send: the
  `session.idle` arrived first, then the answer of the new `send()`, then its `user.message` **[run]**; at the
  idle the prompt is unanswered, not waiting, and the rules leave it alone. So no wait is built in. Not seen:
  the same send while background work holds the `session.idle` back (W7).
- `onNotice(text)` → `notice`. Today such failures (a session-wide error, the error of a turn that went on
  after a model switch) reject the prompt and show as a red line; as a `log` line they would be invisible.

### 5.4 Updates

One translator per agent (`createTranslator()`); `onEvent` pushes every event and emits each update as `update`.
`server.mjs` reads the same fields as today (`sessionUpdate`, `content.text`, `toolCallId`, `title`, `status`).

- An `agent_message_chunk` or `agent_thought_chunk` with an owner (a sub-agent's) is not forwarded: the page has
  one column of text per session and no place for a sub-agent's. Tool cards are forwarded for every owner.
  **[owner]**; what ACP sent on this page for a sub-agent was never recorded.
- `user_message_chunk`, `plan`, `session_info_update`, `usage_update` and the rest are emitted and ignored by
  `server.mjs`, as today.
- The "Operation cancelled" chunk a Stop produces is shown as text, as in the app.
- Of the translator's signals the agent acts on `permission`, on `session` (a `session.shutdown` with
  `shutdownType: "error"` is an exit, 5.8) and on `error` (a throw inside the translator: a `log` line). The
  others are not acted on (no config options, no command list, no todos).

### 5.5 Permissions

`permission.requested` → `decide(event, { relay: true, start })` of `sdk-permissions.mjs`, where `start` is the
request's `tool.execution_start` as the translator gives it for a `toolCallId` (the event's owner and its
`toolCallId`, `toolName`, `mcpServerName`, `mcpConfigSource`, `mcpToolName`; the translator keeps them until the
tool ends). `relay: true` because every broker session has the relay.

- `{ answer: null }` (a hook resolved it): nothing.
- otherwise the agent keeps `decided` under `reqId = "<name>:<requestId>"` and emits `permission { reqId,
  toolCall: card.toolCall, options: card.options, relay, tool }`, where `tool` is the MCP tool's bare name
  (`start.data.mcpToolName`, else the request's `toolName` without its `relay-` prefix) for a relay card.
- `answerPermission(reqId, optionId)` answers `false` for an unknown `reqId` and for an option the card did not
  offer (`resultFor` gives `null`); the request then stays open and its card stays. Otherwise it sends
  `session.rpc.permissions.handlePendingPermissionRequest({ requestId, result })`, removes the entry and answers
  `true`. A `null` option (the page's Cancel) is `{ kind: "reject" }`, as in the app's design. The call is
  asynchronous. An answer that comes too late (the request was completed meanwhile) resolves with `success:
  false` **[run]** and needs nothing. Only a lost connection rejects: that is the exit path of 5.8.
- `permission.completed` for a request that still has an entry removes it and emits `permission_done`.
- The route `POST /api/permission` broadcasts `permission_done` only when the agent answered `true`.
- The options are the card's: "Allow once", "Allow for this session" where the request offers it, "Deny". ACP's
  cards had Copilot's own option names; the page shows whatever names arrive.

**Auto-approval in `server.mjs`.** Today: the card's title equals a name of `autoApproveTools` or `relay-<name>`.
On the SDK path a repository can declare an MCP server of its own named `relay`, and its tools get the same
titles (the app's design, section 5). So the rule becomes: the card is marked `relay: true` (the request is for
the broker's own server: kind `mcp`, server `relay`, the source of a server passed in the session options, no
managed approval, one of the relay's tools) **and** its `tool` is in `autoApproveTools`. It is answered
`allow_once`.

- Strictly narrower than today's rule, and enough for the two defaults: a `?peer=` session is offered only
  `list_sessions` and `send_message`, and `isRelayTool` knows both **[code]**.
- A name in `autoApproveTools` that is not a relay tool no longer approves anything, and an unattended session
  would then wait on a card. The broker logs a warning at start for every such name.
- A relay tool added later must be added to `isRelayTool`, or it shows a card.

### 5.6 cancel()

Before the session exists, after a close, and while another `cancel()` runs, it does nothing. Otherwise it is
the sequence of the app's design, section 4.2, as a gate:

```
cancelling = true
try {
  turns.cancelling()
  await either(sendUnderWay, 5 s)                 // either outcome of the send; sendUnderWay never rejects
  cleared = await session.rpc.queue.clear().then(() => true, fail)
  if (cleared) turns.queueCleared()
  await session.abort().catch(fail)
  if (active still unsettled) await either(its settle, 5 s)
  if (active still unsettled) { emit turn_end("cancelled"); active = null; show() }   // see below
} finally { cancelling = false; pump() }
```

- `cancel()` never rejects: the route calls it without waiting. `fail(e)` emits `error`, or calls `lease.lost()`
  when the connection is gone (5.8).
- The gate matters: the sequence settles the active prompt before `abort()` has run (a send cut off by the
  clear, a waiting prompt settled by `queueCleared()`), and a pump at that moment would send the next prompt
  into the abort.
- **A prompt the cancel does not settle.** A `send()` that never answers leaves its prompt unsettled, and so
  does an answer that arrives after the clear, the abort and the idles (answers of overlapping requests are not
  in request order **[run]**). With one prompt at a time that would block the agent for good. So after the
  abort the agent waits 5 s for the settle and then reports the prompt cancelled itself and lets go of it; a
  late settle of that prompt is ignored (`t !== active`). The message may still run in the runtime later; its
  text then shows up as a turn nobody of the agent sent, which `turns.busy` covers.
- The agent's own queue is kept, as today: the next queued prompt starts when the cancel is through. The
  runtime's queue (which can hold messages the runtime queued by itself) is cleared.

### 5.7 stop()

Synchronous for its caller, as today; the calls run behind it. On an agent that already exited it does nothing.
Otherwise, in this order: `stopped = closed = true`; the agent's queue is emptied (`queue` goes to 0; the
messages are lost, as today when the process is killed); `turns.closed(error)`; `session.disconnect()`;
`lease.release()`; failures go to `log`.

- Once `closed` is set the agent emits no `turn_end`, `error` or `status` for the prompt that was running
  (`onSettle` returns at once): the session is being removed. `enqueue()` answers `false`.
- The order is the point: `turns.closed()` settles prompts synchronously, and a queue that is still full at
  that moment would be pushed into the closed session one by one.
- No `abort()` is needed: a disconnect during a turn ends that turn at once, also a turn the runtime started by
  itself, although the runtime stays up (`assistant.turn_end` and `session.shutdown` are stored within
  milliseconds, the text streamed so far is not) **[run]**.
- After the last agent's release the runtime stops by itself when idle (after 300 s **[code]**).

### 5.8 Exit

The session ends without a `stop()` when the lease reports the runtime's end (`lease.onExit`), or the session
reports `session.shutdown` with `shutdownType: "error"`. The agent then: sets `closed`; empties its queue;
calls `turns.closed(error)`; emits `error` once, with an error built from the exit code and the end of the
runtime's stderr (or the shutdown's reason), whether or not a prompt was running; disconnects the session when
the runtime still lives (failures ignored); releases the lease; emits `status { state: "exited", code }`.

- A call to the session that fails with a lost connection while no exit was reported: the agent calls
  `lease.lost()`, which stops the runtime and so reaches the same path for every broker session. It is not
  called for an error the runtime answered (the runtime module's rule).
- `server.mjs` removes such a session with reason `"exited"`, not `"user"`: the page greys the column out and
  keeps its lines, the reason among them. With one shared runtime a crash would otherwise wipe every broker
  column. A session the user closes is removed with `"user"`, as today.

## 6. `server.mjs`, the registry and the page (tasks 6.4, 6.5)

- `createAcpSession` → `createOwnSession`, `wireAcp` → `wireAgent`, `acpAgents` → `ownAgents`; `src/acp-agent.mjs`
  is deleted.
- **Names [owner]:** peer kind `"acp"` → `"broker"`; key prefix `acp:` → `broker:`. What it costs:
  - A start-up session's name ends with six hex digits of its key's hash (`uniqueName` in `src/registry.mjs`),
    so every `startupSessions` session gets a new name once. Whoever addresses it by the old name gets "No
    session"; `list_sessions` shows the new one.
  - The kind is shown, not only compared: models see `[broker]` instead of `[acp]` in `list_sessions`
    (`src/mcp.mjs`, the extension), and `/api/comms` returns it.
  - Entries of the message log keep their `acp:` keys; a start-up session's old messages no longer join its new
    key.
  - Nothing else stores such a key: the name store keeps `cli:` keys only, and a delegation link cannot have a
    broker session at either end (the delegation tools are offered to app sessions only) **[code]**.
  - The alternative keeps `acp:` as an opaque prefix and renames only the kind; then nothing above happens
    except the label, and one "acp" stays in the code.
- `/health`: `brokerSessions` (new) and `acpSessions` (kept for one release, the same number). The app reads
  `brokerSessions ?? acpSessions` (A25); its question's wording stays.
- The page: `KIND = { broker: "GUI", … }`, the comparisons with `"acp"`, the Stop button's tooltip
  (`session/cancel` → "stop the turn"). The permission card needs no change: it shows the names it gets.
- README: the table of kinds, the routes, the config keys (`copilotCommand`, what `autoApproveTools` names), the
  diagram, the `/health` fields.

## 7. Tests

| What | How |
|---|---|
| `SdkAgent` | unit tests on the fake SDK of task 2.6 (`electron/test/fixtures/sdk`): start; a streamed turn; the queue; a message during the start; a permission shown and answered each way, an option the card lacks, an answer the runtime refuses, a request the runtime completes; auto-approval on the events of fixture `mcp`; Stop during a turn, while a `send()` has not answered (it answers late; it never answers: the prompt is reported cancelled and the queue moves on), with prompts queued (the next one starts after the abort and is not cancelled), a Stop whose `abort()` fails (the gate opens again), a second Stop; a stop during the start (no session and no lease left); close with a full queue (nothing is sent to the closed session, nothing is emitted); the runtime dying, with and without a prompt running (the reason is emitted once); a start that fails; a turn of the runtime's own while a prompt waits (the state stays "working"); a send at `assistant.idle` followed by `session.idle` |
| import graph | the guard test of section 2 |
| versions | root and `electron` name the same SDK version |
| `server.mjs` | the broker tests that exist (`broker-*`, `comms-broker*`, `delegation-broker`) plus one that creates a session over HTTP on the scripted runtime (`copilotCommand` is `node <scripted-runtime.mjs>` with its scenario variable; the broker loads the module named by `COPILOT_RELAY_SDK_MODULE` when that is set), sends a prompt and reads the `chunk` and `turn_end` events from `/events` |
| the install | W1's run, by the owner (with the real SDK: the scripted runtime speaks only to the fake one) |
| a real Copilot | one manual run: a session from the page, a prompt, a relay message to a terminal session, a permission, Stop, close. Costs prompts of the owner's quota |

`COPILOT_RELAY_SDK_MODULE` needs no guard in the broker, unlike in the packaged app: the broker always runs from
a checkout, and whoever sets its environment can already make Node load any code.

## 8. Open

| # | Question | Decided in |
|---|---|---|
| W1 | On a clean checkout, `npm ci --omit=optional --ignore-scripts`: it succeeds; `node_modules` holds no `copilot-sdk-<os>-<cpu>` folder; a script that imports the real SDK from the root `node_modules`, starts a client on the installed `copilot` through the runtime module and reads the sign-in state works (no prompt is spent). Windows and Linux. | 6.2, by the owner |
| W5 | The model given as a session option behaves as `--model` did (an unknown id fails the start with a readable message). | the manual run of 6.3 |
| W6 | The broker's exit leaves no runtime process behind, also when `stopAll()` does not finish within the bound, also on Windows. | 6.3: **closed** on `feat/broker-sdk-agent` for the scripted runtime on Windows (`killAllSync()` before the exit; `broker-sessions.test.mjs`, W6); Linux, macOS and a real CLI are open (`docs/superpowers/backlog/2026-12-03-broker-sdk-agent-deferred.md`, A2) |
| W7 | A prompt sent at a turn's `assistant.idle` while background work holds that turn's `session.idle` back. | not planned; the notice "Copilot did not run this message." would be its sign |

Closed by the review: the SDK loads and connects without its platform package (read from its code; the packaged
app and the probe rely on it); no stored delegation link can name a broker key.

Closed by a run on 2026-12-03 (three prompts, Claude Haiku 5.5): a `disconnect()` during a turn ends the turn
(5.7); a prompt sent at a turn's `assistant.idle` is answered after that turn's `session.idle` and runs (5.3).

## 9. Decisions for the owner

Each has the default this document assumes; work goes on with the default until the owner changes it.

| # | Decision | Default | Cost of the default |
|---|---|---|---|
| B1 | Shared modules imported from `electron/`, or compared copies in `src/` | imported, with the guard test | a change for the app changes the broker |
| B2 | The role text as a system message, or as a prefix of the first prompt | system message | no trace of the role in a session resumed elsewhere |
| B3 | One runtime process for all broker sessions, or one per session | one for all (the app's D4) | a crash ends all of them; no stderr per session; the 60 s hold after a failed start |
| B4 | A sub-agent's text on the page | not shown; its tool cards are | |
| B5 | New names: kind `broker`, key prefix `broker:`, `/health.brokerSessions` | as written | start-up sessions are renamed once; old log entries do not join |
| B6 | `autoApproveTools` approves relay tools only | as written, with a warning at start | a config that names another tool waits on a card |
| B7 | New config key `copilotCommand` | added | one more place to configure, apart from the app's Settings |
| B8 | The bundled runtime kept out of the install by `--omit=optional --ignore-scripts` on the two install commands | kept out, if W1's run passes | a later dependency with an install script or optional package would not work; a plain `npm install` still brings the 191 MB |

## 10. Changes to the master plan

- 6.2 gains: `electron/kill-tree.mjs` (out of `job-runner.mjs`, in `build.files`), the import-graph guard test,
  the two flags in `broker-restart.mjs`, its tests, the README and the CI's root install, the version test, a test
  that the root lock has no install script and no optional package but the SDK's and koffi's, and W1. Done when
  the SDK is a dependency of the broker installed without its bundled runtime; the broker starts no runtime yet.
- 6.3 gains what section 4 describes: the runtime made in `server.mjs`, `copilotCommand`, the asynchronous
  `shutdown`, the rewording of the protocol-mismatch text, W6, and the README's Node version (the SDK needs Node
  20.19 or 22.12 and later; the README says 18).
- 6.3 to 6.5 depend on the pure modules of Phase 3 (they are built after task 3.34, or on a branch of
  `feat/sdk-backend`); the plan's "Phase 6 does not depend on Phase 3" holds for 6.1 and 6.2 only.
- 6.4 gains: `brokerSessions` in the app; the removal reason `"exited"`; the warning for `autoApproveTools`; the
  route's `permission_done` only after a `true` answer.
