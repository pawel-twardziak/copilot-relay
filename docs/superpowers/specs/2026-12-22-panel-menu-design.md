# One "Panel" menu for Changes, Activity and Communication

## Why

The session header is crowded. Its three panel buttons take a good part of the row, although the panels share one
slot and at most one of them shows at a time.

## Decisions (owner, 2026-12-22)

- The three buttons become one dropdown button in the header, left of `⋯`.
- They do not go into `⋯`: that menu holds rare and destructive actions, panels are switched often.

```
… [model▾][effort▾][context▾]   [Panel: Changes ▾]  ⋯
                                 ┌─────────────────┐
                                 │ ✓ Changes       │
                                 │   Activity      │
                                 │   Communication │
                                 ├─────────────────┤
                                 │   Hide panel    │
                                 └─────────────────┘
```

## Design

- **Button:** `Panel: <name> ▾` while a panel is on screen, `Panel ▾` when it is hidden, its drawer is closed, or
  the slot is empty. Always shown, because Changes is always available.
- **Items:** Changes, Activity, Communication. Picking one shows that panel. The panel on screen is ticked; picking
  it again hides it.
- **Hide panel:** after a separator, only while a panel is on screen.
- **Availability, as today:** Changes always; Activity while it has an entry; Communication while the session belongs
  to a tree. An unavailable item is not listed.
- **Menu behaviour, as `⋯`:** opens with the focus on its first item; arrows, Home and End walk it; Esc, Tab, a click
  outside and a second click on the button close it.
- **Focus:** after a pick, and wherever hiding a panel gave the focus to one of the old buttons, it goes to the Panel
  button.
- **Unchanged:** the per-session panel memory and its default, the widths, `»` / `✕` in the panel, the drawer.

## Approaches

- **One dropdown (picked by the owner):** frees the most room for these controls; costs a second click to open or
  switch a panel. The button's label keeps the current panel visible.
- **A segmented switch with icons:** still one click, but saves less room and needs tooltips to be understood.
- **Items in `⋯`:** no new control, but mixes frequent actions with destructive ones and hides the current panel.

## Non-goals

- The setting that turns Communication off, and grouping the rest of the header (model selects, usage, relay, MCP).
  Both wait for a later change.
- Keyboard shortcuts for the panels.
