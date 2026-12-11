# Spec: One set of start parameters, and session actions on the user's request (`session-start-actions`)

Extends `2026-11-24-new-session-params-design.md` (the delegation card and its fields) and the link cards of
`adopt_session` / `release_session` (`src/delegation.mjs`, `requestLink`). Where they disagree, this one wins.

Implementation starts from `main` (v0.43.0) on `feat/session-start-actions`; it ships as v0.44.0. One branch, one
task list (owner's decision).

The old branch `feat/reasoning-effort` (ACP era, stopped at its Task 7) is not resumed: the SDK backend already has
live effort switching (`reasoning_effort` config option, `sdk-config.mjs`). Nothing is taken from it but ideas.

## Intent

1. A session that asks for a child (`create_session`) can choose the child's reasoning effort, as it already chooses
   its model.
2. The **New session** dialog offers the same start parameters as the delegation card, except the ones that make no
   sense there, so starting a session by hand and approving a child are the same form.
3. Both the dialog and the card take a name (a slug) the new session is created with natively.
4. On the user's explicit request a session can put text into a chat input (e.g. `/rename …`), and close, pin, unpin
   or delete a session, each of those four after the user approves a card.

## Goals

1. `create_session` takes an optional `reasoning_effort`. The card shows a **Reasoning effort** select whose entries
   are the efforts of the model selected on the card; it changes with the model select.
2. The card's **Name** becomes editable (today read-only). The task stays read-only.
3. The **New session** dialog shows: Name (optional), Folder, Context, Agent, Model, Reasoning effort, the prompt
   editor (own part) and the Command field. No Task (the task is the first message the user types in the chat).
4. Both use one shared module of start fields (approach A1 below), so they cannot drift apart again.
5. A name given in the dialog or on the card is the session's relay name `<slug>-<6 hex>` (`uniqueName`,
   `src/registry.mjs`), and that same string is the session's native (Copilot) name, as for delegated children
   today. No name in the dialog: as today (Copilot titles the session after its first prompt).
6. New relay tools, each used only on the user's explicit request in the conversation (their descriptions say so,
   as `adopt_session`'s does):
   - `insert_input` — puts text into the chat input of the target. Not sent. No card.
   - `close_session` — closes the target (its open sub-sessions too, as the sidebar's close does). Card.
   - `set_pinned` — pins or unpins the target in the sidebar (`pinned: boolean`). Card.
   - `delete_session` — deletes the target from disk; its sub-sessions as the sidebar's delete offers them (a "Delete too" checkbox each, unchecked by default). Card.
7. The target of every new tool is the calling session itself or one of its **direct children** (owner's decision).
   `name` is optional; omitted means the caller itself.
8. Every card is shown in the calling session's view and names the action, the target, and for close and delete what
   goes with it (its open sub-sessions; its sub-sessions with their "Delete too" checkboxes).

## Non-goals

- Acting on any session that is not the caller or its direct child (grandchildren, siblings, the parent, unrelated
  sessions).
- Sending the inserted text: the user presses Enter (or edits it first).
- Changing an existing session's start parameters (folder, command…): unchanged.
- A Task field in the New session dialog.
- Agent lists that are exact for a folder without an open session (see 3.3).

## Anti-goals

- An action (close, pin, unpin, delete) done without the user approving its card.
- `insert_input` that overwrites text the user was typing, or sends anything.
- A session that closes or deletes itself in the middle of its own turn and so never sees the tool's result.
- The dialog and the card offering different fields again (two copies of the field code).
- A browser `alert`/`confirm` dialog for any new card.

## Decisions

- Owner: target scope = the caller and its direct children.
- Owner: the native name of a named session is the relay name with its suffix (`fix-login-3fa9c1`), in the dialog as
  for children.
- Owner: approach A1 + B1, one branch, one task list.
- Owner: close, pin/unpin and delete need approval; they are done only on the user's request.
- Owner: a child that keeps the inherited model also inherits the parent's live reasoning effort when that model
  offers it; with another model the card starts at the model's default effort (unless the parent sent
  `reasoning_effort`).
- Owner: the New session dialog offers local Ollama models, as the card does.
- Claude's call: `insert_input` has no card. The text is not sent, so the user's Enter is the approval. It is
  appended to what the input holds (a space or a line break between them when the input is not empty), never
  replaces it.
- Claude's call: every new tool returns at once, as every broker tool does today (`requestLink`, `requestCreate`); no
  MCP call is held open for the user's answer. The carded tools answer "Asked the user…"; `insert_input` answers
  "Sent to the app for the input of X." once the control event was emitted.
- Claude's call: the outcome of an action reaches the caller through the non-waking `#inform` (no new paid turn for
  a pin or a close), never `#notice`. Closing or deleting the caller itself sends no outcome at all.
