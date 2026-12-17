# Build info (version, commit and build date in Settings → About)

Findings of the final review of `feat/build-info` that are not fixed. Spec:
`docs/superpowers/specs/2026-12-17-build-info-design.md`, plan: `docs/superpowers/plans/2026-12-17-build-info.md`.

Fixed on the branch (final review): a release build is no longer stamped `-dirty` by the workflow's own
`npm version` (the build script leaves `package.json` / `package-lock.json` out of the dirty check, `gitInfo`'s
`ignore`); run from source ignores a `build-info.json` left by a local `npm run dist` (`loadBuildInfo`'s `packaged`,
from `app.isPackaged`).

## A. Worth doing first

- **Manual check of a packaged build** (Windows and Linux; not built or run in review): Settings → About shows the
  tag's version, the commit without `-dirty`, and the build time; `build-info.json` is read from inside `app.asar`
  (Electron's `fs` reads there; reasoned, not run); no console window flashes on Windows. The first release after the
  merge is the check: compare the card with the tag's commit.
- **Windows CI and `core.autocrlf`**: could line-ending conversion make the checkout look dirty there? Not verifiable
  here; the first Windows release answers it.

## B. Window and wording

- A packaged app whose `build-info.json` is missing or invalid shows `X (dev)` / `unknown` / `run from source`. No
  crash, but `(dev)` on an installed build misleads. Proposal: `dev: !packaged` in `loadBuildInfo`'s fallback
  (`electron/build-info.mjs`, `loadBuildInfo`), and a wording such as "build info missing" for the date.

## C. Small behaviour

- `date: ""` (and `commit: ""`) in the file pass validation (`electron/build-info.mjs`, `loadBuildInfo`, the
  `isStrOrNull` check); the card then shows `run from source` with `dev: false` (or `unknown`). Only a hand-edited
  file can hold them.
- A source zip unpacked inside another git repository: run from source, `gitInfo` reports the outer repository's
  HEAD. Guard: compare `git rev-parse --show-toplevel` with the app's repository. Low value.
- Run from source, main spawns git twice, synchronously, when it loads (`electron/main.mjs`, `const buildInfo`):
  tens of milliseconds, dev only.

## D. Tests and housekeeping

- No test for a file whose `dirty` is missing or not a boolean (coerced by `!!` in `makeBuildInfo`, which is fine).
- The `settings-about` check was written after the code; its RED was shown by removing the `renderAbout()` call.
