# Build info: version, commit and build date in Settings

Design (small change), approved by the owner 2026-12-17.

## Intent

The app shows no version, commit or build date anywhere in its window. The version is only in `main.log`'s start
line (`main.mjs` ~2891) and, on macOS, in the default About box; there is no commit and no build date at all. The
owner wants to see in Settings exactly what is installed.

## Goals

1. **A build-info file written at build time.** A new script `electron/scripts/build-info.mjs`, run from `predist`
   (after `copy-relay`), writes `electron/build-info.json`: `{ version, commit, date }`. `version` is
   `electron/package.json`'s (in CI the release workflow has already set it from the tag, `desktop.yml` ~59);
   `commit` is the full SHA from `git rev-parse HEAD`, with `dirty: true` added when `git status --porcelain` is not
   empty; `date` is the build time as an ISO-8601 UTC string. The file is listed in `build.files` (packaged) and in
   `.gitignore`. If git is not available the script still writes the file with `commit: null`.
2. **Main reads it.** At start main reads `build-info.json` next to `main.mjs`. Without it (run from source) main
   builds the same shape itself: `version` from `app.getVersion()`, `dev: true`, `commit` from `git rev-parse HEAD`
   in the app folder (plus `dirty`), `date: null`; any git failure gives `commit: null`. The result is computed once.
   The start line in `main.log` adds the short commit (with `-dirty`) and the build date or `run from source`.
   An IPC handler `app:build-info` returns it; preload exposes `api.buildInfo()`.
3. **Settings shows it.** A new card `About` at the end of the Settings grid (`index.html` `.set-grid`):
   - `Version` — e.g. `0.48.0`; from source `0.1.0 (dev)`.
   - `Commit` — the short SHA (7 characters), `-dirty` appended when dirty; a click copies the full SHA (the app's
     existing copy-with-toast pattern, as the session-ID copy). `unknown` when null (not clickable).
   - `Built` — the date in local time `YYYY-MM-DD HH:MM`, the UTC ISO string in its title; `run from source` when null.
4. **Tests.** Unit tests for the pure parts (formatting the card's values, and the shape the script / fallback
   produce from given inputs); a UI check that opens Settings and reads the `About` card.

## Non-goals

- No About window or menu item; no auto-update or "newer version" check; no build number counter (the commit and
  date identify the build).
- macOS's default About box is left as it is.

## Constraints

- No new dependencies. The generator must run on the CI runners (Linux, Windows) with Node 22.
- `settings-page` ui-check already fails on main ("the sections, in order"); the new card must not make it worse —
  update its expected order if it lists the cards.

## Approaches

1. **Build-time file from `predist` (picked).** Works for packaged builds and from source (fallback), no CI changes
   beyond what `npm run dist` already runs.
2. Read git at run time only — rejected: a packaged app has no `.git`.
3. electron-builder `extraMetadata` from CI — rejected: needs workflow changes and does not cover running from source.

## Left to the builder

- Where the pure formatting lives (a small renderer module or `ui-state.js`), names, the card's exact markup within
  the existing `.set-card` style.
