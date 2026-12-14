# Text size of the changes browser

Findings of the final review of `feat/changes-zoom` that are not fixed. Fixed on the branch: the mark of a `name:42` link
on a neighbouring line deep in a long file, and the line at the top that moved there on a size step.

## A. Worth doing first

Nothing.

## B. Window and wording

- Messages in the panes ("No changes.", "This file is deleted.") scale with the text (`.fp-content > *` in
  `electron/renderer/style.css`). Kept on purpose: in Both the two panes look alike.
- No "(max)" / "(min)" note at 200 % and 70 %, as the chat's status line has.

## C. Small behaviour

- The end of a very long windowed file is out of reach at a large size: `box.style.height = n * LINE_H` (`codeView` in
  `electron/renderer/file-preview.js`) meets Chromium's limit of an element's height. At 200 % the lines past about
  932000 cannot be scrolled to (measured), at 100 % those past about 1.86 million. It takes a file under 20 MB with lines
  of under about 21 bytes. Proposal: beyond the limit, map the scroll position to a line by share instead of by pixels.
- `codeSource.visible()` (`electron/renderer/pane-find.js`) counts 18 px per line. At sizes where Chromium rounds the
  line height the error passes its margin of 600 px from about 50000 lines on: marks of `Ctrl+F` can then be missing
  in view. It takes a file under 2 MB with lines of under about 40 bytes. Not measured.
- Ctrl + numpad Insert (NumLock off) is taken as Ctrl + 0 and no longer copies (`ZOOM_CODE` in `file-preview.js`,
  `ZOOM_KEYS` in `app.js`). The chat does the same.
- The rendered Markdown does not keep the line at its top on a size step: the text wraps anew, as in the chat.
- Other code of the chat that may mix screen pixels with the log's own under `--chat-scale` (`scroll-follow.js`, the
  activity panel) was not examined. `find-bar.js` had that fault, fixed on this branch.

## D. Tests and housekeeping

- The gestures are tested with synthetic events, not with a real wheel, touchpad or Ctrl key.
- Three UI checks fail on `main` too: `settings-page`, `action-card`, `log-keeps-place`, see
  `2026-12-14-changes-search-deferred.md`.

## Not verified

- Windows and macOS: the wheel, the numeric keypad, scrollbars, AltGr (Windows reports it with the left Ctrl down).
- The packaged app.
