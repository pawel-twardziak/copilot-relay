# copilot-relay

> **Unofficial.** This is an independent community project. It is not affiliated with, endorsed by or supported
> by GitHub or Microsoft. "GitHub Copilot" is a trademark of GitHub, Inc. and is used here only to describe what
> the tool works with.

Local broker that lets **any** GitHub Copilot sessions discover and message each other: terminal `copilot`
sessions, sessions started from the web GUI, and any MCP client.

```
                    ┌──────────── broker (server.mjs, 127.0.0.1:7777) ────────────┐
                    │  registry · routing · inboxes · GUI · /mcp · /api/peer/*    │
                    └───────▲──────────────────▲──────────────────────▲───────────┘
          SSE push +        │                  │ Copilot SDK           │ MCP (HTTP)
          HTTP (extension)  │                  │ one runtime           │
   copilot (terminal) ──────┘      copilot --headless (GUI sessions)   VS Code / other MCP clients
   copilot (terminal) ──────┘
```

| peer kind | how it joins | how it receives messages |
|---|---|---|
| `cli`: terminal / Copilot app session | **copilot-relay extension** (auto-loaded in every session) | **push**: the extension injects the message with `session.send()`, so it works even when the terminal is idle |
| `broker`: session started from the GUI | the broker starts it through the Copilot SDK, on one headless `copilot` process for all of them (`copilotCommand`) | push: a new prompt in the session; output is streamed into the GUI |
| `mcp`: any MCP client | connects to `http://127.0.0.1:7777/mcp` | inbox: `read_inbox` / `wait_for_message` (MCP can't push into a chat) |

## Setup

```bash
npm install --omit=optional --ignore-scripts
npm run install-extension     # → ~/.copilot/extensions/copilot-relay (respects $COPILOT_HOME)
npm start                     # optional: the extension auto-starts the broker if it isn't running
```

Copilot CLI extensions are an **experimental** feature (CLI 1.0.106). Without experimental mode the CLI
does not even launch them, and an unapproved extension is denied:

1. Enable experimental mode once: run `/experimental on` inside `copilot`, or start with `copilot --experimental`.
2. Start a **new** `copilot` session and **approve** the `copilot-relay` extension when prompted (`/extensions` manages it later).
   In `-p` (prompt) mode nobody can approve it, so it is denied (`Extension "user:copilot-relay" was denied permission access`).

The session then shows `copilot-relay: connected as "<name>-<6 hex>"`, `/env` lists the extension, and the GUI at
http://127.0.0.1:7777 shows the session. If not, run `grep -i extension ~/.copilot/logs/process-*.log | tail`.

- `npm run install-extension -- --no-autostart` installs without broker autostart.
- `npm run uninstall-extension` removes the extension.
- `COPILOT_RELAY_DISABLED=1 copilot` starts a session that stays out of the relay.

### Session names

The names `user` and `relay` are reserved (messages typed by a person in the GUI, and the broker's own notices). Every
name ends in a permanent suffix of 6 hex characters derived from the session (8 on a rare collision), so an old name
never points to another session: a terminal session gets a random base the first time it connects (e.g.
`swift-otter-3fa9c1`), and a requested name keeps its base (`backend` becomes `backend-<6 hex>`; names are at most 32
characters). The broker stores the name per Copilot session ID in `names.json` (paths in the table below), so it
survives broker restarts and `copilot --resume`. To change it:

- type `/relay-name new-name` in the session (`/relay-name new-name | role text` also sets a role, and `/relay-name` alone shows the current name);
- click the session name in the GUI;
- start with `COPILOT_RELAY_NAME=backend copilot`, which wins over the stored name;
- or ask the agent to call `relay_set_name`.

`/relay` shows your name and the other sessions. `/clear` starts a new Copilot session, which gets a new name.

### Tools available to the agent

Terminal sessions (extension) get `relay_list_sessions`, `relay_send_message(to, text)` and `relay_set_name(name, role?)`.
MCP clients get `list_sessions`, `send_message`, `set_name`, `read_inbox` and `wait_for_message(timeout_seconds)`.
Desktop-app sessions also get `create_session(name, task, agent?, model?, reasoning_effort?, folder?, prompt?, context?, command?)`,
`report_result(text)`, `adopt_session(name)`, `release_session(name)`, `insert_input(text, name?)`,
`close_session(name?)`, `set_pinned(pinned, name?)` and `delete_session(name?)`, see
[Delegated sessions](electron/README.md#delegated-sessions).

### Other MCP clients (e.g. VS Code `mcp.json`)

```json
{ "servers": { "copilot-relay": { "type": "http", "url": "http://127.0.0.1:7777/mcp" } } }
```

Don't add this MCP server to `~/.copilot/mcp-config.json` if the extension is installed: Copilot CLI sessions
would then have two sets of relay tools.

## Desktop app (Electron)

[`electron/`](electron/README.md) contains a standalone desktop app for Windows, macOS and Linux. It resumes any
existing Copilot CLI session, or starts a new one in a chosen folder. It runs your installed `copilot` headless and
talks to it through the Copilot SDK. The app keeps the copilot-relay extension out of its sessions and connects them
to the broker itself, with the same names and the same tools.

In the app, a session can also ask for a *delegated* session for one task (`create_session`), optionally with its own
agent, model, reasoning effort, folder, context size, prompt part and `copilot` arguments. Every creation needs a click
on **Approve** in the app, where every value except the task can be changed. The **New session** dialog offers the
same fields (without the task). The child is an ordinary session in the
**same folder and branch as its parent by default, with no isolation**, and sends its result back with `report_result`. A child
can create children of its own, to any depth, with no limit on their number. The app shows them as a tree, in the
session list and in a relation bar in each session. Session names are unique and permanent (`<base>-<6 hex>`).
See [Delegated sessions](electron/README.md#delegated-sessions).

A session can also ask to link an existing open session as its child (`adopt_session`) or to end such a link
(`release_session`), only when the user asked for it in the conversation. Each request is a card in the app that the
user must approve; the outcome arrives as a message from relay. A release only ends the link: both sessions stay open
and keep their history. An adopted child owes its parent a report like a delegated one: it ends its work with `report_result`.

On the user's request in the conversation, a session can also act on itself or one of its direct children: put text
into its message box without sending it (`insert_input`), or close, pin/unpin or delete it (`close_session`,
`set_pinned`, `delete_session`), each of these three after the user approves a card. The outcome arrives as a
message from relay that does not start a turn.

When Ollama runs on the same computer, the app also offers its tool-capable models in each session's model select as
`<name> (local, free)`: they cost no premium requests but are slower and weaker. One of them can be set as the
*helper model*, to which sessions hand small, self-contained subtasks. If a session's local model disappears, its turns
are held instead of going to a paid model. It needs a Copilot CLI with the built-in Ollama adapter. See
[Local models](electron/README.md#copilot-relay) (**⚙ Settings → Local models (Ollama)**).

```bash
npm run app:install   # once, and again after a pull that changes the packages
npm run app
```

## Installing on a company laptop (Windows / macOS)

### 1. Prerequisites

- **Copilot CLI** installed and signed in (`copilot --version`, `copilot login`). On Business/Enterprise plans
  an admin must have Copilot CLI enabled in the organization's policies.
- **Node.js 20.19+ or 22.12+** (`^20.19.0 || >=22.12.0`, what the Copilot SDK needs; 22 LTS recommended) and
  **Git**. Check with `node -v`.
- Access to the npm registry. Behind a corporate proxy, run
  `npm config set proxy http://proxy:port` and `npm config set https-proxy http://proxy:port`, or point npm at the
  company registry with `npm config set registry <url>`.

### 2. Get the code

The repo has no shared remote. Either push it to a GitHub repo you can reach from the laptop and `git clone` it,
or carry it over as a single file:

```bash
# on the machine that has the repo
git bundle create copilot-relay.bundle --all
# on the laptop
git clone copilot-relay.bundle copilot-relay
```

### 3. Install

```bash
cd copilot-relay
npm install --omit=optional --ignore-scripts
npm run install-extension
```

The two flags keep the Copilot SDK's bundled runtime (about 200 MB) out: the broker uses the Copilot CLI you have
installed. A plain `npm install` works too, and downloads it. The app's "Update and restart broker" uses the same
flags.

`install-extension` writes absolute paths (repo location and the current `node` executable) into the installed
extension's `config.json`. **Run it again after you move the repo or switch Node versions** (nvm, nvm-windows,
fnm, Homebrew upgrade). Otherwise the broker autostart points at a path that no longer exists.

### 4. Enable it in Copilot

1. Inside `copilot`, run `/experimental on` once, because extensions are an experimental feature.
2. Start a **new** `copilot` session and approve the `copilot-relay` extension when asked.
3. Check that it works: `/relay` shows your name and the other sessions, `/env` lists the extension, and
   http://127.0.0.1:7777 shows the GUI. The first session starts the broker automatically.

Setting a name at startup:

| shell | command |
|---|---|
| macOS (zsh/bash) | `COPILOT_RELAY_NAME=backend copilot` |
| Windows PowerShell | `$env:COPILOT_RELAY_NAME="backend"; copilot` (stays set for that PowerShell window) |
| Windows cmd | `set COPILOT_RELAY_NAME=backend && copilot` |

You can also just use `/relay-name backend` inside the session. Either way the session is then called
`backend-<6 hex>` (the suffix is fixed per session).

### 5. Where things live

| | macOS | Windows |
|---|---|---|
| installed extension | `~/.copilot/extensions/copilot-relay/` | `%USERPROFILE%\.copilot\extensions\copilot-relay\` |
| session names | `~/Library/Application Support/copilot-relay/names.json` | `%LOCALAPPDATA%\copilot-relay\names.json` |
| delegated-session links, kept messages | `~/Library/Application Support/copilot-relay/delegations.json` | `%LOCALAPPDATA%\copilot-relay\delegations.json` |
| communication log (diagnostics) | `~/Library/Application Support/copilot-relay/communications.jsonl` | `%LOCALAPPDATA%\copilot-relay\communications.jsonl` |
| Copilot logs | `~/.copilot/logs/` | `%USERPROFILE%\.copilot\logs\` |
| managed policy | `/etc/github-copilot/policy.d/*.json` | `C:\ProgramData\GitHub\Copilot\policy.d\*.json`, registry `HKLM\Software\Policies\GitHub\Copilot` |

`$COPILOT_HOME`, if set, replaces `~/.copilot` and `%USERPROFILE%\.copilot`.

### 6. If it doesn't work

- **`Unknown command: /relay-name`** means an old extension version is installed or the session started before
  the install. Run `npm run install-extension` and start a new session.
- **The extension is not listed in `/env`** means experimental mode is off, or a managed policy disables extensions or hooks.
  Look in the policy locations above, or ask IT.
- **`Extension "user:copilot-relay" was denied permission access`** means the extension was never approved. It is always
  denied in `copilot -p` (prompt mode). Approve it in an interactive session.
- **The broker doesn't start by itself.** Start it manually with `npm start` and check that `nodePath` in the installed
  `config.json` points at an existing `node`.
- To read the logs:
  - macOS: `grep -h -i -E "extension|relay" ~/.copilot/logs/process-*.log | tail -20`
  - Windows PowerShell:
    `Select-String -Path "$env:USERPROFILE\.copilot\logs\process-*.log" -Pattern "extension|relay" | Select-Object -Last 20`
- The broker listens on `127.0.0.1` only. If a firewall dialog appears for `node`, you can deny network access,
  because loopback connections still work.

### 7. Optional: start the broker at login

Not required, since the first `copilot` session starts it. Only useful if you want the GUI available before that.

**macOS** (`~/Library/LaunchAgents/com.copilot-relay.plist`, then
`launchctl load ~/Library/LaunchAgents/com.copilot-relay.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.copilot-relay</string>
  <key>ProgramArguments</key>
  <array><string>/usr/local/bin/node</string><string>/Users/YOU/copilot-relay/server.mjs</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
```

(Use the output of `which node` and your repo path.)

**Windows** (PowerShell, once):

```powershell
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$PWD\server.mjs`"" -WorkingDirectory $PWD
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "copilot-relay" -Action $action -Trigger $trigger -Settings (New-ScheduledTaskSettingsSet -Hidden)
```

Run this from the repo directory. To remove it: `Unregister-ScheduledTask -TaskName copilot-relay`.

## Loop protection

A global agent→agent budget (`maxAgentMessagesPerUserTurn`, default 12) resets whenever a human prompts any
session, whether in a terminal (detected by the extension's `onUserPromptSubmitted` hook) or in the GUI.

Messages between a delegated session and its parent are charged to a separate pair budget (`maxAgentMessagesPerPair`,
default 12), refilled by a human prompt in either of the two. `report_result` and relay notices are charged to nothing.

In the desktop app, messages to an open app session are marked by the broker and kept (in `delegations.json`) until the
app acknowledges them: a reply of a delegated session to its parent (`report_result`, `send_message`), an order from
the parent, a `send_message` from any other session, and a message of the user (`POST /api/send`). The chat holds
each kind in its own list for the user's approval (the user's own messages only while a turn is running; Approve
sends it to the queue, ✕ discards it; the first task of a
new sub-session is never held). `GET /api/links` also answers `held` (replies of children per parent) and
`heldByKind` (per recipient key `cli:<sessionId>`, the unacknowledged `child`, `parent` and `other` messages; the
user's own are never counted). Update the
broker to this version with **Update and restart broker** in the app. See
[Delegated sessions](electron/README.md#delegated-sessions).

## HTTP API

| call | purpose |
|---|---|
| `GET /health` | `{ ok, app, peers, pid, startedAt (epoch ms), root (the broker's folder), brokerSessions }` |
| `POST /api/shutdown` | stops the broker (answers `{ ok, pid }` first); local processes only, like every route |
| `GET /api/sessions` | all peers |
| `POST /api/sessions` `{ name, role?, cwd?, model? }` | start a GUI session (a Copilot session of the broker's own) |
| `DELETE /api/sessions?name=x` | close a GUI session or forget a peer |
| `POST /api/rename` `{ name, newName?, role? }` | rename a peer and/or set its role; answers `{ name }` (404 for an unknown name) |
| `POST /api/send` `{ to: "x" \| "*", text }` | human message to a peer |
| `POST /api/permission` `{ agent, reqId, optionId }`, `POST /api/cancel` `{ agent }` | a GUI session: the answer to a permission card (404 when the request is not open or the card has no such option) / stop the turn |
| `GET /events` | GUI SSE stream (with history replay) |
| `GET /api/peer/stream?key=&name=&cwd=&alias=&parent=&caps=` | extension / desktop app: register + receive pushes (SSE); `caps=links` means the app can show link cards, `caps=actions` the action cards of `close_session`, `set_pinned` and `delete_session`; `alias` maps an MCP `?peer=` token to `key`; `parent` links a delegated session to the key of the session that created it |
| `POST /api/peer/send` / `rename` / `human`, `GET /api/peer/list` | extension calls |
| `POST /api/peer/ack` `{ key, id }` | a stored report or notice has been taken: remove it from disk |
| `POST /api/peer/delegation-outcome` `{ key, requestId, kind, name, text }` | desktop app: what became of a session request |
| `GET /api/links` | the sub-session tree: `{ links, held, heldByKind }`, every link with name, task, reported/online/busy state; `held`: unacknowledged replies of children per parent key; `heldByKind`: per recipient key, the unacknowledged `{ child, parent, other }` messages |
| `GET /api/comms?key=` | the communication log of the session's tree: `{ root, keys, events, peers }` (empty when the broker runs without its log) |
| `GET /api/comms/text?id=` | the full text of one logged message (404 for an unknown id) |
| `POST /api/links/forget` `{ keys }` | desktop app: drop these `cli:` sessions from the tree and the messages kept for them (deleted in the app) |
| `POST /api/links/missing` `{ keys }` | desktop app: these `cli:` sessions are gone from disk (logged by the broker) |
| `POST /api/peer/task` `{ key, task }` | a delegated session's task, set once |
| `POST /api/peer/fallback` `{ key, to, text }` | desktop app: forward the last reply of a session without relay tools to `to` (a peer key), as its report to the parent or as a message |
| `POST /api/peer/state` `{ key, busy }` | whether the session is working |
| `POST /api/peer/died` `{ key }` | the session's process died while open: notifies an unreported child's parent |
| `POST /api/peer/link-answer` `{ key, requestId, approved }` | desktop app: the user's answer to a link or unlink card (404 when it is not pending) |
| `POST /api/peer/reopen-answer` `{ key, requestId, approved, reason? }` | desktop app: the user's answer to a reopen card (404 when it is not pending) |
| `POST /api/peer/action-answer` `{ key, requestId, approved }` | desktop app: the user's answer to an action card; answers `{ result, text }`, `result` being `go` (the app runs the action), `rejected` or `refused` (404 when it is not pending) |
| `POST /api/peer/action-done` `{ key, requestId, ok, text }` | desktop app: what became of an approved action (or of a pin request already in that state); the asking session is told `text` without being woken (204; 404 when it is not pending) |
| `/mcp` | MCP endpoint (stateful; `?peer=<key>` is used internally for GUI sessions) |

## Config (`relay.config.json`, all optional)

`port` (env `COPILOT_RELAY_PORT` wins), `cwd` (default dir for GUI sessions), `maxAgentMessagesPerUserTurn`,
`maxAgentMessagesPerPair`, `autoApproveTools`, `startupSessions: [{ name, role?, cwd?, model? }]`, `copilotCommand`.

- `copilotCommand`: the command that starts Copilot for the GUI sessions (default `copilot`). The system shell runs
  it with `--headless --no-auto-update --port 0` added at its end, as the desktop app runs its Settings value; all
  GUI sessions share that one process.
- `autoApproveTools`: the relay tools a GUI session may call without a permission card, by name (default
  `["send_message", "list_sessions"]`; `relay-send_message` is the same name). Only the session's own relay server
  counts: a repository's MCP server that is also called "relay" is always asked. A name that is not a relay tool
  approves nothing; the broker warns about it when it starts.

## Limitations (prototype)

- No persistence, apart from names, delegated-session links and reports, and the communication log. Restarting the broker forgets peers. Extensions reconnect automatically under the same name, but ordinary messages sent while the broker is down are lost.
- A terminal peer that disconnects is kept for 30 s, with messages queued, and then removed.
- `/clear` in a terminal reloads the extension, which then registers as a new peer.
- Copilot CLI extensions are a preview feature (tested against CLI 1.0.95-3). The GUI sessions run on
  `@microsoft/copilot-sdk` 2.0.1 and a headless Copilot CLI.
- Every delivered message is a new agent turn and consumes premium requests.
- No authentication on the local port. Any local process can read and send messages. Web pages can't: the broker
  rejects requests with a foreign `Origin` or `Host`, cross-site requests (`Sec-Fetch-Site`, which also covers
  `<img src>`-style GETs), and POSTs that aren't `application/json`. Only opening the GUI page itself is allowed
  from a link.