- Claude's call: an approved close or delete of the caller itself runs only once the caller is idle (its turn ended);
  a child's runs at once (a busy child is stopped: the card was that question).
- Claude's call: `delete_session` behaves as the sidebar's delete: the target is deleted; each sub-session of it has
  a "Delete too" checkbox on the card, unchecked by default (`askDeleteTree`, `app.js` ~4636); unchecked ones are
  closed and kept. The card is the delete-tree question; no second dialog.
- Claude's call: `set_pinned` rather than two tools. Pins live only in the window (`ui.pinned`), so the "already
  (un)pinned" check is the window's: such a request is answered by the app without a card, and the caller is told
  through `#inform`.
- Claude's call: the dialog's lists. Copilot models and their efforts from the runtime catalog
  (`client.listModels()`, `supportedReasoningEfforts`) of the command the dialog will start, asked for and cached by
  main (the runtime module keeps no catalog today); local models from main's last discovery
  (`createDiscoveryState`), shown as the card shows them, and a session started on one gets the existing pin
  (`localPin`, the pin store) instead of a Copilot model switch; agents from an open session in the same folder,
  else only "default". A value the new session does not offer fails its start and leaves the dialog open with the
  reason (as the card does today).
- Claude's call: action requests follow the link requests' lifecycle exactly: held in the broker's memory, asked
  again when the caller registers anew (`attached`), kept by main as open cards until the caller closes or exits
  (re-sent to a reloaded window). A target that went away meanwhile is caught by the re-validation on Approve.

Rulings made during the implementation that changed behaviour (section 3 amended to match):

- Claude's call (implementation): **Start** does not wait for the dialog's lists. They only fill the selects; main
  checks every value at the start, so a Start before they come sends the default entries. A user's Start (and a
  card's Approve) is a user-asked start: a runtime failure the lists fetch left held is tried again (`createSession`
  `retry`, as the `sessions:open` restart does). Waiting made a stuck command cost the catalog's wait plus a held
  failure with the wrong error text.
- Claude's call (implementation): the effort select of a model with no efforts shows one entry "default" (not "—"),
  disabled (`start-fields.js` `effortEntries`).
- Claude's call (implementation): the dialog's Context select starts at "default (<Settings tier>)" and that entry
  sends no tier: no override is stored, so a later Settings change still reaches the session. Only a tier the user
  picks is stored.
- Claude's call (implementation): the lists are asked for when the dialog opens, when the folder changes and on the
  command field's `change` event (leaving the field), never per keystroke (one CLI per typed prefix otherwise). A
  Ctrl+Enter inside the command field before it fires starts with the previous lists; main validates.
- Claude's call (implementation): the dialog's Model select starts at "default", which has no efforts (no source
  tells the account's default model), so the effort select stays disabled until a model is picked.
- Claude's call (implementation): an effort with no model chosen sets a model explicitly first
  (`delegation.mjs` `modelForEffort`); when the session's current value is "" (Default, its live model not known
  yet) that is the first named model listed. Whether it is the account's real default is a corp-PC check.

## Approaches

**Start parameters**

- **A1 (chosen):** one shared start-fields module built from today's card (`delegationCard` in
  `electron/renderer/app.js`), used by the card and the dialog. The effort is applied right after the model, through
  the same path as the child's model (`resolveConfig` → `setConfigFollowing`).
- A2: add the fields to the dialog and the card separately. Smaller now, but two copies: the drift this feature
  removes.

**Session actions**

- **B1 (chosen):** separate tools. The carded ones are a new request kind on the link-request path (broker validates,
  emits a card on the caller's control stream, validates again on Approve, main keeps the card across a window
  reload). `insert_input` is a plain control event to the app, no card. Narrow descriptions the model reads easily.
