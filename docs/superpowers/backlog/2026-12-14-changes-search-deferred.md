# Search in the changes browser

Findings of the final review of `feat/changes-search` that are not fixed. Fixed on the branch: links that lead out of
a repository, hits in files with lone CRs, the scroll of the other pane in Both, rebuilt marks in rendered Markdown,
capped counts, a file that fails in the worker, Enter and Space outside the window, equal paths in two repositories.
The re-review of those fixes found four more, all fixed.

## A. Worth doing first

### A1. The file search has no cache

`createChangesSearch` (`electron/changes-search.mjs`) runs `localRealpath` on every listed file for every query, and
`scan` (`electron/files-search-worker.mjs`) reads them all again. 2000 files of 11 KB take about 300 ms and main is not
blocked, but a repository with hundreds of MB of changed text is read whole for each query. Proposal: keep the texts in
the worker by path, mtime and size, with a limit on the total size, as `search-worker.mjs` does for the history.

### A2. A file that is not searched gives no reason

Without a location table (`automaticCheckRule` in `electron/main.mjs`) a repository outside the home and session folders
is refused; binary files, files over 20 MB and links out of the repository are skipped too. The user only sees no hits.
Proposal: `search` returns the number of files left out, and `renderHits` (`electron/renderer/changes-list.js`) adds a
note such as "3 files were not searched".

## B. Window and wording

- The hits are all tab stops (`role="button"` in `renderHits`): up to about 250 between the filter field and the panes.
  One stop for the section with arrow keys inside it would do.

## C. Small behaviour

- ⟳ and adding or removing a repository select the row again (`afterList` → `select` in
  `electron/renderer/file-preview.js`): an open find bar goes back to the first match and the scroll position is lost.
- A click on a hit while a list reload lands is dropped (`my !== seq` in `openHit`): the find bar does not open.
- A loose file whose recorded path goes through a link (a linked folder) is not searched, although a click opens it:
  only its real path counts (`isListed` in `electron/changes-search.mjs`; macOS's `/tmp`, `/var` and `/etc` are known).
- Between the path check in main and the read in the worker a path can be swapped. `files:read` has the same window.

## D. Tests and housekeeping

- `electron/renderer/pane-find.js` has no unit test; only the UI check `changes-search` covers it.
- The UI check has no loose and no opened file with a hit.
- Three UI checks fail on `main` too, without this feature: `settings-page` (the section `Local models (Ollama)` is not
  in its list), `action-card` (the text of the delete card while Copilot works) and, at random (6 of 8 runs on `main`),
  `log-keeps-place` (`follow` is still true when it is read right after the scroll to the top).

## Not verified

- Windows: drive and UNC paths, junctions, the drive table, CRLF files of a real checkout.
- macOS: `Cmd+F` (and `Ctrl+F` left alone), loose files under `/tmp`.
- The packaged app: the new worker started from `app.asar`.
- An IME in the two fields, a real 20 MB file in the windowed view, a network or autofs mount.
- The look on a real screen (only a screenshot under xvfb was looked at).
