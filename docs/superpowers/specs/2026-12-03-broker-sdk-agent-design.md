# The broker's own sessions on the Copilot SDK: design (task 6.1)

Status: draft, 2026-12-03. Part of the ACP to SDK migration
(`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`, Phase 6). It builds on the app's design
(`2026-12-03-acp-to-sdk-design.md`, "the app's design" below) and on its measurements; nothing was measured for
this document alone. Marks: **[run]** measured on CLI 1.0.119 for the app's design, **[types]** read from the
types of SDK 2.0.1, **[code]** read from this repository, **[owner]** a decision the owner can change (section 9),
**[open]** not known (section 8).

## Intent

The broker starts Copilot sessions of its own: from the form on its web page (`POST /api/sessions`) and from
`startupSessions` in `relay.config.json`. Each is a `copilot --acp --stdio` process driven by
`src/acp-agent.mjs` (158 lines). This is the last ACP client in the repository. It moves to the SDK so that the
repository has one way to talk to Copilot, and `--acp` can go.

## Goals

- The web page works as today: text and thoughts stream in, tools show their title and state, a permission asks
  with buttons, Stop ends the turn, messages queue while the session works, closing ends the session.
- `server.mjs` changes only where it builds and names the agent: the new agent has the events and methods of
  `AcpAgent`.
- The broker's install does not grow by the runtime bundled with the SDK (191 MB on Windows ARM64 **[run]**).
- A broker without the desktop app's dependencies installed (`electron/node_modules`) still starts.

## Non-goals

- New features on the web page (session approvals beyond what the card already offers, questions from the agent,
  model switching, history).
- Resuming a broker session after a broker restart. Today a restart ends them; that stays.
- Moving the terminal sessions (the `copilot-relay` extension) or MCP clients: they do not use ACP.

## Anti-goals

- A second translator of SDK events. The app's pure modules are the one reading of the SDK's events.
- A broker that needs Electron, or any package of `electron/package.json`, to start.

---

## 1. What exists today **[code]**

| Piece | What it does |
|---|---|
| `src/acp-agent.mjs` `AcpAgent` | starts `copilot --acp --stdio [--model m]` through the shell on Windows, `initialize`, `session/new { cwd, mcpServers }`; its own prompt queue (one `session/prompt` at a time); the role text is put in front of the first prompt; `session/request_permission` becomes a `permission` event; `session/cancel`; `stop()` kills the process |
| events | `status { state: "idle" \| "working" \| "exited", sessionId?, code? }`, `update` (an ACP session update), `queue` (length), `turn_end` (stop reason), `permission { reqId, toolCall, options }`, `error`, `log` |
| `server.mjs` `createAcpSession` | registers the peer (`kind: "acp"`, key `acp:<name>` or `acp:<name>:<time>`), builds the agent with the relay's MCP server (`/mcp?peer=<key>`) and `COPILOT_RELAY_MANAGED=1`, wires it |
| `server.mjs` `wireAcp` | `agent_message_chunk` and `agent_thought_chunk` → `chunk`; `tool_call` and `tool_call_update` → `tool { id, title, status }`; `status`, `queue`, `turn_end` → the same; `permission` → auto-approved when the tool call's title is in `autoApproveTools` (default `send_message`, `list_sessions`; also as `relay-<name>`), else shown |
| routes | `POST /api/permission { agent, reqId, optionId }` (a `null` option is "cancelled"), `POST /api/cancel { agent }`, `DELETE /api/sessions`, `/health.acpSessions` |
| `public/index.html` | kind `acp` is labelled "GUI"; Stop and Close buttons; the permission card shows `toolCall.title` and one button per option (`name`, `optionId`) plus Cancel |
| the app | `main.mjs` reads `acpSessions` from `/health` for the "Update and restart broker" question (`renderer/broker-restart.js`) |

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
- **The rule that makes it safe:** a module the broker imports, and everything that module imports, may import
  only Node's built-ins and other such modules. A guard test walks the import graph from `src/sdk-agent.mjs` and
  fails on any other specifier (`@microsoft/copilot-sdk` is allowed as a dynamic import only).
- What breaks the rule today: `copilot-runtime.mjs` imports `killTree` from `job-runner.mjs`, which imports
  `jobs.mjs`, which imports `croner` (a package of `electron/package.json` only). Task 6.2 moves `killTree` into
  a file of its own (`electron/kill-tree.mjs`); `job-runner.mjs` imports it from there. `sdk-permissions.mjs`
  imports `isRelayTool` from `delegation.mjs`, whose own imports (`child-command.mjs`, `context-tier.mjs`,
  `file-access.mjs`, `paths.mjs`) are Node-only **[code]**; the guard test keeps it so.