- B2: one `session_action` tool with an `op` field. Less registration code, but the model tells the operations apart
  less reliably and validation branches inside one handler.
- Rejected: doing them as slash commands. `/rename` exists, pin and delete do not.

## Design

### 1. Relay tools (`src/mcp.mjs`, `src/delegation.mjs`)

Registered next to `adopt_session` (same gate, `delegationToolsAllowed`, app sessions only).

| Tool | Input | Card | Result for the model |
|---|---|---|---|
| `insert_input` | `text` (1–4000 chars), `name?` | no | "Sent to the app for the input of X." / refusal |
| `close_session` | `name?` | yes | "Asked the user…" / refusal; outcome later through `#inform` |
| `set_pinned` | `pinned`, `name?` | yes (the app skips it when already in that state) | same |
| `delete_session` | `name?` | yes | same |

Target resolution (one helper for all four): no `name` → the caller; otherwise a direct child of the caller whose
name matches (the same matching as `release_session`, `#answersTo`). Anything else is refused with the reason
("X is not your direct child", "no session named X"). The caller must be registered and on an app control stream;
an app that cannot show these cards (a new registration capability flag, as `linkCards` is for link cards) gets
"This app version cannot do that".

Per tool:
- `close_session`: the target must be open (online). A closed child is refused ("X is not open").
- `set_pinned`, `delete_session`: an open or closed child is fine (the sidebar pins and deletes closed sessions).
- `insert_input`: the target must be open.

Carded requests: a new kind in the delegation module's request map (like `#linkRequests`), the same lifecycle as a
release request: a repeated identical request reuses its id; it is asked again when the caller registers anew
(`attached`); on Approve the target is validated again (it may have closed, been released, been deleted); the outcome
reaches the caller through `#inform` ("The user approved deleting X.", "… rejected …", "… could not: <reason>"),
except a close or delete of the caller itself, which sends none.

The execution is the app's: the broker answers the card with "approved" and the app does the action (it owns the
views, the sidebar pins, the delete flow). The app reports the outcome back so the notice is true (approved and done,
or approved and failed).

### 2. Main (`electron/main.mjs`; the relay client is `extension/copilot-relay/relay-client.mjs`, copied into `electron/` at build: the new events and the capability flag go there)

