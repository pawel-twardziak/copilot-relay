# Git Worktrees Implementation Plan

> **Archived 2026-12-14, not implemented.** Dropped for now: worktree skills cover most of the need. A parent can create
> a worktree itself and pass its path as `folder` in `create_session`; the child then starts there, and the user approves
> the folder on the card. Reconsider if agents often skip the worktree, work gets lost on resume, or abandoned worktrees
> become a problem. The text was revised after a review against 5053eec, but the revision was not reviewed again.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Support Auto, Shared and Isolated sessions while keeping Relay and Superpowers from provisioning the same session twice.

**Architecture:** For Isolated, Electron main previews the source, provisions a linked checkout and records its identity before sending the effective cwd through the existing SDK path. Both entry points use the same form and provisioning code. Derive SDK instructions from the selected mode. Keep the broker unaware of worktree management.

**Tech Stack:** Electron 45, Node.js ESM, Git CLI (2.36 or newer for Isolated), classic renderer scripts, node:test. No new dependencies.

**Spec:** [Git worktrees design](2026-12-12-git-worktrees-design.md)

**Order:** Main is complete (tasks 1–6) before the form can send Isolated (task 7), so no commit offers a mode that main would ignore. Until task 7 every start has no `workspace` field and is Auto.

## Global Constraints

- Windows, macOS and Linux. English UI. Include each new main module in the electron/package.json build.files allowlist in its owning task (packaging.test.mjs checks it).
- Keep checkouts and branches on close, delete, restart and failed setup.
- Never silently downgrade a worktree request.
- Relay performs no automatic installs, commits, stashes or copying. Do not edit or require Superpowers. Agent setup remains subject to normal permissions.
- Only Electron main invokes Git for Relay workspace operations. Use `runProgram` (run-program.mjs): it kills the whole process tree on a timeout, hides the console window and caps output. No shell.
- Every Git call uses the `CONFIG` and `ENV` of repo-git.mjs (export them) and passes `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE` and `GIT_PREFIX` as `undefined`, which removes them. One exception: `worktree add` runs without `GIT_NO_LAZY_FETCH`, because in a partial clone it must fetch the files and fails otherwise.
- The window never supplies a destination path or a branch to create. `choice.source` from IPC is only compared with values main computes again, and main uses its own. `choice.reuse` is a record id that main looks up and verifies.
- main.mjs cannot be loaded without Electron, so `main-sdk-backend.test.mjs` and `delegation-main.test.mjs` check its source text. Test behavior in the modules with injected dependencies. Test main's flows in `scripts/ui-check/checks.mjs`, whose scripted runtime records every start's options (`startsOf`).
- Run commands below at repository root. Start with npm test. At 5053eec the local baseline outside the sandbox had 2454 passes, 4 skips and one failure in session-channels.test.mjs scanning old .claude/worktrees copies. Recheck in a clean checkout. Tests that bind loopback need a host that allows it. UI checks: `npm --prefix electron run copy-relay`, then `node scripts/ui-check/run.mjs <name>`.

## Shared types

- **Preview:** `{ok:true, root, gitDir, commonDir, relative, branch, oid, dirty, submodules}` or `{ok:false, reason, text}`. Paths are canonical and absolute, except relative, which uses forward slashes and is empty at root. branch is null for a detached HEAD. oid is the full commit hash. reason is one of `no-git`, `old-git`, `not-a-repository`, `no-commits`, `bare`, `submodule`, `subfolder-not-committed`, `failed`, or from the IPC only `network`, `needs-click`. text is for the user.
- **Choice:** `{mode:"auto"}`, `{mode:"shared"}` or `{mode:"isolated", source, acknowledged, reuse}`. source is a successful Preview. reuse is the id of a checkout left by a failed attempt of the same form, or null. An absent choice means Auto, any other value is refused.
- **Workspace:** `{mode, cwd, id, root, sourceRoot, branch, currentBranch}`. For Auto and Shared everything after cwd is null. currentBranch is null until `verify` found another branch, then `{name}`, with name null for a detached HEAD.
- **Workspace errors** are Errors with `code` (`stale-source`, `not-acknowledged`, `ineligible`, `reuse-refused`, `create-failed`, `record-failed`) and, where a checkout remains, `checkoutId` and `checkoutPath`. IPC drops Error fields (`handle` in main.mjs passes only the text), so the handlers return these as data.

