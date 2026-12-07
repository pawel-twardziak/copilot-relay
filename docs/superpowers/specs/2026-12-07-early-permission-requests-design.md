# Permission requests before a session opens

A small change. Status: proposed, waiting for the owner's approval.

## Why

Copilot CLI 1.0.117 asks for an `extension-launch` permission for each user extension when a session is created or
resumed in a folder that has no stored approval for it. Example: `C:\Users\ptwa\PROJECTS\service-finance-dotnet`
asks to launch `user:copilot-relay`. Copilot answers the create (or resume) only after the request is answered.

The app cannot answer it. Its `permissions.onRequest` handler returns `no-result`, and the app answers requests
from the `permission.requested` event through `session.rpc.permissions.handlePendingPermissionRequest`. Before the
create answers, the handle has no session (`SdkSession._attach`), and its events are held for `start()`. Nobody
answers, and the open fails after 60 s with "Copilot did not answer within 60 seconds".

## Goals

- A new, resumed or recreated session opens even when Copilot asks for a permission before it answers the open.
- Nothing is approved without the user.
- The user learns about a refused request that could matter to them.

## Non-goals

- Asking the user during the open (approach 2 below).
- Changing the 60 s start bound.
- Writing approvals to `~/.copilot/permissions-config.json`.
- Updating `@microsoft/copilot-sdk` (2.0.1 does not know `extension-launch` in its types; it does not need to).

## Anti-goals

- An open that hangs on a permission request.
- A request that is approved silently.
- A permission card for a request that is already answered.

## Facts this rests on

- The SDK calls the `onRequest` handler before the app's `onEvent`, in the same synchronous dispatch of the event
  (`session.js` `_dispatchEvent` → `_handleBroadcastEvent`). A result other than `no-result` is sent by the SDK
  itself with `handlePendingPermissionRequest`, which works before the create answers. The handler is given the
  request, not its `requestId`; the event carries both.
- Measured on 2026-12-07 with CLI 1.0.117 in `service-finance-dotnet`: a handler that answers `{ kind: "reject" }`
  opens the session in 267 ms, and `permission.completed` reports `denied-interactively-by-user`. Answering
  `approve-for-session` opens it in 903 ms.
- In the app's sessions the relay extension does nothing: the app starts Copilot with `COPILOT_RELAY_MANAGED=1`
  (`electron/copilot-command.mjs` `copilotEnv`), and the extension then joins without tools
  (`extension/copilot-relay/extension.mjs:32`). Refusing its launch loses nothing.
- A refusal is not stored, so every open in such a folder asks again and is refused again.

## Approaches

1. **Refuse requests that arrive before the session opens (chosen).** The handler rejects every request while the
   handle is not attached; after that it returns `no-result` as today. Small: the options builder, the handle and
   tests. Trade-off: another user extension does not start in app sessions opened in a folder without its
   approval (the owner has none today), and the user only learns about it from a notice.
2. **Ask the user during the open.** Show the card in the new-session dialog and pause the 60 s bound while it
   waits. Large: dialog UI, IPC, the bound's logic for create, resume and recreate, and a resume from the tree has
   no dialog at all.
3. **Fail fast with instructions** ("approve the extension in a terminal in this folder"). Tiny, but the manual
   step stays and the open still fails.

The owner chose approach 1 on 2026-12-07 because it never approves anything and removes the hang for every kind of
request, not only `extension-launch`.

## Behaviour

1. While the create, resume or recreate has not answered (the handle is not attached), the `onRequest` handler
   answers `{ kind: "reject" }`. After the handle is attached it returns `no-result`, so requests that arrive
   between the attach and `start()` keep today's path: held, shown as a card at `start()`, answered by RPC.
2. A `permission.requested` event that arrived before the attach (and was not `resolvedByHook`) gets no card. The
   event is otherwise held and replayed as today, so the translator and the turn rules see it unchanged. Its
   `permission.completed` needs nothing new.
3. For each such request, `start()` shows a notice that says what Copilot asked for and that the app refused it
   because it cannot ask before the session is open. For `extension-launch` the notice names the extension.
   Exception: the launch of the relay's own extension (`extension-launch`, `extensionName` `user:copilot-relay`)
   is refused without a notice (my call: it does nothing in app sessions, and a notice on every open in such a
   folder would be noise).

## Left to the builder

- Where the check lives. Mirroring `onUserInput` and `onExitPlanMode` (`handleCalls` in `sdk-backend.mjs`, passed
  through `sessionOptions` in `sdk-options.mjs`) is the expected shape.
- The notice's exact words.
- Tests in the existing SDK fixtures (`electron/test/fixtures/sdk/scripted-sdk.mjs` already calls `onRequest` and
  sends its result): a create, a resume and a recreate whose runtime sends `permission.requested` before it
  answers and answers only after the request is answered; the open succeeds, the runtime receives `reject`, no
  card is emitted, a notice is emitted for another request and none for the relay extension; a request after the
  attach still gets a card and is answered by RPC.
- Updating the comment on `noResult` in `sdk-options.mjs` and section 5 of
  `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md` with one line about requests before the open.