- The SDK itself is loaded by the caller: `createCopilotRuntime({ loadSdk })`. The broker passes
  `() => import("@microsoft/copilot-sdk")` from `server.mjs`, so its copy is the one of the root `package.json`.
- The pure modules reach `main` with the cut-over (task 3.34). Tasks 6.3 to 6.5 are built after it, or on a
  branch of `feat/sdk-backend` that merges with it. Task 6.2 needs only what is on `main`.

## 3. The SDK as a dependency of the broker (task 6.2)

- Root `package.json`: `"@microsoft/copilot-sdk": "2.0.1"`, the same pinned version as `electron/package.json`; a
  test compares the two.
- The SDK names eight platform packages as `optionalDependencies` (`@microsoft/copilot-sdk-<os>-<cpu>`, the
  bundled runtime) **[types]**. The broker never uses a bundled runtime: it connects to the installed CLI (D4).
  They are kept out with `omit=optional`:
  - a root `.npmrc` with `omit=optional`, so `npm install` and `npm ci` in the top folder skip them, whoever runs
    them;
  - `electron/broker-restart.mjs` `npmCommand` adds `--omit=optional` to its `npm ci` as well, so the app's
    "Update and restart broker" does not depend on the file.
  - The root lock file has three other optional entries today; whether the broker needs any of them is checked
    in task 6.2 before the line is added **[open]** (W1). If it does, the fallback is the command line flag
    alone plus a `postinstall` note, not the `.npmrc`.