## Review Focus

1. A monorepo subfolder can be untracked or point outside the checkout (tasks 1–2).
2. The source branch can advance while an approval card waits (tasks 2, 4 and 5).
3. Two approvals can arrive together or one can arrive twice (task 5).
4. SDK setup or the binding write can fail after Git created a checkout (tasks 2, 4 and 5).
5. The recorded directory can be replaced while the app is closed (task 6).
6. An agent-proposed folder can carry programs in its Git configuration (tasks 1 and 4).
7. An await before `opening` is set lets a delete or a second open in (task 6).

---

### Task 0 — Probe Copilot in a new checkout

Needs a signed-in Copilot. Not for an implementer without one. Blocks task 4.

- [ ] In a disposable repository with a project MCP server, a `.github/agents` agent and a repository hook, start an SDK session in the source folder, then one in a linked checkout outside it. Use the app's options (backend/sdk-options.mjs) and the pattern of scripts/sdk-probe.
- [ ] Record for both: MCP servers, agents and hooks that loaded, whether a saved per-location approval from the source applies, any trust question, and the effect of `filesystem.trustWorkingDirectory`.
- [ ] Write the result into the spec's "Open before implementation" section. If the checkout loses something, stop and ask the owner for a decision.

### Task 1 — Preview the exact source

**Files** Create electron/worktree-git.mjs and electron/test/worktree-git.test.mjs. Update electron/repo-git.mjs (export CONFIG and ENV) and electron/package.json.

**Interface** `createWorktreeGit(run = runProgram)` returns `{inspectIdentity, inspectSource}`. Both take cwd and resolve to a Preview, they never throw. `inspectIdentity` runs no configured program and leaves out dirty. `inspectSource` adds dirty.

- [ ] Write temporary Git fixture tests with local author configuration and cleanup limited to the fixture (test/git-helper.mjs). Assert a nested path with spaces and Unicode maps to its relative suffix. Assert gitDir equals commonDir in the main checkout and differs in a linked checkout, including its nested folders. Assert detached HEAD is eligible, staged, unstaged and untracked edits each set dirty, ignored files alone do not, and an untracked file sets dirty also with `status.showUntrackedFiles=no`. Assert each reason, that a linked worktree of a bare repository is eligible, and that a repository with submodules is eligible with submodules true. Preview must leave git worktree list unchanged.
- [ ] Test that a `core.fsmonitor` program in the repository's config runs in neither function, that a `filter.<x>.clean` program does not run in inspectIdentity, and that inspectSource leaves no index.lock and does not rewrite the index.
- [ ] Run `node --test electron/test/worktree-git.test.mjs` and confirm the missing module fails first.
- [ ] Implement inspectIdentity with `git --version`, rev-parse for top level, Git directory, common directory, superproject, `--is-bare-repository` (not the `core.bare` value, which is also true for a linked worktree of a bare repository) and HEAD, and symbolic-ref for branch. Check the subfolder with `git cat-file -t <oid>:<relative>`, which must say `tree`. submodules: `.gitmodules` exists in the commit. Resolve paths from the selected directory, preserve significant whitespace and validate containment using path.relative. Timeout 10 s.
- [ ] Implement inspectSource as inspectIdentity plus `status --porcelain=v1 -z --untracked-files=normal`: dirty is any output. Timeout 30 s. A failed or timed out probe gives reason `failed` with Git's message.
- [ ] Repeat the targeted command and `electron/test/{repo-git,packaging}.test.mjs`, and confirm all cases pass.
- [ ] Commit as `Preview Git workspace eligibility and source revision`.

