# Setup change without a reload: deferred findings

Branch `feat/sdk-setup-in-place`, on `feat/sdk-backend` (b089843). Task 4.7 of
`docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md`, the candidate "setup change without a reload" (picked by
the owner); design section 4.5, "Command.". It also settles B1 of `2026-12-03-sdk-config-deferred.md` (the Setup
dialog promised a restart for every save).

What the branch does, in short:
- `electron/session-setup.mjs`, `saveSetup` (~24): a `reopen` step after the close (~58). With it (the session was
  open) the answer is `{ moved: true, configOptions }`, or `{ closed: <reason> }` when that open fails: the session
  stays closed and the new setup saved. Without it (the session was not open) `{ reopen: true }`, as before. Nothing
  is opened again when nothing was closed (a refusal, unchanged values, a prompt applied live, a failed save or close).
- `electron/main.mjs`: `sessions:setPrompt` (~1789) passes `reopen: () => reopenInPlace(sessionId, entry.cwd)` for
  an open session. `reopenInPlace` (~1809) runs `resumeSession(sessionId, cwd, { inPlace: true })` (the path of the
  window's `sessions:open`, with its guards and the `opening` count) and words a failure with `friendly` (the login
  hint). `resumeSession` (~706) hands `inPlace` to `openSession` (~732), whose replay filter is then `STATE_ONLY`
  (~729): none of the replay's turn content (the to-do rows included) reaches the window, the session's state does.
  Nothing is awaited between the close and the open; while the close runs, `historyBusy` refuses any other open.
