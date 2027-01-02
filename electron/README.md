# Copilot Sessions (desktop app)

A small Electron app for GitHub Copilot CLI sessions, built on the Copilot SDK (`@microsoft/copilot-sdk`): it runs
your installed Copilot CLI headless (`copilot --headless --no-auto-update --port 0`) and talks to it through the SDK.
It runs on Windows, macOS and Linux.

- **Resume** any existing Copilot CLI session, including sessions started in a terminal. The list comes from
  Copilot's own session list. Opening a session replays its history.
- **Start** a new session in any folder: use **+ New session**, `Ctrl/Cmd+N`, or the `+` in the menu of a session
  in the list (its folder).
  The dialog has the start fields of a child's card (see [Delegated sessions](#delegated-sessions)), except the task:
  **Name** (optional), **Folder** (with **Change…**), **Context**, **Agent**, **Model**, **Reasoning effort**, then the
  own prompt part and the **Copilot command**. A name such as `fix-login` becomes the session's relay name with its
  suffix (`fix-login-3fa9c1`), and that same text is its Copilot name; without one, Copilot titles the session after
  its first prompt, as before. The models come from the account's model list of the Copilot command the dialog will
  start, plus the local Ollama models the last look found (as "<name> (local, free)", when **Local models** is on); a
  session started on a local model stays on it, as one switched to it in its header does. **Reasoning effort** lists
  the efforts of the model chosen and changes with it ("default" only, and greyed out, for a model that has none). The
  agents come from a session that is open in the same folder; with none open the list has only "default". The lists
  are read again when the folder or the command changes (the selects show "loading…" meanwhile); **Start** does not
  wait for them. A value the new session does not take (a model or agent that folder or policy refuses, an effort the
  model does not offer) fails the start: the dialog stays open with the reason and the half-started session is
  discarded.
- **The list** holds your main sessions, with their sub-sessions under them. Pinned sessions (📌) come first, then those
  open in the app, then the rest. In each part the session you opened or closed last is on top: opening one puts it
  above the other open ones, closing it above the other closed ones, and messages move nothing. A main session with an
  open sub-session counts as open. Sub-sessions sit under **Open** and **Closed · N** in the same order; Closed is
  collapsed by default and shows the markers of the sessions it hides. A row shows its folder and the time since its last
  activity (`5 min`, `2 h`, `3 d`). All of it is remembered. While you filter the list everything is shown expanded.
  Drag the sidebar's right edge to resize it (300–600 px, a double click resets to 300).
- **Right-click a session** in the list (or press the Menu key) for its menu: its folder with a `+` for a new session
  there, **Pin** / **Unpin** (main sessions only), **Rename…** (an open session, between turns), **New sub-session…**
  and **Delete…**. A new sub-session gets the start dialog and no task: you write its first message. It needs the relay,
  since the broker keeps the link to its parent. Like any other sub-session it owes its parent a report: closed without
  one, its parent is told so.
- **Fold** a session's sub-sessions with the ▸ / ▾ before its title, at any level of the tree. A folded session shows on
  the right of its second line how many of the hidden sub-sessions wait for your answer (`!`), work, ended, compact
  soon (⏳) or hold messages (⏸), then how many sessions it hides. Folds are remembered. While you filter the list every
  tree is shown unfolded, and opening a hidden session unfolds the sessions above it.
- Chat with streamed answers, file diffs and permission prompts. Tool calls and thinking collapse into groups, and each
  subagent has its own collapsed group. A work group whose tools ended in different ways shows a count per outcome
  (`✓ 25 · ✗ 1`). In a group's header, ○ means no news (a background subagent sent nothing more
  and no one confirmed it finished, or a tool never ended or was interrupted) and ⊘ means the main turn was stopped
  while a subagent ran: it may still be working, and what it sends later is still shown in its group.
  Press **Stop** (or `Esc`) to cancel a turn you started. These controls are disabled when only background
  subagents or an autonomous Copilot turn are running.
- The session's dot and the Communication panel show work while Copilot runs a turn or any of its subagents
  are running. Between turns, **Waiting for subagents…** and the live count stay visible. You can send another
  message while they work. The count includes nested subagents even before they send their first update.
- **⚙ Settings → Tool and subagent details** puts the content of the groups in an Activity panel beside the chat:
  **In the chat** (the default) keeps every group inline, **Subagents in a side panel** moves the subagent groups,
  **Everything in a side panel** the tool and thinking groups too. Saving applies it to the open sessions, also while
  a turn runs. Each group keeps its one-line header in the chat (mark, ⏸, Fork/Delete); a click on it, or on
  "N subagents running", opens the group in the panel. Permission cards stay in the chat. The panel appears with its
  first group and follows its output while you are at its bottom; opening an entry or scrolling up stops that.
  Drag its left edge to resize it, » hides it and **Panel ▾** in the header brings it back; the width is kept for
  all sessions. The same panel also shows the Communication graph and the file browser; which of the three it
  shows, and whether it is hidden, is remembered per session. A session without its own choice follows the last
  choice made in the **Panel** menu or by hiding. In a view narrower than 760 px the panel is a drawer over the
  chat, opened from the **Panel** menu or by a click on a group's header and closed by ✕, `Esc` inside it, or a
  permission card. While you edit a message, the panel entries of the groups after it are dimmed with them.
- Links are clickable. Web and `mailto:` links open in your browser or mail app. File links and file paths in
  tool calls and diffs open in the app's preview (see "File links and preview" below); a file that is not text goes
  to the default app. Relative paths resolve against the session folder. In the default app `:line` / `#L12`
  suffixes are ignored, and only plain text, Markdown, data files (JSON, YAML, CSV, TOML…), diffs, images and PDF
  are opened, after resolving symlinks. Everything else is only shown in the file manager: source code and scripts (an installed
  interpreter could run them), files without an extension, installers, shortcuts, app bundles, HTML/SVG/XML,
  Office/RTF documents and unknown types. `~/` paths and `file:line` links such as `main.mjs:42` work. Network paths (`\\server\share`, `file://host/…`)
  are never opened.
- Paste a screenshot or image into the message box and an `@path` mention is inserted. Pasting or dropping files from
  the file manager inserts `@path` mentions for them. When you send a prompt, every `@path` (or `@"path with spaces"`)
  that points to a png, jpg, gif or webp image of up to about 3.7 MB (5 MB once encoded for the API) is attached, so
  the model sees it. A prompt can attach up to 12 MB of images in total. Pasted images in other formats, or larger
  than the limit (e.g. a full-screen Retina/4K screenshot), are scaled down to 2048 px and saved as PNG or JPEG so
  they fit. Other files stay as text mentions, and the agent reads them with its tools. Only prompts
  you type in this app attach images; relay messages never do, whoever sent them. `@~/…` paths work.
- Pasted images are saved in a private folder in the system temp folder (`%TEMP%` on Windows, `$TMPDIR` on macOS,
  `/tmp` on Linux), named `copilot-sessions-<random>`. It is created once, readable only by you (mode 0700), and
  remembered. The app never deletes the images by itself, but the system may clean its temp folder, e.g. `/tmp` on
  reboot; a new folder is then created on the next paste.
  **⚙ Settings → Files** shows the exact folder, the number and size of the files, **Open folder** and
  **Delete pasted images**, plus the location of the settings file.
- **⚙ Settings → About** shows the app's version, the commit it was built from (click to copy the full SHA) and the
  build date. Run from source it shows `(dev)`, the checkout's commit (`-dirty` with uncommitted changes) and
  "run from source"; `npm run dist` writes these into `build-info.json` for a packaged build.
- **Images in the chat**: images mentioned with `@path` in prompts and relay messages, and Markdown images in answers,
  are shown as thumbnails. Click one to open the viewer: the wheel zooms around the cursor, drag moves the image,
  double-click switches between fit and 100 %, `+` / `-` / `0`, `F` or ⛶ for full screen, `←` / `→` for the other
  images of the message, `Esc` closes. Local images in the session folder or the paste folder load by themselves;
  any other local file shows **Click to load** and is read only when you click it (a path in a relay message or an
  answer must not make the app read files on its own). Network paths and SVG are never shown. A web image written
  in Markdown in an answer is never loaded by the app: it shows as a chip that opens it in your browser. An HTML
  `<img>` in an answer is removed.
