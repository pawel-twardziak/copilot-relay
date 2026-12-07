# Permission Requests Before a Session Opens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A create, resume or recreate no longer hangs for 60 s when Copilot asks for a permission before it answers
the open: the request is refused, and the user gets a notice instead of a card.

**Architecture:** The SDK calls the session's `permissions.onRequest` handler and then its `onEvent`, in one
synchronous dispatch, so both see the same attach state of the handle. The handler (a new handle method, passed the
way `onUserInput` is) answers `reject` while the handle has no session, `no-result` after. `_event` remembers the
`requestId` of a request that arrived before the attach; `#permission` shows a notice for it instead of a card.

**Tech Stack:** Node.js ESM, `node:test`, `@microsoft/copilot-sdk` 2.0.1.

**Spec:** `docs/superpowers/specs/2026-12-07-early-permission-requests-design.md`

## Global Constraints

- Owner's rule for this fix: nothing beyond what the fix and its tests need.
- The handler answers `{ kind: "reject" }` only while the handle is not attached; otherwise `{ kind: "no-result" }`
  as today.
- No card for a request that arrived before the attach; the held event is otherwise replayed as today.
- No notice for `extension-launch` with `extensionName` `user:copilot-relay`.
- Nothing is approved, nothing is written to `~/.copilot/permissions-config.json`, the 60 s bound is unchanged.

## Review Focus

1. A `resolvedByHook` request before the attach: the SDK does not call the handler, so it must get neither a notice
   nor a card (pinned in Task 1's first test).
2. The handler and `_event` must agree on the attach state. They do because the SDK runs the handler up to its
   first `await` before `onEvent` (`session.js` `_handleBroadcastEvent` → `_executePermissionAndRespond`). If they
   disagreed, a refused request would get a card (an anti-goal). Not testable with the fake; check the code reads
   `this.#session` in both places.
3. A request after the attach but before `start()` keeps today's path: held, card at `start()` (Task 1's first test
   asks one after `start()`; the path before it is unchanged code).
4. A handle closed before `start()`: the remembered ids are dropped with the handle; nothing is emitted after close
   (existing behaviour of `#emit`/`#gone`).
5. The live CLI on a resume: not run. Optional manual check after the merge: open an existing session in
   `C:\Users\ptwa\PROJECTS\service-finance-dotnet`.

---

### Task 1: Refuse permission requests that arrive before the open answers

**Files:**
- Modify: `electron/backend/sdk-options.mjs:10-12` (the `noResult` comment), `:15-31` (`sessionOptions` JSDoc,
  signature and `permissions`)
- Modify: `electron/backend/sdk-permissions.mjs` (one exported function at the end of the exports, before
  `toolCallOf`)
- Modify: `electron/backend/sdk-backend.mjs:55` (import), `:204-205` (a new private field next to `#held`),
  `:363-382` (`_event`, a new `_permissionRequest` beside `_userInput`), `:658-671` (`#permission`), `:2335`
  (`handleCalls`)
- Modify: `docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md:1172-1176` (section 5, one sentence)
- Modify: `docs/superpowers/specs/2026-12-07-early-permission-requests-design.md:3` (status: approved by the owner
  on 2026-12-07)
- Test: `electron/test/sdk-backend-orders.test.mjs` (a new section at the end of the file)

The tests use the in-process fake runtime of `sdk-backend-orders.test.mjs`, not the scripted SDK: the scripted
SDK's `createSession` delivers the events of a plain create only after the create answers (`scripted-sdk.mjs`
`createSession`), unlike the real SDK, so it cannot play this order without a fixture change.

