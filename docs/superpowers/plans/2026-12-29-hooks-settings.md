# Hooks Settings Section Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Settings section "Hooks" that writes Copilot hook files: per event a script or a prompt, inline or from a file, for all repositories or one.

**Architecture:** A pure module turns the app's hook fields into Copilot hook items and back (`hook-file.mjs`); a store does the file I/O for one scope (`hook-store.mjs`); a small queue reloads open sessions when they are idle (`hook-reload.mjs`). `main.mjs` wires them to IPC, and `renderer/hooks-settings.js` draws the section the way `schedules.js` does.

**Tech Stack:** Electron main (ESM), classic renderer scripts, `node:test`, `@microsoft/copilot-sdk` 2.0.1, bash/awk and PowerShell for the prompt helpers.

**Spec:** `docs/superpowers/specs/2026-12-29-hooks-settings-design.md`

## Global Constraints

- The app writes only `$COPILOT_HOME/hooks/copilot-relay.json`, `<git root>/.github/hooks/copilot-relay.json` the `copilot-relay/` folder beside each, and the keeper's markers in `$COPILOT_HOME/copilot-relay/pings/`. Never another hook file, never `settings.json`.
- No new npm dependency. Helpers use no Node, Python or `jq`.
- Every new main-process module goes into `electron/package.json` `build.files` in the task that imports it (`packaging.test.mjs`).
- Default timeout 30 s, allowed 1 to 600, whole numbers.
- Interface text is English. Comments follow the density of the neighbouring files.
- Work on branch `feat/hooks-settings`. The spec and this plan are its first commit.
- Tests must not touch the real `~/.copilot`: use a temporary `COPILOT_HOME`.
- Unit tests, from the repo root: `node --test electron/test/<file>`; all: `npm test`.
- Commit messages end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>` (or the implementing model's own line).

## Review Focus

1. A path with a space or an apostrophe (`/home/x/it's mine/a.sh`): the hook runs. (Task 1)
2. A prompt file with a BOM, CRLF, quotes and Polish letters: the model gets the same text, the JSON is valid. (Task 2)
3. A hook file edited by hand or by a git merge while the form is open: nothing is overwritten. (Task 3)
4. A prompt sent right after Save, before the reload answered: the turn uses the new hooks, and a hanging reload does not block it for more than 5 s. (Task 4)
5. A repository deleted or moved after it was listed: the section says so; it does not create the folder again. (Task 3)

---

### Task 1: The hook file model

**Files:**
- Create: `electron/hook-file.mjs`
- Test: `electron/test/hook-file.test.mjs`

**Interfaces:**
- Produces:
  - `EVENTS`: array of `{ event, prompt: "context" | "start" | "block" | null, matcher: boolean, note: string }`
  - `validateHook(input, { scope, platform }) → HookFields`, throws `Error` with the text for the form
  - `toItem(fields) → object` (the Copilot hook item with `_relay`)
  - `parseFile(text) → { hooks: HookView[], foreign: [{ event, item }], data }`, throws on malformed JSON or shape
  - `putHook(data, fields) → data`, `dropHook(data, id) → data`, `switchHook(data, id, on) → data`, `isEmpty(data) → boolean`; all pure
  - `HookFields = { id, event, name, kind: "script"|"prompt", source: "inline"|"file", bash, powershell, text, file, matcher, timeoutSec, enabled }`; `HookView` is the same without `text` for an inline prompt (the store adds it)
  - `runsOn(fields, platform) → boolean`

Event table (exact):

| event | prompt | matcher |
|---|---|---|
| sessionStart | start | no |
| userPromptSubmitted | context | no |
| preToolUse | context | yes |
| postToolUse | context | yes |
| postToolUseFailure | context | no |
| agentStop | block | no |
| subagentStart | context | yes |
| subagentStop | block | no |
| notification | context | yes |
| permissionRequest | null | yes |
| userPromptTransformed | null | no |
| preCompact | null | yes |
| errorOccurred | null | no |
| sessionEnd | null | no |

