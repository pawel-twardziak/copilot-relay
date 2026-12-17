# Build Info Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Settings shows the app's version, commit and build date, from a `build-info.json` written at build time
(or computed from git when run from source).

**Architecture:** A main-side ESM module `electron/build-info.mjs` holds the pure logic (git info, the info object,
loading with a from-source fallback); a script `electron/scripts/build-info.mjs` run from `predist` writes
`electron/build-info.json`; main loads it once, logs it, and serves it over IPC `app:build-info`; the renderer formats
it (`UiState.buildInfoView`) into a new `About` card on the Settings page.

**Tech Stack:** Electron (main ESM, renderer classic scripts), `node:test` (`npm test`), the UI check
(`node scripts/ui-check/run.mjs <name>`).

**Spec:** `docs/superpowers/specs/2026-12-17-build-info-design.md`

## Global Constraints

- Info shape: `{ version: string, commit: string | null, dirty: boolean, date: string | null, dev: boolean }`;
  `commit` is the full SHA; `date` an ISO-8601 UTC string (`new Date().toISOString()`); `dev` true only for the
  from-source fallback (no `build-info.json`).
- Display copy: Version `0.48.0`, from source `0.1.0 (dev)`; Commit = first 7 characters + `-dirty` when dirty,
  `unknown` when null; Built = local `YYYY-MM-DD HH:MM` with the ISO string as its title, `run from source` when null.
  Card title `About`. Copy toast text: `Commit copied`.
- No new dependencies; Node 22; the script must work on Linux and Windows CI runners (use `execFileSync("git", …)`,
  no shell).
- Worktree `.claude/worktrees/feat+build-info`, branch `feat/build-info`; stage files by name; commit messages end
  with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- git missing or the folder not a repo (packaged app, source zip): no crash, `commit: null`, card shows `unknown`
  (Task 1 test `gitInfo returns null commit when git fails`).
- A malformed or partial `build-info.json` (missing fields, not JSON): falls back to the from-source shape instead of
  showing `undefined` (Task 1 test `loadBuildInfo falls back on a bad file`).
- An unparsable date string in the file: Built shows the raw string, never `Invalid Date` (Task 2 test
  `buildInfoView keeps an unparsable date as text`).
- The Commit cell when `commit` is null must not be clickable (no copy of `null`) (Task 2 check step).
- `build-info.json` must not be committed by accident (`.gitignore`, Task 1 step).

---

### Task 0: Workspace

- [ ] **Step 1:** In the worktree, `ln -s ../../../node_modules node_modules` and, inside `electron/`,
  `ln -s ../../../../electron/node_modules node_modules`; add `node_modules` to
  `$(git rev-parse --git-common-dir)/info/exclude` if absent. `npm --prefix electron run copy-relay`.
- [ ] **Step 2:** `npm test` → all pass (note the count).

### Task 1: Build info — generator, loader, IPC

**Files:**
- Create: `electron/build-info.mjs`, `electron/scripts/build-info.mjs`, `electron/test/build-info.test.mjs`
- Modify: `electron/package.json` (`predist`: `npm run copy-relay && node scripts/build-info.mjs`; `build.files` adds
  `build-info.mjs` and `build-info.json`), `.gitignore` (`electron/build-info.json`), `electron/main.mjs` (load once
  near `here` ~51; start log line ~2891; `handle("app:build-info", …)` next to `storage:get` ~2639),
  `electron/preload.cjs` (`buildInfo: () => call("app:build-info")` next to `storage` ~146)

**Interfaces:**
- Produces in `electron/build-info.mjs`:
  - `gitInfo(cwd: string, run = execFileSync) -> { commit: string | null, dirty: boolean }` — `run("git",
    ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })` trimmed;
    dirty = `git status --porcelain` output non-empty; any throw → `{ commit: null, dirty: false }`.
  - `makeBuildInfo({ version, git, date, dev = false }) -> Info`.
  - `loadBuildInfo(dir: string, { version: string, read = fs.readFileSync, git = () => gitInfo(dir) }) -> Info` —
    reads `path.join(dir, "build-info.json")`; valid when `version` is a non-empty string and `commit` is a string or
    null and `date` a string or null; else (missing, unparsable, invalid) the fallback `makeBuildInfo({ version, git:
    git(), date: null, dev: true })`.
  - `shortCommit(info) -> string` (`abc1234`, `abc1234-dirty`, `unknown`) — used by the log line.
- Produces: IPC `app:build-info` → `Info`; preload `api.buildInfo()`.