**Interfaces:**
- Produces:
  - `sessionOptions({ ..., onPermission })`: `permissions.onRequest` is `onPermission` when it is a function, else
    `noResult`.
  - `SdkSession._permissionRequest(request) -> { kind: "reject" } | { kind: "no-result" }`.
  - `handleCalls(handle)` adds `onPermission: (r) => handle._permissionRequest(r)`.
  - `earlyRefusalText(request) -> string | null` in `sdk-permissions.mjs`: `null` for
    `{ kind: "extension-launch", extensionName: "user:copilot-relay" }`, otherwise exactly:
    - `extension-launch`: `` `Copilot asked to start the extension ${extensionName} before the session was open. The app refused, because it cannot ask you until the session is open.` ``
    - any other kind: `` `Copilot asked for permission (${title}) before the session was open. The app refused, because it cannot ask you until the session is open.` ``
      where `title` is `describe(request).title` (the card's title).

- [ ] **Step 1: Create the branch and commit the spec and this plan**

```powershell
git checkout -b fix/early-permission-requests
git add docs/superpowers/specs/2026-12-07-early-permission-requests-design.md docs/superpowers/plans/2026-12-07-early-permission-requests.md
git commit -m "docs: spec and plan for permission requests before a session opens" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

- [ ] **Step 2: Write the failing tests** at the end of `electron/test/sdk-backend-orders.test.mjs`

```js
// ---- permission requests before the open answers (docs/superpowers/specs/2026-12-07-early-permission-requests-design.md)

// What the SDK does with a permission.requested event (session.js _dispatchEvent): the onRequest handler first, then
// onEvent, in one synchronous dispatch. Returns the handler's answer (the SDK sends one other than no-result by RPC).
function ask(session, requestId, permissionRequest) {
  const answer = session.options.permissions.onRequest(permissionRequest, { sessionId: session.sessionId });
  session.emit({ id: `p-${requestId}`, type: "permission.requested", data: { requestId, permissionRequest } });
  return answer;
}
const REFUSED_OTHER = "Copilot asked to start the extension user:other before the session was open. The app refused, because it cannot ask you until the session is open.";
const REFUSED_SHELL = "Copilot asked for permission (ls) before the session was open. The app refused, because it cannot ask you until the session is open.";

test("a permission request before the create answers is refused: a notice, no card, none for the relay's own extension; one after the open gets a card", async (t) => {
  const s = setup(t);
  const answers = [];
  s.rt.impl.create = (session) => {
    answers.push(ask(session, "r-ext", { kind: "extension-launch", extensionName: "user:other" }));
    answers.push(ask(session, "r-relay", { kind: "extension-launch", extensionName: "user:copilot-relay" }));
    answers.push(ask(session, "r-shell", { kind: "shell", toolCallId: "c1", fullCommandText: "ls", commands: [{ identifier: "ls" }] }));
    // a hook answered it: the SDK does not call the handler
    session.emit({ id: "p-hook", type: "permission.requested", data: { requestId: "r-hook", resolvedByHook: true, permissionRequest: { kind: "shell", toolCallId: "c2", fullCommandText: "pwd" } } });
    return session;
  };
  const { handle, session, seen } = await created(t, s);
  assert.deepEqual(answers, [{ kind: "reject" }, { kind: "reject" }, { kind: "reject" }]);
  assert.deepEqual(seen.filter(([k]) => k === "permission"), []);
  assert.deepEqual(seen.filter(([k]) => k === "notice").map(([, n]) => n.text), [REFUSED_OTHER, REFUSED_SHELL]);
  assert.equal(handle.pendingPermissions, 0);
  assert.deepEqual(ask(session, "r-late", { kind: "shell", toolCallId: "c3", fullCommandText: "ls", commands: [{ identifier: "ls" }] }), { kind: "no-result" });
  await tick();
  assert.deepEqual(seen.filter(([k]) => k === "permission").map(([, p]) => p.reqId), ["r-late"]);
});

test("a permission request before a resume or a recreate answers is refused too: the open goes on, a notice, no card", async (t) => {
  const s = setup(t);
  const turnless = await created(t, s);
  await turnless.handle.close();
  const answers = [];
  const early = (session) => (answers.push(ask(session, `r-${session.sessionId}`, { kind: "extension-launch", extensionName: "user:other" })), session);
  s.rt.impl.resume = early;
  s.rt.impl.create = early;
  for (const sessionId of ["old", turnless.handle.sessionId]) {
    const handle = await s.backend.openSession(s.params({ sessionId }));
    const seen = record(handle);
    await handle.start();
    assert.deepEqual(seen.filter(([k]) => k === "permission"), [], sessionId);
    assert.deepEqual(seen.filter(([k]) => k === "notice").map(([, n]) => n.text), [REFUSED_OTHER], sessionId);
    await handle.close();
  }
  assert.deepEqual(answers, [{ kind: "reject" }, { kind: "reject" }]);
  assert.ok(s.rt.log.includes(`resumeSession old`), "the first open is a resume");
  assert.ok(s.rt.log.includes(`createSession ${turnless.handle.sessionId}`), "the second open is a recreate");
});
```

- [ ] **Step 3: Run them to verify they fail**

Run: `node --test --test-name-pattern="permission request before" electron/test/sdk-backend-orders.test.mjs`
Expected: both FAIL on `answers`: the handler answers `{ kind: "no-result" }`.

- [ ] **Step 4: Implement**

1. `sdk-permissions.mjs`: `export function earlyRefusalText(request)` with the exact texts of the Interfaces block;
   the relay extension's name as a module constant `RELAY_EXTENSION = "user:copilot-relay"`.
2. `sdk-options.mjs`: the `onPermission` parameter (default `null`) and `permissions: { onRequest: typeof
   onPermission === "function" ? onPermission : noResult }`. Reword the `noResult` comment and the JSDoc: the
   handle's handler refuses what arrives before the open answers (link the 2026-12-07 spec) and otherwise answers
   `no-result`.
3. `sdk-backend.mjs`:
   - a private `Set` of the `requestId`s refused before the attach;
   - `_permissionRequest(request)`: `reject` while `this.#session` is null, else `no-result`; JSDoc in the style of
     `_userInput`;
   - `_event`: before the hold/live branch, when `!this.#session`, the event is `permission.requested` and
     `!event.data?.resolvedByHook`, add its `data.requestId` to the set;
   - `#permission`: after the `permission.completed` branch, when the set had the event's `requestId` (delete it),
     emit `"notice"` with `earlyRefusalText(data.permissionRequest)` when it is not null, and return before
     `decide`;
   - `handleCalls`: add `onPermission`.
4. `2026-12-03-acp-to-sdk-design.md` section 5, after "the handler always answers `{ kind: "no-result" }`": one
   sentence that before the create, resume or recreate answers it answers `reject` and `start()` shows a notice
   instead of a card (`2026-12-07-early-permission-requests-design.md`).
5. The 2026-12-07 spec's status line: approved by the owner on 2026-12-07.

- [ ] **Step 5: Run the new tests, then the whole suite**

Run: `node --test --test-name-pattern="permission request before" electron/test/sdk-backend-orders.test.mjs`
Expected: 2 pass.
Run: `npm test`
Expected: all pass (the `sdk-options.test.mjs` default-handler test still passes: no `onPermission` gives
`no-result`).

- [ ] **Step 6: Commit**

```powershell
git add electron/backend/sdk-options.mjs electron/backend/sdk-permissions.mjs electron/backend/sdk-backend.mjs electron/test/sdk-backend-orders.test.mjs docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md docs/superpowers/specs/2026-12-07-early-permission-requests-design.md
git commit -m "fix: refuse permission requests that arrive before a session opens" -m "Copilot CLI 1.0.117 asks to launch user extensions during the create in a folder without a stored approval; the app could not answer, and the open failed after 60 s." -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

- [ ] **Step 7: Final whole-branch review** on Fable 5.2 (`model: fable`, `effort: medium`). Unfixed findings go
  to `docs/superpowers/backlog/2026-12-07-early-permission-requests-deferred.md`, committed on the branch. No merge
  or tag without the owner.
