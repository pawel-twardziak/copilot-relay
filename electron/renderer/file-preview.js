// The file browser, the panel beside the chat (the "changes" tenant of its slot). Its list has three sections: Files, the
// tree of the session folder, read folder by folder (TreeStore, TreeModel, TreeList); Git changes, the files changed in
// the session's repositories with their commits (main's changes:* records, ChangesList); Other files, opened or edited
// outside the session folder. One element for the window: app.js attaches it to the active view's row while that
// view's slot shows it on screen, and detaches it otherwise (nothing read or watched then). This file holds the state.
// Diff, File and Both choose the panes: the diff, the file on disk, or the two side by side; the file on show is
// watched, and the list follows the disk by itself (changes-poll.js). Edit puts an editor in the file pane
// (file-edits.js keeps the edits, editor/ is the editor). The field above the list filters it by path and finds text in
// the files of the last two sections; Ctrl+F finds text in the diff or the file on show (pane-find.js). Loaded before
// app.js; app.js calls createFilePreview once.
// File and diff text reach the DOM only as textContent, as escaped highlight.js output, or through md() (marked +
// DOMPurify).
"use strict";

const LINE_H = 18; // px, must match .fp-code line-height in style.css
const OVERSCAN = 40; // extra lines rendered above and below the viewport in the windowed view
// ChangesModel.locate compares paths as the main process's platform does (the renderer has no process.platform)
const PLATFORM = /^win/i.test(navigator.platform) ? "win32" : "other";
const PREFS_KEY = "copilot-sessions.changes.v1"; // { view, ratio, scale } of the right side, for all sessions

/** reveal(v): the app puts Changes on screen in v's slot (attach follows when v is the active view); hide(v): the
 *  app hides v's panel (Esc in the browser, its »/✕). memory: the session's stored record (PanelMemory): get(id) gives
 *  it ({} when none), set(id, patch) merges into it and stores it; the browser keeps `listFolded` and `maximized` there,
 *  what it showed when it left the screen: `sel`, `link` (the file of Files or Other files on show, with its line) and
 *  `filter`, and `sections` (the folded ones). */