`note` is one line on when the event runs and what its output can do. These must be in it: `preToolUse` "A script that fails or is missing blocks the tool call."; the three tool events "Models may ignore instructions given here."; `userPromptSubmitted` and `agentStop` "Runs in subagents too."; `sessionStart` "No effect on sessions already started."

Commands (`q` = the path in single quotes, escaped per shell: bash `'\''`, PowerShell `''`; bash paths use `/`):

| kind | bash | powershell |
|---|---|---|
| script inline | the text | the text |
| script file `.sh` | `bash q` | absent |
| script file `.ps1` | absent | `& q` |
| script file, other | `q` | `& q` |
| prompt | `bash "$COPILOT_HOOK_DIR/copilot-relay/prompt.sh" <mode> <file>` | the one-liner of Task 2 |

`<file>` of an inline prompt is `"$COPILOT_HOOK_DIR/copilot-relay/<id>.md"`, of a prompt file `q`. A path relative to the repository is written with `./` in front.

Skip guard: a **script** item (inline or file) on `userPromptSubmitted`, `userPromptTransformed`, `agentStop` or `notification` gets `SKIP_BASH` in front of its `bash` and `SKIP_POWERSHELL` in front of its `powershell`; `parseFile` cuts it off again, up to and including the line `# --- the hook ---`. Other events get no guard. `SKIP_BASH`, exactly (run live):

```sh
# Written by Copilot Sessions: this hook is skipped in the cache keeper's turns.
for ping in "${COPILOT_HOME:-$HOME/.copilot}"/copilot-relay/pings/*; do
  [ -e "$ping" ] || continue
  [ -n "${relay_input+x}" ] || relay_input=$(cat)
  case "$relay_input" in *'"sessionId":"'"${ping##*/}"'"'*|*'"sessionId": "'"${ping##*/}"'"'*) exit 0;; esac
done
[ -z "${relay_input+x}" ] || exec 0<<<"$relay_input"
unset ping relay_input
# --- the hook ---
```

`SKIP_POWERSHELL` does the same in Windows PowerShell 5.1 and ends with the same last line: without a marker it does not touch stdin; with one it reads stdin as UTF-8, exits 0 on a match, and otherwise hands the text back with `[Console]::SetIn([IO.StringReader]::new($text))`. `EVENTS` entries of these four events have `skipInPing: true`. Both constants are exported.

- [ ] **Step 1: Write the failing tests**

