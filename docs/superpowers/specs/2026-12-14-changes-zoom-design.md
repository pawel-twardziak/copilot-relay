# Zoom in the changes browser

Approved 2026-12-14. Size: a small change.

## Intent

The text of a diff or a file in the changes browser can be made bigger or smaller with the same gestures as the chat
text. Today the gestures are swallowed while the browser is open.

## Behaviour

- **Gestures**: Left Ctrl + wheel, Left Ctrl + `+` / `-`: one step of 10 %, 70-200 %. Left Ctrl + `0`: back to 100 %.
  The same steps and limits as the chat (`UiState.stepScale`). Right Ctrl does nothing, and the window never zooms.
- **What scales**: the content of the panes: the diff, the code, the Markdown preview. In Both the two panes share one
  scale. The file list, the header, the find bar and the split's width do not scale.
- **Its own scale**: independent of the chat's, one for all sessions, kept after a restart.
- **Place**: in the diff and the code the line at the top of the pane stays there.
- **Indicator**: a button in the header, before Diff | File | Both, shows the scale (`120 %`) when it is not 100 %. A
  click resets it.
- While the "outside the session folder" question is open, the gestures do nothing.

## Non-goals

- Scaling the file list or the rest of the window. Any change to the chat's zoom or the image viewer's.

## How

- CSS `zoom` on the scrolled panes, from a custom property, as the chat does with `--chat-scale`.
- The scale is stored with `view` and `ratio` in `copilot-sessions.changes.v1`; a missing or invalid value is 100 %.
- `app.js` owns the gesture listeners and passes the step to the preview while it is open.
- Code that mixes screen pixels (`getBoundingClientRect`) with scroll offsets in `pane-find.js` corrects for the scale.

## Approaches

1. **CSS `zoom` on the panes, a scale of its own** (picked): the 18 px line arithmetic of the windowed view stays as it
   is; only the find's scrolling needs a correction.
2. **Changing `font-size`**: no mixed pixels, but the line height is fixed at 18 px in both CSS and JS, so more code
   changes and rounding would have to be kept in step.
3. **Sharing the chat's scale**: simpler, but enlarging code would also enlarge the conversation.

## Tests

- Unit: reading the stored scale.
- UI: the gestures and the limits, the chat's scale untouched, the indicator and its reset, the scale after a relaunch,
  a large (windowed) file, Both, and `Ctrl+F` reaching its hits at 70 % and 200 %.
- `electron/README.md` describes the feature.