### Task 2 — Provision and record a recoverable checkout

**Files** Extend electron/worktree-git.mjs. Create electron/worktree-store.mjs, electron/workspaces.mjs and electron/test/{worktree-store,workspaces}.test.mjs. Update electron/package.json.

**Interface** `createWorkspaces({userData, checkoutsRoot, git, store, uuid, now})` returns `{prepare, bind, unbind, retain, lookup, list}`. git, store, uuid and now have working defaults and are replaced in tests.

- `checkoutsRootFor({platform, env, userData})`: the spec's location. Exported for main.
- `async prepare(cwd, choice)`: a Workspace, or throws a workspace error. Auto and Shared return the selected cwd.
- `bind(workspace, sessionId)`: synchronous, throws when it cannot be saved.
- `unbind(sessionId)`: best effort, logged. It removes no checkout record.
- `retain(id, reason)`: best effort, stores the reason. Does nothing for a null id.
- `lookup(sessionId)`: synchronous, because `promptFor` is. A Workspace, or null for a legacy session. Throws for an unreadable binding whose file names that session.
- `list()`: synchronous, no Git calls. `{checkouts, sessions}` with every checkout record (plus `sessionIds` derived from the bindings and whether its folder exists) and `sessions: {[sessionId]: Workspace}` for all three modes.

**Storage** One JSON file per record, written through a temp file and rename. `userData/worktree-records/<id>.json` holds id, source, branch, root, cwd, gitDir, commonDir, state (`preparing`, `ready`, `retained`), diagnostic and createdAt. `userData/workspace-bindings/<sessionId>.json` holds mode, cwd and checkoutId (null for Auto and Shared). Do not use `jsonFileMap`: it reads a damaged file as empty and then overwrites it. One damaged file here affects one record. Check sessionId with `isSessionId` before it becomes a file name.

- [ ] Test with real Git fixtures: two concurrent prepares from a linked checkout with the same base. Assert distinct branches and roots, preserved relative cwd and independent staged content in the same file. Assert the original index, dirty file and untracked file remain untouched. Cover stale HEAD, changed branch at same commit, dirty without acknowledgement, an untracked subfolder refused before anything is created, escaping symlink where supported, an existing branch named `relay`, reserved ancestor names including symlink aliases, a repository folder named `worktrees`, a failing `post-checkout` hook that must not run, and a partial clone.
- [ ] Test with an injected git and store: zero Git calls for Auto and Shared, invalid modes, timeout, record write failure before and after add, failed verification never retries add, process restart after allocation, damaged records listed and never overwritten, and a damaged binding.
- [ ] Test reuse: accepted for an unbound, untouched checkout with an unchanged source, without a second add. `reuse-refused` when a session is bound, the source moved, the checkout has a new commit or any status output, or the add had failed.
- [ ] Run `node --test electron/test/{worktree-store,workspaces}.test.mjs` and confirm missing factory failure.
- [ ] Implement storage. Write `preparing` before Git, `ready` after verification, `retained` on failure. List interrupted preparations on restart.
- [ ] Implement prepare for Isolated: run inspectSource and compare every Preview field except submodules before allocation. Generate id (12 hexadecimal digits of the UUID), branch `relay/<id>` and root `<checkouts root>/<id>/<repository folder name>`. Resolve the real parent path and reject any segment equal to .worktrees or worktrees (case insensitive). Reject an existing destination or a managed root inside the source.
- [ ] Run `git -C <source root> -c core.hooksPath=<empty folder made for this call> worktree add -b <branch> <root> <oid>`, with `-c core.longpaths=true` on Windows and a 10 minute timeout. Verify linked registration (`worktree list --porcelain -z`), canonical gitDir distinct from commonDir, no superproject, new root, matching common directory, branch, oid and canonical subfolder before returning. On failure record what exists now (folder, registration, branch), as a killed add can leave any of them. Never retry with force.
- [ ] Repeat task 1 and 2 tests. Confirm each generated branch appears exactly once in the fixture's worktree list.
- [ ] Commit as `Provision linked worktrees and journal incomplete starts`.

