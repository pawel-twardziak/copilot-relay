# Panel menu: deferred items

From the final review of `feat/panel-menu` (2026-12-22, head `29ca9ed`): no Critical or Important code finding.
Spec: `docs/superpowers/specs/2026-12-22-panel-menu-design.md`.

## A. Worth doing first

1. **A setting that turns Communication off** (on by default). Asked for by the owner on 2026-12-22 and put off.
   Proposal: a "Communication panel" field in Settings, applied to the open sessions at once. Off: no Communication
   item in the Panel menu, and a session whose slot holds it falls back to Activity when it has an entry. The broker
   keeps its log, so turning it on again shows the whole history. `UiState.slotPanel` and `UiState.panelMenu` already
   take the availability; `updatePanelShown` (`electron/renderer/app.js`) is where the setting comes in.
2. **Group the rest of the header** (put off at the same time). Proposal: one control for the selects (model, effort,
   context), one for usage (context, credits, limit, cache keeper), relay and MCP into `⋯` unless they need attention.

## B. Window and wording

1. The Panel button's accessible name holds the glyph ("Panel: Changes ▾"); a screen reader may read the triangle.
   Fix: an `aria-label` without it, set in `drawPanelMenu`.
2. At 620 px the open menu covers the drawer's ✕ until it closes. A visual call for the owner.

## C. Small behaviour

1. The items are `menuitemradio`, but picking the ticked one unticks it (it hides the panel, as the spec asks). A radio
   group normally keeps one item checked.

## D. Tests and housekeeping

1. `header-panel-menu` (`scripts/ui-check/checks.mjs`), narrow part: the slot is already stored as hidden when the
   window narrows, so the first `Panel ▾` assertion does not tell the drawer from the stored flag (the later
   pick-Activity step does). Fix: narrow the window while the slot is not hidden.
2. Checks that still say "button" for a menu item: the messages and comments of `comms-switch`, `comms-same-tree`,
   `comms-fetch-retry`, the per-session slot check, `changes-browser`, and the "Activity button's hidden" error text.
3. The comment on `panelKind` in the `SessionView` constructor leaves out `"changes"` (older than this branch).
4. `action-card` and `comms-narrow` fail in the UI checks on `main` (`112971d`) with the same messages as here.

## Not verified

- Windows, macOS and the packaged app: not run. Linux under Xvfb only.
- A real Copilot session: the UI checks use the scripted one.