- New control events from the broker: `action_request` (card) and `insert_input`. Main keeps open action cards like
  `linkCards` (re-sent to a reloaded window, dropped with the caller's relay connection) and forwards both to the
  window with the caller's `sessionId` and the target's `sessionId` (from its key `cli:<id>`).
- `action:answer` IPC (like `link:answer`): Reject → broker; Approve → broker validates again, then main returns
  "go" to the window, which runs the action and reports the outcome (`action:done`), forwarded to the broker.
- `sessions:new` takes the start fields: `{ cwd, name, tier, agent, model, effort, own, command }`. With a name it
  creates the session like a child: `link = { name }` (no parent), created with that native name, renamed to the
  relay's final name after registration (`slashRename`, as `createChild` does). Agent, model and effort go through
  `resolveConfig` → `setConfigFollowing`. A failure before the session exists throws (the dialog stays open with the
  reason); a failure after it exists (an agent or model the folder does not offer) discards the session (as
  `createChild`'s `discard` does) and throws.
- `createChild` takes `fields.name` and `fields.effort`: the card's name replaces the request's; the effort is set
  after the model.
- The effort, as the code stands: the config options list efforts only for the session's current model
  (`sdk-config.mjs` ~131), model entries carry none (`modelEntry`), the catalog with `supportedReasoningEfforts` is
  private to the SDK handle (`#cfg.models`), and `setCall("reasoning_effort")` refuses while the live model is unknown
  ("send a prompt first", `sdk-config.mjs` ~245). So:
  - the handle gets a getter of its catalog's efforts per model (`modelEfforts()` → `{ [modelId]: string[] }`);
    main uses it for the card's lists (the parent's handle) and the dialog uses the runtime catalog (above);
  - a start with an effort always sets the model explicitly first (the chosen one, else the inherited one, else the
    catalog's default model), then the effort, checked against the options as they are after the model switch;
    `resolveConfig` therefore plans the agent and the model up front as now and the effort as a second step after
    the model's set returned (a refused effort: the same retry/discard path as a refused model).
- A main API for the dialog's lists: `start:lists(cwd, command)` → `{ models: [{ value, name, efforts, local }],
  agents, defaultModel }`: Copilot models from the command's runtime catalog (main's own `listModels` call and
  cache), local models from the last discovery; agents from an open session in `cwd` (else none).
- `cardStart` (`electron/delegation.mjs`) adds the effort: `request.reasoning_effort` taken when the model the card
  starts with lists it, else a note ("Asked for effort X, which model Y does not offer. Valid: …"), as for agent and
  model. With no `reasoning_effort` and the inherited model, the card starts at the parent's live effort when that
  model offers it (owner). The card's model entries carry their efforts.

### 3. The window (`electron/renderer/*.js`)

3.1 **Shared start fields** — a new module `start-fields.js`: `createStartFields({ start, mode: "card" | "dialog",
h, api })` returns `{ el, values(), setDisabled(on), focus(field) }`. It holds Name, Folder (FolderRow), Context,
Agent, Model, Reasoning effort, with the card's from-marks and notes. The effort select is rebuilt on every model
change; disabled with one entry "default" for a model with no efforts (amended: the code's word, see Decisions). The prompt editor (own part + command) stays the
`PromptEditor` it is, placed after the fields by both callers.

3.2 **The card** (`delegationCard`) uses it; Approve sends `fields.name` and `fields.effort` too.

3.3 **The dialog** (`newSession`) uses it with the lists from `start:lists`; they are asked for again when the
folder or the command changes (agents depend on the folder, models on the command). While they load, the selects
show "loading…"; **Start** does not wait for them (amended, see Decisions).

3.4 **Action cards** — one card per request in the caller's view (the link card's look): the action in words
("Delete session fix-login-3fa9c1 from disk?"), Approve / Reject. Approve runs the action:
- close → `closeViews` of the target and its open descendants (no second `confirm`: the card was the question).
- pin / unpin → `ui.pinned` add/delete, `saveUi`, `renderList`. A request already in that state gets no card: the
  app answers it at once ("X is already pinned").
- delete → the `deleteSessionFlow` path without its own dialog: the card lists the target's sub-sessions with the
  "Delete too" checkboxes of `askDeleteTree`, unchecked by default.
For the caller itself, close and delete wait for the caller's turn to end (the view's busy → idle), then run.

3.5 **`insert_input`** — the target's view gets the text appended to its input (`autosize`, caret at the end). If
the target is not the shown session, its sidebar row is marked as having a draft (as it is for a typed draft, if
that exists; otherwise nothing more). The tool's answer only says the text was sent to the app.

### 4. Tests

- Broker: target resolution (self, direct child, grandchild refused, unknown name, closed child per tool), card
  lifecycle (repeat reuses id, dropped with the stream, re-validated on Approve), old-app refusal, `set_pinned`
  already-in-state answer.
- `cardStart`: effort taken / noted per model; `resolveConfig` effort ordering and refusal.
- Main: `sessions:new` with name (native name = relay final name), with agent/model/effort, discard on a refused
  value; `createChild` with an edited name and an effort.
- UI: the dialog shows every field and starts with them; the card's name and effort are editable and sent; the effort
  list follows the model; each action card approves and rejects; self-close waits for the turn's end; `insert_input`
  appends and does not send.

## Known limitations

- Locally the account offers only `auto` (no efforts), so real per-model effort lists are a corp-PC check.
- Agent lists in the dialog are exact only when a session is open in the chosen folder.
- A model in the dialog's list may still be refused by the new session (a folder or policy difference): the dialog
  stays open with the reason.

## Left to the builder

- The exact wording of tool descriptions, card texts and notices (plain, in the style of the link cards).
- The name and shape of the registration capability flag and of the control event payloads.
- Where and how long `start:lists` caches the catalog (the runtime module keeps none today).
- How the dialog asks for local models when no discovery is stored yet (a fresh discovery through a short-lived
  session is not required; an empty local list is acceptable then).
- How the sidebar shows a pending action card (reuse what link cards do, if anything).