```js
test("a prompt is offered only where the output allows it", () => {
  assert.deepEqual(EVENTS.filter((e) => !e.prompt).map((e) => e.event).sort(),
    ["errorOccurred", "permissionRequest", "preCompact", "sessionEnd", "userPromptTransformed"]);
  assert.throws(() => validateHook({ ...prompt, event: "sessionEnd" }, user), /prompt/i);
});
test("file scripts: the shell follows the extension, quotes survive", () => {
  const item = (file) => toItem({ ...script, source: "file", file });
  assert.equal(item("/x/it's mine/a.sh").bash, `bash '/x/it'\\''s mine/a.sh'`);
  assert.equal("powershell" in item("/x/a.sh"), false);
  assert.equal(item("C:\\it's\\a.ps1").powershell, `& 'C:\\it''s\\a.ps1'`);
  assert.equal("bash" in item("/x/a.ps1"), false);
  assert.equal(item("/x/tool").bash, "'/x/tool'");
});
test("the skip guard: only on the four events, and invisible to the form", () => {
  const four = ["agentStop", "notification", "userPromptSubmitted", "userPromptTransformed"];
  assert.deepEqual(EVENTS.filter((e) => e.skipInPing).map((e) => e.event).sort(), four);
  for (const { event, skipInPing } of EVENTS) assert.equal(toItem({ ...script, event }).bash.startsWith(SKIP_BASH), Boolean(skipInPing));
  const data = putHook({ version: 1, hooks: {} }, { ...script, event: "agentStop", bash: "cat\nexit 3" });
  assert.equal(parseFile(JSON.stringify(data)).hooks[0].bash, "cat\nexit 3");
});
test("the skip guard in bash: skipped for the marked session, stdin and exit code kept for others", () => {
  // COPILOT_HOME = a temp folder; runs toItem(...).bash of "cat; exit 3" through bash -c
  assert.deepEqual(runGuarded('{"sessionId":"s1"}'), [3, '{"sessionId":"s1"}']); // no marker
  mark("s1");
  assert.deepEqual(runGuarded('{"sessionId":"s1"}'), [0, ""]);
  assert.deepEqual(runGuarded('{"sessionId":"s2","q":"ż"}').map((x) => String(x).trim()), ["3", '{"sessionId":"s2","q":"ż"}']);
});
test("validation", () => {
  const bad = (over, re, scope = user) => assert.throws(() => validateHook({ ...script, ...over }, scope), re);
  bad({ name: " " }, /name/i);
  bad({ bash: "", powershell: "" }, /script/i);
  bad({ event: "preToolUse", matcher: "(" }, /matcher/i);
  for (const timeoutSec of [0, 601, 1.5, "x"]) bad({ timeoutSec }, /1 to 600/);
  bad({ source: "file", file: "scripts/a.sh" }, /absolute/i);
  validateHook({ ...script, source: "file", file: "./scripts/a.sh" }, repo); // allowed in a repository
});
test("switching off moves the item out of `hooks` and back, in place of nothing else", () => {
  const data = putHook(putHook({ version: 1, hooks: {} }, a), b);
  const off = switchHook(data, a.id, false);
  assert.equal(JSON.stringify(off.hooks).includes(a.id), false);
  assert.equal(off._relay.disabled[0].event, a.event);
  assert.deepEqual(parseFile(JSON.stringify(off)).hooks.find((h) => h.id === a.id).enabled, false);
  assert.deepEqual(parseFile(JSON.stringify(switchHook(off, a.id, true))).hooks.length, 2);
});
test("items without _relay and unknown top-level keys are kept", () => {
  const text = JSON.stringify({ version: 1, x: 1, hooks: { agentStop: [{ type: "command", bash: "echo" }] } });
  const p = parseFile(text);
  assert.equal(p.foreign.length, 1);
  const out = dropHook(putHook(p.data, a), a.id);
  assert.deepEqual(out, JSON.parse(text));
  assert.equal(isEmpty(out), false);
});
test("runsOn: only a powershell-only hook outside Windows cannot run", () => {
  assert.equal(runsOn({ ...script, bash: "", powershell: "x" }, "linux"), false);
  assert.equal(runsOn({ ...script, bash: "x", powershell: "" }, "win32"), true);
});
```

The same bash test runs for `SKIP_POWERSHELL` through `powershell` or `pwsh`, skipped without one, with a script that reads `[Console]::In`. `script` (event `preToolUse`), `prompt`, `a`, `b` are full `HookFields` constants, `user = { scope: "user", platform: "linux" }`, `repo = { scope: "repo", platform: "linux" }`. Add: `parseFile("{")` and `parseFile('{"hooks":[]}')` throw; editing a hook's event through `putHook` leaves one item.

- [ ] **Step 2:** Run `node --test electron/test/hook-file.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement `electron/hook-file.mjs`. `_relay` holds `{ id, name, kind, source, file }`; everything else is read back from the item itself. An empty `matcher` is not written.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(desktop): the model of the app's Copilot hook file`.

### Task 2: The prompt helpers

**Files:**
- Create: `electron/hook-prompt.mjs`
- Test: `electron/test/hook-prompt.test.mjs`
- Modify: `electron/hook-file.mjs` (prompt items use `promptPowershell`)

**Interfaces:**
- Produces: `PROMPT_SH: string` (the content of `prompt.sh`), `promptPowershell(mode, fileExpr) → string` (one line; `fileExpr` is a PowerShell expression for the path)