function createFilePreview({ api, h, md, onStatus, reveal, hide, memory }) {
  const el = document.querySelector("#file-preview");
  const home = el.parentNode; // where the element waits while detached
  const itemsEl = el.querySelector(".fp-items");
  const SECTIONS = ["files", "git", "other"];
  const sectionEl = Object.fromEntries(SECTIONS.map((name) => [name, itemsEl.querySelector(`[data-section="${name}"]`)]));
  const bodyEl = Object.fromEntries(SECTIONS.map((name) => [name, sectionEl[name].querySelector(".fp-sec-body")]));
  const filterEl = el.querySelector(".fp-filter");
  const loadingEl = el.querySelector(".fp-loading");
  const nameEl = el.querySelector(".fp-name");
  const pathEl = el.querySelector(".fp-path");
  const panesEl = el.querySelector(".fp-panes");
  const diffEl = el.querySelector(".fp-diff");
  const splitEl = el.querySelector(".fp-split");
  const content = el.querySelector(".fp-content");
  const mdBtn = el.querySelector('[data-act="md"]');
  const editBtn = el.querySelector('[data-act="edit"]');
  const editingBtns = ["save", "edit-refresh", "cancel"].map((act) => el.querySelector(`.fp-head [data-act="${act}"]`));
  const editBar = el.querySelector(".fp-edit-bar");
  const editDisk = editBar.querySelector(".fp-edit-disk");
  const editBarBtn = editBar.querySelector("button");
  const wholeBtns = ["keep-mine", "take-disk"].map((act) => editBar.querySelector(`[data-act="${act}"]`));
  const conflictsEl = el.querySelector(".fp-conflicts > span");
  const conflictBtns = ["conflict-prev", "conflict-next"].map((act) => el.querySelector(`[data-act="${act}"]`));
  const editNote = editBar.querySelector(".fp-edit-note");
  const scaleBtn = el.querySelector('[data-act="scale"]');
  const viewEl = el.querySelector(".fp-view");
  const bothBtn = viewEl.querySelector('[data-view="both"]');
  const listEl = el.querySelector(".fp-list");
  const listBtn = el.querySelector('[data-act="list"]');
  const prevBtn = el.querySelector('[data-act="prev"]');
  const nextBtn = el.querySelector('[data-act="next"]');
  const confirmEl = el.querySelector(".fp-confirm");
  const errEl = h("div", { class: "fp-error", hidden: true });
  el.querySelector(".fp-head").after(errEl);
  const confirmPath = el.querySelector(".fp-confirm-path");

  let view = null; // the SessionView the browser is attached to; null while detached
  let data = null; // the last list of dataOf's session: { repos, loose, opened }; kept while detached, for the next show
  let dataOf = null;
  // what the trees read, for all session folders; a change draws the list of the view on show again
  const store = TreeStore.create({ read: api.treeRead, status: api.treeStatus, onChange: (cwd) => cwd === view?.cwd && drawSoon() });
  const opens = new Map(); // session id -> the rels of its open folders
  // the selection: section ("files", "git" or "other"), key (a ChangesModel.key: of a Git changes row with its repository's
  // root, else key(null, absolute path); findRow(sel) gives its file) and version ("uncommitted" or a commit's sha)
  let sel = null;
  // "change": a Git changes row is on show (cur is its file); "file": a row of Files or Other files, or a link's file
  // without a row; null: nothing
  let mode = null;
  // the view this showing asks for, "diff", "file" or "both" (ChangesModel.viewFor, or a click on the control); null
  // with nothing on show. `shown` is the view on show: `want`, but the diff for Both while the panes have no room for
  // it (a search hit's file instead: the hit is a place in it)
  let want = null;
  let wantKind = null; // the kind of row `want` was given for (ChangesModel.viewFor)
  let shown = null;
  let bothRoom = true; // the panes area is CHANGES.bothMin wide or more
  let overlay = false; // the folded list shows over the panes (a panel under CHANGES.listFoldAt: ☰)
  let diffOf; // the selection whose diff the diff pane holds or reads; undefined: none (null is a selection too)
  const diskNewer = new Set(); // keys of the files changed on disk since the list was read: their flags are older
  const collapsed = new Set(); // `${sessionId}\n${root}` of the folded groups
  const unfolded = new Set(); // `${sessionId}\n${key}` of the files that show their commits
  // key -> "loading", { error } or the file's commits, for the list on show; every list answer empties it
  const commitCache = new Map();
  let cur = null; // { path, line, result, note } of the file on show; in "change" mode the selected row's file; set by setCur
  const edits = FileEdits.create({ api, load: loadEditor, ask: (text) => confirm(text), onChange: editChanged, onSaved: () => view && turnEnded(view), onQuestion: showQuestion, platform: PLATFORM });
  let editOn = null; // the edit of the file on show, also while its pane is hidden
  let editorIn = null; // the edit whose editor the file pane holds
  let editStarting = false;
  let marked = "[]"; // the edits with unsaved changes as the list shows them
  let mdSource = false;
  let pending = null; // { view, href, base } waiting for the user's answer to the confirmation
  let fullText = null; // text of the windowed (plain tier) file on show, for Select all + copy
  let allSelected = false;
  let seq = 0; // a newer read or selection, an attach, a detach or another session makes older content answers stale
  let diffSeq = 0; // a newer diff request (another version, a refresh) makes older diff answers stale
  // a newer list request, a detach or another session makes an older list, and the commits read for it, stale
  let listSeq = 0;
  let refreshSeq = 0; // a newer refresh makes older refreshes stale
  let readingSeq = -1; // the listSeq of a list being read: the disk is not checked meanwhile
  let listError = null; // the error of the last list read, null when it came
  // the search for the filter's text in the listed files: its query ("": none), and its state (ChangesList.renderHits)
  let hitsQuery = "";
  let hitsState = null;
  let hitsSeq = 0; // a newer text, a new list, a detach or another session makes older answers stale
  let hitsTimer = null;
  let findPane = "diff"; // what Ctrl+F searches when both panes show: the one you last worked in since the selection
  // session id -> { files, git, other, diff, file }: the scroll positions of the list's sections, the diff pane and the file pane when the
  // session's browser left the screen (null: that pane was hidden); in memory only
  const scrolls = new Map();
  // an attach's scroll positions still to apply ({ seq, armed, files, git, other, diff, file }): armed once the list picked the
  // restored selection (seq is then that selection's), each applied once its part is drawn (restoreScroll) and then
  // null; a newer selection or a link (seq) leaves the rest unapplied
  let restore = null;
  // the last scroll event's position of the list, of the diff pane's content and of the file pane's scroller: a
  // snapshot taken once the view is off screen already (a session switch, », a tenant switch hide it first) reads 0
  const lastScroll = new WeakMap();
  let prefs = { view: "diff", ratio: 0.5, scale: 1 };
  try {
    prefs = ChangesModel.parsePrefs(localStorage.getItem(PREFS_KEY));
  } catch {}

  const dirOf = (p) => p.slice(0, Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1) || p;
  const baseName = (p) => p.split(/[/\\]/).pop() || p;
  const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const absPath = (root, rel) => ChangesModel.abs(root, rel, PLATFORM);
  /** An error goes into the browser while it is on screen, else to the status line. */
  const fail = (text) => {
    if (el.hidden) return onStatus(text);
    errEl.textContent = text;
    errEl.hidden = false;
  };
  /** What the file pane holds. An editor taken out keeps its scroll position for its next showing. */
  function setContent(...nodes) {
    editorIn?.handle.keepScroll();
    editorIn = null;
    content.replaceChildren(...nodes);
  }
  const message = (text) => setContent(h("div", { class: "fp-msg" }, text));
  const fileScroller = () => content.querySelector(".fp-scroll, .fp-md");
  for (const body of Object.values(bodyEl)) body.addEventListener("scroll", () => lastScroll.set(body, body.scrollTop), { passive: true });
  diffEl.addEventListener("scroll", () => diffEl.firstChild && lastScroll.set(diffEl.firstChild, diffEl.scrollTop), { passive: true });
  content.addEventListener("scroll", (e) => lastScroll.set(e.target, e.target.scrollTop), { capture: true, passive: true });
  /** The scroll position of `pane` (`of`: the content it scrolls): read while the browser is laid out, else its last
   *  scroll event's (0: none for that content). */
  const scrollOf = (pane, of) => (el.checkVisibility() ? pane.scrollTop : (lastScroll.get(of) ?? 0));
  const isMd = (r) => /\.(md|markdown)$/i.test(r?.name ?? "") && r.tier === "highlight";
  /** The head's buttons for the file on show. The Markdown toggle: for a Markdown file while the file pane shows it. */
  const syncHead = () => {
    mdBtn.hidden = content.hidden || !!editOn || !isMd(cur?.result);
    mdBtn.textContent = mdSource ? "Show rendered" : "Show source";
    syncEdit();
  };
  const setHeader = (name, path) => {
    nameEl.textContent = name;
    pathEl.textContent = pathEl.title = path; // cut with an ellipsis: the whole path in its title
    syncHead();
  };
  /** What is on show: mode `m`, in the view the stored one gives for a row of `kind` (ChangesModel.viewFor). Leaving
   *  both modes drops the file and the diff on show. */
  function setMode(m, kind) {
    mode = m;
    want = m ? ChangesModel.viewFor(prefs.view, kind) : null;
    wantKind = kind;
    shown = fit(want);
    if (m == null) {
      fullText = null;
      setContent();
      setCur(null);
      diffEl.replaceChildren();
      diffOf = undefined;
      watch(null);
    }
    setPanes();
  }
  /** The panes of `shown`; the diff pane reads the selection's diff when it first shows for it. */
  function setPanes() {
    const diff = shown === "diff" || shown === "both";
    diffEl.hidden = !diff;
    content.hidden = shown === "diff"; // with nothing on show it has the note "Pick a file."
    splitEl.hidden = shown !== "both";
    diffEl.style.flex = shown === "both" ? `0 0 ${prefs.ratio * 100}%` : "";
    viewEl.hidden = shown == null;
    for (const b of viewEl.querySelectorAll("button")) b.classList.toggle("active", b.dataset.view === shown);
    syncHead();
    if (diff && diffOf !== sel) loadDiff(sel?.version);
    find.sync();
  }
  /** The view on show for `v`: Both only while the panes have room for it. */
  const fit = (v) => (v === "both" && !bothRoom ? (wantKind === "hit" ? "file" : "diff") : v);
  /** `shown` again from `want` (the room for Both changed); the file is drawn when its pane comes back. */
  function refit() {
    const wasHidden = content.hidden;
    shown = fit(want);
    setPanes();
    if (wasHidden) paintFile();
  }
  /** A click on the control: this showing's view, and the stored one for the next showings. */
  function setView(v) {
    prefs.view = v;
    savePrefs();
    want = v;
    refit();
  }
  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  };
  /** The panes' text size (CSS zoom) and its button, which shows only when the size is not 100 %. */
  function applyScale() {
    el.style.setProperty("--fp-scale", String(prefs.scale));
    scaleBtn.textContent = `${Math.round(prefs.scale * 100)} %`;
    scaleBtn.hidden = prefs.scale === 1;
    // more or fewer lines fit now: the windowed view and the find bar follow a scroll
    for (const p of [diffEl, content.querySelector(".fp-scroll")]) p?.dispatchEvent(new Event("scroll"));
    editorIn?.handle.measure();
  }
  /** dir: 1 bigger, -1 smaller, 0 back to 100 %. */
  function changeScale(dir) {
    if (el.hidden || !confirmEl.hidden) return;
    prefs.scale = UiState.stepScale(prefs.scale, dir);
    savePrefs();
    // a line is not exactly LINE_H at every size (Chromium rounds the zoomed line height), which adds up in a long
    // text: the line at the top stays by its share of the height. (The windowed view places its lines by LINE_H.)
    const texts = [diffEl.querySelector(".dv"), content.querySelector(".fp-flat")].filter((t) => t?.offsetHeight > 0);
    const places = texts.map((t) => t.closest(".fp-diff, .fp-scroll").scrollTop / t.offsetHeight);
    applyScale();
    texts.forEach((t, i) => (t.closest(".fp-diff, .fp-scroll").scrollTop = places[i] * t.offsetHeight));
    content.querySelector(".fp-scroll")?._placeMark();
  }

  // --- the session folder ---------------------------------------------------------------------------------

  const treeOf = () => (view ? store.get(view.cwd) : null);
  /** The rel of an absolute path in the session folder on show, null outside it. */
  const relOf = (path) => (view ? TreeModel.relIn(treeOf(), view.cwd, path, PLATFORM) : null);
  const inside = (path) => relOf(path) != null;
  const openDirs = () => opens.get(view.sessionId) ?? opens.set(view.sessionId, new Set()).get(view.sessionId);
  /** The selection of a file in Files, by its rel. */
  const treeSel = (rel) => ({ section: "files", key: ChangesModel.key(null, absPath(view.cwd, rel)), version: "uncommitted" });
  const pathOf = (key) => ChangesModel.parseKey(key)?.rel ?? "";

  // the disk changes also without a turn's end: while the panel is on screen and the window is visible, the
  // repositories' signature is asked, and the list is read again, quietly, when it differs from the one drawn
  const poll = ChangesPoll.create({
    ask: () => api.changesSignature(view.sessionId, view.cwd, store.repos(view.cwd)),
    // a read on its way would be dropped by a newer one, and with a disk that keeps changing none would be drawn
    canAsk: () => !!view && !view.opening && !document.hidden && readingSeq !== listSeq,
    onDifference: () => view && turnEnded(view),
  });
  addEventListener("focus", () => poll.kick());
  document.addEventListener("visibilitychange", () => document.hidden || poll.kick());

  /** What a row's diff depends on besides its file: its repository and git's letter. */
  const gitFacts = (at) => {
    const found = findRow(at);
    return `${found?.root ?? ""}\n${found?.file?.state ?? ""}`;
  };
  let diffText = null; // the text of the diff drawn in the diff pane (its rows are replaced by any other answer)
  let diffFacts = ""; // gitFacts of the diff the diff pane holds or reads

  let drawing = false;
  /** One redraw of the list for the changes of this moment. */
  function drawSoon() {
    if (drawing) return;
    drawing = true;
    queueMicrotask(() => {
      drawing = false;
      if (!view) return;
      if (data && sel?.section === "other" && !findRow(sel)) followCur();
      renderList();
      if (mode === "file" && diffOf === sel && gitFacts(sel) !== diffFacts) {
        // git's states came after the diff of a file of Files, or changed: the diff is another one now
        if (diffEl.hidden) diffOf = undefined;
        else loadDiff("uncommitted", true);
      }
    });
  }

  function toggleDir(rel) {
    const dirs = openDirs();
    if (!dirs.delete(rel)) {
      dirs.add(rel);
      store.open(view.cwd, rel);
    }
    renderList();
  }

  /** Opens the folders above a file of Files, from the top, then brings the selected row into view. */
  async function revealRel(rel) {
    const v = view;
    const mine = sel;
    for (const dir of TreeModel.parents(rel)) {
      openDirs().add(dir);
      await store.open(v.cwd, dir);
      if (view !== v) return;
    }
    if (sel !== mine) return;
    renderList();
    bodyEl.files.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }

  // --- editing --------------------------------------------------------------------------------------------

  let editorLoad = null;
  /** The editor's bundle, at the first edit: the app's start does not pay for it. A failed load is tried again. */
  function loadEditor() {
    editorLoad ??= new Promise((resolve, reject) => {
      const script = h("script", { src: "vendor/editor.js" });
      const failed = () => {
        script.remove();
        editorLoad = null;
        reject(new Error("The editor could not be loaded."));
      };
      script.onerror = failed;
      script.onload = () => (globalThis.FileEditor ? resolve(globalThis.FileEditor) : failed());
      document.head.append(script);
    });
    return editorLoad;
  }

  /** One file under two paths? A session folder can be reached through a link, an edit has the real path. */
  const sameFile = (a, b) => {
    if (ChangesModel.samePath(a, b, PLATFORM)) return true;
    const rel = relOf(a);
    return rel != null && ChangesModel.samePath(rel, relOf(b) ?? "", PLATFORM);
  };
  const unsavedPaths = () => edits.unsaved().map((edit) => edit.path);
  /** For ChangesModel.otherRows: a file with unsaved changes always has a row somewhere, so one of this session, or of none
   *  that still exists, that Files does not list is offered to Other files. */
  const otherOptions = () => {
    const isOurs = ({ sessions }) => !sessions.length || sessions.includes(view.sessionId);
    const inFiles = (path) => inside(path) && TreeModel.lists(treeOf(), relOf(path), PLATFORM);
    const unsaved = edits.unsaved().filter((edit) => isOurs(edit) && !inFiles(edit.path)).map((edit) => edit.path);
    return { unsaved, platform: PLATFORM };
  };
  /** All rows of Other files. */
  const allOther = () => ChangesModel.otherRows(data, inside, otherOptions());
  /** The edit of a path of the list. (One without changes ends when its file leaves the screen.) */
  function editOf(path) {
    const known = [...(editOn ? [editOn.path] : []), ...unsavedPaths()].find((p) => sameFile(p, path));
    return edits.get(known ?? path);
  }

  /** `next` is the file on show, null for none: its edit comes on screen with it, and the one before leaves. */
  function setCur(next) {
    cur = next;
    const edit = cur && editOf(cur.path);
    if (edit) cur.path = edit.path;
    if (edit !== editOn) {
      if (editOn) edits.leave(editOn.path);
      editOn = edit;
      if (edit) {
        watch(edit.path); // whatever a read of it comes to
        edits.diskChanged(edit.path); // it was not watched before
        if (shown === "diff" && (sel?.version ?? "uncommitted") === "uncommitted") showFile();
      }
    }
    syncHead();
  }
  /** The file pane alone for this showing; the stored view stays. */
  function showFile() {
    want = "file";
    refit();
  }

  /** `typed`: the user changed the text, in the session on show. */
  function editChanged(path, typed) {
    const edit = edits.get(path);
    if (!edit && editorIn?.path === path) editorIn = null; // ended, its editor is gone
    if (editOn?.path === path) {
      editOn = edit;
      if (edit && typed) edit.sessions.add(view.sessionId);
      syncHead();
      syncWhole();
    }
    if (typed && !sel && mode === "file") sel = curSel(); // it may have a row now
    syncMarked();
  }
  /** The list again when other files have unsaved changes, or the same ones of other sessions. */
  function syncMarked() {
    const now = JSON.stringify(edits.unsaved());
    if (now === marked) return;
    marked = now;
    drawSoon();
  }

  /** A save or refresh left conflicts, or the question about the whole file: both are in the file pane. */
  function showQuestion(path) {
    if (editOn?.path === path && content.hidden) showFile();
  }

  /** The difference above the editor while the whole file is asked for. */
  const wholeEls = new WeakMap(); // Edit.whole -> its element
  function syncWhole() {
    if (!editorIn) return;
    const { whole, handle } = editorIn;
    const old = content.querySelector(".fp-whole");
    if (whole && !wholeEls.has(whole)) {
      const parsed = DiffView.parse(FileEditor.diffText(handle.text(), whole.base.text));
      const diff = DiffView.render(parsed, h);
      const limit = DiffView.LINE_LIMIT;
      const cut = parsed.lines.length > limit ? `; only the first ${limit.toLocaleString("en-US")} lines are shown` : "";
      wholeEls.set(whole, h("div", { class: "fp-whole" }, [
        h("div", { class: "fp-whole-legend" }, `- mine, + on disk${cut}`),
        h("div", { class: "fp-whole-diff", tabindex: "0", role: "region", "aria-label": "Mine against the disk" }, [diff]),
      ]));
    }
    const next = whole ? wholeEls.get(whole) : null;
    if (next === old) return;
    old?.remove();
    if (next) content.prepend(next);
  }

  /** Why the file on show cannot be edited, null when it can. */
  function editRefusal() {
    if (!cur?.result) return cur?.note ?? "This file is still being read.";
    return cur.result.tier === "too-large" ? "Files over 2 MB cannot be edited." : cur.result.notEditable;
  }

  function syncEdit() {
    const refusal = editRefusal();
    editBtn.hidden = !cur || !!editOn;
    editBtn.disabled = editStarting || refusal != null;
    editBtn.title = refusal ?? "Edit this file";
    for (const b of editingBtns) b.hidden = !editOn;
    editBar.hidden = !editOn;
    if (!editOn) return syncConflicts(0);
    const { busy, bar, note, handle, whole } = editOn;
    const { conflicts, dirty } = handle.facts();
    const asking = !!whole || conflicts.length > 0;
    for (const b of [...editingBtns, editBarBtn]) b.disabled = busy || (asking && b.dataset.act !== "cancel");
    const disk = { changed: "Changed on disk", deleted: "Deleted on disk" }[bar] ?? "";
    if (editDisk.textContent !== disk) editDisk.textContent = disk;
    editBarBtn.hidden = bar !== "changed";
    for (const b of wholeBtns) b.hidden = !whole;
    syncConflicts(conflicts.length);
    const text = whole ? `Not merged: ${whole.reason}` : (note?.text ?? (dirty ? "Unsaved changes" : ""));
    if (editNote.textContent !== text) editNote.textContent = text; // a live region: read out at every write
    editNote.classList.toggle("err", !!whole || !!note?.error);
  }
  function syncConflicts(count) {
    for (const b of conflictBtns) b.hidden = !count;
    const text = count ? `${count} ${count === 1 ? "conflict" : "conflicts"} left` : "";
    if (conflictsEl.textContent !== text) conflictsEl.textContent = text;
  }

  /** The editor of the file on show, in the file pane, and its name in the head. */
  function showEditor() {
    setHeader(baseName(editOn.path), editOn.path);
    fullText = null;
    allSelected = false;
    if (find.isOpen && searchedPane() === "file") find.close(); // the editor has its own search
    if (editorIn === editOn) return;
    setContent(editOn.handle.dom);
    editorIn = editOn;
    syncWhole();
    editOn.handle.restoreScroll();
  }

  /** The first line in view of the file pane's source, 1 for anything else. */
  function previewLine() {
    const scroll = content.querySelector(".fp-scroll");
    if (!scroll?.checkVisibility()) return 1;
    // with all lines rendered a line is not exactly LINE_H at every size (see changeScale)
    const flat = scroll.querySelector(".fp-flat");
    const height = flat ? flat.offsetHeight / linesOf(cur.result.text).length : LINE_H;
    return Math.floor(scroll.scrollTop / height + 0.05) + 1;
  }

  async function startEdit() {
    const { path } = cur;
    const focused = document.activeElement;
    errEl.hidden = true;
    editStarting = true;
    syncHead();
    let edit = null;
    try {
      edit = await edits.start(path, view.sessionId);
    } catch (e) {
      if (cur?.path === path) fail(e.message);
    }
    editStarting = false;
    syncHead();
    if (!edit) return;
    if (cur?.path !== path) return edits.leave(path); // the user has moved on
    const line = previewLine();
    setCur(cur);
    if (shown === "diff") showFile();
    paintFile();
    edit.handle.showLine(line, "start");
    // the button is gone; a focus that the user moved elsewhere meanwhile stays
    if ([focused, document.body].includes(document.activeElement) || contains(document.activeElement)) edit.handle.focus();
  }

  /** The next (1) or previous (-1) conflict. By a key the focus goes on to its buttons: Tab in the text only indents. */
  function stepConflict(step, byKey) {
    if (content.hidden) showFile();
    editOn.handle.showConflict(step);
    if (byKey) editOn.handle.focusConflict();
    else editOn.handle.focus();
  }

  /** Save, Refresh, Cancel, or the choice for the whole file. A disabled or hidden button would lose the focus: it goes
   *  into the text. */
  function actOnEdit(act) {
    if (!editOn) return;
    const { path } = editOn;
    if (act === "cancel") {
      if (edits.cancel(path)) paintFile();
    } else if (act === "save") edits.save(path);
    else if (act === "keep-mine") edits.decide(path, "mine");
    else if (act === "take-disk") edits.decide(path, "disk");
    else edits.refresh(path);
    if (content.hidden) focusPane();
    else if (editOn) editOn.handle.focus();
    else focusPane();
  }

  // --- one file's content -------------------------------------------------------------------------------

  /** Text split into lines; one trailing newline does not make an extra empty line. */
  const linesOf = (text) => {
    const lines = text.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return lines;
  };

  /** Code with a line-number gutter that is not part of the selectable text. `windowed` renders only the lines
   *  near the viewport (fixed line height, one text node per side), which keeps 20 MB of plain text responsive;
   *  otherwise all lines are rendered, the gutter as one joined text. `id` names the content for the find bar. */
  function codeView(text, language, line, windowed, id) {
    const lines = linesOf(text);
    const n = lines.length;
    const gutter = h("pre", { class: "fp-gutter", "aria-hidden": "true" });
    gutter.style.minWidth = `${String(n).length + 2}ch`;
    const code = h("code");
    const mark = h("div", { class: "fp-mark" });
    const scroll = h("div", { class: "fp-scroll", tabindex: "0" });
    const box = h("div", { class: "fp-code" });
    const numbers = (from, to) => Array.from({ length: to - from }, (_, i) => from + i + 1).join("\n");
    let render = () => {};

    if (windowed) {
      const win = h("div", { class: "fp-win" }, gutter, h("pre", { class: "fp-text" }, code));
      box.style.height = `${n * LINE_H}px`;
      box.append(win, mark);
      let shown = "";
      let range = [0, 0];
      render = () => {
        const first = Math.max(0, Math.floor(scroll.scrollTop / LINE_H) - OVERSCAN);
        const last = Math.min(n, Math.ceil((scroll.scrollTop + scroll.clientHeight) / LINE_H) + OVERSCAN);
        if (shown === `${first}:${last}`) return;
        shown = `${first}:${last}`;
        range = [first, last];
        gutter.textContent = numbers(first, last);
        code.textContent = lines.slice(first, last).join("\n");
        win.style.top = `${first * LINE_H}px`;
        scroll._find.onRender?.();
      };
      const bringLine = (i) => {
        scroll.scrollTop = i * LINE_H - scroll.clientHeight / 2;
        render();
      };
      scroll._find = PaneFind.windowedSource(id, lines, code, scroll, gutter, { rendered: () => range, bringLine });
      let queued = false;
      scroll.addEventListener("scroll", () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          render();
        });
      });
    } else {
      gutter.textContent = numbers(0, n);
      const source = lines.join("\n");
      if (language && hljs.getLanguage(language)) {
        code.className = "hljs";
        code.innerHTML = hljs.highlight(source, { language, ignoreIllegals: true }).value;
      } else code.textContent = source;
      box.append(h("div", { class: "fp-flat" }, gutter, h("pre", { class: "fp-text" }, code)), mark);
      scroll._find = PaneFind.codeSource(id, code, scroll, gutter, LINE_H);
    }

    scroll.append(box);
    mark.hidden = !(line >= 1 && line <= n);
    /** The top of the marked line. With all lines rendered it is measured at its number (see changeScale). */
    const markTop = () => {
      if (windowed) return (line - 1) * LINE_H;
      const at = line === 1 ? 0 : numbers(0, line - 1).length + 1;
      const number = document.createRange();
      number.setStart(gutter.firstChild, at);
      number.setEnd(gutter.firstChild, at + 1);
      const r = number.getBoundingClientRect();
      return (r.top + r.height / 2 - box.getBoundingClientRect().top) / scroll.currentCSSZoom - LINE_H / 2;
    };
    scroll._placeMark = () => {
      if (!mark.hidden) mark.style.top = `${markTop()}px`;
    };
    // the caller attaches `scroll`, then calls reveal once it has a height; `keepTop` (a refresh) replaces the jump to the mark
    const reveal = (keepTop) => {
      scroll._placeMark();
      if (keepTop != null) scroll.scrollTop = keepTop;
      else if (!mark.hidden) scroll.scrollTop = Math.max(0, markTop() - scroll.clientHeight / 3);
      render();
    };
    return { scroll, reveal };
  }

  /** Rendered Markdown. Clicks stay inside the preview; images are not loaded, their alt text is shown. */
  function markdownView(text) {
    const box = h("div", { class: "fp-md", tabindex: "0" });
    // on top of md()'s rules for model-written HTML (model-html.js): a file's images are not loaded at all
    box.innerHTML = md(text, {
      FORBID_TAGS: ["img", "picture", "source", "video", "audio", "style", "svg", "math", "link", "object", "embed", "iframe", "image"],
      FORBID_ATTR: ["style", "srcset", "background", "poster", "src"],
    });
    for (const ref of box.querySelectorAll(".img-ref")) ref.replaceWith(h("span", { class: "img-alt" }, ref.dataset.alt ?? ""));
    box.addEventListener("click", (e) => {
      const a = e.target.closest("a[href]");
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute("href");
      if (!href || href.startsWith("#")) return;
      // like main's open:link: "notes2.md:42" (file:line) and "C:\x.md" (drive) are paths, not schemes
      if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(href) && !/^file:/i.test(href) && !/^[a-z]:[\\/]/i.test(href)) {
        api.openLink(view.cwd, href).catch((err) => fail(err.message));
        return;
      }
      const base = dirOf(cur.path);
      // main decodes percent escapes itself (resolveTarget), so the link text goes through as written
      openTarget(view, href, base).then((handled) => handled || api.openLink(base, href)).catch((err) => fail(err.message));
    });
    return box;
  }

  /** The one place that turns a read result into what is on screen. `keepScroll` (a refresh) keeps the scroll position. */
  function renderFile(result, line, keepScroll = false) {
    const top = keepScroll ? content.querySelector(".fp-scroll, .fp-md")?.scrollTop : undefined;
    const hadFocus = keepScroll && content.contains(document.activeElement); // replacing the node would drop the keyboard focus
    const refocus = () => {
      if (hadFocus) content.querySelector(".fp-scroll, .fp-md")?.focus({ preventScroll: true });
    };
    errEl.hidden = true;
    fullText = result.tier === "plain" ? result.text : null;
    setHeader(result.name, result.path);
    if (result.tier === "too-large") {
      return message(`${result.name} is ${sizeText(result.size)}, too large to preview (the limit is 20 MB). Use ↗ (Open in the system app).`);
    }
    if (isMd(result) && !mdSource) {
      const box = markdownView(result.text);
      box._find = PaneFind.markdownSource(`rendered\n${result.path}`, box);
      setContent(box);
      if (top != null) box.scrollTop = top;
      restoreScroll();
      return refocus();
    }
    const language = result.tier === "highlight" ? FileLinks.previewLanguage(result.name) : null;
    const { scroll, reveal } = codeView(result.text, language, line, result.tier === "plain", `file\n${result.path}`);
    setContent(scroll);
    reveal(top);
    restoreScroll();
    refocus();
  }

  /** "file" mode: cur cannot be shown (gone, or no longer text): its name and path stay, `text` says why. */
  function showUnavailable(filePath, text) {
    cur.result = null;
    cur.note = text;
    setHeader(baseName(filePath), filePath);
    paintFile();
  }

  /** Watch the file on show; a path main has not read (an old entry) is refused, which only means no refresh. */
  const watch = (filePath) => api.watchFile(filePath).catch(() => {});

  /** Show a file in the content pane without the confirmation (a loose file of the list). `my` is its selection's seq. */
  async function loadContent(my, filePath) {
    setMode("file", "nodiff");
    const v = view;
    let r;
    try {
      r = await api.readFile(v.cwd, filePath, { viewingCwd: v.cwd, confirmed: true });
    } catch (e) {
      if (my !== seq) return;
      setCur({ path: filePath, line: null, result: null, note: null });
      showUnavailable(filePath, readNote(e));
      return watch(cur.path); // it may come back
    }
    if (my !== seq) return;
    setCur({ path: r.path ?? filePath, line: null, result: r, note: null });
    watch(cur.path);
    if (notText(r)) showUnavailable(filePath, "This file is not a text file.");
    else {
      mdSource = false;
      setHeader(r.name, cur.path); // also while its pane is hidden
      paintFile();
    }
  }

  const notText = (r) => r.notText || r.outside || r.tier === "binary";

  const LEADS_OUT = "This path now leads to a file outside the session folder.";

  /** Read a path that should still be the file `expected` (a real path): unconfirmed; outside the session folder as
   *  confirmed only while its real path is `expected`, before and after that read. Resolves the read's answer, or
   *  { elsewhere: realPath } (nothing of that file) when the path now leads to another file outside the folder. */
  async function readSame(v, expected) {
    const same = (r) => ChangesModel.samePath(r.path, expected, PLATFORM);
    const r = await api.readFile(v.cwd, expected, { viewingCwd: v.cwd });
    if (!r.outside) return r;
    if (!same(r)) return { elsewhere: r.path };
    const again = await api.readFile(v.cwd, expected, { viewingCwd: v.cwd, confirmed: true });
    // swapped between the two reads
    if (again.path != null && !same(again)) return { elsewhere: again.path };
    return again;
  }

  /** Show an opened file's row (`recorded`: its real path when it was opened), read by readSame; when it leads
   *  elsewhere now the note shows, and after a click on the row (`ask`) the confirmation asks over it, as for a link.
   *  `my` is its selection's seq; `line` (a link's, restored) is marked, a Markdown file then shown as source. */
  async function loadOpened(my, recorded, ask, line = null) {
    setMode("file", "nodiff");
    const v = view;
    setCur({ path: recorded, line, result: null, note: null });
    mdSource = line != null;
    setHeader(baseName(recorded), recorded);
    paintFile(); // empty while it is read
    let r;
    try {
      r = await readSame(v, recorded);
    } catch (e) {
      if (my !== seq) return;
      showUnavailable(recorded, readNote(e));
      return watch(cur.path); // it may come back
    }
    if (my !== seq) return;
    if (r.elsewhere) {
      showUnavailable(recorded, LEADS_OUT); // what stays on Cancel, and all an automatic selection shows
      return ask && askConfirm(v, recorded, v.cwd, r.elsewhere);
    }
    if (notText(r)) return showUnavailable(recorded, "This file is not a text file.");
    setCur({ path: r.path, line, result: r, note: null });
    watch(cur.path);
    setHeader(r.name, cur.path);
    paintFile();
  }

  /** What the content pane shows of cur, when it shows. */
  function paintFile(keepScroll = false) {
    if (!mode || content.hidden || !cur) return;
    if (editOn) return showEditor(); // whatever the read said
    if (cur.result) return renderFile(cur.result, cur.line, keepScroll);
    fullText = null;
    if (cur.note) message(cur.note);
    else setContent(); // still reading
  }

  /** The note for a listed file that cannot be read, from the read's error. */
  const readNote = (e) => (/^File not found/.test(e.message) ? "This file is deleted." : e.message);

  /** "change" mode: read the selected row's file, also while its pane is hidden: main watches only a path it has read. */
  async function loadPaneFile(my, root, rel) {
    const v = view;
    const abs = absPath(root, rel);
    mdSource = false;
    fullText = null;
    watch(null);
    setCur({ path: abs, line: null, result: null, note: null });
    if (!editOn) setContent();
    paintFile();
    let r;
    try {
      r = await api.readFile(root, abs, { viewingCwd: v.cwd, confirmed: true });
    } catch (e) {
      if (my !== seq) return;
      cur.note = readNote(e);
      watch(cur.path); // it may come back
      syncHead();
      return paintFile();
    }
    if (my !== seq) return;
    const ok = !notText(r);
    setCur({ path: r.path ?? abs, line: null, result: ok ? r : null, note: ok ? null : "This file is not a text file." });
    watch(cur.path);
    paintFile();
  }

  // --- the split ----------------------------------------------------------------------------------------

  /** The divider drags with pointer capture, as dragPanel in app.js; the ratio is saved when it is let go. */
  function dragSplit(e) {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection while dragging
    try {
      splitEl.setPointerCapture(e.pointerId); // the moves still arrive outside the window
    } catch {}
    const startX = e.clientX;
    const start = diffEl.getBoundingClientRect().width;
    const total = panesEl.getBoundingClientRect().width;
    const move = (m) => {
      prefs.ratio = ChangesModel.clampRatio((start + m.clientX - startX) / total);
      diffEl.style.flex = `0 0 ${prefs.ratio * 100}%`;
    };
    const end = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", end);
      removeEventListener("pointercancel", end);
      el.classList.remove("fp-resizing");
      savePrefs();
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", end);
    addEventListener("pointercancel", end);
    el.classList.add("fp-resizing");
  }
  splitEl.addEventListener("pointerdown", dragSplit);

  // --- the panel's layout: the list column, ‹ ›, maximise, the room for Both ------------------------------

  /** The list column for the panel's width: folded under CHANGES.listFoldAt (☰ then shows it over the panes), else as
   *  the session stored it (☰); ‹ › while it is folded either way. Then Both for the panes' width. */
  function layoutList() {
    const width = el.offsetWidth;
    if (!view || !width) return; // detached or not laid out yet: the ResizeObserver comes back
    const small = width < UiState.CHANGES.listFoldAt;
    if (!small) overlay = false;
    const folded = small || !!memory.get(view.sessionId).listFolded;
    el.classList.toggle("list-folded", folded && !overlay);
    el.classList.toggle("list-overlay", overlay);
    listBtn.title = folded && !overlay ? "Show the file list" : "Hide the file list";
    prevBtn.hidden = nextBtn.hidden = !folded;
    syncSteps();
    const room = panesEl.offsetWidth >= UiState.CHANGES.bothMin;
    bothBtn.disabled = !room;
    bothBtn.title = room ? "" : "Needs a wider panel";
    if (room === bothRoom) return;
    bothRoom = room;
    if (want) refit();
  }
  new ResizeObserver(() => layoutList()).observe(el);

  /** ☰: a panel under CHANGES.listFoldAt shows or closes the overlay (not stored); a wider one folds or unfolds the
   *  column for the session (stored). */
  function toggleList() {
    if (el.offsetWidth < UiState.CHANGES.listFoldAt) overlay = !overlay;
    else memory.set(view.sessionId, { listFolded: !memory.get(view.sessionId).listFolded });
    layoutList();
  }
  /** The overlay goes (a pick, Esc, a click on the panes); a focus that was in the list stays in the panel. */
  function closeOverlay() {
    if (!overlay) return;
    const hadFocus = listEl.contains(document.activeElement);
    overlay = false;
    layoutList();
    if (hadFocus) el.focus({ preventScroll: true });
  }
  panesEl.addEventListener("pointerdown", closeOverlay);

  /** The selections ‹ › step through: the file rows of the selected row's section (Files with nothing selected) as the
   *  list draws them (commits and search hits are left out). */
  function stepSels() {
    if (!view) return [];
    const query = filterEl.value.trim();
    const section = sel?.section ?? "files";
    if (section === "files") return treeRows(query).filter((r) => r.type === "file").map((r) => treeSel(r.rel));
    const of = (key) => ({ section, key, version: "uncommitted" });
    if (section === "other") return otherRows(query).map((o) => of(ChangesModel.key(null, o.path)));
    const open = (root) => query !== "" || !collapsed.has(`${dataOf}\n${root}`); // filtering opens every group
    const { repos } = ChangesModel.filterData(data, query) ?? { repos: [] };
    return repos.filter((r) => open(r.root)).flatMap((r) => r.files.map((f) => of(ChangesModel.key(r.root, f.path))));
  }
  /** The selection ‹ (dir -1) or › (1) leads to, null at the ends; with nothing selected only › (the first file). */
  function stepTo(dir) {
    const sels = stepSels();
    const key = ChangesModel.step(sels.map((x) => x.key), sel?.key ?? null, dir);
    return sels.find((x) => x.key === key) ?? null;
  }
  function syncSteps() {
    if (prevBtn.hidden) return; // the column shows: the rows are walked only for the buttons
    prevBtn.disabled = !stepTo(-1);
    nextBtn.disabled = !stepTo(1);
  }
  /** ‹ or ›: the previous or next file of the section, as a click on its row. */
  function stepFile(dir) {
    const to = stepTo(dir);
    if (!to) return;
    select(to, { byClick: true });
    itemsEl.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }

  /** ⤢ in effect: the app gives the row's class (the session's stored `maximized`, a wide layout, the panel shown). */
  const maximized = () => !!el.parentNode?.classList.contains("changes-max");
  /** ⤢ on or off for the session (stored), which makes its slot state its own (setSlot: not the default, so another
   *  session's » leaves it); the views lay out again. */
  function setMaximized(on) {
    memory.set(view.sessionId, { maximized: on });
    view.setSlot({});
  }

  // --- the list -----------------------------------------------------------------------------------------

  /** The file of a selection: { section, path, root, rel, file, agent }; null for a row that is not listed. root, rel and
   *  file ({ state, uncommitted, committed… }) name it in its repository: null, its path and null for a file without git
   *  changes. A selection in Files always has one: its file may be gone. */
  function findRow(at) {
    if (!at || !view) return null;
    const { section, key } = at;
    const path = pathOf(key);
    if (section === "files") {
      const st = treeOf().status.files[relOf(path)];
      const file = st && { state: st.state, uncommitted: true, committed: false };
      return { section, path, root: st?.root ?? null, rel: st?.path ?? path, file: file ?? null, agent: false };
    }
    if (section === "other") {
      const row = allOther().find((o) => ChangesModel.key(null, o.path) === key);
      return row ? { section, path, root: null, rel: path, file: null, agent: row.agent } : null;
    }
    for (const r of data?.repos ?? []) {
      for (const f of r.files) if (ChangesModel.key(r.root, f.path) === key) return { section, path: absPath(r.root, f.path), root: r.root, rel: f.path, file: f, agent: false };
    }
    return null;
  }
  const gitRow = (key) => findRow({ section: "git", key });

  const treeRows = (query) => TreeModel.rows(treeOf(), { open: openDirs(), touched: TreeModel.touchedRels(data, treeOf(), view.cwd, PLATFORM), query });
  /** The rows of Other files ({ path, dir, name, agent, edit }), after the filter's `query`. */
  const otherRows = (query) =>
    allOther()
      .map((o) => ({ ...o, ...ChangesModel.openedLabel(o.path, null, PLATFORM) }))
      .filter((o) => ChangesModel.pathMatches(o.path, query));

  // a pointer is down in the list: a redraw would replace the pressed node, and the click would be lost
  let pressed = false;
  let redrawDue = false; // one was put off meanwhile
  function release() {
    if (!pressed) return;
    pressed = false;
    // after the click, which follows pointerup at once
    if (redrawDue) setTimeout(() => redrawDue && renderList());
  }
  itemsEl.addEventListener("pointerdown", () => (pressed = true), true);
  addEventListener("pointerup", release, true); // also when it is let go outside the window
  addEventListener("pointercancel", release, true);
  addEventListener("pointermove", (e) => e.buttons === 0 && release(), true); // a pointerup that never came
  addEventListener("blur", release); // the window's own

  function renderList() {
    if (!view) {
      for (const body of Object.values(bodyEl)) body.replaceChildren();
      return;
    }
    if (pressed) return void (redrawDue = true);
    redrawDue = false;
    // the nodes are replaced: the keyboard focus goes on to what stands for the same (data-focus), if it is still there
    const focused = itemsEl.contains(document.activeElement) ? document.activeElement.closest("[data-focus]") : null;
    const focusedIn = focused?.closest(".fp-sec").dataset.section;
    const query = filterEl.value.trim();
    const shut = memory.get(view.sessionId).sections ?? {};
    for (const name of SECTIONS) {
      sectionEl[name].classList.toggle("shut", !!shut[name]);
      sectionEl[name].querySelector(".fp-fold").textContent = shut[name] ? "▸" : "▾";
    }
    const at = findRow(sel);
    const edited = unsavedPaths();
    const unsaved = (path) => edited.some((p) => sameFile(p, path));
    // the selected file's rows in the other sections have the weaker mark
    const listed = at && data && at.section !== "git" ? ChangesModel.locate(data, at.path, PLATFORM) : null;
    const weakKey = (section) => (at && at.section !== section ? ChangesModel.key(null, at.path) : null);
    drawFiles(query, at, unsaved);
    drawGit(query, listed && ChangesModel.key(listed.root, listed.rel), unsaved);
    const other = otherRows(query);
    const onOther = {
      select(key) {
        closeOverlay();
        select({ section: "other", key, version: "uncommitted" }, { byClick: true });
      },
      forget: (path) => forgetOpened(path),
    };
    const rows = ChangesList.renderOther(other, { h, selKey: sel?.section === "other" ? sel.key : null, weakKey: weakKey("other"), unsaved, on: onOther });
    bodyEl.other.replaceChildren(...(rows.length ? rows : data ? [note(query ? "No matches" : "None")] : []));
    if (focused && !focused.isConnected) bodyEl[focusedIn].querySelector(`[data-focus="${CSS.escape(focused.dataset.focus)}"]`)?.focus({ preventScroll: true });
    syncSteps();
    restoreListScroll();
  }
  const note = (text, cls = "") => h("div", { class: `fp-tree-note${cls}` }, text);

  function drawFiles(query, at, unsaved) {
    const tree = treeOf();
    if (tree.network) return bodyEl.files.replaceChildren(note("Network folders are not read."));
    const on = {
      toggle: query ? () => {} : toggleDir, // the filter opens what it needs
      select(rel) {
        closeOverlay();
        select(treeSel(rel), { byClick: true });
      },
      more: (rel) => store.more(view.cwd, rel),
    };
    const rel = at && relOf(at.path);
    const isSel = at?.section === "files";
    const nodes = TreeList.render(treeRows(query), { h, selRel: isSel ? rel : null, weakRel: isSel ? null : rel, unsaved: (r) => unsaved(absPath(view.cwd, r)), on });
    if (tree.status.error) nodes.unshift(note(tree.status.error, " err"));
    if (query) nodes.push(note("Only opened folders are filtered."));
    bodyEl.files.replaceChildren(...nodes);
  }

  function drawGit(query, weakKey, unsaved) {
    const fold = (id) => `${dataOf}\n${id}`; // a group's root or a file's key
    const uncommitted = (key) => ({ section: "git", key, version: "uncommitted" });
    // a pick in the list's overlay closes it
    const on = {
      select(key) {
        closeOverlay();
        select(uncommitted(key), { byClick: true });
      },
      commit(key, sha) {
        closeOverlay();
        selectCommit(key, sha);
      },
      unfold(key) {
        if (!unfolded.delete(fold(key))) {
          unfolded.add(fold(key));
          if (!commitCache.has(key)) readCommits(key);
        }
        renderList();
      },
      toggle(root) {
        if (!collapsed.delete(fold(root))) collapsed.add(fold(root));
        renderList();
      },
    };
    const rows = ChangesList.render(ChangesModel.filterData(data, query), {
      h,
      sel: sel?.section === "git" ? sel : null,
      weakKey,
      isShut: (root) => collapsed.has(fold(root)),
      isUnfolded: (key) => unfolded.has(fold(key)),
      commitsOf: (key) => commitCache.get(key),
      unsaved,
      filtering: query !== "",
      on,
    });
    const hit = (target, place) => {
      closeOverlay();
      openHit(target, place);
    };
    const hits = data && hitsQuery ? ChangesList.renderHits(hitsState, { h, on: { hit } }) : null;
    if (hits) rows.push(hits);
    else if (data && query && !rows.length) rows.push(h("div", { class: "fp-empty" }, "No matches"));
    bodyEl.git.replaceChildren(...rows);
  }

  /** A section's header folds it, for the session (stored). */
  for (const name of SECTIONS) {
    sectionEl[name].querySelector(".fp-sec-head").addEventListener("click", (e) => {
      if (!view) return;
      const was = memory.get(view.sessionId).sections ?? {};
      memory.set(view.sessionId, { sections: { ...was, [name]: !was[name] } });
      renderList();
    });
  }

  // --- the filter field -----------------------------------------------------------------------------------

  const HITS_MIN = 2; // characters, as the message search above the sessions
  const HITS_DEBOUNCE_MS = 250;

  /** Looks for the filter's text in the files of the list, after a pause in the typing (`delay`). The caller redraws. */
  function scheduleHits(delay = HITS_DEBOUNCE_MS) {
    clearTimeout(hitsTimer);
    const my = ++hitsSeq;
    const query = filterEl.value.trim();
    if (query !== hitsQuery) hitsState = null; // the same text in a new list: the old hits stay until the answer
    hitsQuery = query.length >= HITS_MIN ? query : "";
    if (!hitsQuery || !data) return;
    hitsTimer = setTimeout(async () => {
      const files = []; // { key: the hit's selection, path and title (shown), item (main's) }
      const add = (section, key, path, title, item) => files.push({ key: { section, key, version: "uncommitted" }, path, title, item });
      for (const r of data.repos) for (const f of r.files) add("git", ChangesModel.key(r.root, f.path), data.repos.length > 1 ? `${r.name}/${f.path}` : f.path, absPath(r.root, f.path), [r.root, f.path]);
      for (const p of data.loose) if (inside(p)) add("files", ChangesModel.key(null, p), relOf(p), p, [null, p]);
      for (const { path } of allOther()) add("other", ChangesModel.key(null, path), path, path, [null, path]);
      let state;
      try {
        const r = await api.changesSearch(dataOf, query, files.map((f) => f.item), view.cwd);
        if (r.cancelled) return;
        state = { result: { ...r, files: r.files.map((f) => ({ ...f, key: files[f.id].key, path: files[f.id].path, title: files[f.id].title })) } };
      } catch (e) {
        state = { error: e.message };
      }
      if (my !== hitsSeq) return;
      hitsState = state;
      renderList();
    }, delay);
  }

  function filterChanged() {
    scheduleHits();
    renderList();
    for (const body of Object.values(bodyEl)) body.scrollTop = 0;
  }
  filterEl.addEventListener("input", filterChanged);

  /** Empties the field, without a redraw. */
  function clearFilter() {
    filterEl.value = "";
    scheduleHits();
  }

  /** A hit of the filter's text: its file in the file pane, a Markdown file as source (the hit is a place in the text),
   *  and the find bar with the text at the hit (null: at the first match). */
  async function openHit(target, hit) {
    const query = hitsQuery;
    const hits = hitsState;
    const shows = select(target, { byClick: true, kind: "hit" });
    const my = seq;
    await shows;
    if (my !== seq || el.hidden || !confirmEl.hidden || content.hidden) return;
    if (editOn) {
      // its own search has no way in from here: the line of the hit, or of the file's first one
      const line = (hit ?? hits?.result?.files.find((f) => f.key === target)?.hits[0])?.line;
      if (line) editOn.handle.showLine(line);
      return;
    }
    if (!cur?.result) return;
    if (isMd(cur.result) && !mdSource) {
      mdSource = true;
      paintFile();
    }
    findPane = "file";
    find.openAt(query, hit);
  }

  /** Read a listed file's commits into commitCache and redraw; `had` (a quiet read of the list) shows until they are
   *  here. Resolves to them ({ error } when the read failed), or to undefined when the answer came for an older list or
   *  another session and was dropped. */
  async function readCommits(key, had) {
    const found = gitRow(key);
    if (!found) return undefined;
    const my = listSeq;
    const d = data;
    commitCache.set(key, had ?? "loading");
    let value;
    try {
      value = await api.changesCommits(dataOf, found.root, found.rel);
    } catch (e) {
      value = { error: e.message };
    }
    if (my !== listSeq || d !== data) return undefined;
    commitCache.set(key, value);
    renderList();
    return value;
  }

  /** Read everything on show again: the tree's open folders with git's states, and the session's list; until it answers
   *  the loader shows above the list it had (not with `quiet`, which also does not repeat the last read's error).
   *  `after(reads)` runs once the list is here and the session folder's first level was read, `reads` the commit reads
   *  (key -> readCommits) of the unfolded files that are still listed. Resolves once the tree is read too: true, or
   *  false when a newer request or another session came. */
  async function loadList(after, quiet = false) {
    const my = ++listSeq;
    const v = view;
    readingSeq = my;
    const trees = store.refresh(v.cwd, openDirs());
    if (!quiet) {
      errEl.hidden = true;
      listError = null; // what a later quiet read fails with is said again
      loadingEl.hidden = false;
    }
    let d;
    try {
      // the first level gives the folder's real path, by which a file is inside it
      [d] = await Promise.all([api.changesList(v.sessionId, v.cwd, store.repos(v.cwd)), store.open(v.cwd, "")]);
    } catch (e) {
      if (my !== listSeq) return false;
      readingSeq = -1;
      loadingEl.hidden = true;
      if (!quiet || e.message !== listError) fail(e.message);
      listError = e.message;
      poll.forget(); // the next check reads it again
      return false;
    }
    if (my !== listSeq) return false;
    readingSeq = -1;
    loadingEl.hidden = true;
    if (listError && errEl.textContent === listError) errEl.hidden = true; // a quiet read that failed before
    listError = null;
    data = d;
    dataOf = v.sessionId;
    poll.seen(d.signature);
    const had = quiet ? new Map(commitCache) : new Map();
    commitCache.clear();
    diskNewer.clear();
    scheduleHits(0);
    const reads = new Map();
    for (const id of unfolded) {
      const key = id.startsWith(`${dataOf}\n`) ? id.slice(dataOf.length + 1) : null;
      const was = had.get(key);
      if (key != null && gitRow(key)?.file.committed) reads.set(key, readCommits(key, Array.isArray(was) ? was : undefined));
    }
    after(reads);
    await trees;
    return my === listSeq;
  }

  /** After a list: what is on show stays, its rows marked again; a Git changes row that is gone goes on as the file's row
   *  in another section, or nothing is selected (an edit stays on show all the same); no first file is picked. A selected
   *  commit is kept while its file's commits still hold it, else the file's uncommitted version is shown. `selected` runs
   *  once the selection is made (not when it was dropped). */
  function afterList(reads, selected = () => {}) {
    if (mode === "file" && !sel) {
      locateCur();
      return selected();
    }
    const next = ChangesModel.pickSel(data, sel, { inside, ...otherOptions() });
    if (!next && !sel && !mode) {
      // only a redraw: select(null) would drop a link's file that is being read
      if (!content.firstChild) message("Pick a file.");
      renderList();
      return selected();
    }
    if (!next && editOn) {
      // its last row is gone (saved as HEAD has it, committed): what is being edited stays, as a link's file without a row
      sel = null;
      setMode("file", "nodiff");
      paintFile(); // a commit's diff may have hidden its pane until now
      locateCur();
      return selected();
    }
    if (next !== sel || (!mode && next?.version === "uncommitted") || !next) {
      select(next);
      return selected();
    }
    renderList();
    if (next.version === "uncommitted") return selected();
    const { key, version } = next;
    (reads.get(key) ?? readCommits(key)).then((commits) => {
      if (commits === undefined || sel?.key !== key || sel.version !== version) return; // dropped, or the user moved on
      const kept = ChangesModel.keepVersion(version, Array.isArray(commits) ? commits : []);
      if (!mode || kept !== version) select({ ...sel, version: kept });
      selected();
    });
  }

  /** After the list an attach read (`my`: its seq): the session's stored selection goes through afterList; the file of
   *  Files or Other files it showed is read again at its line. Then the scroll positions follow. A link or a newer
   *  selection meanwhile: only afterList. */
  function afterAttach(my, reads) {
    if (my !== seq) return afterList(reads);
    if (mode === "file") {
      if (!sel) sel = curSel();
      if (!findRow(sel)) sel = null;
      if (!sel && !editOn) setMode(null);
      else loadOpened(my, cur.path, false, cur.line);
    }
    const r = restore;
    afterList(reads, () => {
      if (restore !== r) return;
      r.seq = seq;
      r.armed = true;
      restoreScroll();
    });
  }

  /** The restored scroll positions of what is drawn now, while the restored selection is on show. */
  function restoreScroll() {
    if (!restore?.armed || restore.seq !== seq) return;
    restoreListScroll();
    if (restore.diff != null && !diffEl.hidden && diffEl.firstChild) {
      diffEl.scrollTop = restore.diff;
      restore.diff = null;
    }
    const f = fileScroller();
    if (restore.file != null && !content.hidden && f) {
      f.scrollTop = restore.file;
      restore.file = null;
    }
  }
  /** The sections' restored scroll positions: each until its rows are there (`treeRead`: nothing more comes). */
  function restoreListScroll() {
    if (!restore?.armed || restore.seq !== seq) return;
    for (const name of SECTIONS) {
      const top = restore[name];
      if (top == null) continue;
      bodyEl[name].scrollTop = top;
      if (restore.treeRead || Math.abs(bodyEl[name].scrollTop - top) < 2) restore[name] = null;
    }
  }

  let attachRead = null; // what the last attach reads: a promise, settled once it is done or dropped

  /** A turn of v ended, an edit was saved, or the disk differs from the list (poll): what changed shows without ⟳.
   *  After an attach's read still running, which restores what the session showed; a view still opening reads everything
   *  once it is open. */
  async function turnEnded(v) {
    if (view !== v || v.opening) return;
    await attachRead;
    if (view === v) reloadList(true);
  }

  /** ⟳, and the list after one of its own actions: everything is read again and the file on show in place, so its scroll
   *  position stays (refresh). `quiet`: no loader. */
  async function reloadList(quiet = false) {
    const mine = sel;
    const read = await loadList(afterList, quiet === true);
    if (read && mine && sel === mine && cur) refresh(cur.path);
  }

  /** ✕ on an opened file's row: it leaves the session's opened files. When its file is on show it leaves the show too,
   *  and the list's answer picks the selection. */
  function forgetOpened(path) {
    const v = view;
    api
      .changesForgetOpened(v.sessionId, path)
      .then(() => {
        if (view !== v) return;
        if (sel?.section === "other" && sel.key === ChangesModel.key(null, path)) {
          seq++; // a read of it in flight is stale
          sel = null;
          setMode(null);
          setHeader("", "");
        }
        reloadList();
      })
      .catch((e) => fail(e.message));
  }

  // --- selection ----------------------------------------------------------------------------------------

  /** Select `target` ({ section, key, version }; null: nothing) and show it: a Git changes row its diff and its file, in
   *  the view the stored one gives for it, a row of Files or Other files its content. `byClick`: a click on the row, the
   *  only selection that may ask the confirmation (a path that now leads outside the session folder). `kind`
   *  (ChangesModel.viewFor) is the row's own unless given. Resolves once the file is read (or a newer selection came). */
  function select(target, { byClick = false, kind } = {}) {
    const my = ++seq;
    const found = findRow(target);
    sel = found ? target : null;
    renderList();
    if (!find.isOpen) findPane = "diff"; // an open bar stays with its pane from file to file
    if (!found) {
      setMode(null);
      setHeader("", "");
      message("Pick a file.");
      return;
    }
    if (found.section !== "git") {
      const shows = found.agent ? loadContent(my, found.path) : loadOpened(my, found.path, byClick);
      if (kind === "hit") setMode("file", kind);
      return shows;
    }
    errEl.hidden = true;
    setHeader(ChangesModel.splitName(found.rel).name, found.path);
    setMode("change", kind ?? (sel.version === "uncommitted" ? "change" : "commit")); // reads the diff if its pane shows
    const shows = loadPaneFile(my, found.root, found.rel);
    if (byClick && shown === "diff" && sel.version === "uncommitted" && editOn) showFile();
    return shows;
  }

  /** A commit row: of the file whose diff is on show only the diff changes (the file pane keeps its file). */
  function selectCommit(key, sha) {
    const target = { section: "git", key, version: sha };
    if (mode !== "change" || sel?.key !== key) return select(target);
    restore = null; // a newer selection (seq stays: the file pane's read goes on)
    sel = target;
    renderList();
    setMode("change", "commit");
  }

  /** The row of the file on show that came from a link: in Files when it is in the session folder, else in Other files;
   *  null when it has none. */
  function curSel() {
    if (!cur) return null;
    const rel = relOf(cur.path);
    if (rel != null) return treeSel(rel);
    const row = allOther().find((o) => ChangesModel.samePath(o.path, cur.path, PLATFORM));
    return row ? { section: "other", key: ChangesModel.key(null, row.path), version: "uncommitted" } : null;
  }
  /** The row of the file on show has left Other files: its row in Files is selected, when it has that now. */
  function followCur() {
    const next = curSel();
    if (!next) return;
    sel = next;
    setPanes(); // as in locateCur
  }
  /** The file on show came from a link: mark its row and bring it into view, in Files with the folders above it opened. */
  function locateCur() {
    sel = curSel();
    renderList();
    setPanes(); // the diff follows the selection, when its pane shows
    if (sel?.section === "files") revealRel(relOf(cur.path));
    else itemsEl.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }

  // --- diff ---------------------------------------------------------------------------------------------

  /** Show the diff of the selected row's version `id` in the diff pane; a selection without one (a loose row, a link
   *  that is not listed) has no changes. `keep` (the file changed on disk): the diff is replaced in place, at the same
   *  scroll position. */
  async function loadDiff(id, keep = false) {
    const found = findRow(sel);
    const my = seq;
    const mine = ++diffSeq;
    diffFacts = gitFacts(sel);
    const stale = () => my !== seq || mine !== diffSeq;
    const v = view;
    if (!keep) {
      diffOf = sel;
      errEl.hidden = true;
      diffEl.replaceChildren();
    }
    const { scrollTop, scrollLeft } = diffEl;
    const showDiff = (parsed, text) => {
      // the same diff again: what is drawn stays, with the text selected in it
      if (keep && diffText === text && diffEl.querySelector(".dv")) return restoreScroll();
      const dv = DiffView.render(parsed, h);
      dv._find = PaneFind.diffSource(`diff\n${sel.key}\n${id}`, dv, diffEl);
      show(dv);
      diffText = text;
    };
    const show = (node) => {
      diffEl.replaceChildren(node);
      diffEl.scrollTop = scrollTop;
      diffEl.scrollLeft = scrollLeft;
      restoreScroll();
    };
    const say = (text) => show(h("div", { class: "fp-msg" }, text));
    if (found?.root == null) return say("No changes."); // only a repository's file has versions
    const { root, rel, file } = found;
    // only committed changes: no git call; a change on disk (keep, or one seen since the list) asks git, the list's
    // flags are older than it
    if (!keep && id === "uncommitted" && !file.uncommitted && !diskNewer.has(sel.key)) return say("No changes.");
    try {
      // an untracked file has no diff: its content is the addition
      const r = id === "uncommitted" && file.state === "?" ? { added: true } : await api.changesDiff(v.sessionId, root, rel, id, v.cwd);
      if (stale()) return;
      if (r.tooLarge) return say("This diff is larger than 2 MB. Use File.");
      if (r.added) return await showAdded(stale, v, root, rel, showDiff, say);
      const parsed = DiffView.parse(r.text);
      if (parsed.binary) say("Binary file.");
      else if (!parsed.lines.length) say("No changes."); // a mode change, a pure rename, a submodule
      else showDiff(parsed, r.text);
    } catch (e) {
      if (!stale()) say(e.message);
    }
  }

  /** A new file's diff: its whole content as added lines. */
  async function showAdded(stale, v, root, rel, showDiff, say) {
    const abs = absPath(root, rel);
    const r = await api.readFile(root, abs, { viewingCwd: v.cwd, confirmed: true });
    if (stale()) return;
    if (r.notText || r.tier === "binary") say("Binary file.");
    else if (r.tier === "too-large") say(`${r.name} is ${sizeText(r.size)}, too large to preview (the limit is 20 MB). Use ↗ (Open in the system app).`);
    else {
      const parsed = DiffView.added(r.text);
      if (parsed.lines.length) showDiff(parsed, `added\n${r.text}`);
      else say("Empty file.");
    }
  }

  // --- opening ------------------------------------------------------------------------------------------

  /** Into v's panel slot (after its Communication panel), on screen, with what the session showed when it left the
   *  screen (memory, scrolls): its filter, then its list read again (the filter's hits searched again), its selection
   *  or the file it showed alone restored through afterAttach, then its scroll positions. A view still opening: the
   *  list is read once it is open (main knows its session only then). The same view again: nothing. */
  function attach(v) {
    if (view === v) return;
    detach();
    v.commsPanel.after(el);
    if (dataOf !== v.sessionId) {
      // another session: its own list, nothing of the previous one's answers
      listSeq++;
      data = null;
      dataOf = v.sessionId;
      commitCache.clear();
    }
    view = v;
    el.hidden = false;
    listError = null;
    poll.start();
    layoutList(); // the session's fold (the ResizeObserver sees no change when the width stays)
    const my = ++seq;
    setMode(null);
    const rec = memory.get(v.sessionId);
    sel = ChangesModel.migrateSel(rec.sel, inside);
    if (sel?.section === "files") for (const dir of TreeModel.parents(relOf(pathOf(sel.key)) ?? "")) openDirs().add(dir);
    filterEl.value = rec.filter ?? "";
    if (rec.link) {
      setMode("file", "nodiff");
      setCur({ path: rec.link.path, line: rec.link.line, result: null, note: null });
      setHeader(baseName(cur.path), cur.path);
    }
    restore = { seq: my, armed: false, ...scrolls.get(v.sessionId) };
    renderList();
    const mineToRestore = restore;
    const readAll = async () => {
      if (!(await loadList((reads) => afterAttach(my, reads)))) return;
      // the tree is complete: what is left of the scroll positions is as good as it gets
      if (restore !== mineToRestore) return;
      restore.treeRead = true;
      const scrolled = scrolls.get(v.sessionId)?.files != null;
      restoreListScroll();
      if (!scrolled && restore.seq === seq) bodyEl.files.querySelector(".active")?.scrollIntoView({ block: "nearest" });
    };
    const read = () => (attachRead = readAll());
    if (!v.opening) return read();
    const mine = listSeq; // a detach, ⟳ or a link's list read meanwhile wins
    loadingEl.hidden = false;
    v.opening.then(() => mine === listSeq && read());
  }

  /** The question over the panel: Changes is put on screen in v's slot first. */
  function askConfirm(v, href, base, path) {
    reveal(v);
    if (view !== v) return; // v is not the view on show
    pending = { view: v, href, base };
    confirmPath.textContent = path;
    confirmEl.hidden = false;
    confirmEl.querySelector('[data-act="allow"]').focus();
  }

  /** The question is put away; the panel stays with what it showed under it. */
  function cancelConfirm() {
    pending = null;
    confirmEl.hidden = true;
    el.focus();
  }

  /** Read `href` and show it alone. Resolves false when it is not a text file (the caller opens it another way). */
  async function openTarget(v, href, base, confirmed = false) {
    let my = ++seq;
    let r;
    try {
      r = await api.readFile(base, href, { viewingCwd: v.cwd, confirmed });
    } catch (e) {
      if (my !== seq) return true; // the user has moved on
      fail(e.message);
      return true;
    }
    if (my !== seq) return true;
    if (r.notText || r.tier === "binary") return false;
    if (r.outside) {
      askConfirm(v, href, base, r.path);
      return true;
    }
    const line = FileLinks.splitPathSuffix(href).line;
    pending = null;
    confirmEl.hidden = true;
    reveal(v);
    if (view !== v) return true; // v is not the view on show
    my = ++seq; // after an attach's restore: the link wins
    setMode("file", "nodiff");
    mdSource = line != null;
    setCur({ path: r.path, line, result: r, note: null });
    watch(r.path);
    paintFile();
    if (editOn && line != null) editOn.handle.showLine(line);
    sel = null;
    renderList();
    try {
      await Promise.all([api.changesOpened(v.sessionId, r.path), store.open(v.cwd, "")]);
    } catch {} // not recorded: the file still shows
    if (my !== seq) return true;
    if (inside(r.path)) locateCur(); // its row in Files needs no list
    reloadList();
    return true;
  }

  /** The watched file changed: an edit of it looks at the disk, and the file is read again (readSame: a path that now
   *  leads outside the folder shows a note, not the file, and asks nothing) and shown in place, and with its row's
   *  Uncommitted selected its diff too (now if the diff pane shows, else when it next shows). The list, the mark and the
   *  scroll positions stay. */
  async function refresh(changed) {
    if (el.hidden || !view || !mode || cur?.path !== changed) return;
    // the selected row is cur's file
    if (sel) {
      diskNewer.add(sel.key);
      if (sel.version === "uncommitted") {
        if (diffEl.hidden) diffOf = undefined;
        else loadDiff("uncommitted", true);
      }
    }
    if (editOn) edits.diskChanged(editOn.path);
    const my = seq;
    const mine = ++refreshSeq;
    const v = view;
    const stale = () => my !== seq || mine !== refreshSeq || cur?.path !== changed; // the user has moved on
    let r;
    try {
      r = await readSame(v, changed);
    } catch (e) {
      if (stale()) return;
      if (mode === "file") return showUnavailable(changed, readNote(e));
      cur.result = null;
      cur.note = readNote(e);
      syncHead();
      return paintFile();
    }
    if (stale()) return;
    if (r.elsewhere) {
      if (mode === "file") return showUnavailable(changed, LEADS_OUT);
      cur.result = null;
      cur.note = LEADS_OUT;
      syncHead();
      return paintFile();
    }
    if (!notText(r)) {
      const was = cur.result;
      cur.result = r;
      cur.note = null;
      syncHead();
      // the same text: what is drawn stays, with the text selected in it
      if (was && was.text === r.text && was.tier === r.tier) return;
    } else if (mode === "file") return showUnavailable(changed, "This file is no longer a text file.");
    else {
      cur.result = null;
      cur.note = "This file is no longer a text file.";
      syncHead();
    }
    paintFile(true);
  }
  api.onFileChanged(refresh);

  /** What the session on show shows, for its next attach: its selection, a file shown alone (its path and line) and
   *  the filter's text into its memory; the scroll positions here (a restore not yet applied keeps its own). */
  function snapshot() {
    const id = view.sessionId;
    memory.set(id, { sel, link: mode === "file" && cur ? { path: cur.path, line: cur.line ?? null } : null, filter: filterEl.value });
    const left = restore?.seq === seq ? restore : {};
    const f = fileScroller();
    scrolls.set(id, {
      ...Object.fromEntries(SECTIONS.map((name) => [name, left[name] ?? scrollOf(bodyEl[name], bodyEl[name])])),
      diff: left.diff ?? (diffEl.hidden ? null : scrollOf(diffEl, diffEl.firstChild)),
      file: left.file ?? (content.hidden || !f ? null : scrollOf(f, f)),
    });
  }
  addEventListener("beforeunload", () => view && snapshot()); // the app closes with the browser on screen

  /** Off screen: back where it waits, nothing read or watched, its session's state saved (snapshot). The list stays
   *  for the next attach of the same session; the filter and the find bar go. Detached already: nothing. */
  function detach() {
    if (!view) return;
    snapshot();
    poll.stop();
    restore = null;
    seq++;
    listSeq++;
    find.close();
    clearFilter();
    renderList();
    setMode(null);
    errEl.hidden = true;
    pending = null;
    confirmEl.hidden = true;
    loadingEl.hidden = true;
    setHeader("", "");
    overlay = false;
    el.hidden = true;
    view = null;
    renderList();
    home.append(el);
  }
  /** Whether node is inside the browser while it is on screen. */
  const contains = (node) => !el.hidden && !!node && el.contains(node);

  // --- the find bar ---------------------------------------------------------------------------------------

  const searchedPane = () => (content.hidden ? "diff" : diffEl.hidden ? "file" : findPane);
  const focusPane = () => {
    if (searchedPane() === "file" && editorIn) return editorIn.handle.focus();
    (searchedPane() === "diff" ? diffEl : content.querySelector(".fp-scroll, .fp-md") ?? el).focus({ preventScroll: true });
  };
  const find = new PaneFind([diffEl, content], {
    source: () => (searchedPane() === "diff" ? diffEl.querySelector(".dv") : content.querySelector(".fp-scroll, .fp-md"))?._find ?? null,
    label: () => (searchedPane() === "diff" ? "Find in diff" : "Find in file"),
    onClose: () => focusPane(),
  });
  panesEl.before(find.el);
  /** Both panes show and you click or tab into the other one: the bar goes with you. */
  const workIn = (pane) => {
    if (findPane === pane) return;
    findPane = pane;
    if (pane === "file" && editOn) find.close(); // the editor has its own search
    else find.follow();
  };
  for (const type of ["pointerdown", "focusin"]) {
    diffEl.addEventListener(type, () => workIn("diff"));
    content.addEventListener(type, () => workIn("file"));
  }

  // --- events -------------------------------------------------------------------------------------------

  el.addEventListener("click", (e) => {
    const pick = e.target.closest(".fp-view button[data-view]")?.dataset.view;
    if (pick && shown) return setView(pick);
    const act = e.target.closest("button[data-act]")?.dataset.act;
    if (act === "close" && view) hide(view);
    else if (act === "list" && view) toggleList();
    else if (act === "prev" && view) stepFile(-1);
    else if (act === "next" && view) stepFile(1);
    else if (act === "max" && view) setMaximized(!maximized());
    else if (act === "refresh" && view) reloadList();
    else if (act === "edit" && cur?.result) startEdit();
    else if (["save", "edit-refresh", "cancel", "keep-mine", "take-disk"].includes(act)) actOnEdit(act);
    else if (act === "conflict-prev" || act === "conflict-next") stepConflict(act === "conflict-next" ? 1 : -1, e.detail === 0);
    else if (act === "system" && view) {
      if (cur?.path) api.openLink(view.cwd, cur.path).catch((err) => fail(err.message));
    } else if (act === "scale") {
      changeScale(0);
      focusPane(); // the button is gone
    } else if (act === "md" && !content.hidden && cur?.result) {
      mdSource = !mdSource;
      renderFile(cur.result, cur.line);
    } else if (act === "allow" && pending) {
      const p = pending;
      pending = null;
      confirmEl.hidden = true;
      errEl.hidden = true;
      openTarget(p.view, p.href, p.base, true)
        .then((handled) => handled || api.openLink(p.base, p.href))
        .catch((err) => fail(err.message));
    } else if (act === "deny") cancelConfirm();
  });

  const MAC = /Mac/.test(navigator.platform); // there Ctrl+F moves the caret
  const ZOOM_KEY = /^(\+|=|-|_|0)$/;
  const ZOOM_CODE = /^Numpad(Add|Subtract|0)$/;
  /** The keys of the app, also in the browser. */
  const isAppKey = (e) => {
    if (e.key === "Control") return true; // the app tracks which Ctrl is down
    if (!e.ctrlKey && !e.metaKey) return false;
    if (ZOOM_KEY.test(e.key) || ZOOM_CODE.test(e.code)) return true; // they come back as changeScale
    return !e.altKey && e.key.toLowerCase() === "n"; // a new session
  };
  let editorKey = null; // the keydown on its way through the editor, whose Esc removes its target (the search panel)
  const inEditor = (e) => !!editorIn?.handle.dom.contains(e.target);
  let pressedOn = null; // where the key now down was pressed
  // the keys typed in the browser are its own: no chat shortcut acts on them, and no key typed elsewhere reaches it.
  // Default actions (copy, select all, scrolling, Tab) are left alone; only Ctrl+S, Ctrl+F, Esc, the find bar's keys and
  // Enter or Space on a search hit are handled here (no listener further in gets a key, but the editor gets its own).
  el.addEventListener(
    "keydown",
    (e) => {
      // Enter or Space held on a button that moved the focus: the repeats are not for what has it now (the text, or a
      // conflict's buttons)
      if (!e.repeat) pressedOn = e.target;
      else if ((e.key === "Enter" || e.key === " ") && e.target !== pressedOn) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (isAppKey(e)) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s" && editOn && confirmEl.hidden) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) edits.save(editOn.path);
        return;
      }
      if (inEditor(e)) {
        editorKey = e; // stopped on its way out, below
        return;
      }
      e.stopImmediatePropagation();
      if (e.isComposing) return;
      const typing = e.target === filterEl || e.target === find.input;
      if (e.key === "Escape" && e.repeat) {
        e.preventDefault(); // a held Esc is one step, not the whole chain (nor the find bar's own)
        return;
      }
      if ((MAC ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        allSelected = false;
        if (!confirmEl.hidden) return;
        if (editorIn && searchedPane() === "file") editorIn.handle.openSearch();
        else if (shown) find.open();
        else filterEl.focus(); // nothing to search in yet
        return;
      }
      if (typing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        allSelected = false; // the field's own text
        return;
      }
      if (e.target === find.input && e.key !== "Tab") return find.key(e);
      if ((e.key === "Enter" || e.key === " ") && e.target.matches?.('[role="button"]')) {
        e.preventDefault();
        e.target.click();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "a") {
        e.preventDefault(); // select the pane that has the focus (else the diff, if it shows), not the whole window
        const inFile = !content.hidden && (diffEl.hidden || content.contains(document.activeElement));
        const node = inFile ? content.querySelector(".fp-text, .fp-md") : diffEl.querySelector(".dv");
        if (node) {
          getSelection().selectAllChildren(node);
          allSelected = inFile;
        }
        return;
      }
      // one step at a time: the question, the list's overlay, the filter's text, the find bar, maximised back beside
      // the chat, then the panel hides
      if (e.key === "Escape") {
        e.preventDefault();
        if (!confirmEl.hidden) cancelConfirm();
        else if (overlay) closeOverlay();
        else if (e.target === filterEl && filterEl.value) {
          clearFilter();
          renderList();
        } else if (find.isOpen) find.dismiss();
        else if (maximized()) setMaximized(false);
        else if (view) hide(view);
      }
    },
    true, // before the listeners inside the browser
  );
  content.addEventListener("keydown", (e) => {
    if (editorKey === e) e.stopPropagation();
  });

  el.addEventListener("mousedown", () => (allSelected = false));
  // Select all on the windowed view only covers the rendered lines: copy then supplies the whole file
  document.addEventListener("copy", (e) => {
    if (!contains(getSelection().anchorNode) || !allSelected || fullText == null || getSelection().isCollapsed) return;
    e.clipboardData.setData("text/plain", fullText);
    e.preventDefault();
  });

  setMode(null);
  applyScale();

  return {
    /** Shows a file link's target in v's panel (reveal). Resolves false when the target is not a text file; the
     *  caller then opens it with the system. */
    open: (v, href, base = v.cwd) => openTarget(v, href, base),
    attach,
    detach,
    /** The view the browser is attached to, null while detached. */
    get host() {
      return view;
    },
    contains,
    changeScale,
    /** How many checks of the disk were made. */
    get pollCount() {
      return poll.asked;
    },
    /** Reads the first level of these session folders, each once, in the background. */
    preload: (cwds) => void store.preload(cwds),
    turnEnded,
    /** The paths of the files with unsaved changes made only in these sessions. */
    unsavedOnlyIn: edits.onlyIn,
    /** The sessions that exist, from a complete list: an edit that none of them has is shown in all. */
    setLive(sessionIds) {
      edits.setLive(sessionIds);
      syncMarked();
    },
    /** The session is deleted: the browser detaches if it shows it, and its list and its scroll positions go, and
     *  the edits made only in it of the paths `discard` (its stored record is the app's to drop, after this). */
    forget(sessionId, discard) {
      if (view?.sessionId === sessionId) detach();
      const shownEdit = editOn;
      edits.forget(sessionId, discard);
      if (shownEdit && !editOn) paintFile(); // it was on show in another session
      syncMarked();
      scrolls.delete(sessionId);
      if (dataOf === sessionId) {
        data = dataOf = sel = null;
        commitCache.clear();
        clearFilter();
        renderList();
      }
      opens.delete(sessionId);
      for (const fold of collapsed) if (fold.startsWith(`${sessionId}\n`)) collapsed.delete(fold);
      for (const id of unfolded) if (id.startsWith(`${sessionId}\n`)) unfolded.delete(id);
    },
  };
}