- `electron/renderer/prompt-editor.js`: `SETUP_OK` "Save" and `SETUP_NOTE` (~29), `setupSaving(stored, typed)`
  (~36, the status while the save runs), `setupOutcome(res, { dead })` (~54, what a view does with main's answer).
- `electron/renderer/app.js`: `editPrompt` (~2779) uses them. `SessionView.moved(configOptions)` (~2758) keeps the
  view: it dismisses the old connection's permission cards, ends the delegation cards main dropped, settles the
  sub-agents, takes the new options and tells main's keeper again what the queue or box holds; a view marked dead
  during the save is alive again. `markDead` now calls `goDead(text)` (~3402), which the failed open uses too. A
  delegation card has `_gone` (~2521), called by `moved` and `goDead` (not `_dismiss`: a turn's end keeps the card).
  `RESTART_NOTE` is gone; `restarted` (~2747) is left for the context tier and for a dead view's Setup.
- The double needed no change.

Tests: `session-setup.test.mjs` (4 new), `prompt-editor.test.mjs` (3 new), `main-sdk-backend.test.mjs` (2 new, 1
changed; `STATE_ONLY` is taken from main's text and run), `sdk-backend.test.mjs` (1 new: a session with turns opened
again on another command's runtime of the double; what its replay emits is only turn content and session state).
Seeded faults: 32 of 32 caught (a script in the session's scratchpad, not kept: `saveSetup` ignoring `reopen`,
restoring the old setup or rethrowing after a failed open, answering `{ reopen }` for a prompt the handle could not
take, opening before the close; the old button and note, a status without the trim or always naming a restart, a dead
view's unchanged save not rebuilt, a failed open or a move rebuilding the view; `STATE_ONLY` letting the plan or
everything through, `openSession`, `resumeSession`, `reopenInPlace` or `sessions:setPrompt` dropping the in-place
open, a failure without `friendly`, the window's own open made quiet; `moved()` building a view, keeping the keeper's
held state, leaving stale cards, not reviving; a delegation card ended by `_dismiss`; the old label or status in
`app.js`; a moved view left busy; a failed open rebuilding; `goDead` leaving delegation cards; the backend replaying a
kind outside the contract or opening on the Settings command).

## A. Worth doing first

1. **Not run on a real runtime, and not seen in a window.**
   - Where: the whole path (`reopenInPlace`, `STATE_ONLY`, `SessionView.moved`); no live test, the Electron app was
     not launched, no UI check ran (3.31 owns them, A2).
   - Analysis: what the double cannot say. (a) Whether the first runtime still reports the session in use after the
     close's disconnect, so that the open on the second runtime shows "This session is also open in another
     Copilot…" (design 4.1, `checkInUse`) right after every command change; the double answers what it is told.
     (b) Whether a real resume on a second CLI process replays updates outside the contract (the double's replay has
     only turn content, a title and the commands; a real one may add `usage_update`, which passes, or something new,
     which `STATE_ONLY` would let through as it is not turn content). (c) The time a resume takes on a long history:
     the view stays busy with "Restarting this session's Copilot with the new command…" for all of it, with no
     progress. (d) A turnless session moved across two real runtimes (design 4.6 measured the recreate on one
     client only). (e) The scroll position and the meter in a real window (kept by construction: nothing in
     `moved()` touches the log or the meter).
   - Proposal: a step of the opt-in live smoke (`sdk-backend-live.test.mjs`): a session with one turn on command A
     (`copilot`), closed, opened on command B (`copilot` with a harmless extra flag), recording `checkInUse`'s answer,
     the kinds of the replayed updates and the time; the same for a session without a turn. Then a manual run of the
     app: Setup with a new command on a long session, scrolled up, with the to-do rows shown.

2. **UI check to add after 3.31 lands** (3.31 owns `scripts/ui-check/*`; nothing was changed there).
   - What it does, on the double: a session with two turns, scrolled up in the log; Setup, a new command (the
     double's runtime with an extra flag, recorded through `SCRIPTED_ARGV_FILE` as `session-command-setup` does),
     Save. Then: the view is the same object (`views.get(id) === before`), not dead, not resuming; the log has the
     same number of children (no replay: no duplicate messages, no "No messages yet."), `scrollTop` is unchanged;
     the to-do rows and the meter are unchanged; the status says "Copilot restarted with the new setup. The
     conversation stays."; the header's selects are rebuilt from the new handle (e.g. a model set before the change
     is shown as the new runtime reports it); the argv file has exactly one new start with the new flags; a new
     prompt runs and its answer is appended (it ran on the new runtime: the double's per-runtime record).
   - During the save the status is "Restarting this session's Copilot with the new command…"; for a prompt alone it
     is "Saving the setup…", then "Session prompt changed (no restart needed).", with no new start.
   - The failure: a command that does not exist on a session with turns. The view stays (same object), dead, with
     its messages and "Could not resume this session with the new setup: …" containing "This is this session's own
     command."; Setup with an empty command brings it back (a rebuild, as today).
   - A delegation card open during the change ends with "This request is no longer open."; a reopen card stays and
     can still be answered.
   - The lines of `checks.mjs` that pin the old wording or the old flow:
     - 26-27: `RESTART_NOTE` ("Saving restarts this session's Copilot. The history stays.") becomes the new note
       ("A new prompt applies at once. A new command restarts this session's Copilot; the conversation stays.").
     - 3866-3868, 3901-3902 (`prompt-applied`): `api.setPrompt(id, "O2")` expects `{ reopen: true }` and calls
       `reopenView`. On the SDK path a prompt alone answers `{ applied: true }` (since 3.18) and a command change
       `{ moved: true, configOptions }`: no `reopenView`.
     - 4548-4550 (comment of `session-prompt-edit`), 4586-4590 and 4612: the note and the button "Save and restart"
       become `SETUP_NOTE` and "Save".
     - 4634-4648 (step 6 of `session-prompt-edit`): "Save and restart reopens the session with it, the chat
       replayed". A prompt change now applies live with no new start; to test a restart, change the command and
       expect the same view with its user messages unchanged.
     - 4696-4697 and 4723 (`session-command-setup`): still exactly one start; add that the view is the same object and
       not dead.
     - 4769-4770 (comment of `session-command-repair-unchanged`): "Save and restart" becomes "Save"; the flow (a dead
       view's unchanged Save rebuilds it) is unchanged.
     - `session-command-repair` (4740): still holds (the dead view keeps its object now; the text check passes).
   - The new texts to pin there: "Save", `SETUP_NOTE`, the two saving statuses, the two end statuses, the dead line.

3. **A delegation request of the session is lost at a restart.**
   - Where: `closeEntry` (main ~1045, `pendingRequests.dropForParent` ~1052), the card's `_gone` (app.js ~2521).
   - Analysis: the session's pending `session_request` is dropped by the close; the broker never asks again (it does
     for reopen and link requests: `attached()` in `src/delegation.mjs`), and `tellParent` is not called, so the
     parent model, told "the outcome arrives as a message from relay", never hears of it. Today's rebuild lost it the
     same way (the card vanished with the view); now the card stays and says "This request is no longer open.".
     The same happens when the session's Copilot ends (`markDead` → `goDead`), where the card now ends too.
   - Proposal (owner's choice): keep the session's requests across the move in `sessions:setPrompt` (taken before
     the close, put back after a successful open, `tellParent(req, "failed", …)` after a failed one), so the card
     stays answerable; or refuse a Setup save while a delegation card of the session is open, as during a turn.

## B. Window and wording

1. New lines, for a wording pass: the button "Save"; the note "A new prompt applies at once. A new command restarts
   this session's Copilot; the conversation stays."; while saving "Restarting this session's Copilot with the new
   command…" or "Saving the setup…"; after it "Copilot restarted with the new setup. The conversation stays." (and the
   existing "Session prompt changed (no restart needed)."); the dead line "Could not resume this session with the new
   setup: <reason>" + "The setup is saved. Change it in Setup, or click the session in the list to resume it again.";
   a delegation card ended by a restart or an exit: "This request is no longer open." (the words of its answer when
   main no longer has the request).
2. A prompt-only save that the handle could not take live restarts the session after all: its status says "Saving
   the setup…" while it runs, and only the end line names the restart.
3. `setupSaving` compares the field with the command stored when the dialog opened (`p.command`); nothing else
   changes that store while the dialog is open today.
4. The dialog of a delegated child says the same; a new command restarts a child in place too (its relay client
   registers again under the same key, as for any reopen).

## C. Small behaviour

1. **The context tier still rebuilds the view.** `sessions:setContextTier`'s restart (a session whose model is not
   known yet, design 4.5) answers `{ reopen }` through `switchTier` and the window's `switchContext` →
   `restarted()` → `reopenView`. Proposal: the same `reopen: reopenInPlace` step for `switchTier`, and `{ moved }`
   handled in `switchContext` with `SessionView.moved`.
2. **A second open in flight is not refused.** `resumeSession` counts opens in flight (`opening`) but lets a second
   one attach a second handle: a window reload during the in-place open would open the session again through
   `sessions:open`. Older than this branch (any reopen); the in-place path makes the window as long as the open.
   Proposal: `resumeSession` waits for an open in flight of the same id and answers `alreadyOpen`.
3. **The to-do rows are not read again.** The replayed `plan` (the rows Copilot stores) is turn content and stays out
   of the kept view; the rows the view shows stay. They should match (the session was idle); rows Copilot changed
   without an event the view saw would stay stale until the next plan update.
4. **The keeper starts afresh**, as for a reopened session: main's keeper state is ended by the close, and the view
   reports its held state again (`keeperHeldSent = null`), as a new view does in `loadKeeper`.
5. **The relay client is stopped and started again** (a new alias, the same key), as for any reopen: the chip shows
   offline for a moment; messages sent meanwhile wait in the broker and are delivered again; the view keeps its
   `seenDeliveries` and held lists, so a message it already holds is not shown twice (`reopenView` handed both over
   before).
6. **A sub-agent's permission card that outlived the turn is dismissed** ("→ turn ended") at the move: its tool went
   with the old connection.
7. **A failed open keeps the queue in the dead view** (as after an exit), and the next open of the view takes it.
   Before, the rebuilt view came back dead and discarded the queue with a notice.
8. **A view that died during the save is revived** by `moved()`; its "Copilot process exited" line stays in the log
   above the restart line.
9. **The ACP backend is not wired** (`backend/index.mjs` builds the SDK backend only; deleted in 3.33): the path has
   no ACP branch. Were it wired, an ACP handle's `{ reopen }` for a prompt would take the same in-place restart, and
   its `session/load` replay would be filtered the same way (not run).

## D. Tests and housekeeping

1. **main and app.js are tested from their text** (`main-sdk-backend.test.mjs`); `STATE_ONLY` is run from its text.
   `moved()`, `goDead()` and `editPrompt` are not run in a DOM (A2 runs them).
2. **Merge notes.** `wt-p43` (truncate in place) also keeps a view without a reopen; its code is separate, but both
   may touch `openSession`/`resumeSession` in main and the `SessionView` methods near `restarted`; keep both.
   `wt-model` and `wt-mcp` may touch `setConfig` and the header; `wt-p44` the card code near `delegationCard`.
3. **The plan's 4.7 line** (migration plan, "Candidates … setup change without a reload") is not updated here:
   parallel branches edit the same line; mark it done at the merge.
4. **Platforms:** the unit tests ran on Windows 11 ARM64 only; macOS and Linux were not run.

## Review (Opus 5.5, high, 2026-12-04)

Verdict: nothing to fix before the merge. Verified by the review:
- The close comes before the open on the wire: `SdkSession.close()` awaits `disconnect()` (bounded by `closeWaitMs`,
  2 s) before it gives the lease back, and the resume goes out several round trips later on the same ordered
  connection. The measured hazard (one loaded session per id per connection: a detach after a second resume of the
  same id kills that resume) cannot happen on this path. A free live run (CLI 1.0.119, no prompt) confirmed it:
  closed and reopened on the same command and client (also with `closeWaitMs` 1 ms), and on another command's runtime
  (`copilot --no-color`), the reopened handle answers; `checkInUse` gives no "in use" notice after the move (settles
  A1's first question for this case). The real runtime's replay kinds on such an open (`session_info_update`,
  `available_commands_update`, `config_option_update`) all pass `STATE_ONLY`.
- A turnless session moved to another runtime: its folder is gone after the close, it is created again with the
  same id, the mode and a model chosen before carry over without a notice, and its folder is gone after the second
  close (3 sessions created and deleted, the session-state folder count the same before and after).
- The Setup is refused during a turn three ways (the button, `onOk`, `turnRunning` in main); permission cards are
  dismissed, reopen and link cards stay (their answers go through the new relay), delegation cards end with `_gone`;
  the queue and `followUp` are kept; the keeper's held state is reported again; the dead view and `{ reopen: true }`
  still work; `friendly()` gives the login hint on a failed reopen.
- `STATE_ONLY`: main's own reads (command names, title, `contextUsed`, tool titles) run before the filter; the
  changes tracker and the fallback's chain read live turns only. Only the replayed `plan` is lost (C3).
- Seeded faults: 11 of 13 caught; the two missed are below (one harmless: the order of `keeperHeldSent = null` and
  `reportKeeperHeld` in `moved()`, the report is debounced).

Open from it:
1. **A close from main during a Setup save does not stop the reopen** (`sessions:setPrompt` ~1789, `reopenInPlace`
   ~1809, `confirmedReload` ~2295, `closeEntry` ~1045). Scenario: a delegated child mid-save with a new command; the
   dialog is modal but the menu's Ctrl+R works; "Reload" runs `closeEntry` on the children; the save is in its close
   phase (`historyBusy`) or in the reopen (`opening`), `open` has no entry, so `closeEntry` does nothing, and
   `reopenInPlace` then attaches the child, which runs in main with no view (its permission cards would be lost). In
   the old flow the window did the reopen, so a reload cancelled it. Proposal: mark the session from before the close
   until `reopenInPlace` settles, and let a close in that time drop the reopen. **Merge note for 3.31's
   `closedWhileOpening`** (a close during an open's resume wait drops that open): a guard keyed only on `opening`
   misses a close that lands in the save's close phase; cover both phases. Same for C2.
2. **A revived view's Approve and Send buttons are not guarded by a test** (`SessionView.moved` ~2758): deleting
   `this.renderHeld()` / `this.renderForwards()` from its `if (this.dead)` branch passed every test; the old runtime
   ending during the save would leave the held-message Approve buttons and the fallback Send buttons disabled until
   something else redraws them. Proposal: a text test (D1), and the UI check (A2) with a view that dies during the
   save.
3. **The meter is not kept exactly as design 4.5 says**: `closeEntry` calls `usage.forget` and `openSession` calls
   `usage.refresh` (~732), so the live figure is replaced by the one stored in the session's file; a session moved
   before its first turn has no context figure at all. Proposal: carry `contextUsed` and the window size over the
   move, or change the design's words.
4. **Task 4.4's question cards**, when they land, must have `_dismiss` (or `_gone`) so that `moved()` ends them
   (check at that merge).