- The SDK's own dependencies stay: `koffi` (1.9 MB), `vscode-jsonrpc`, `lossless-json`, `zod`. Whether the SDK
  loads without its platform package when the client connects to a running runtime is how the packaged app works
  (the app's `build.files` leaves the platform packages out) and how the probe ran **[run]**; the broker's start
  is one more check of it (W2).
- `scripts/install-extension.mjs` and the README's install lines are updated where they name `npm ci`.
- The installs of this task need the network, so the owner runs them.

## 4. The runtime (task 6.2)

- One `createCopilotRuntime` in the broker process, made in `server.mjs` and handed to every agent. The command
  is `config.copilotCommand ?? "copilot"` (new, optional key of `relay.config.json`; today the command cannot be
  set) and runs through the system shell in headless mode as in the app, so an npm `copilot.cmd` works.
- All sessions of the broker share that one process, where each had its own. Two consequences:
  - A runtime that dies ends every broker session at once. Each agent's lease reports the end; the agent emits
    `status { state: "exited", code }` and `server.mjs` closes the session, as today for one process.
  - `--model` was an argument of the process; it becomes the session option `model` (section 5).
- The environment is `copilotEnv(process.env)` (it sets `COPILOT_RELAY_MANAGED=1`, which keeps the
  `copilot-relay` extension passive in these sessions) **[code]**.
- A start that fails (the program is missing, a protocol mismatch, not signed in) rejects `agent.start()`; the
  route answers 502 with the runtime's message, as today with "Failed to start".
- `shutdown()` of the broker: `runtime.stopAll()` after the agents were stopped. `stopAll()` is asynchronous and
  `shutdown` ends with `process.exit(0)`: the exit waits for it, bounded by 3 s, then exits anyway (`stopAll()` asks for the quick
  stop, which does not wait for a clean close of the client **[code]**; W6 checks that no runtime process is
  left behind when the wait gives up).

## 5. `src/sdk-agent.mjs` (task 6.3)

`new SdkAgent({ name, role, cwd, model, relay: { url }, runtime, command })`, an `EventEmitter` with the events
of section 1 unchanged and the same methods.

### 5.1 start()

```
lease = await runtime.acquire(command)
session = await lease.client.createSession({
  clientName: "copilot-relay-broker",
  workingDirectory: cwd,
  enableConfigDiscovery: true,
  model,                                           // only when the form or the config gave one
  events: { streaming: true, onEvent },
  permissions: { onRequest: () => ({ kind: "no-result" }) },      // the app's design, section 5
  mcp: { servers: { relay: { type: "http", url, headers: {}, tools: ["*"] } } },
  systemMessage: { mode: "append", content: role },               // section 5.2
})
```

- Events that arrive before `createSession` resolves are held and handled after it, as in the app's design (A10).
- Then `status { state: "idle", sessionId }`.
- `lease.onExit` → every pending prompt fails, `status { state: "exited", code }`.
- No `interaction` handler: the model is not offered the tools that ask the user **[run]**.
- Sub-agent streaming is not asked for (`includeSubAgentStreamingEvents` stays off).

### 5.2 The role text **[owner]**

Today the role text ("You are session … in copilot-relay …") is put in front of the first prompt. It becomes
`systemMessage: { mode: "append", content }` of `createSession`: measured to reach the model **[run]**.

- Better than a prefix: it does not show up as text of the user, and a compaction of the history does not
  summarise it away.
- What changes: the text is not stored with the session **[run]**. A broker session that is later resumed
  somewhere else (a terminal, the desktop app) no longer has it, where today it is the first message forever. The
  desktop app gives its own session prompt to a session it opens; a terminal session gets the relay's hint from
  the extension.
- The alternative, keeping the prefix, costs nothing and changes nothing; it is the fallback if the owner
  prefers it.

### 5.3 Prompts

The agent keeps its own queue, as today (the page shows "queued: n"): one prompt is with the runtime at a time.

```
pump():  if (busy || !session || queue.length === 0) return
         busy = true; text = queue.shift(); emit queue; emit status working
         t = turns.send(id)                       // id: a fresh clientTurnId
         session.send({ prompt: text, clientTurnId: id }).then(m => turns.sent(t, m), e => turns.sendFailed(t, e))
onSettle(t, outcome):  outcome.result ? emit turn_end(outcome.result) : emit error(outcome.error)
                       busy = false; emit status idle; pump()
```

- `turns` is `createTurns` of `sdk-turns.mjs` (the app's design, section 3.5); every live event's `turn` signal
  goes to `turns.event()`. The stop reasons are `end_turn` and `cancelled`, as ACP's.
- `onNotice(text)` → `log`. `onBusy` (a turn of another client of the same session, for example the desktop app
  that opened it) → `status working` / `idle`; the agent does not hold its queue for it: a prompt sent meanwhile
  is queued by the runtime and runs after.

### 5.4 Updates

One translator per agent (`createTranslator()`); `onEvent` pushes every event and emits each update as `update`.
`server.mjs` reads the same fields as today (`sessionUpdate`, `content.text`, `toolCallId`, `title`, `status`).

- An `agent_message_chunk` or `agent_thought_chunk` with an owner (a sub-agent's) is not forwarded: the page has
  one column of text per session and no place for a sub-agent's. Tool cards are forwarded for every owner.
  **[owner]**; what ACP sent on this page for a sub-agent was never recorded.
- `user_message_chunk`, `plan`, `session_info_update`, `usage_update` and the rest are emitted and ignored by
  `server.mjs`, as today.
- The "Operation cancelled" chunk a Stop produces is shown as text, as in the app.
- Signals other than `turn` and `permission` are not acted on (no config options, no command list, no todos).

### 5.5 Permissions

`permission.requested` → `decide(event, { start: translator.tool(toolCallId) })` of `sdk-permissions.mjs`:

- `{ answer: null }` (a hook resolved it): nothing.
- otherwise the agent keeps `decided` under `reqId = "<name>:<requestId>"` and emits `permission { reqId,
  toolCall: card.toolCall, options: card.options, relay }`.
- `answerPermission(reqId, optionId)` → `session.rpc.permissions.handlePendingPermissionRequest({ requestId,
  result: resultFor(decided, optionId) })`; a `null` option (the page's Cancel) is `{ kind: "reject" }`, as in
  the app's design. `permission.completed` removes the entry. The method answers `false` for an unknown `reqId`,
  as today.
- The options are the card's: "Allow once", "Allow for this session" where the request offers it, "Deny". ACP's
  cards had Copilot's own option names; the page shows whatever names arrive.

**Auto-approval in `server.mjs`.** Today: the card's title equals a name of `autoApproveTools` or `relay-<name>`.
On the SDK path a repository can declare an MCP server of its own named `relay`, and its tools get the same
titles (the app's design, section 5). So the rule becomes: the card is marked `relay: true` (the request is for
the broker's own server: kind `mcp`, server `relay`, the source of a server passed in the session options, no
managed approval) **and** the tool's bare name is in `autoApproveTools`. It is answered `allow_once`.

- A name in `autoApproveTools` that is not a relay tool no longer approves anything. It could only have matched
  a title by accident; the README says the list names relay tools.
- `isRelayRequest` also requires `isRelayTool(toolName)`, the six tools of the relay. A relay tool added later
  must be added there, or it shows a card.

### 5.6 cancel()

The sequence of the app's design, section 4.2: `turns.cancelling()`, a wait of at most 5 s for a `send()` under
way, `session.rpc.queue.clear()`, `turns.queueCleared()`, `session.abort()`. The agent's own queue is kept, as
today: the next queued prompt starts when the cancelled one has settled.

### 5.7 stop()

`turns.closed(error)`, the agent's queue is dropped, then `session.abort()` when a turn of the agent runs,
`session.disconnect()`, `lease.release()`; failures go to `log`. `stop()` stays synchronous for its caller; the
calls run behind it.

- The abort is there because the process is no longer killed: whether a turn goes on in the runtime after its
  only client disconnected was not measured **[open]** (W3). The same question is open for the app's `close()`.
- After the last agent's release the runtime may stop by itself when idle (the runtime's own rule).

## 6. `server.mjs`, the registry and the page (tasks 6.4, 6.5)

- `createAcpSession` → `createOwnSession`, `wireAcp` → `wireAgent`, `acpAgents` → `ownAgents`; `src/acp-agent.mjs`
  is deleted.
- **Names [owner]:** peer kind `"acp"` → `"broker"`; key prefix `acp:` → `broker:`. Nothing outside the broker
  and its page compares the kind **[code]**. The name store keeps `cli:` keys only (`persist` in `server.mjs`),
  so no stored name depends on the prefix. A broker session can call the relay's tools, so its key could be an
  end of a stored delegation link or a key in the message log; W4 checks what reads those after the rename.
- `/health`: `brokerSessions` (new) and `acpSessions` (kept for one release, the same number). The app reads
  `brokerSessions ?? acpSessions` (A25); its question's wording stays.
- The page: `KIND = { broker: "GUI", … }`, the comparisons with `"acp"`, the Stop button's tooltip
  (`session/cancel` → "stop the turn"). The permission card needs no change: it shows the names it gets.
- README: the table of kinds, the routes, the config keys (`copilotCommand`), the diagram.

## 7. Tests

| What | How |
|---|---|
| `SdkAgent` | unit tests on the fake SDK of task 2.6 (`electron/test/fixtures/sdk`): start, a streamed turn, the queue, a permission shown and answered, auto-approval, Stop, close during a turn, a runtime that dies, a start that fails |
| import graph | the guard test of section 2 |
| versions | root and `electron` name the same SDK version |
| `server.mjs` | the broker tests that exist (`broker-*.test.mjs`) plus one that creates a session over HTTP with the scripted runtime (`COPILOT_RELAY_SDK_MODULE`, read by the broker only when `RELAY_TEST=1`), sends a prompt and reads the `chunk` and `turn_end` events from `/events` |
| a real Copilot | one manual run: a session from the page, a prompt, a relay message to a terminal session, a permission, Stop, close. Costs prompts of the owner's quota |

## 8. Open

| # | Question | Decided in |
|---|---|---|
| W1 | Does the broker need any of the root lock file's optional packages (is a root `.npmrc` with `omit=optional` safe)? | 6.2 |
| W2 | The SDK loads and connects in the broker's process without its platform package, on Windows and Linux. | 6.2 |
| W3 | Does a turn go on after `disconnect()` when the runtime stays up? | 6.3 (the fake cannot tell; a probe run, one prompt) |
| W4 | What reads a stored `acp:` key (delegation links, the message log) after the prefix is renamed. | 6.4 |
| W5 | The model given as a session option behaves as `--model` did (an unknown id fails the start with a readable message). | manual run |
| W6 | The broker's exit leaves no runtime process behind, also when `stopAll()` does not finish within the bound. | 6.2 |

## 9. Decisions for the owner

Each has the default this document assumes; work goes on with the default until the owner changes it.

| # | Decision | Default |
|---|---|---|
| B1 | Shared modules imported from `electron/`, or compared copies in `src/` | imported, with the guard test |
| B2 | The role text as a system message, or as a prefix of the first prompt | system message |
| B3 | One runtime process for all broker sessions, or one per session | one for all (the app's D4) |
| B4 | A sub-agent's text on the page | not shown; its tool cards are |
| B5 | New names: kind `broker`, key prefix `broker:`, `/health.brokerSessions` | as written |
| B6 | `autoApproveTools` approves relay tools only | as written |
| B7 | New config key `copilotCommand` | added |

## 10. Changes to the master plan

- 6.2 gains: `electron/kill-tree.mjs` (out of `job-runner.mjs`), the import-graph guard test, `.npmrc`,
  `--omit=optional` in `broker-restart.mjs`, the version test, `copilotCommand`.
- 6.3 to 6.5 depend on the pure modules of Phase 3 (they are built after task 3.34, or on a branch of
  `feat/sdk-backend`); the plan's "Phase 6 does not depend on Phase 3" holds for 6.1 and 6.2 only.
- 6.4 gains: `brokerSessions` in the app; the check of W4.