### Task 3 — Make workspace ownership explicit to agents

**Files** Modify electron/session-prompts.mjs, electron/delegation.mjs, electron/main.mjs, electron/renderer/file-links.js, electron/renderer/message-text.js and electron/backend/history-cut.mjs. Extend electron/test/{session-prompts,delegation-main,sdk-backend-consumers,file-links,message-text,history-cut}.test.mjs.

**Interface** `workspacePart(workspace)` returns a string. composePrompt gains an optional workspacePart string appended after own. `childPrompt({parentName, task, folder, workspace})`: folder stays the parent's folder. Update its caller in electron/main.mjs in this commit with `{mode:"auto", cwd: child.cwd}` until task 5 supplies the confirmed Workspace. `createdText` gains an optional branch.

The message becomes:

```
[from <parent>]
[folder "<parent's folder>"]
[working-directory "<child's cwd>"]
[workspace-mode "auto|shared|isolated"]
[workspace-manager "agent|relay"]
You were started by the session …
```

- [ ] Add table tests for null and Auto producing an empty workspace part, Shared explicitly refusing new worktrees and Isolated naming the verified cwd, branch, Step 0, skip-creation behavior and stop-on-identity-mismatch rule. For both explicit modes assert instructions preserve the checkout and branch on finish and refuse a local merge. Assert custom prompts are retained and repeated composition adds exactly one workspace block.
- [ ] For Isolated also assert the path rule with root and sourceRoot, the report's contents (branch, commits, uncommitted changes), and both branch names when currentBranch is set.
- [ ] Test childPrompt with differing parent and child paths including quotes and newlines. Assert `[folder …]` stays line 2 with the parent's folder, the child task stays verbatim and the report_result reminder appears once. Update existing childPrompt fixtures.
- [ ] Test the three parsers (parseRelayHeader, relayBody, withoutFolderLine): they drop the three new lines only when all three follow `[folder …]` in this order, still return the parent's folder, and treat messages without them as before. Cover display, search text and fork prefill.
- [ ] Run `node --test electron/test/{session-prompts,delegation-main,sdk-backend-consumers,file-links,message-text,history-cut}.test.mjs` and confirm failures for the new inputs.
- [ ] Implement the spec's Superpowers instructions in workspacePart. Include the preserve-on-finish rule independent of plugin availability. For Isolated state that only the current session is already provisioned. Do not prevent a separate approved child from receiving a new checkout.
- [ ] Implement the message format and the parsers. JSON-encode the values. Use agent for Auto and relay for Shared and Isolated. The intro says that the parent's folder is context only and the working directory is where the task is done. Preserve fromCwd as the parent's path. Never derive workspace policy from a task message.
- [ ] Repeat targeted tests and confirm all files pass.
- [ ] Commit as `Explain workspace ownership and separate parent and child paths`.

### Task 4 — Preview IPC and manual start in main

**Files** Modify electron/main.mjs, electron/preload.cjs, electron/renderer/app.js (newSession only), electron/workspaces.mjs and scripts/ui-check/checks.mjs. Extend electron/test/{main-sdk-backend,workspaces}.test.mjs.

**Interface**
- `workspace:preview(cwd, {clicked, parentSessionId})` returns a Preview. Put the rule in workspaces.mjs as `previewFor({cwd, clicked, parentRoot, allowAutomatic, git})`, so it can be tested.
- `createSession` gains a last parameter `workspace`, default `{mode:"auto", cwd}`. `promptFor` gains `workspace` in its options.
- The `sessions:new` payload gains workspace (a Choice). It resolves as before plus `workspace`, or to `{refused: text, code, checkoutId, checkoutPath}` when the workspace could not be prepared or a checkout remains after a failed start. Other failures throw as today.