`PROMPT_SH` is exactly this script, run on Linux in all three modes (`context`, `block` and the keeper's marker in live sessions, `start` from a shell):

```bash
#!/usr/bin/env bash
# Written by Copilot Sessions (Settings > Hooks). Usage: prompt.sh context|start|block <text file>
input=$(cat)
# a turn of the cache keeper: no prompt goes into it
for ping in "${COPILOT_HOME:-$HOME/.copilot}"/copilot-relay/pings/*; do
  [ -e "$ping" ] || continue
  case "$input" in *'"sessionId":"'"${ping##*/}"'"'*|*'"sessionId": "'"${ping##*/}"'"'*) exit 0;; esac
done
case "$1" in
  start) case "$input" in *'"source":"resume"'*|*'"source": "resume"'*) exit 0;; esac;;
  block) case "$input" in *'"stopHookActive":true'*|*'"stopHookActive": true'*|*'"stop_hook_active":true'*|*'"stop_hook_active": true'*) exit 0;; esac;;
esac
[ -r "$2" ] || { echo "prompt file not readable: $2" >&2; exit 0; }
text=$(LC_ALL=C awk 'BEGIN { ORS = ""; for (i = 1; i < 32; i++) c[sprintf("%c", i)] = sprintf("\\u%04x", i) }
{ if (NR == 1) sub(/^\357\273\277/, ""); else print "\\n"
  n = length($0)
  for (i = 1; i <= n; i++) { ch = substr($0, i, 1); if (ch == "\\" || ch == "\"") print "\\" ch; else if (ch in c) print c[ch]; else print ch } }' "$2")
[ -n "$text" ] || exit 0
if [ "$1" = block ]; then printf '{"decision":"block","reason":"%s"}' "$text"; else printf '{"additionalContext":"%s"}' "$text"; fi
```

A missing prompt file exits 0 on purpose: a prompt is no guard, so on `preToolUse` it must not block tools.

`promptPowershell` does the same for Windows PowerShell 5.1: sets `[Console]::OutputEncoding` to UTF-8 without BOM, reads stdin as UTF-8 through `[Console]::OpenStandardInput()`, `ConvertFrom-Json`, stops silently when `copilot-relay/pings/<sessionId>` exists under `$env:COPILOT_HOME` (default `$HOME/.copilot`), for `start` with `source -eq 'resume'` and for `block` with `stopHookActive` or `stop_hook_active`, reads the file with `[IO.File]::ReadAllText` (drops a BOM), cuts trailing newlines, prints `ConvertTo-Json -Compress`. A missing file: a line on stderr, exit 0. For an inline prompt `fileExpr` is `(Join-Path $env:COPILOT_HOOK_DIR 'copilot-relay/<id>.md')`.

- [ ] **Step 1: Write the failing tests.** Helper `run(mode, stdin, file)` writes `PROMPT_SH` to a temp folder and runs `bash prompt.sh`; skip the bash tests when there is no `bash`.

```js
const TEXT = 'Zażółć "gęślą" \\ %s $HOME `x`\r\n\ttab 🙂';
test("context: BOM dropped, the rest unchanged", () => {
  writeFileSync(file, "\ufeff" + TEXT + "\n");
  assert.deepEqual(JSON.parse(run("context", "{}", file).stdout), { additionalContext: TEXT });
});
test("start: silent on resume, not fooled by the prompt's text", () => {
  assert.equal(run("start", '{"source":"resume"}', file).stdout, "");
  assert.notEqual(run("start", JSON.stringify({ initialPrompt: '"source":"resume"', source: "new" }), file).stdout, "");
});
test("block: once per stop", () => {
  assert.equal(JSON.parse(run("block", '{"stop_hook_active":false}', file).stdout).decision, "block");
  for (const k of ["stopHookActive", "stop_hook_active"]) assert.equal(run("block", `{"${k}":true}`, file).stdout, "");
});
test("silent in a keeper turn of this session only", () => { // COPILOT_HOME = a temp folder
  writeFileSync(path.join(home, "copilot-relay/pings/s1"), "");
  for (const mode of ["context", "start", "block"]) assert.equal(run(mode, '{"sessionId":"s1"}', file).stdout, "");
  assert.notEqual(run("context", '{"sessionId":"s2"}', file).stdout, "");
});
test("a missing or empty file: no output, exit 0", () => {
  const r = run("context", "{}", "/nope");
  assert.deepEqual([r.status, r.stdout], [0, ""]);
});
```

The same five tests for `promptPowershell` through `powershell` or `pwsh`, skipped when neither exists (it does on the Windows CI job).

- [ ] **Step 2:** Run `node --test electron/test/hook-prompt.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement; wire into `toItem`.
- [ ] **Step 4:** Run both hook test files. Expected: PASS, PowerShell tests skipped on Linux without `pwsh`.
- [ ] **Step 5:** Commit `feat(desktop): prompt helpers for Copilot hooks`.

### Task 3: The hook store

**Files:**
- Create: `electron/hook-store.mjs`
- Test: `electron/test/hook-store.test.mjs`

**Interfaces:**
- Consumes: Task 1's functions, `PROMPT_SH`
- Produces: `createHookStore({ copilotHome: () => string, home: string, platform })` with
  - `list(root: string | null) → { file, rev, error, hooks, foreign }` (`null` = all repositories; `hooks` with an inline prompt's `text`, plus `missing: boolean` for a file that is gone and `runsHere: boolean`)
  - `save(root, input, rev) → id` (no `input.id`: a new one, `randomUUID()`), `remove(root, id, rev)`, `setEnabled(root, id, on, rev)`

Rules:
- `rev` = sha256 over the JSON text and the inline prompts' texts, `""` when there is no file. A different `rev` on a write throws `"The hook file changed on disk. The list was read again."` with `code: "HOOKS_CHANGED"`.
- `save` expands `~/`; in a repository it turns a path inside the root into a relative one (`isInside` of `paths.mjs`); then the file must exist.
- Order of a write: the `.md` and `prompt.sh` first, then the JSON through a temp file and a rename, then unused `.md` files of removed hooks. So Copilot never reads a JSON that names a missing file.
- A missing `root` folder throws `"The folder is gone: <root>"`; only `.github/hooks` below an existing root is created.
- When `isEmpty` after a removal: delete the JSON, `prompt.sh` and the `copilot-relay` folder if nothing else is in it.
- `prompt.sh` is rewritten when its content differs from `PROMPT_SH`.

- [ ] **Step 1: Write the failing tests** in a temp folder: save then list gives the same fields; an inline prompt's text is in `<id>.md` and not in the JSON; an outdated `rev` rejects and the file's bytes are unchanged, also when only the `.md` changed; a malformed JSON gives `error` and every write throws without changing it; `~/a.sh` is stored expanded; a file inside the root is stored as `scripts/a.sh` with the command `bash './scripts/a.sh'`; a file outside the root is stored absolute; a deleted file gives `missing: true`; a deleted root throws and is not created; removing the last hook leaves no `copilot-relay.json` and no `copilot-relay/`, while another file in `hooks/` stays.
- [ ] **Step 2:** Run `node --test electron/test/hook-store.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(desktop): store for the app's Copilot hooks`.

### Task 4: Reload of open sessions

**Files:**
- Create: `electron/hook-reload.mjs`
- Modify: `electron/backend/sdk-backend.mjs` (beside `reloadMcp`, ~2154)
- Test: `electron/test/hook-reload.test.mjs`, `electron/test/sdk-backend.test.mjs`

**Interfaces:**
- Produces:
  - `handle.reloadHooks(): Promise<void>` → `session.rpc.plugins.reload({ reloadHooks: true, reloadMcp: false, reloadCustomAgents: false, reloadExtensions: false })`, with `#gone` and `#lostIf` treated as in `reloadMcp`
  - `createHookReloader({ sessions: () => [{ id, root }], idle: (id) => boolean, reload: (id) => Promise<void>, onFailed: (id, error) => void, waitMs = 5000 })` with `changed(root | null)`, `sessionIdle(id)`, `settled(id): Promise<void>`, `closed(id)`

The exact call above was run live: 44 ms, and the next turn used the new hook.

- [ ] **Step 1: Write the failing tests:** `changed(null)` reloads every idle session; `changed("/r")` only those with root `/r`; a busy session is reloaded once by `sessionIdle` after three changes; a change during a running reload makes one more; `settled` waits for a running reload and gives up after `waitMs`; `closed` forgets the session; a rejected reload calls `onFailed` once and is not retried until the next change. In `sdk-backend.test.mjs`: `reloadHooks` sends `plugins.reload` with exactly the four fields.
- [ ] **Step 2:** Run both files. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run both. Expected: PASS.
- [ ] **Step 5:** Commit `feat(desktop): reload hooks in open sessions`.

### Task 5: Main process wiring and the cache keeper

**Files:**
- Create: `electron/keeper-marker.mjs`
- Modify: `electron/main.mjs`, `electron/preload.cjs`, `electron/package.json` (`build.files`: `hook-file.mjs`, `hook-prompt.mjs`, `hook-store.mjs`, `hook-reload.mjs`, `keeper-marker.mjs`)
- Test: `electron/test/main-hooks.test.mjs` (in the way of `main-credit-limit.test.mjs`)

**Interfaces:**
- Consumes: Tasks 1, 3 and 4
- Produces: `createKeeperMarker({ copilotHome: () => string })` with `set(sessionId)`, `clear(sessionId)`, `clearAll()`; none of them throws, a failure is logged with `console.warn`
- Produces, in `preload.cjs`:
  - `hooksScopes() → string[]` (git roots of `knownFolders`, by `createGit(runProgram).where`, unique, sorted; folders without one are left out)
  - `hooksList(root) → { file, rev, error, hooks, foreign, events: EVENTS }`
  - `hooksOthers(root) → { hooks: [{ event, origin, source, enabled }], warnings, errors, failed: string | null }`
  - `hooksSave(root, input, rev) → id`, `hooksDelete(root, id, rev)`, `hooksSetEnabled(root, id, on, rev)`
  - `pickFile(title, defaultPath) → string | null`
  - `onHooksReloadFailed` (channel `hooks:reloadFailed`, `{ sessionId, message }`)

Decisions:
- Every `root` from the window is `null` or a member of the last `hooks:scopes` answer; anything else throws `"Unknown repository."`.
- `hooks:others` runs `client.rpc.hooks.discover(root ? { projectPaths: [root] } : {})` through `runtime.withClient({ command, deadlineMs: 10_000 }, …)`, as `usage.mjs:358` does, and leaves out rows whose `definitionFileUri` is the scope's own file. An error becomes `failed`; the call does not reject.
- Each open entry gets `entry.gitRoot`, resolved after `open.set` (main.mjs:641) without delaying the open.
- `idle(id)` = `!turnRunning(entry) && entry.handle.runningAgents.length === 0`. `sessionIdle(id)` is called from `reportActivity` when `working` becomes false. `sessions:prompt` awaits `settled(id)` after `keeper.whenIdle`. Closing calls `closed(id)`.
- After every successful write: `reloader.changed(root)`.
- Keeper: its rules do not change. `keeperRun` calls `set(sessionId)` before the ping or compaction is sent and `clear(sessionId)` first in its `finally`. `clearAll()` runs at start, after the single-instance lock is held.

- [ ] **Step 1: Write the failing tests:** an unknown root is refused; a save reaches an idle open session as one `plugins.reload`; during a running turn there is none until the turn ends; a session of another repository gets none; `hooksOthers` leaves out the app's own file and returns `failed` for "method not found"; with an enabled `agentStop` prompt the keeper still pings; the marker exists while the ping runs and is gone after it succeeded, failed or was stopped; a marker left over is gone after a start; when the marker cannot be written the ping is sent all the same.
- [ ] **Step 2:** Run `node --test electron/test/main-hooks.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it and `electron/test/packaging.test.mjs`, `cache-keeper-runner.test.mjs`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(desktop): wire Copilot hooks into the main process`.

### Task 6: The Hooks section

**Files:**
- Create: `electron/renderer/hooks-settings.js` (sets `globalThis.HooksSettings`, `{ show, hide, isOpen }`, pure helpers exported for tests)
- Modify: `electron/renderer/index.html` (tab `tab-sec-hooks` and section `sec-hooks` after Prompts; the script after `schedules.js`), `renderer/app.js:6357`, `renderer/settings-page.js`, `renderer/style.css`
- Test: `electron/test/hooks-settings.test.mjs`, `scripts/ui-check/checks.mjs` (check `hooks-section`)

**Interfaces:**
- Consumes: Task 5's `window.api` calls
- Produces: `formFromHook(hook | null, platform)`, `payloadFromForm(form)`, `groupByEvent(hooks, events)`, `formWarnings(form, { root, events, platform }) → string[]`

Decisions:
- `settings-page.js`: ⚙ reopens the last section, Hooks included. Only a section whose hook object has `ownButton: true` (Schedules) is not remembered.
- List and form follow `schedules.js`: list rows with a checkbox, Edit and Delete with the confirmation in the row; an open form keeps its text when the section or window closes; renders that lost the race are dropped; focus stays in the section.
- The list renders before `hooksOthers` answers; "Other hooks (read-only)" fills in afterwards. It lists `foreign` items too.
- Kind "Prompt" is not in the form for an event with `prompt: null`; changing the event to one switches the kind to script. The matcher field shows only for `matcher: true`. The current system's script field comes first.
- `HOOKS_CHANGED`: the form stays with its text, the list and `rev` are read again, the message is shown; a second Save writes.
- Warnings (exact): `"This script has only PowerShell. In a repository it blocks the tools of people on Linux and macOS."` (preToolUse, repo scope, no bash); `"This file is outside the repository. Others will not have it."` (repo scope).
- Below the repository scope: `"These files are meant to be committed. The app does not commit them."` Below the list: `"Open sessions take changes when they are idle. Sessions in the relay's web page take them when they start again."` After a failed reload: `"Not applied to an open session: it applies to new sessions."`

- [ ] **Step 1: Write the failing unit tests** for the four helpers: a round trip form → payload for each kind and source; no prompt for a script-only event; the two warnings appear and do not appear.
- [ ] **Step 2:** Run `node --test electron/test/hooks-settings.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the section.
- [ ] **Step 4:** Write the UI check `hooks-section`, mode `off`, with the check's own temporary `COPILOT_HOME`: open the section; add an inline `agentStop` prompt; its row shows and the file holds the item; event `sessionEnd` offers no prompt; edit the name; switch off and see `_relay.disabled`; delete with the confirmation and see the file gone; a typed form survives a close.
- [ ] **Step 5:** Run the unit test, `settings-page.test.mjs`, then `node scripts/ui-check/run.mjs hooks-section schedules-page settings-page`. Expected: PASS (`settings-page` was failing on main before; compare with main).
- [ ] **Step 6:** Commit `feat(desktop): Hooks section in Settings`.

### Task 7: Docs, live check, backlog

**Files:**
- Modify: `electron/README.md` (section `## Hooks` after `## Schedules`)
- Create: `docs/superpowers/backlog/2026-12-29-hooks-settings-deferred.md`

- [ ] **Step 1:** README: scopes and file locations, the event table with what a prompt does, the `preToolUse` blocking rule, the reload of open sessions, which hooks are skipped in the cache keeper's turns and which are not, and how a hook defined elsewhere can check the marker, the terminal and committing.
- [ ] **Step 2:** Live check on Linux with a temporary `COPILOT_HOME` and a cheap model: from the section, an inline prompt on `sessionStart` in a new session, and an `agentStop` prompt from a file plus a `preToolUse` script that denies one command in a session already open. Expected: all three take effect, and after deleting them none does. Then with the `agentStop` prompt on and the cache keeper's short test times: a ping gets one dot, the hook adds nothing, and the next ping follows; an `agentStop` script is skipped as well; the compaction before expiry succeeds with a `preCompact` script on.
- [ ] **Step 3:** Backlog in the CLAUDE.md layout (A to D). At least: A. repository hooks run in folders that are not trusted (the probe's finding, with a proposal: load them deferred through `deferRepoHooks` and `sessions.loadDeferredRepoHooks` after a question to the user, to be verified); C. marks in the chat when a hook ran; D. Windows, macOS and corp PC not run, and every review finding not fixed. State that the same live check on Windows with PowerShell, the keeper part included, is required before the release.
- [ ] **Step 4:** `npm test`, then the whole UI check in parallel parts. Expected: no failure that main does not have.
- [ ] **Step 5:** Commit `docs(desktop): Copilot hooks, deferred findings`.

The final whole-branch review and the task reviews use the models set in CLAUDE.md.