- **Text size**: **Left Ctrl + mouse wheel** or **Left Ctrl + `+` / `-`** makes the chat text bigger or smaller
  (70–200 %), **Left Ctrl + `0`** resets it. It applies to all sessions and is remembered. The file browser has its
  own size, see [File links and preview](#file-links-and-preview).
- Copy anything. Hover a message, code block or tool output to show its **Copy** button; copying a diff gives the
  new file content. **Copy thread** copies the whole conversation as Markdown. Right-click shows Copy / Select All.
- **Rename** a session: click its title in the header, type a name, press Enter (Esc cancels). The app sets the name in
  Copilot itself, so it stays when the session is resumed; it runs no model turn and is not added to the
  conversation.
- **Delete a whole session**: the **Delete** button in the session header, or **Delete…** in the menu
  of a session in the list. After a confirmation the app closes it and Copilot removes `~/.copilot/session-state/<id>/` and the session's
  rows in `~/.copilot/session-store.db`. This cannot be undone; files the agent changed are not reverted.
- **Message times**: each of your messages, relay messages and answers shows the time it was sent (`HH:MM`, the full
  date in its tooltip), and a date line separates the days. For a reopened session the times come from Copilot's
  `events.jsonl`; a message that can't be matched there shows none.
- **Your earlier messages**: **Left Shift+↑/↓** in the message box walks through the messages you wrote in this
  session; past the newest one you get back what you were typing. Editing a recalled message makes it the new draft.
  Right Shift+arrows still select text.
- **Fork** or **Delete** from any message (hover a prompt, relay message or the start of an answer).
  Fork on a prompt starts a new session with the history before it and puts the prompt in the message box to edit;
  Fork on an answer starts a new session that ends with that answer. Delete removes the message (or answer) and
  everything after it. Copilot does both (its fork and history truncate calls); the app writes no session file
  itself. A fork is a new session named `Fork of …`; a delete cuts the session's history in place and keeps no
  backup. Files the agent changed are not reverted, and a session that is also open in a terminal Copilot CLI
  should not be edited. When the app cannot find the message in Copilot's stored history, it shows an error
  instead of changing anything.
- **Edit** one of your messages (hover it): its text goes into the message box, and the message and everything
  after it are dimmed. Nothing changes until you send: then the history is cut before that message, in the same
  session, and the edited text is sent in its place (no backup of the history is kept, and files the
  agent changed are not reverted). **Esc** or **Cancel** brings back what you were typing and changes nothing.
  Commands (`/…`) can't replace a message, and relay messages wait until the edited prompt has started. As with
  Delete, don't edit a session that is also open in a terminal Copilot CLI.
- Switch mode (Agent / Plan / Autopilot), model, reasoning effort and approval settings per session.
  The choices come from the CLI.
- **Model switch**: when the conversation does not fit the new model's context window, Copilot asks first and a
  dialog shows the sizes. **Cancel** (the default: it has the focus, and `Esc` is Cancel) keeps the current model.
  **Compact and switch** first has Copilot summarize the earlier messages: a model request that replaces them with the
  summary, takes a while and cannot be undone (Stop ends the wait). **Use the long context window** is there only when
  Copilot offers it for the new model; it may count more per request.
- **Permission cards** offer **Allow once** and **Deny**, **Allow for this session** when Copilot gives an approval the
  session can remember (not on every card), and **Deny with feedback…**: a line for the reason, which Copilot reads
  with the rejection (`Enter` sends, an empty line is a plain Deny, `Esc` goes back). For a file read the session
  option is **Allow all file reads this session**: it covers reads anywhere, not only in the session folder.
- **Questions**: when Copilot asks you something, a card shows the question with its choices as buttons and, when it
  takes your own words, a text box. Your answer goes back to Copilot and the turn goes on. Stop (or `Esc`) cancels the
  question. The question is shown as plain text.
- **Leaving plan mode**: in Plan mode Copilot may ask to leave it. A card shows its summary and the plan, a button for
  each way out it offers (**Implement in Agent mode**, **Implement on Autopilot**, **Leave plan mode only**, …), and
  **Keep planning with feedback…** (a line Copilot reads; empty, the plan is kept without words). An approval changes
  the session's mode. Stop cancels the request, and Copilot keeps planning.
- **MCP servers**: the header shows `MCP n/m` (servers connected, of those not turned off), marked when one failed
  or needs a sign-in. Click it for the list with each server's status and **Reload** (not during a turn). The servers
  of a session you opened start with its first prompt, or with Reload.
- The header shows the context window use (`22.9k / 200k · 11%`) and Copilot usage (AI credits) of the session, asked from Copilot itself (from the session's file when it does not say); hover for requests, tokens and changes. The quota line at the bottom of the sidebar is asked live from Copilot (the Settings command, headless). It shows the premium pool, or the chat pool when premium has no entitlement. When the live query fails it shows the last figure with "as of HH:MM" for up to an hour, and it is hidden when there is none. Refresh forces a new query.
- **Credit limit**: the field marked `limit` in the header caps the AI credits of this session. Type a number and press
  Enter or leave the field (Esc puts the old value back); an empty field means no limit. The minimum is 30, and the new
  limit must be above what is already used. Hover or focus the field for a tooltip below it: the limit, the credits used,
  the figure from which Copilot turns the agent's tools off (90% of the limit: it then only sums up its work) and the
  rules, or why a value was refused. The credits used follow every model call, also a sub-agent's. Copilot
  enforces the limit and keeps it with the session. A fork of the whole conversation gets the same limit and the same
  credits used (a fork cut at an earlier message was not measured).
  It is a **soft cap**: Copilot checks it between model calls, so one call can go well over it.
- **Credit limit reached**: a card at the end of the chat shows the limit, the credits used and a **New limit** field.
  When the limit cut the work off, **Raise and continue** sets the new limit and sends `Continue.`; when the answer
  was already complete, **Raise limit** only sets it. After raising it in the header, the card of a cut turn offers
  **Continue**. Only **Raise and continue** and **Continue** send a message of their own. If a message from another
  session is waiting, the card names it, and the reply reaches it after you continue. While the card is open, the
  session's queue delivers nothing (what you send waits there) and the cache keeper does nothing. The queue delivers
  again once the limit is raised or removed; when the work was cut off, after `Continue.`. **Stop here** sends nothing
  (the waiting sender gets no reply) and keeps the queue held until you raise or remove the limit in the header; if the
  limit is raised already, the queue is paused instead and **▶ resume** delivers it. The queue lives only in the
  window: closing the session or reloading the window drops it. A reopened session shows a reached limit as a plain
  line, and the card again with the next message if it is still over.
- Several sessions can be open at once. Sessions with the same Copilot command share one headless `copilot`
  process; each session has its own folder as working directory, so the repo's `.github` agents, skills and MCP
  config apply as in the terminal.

## copilot-relay

The app starts Copilot with `COPILOT_RELAY_MANAGED` set, so the copilot-relay extension stays inactive in sessions
opened here. The app does the extension's job itself. Every open session joins the relay broker under the same
identity it has in a terminal (`cli:<sessionId>`), so it keeps its relay name. It also gets the relay tools
(`relay-list_sessions`, `relay-send_message`, and `relay-create_session` / `relay-report_result` /
`relay-adopt_session` / `relay-release_session` / `relay-insert_input` / `relay-close_session` / `relay-set_pinned` /
`relay-delete_session`, see [Delegated sessions](#delegated-sessions)) as an MCP server, and these run without
Copilot's permission prompt (the ones that change something are approved on the app's own card instead).

- The header shows the session's relay name (e.g. `relay: swift-otter`). Click it to rename the session.
- Messages from other sessions appear as purple "from …" bubbles. By default they are held until you approve
  them (see **Messages wait for you** under [Delegated sessions](#delegated-sessions)); an approved message
  becomes a new turn as soon as the session is idle. The broker's own notices are never held.
- Cache keeper: off by default (**⚙ Settings → Keep idle sessions' prompt cache warm, then compact them**, with the number
  of keep-alive prompts and the minimum context in k tokens). While a session is idle the app sends a few cheap
  keep-alive prompts to keep its prompt cache warm, then compacts it. The header chip shows "♻ Keeping the cache warm (n/N)"
  or "⏳ Compacting in m:ss" with **Not now**; the status-bar switch **Keep cache** opts one session out; the list shows
  ⏳ next to a session about to be compacted. Queued messages, text in the message box and running subagents
  hold the keeper back. When the last subagent finishes, the keeper checks whether there is still time to act.
- Local models (Ollama): **⚙ Settings → Local models (Ollama)**, on by default. When Ollama runs on this computer, each
  session looks for it as it opens and adds its tool-capable models to the model select as "<name> (local, free)": they
  cost no premium requests but are slower and weaker. The section shows what the last look found. The **helper model** is
  one local model that sessions are told to give small, self-contained subtasks (`create_session` with that model);
  only one local model fits in memory at a time, so pick one. If a session's local model is gone (Ollama stopped or the
  model removed), its turns are held, not sent to another model: the status bar says so until you pick another model or
  the local one is back (a Stop does not end the hold). Changes apply to sessions opened afterwards. It needs Ollama
  running on this computer and a Copilot CLI with the built-in Ollama adapter; tested on CLI 1.0.120.
- Queue: off by default (**⚙ Settings → Deliver queued messages during a turn**). When on, messages and your own
  prompts sent while the session works are queued and delivered after the current tool step (never while a tool
  runs). This holds for approved messages and, with **My messages while busy** off, for your own prompts; with that
  switch on (the default), a message you send during a turn waits under **Your messages** for Approve instead, and
  relay messages are held too (see **Messages wait for you**). A queued message is answered first (the agent replies and stops); after the last answer the app sends one
  "↻ continuing the task" prompt, so the agent goes back to its task. Stop with nothing queued cancels that continuation; with items queued it pauses, and ▶ answers them and then continues. The queue
  strip shows them: ✕ removes one, click edits your own, ▶ resumes. Up in the first line of the message box takes
  all your queued messages back into it, one per line in front of what you typed (relay messages stay queued).
  Stop pauses a non-empty queue.
- Steering: off by default (**⚙ Settings → Send messages during a turn to Copilot at once (steering)**). When on, what
  you type while the session works goes to Copilot's own queue at once: Copilot reads it at its next step, or answers
  it right after the turn. The app's queue (edit, reorder, remove before sending) is not used for it; slash commands
  and messages from other sessions wait as before.
- Your own prompts reset the relay's agent-to-agent message budget, as in a terminal.
- Broker address and autostart are read from the installed extension's `config.json` (`npm run install-extension`).
  Without that file the app uses `http://127.0.0.1:7777`, or `COPILOT_RELAY_URL` / `COPILOT_RELAY_PORT` if set,
  and starts `../server.mjs` itself when run from the repo. If the broker is unreachable, the header shows
  `relay: offline` and the app keeps retrying.
- Turn it off in **⚙ Settings → Connect sessions to copilot-relay**. The change applies to sessions opened afterwards.
- **⚙ Settings → Relay broker → Update and restart broker** brings the broker to the latest code without closing
  the app or its sessions. Set the copilot-relay repository folder first (it defaults to the folder of the broker
  the app starts). The button runs six steps and shows each one:
  1. **Check** – the folder is a copilot-relay repository.
  2. **Update** – uncommitted changes go to a stash named `copilot-sessions restart <time>` (only when there
     is something `git stash` can take); then `git checkout main` when another branch is checked out, then
     `git pull --ff-only --no-rebase origin main`. The stash is kept, never applied or dropped, and the result names it.
  3. **Install** – `npm ci`, then the extension installer (`install-extension`).
  4. **Stop** – the old broker is asked to shut down.
  5. **Start** – the new broker starts from the folder.
  6. **Reconnect** – the app's sessions register with the new broker again.

  If a step fails, the later steps are not run and the summary says where it stopped. The app asks first when a
  session is working or when sessions started from the broker's web page would end. Sessions in terminals reconnect
  on their own. A broker started before this version cannot be stopped by the button: stop it by hand once, then
  press the button again (Stop is then skipped and Start runs). To stop it by hand, find the process listening on
  the broker port and end it:
  - Windows: `netstat -ano | findstr :7777`, then `taskkill /PID <pid> /F`
  - Linux: `ss -ltnp | grep :7777`, then `kill <pid>`
  - macOS: `lsof -nP -iTCP:7777 -sTCP:LISTEN`, then `kill <pid>`

## File links and preview

File paths in the chat (`src/app.mjs`, `src/app.mjs:42`, `~/notes.md`, Markdown `file://` links) become links when the file exists.
A click opens the file in the file browser, in the panel beside the chat instead of the system app. A text file on
show there can also be edited and saved, see [Editing files](#editing-files).

- Text up to 2 MB is shown highlighted, up to 20 MB as plain text, larger files only offer ↗ (open in the system app).
  Markdown can be switched between rendered and source. A `:42` suffix marks that line and scrolls to it.
- **Panel ▾ → Files** in the session header shows the browser in the right-hand panel beside the chat (the Activity and
  Communication tenant's place); the message box and the status bar stay usable. The panel has its own width (drag the
  handle) and below an 840-px row it is a drawer. Everything is read again each time it opens (with a loader), with ⟳,
  and, without moving what you look at, when a turn of the agent ends and by itself when git's state changes (see
  below). No file is open at first.
- Its list has three sections; a click on a section's header folds it, for that session:
  - **Files**: the session folder, one level at a time. A folder is read when you open it, and what was read stays until
    the app closes, for all sessions of that folder; each session has its own open folders. The first level of every
    listed session's folder is read in the background when the app starts. A folder shows 2000 entries at first;
    **Show more** adds as many. A link to a file here opens the folders above it. A link that leads outside the session
    folder (`↗`) cannot be opened as a folder. A session folder on a network location is not read
    (`Network folders are not read.`).
  - **Git changes**: the changed files of the repositories of the session folder and of those the agent worked in, and
    their commits, see below.
  - **Other files**: files outside the session folder that you opened from links in the chat or the agent edited outside
    any repository (`●`). It keeps the 200 newest opened ones per session and lists the newest 20; **✕** on a row takes
    an opened file off. A row whose file now leads elsewhere says so instead of showing it. A file with unsaved changes
    that no other row shows is listed here too.
- Colours in **Files**: a file with uncommitted changes, also a new one, is orange and has git's state letter; a folder
  that holds one is orange with `•`; what git ignores is greyed. `●` marks what the agent edited. This works for every
  repository at or directly above the folders you have opened.
- Each session remembers its browser: the selected file or commit, a file opened from a link, the filter text and the folded
  sections (all across restarts of the app), and the open folders and scroll positions (until the app closes).
- The head: **☰** folds the 260-px file list (it folds by itself under a 640-px panel and then opens as an
  overlay); **‹ ›** step through the files of the selected file's section while it is folded; **⤢** maximises the browser over the chat (the message
  box stays; `Esc` or ⤢ goes back, but not `Esc` while the focus is in the editor; a permission card turns it off); **Edit** (see [Editing files](#editing-files));
  **↗** opens the file in the system app. **Both**
  needs a wide enough panel (720 px of panes); otherwise the diff shows.
- Keys act only while the focus is in the panel: `Ctrl/Cmd+F` finds in the diff or file there (in the chat
  elsewhere), and the text size keys act on the browser when the focus is in it (the wheel: the pointer).
- What starts the tracking: the first file the agent edits in a repository records that repository with a start
  point (its `HEAD` commit and the files that already had uncommitted changes). If the session folder is inside a
  repository, that one is recorded at the agent's first tool call of any kind. Only live tool calls count: an old
  session that you open records nothing until the agent works again. Until then **Git changes** shows only uncommitted
  changes, without commits.
- Which repositories **Git changes** lists follows from the folder and the agent's work; there is nothing to add or
  remove by hand. In this order:
  1. the repository that contains the session folder, always;
  2. those inside the session folder: its direct subfolders with a `.git`, and deeper ones once their parent folder was
     opened in **Files** or the agent edited there (the whole tree is not searched). One that the agent has not worked in
     is listed only while it has uncommitted changes, or while reading its state fails (one that git refuses to open at
     all is not listed);
  3. those outside the session folder where the agent edited a file, marked **outside the session folder**.

  A repository added by hand in an earlier version shows only if one of these lists it.
- In each repository's group: every file with uncommitted changes now, and every file changed by a
  commit since the start point, whether the agent changed it or not. Files that git ignores are not listed.
- Each row has git's state letter (`M` modified, `A` added, `D` deleted, `R` renamed, `?` untracked) and marks:
  `●` edited by the agent, `⏱` changed before the session (its uncommitted diff then also holds those earlier
  changes), `✓` committed, with no uncommitted change now.
- Commits: a file that a commit touched has an arrow; the arrow unfolds the file to one row per commit since the
  start point, newest first. The file's own row is its uncommitted diff; while one of its commits is selected, the file's row carries a weaker
  mark. A commit's
  diff is git's own diff: staged and unstaged changes together, a merge commit against its first parent, an untracked
  file as its whole content added. Commits are read when a file is unfolded, not with the list.
- **Diff**, **File** and **Both** (the control above the right side) choose what shows: the diff, the file as it is on
  disk (a deleted file shows a message), or the two side by side. Drag the divider in **Both** to resize the panes.
  The choice and the divider's place are kept for all sessions. A row of **Files** or **Other files** opens in
  **File**; **Diff** or **Both** can still be chosen there, and the diff pane says `No changes.` for a file without any.
- **Text size**: **Left Ctrl + mouse wheel**, **Left Ctrl + `+` / `-`** and **Left Ctrl + `0`** work here as in the chat
  (70–200 %), on the text of the diff and the file; the list keeps its size. The size is separate from the chat's, the
  same for all sessions, and remembered. When it is not 100 % the header shows it on a button; a click resets it.
- The file on show follows the disk: when it changes, including an atomic save, its content and, with
  **Uncommitted** selected, its diff are read again in place, keeping the scroll positions. A file that you are editing
  with unsaved changes keeps your text: the panel says **Changed on disk** and offers **Refresh**. The selected file's
  rows in the other sections have a weaker mark, so its commits are one click away.
- The list follows the disk by itself: an edit, a new or deleted file, a commit, a branch switch or a reset in a listed
  repository shows after about 3 s, whoever made it, without a loader and without moving what you look at; **Files**'
  colours follow with it. This happens only while the panel is on screen and the app window is visible, and at once when
  the window gets the focus. A repository that takes long to check is checked less often (the pause is 10 times the
  check's duration, 60 s at most). A change that git's status does not show (an already modified file changed again, a file git
  ignores, a new or deleted empty folder) does not redraw the list; the file on show is watched by itself. The list is
  also read again at the end of a turn, after a save and with ⟳.
- The field above the list filters all sections by path (**Files**: only the folders read so far) and, from 2
  characters, finds text in the files of the other two sections as they are on disk; `Ctrl/Cmd+F` finds text in the diff or the file on show. See [Search](#search).
- `Esc` steps back, one thing per press: a confirmation, the list overlay, the filter, the find bar, the maximised
  view, and last it hides the panel. `Ctrl/Cmd+A` selects the text of the pane that has the focus.
  In the editor `Esc` only closes its search.
- Limits: a diff up to 2 MB (a larger one says so; **File** still works) and at most 20000 lines shown, 2000
  files per repository. Git is only read: nothing is written to a repository (not even `index.lock`), and a
  repository's config cannot make the app run an fsmonitor hook, an external diff, a textconv driver or a signature
  check (clean and process filters such as git-lfs still run). In a partial clone a commit's diff may show git's
  error instead of fetching the missing objects.
- A file outside the session's folder is not opened from a link without your confirmation; the files of the list
  are shown without it (they are in a listed repository, or the agent edited them). A binary file inside the
  folder skips the preview and goes straight to the usual open behaviour. A plain-text `file://` URL is not linked. Paths on a network
  location (NFS, SMB, mapped drives) are never checked or read automatically and are not linked; file text from the agent
  never makes the app touch one.

### Editing files

**Edit** in the head of the panel opens the file on show in an editor, in **File** view, or in **Both** when that is
chosen. Markdown is edited as source. While you edit, the head has **Save** (`Ctrl/Cmd+S`), **Refresh** and
**Cancel** (which asks before it discards changes). `Ctrl/Cmd+F` opens the editor's own search, `Esc` closes that
search, and `Tab` indents as the file already does.

- **What can be edited**: UTF-8 text up to 2 MB. Otherwise **Edit** is greyed and its title says why: a file over 2 MB,
  a file that is not text or not valid UTF-8, a deleted file. A save keeps the BOM and the line ends; in a file with
  mixed line ends an unchanged line keeps its own and a new line gets LF.
- **The disk check**: **Save** and **Refresh** first read the file again and compare its bytes with those your edit
  started from. **Refresh** writes nothing.

  | On disk | Save | Refresh |
  |---|---|---|
  | unchanged | writes your text | "Up to date" |
  | changed in other places | merges both and writes | merges into the editor, not saved yet |
  | changed in the same places | writes nothing, shows conflicts | shows conflicts |
  | deleted | asks before it creates the file again | says so |
  | not a text file or over 2 MB now | asks before it overwrites it | says so |

  Without unsaved changes the editor takes the new text by itself. Undo goes back past a merge, and the next **Save**
  then merges again.
- **Conflicts**: the editor holds your lines; a box above them shows the disk's lines with **Mine**, **Disk** and
  **Both** (yours, then the disk's). The head counts the conflicts left and steps through them. **Save** and **Refresh**
  wait until none is left. `Ctrl/Cmd+Z` takes a choice back.
- **Without git**: the merge uses `git merge-file` on private copies; no repository is needed and none is written. When
  both you and the disk changed the text and git is not there, fails or takes over 10 s, the panel shows the difference
  and asks for the whole file: **Keep mine** or **Take disk**. Then **Save** writes.
- **Unsaved changes** stay in memory while you look at other files or sessions, with their undo history, and their rows
  are marked `✎`. Quitting, closing the window, **View → Reload** and deleting the last session they were made in ask
  first. **They are lost** without a question if the window's page crashes, if you reload it from inside the developer
  tools, or if the app is killed. Nothing unsaved is kept on disk.
- **Writing**: the new text goes to a temporary file in the same folder, which then replaces the file. A file with
  hard links, with another owner, or that cannot be replaced that way is written in place. A rename does not keep access
  lists, extended attributes, or on Windows alternate data streams and the Hidden and System attributes. A change made
  in the instant between the last comparison and the write is overwritten.
- **Backups**: before a write in place the old content is copied to `edit-backups` in the app's settings folder (see
  [Finding the Copilot CLI](#finding-the-copilot-cli) for its path), and the copy is removed afterwards. It stays
  when the old content could not be put back after a failed write, or another program wrote the file meanwhile (the
  error names the copy), and when the app dies during the write. The app never clears that folder.

## Delegated sessions

A session can ask for a new session dedicated to one task, a *delegated* (child) session. Unlike a subagent, a child is
an ordinary session: it appears in the list, you can open it, read what it did, keep talking to it, and resume it later.

- **`create_session(name, task, agent?, model?, reasoning_effort?, folder?, prompt?, context?, command?)`** is called
  by the parent. `reasoning_effort` is one of the efforts the chosen model offers (`low`, `high`…), `folder` is an
  absolute path (default: the parent's folder), `prompt` is the child's own prompt part, `context` is
  `default` (200k) or `long_context` (1M), and `command` may only be `copilot` with plain arguments, which are added
  after the command the parent itself runs; anything else is refused with "Not sent: …". A card appears in the
  parent's view with the full task (read-only) and every other value editable: the **Name** the child is created with
  (its relay name gets the usual suffix, and that is also its Copilot name), the folder with a **Change…** button (the
  system folder picker), **Context**, **Agent** and **Model** (the parent's lists), **Reasoning effort**, the own
  prompt part and the **Copilot command** (see "A command per session"), with **Approve** and **Reject**. The
  **Reasoning effort** select lists the efforts of the model chosen on the card and changes with it. A child that keeps
  the parent's model starts at the parent's current effort (when the parent did not ask for one); with another model
  it starts at that model's default. The dialog **New session** has the same fields (one shared form), without the
  task. A value the parent filled is marked "from <parent>", and a command it wrote says it runs when you approve and
  lists, in full, the arguments it added (the command field is one line and can hide its end). A value that could not
  be taken (a missing or network folder, a bad command, an unknown agent, model or effort) falls back to the default,
  with a note under its field. A folder on a network location (a UNC path, a mapped drive, a network mount) is never
  looked at before you approve, as anywhere else in the app: it gets its own note. When the child runs in another
  folder, the parent is told so.
  **Every creation needs your click**: there is no "always allow", and no model or message can answer the card. The
  parent is marked `!` in the list, and an OS notification fires if the window is not focused. The tool returns at
  once; the outcome arrives later as a message from `relay`, so the parent can keep working. If the child's Copilot
  does not start (a mistyped command, say), the picked folder was removed, or the child's lists refuse the card's agent
  or model, the card says why and stays open: fix the value and **Approve** again, or **Reject**. The parent hears
  nothing until then. The agent and model lists on the card are the parent's; a child in another folder can offer
  other agents, which shows only after **Approve**.
  A parent can propose any `copilot` flag, including ones that widen what the child may do without asking: the
  card's warning and your **Approve** are the guard. An argument already in the parent's command line reaches
  Copilot twice, and which one wins is Copilot's rule. The arguments are appended to the parent's whole command line
  as text, so a line that ends in a pipe or a comment sends them to the last program or into the comment instead of
  Copilot; the card shows the whole line.
  `folder`, `prompt`, `context` and `command` need the broker of this version: use **Update and restart broker** in
  Settings. With an older broker the tool has none of them (only `name`, `task`, `agent` and `model`), and the same
  goes for `reasoning_effort`.
- **The child** gets only its task, not the parent's history, so the parent has to put the context it needs in the
  task. If `model` is left out, the child uses the parent's current model. If `agent` is left out, it uses the
  default Copilot agent; the parent's agent is not inherited. An agent or model the parent's session does not offer
  falls back to the default, with a note on the card. A child appears in the list without taking you away from what is
  on screen. It can create children of its own, to any depth; there is no limit on their number.
- **`report_result(text)`** is called by the child, once, when it is done. It has no recipient: the broker knows
  the parent. The report wakes the parent as a "from …" bubble and is kept on disk until the parent's prompt has
  started, so it survives a parent that is busy or closed, a broker restart and an app restart. A rare duplicate is
  possible; a lost report is not. After the report, `send_message` works between parent and child as with any other
  session; `list_sessions` marks "your parent" and "your child" with their current names.
- **Linking existing sessions.** When you ask a session in the chat to take another open session as its sub-session,
  it calls **`adopt_session(name)`**; to end the link to one of its direct children, **`release_session(name)`**.
  Either shows a card in the parent's view, **Link sessions** or **Unlink sessions**, with the child's name and its
  folder (or its task), with **Approve** and **Reject**; as for a new session, nothing changes without your click.
  Only an open desktop-app session that has no parent (or whose parent was deleted) can be adopted, and never one of the caller's ancestors. An
  adopted child is a sub-session like any other (the tree, closing, reopen cards, the delete dialog, `report_result`),
  except that it was given no task: it still owes its parent a report, so its parent gets the "ended without
  reporting" notice if it ends without one, and the quit question counts it. A released child becomes a top-level session and keeps its own sub-sessions; reports it
  already sent are still delivered. The parent is told the outcome; an open child is told when the link is made or ended. A card whose answer did not reach the
  broker keeps its buttons; one the broker no longer has (after a broker restart, or when one of the two sessions
  went away) says "This request is no longer pending."
- **Actions on your request.** When you ask a session in the chat to do one of these things, it can do it for itself or
  for one of its **direct children** (no other session: not a grandchild, a sibling or its parent). `name` is the
  child's name; without it the session acts on itself. The descriptions tell the model to use them only when you asked.
  - **`insert_input(text, name?)`** puts the text in the target's message box, after what is typed there (a space or a
    line break between them), e.g. `/rename better-name`. Nothing is sent and there is no card: your Enter is the
    approval, and you can edit the text first. The target must be open.
  - **`close_session(name?)`** closes the target (it must be open), its open sub-sessions with it; all stay
    resumable. A child that is working is stopped.
  - **`set_pinned(pinned, name?)`** pins or unpins the target in the session list (open or closed). Pins live only in
    the window, so a session that already is pinned (or unpinned) gets no card: the session is told so at once. Only a main session can be pinned: a
    request to pin a sub-session is refused without a card.
  - **`delete_session(name?)`** deletes the target from disk (open or closed). The card lists its sub-sessions as the
    delete dialog does, each with **Delete too** (unchecked by default); the ones you keep are closed and stay
    resumable. There is no second dialog after **Approve**.

  Close, pin/unpin and delete each show a card in the view of the session that asked (**Close a session**, **Pin a
  session**, **Unpin a session**, **Delete a session**) with **Approve** and **Reject**; nothing happens without your
  click. The tool returns at once. The outcome ("Pinned …", "The user rejected …", "Could not …") reaches the session
  that asked as a line from relay that **does not start a turn**: it is shown in its chat and given to the model with
  your next prompt, so a pin costs no extra request. A session that closes or deletes itself waits until its current
  turn has ended (it first sees its tool's answer), and is told nothing after that. The card is checked again on
  **Approve** (the target may have closed or gone). An unanswered card comes back after a window reload; one the broker
  no longer has (after a broker restart) says "This request is no longer open." These tools need the broker of this
  version: use **Update and restart broker** in Settings.
- **Messages wait for you.** A message that arrives in the chat of an open session does not start a turn there; it waits
  in a list above the message box, oldest first, each row with the sender's name, the time and the first line (a click
  shows the whole text). There are four kinds, each with its own list:
  **Replies from sub-sessions (N)** (what a direct child sends its parent with `report_result` or `send_message`),
  **Orders from parent (N)** (a `send_message` from the session's parent), **Other sessions (N)** (a `send_message`
  from any other session) and **Your messages (N)** (a message of yours that arrives while a turn is running: typed
  in the chat's own message box, or sent from the relay GUI; a message of yours to an idle session starts a turn as
  before). The broker's own notices and the first task of a new sub-session are never held. **Approve** puts the
  message at the end of the chat's queue, like a message you typed while it was busy: if the session is idle the turn
  starts at once; if it is working, the queue delivers the message at the end of the turn, or during the turn when
  **Deliver queued messages during a turn** is on. **✕** discards it. The list shows `⏸ N` next to the session: for an
  open chat it counts all its lists; for a session without an open view it comes from the broker, counts replies from
  sub-sessions, orders from the parent and messages from other sessions (never your own messages) and ignores the
  switches. Your own messages are held only during a turn, and after it they wait for **Approve** like the rest; the
  ones you typed live only in the window and are lost when it closes. All other messages are kept by the broker until
  the chat takes them (the prompt starts, or ✕), so they survive reloading the window and reopening the session.
  In the status bar, after **Approve:**, four checkboxes switch the kinds on and off: **Sub-session replies**,
  **Parent orders**, **Other sessions** and **My messages while busy**. All are on by default and stored per chat.
  A kind that is switched off is delivered at once, as before (the messages already held move to the queue, in
  order); with a kind switched off, its messages that were still waiting in the queue when the session closed are
  delivered again to the queue, without an approval, when it opens, instead of being lost. Holding the messages of
  other sessions, of the parent and from the relay GUI needs the broker of this version: use **Update and restart
  broker** in Settings. An older broker delivers those messages without holding them; messages typed in the chat's
  own message box are still held, and replies from sub-sessions are held as before. Deleting a session in the app
  also makes the broker forget the messages kept for it; they are not delivered again.
- **Permissions.** A child starts with no automatic approvals beyond the relay tools, and asks like any other session, unless its
  Copilot command allows more (a flag the parent proposed, or the parent's own command, which the child inherits; see
  above).
  While it waits, it has a `!` in the list and an OS notification fires if the window is not focused. Nothing is
  answered for you.
- **Sessions without relay tools.** A session whose custom agent (`.github/agents`, `~/.copilot/agents`, an
  organisation agent) leaves the relay server out of its `tools:` list can read relay messages but cannot answer them.
  The app notices this on a prompt that answers a relay message, and on one you type in a child that has not
  reported yet, and adds a note to that prompt: the session's last message of the turn goes to the sender as its
  answer, so it should end the turn with the result. After such a turn a card under the reply asks
  **This session has no relay tools. Send this reply to "<S>" as its report?** (as a message, for a reply that is
  not a report): **Send** forwards it, to the parent as the child's report the first time and as a message after
  that, to any other session as a message; **Don't send** drops it. Waiting cards come back when the session
  reopens and after a restart of the app (they are kept in `fallback-pending.json` in the app's data folder). The
  **Forwarded replies** switch after **Approve:** (shown for such a session, and while a forward waits) turns the
  card off for that session, and the reply then goes at once; the default for all
  sessions is **Approve forwarded replies of sessions without relay tools** in Settings → Sessions (on). It needs the
  broker of this version. Sessions with the default agent, or an agent that lists the relay tools, are unchanged.
  The list marks such a session with a dim `↪`, and `↪ N` (in the warning colour) while N forwards wait. The
  Communication panel shows `↪ app` on a row the app forwarded and a `↪` pill on the node of such a session. Which
  sessions have no relay tools is kept in `fallback-state.json` in the app's data folder; with the relay off in
  Settings no session is marked.
- **No isolation.** By default a child works in **the parent's folder and on its branch**; the parent can propose
  another folder and you can change it on the card. There is still no worktree or sandbox. Children that edit files can get in each other's way or in the
  parent's.
- **Budget.** Messages between a parent and its child have their own budget of 12, refilled by a human prompt in
  either session; reports and relay notices are charged to nothing. It is `maxAgentMessagesPerPair` in the broker's
  `relay.config.json`.
- **The tree.** In the list, a child sits indented under its parent when both are in the same folder group, otherwise
  it shows "child of …". Beside its title, a session view has its parent (`↑`) and a button with
  the number of its children, of those working now and of those waiting for your answer (`!`). The button opens the list of children over the chat (a dot for
  the state, `!` while a child waits for your answer, ✓ once it has reported, +N for its own children); a click on a name opens that session, and a click
  outside the list, Esc or the button closes the list. Names are unique and permanent:
  `<base>-<6 hex>`, the suffix derived from the session, so an old name never points to another session.
- **Closing.** Closing a session closes its open children with it, at every depth; **Close all sub-sessions** in the
  header closes only the children. They all stay resumable and nothing closes by itself. Reopening a parent does not
  reopen its children. Only a child whose Copilot process dies while it is open (a crash or kill, not a close, a
  reload or quitting the app) and that has not reported sends the parent one "ended without reporting" notice, which
  wakes it. A deliberately closed child sends nothing; the tree shows it closed, and a session whose process died is
  shown with a red ring.
- **Messages to a closed relative.** A `send_message` from a parent to a closed child, or from a child to its closed
  parent, shows a reopen card in the sender's view. **Approve** resumes the session and delivers every queued message (an order from a parent to its closed child is then
  held in the child's list **Orders from parent** like any other order, so it waits for a second approval there);
  **Reject** drops them and tells the sender. The sender is told at once that the message waits. An unanswered card
  comes back after a window reload, a restart or a broker restart; a card whose answer did not reach the broker keeps
  its buttons.
- **Deleting.** A session with sub-sessions is deleted through a dialog that lists them as a tree, each with its own
  **Delete too** box (unchecked by default). The ones you keep are closed and stay resumable; one whose parent was
  deleted shows "parent deleted". Sessions that disappear from disk outside the app (terminal, Copilot's cleanup)
  leave the tree after the next complete refresh of the list.
- **Reloading the window** (**View → Reload**, Ctrl+R) stops delegated sessions, after a confirmation, because a
  reloaded window cannot show their cards. Waiting requests for a new session are dropped too. Stopped children stay
  resumable. With no child open, no waiting request and no unsaved file changes, a reload asks nothing.
- **Quitting** while a child has not reported, or with unsaved file changes (see [Editing files](#editing-files)), asks
  for confirmation; **Cancel** keeps everything running. Children are never resumed automatically.
- `create_session`, `report_result`, `adopt_session`, `release_session`, `insert_input`, `close_session`,
  `set_pinned` and `delete_session` exist only for sessions opened in this app, not for terminal sessions or sessions
  started from the broker's web GUI.
- **Known limitations.** The efforts a model offers come from the account's model list; an account that offers only
  `auto` shows no efforts at all, so real per-model effort lists are still to be checked on an account with more
  models.
  The **Agent** list of the **New session** dialog is exact only when a session is open in the chosen folder. A model
  the dialog lists can still be refused by the new session (a folder or policy difference): the dialog stays open with
  the reason.

## Session prompts

Every session's Copilot gets a system prompt made of up to three parts, joined by a blank line (empty parts are
left out):

- **Default part** (Settings): for every session. Its built-in text encourages the session to delegate specialised,
  self-contained work (research, spec & plan, implementation, tests, review, Tilt / build) to child sessions with
  `create_session`, with a self-contained task, and to do small things itself. Only sessions with copilot-relay on get
  the built-in text (it names relay tools); a text of your own applies always. Emptying it in Settings means no
  default part; "Restore default" goes back to the built-in text. A "" saved by a version before the built-in text is
  dropped once at start, as those versions saved the empty field on every Settings save.
- **Child part** (Settings): only for child sessions, delegated or adopted. Its built-in text tells the child to
  finish with `report_result`, exactly once, and to use `send_message` only to ask its parent something. Emptying it
  in Settings means no child part; "Restore default" goes back to the built-in text.
  After updating the app, restart the broker (Settings -> "Update and restart broker") so the new adopted-child rule
  and notes apply.
- **Own part**: written per session, in the **Setup** dialog.

**Templates** (Settings) are named texts for the own part. Picking one *copies* its text into the editor: it is not
linked, so editing or deleting a template later changes no session.

**Where you edit the own part:**

- On creation: **New session** opens the editor before Start, under the start fields (name, folder with **Change…**,
  which opens the system folder picker, context, agent, model, reasoning effort; the folder of an existing session
  cannot be changed); a forked session starts with a copy of its source's own part.
- On a child's card: the card that asks you to approve a new child has the editor, so you can add to the child's
  prompt before you click **Approve**. It can start with the parent's proposed prompt, marked "from …".
- In a running session: the **Setup** button, with the session's own part and its Copilot command. **Save** gives a
  new prompt to the running session at once; a new command opens the session again on a `copilot` started with
  that command (the one it leaves keeps serving other sessions), and the conversation stays as it is in its view. It is
  refused while a turn runs.

Changes in **Settings** (default part, child part, templates) reach a session at its next start; running sessions
are not restarted. A child's part is also taken at the start after it is adopted (and dropped after it is released).

The prompt reaches Copilot as an instructions folder under the app's data folder, which the app names in the
session's options (the SDK's `instructions.directories`) and removes when the session closes; nothing is written
to `~/.copilot`. Your own `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` is passed on to Copilot as it is.

**Every child reports.** A delegated child and an adopted child both owe their parent a `report_result`; one that
ends without it gets its parent the "ended without reporting" notice, and the quit question counts it.

## Schedules

**⏰** in the sidebar opens **⚙ Settings → Schedules**, where you define jobs: a command line that runs on a schedule.
Sessions keep running while the window is open. Jobs run **only while the app is open**: there is no background service, and
runs that fall in a time the app was closed are skipped, not caught up later.

- **A job** is a name, a schedule, a command line, a folder, environment variables, a timeout and a notify mode.
  The schedule is a preset (every N minutes, every N hours, every day at a time, some weekdays at a time) or a
  custom 5-field cron expression, in your local time zone; the form shows the next three run times. The command is
  one line run by the system shell (`/bin/sh -c` on Linux and macOS, `cmd.exe` on Windows) in the job's folder, so
  `python3 report.py --project X` or `./run.sh a b` both work. The timeout is 10 minutes unless you set it (1 to
  1440); after it the whole process tree is killed and the run is marked `⏱ timeout`. On Linux and macOS, when the
  script exits, anything it left running in the background (e.g. `./server &`) is stopped after 1 second, so a job
  can't start a long-lived process. On Windows the tree is only stopped while the script itself is still running
  (timeout, quit, delete): once it has exited, its process ID could already belong to another program.
- **One run per job at a time.** A due time while the previous run is still going is recorded as `⏭ skipped`.
  **▶ Run now** starts a run at once. Different jobs run in parallel. Quitting the app kills running jobs and
  records them as `aborted`; deleting a job kills its run and removes its history and secrets.
- **The run page** shows the status, trigger, start, duration and exit code, the script's summary and details
  (Markdown), and stdout and stderr (the last 64 KB of each, with **Copy**). Below it is the job's history, the last
  20 runs. Click a job's last run in the list, or a notification, to open it.

### How a script reports its result

A script that knows nothing about the app works unchanged: exit code 0 is a success, anything else a failure, and
the summary is the last line of stdout. To give a run its own summary, write to the file the app passes in. Every
run gets these variables, on top of the app's own environment and the job's variables:

- `JOB_RESULT`: the path of an empty file the script may write its result to;
- `JOB_NAME`: the job's name;
- `JOB_RUN_ID`: this run's id.

The result file can hold:

- **plain text**: the first non-empty line is the summary, the whole text the details;
- **a JSON object** with `summary` (string, shown in the notification), optional `details` (string, Markdown) and
  optional `notify` (`true` or `false`: notify about this run or not). Other keys are ignored.

The exit code still decides success; the result file only provides the text. If the file starts with `{` but isn't
valid JSON, it is used as plain text and the run page shows the parse error. Examples:

```bash
echo "3 new PRs" > "$JOB_RESULT"
```

```powershell
'{"summary":"3 new PRs","notify":true}' | Set-Content $env:JOB_RESULT
```

```python
json.dump({"summary": "3 new PRs", "details": "- #12 …"}, open(os.environ["JOB_RESULT"], "w"))
```

The same help, with copy buttons, is in the job form under **How a script reports its result**.

### Notifications

A finished run shows a desktop notification: `✓ <name>`, `✗ <name>` or `⏱ <name>` with the run's summary.
Skipped runs never notify. Each job picks when:

| Notify | success, no result | success with a result | failed or timeout |
|---|---|---|---|
| **Always** (default) | yes | yes | yes |
| **When there is a result or an error** | no | yes | yes |
| **Failure only** | no | no | yes |
| **Never** | no | no | no |

"With a result" means the script wrote something to `$JOB_RESULT`. On success, a JSON result's `notify` overrides
the table for that run: `true` notifies, `false` stays silent. On failure the job's setting applies. Runs stopped by
quitting the app (`aborted`) never notify, since the app is closing. Every run is in the history either way.

### Files and secrets

Jobs, secrets and history are stored in the `userData` folder (see [Finding the Copilot CLI](#finding-the-copilot-cli)):
`jobs.json`, `job-secrets.json` and `job-runs.json`. The app creates and changes jobs only through this page: there is
no relay, MCP or session path to them. Like any app setting, the files can still be edited by a program running as
your user; a saved job that doesn't have the expected shape is skipped and reported at the top of the page.

Mark a variable **secret** to keep its value out of `jobs.json`. It is encrypted with the system keychain (Electron
`safeStorage`) and stored in `job-secrets.json`. The form never shows it again, only `•••• (set)` and **Replace**.
Secret values must be at least 4 characters, and they are replaced with `••••` in stdout, stderr, the summary, the
details and the notification. Without a keychain (e.g. Linux with no keyring) secrets can't be saved, and the form
says so. Put secrets in variables, never in the command line.

Each run gets a private temp folder (`copilot-sessions-job-<random>`, mode 0700) holding the result file. It is
removed when the run ends.

### Azure DevOps

A script reaches Azure DevOps the way it would from a terminal. The app passes its own environment on, so after
`az login` in a terminal the `az` CLI works from a job too. Or put a personal access token in a secret variable such
as `AZURE_DEVOPS_EXT_PAT`, which `az devops` reads by itself.

## Hooks

**⚙ Settings → Hooks** defines Copilot's own hooks: a script or a prompt that Copilot runs at an event of a session,
such as before a tool call or when the agent finishes. The app only writes the hook files, Copilot runs them, so they
work in the terminal too. Run so far on Linux only: Windows (PowerShell) and macOS are not checked yet.

- **The scope** is **All repositories** or one repository, out of the folders the app knows. Each scope has one file of
  the app, `copilot-relay.json` in `~/.copilot/hooks/` (or `$COPILOT_HOME/hooks/`) or in the repository's
  `.github/hooks/`, and a folder `copilot-relay/` beside it with the texts of the prompts and their helper `prompt.sh`.
  A repository's files are meant to be committed; the app does not commit them. No other hook file is changed: hooks
  from other files, plugins and policy are listed below the app's own, read-only.
- **A hook** is an event, a name, a script or a prompt, typed in the form or taken from a file, a matcher on the events
  that have one (a regular expression that must fit the whole tool name on the tool events) and a timeout (30 seconds
  unless you set it, 1 to 600). A typed script has a `bash` and a PowerShell field; one is enough, but a script with only
  PowerShell cannot run on Linux and macOS (on `preToolUse` it blocks tools there, see below). A `.sh` file runs in
  bash, a `.ps1` file in PowerShell, any other file directly, so on Linux and macOS it must be executable (`chmod +x`;
  in a repository, commit it that way): the app does not save or switch on one that is not. Commands run in the
  repository's root, outside a repository in the session's current folder. A prompt's file is UTF-8 text and is read each
  time the hook runs, so an edit of it needs no save.
- **The switch** in front of a hook turns it off and keeps it in the file. Deleting the last hook removes the file.
- **A hook edited outside the app** has a mark in the list when it may run something else than the section shows, for
  example a changed command or an `env` added by hand. In a repository, whose file may come from anyone, such a hook
  cannot be switched on until you open it with **Edit** and save it: the save writes the item anew, with only what the
  form shows. You can always switch it off and delete it, unless `.github/hooks` is a link that leads outside the
  repository. One that is already on runs, marked or not.
- **Repository hooks also run in folders you have not trusted.** This is how Copilot treats the app's sessions, with or
  without this section. A repository can define hooks in three places: `.github/hooks/`, `.github/copilot/settings.json`
  and `.claude/settings.json`. Look at all three in a repository you cloned before you start a session in it.

### Events

A prompt is text added to the session. It is offered only on the events whose output can add text:

| Event | When | What a prompt does |
|---|---|---|
| `sessionStart` | a session starts or is resumed | adds its text once, at the start, not at a resume |
| `userPromptSubmitted` | a message is sent, in subagents too | adds its text to the message's context |
| `preToolUse` | before a tool runs | adds its text to the context |
| `postToolUse`, `postToolUseFailure` | after a tool succeeded or failed | adds its text to the context |
| `agentStop` | the agent finishes, in subagents too | makes it go on with the text as the next message, once per stop |
| `subagentStart` | a subagent starts | adds its text to the subagent's context |
| `subagentStop` | a subagent finishes | makes it go on with the text, once per stop |
| `notification` | Copilot sends a notification | adds its text as a message of its own |
| `permissionRequest`, `userPromptTransformed`, `preCompact`, `errorOccurred`, `sessionEnd` | see the form | no prompt, only a script |

Models may ignore instructions given at the tool events. An `agentStop` prompt costs at least one more model call per
turn, and one more for each subagent that finishes, as `agentStop` fires for them too; a `subagentStop` prompt costs one
per subagent. When several hooks on `agentStop` ask the agent to go on, Copilot uses the text of the last one only;
texts added to a message's context are all used.

**`preToolUse` can block tools.** A script denies a call by printing
`{"permissionDecision":"deny","permissionDecisionReason":"why"}`. A script that fails or cannot run denies it too: its
file is missing or not executable, or it has no command for the system, as a script with only PowerShell on Linux and
macOS (the list marks these; it does not mark a script with only `bash` on Windows). In a repository's committed hook this blocks the tools of everyone whose system cannot
run it or who lacks the file; the form warns about a script with only PowerShell and about a file outside the
repository. According to Copilot's help, a script that runs into its timeout lets the call through. A prompt is no
guard: when its file is missing, no text is added and the tool runs.

### When a change takes effect

A new session reads the files as they are. Sessions open in the app read a change without a restart: at once when idle,
otherwise when the turn ends. The next message waits for that, 5 seconds at most. If a session could not read the change,
the section says so, and the change applies to new sessions. Some cases take longer:

- a `sessionStart` prompt has no effect on a session that has already started;
- while background agents run, the old hooks still apply; the change is read once the session is idle;
- a message delivered while a turn runs still gets the old hooks. This happens only with one of the options **Deliver
  queued messages during a turn** and **Send messages during a turn to Copilot at once (steering)**, both off by default:
  without them a message sent during a turn waits in the window and goes out after it, with the new hooks;
- sessions of the relay's web page and in a terminal take the change when they start again.

### Hooks and the cache keeper

The cache keeper's turns (keep-alive prompts and the compaction, see [copilot-relay](#copilot-relay)) are not yours, so
a hook should not make the agent work in them. While such a turn runs, the app keeps an empty file named after the
session's ID in `~/.copilot/copilot-relay/pings/` (or under `$COPILOT_HOME`), and the hooks of this section check it:

- **skipped:** every prompt, and scripts on `userPromptSubmitted`, `userPromptTransformed`, `agentStop` and
  `notification`;
- **not skipped:** scripts on the other events. `preToolUse` and `permissionRequest` are guards, and a `preCompact`
  script may keep a copy of the history before the compaction.

On Windows, a script on one of the four skipped events that starts another program does not pass its input on to that
program while a keeper turn of another session runs. Read the input in PowerShell itself (`[Console]::In.ReadToEnd()`).

Hooks defined elsewhere run in the keeper's turns. An `agentStop` hook of your own that makes the agent go on should
check the file itself, in bash:

```bash
input=$(cat)
id=$(printf '%s' "$input" | grep -o '"sessionId": *"[^"]*"' | head -1 | cut -d'"' -f4)
[ -n "$id" ] && [ -e "${COPILOT_HOME:-$HOME/.copilot}/copilot-relay/pings/$id" ] && exit 0
# from here on use "$input": stdin is read
```

or in PowerShell (not run yet):

```powershell
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$copilot = if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $env:USERPROFILE '.copilot' }
if ($payload.sessionId -and (Test-Path (Join-Path $copilot "copilot-relay/pings/$($payload.sessionId)"))) { exit 0 }
```

A hook under a Claude Code event name (`Stop`) gets `session_id` instead of `sessionId`.

## Search

The filter field above the session list also searches the messages of your sessions: your messages and the agent's
replies in the main thread, and relay messages without their sender header. Matches appear under the list as
snippets; click one to open the session at that message, or click the session to open it at the first match.
Tool output, Thinking blocks and what sub-agents do are not searched.

Message search starts at 2 characters. It shows up to 3 snippets per session and covers up to 50 sessions (the heading
says `50+` when there are more). It reads the stored history, which holds the Markdown source of the agent's replies,
while a session's find bar reads what is rendered: a query with Markdown syntax in it (`**`, a link's URL) can match in
the history and not in the view. Keep-alive prompts and their replies are not searched.

In a session, `Ctrl+F` (`Cmd+F` on macOS) opens a find bar over its messages. `Enter` goes to the next match,
`Shift+Enter` to the previous one, `Esc` closes the bar.

The file browser, in its panel, has the same two searches. The field above its list keeps the files whose path contains the text
(in **Files** only among the folders read so far), and lists, as **In files** at the end of **Git changes**, the matches in
the text of the files of **Git changes** and **Other files** and of those the agent edited: up to 3 snippets with their line
numbers per file, for the first 50 files. Click one to open the file there, with the find bar on the match (a Markdown
file opens as source). Only these files are searched, not the whole session folder, and only as they are on disk
now: removed lines and older commits are not found, and binary files and files over 20 MB are skipped. Paths on a
network location are not read, nor is a file whose path leads through a link to a file outside its repository (for a
file outside any repository: to any other file).

`Ctrl+F` (`Cmd+F`) there opens a find bar over the diff or the file on show; in **Both**, over the pane you clicked
last (the diff at first). It searches what is shown: a rendered Markdown file as rendered, a long diff only in the
20000 lines shown. A match does not span lines, except in rendered Markdown. It counts up to 20000 matches.

## Run

Requires Node.js `^20.19.0 || >=22.12.0` (what the Copilot SDK needs) and an installed, signed-in Copilot CLI
(`copilot --version`, `copilot login`).

```bash
cd electron
npm install
npm start
```

From the repo root, run `npm run app:install` once and then `npm run app`. Run `npm run app:install` again after a
pull that changes the packages.

The editor is CodeMirror, bundled by `npm run build-editor` into `renderer/vendor/editor.js` (with
`editor.LICENSES.txt`). Both are build output and not committed. `npm start`, `npm run dist` and the UI checks build
them; without the packages the build says to run `npm run app:install`.

Checks, from the repo root: `npm test` runs the unit tests. `node scripts/ui-check/run.mjs [name…]` runs the UI checks
(all, or the named ones): it starts the real app against a scripted Copilot, the SDK double: the app loads the fake
SDK module (`electron/test/fixtures/sdk/scripted-sdk.mjs`, through `COPILOT_RELAY_SDK_MODULE`, which a packaged app
ignores) and starts the scripted runtime (`electron/test/fixtures/sdk/scripted-runtime.mjs`) as its Copilot command,
which plays the scenarios of `electron/test/fixtures/scenarios/`. It drives the window in each activity panel mode a
check lists and exits with 1 if one fails. A check listed as a known failure (`knownFailure: { item, match }`: its
backlog item and a RegExp of the failure it explains) prints `known` when it fails with a message `match` finds and
does not fail the run; any other failure prints `FAIL`, and a pass prints `ok?`: both fail the run, so that the
item is looked at again. The last line counts the results and gives the time. It copies the relay client into `electron/` first, as `npm start` does. On Linux the app runs under Xvfb
(`xvfb-run`); all checks take about 4 minutes. On Windows it runs on your desktop while you work, out of your way: its
window is off the screen, is never activated and has no taskbar button, and its notifications only go to its log (the
checks set `COPILOT_RELAY_UI_CHECK=1`; a packaged app ignores it). Two checks still write to the clipboard
(`header-more-menu`, `header-session-id`). Four POSIX-only checks pass there without checking anything
(`new-session-start-stopped`, `new-session-start-deadline`, `signal-kills-copilots`, `files-edit-reload-late`), and `changes-opened` leaves out
its symlink part (a symlink needs a privilege on Windows); the run prints `ok` for them, not `skip`. All checks take
about 10 minutes on Windows.

The first `npm start` downloads the Electron binary (about 100 MB, from GitHub). Behind a corporate proxy, set
`HTTPS_PROXY`, or point `ELECTRON_MIRROR` at an internal mirror, e.g. `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`.

## Slash commands and agents

Type `/` in the prompt box for a popup of the CLI's commands, your skills and the app's own commands. A command only
counts as the first word of the prompt. If the session has custom agents, an agent picker appears in the composer next to Send;
`/agent [name]` opens it or switches directly. `/rename <name>` renames the session without sending a message.
Commands the CLI handles itself (such as `/context`) are not stored in the session history, so their bubbles get no
Fork/Delete actions and don't count as turns.

## Prebuilt downloads (Windows, Linux)

The [Desktop app workflow](../.github/workflows/desktop.yml) builds:

- Windows: `Copilot-Sessions-Setup-<version>.exe` (installer, per-user, no admin rights needed) and
  `Copilot-Sessions-Portable-<version>.exe` (single file, no install).
- Linux: `Copilot-Sessions-<version>-x86_64.AppImage` (`chmod +x`, then run) and `Copilot-Sessions-<version>-amd64.deb`.

To publish a release, push a tag: `git tag v0.2.0 && git push origin v0.2.0`. The files are attached to the
GitHub Release for that tag. **Run workflow** in the Actions tab builds the same files as workflow artifacts,
without a release.

The builds are **not code-signed**. Windows SmartScreen shows "Windows protected your PC". Click **More info**,
then **Run anyway**. Company policies may block unsigned installers; the portable `.exe` is often easier to run.

To build locally, run `npm run dist:win` on Windows or `npm run dist:linux` on Linux. Output goes to `electron/dist/`.

## Finding the Copilot CLI

The app runs `copilot` from `PATH`. On macOS and Linux it reads `PATH` from your login shell, so Homebrew, npm
global and `~/.local/bin` installs are found even when the app is started from the Dock or a desktop launcher.
If Copilot still isn't found, open **⚙ Settings** and enter its command. The command is a line that may carry
arguments; the system shell runs it, and the app adds `--headless --no-auto-update --port 0` at its end (Copilot
then serves the app's sessions on a port it prints), so it must be one command that takes them. A path with spaces
is quoted (`"C:\Program Files\...\copilot.exe"`) or given alone (an absolute path
to an existing file works unquoted). A wrapper script must pass its arguments on (`exec copilot "$@"`). On Windows
the shell is `cmd`, where only double quotes group an argument: write `--allow-tool "shell(dotnet:*)"`, not
`'shell(dotnet:*)'` (Copilot would get the quotes and refuse the rule). Typical paths:

| OS | find it with | typical path |
|---|---|---|
| Windows | `where copilot` | `C:\Users\you\AppData\Roaming\npm\copilot.cmd` or `...\WinGet\Links\copilot.exe` |
| macOS | `which copilot` | `/opt/homebrew/bin/copilot` |
| Linux | `which copilot` | `~/.local/bin/copilot` |

The `COPILOT_PATH` environment variable works too, and is such a line as well.

**A command per session.** In the dialog of a new session, or later in the session's **Setup**, a session can have its
own Copilot command. It replaces the Settings command for that session; empty means the Settings command. The card
that approves a delegated child has the same field: it starts with the parent's command, and what it holds when you
approve becomes the child's command (cleared: the Settings command). If a session's command is broken, repair it
from **Setup** on the dead view. A start that does not answer within 60 seconds fails; a command that stops by
itself shows its own message, and that is where to look first.

On Linux and macOS, when the app stops a Copilot process (once nothing has used it for 5 minutes, or when the app
quits) it ends Copilot's whole process group, so a process one of its tools left running in that group (a
dev server put in the background) stops then, not when its own session closes.

**⚙ Settings** lists its sections on the left. Each change is saved at once, a typed text when you leave its field or close
the window; there is no Cancel.

Settings are stored in Electron's `userData` folder:
`%APPDATA%\copilot-relay-desktop` on Windows, `~/Library/Application Support/copilot-relay-desktop` on macOS,
and `~/.config/copilot-relay-desktop` on Linux.

## Notes

- **Don't use the same session in the app and in a terminal at the same time.** Both processes would write to
  the same session state. Close it in one place before resuming it in the other.
- **Close** takes the session off the app's `copilot` process, which stops once nothing has used it for 5 minutes.
  A session that has had a prompt stays and can be resumed later, from the app or with `copilot --resume <id>`; one
  closed before its first prompt is removed (Copilot keeps a session only from its first turn).
- Every prompt uses premium requests, the same as in the terminal.
- The app talks to Copilot through `@microsoft/copilot-sdk` 2.0.1, which needs a Copilot CLI that speaks its
  protocol version: a start with one that does not says what to update: the CLI, the app, or either when it cannot tell. Tested with Copilot
  CLI 1.0.119.