- [ ] Test previewFor: without a click a folder for which allowAutomatic is false gives `network` with no Git call, and a folder whose root is not parentRoot gives `needs-click` after inspectIdentity only. With a click both are inspected, network included. Do not use `allowClicked`, which refuses network folders.
- [ ] Add source-text checks for main: bind is inside createSession's try block before attach, unbind is in its catch, and prepare comes before createSession.
- [ ] Add a UI check that calls `api.newSession` with each mode in a Git fixture. Assert the scripted runtime's working directory and instructions, the view's cwd, one added worktree for Isolated and none for the others. Assert that an unwritable bindings folder leaves no open session.
- [ ] Run the targeted tests and confirm failures match missing workspace behavior.
- [ ] In createSession call `workspaces.bind(workspace, handle.sessionId)` next to `prompts.set`, before `attach()`. In its catch, unbind. Do not bind in the callers: a throw after createSession returned would leave a running session, and createChild would offer a retry that starts a second one.
- [ ] In `sessions:new` refuse an invalid command (normalizeCommand) before prepare. Pass workspace.cwd to createSession, so SDK, history, Changes, registration and the result all use it. On any later failure, retain the checkout with the reason.
- [ ] Unbind in deleteDiscarded and not in closeDiscarded, which keeps a session the user already typed into.
- [ ] Use workspacePart in promptFor. For existing IDs take `open.get(sessionId)?.workspace`, else lookup(sessionId), on every call, including setPrompt. A lookup that throws is logged and gives no workspace part, since task 6 decides whether the session may open. Keep generated instructions out of editable prompt stores.
- [ ] In newSession (app.js) open the view with `res.cwd` instead of `fields.values().cwd`, also in the "New session in …" line, and return `res.refused` as the dialog's error text.
- [ ] Repeat targeted tests. Commit as `Start a session of the dialog in a prepared workspace`.

### Task 5 — Delegated start and retry in main

**Files** Modify electron/main.mjs, electron/delegation.mjs, electron/workspaces.mjs and scripts/ui-check/checks.mjs. Extend electron/test/{delegation-main,main-sdk-backend,workspaces}.test.mjs.

**Interface** answerFields returns also `workspace` (a Choice, absent means Auto, an invalid value gives `{mode:"invalid"}`, which prepare refuses). A failed outcome gains `code`, `checkoutId` and `checkoutPath`: `{outcome:"failed", text, retry, code, checkoutId, checkoutPath}`. `delegation:created` gains workspace.

- [ ] Test answerFields preserving the approved choice only. Add source-text checks: prepare is awaited before the deadline is computed, and the parent is checked again after it.
- [ ] Add UI checks through `api.answerDelegation`: Isolated starts in the checkout and the parent's message names the branch, a stale source gives `retry` with `stale-source` and no start, a child with an agent that is not offered gives retry, and its second answer with `reuse` adds no worktree. Two quick answers make one child. A parent closed during preparation gets no child. Answers without fields still work as Auto.
- [ ] Run the targeted tests and confirm the new cases fail.
- [ ] In createChild refuse an invalid command, then prepare, then check that `open.get(parentSessionId) === parent`, then compute `deadline`. A workspace error gives `retry: true` with its code while the parent is open. Keep pendingRequests.take and the existing retry path, with its handling of a cut and a window reload.
- [ ] Pass the Workspace to createSession and childPrompt, workspace.cwd to SDK, history, Changes and registration, and the branch to createdText. Keep model, own prompt, tier and command arguments unchanged.
- [ ] After a failure that follows prepare, discard as today, then retain. Return checkoutId only if no session is bound to the checkout. Never send a second task prompt, fall back to the parent's folder or remove the checkout.
- [ ] Repeat targeted tests and verify child setup still works for shared folders without Git.
- [ ] Commit as `Start an approved child in a prepared workspace`.

### Task 6 — Verify on resume, restart, fork and delete in main