- [ ] **Step 1: Write the failing tests** (`electron/test/build-info.test.mjs`):
  - `gitInfo reads HEAD and dirty`: a fake `run` returning `"abc1234def\n"` for rev-parse and `" M x\n"` for status
    → `{ commit: "abc1234def", dirty: true }`; empty status → `dirty: false`.
  - `gitInfo returns null commit when git fails`: `run` throws → `{ commit: null, dirty: false }`.
  - `loadBuildInfo uses the file`: `read` returns `{"version":"0.48.0","commit":"abc","dirty":false,"date":"2026-12-17T14:08:00.000Z"}`
    → that object with `dev: false`.
  - `loadBuildInfo falls back on a bad file`: `read` throws ENOENT; returns `"not json"`; returns `{"commit":5}` →
    each gives `{ version: "0.1.0", commit: "abc", dirty: false, date: null, dev: true }` (version passed in, `git`
    stub `() => ({ commit: "abc", dirty: false })`).
  - `shortCommit`: `"abcdef123456"` → `"abcdef1"`; dirty → `"abcdef1-dirty"`; null → `"unknown"`.
- [ ] **Step 2:** `node --test electron/test/build-info.test.mjs` → FAIL (module missing).
- [ ] **Step 3:** Implement `electron/build-info.mjs`. Implement `electron/scripts/build-info.mjs`: reads
  `electron/package.json`'s version, writes `electron/build-info.json` with `makeBuildInfo({ version, git:
  gitInfo(<electron dir>), date: new Date().toISOString() })`, prints one line `build-info: <version> <short> <date>`.
  Wire `package.json`, `.gitignore`, main (`const buildInfo = loadBuildInfo(here, { version: app.getVersion() })`;
  the start log line becomes `Copilot Sessions <version> (<shortCommit>, built <date> | run from source) started (…)`),
  the IPC handler and preload.
- [ ] **Step 4:** `node --test electron/test/build-info.test.mjs` → PASS. `cd electron && node scripts/build-info.mjs`
  → prints the line, `build-info.json` exists, `git status` does not list it; delete the file afterwards. `npm test` →
  PASS.
- [ ] **Step 5:** Commit: `feat(desktop): build info (version, commit, date) written at build time and served to the renderer`.

### Task 2: About card in Settings

**Files:**
- Modify: `electron/renderer/ui-state.js` (`buildInfoView`, export), `electron/renderer/index.html` (a new
  `<section class="set-card">` with `<h3>About</h3>` last in `.set-grid`), `electron/renderer/app.js` (fill it when
  Settings opens, next to `renderStorage` ~5729; commit click copies with `toast("Commit copied", el)` as the
  session-id copy ~3584), `electron/renderer/style.css` if the rows need it
- Test: `electron/test/ui-state.test.mjs`; `scripts/ui-check/checks.mjs` (new check `settings-about`; `settings-page`
  expected section list)

**Interfaces:**
- Consumes: `api.buildInfo() -> Info` (Task 1).
- Produces: `UiState.buildInfoView(info, fmt = (d) => <local YYYY-MM-DD HH:MM>) -> { version: string, commit: string,
  commitFull: string | null, built: string, builtTitle: string }`.

- [ ] **Step 1: Write the failing tests.**
  - `buildInfoView formats a release build`: `{ version: "0.48.0", commit: "abcdef123456", dirty: false, date:
    "2026-12-17T14:08:00.000Z", dev: false }` with `fmt = () => "2026-12-17 15:08"` → `{ version: "0.48.0", commit:
    "abcdef1", commitFull: "abcdef123456", built: "2026-12-17 15:08", builtTitle: "2026-12-17T14:08:00.000Z" }`.
  - `buildInfoView from source`: `{ version: "0.1.0", commit: "abcdef123456", dirty: true, date: null, dev: true }` →
    `version: "0.1.0 (dev)"`, `commit: "abcdef1-dirty"`, `built: "run from source"`, `builtTitle: ""`.
  - `buildInfoView without a commit`: `commit: null` → `commit: "unknown"`, `commitFull: null`.
  - `buildInfoView keeps an unparsable date as text`: `date: "yesterday"` → `built: "yesterday"`, `builtTitle:
    "yesterday"` (the default `fmt` must return the input for an invalid date).
  - Check `settings-about`: open Settings; the last card's `h3` is `About`; its Version / Commit / Built values equal
    `UiState.buildInfoView(await api.buildInfo())`'s; with a commit, a click on the Commit value puts the full SHA on
    the clipboard (read via `navigator.clipboard.readText()` or the app's copy path as other checks do) and shows the
    toast `Commit copied`; stub `api.buildInfo` to return `commit: null` and reopen → `unknown`, not clickable (no
    `role="button"`/pointer, a click copies nothing).
- [ ] **Step 2:** `node --test electron/test/ui-state.test.mjs` and `node scripts/ui-check/run.mjs settings-about` →
  FAIL.
- [ ] **Step 3:** Implement. Rows as label + value like the Files card (`.store-label` + value); the commit value is a
  button-like element only when `commitFull` is set.
- [ ] **Step 4:** Update `settings-page`'s expected section list to the page's actual order plus `About` last (it
  fails on main today on that list; make it pass). Run `node scripts/ui-check/run.mjs settings-about settings-page`
  → `ok`; `npm test` → PASS.
- [ ] **Step 5:** Mention the About card in `electron/README.md` where Settings is described (one sentence). Commit:
  `feat(desktop): About card in Settings with version, commit and build date`.