**Files** Modify electron/workspaces.mjs, electron/worktree-git.mjs, electron/main.mjs, electron/preload.cjs and scripts/ui-check/checks.mjs. Extend electron/test/{workspaces,main-sdk-backend,repo-changes}.test.mjs.

**Interface** `async verify(sessionId, cwd)` returns the Workspace to open with, currentBranch set when the branch differs, or throws with the expected path and branch and what was found. `sessions:open` resolves with workspace, also for an already open session. `workspace:list()` returns list() plus, per session, whether it is open and whether a complete session list no longer has it. Nothing is deleted on that basis.

- [ ] Test in workspaces.test.mjs: a new commit, a renamed branch, a rebase stopped on a conflict (detached HEAD), missing checkout, different repository at same path, checkout no longer registered, stale renderer cwd, and interrupted provisioning. Branch differences open with currentBranch, the identity cases throw. Test all three mode bindings after a restart, a legacy session, an unknown path under the checkouts root (refused), a damaged binding (refused only for a path under the checkouts root, otherwise opened as legacy and logged), and a Shared session in someone's managed checkout. Assert no worktree add anywhere.
- [ ] Add UI checks: a failed verification makes no SDK call, a command change in Setup with a missing checkout is refused and the running session stays open, a fork shares the checkout, and a delete of either leaves the other and the files. Verify separate Changes roots.
- [ ] Run the targeted tests and confirm missing verification fails.
- [ ] Call verify inside `openSession`, after `closes` is read and before `backend.openSession`. Not in resumeSession before `opening.set()`: nothing may be awaited between `open.has()` and it, or a delete or a second open gets in. For a bound Isolated session verify replaces requireDir, whose message would hide the diagnostic. Use the returned cwd for the backend, attach and the result, and keep the Workspace on the entry. An already open session is not verified again.
- [ ] In `sessions:setPrompt` and `sessions:setContextTier` verify an Isolated session before `entry` is read and before the restart guards, and return `{refused}` on failure. A live prompt change can fall back to a restart, so check there too.
- [ ] In `sessions:fork` bind the fork's id to the source's Workspace before returning. If that fails, delete the fork (deleteDiscarded) and throw, as it could never be opened. Unbind only the deleted ID after successful sessions:delete. Preserve checkout records with no session.
- [ ] Repeat targeted tests. Commit as `Preserve managed checkout identity across the session lifecycle`.

### Task 7 — Workspace selector on both forms

**Files** Modify electron/renderer/{start-fields,prompt-editor,app}.js, electron/renderer/style.css and scripts/ui-check/checks.mjs. Extend electron/test/{start-fields,prompt-editor}.test.mjs.

**Interface**
- `createStartFields({…, preview})`: preview(cwd, {clicked}) resolves to a Preview. The app passes `api.previewWorkspace`, with parentSessionId on the card.
- `values().workspace`: a Choice. `ready()`: whether the spec's table enables the submit. `onChange` also gets `"workspace"`, for every change of either.
- `workspaceFailed({code, checkoutId, checkoutPath})`: after `stale-source` inspect again, after `reuse-refused` forget the old checkout, show its path and need a new confirmation, otherwise keep checkoutId as the next choice's reuse.
- `openPromptDialog({…, submit})`: optional `{ready(), onChange(fn)}`. OK is enabled when ready and no onOk is running.

- [ ] Add form tests for every row of the spec's form table, manual Auto with no preview call until Isolated is picked, eligible child Isolated, `network` and `needs-click` with the **Check this folder** button, each ineligible reason leading to "Choose…", a folder change (inspection and acknowledgement dropped, picked mode kept, untouched default worked out again), an out-of-order preview discarded, the submodule warning, and workspaceFailed for each code. Test OK in openPromptDialog across not ready, running and refused.
- [ ] Run `node --test electron/test/{start-fields,prompt-editor}.test.mjs` and confirm the new cases fail.
- [ ] Add the selector with all three spec labels, source details, checkout location text and acknowledgement to createStartFields. setDisabled covers them.
- [ ] Wire both forms. On the card Approve needs the prompt editor loaded (or failed) and ready(). Its `finally` must not enable it alone. Call workspaceFailed from the card's retry branch and from newSession's refused result. While an Isolated start runs, say that the checkout is being created.
- [ ] Update the existing UI checks that approve a child in a folder without Git (the delegation card check around `shownOn`, checks.mjs:5135–5230): choose Auto first, then wait for Approve. Auto keeps the exact created text. Add checks of the form for all three modes, a dirty source and a stale source.
- [ ] Repeat targeted tests, all delegation and new session UI checks, and commit as `Offer worktree selection on both desktop start forms`.

### Task 8 — Show workspaces in the window

**Files** Modify electron/renderer/{app.js,index.html,style.css} and electron/preload.cjs, and scripts/ui-check/checks.mjs. Extend electron/test/session-tree.test.mjs. Put pure text and label functions in a new electron/renderer/workspace-text.js with its own test.

- [ ] Test the pure functions: header text for the three modes and a legacy session, the branch warning for a renamed branch and a detached HEAD, group titles of two checkouts of one repository, the delete dialog's text, and list rows for every state.
- [ ] Header: mode, branch for Isolated and path with a copy action, from the workspace in `sessions:new`, `sessions:open` and `delegation:created`.
- [ ] Sidebar group title and child row: repository folder name and branch for a managed checkout, from `workspace:list().sessions`, which also covers sessions that are not open. The delete dialog uses the same source.
- [ ] Fork: in forkFrom ask before `api.forkSession`, only for an Isolated session.
- [ ] Settings: a read-only Worktrees list with branch, location, state, diagnostics, sessions and a copy action for the recovery information.
- [ ] Check cross-folder parent/child navigation. Run the targeted tests and UI checks, and commit as `Show the workspace of a session and the managed worktrees`.

### Task 9 — Documentation and manual acceptance

Needs a person and a signed-in Copilot for the manual steps.

**Files** Update electron/README.md and the root README.md.

- [ ] Update both READMEs with the three modes and their defaults, Superpowers startup and finish behavior, prompt limitations, checkout locations per platform (the macOS path contains a space, `core.longpaths` applies to Relay's own call only), hooks being off during creation, and the spec's manual recovery procedure including submodules. Replace the blanket no-isolation wording (README.md:93, electron/README.md:373). Commit as `Document session workspaces`.
- [ ] Run `npm test` and the full UI check run. Require zero new failures and document any baseline differences.
- [ ] Run `npm run app` from the project root and select a disposable repository in the dialog. Approve two isolated children, edit and stage the same file differently, compare Changes, restart, fork one child and delete the fork. Verify both original edits and the parent survive. Give one child an absolute path in the parent's checkout and verify that it edits its own copy. Leave a rebase conflict in one and reopen it. Check refusal, a missing checkout and a shared non-Git folder. Verify packaged builds include all new modules on supported platforms before release.
- [ ] In a disposable repository with Copilot Superpowers enabled, record `git worktree list --porcelain` and branch refs before approval, after Step 0, after a Setup edit and resume, and after finishing with Keep as-is. Expect one added checkout and branch for one Isolated session throughout, with unchanged parent edits. Verify Step 0 from a nested directory. For Shared expect zero additions. For Auto verify Relay performs no add and sends no isolation directive. Repeat without Superpowers, checking the same workspace counts and preservation without skill steps. Record plugin version, observed commands and any deviation separately from automated tests. Never use a real project for destructive cleanup tests.
- [ ] On Windows and macOS check canonical paths (8.3 names, case, junctions), a repository with long paths, a killed creation, and an LFS repository. List what was not run.
- [ ] Write every deferred finding and open manual check to `docs/superpowers/backlog/<date>-git-worktrees-deferred.md` and commit it on the feature branch.
