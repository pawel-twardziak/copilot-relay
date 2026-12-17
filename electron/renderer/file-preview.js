// The changes browser, the panel beside the chat: the files changed in the session's repositories (main's changes:* records), their commits and
// the git diff of the selected one; a file link from the chat opens that file alone. One element for the window, the
// Changes tenant of a session view's panel slot: app.js attaches it to the active view's row while that view's slot
// shows it on screen, and detaches it otherwise (nothing read or watched then). This file holds
// the state; changes-list.js draws the list. Diff, File and Both choose the panes: the diff, the file on disk, or the
// two side by side; the file on show is watched. The field above the list filters it by path and finds text in its files;
// Ctrl+F finds text in the diff or the file on show (pane-find.js). Loaded before app.js; app.js calls createFilePreview once. File and
// diff text reach the DOM only as textContent, as escaped highlight.js output, or through md() (marked + DOMPurify).
"use strict";

const LINE_H = 18; // px, must match .fp-code line-height in style.css
const OVERSCAN = 40; // extra lines rendered above and below the viewport in the windowed view
// ChangesModel.locate compares paths as the main process's platform does (the renderer has no process.platform)
const PLATFORM = /^win/i.test(navigator.platform) ? "win32" : "other";
const PREFS_KEY = "copilot-sessions.changes.v1"; // { view, ratio, scale } of the right side, for all sessions

/** reveal(v): the app puts Changes on screen in v's slot (attach follows when v is the active view); hide(v): the
 *  app hides v's panel (Esc in the browser, its »/✕). memory: the session's stored record (PanelMemory): get(id) gives
 *  it ({} when none), set(id, patch) merges into it and stores it; the browser keeps `listFolded` and `maximized` there,
 *  and what it showed when it left the screen: `sel`, `link` (a file shown alone) and `filter`. */
function createFilePreview({ api, h, md, onStatus, reveal, hide, memory }) {
  const el = document.querySelector("#file-preview");
  const home = el.parentNode; // where the element waits while detached
  const itemsEl = el.querySelector(".fp-items");
  const filterEl = el.querySelector(".fp-filter");
  const loadingEl = el.querySelector(".fp-loading");
  const nameEl = el.querySelector(".fp-name");
  const pathEl = el.querySelector(".fp-path");
  const panesEl = el.querySelector(".fp-panes");
  const diffEl = el.querySelector(".fp-diff");
  const splitEl = el.querySelector(".fp-split");
  const content = el.querySelector(".fp-content");
  const mdBtn = el.querySelector('[data-act="md"]');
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
  // the selection: key (a ChangesModel.key; findRow(sel.key) gives its file) and version ("uncommitted" or a commit's sha)
  let sel = null;
  // "change": a repository file's row is on show (cur is its file); "file": a file without a diff (a loose row, an
  // opened row, a link; a link's row may be selected); null: nothing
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
  let cur = null; // { path, line, result, note } of the file on show; in "change" mode the selected row's file
  let mdSource = false;
  let pending = null; // { view, href, base } waiting for the user's answer to the confirmation
  let fullText = null; // text of the windowed (plain tier) file on show, for Select all + copy
  let allSelected = false;
  let seq = 0; // a newer read or selection, an attach, a detach or another session makes older content answers stale
  let diffSeq = 0; // a newer diff request (another version, a refresh) makes older diff answers stale
  // a newer list request, a detach or another session makes an older list, and the commits read for it, stale
  let listSeq = 0;
  let refreshSeq = 0; // a newer refresh makes older refreshes stale
  // the search for the filter's text in the listed files: its query ("": none), and its state (ChangesList.renderHits)
  let hitsQuery = "";
  let hitsState = null;
  let hitsSeq = 0; // a newer text, a new list, a detach or another session makes older answers stale
  let hitsTimer = null;
  let findPane = "diff"; // what Ctrl+F searches when both panes show: the one you last worked in since the selection
  // session id -> { list, diff, file }: the scroll positions of the list, the diff pane and the file pane when the
  // session's browser left the screen (null: that pane was hidden); in memory only
  const scrolls = new Map();
  // an attach's scroll positions still to apply ({ seq, armed, list, diff, file }): armed once the list picked the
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
  const message = (text) => content.replaceChildren(h("div", { class: "fp-msg" }, text));
  const fileScroller = () => content.querySelector(".fp-scroll, .fp-md");
  itemsEl.addEventListener("scroll", () => lastScroll.set(itemsEl, itemsEl.scrollTop), { passive: true });
  diffEl.addEventListener("scroll", () => diffEl.firstChild && lastScroll.set(diffEl.firstChild, diffEl.scrollTop), { passive: true });
  content.addEventListener("scroll", (e) => lastScroll.set(e.target, e.target.scrollTop), { capture: true, passive: true });
  /** The scroll position of `pane` (`of`: the content it scrolls): read while the browser is laid out, else its last
   *  scroll event's (0: none for that content). */
  const scrollOf = (pane, of) => (el.checkVisibility() ? pane.scrollTop : (lastScroll.get(of) ?? 0));
  const isMd = (r) => /\.(md|markdown)$/i.test(r?.name ?? "") && r.tier === "highlight";
  /** The Markdown toggle: shown for a Markdown file in the content pane while that pane shows. */
  const syncMd = () => {
    mdBtn.hidden = content.hidden || !isMd(cur?.result);
    mdBtn.textContent = mdSource ? "Show rendered" : "Show source";
  };
  const setHeader = (name, path) => {
    nameEl.textContent = name;
    pathEl.textContent = pathEl.title = path; // cut with an ellipsis: the whole path in its title
    syncMd();
  };
  /** What is on show: mode `m`, in the view the stored one gives for a row of `kind` (ChangesModel.viewFor). Leaving
   *  both modes drops the file and the diff on show. */
  function setMode(m, kind) {
    mode = m;
    want = m ? ChangesModel.viewFor(prefs.view, kind) : null;
    wantKind = kind;
    shown = fit(want);
    if (m == null) {
      cur = null;
      fullText = null;
      content.replaceChildren();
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
    content.hidden = shown !== "file" && shown !== "both";
    splitEl.hidden = shown !== "both";
    diffEl.style.flex = shown === "both" ? `0 0 ${prefs.ratio * 100}%` : "";
    viewEl.hidden = shown == null;
    for (const b of viewEl.querySelectorAll("button")) b.classList.toggle("active", b.dataset.view === shown);
    syncMd();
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
      content.replaceChildren(box);
      if (top != null) box.scrollTop = top;
      restoreScroll();
      return refocus();
    }
    const language = result.tier === "highlight" ? FileLinks.previewLanguage(result.name) : null;
    const { scroll, reveal } = codeView(result.text, language, line, result.tier === "plain", `file\n${result.path}`);
    content.replaceChildren(scroll);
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
      cur = { path: filePath, line: null, result: null, note: null };
      showUnavailable(filePath, readNote(e));
      return watch(filePath); // it may come back
    }
    if (my !== seq) return;
    cur = { path: r.path ?? filePath, line: null, result: r, note: null };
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
    cur = { path: recorded, line, result: null, note: null };
    mdSource = line != null;
    setHeader(baseName(recorded), recorded);
    paintFile(); // empty while it is read
    let r;
    try {
      r = await readSame(v, recorded);
    } catch (e) {
      if (my !== seq) return;
      showUnavailable(recorded, readNote(e));
      return watch(recorded); // it may come back
    }
    if (my !== seq) return;
    if (r.elsewhere) {
      showUnavailable(recorded, LEADS_OUT); // what stays on Cancel, and all an automatic selection shows
      return ask && askConfirm(v, recorded, v.cwd, r.elsewhere);
    }
    if (notText(r)) return showUnavailable(recorded, "This file is not a text file.");
    cur = { path: r.path, line, result: r, note: null };
    watch(cur.path);
    setHeader(r.name, cur.path);
    paintFile();
  }

  /** What the content pane shows of cur, when it shows. */
  function paintFile(keepScroll = false) {
    if (!mode || content.hidden || !cur) return;
    if (cur.result) return renderFile(cur.result, cur.line, keepScroll);
    fullText = null;
    if (cur.note) message(cur.note);
    else content.replaceChildren(); // still reading
  }

  /** The note for a listed file that cannot be read, from the read's error. */
  const readNote = (e) => (/^File not found/.test(e.message) ? "This file is deleted." : e.message);

  /** "change" mode: read the selected row's file, also while its pane is hidden: main watches only a path it has read. */
  async function loadPaneFile(my, root, rel) {
    const v = view;
    const abs = absPath(root, rel);
    cur = { path: abs, line: null, result: null, note: null };
    mdSource = false;
    fullText = null;
    content.replaceChildren();
    watch(null);
    syncMd();
    let r;
    try {
      r = await api.readFile(root, abs, { viewingCwd: v.cwd, confirmed: true });
    } catch (e) {
      if (my !== seq) return;
      cur.note = readNote(e);
      return paintFile();
    }
    if (my !== seq) return;
    const ok = !notText(r);
    cur = { path: r.path ?? abs, line: null, result: ok ? r : null, note: ok ? null : "This file is not a text file." };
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

  /** The keys of the file rows the list draws, in order: the files of the repositories whose group is open, the loose
   *  files, the opened files, all after the filter (commits and search hits are not stepped through). */
  function stepKeys() {
    if (!data) return [];
    const query = filterEl.value.trim();
    const listed = ChangesModel.filterData(data, query);
    const open = (foldId) => query !== "" || !collapsed.has(`${dataOf}\n${foldId}`); // filtering opens every group
    const keys = [];
    for (const r of listed.repos) if (open(r.root)) for (const f of r.files) keys.push(ChangesModel.key(r.root, f.path));
    if (open(ChangesList.LOOSE)) for (const p of listed.loose) keys.push(ChangesModel.key(null, p));
    for (const o of openedRows(query)) keys.push(ChangesModel.key(null, o.path));
    return keys;
  }
  /** ‹ ›: disabled at the ends; with nothing selected only › (the first file). */
  function syncSteps() {
    const keys = stepKeys();
    prevBtn.disabled = ChangesModel.step(keys, sel?.key ?? null, -1) == null;
    nextBtn.disabled = ChangesModel.step(keys, sel?.key ?? null, 1) == null;
  }
  /** ‹ (dir -1) or › (1): the previous or next file of the list, as a click on its row. */
  function stepFile(dir) {
    const key = ChangesModel.step(stepKeys(), sel?.key ?? null, dir);
    if (key == null) return;
    select(key, "uncommitted", true, true);
    itemsEl.querySelector(".fp-row.active")?.scrollIntoView({ block: "nearest" });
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

  /** { root, rel, file, opened } of a key that is in the list, else null; root null for a loose or an opened file. */
  function findRow(key) {
    if (key == null || !data) return null;
    for (const r of data.repos) for (const f of r.files) if (ChangesModel.key(r.root, f.path) === key) return { root: r.root, rel: f.path, file: f, opened: false };
    for (const p of data.loose) if (ChangesModel.key(null, p) === key) return { root: null, rel: p, file: null, opened: false };
    for (const p of ChangesModel.openedShown(data, PLATFORM)) if (ChangesModel.key(null, p) === key) return { root: null, rel: p, file: null, opened: true };
    return null;
  }

  function renderList() {
    const fold = (id) => `${dataOf}\n${id}`; // a group's foldId or a file's key
    // a pick in the list's overlay closes it
    const on = {
      select(key) {
        closeOverlay();
        select(key, "uncommitted", true, true);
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
      toggle(foldId) {
        if (!collapsed.delete(fold(foldId))) collapsed.add(fold(foldId));
        renderList();
      },
      remove: (root) => removeRepo(root),
      add: () => addRepo(),
      forget: (path) => forgetOpened(path),
    };
    const isShut = (foldId) => collapsed.has(fold(foldId));
    const isUnfolded = (key) => unfolded.has(fold(key));
    const query = filterEl.value.trim();
    const opened = openedRows(query);
    const rows = ChangesList.render(ChangesModel.filterData(data, query), { h, sel, isShut, isUnfolded, commitsOf: (key) => commitCache.get(key), opened, filtering: query !== "", on });
    const hit = (key, at) => {
      closeOverlay();
      openHit(key, at);
    };
    const hits = data && hitsQuery ? ChangesList.renderHits(hitsState, { h, on: { hit } }) : null;
    if (hits) rows.push(hits);
    else if (data && query && !rows.length) rows.push(h("div", { class: "fp-empty" }, "No matches"));
    itemsEl.replaceChildren(...rows);
    syncSteps();
  }
  /** The opened files the list shows ({ path, dir, name }), after the filter's `query`. */
  const openedRows = (query) =>
    ChangesModel.openedShown(data, PLATFORM)
      .map((p) => ({ path: p, ...ChangesModel.openedLabel(p, view?.cwd, PLATFORM) }))
      .filter((o) => ChangesModel.pathMatches(o.dir + o.name, query));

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
      const files = [];
      for (const r of data.repos) for (const f of r.files) files.push({ key: ChangesModel.key(r.root, f.path), path: data.repos.length > 1 ? `${r.name}/${f.path}` : f.path, title: absPath(r.root, f.path), item: [r.root, f.path] });
      for (const p of data.loose) files.push({ key: ChangesModel.key(null, p), path: p, title: p, item: [null, p] });
      for (const p of ChangesModel.openedShown(data, PLATFORM)) {
        const { dir, name } = ChangesModel.openedLabel(p, view?.cwd, PLATFORM);
        files.push({ key: ChangesModel.key(null, p), path: dir + name, title: p, item: [null, p] });
      }
      let state;
      try {
        const r = await api.changesSearch(dataOf, query, files.map((f) => f.item));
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
    itemsEl.scrollTop = 0;
  }
  filterEl.addEventListener("input", filterChanged);

  /** Empties the field, without a redraw. */
  function clearFilter() {
    filterEl.value = "";
    scheduleHits();
  }

  /** A hit of the filter's text: its file in the file pane, a Markdown file as source (the hit is a place in the text),
   *  and the find bar with the text at the hit (null: at the first match). */
  async function openHit(key, hit) {
    const query = hitsQuery;
    const shows = select(key, "uncommitted", true, true, "hit");
    const my = seq;
    await shows;
    if (my !== seq || el.hidden || !confirmEl.hidden || content.hidden || !cur?.result) return;
    if (isMd(cur.result) && !mdSource) {
      mdSource = true;
      paintFile();
    }
    findPane = "file";
    find.openAt(query, hit);
  }

  /** Read a listed file's commits into commitCache and redraw. Resolves to them ({ error } when the read failed), or to
   *  undefined when the answer came for an older list or another session and was dropped. */
  async function readCommits(key) {
    const found = findRow(key);
    if (found?.root == null) return undefined;
    const my = listSeq;
    const d = data;
    commitCache.set(key, "loading");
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

  /** Ask for the session's list; until it answers the loader shows above the list it had. `after(reads)` runs on the
   *  answer, `reads` the commit reads (key -> readCommits) of the unfolded files that are still listed. */
  async function loadList(after) {
    const my = ++listSeq;
    const v = view;
    errEl.hidden = true;
    loadingEl.hidden = false;
    let d;
    try {
      d = await api.changesList(v.sessionId);
    } catch (e) {
      if (my !== listSeq) return;
      loadingEl.hidden = true;
      return fail(e.message);
    }
    if (my !== listSeq) return;
    loadingEl.hidden = true;
    data = d;
    dataOf = v.sessionId;
    commitCache.clear();
    diskNewer.clear();
    scheduleHits(0);
    const reads = new Map();
    for (const id of unfolded) {
      const key = id.startsWith(`${dataOf}\n`) ? id.slice(dataOf.length + 1) : null;
      if (key != null && findRow(key)?.file?.committed) reads.set(key, readCommits(key));
    }
    after(reads);
  }

  /** After a list: the file on show from a link keeps showing and gets its row; otherwise the selection is kept or the
   *  first file is picked. A selected commit is kept while its file's commits still hold it, else the file's
   *  uncommitted version is shown. `selected` runs once the selection is made (not when it was dropped). */
  function afterList(reads, selected = () => {}) {
    if (mode === "file") {
      locateCur();
      return selected();
    }
    const key = ChangesModel.pick(data, sel?.key, PLATFORM);
    if (key == null || key !== sel?.key || sel.version === "uncommitted") {
      select(key);
      return selected();
    }
    const { version } = sel;
    renderList();
    (reads.get(key) ?? readCommits(key)).then((commits) => {
      if (commits === undefined || sel?.key !== key || sel.version !== version) return; // dropped, or the user moved on
      select(key, ChangesModel.keepVersion(version, Array.isArray(commits) ? commits : []));
      selected();
    });
  }

  /** After the list an attach read (`my`: its seq): the session's stored selection goes through afterList; a file it
   *  showed alone shows again while it is listed (else the list picks, as for a selection that is gone). Then the
   *  scroll positions follow it. A link or a newer selection meanwhile: only afterList. */
  function afterAttach(my, reads) {
    if (my !== seq) return afterList(reads);
    if (mode === "file") {
      if (curKey() == null) setMode(null);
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
    if (restore.list != null) {
      itemsEl.scrollTop = restore.list;
      restore.list = null;
    }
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
  const reloadList = () => loadList(afterList);

  function removeRepo(root) {
    const v = view;
    api.changesRemove(v.sessionId, root).then(() => view === v && reloadList()).catch((e) => fail(e.message));
  }

  /** ✕ on an opened file's row: it leaves the session's opened files. When its file is on show it leaves the show too,
   *  and the list's answer picks the selection. */
  function forgetOpened(path) {
    const v = view;
    api
      .changesForgetOpened(v.sessionId, path)
      .then(() => {
        if (view !== v) return;
        if (mode === "file" && sel?.key === ChangesModel.key(null, path)) {
          seq++; // a read of it in flight is stale
          setMode(null);
          setHeader("", "");
        }
        reloadList();
      })
      .catch((e) => fail(e.message));
  }

  function addRepo() {
    const v = view;
    errEl.hidden = true;
    api
      .changesAdd(v.sessionId)
      .then((r) => {
        if (!r || view !== v) return; // the dialog was cancelled, or the browser moved on
        if (r.message) fail(r.message);
        else reloadList();
      })
      .catch((e) => fail(e.message));
  }

  // --- selection ----------------------------------------------------------------------------------------

  /** Select a version of a row; with showDiff its diff and its file, in the view the stored one gives for it. A loose
   *  or an opened file shows its content. Without showDiff only the row is marked (its diff read if the diff pane
   *  shows), and a content read in flight is left alone. `byClick`: a click on the row, the only selection that may ask
   *  the confirmation (an opened file whose path now leads outside the session folder). `kind` (ChangesModel.viewFor)
   *  is the row's own unless given. With showDiff it resolves once the file is read (or a newer selection came). */
  function select(key, version = "uncommitted", showDiff = true, byClick = false, kind = version === "uncommitted" ? "change" : "commit") {
    const my = showDiff ? ++seq : seq;
    const found = findRow(key);
    sel = found ? { key, version } : null;
    renderList();
    if (!showDiff) return setPanes();
    if (!find.isOpen) findPane = "diff"; // an open bar stays with its pane from file to file
    if (!found) {
      setMode(null);
      setHeader("", "");
      return;
    }
    if (found.root == null) return found.opened ? loadOpened(my, found.rel, byClick) : loadContent(my, found.rel);
    errEl.hidden = true;
    setHeader(ChangesModel.splitName(found.rel).name, absPath(found.root, found.rel));
    setMode("change", kind); // reads the diff if its pane shows
    return loadPaneFile(my, found.root, found.rel);
  }

  /** A commit row: of the file whose diff is on show only the diff changes (the file pane keeps its file). */
  function selectCommit(key, sha) {
    if (mode !== "change" || sel?.key !== key) return select(key, sha);
    restore = null; // a newer selection (seq stays: the file pane's read goes on)
    sel = { key, version: sha };
    renderList();
    setMode("change", "commit");
  }

  /** The key of the row of the file on show from a link or a row without a diff: its row in the changes list when it is
   *  there, else its loose or opened row; null when it is not listed. */
  function curKey() {
    const found = cur && ChangesModel.locate(data, cur.path, PLATFORM);
    let key = found ? ChangesModel.key(found.root, found.rel) : null;
    if (!findRow(key)) key = cur && data.loose.includes(cur.path) ? ChangesModel.key(null, cur.path) : null;
    // a loose or opened row on show (its path may not be the real one)
    if (key == null && findRow(sel?.key)?.root === null) key = sel.key;
    if (key == null && cur) {
      const p = ChangesModel.openedShown(data, PLATFORM).find((o) => ChangesModel.samePath(o, cur.path, PLATFORM));
      if (p !== undefined) key = ChangesModel.key(null, p);
    }
    return key;
  }
  /** The file on show came from a link or a row without a diff: mark its row (curKey; its diff is read if the diff pane
   *  shows). */
  function locateCur() {
    select(curKey(), "uncommitted", false);
    itemsEl.querySelector(".fp-row.active")?.scrollIntoView({ block: "nearest" });
  }

  // --- diff ---------------------------------------------------------------------------------------------

  /** Show the diff of the selected row's version `id` in the diff pane; a selection without one (a loose row, a link
   *  that is not listed) has no changes. `keep` (the file changed on disk): the diff is replaced in place, at the same
   *  scroll position. */
  async function loadDiff(id, keep = false) {
    const found = findRow(sel?.key);
    const my = seq;
    const mine = ++diffSeq;
    const stale = () => my !== seq || mine !== diffSeq;
    const v = view;
    if (!keep) {
      diffOf = sel;
      errEl.hidden = true;
      diffEl.replaceChildren();
    }
    const { scrollTop, scrollLeft } = diffEl;
    const showDiff = (parsed) => {
      const dv = DiffView.render(parsed, h);
      dv._find = PaneFind.diffSource(`diff\n${sel.key}\n${id}`, dv, diffEl);
      show(dv);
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
      const r = id === "uncommitted" && file.state === "?" ? { added: true } : await api.changesDiff(v.sessionId, root, rel, id);
      if (stale()) return;
      if (r.tooLarge) return say("This diff is larger than 2 MB. Use File.");
      if (r.added) return await showAdded(stale, v, root, rel, showDiff, say);
      const parsed = DiffView.parse(r.text);
      if (parsed.binary) say("Binary file.");
      else if (!parsed.lines.length) say("No changes."); // a mode change, a pure rename, a submodule
      else showDiff(parsed);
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
      if (parsed.lines.length) showDiff(parsed);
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
    layoutList(); // the session's fold (the ResizeObserver sees no change when the width stays)
    const my = ++seq;
    setMode(null);
    const rec = memory.get(v.sessionId);
    sel = rec.sel ?? null;
    filterEl.value = rec.filter ?? "";
    if (rec.link) {
      setMode("file", "nodiff");
      cur = { path: rec.link.path, line: rec.link.line, result: null, note: null };
      setHeader(baseName(cur.path), cur.path);
    }
    restore = { seq: my, armed: false, ...scrolls.get(v.sessionId) };
    renderList();
    const read = () => loadList((reads) => afterAttach(my, reads));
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
    cur = { path: r.path, line, result: r, note: null };
    watch(r.path);
    paintFile();
    // its row, when it is listed
    sel = null;
    renderList();
    try {
      await api.changesOpened(v.sessionId, r.path);
    } catch {} // not recorded: the file still shows
    if (my === seq) reloadList();
    return true;
  }

  /** The watched file changed: read it again (readSame: a path that now leads outside the folder shows a note, not the
   *  file, and asks nothing) and show it in place, and with its row's Uncommitted selected its diff too (now if the
   *  diff pane shows, else when it next shows). The list, the mark and the scroll positions stay. */
  async function refresh(changed) {
    if (el.hidden || !view || !mode || cur?.path !== changed) return;
    // a selected repository row is cur's file (in "file" mode the link's own row)
    if (findRow(sel?.key)?.root != null) {
      diskNewer.add(sel.key);
      if (sel.version === "uncommitted") {
        if (diffEl.hidden) diffOf = undefined;
        else loadDiff("uncommitted", true);
      }
    }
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
      return paintFile();
    }
    if (stale()) return;
    if (r.elsewhere) {
      if (mode === "file") return showUnavailable(changed, LEADS_OUT);
      cur.result = null;
      cur.note = LEADS_OUT;
      return paintFile();
    }
    if (!notText(r)) {
      cur.result = r;
      cur.note = null;
    } else if (mode === "file") return showUnavailable(changed, "This file is no longer a text file.");
    else {
      cur.result = null;
      cur.note = "This file is no longer a text file.";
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
      list: left.list ?? scrollOf(itemsEl, itemsEl),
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
    home.append(el);
  }
  /** Whether node is inside the browser while it is on screen. */
  const contains = (node) => !el.hidden && !!node && el.contains(node);

  // --- the find bar ---------------------------------------------------------------------------------------

  const searchedPane = () => (content.hidden ? "diff" : diffEl.hidden ? "file" : findPane);
  const focusPane = () => (searchedPane() === "diff" ? diffEl : content.querySelector(".fp-scroll, .fp-md") ?? el).focus({ preventScroll: true });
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
    find.follow();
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
    else if (act === "add" && view) addRepo();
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
  // the keys typed in the browser are its own: no chat shortcut acts on them, and no key typed elsewhere reaches it.
  // Default actions (copy, select all, scrolling, Tab) are left alone; only Ctrl+F, Esc, the find bar's keys and Enter
  // or Space on a search hit are handled here (no listener further in gets a key).
  el.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Control") return; // the app tracks which Ctrl is down
      if ((e.ctrlKey || e.metaKey) && (ZOOM_KEY.test(e.key) || ZOOM_CODE.test(e.code))) return; // the app's: they come back as changeScale
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "n") return; // the app's: a new session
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
        if (shown) find.open();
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
    /** The session is deleted: the browser detaches if it shows it, and its list and scroll positions go (its stored
     *  record is the app's to drop, after this). */
    forget(sessionId) {
      if (view?.sessionId === sessionId) detach();
      scrolls.delete(sessionId);
      if (dataOf === sessionId) {
        data = dataOf = sel = null;
        commitCache.clear();
        clearFilter();
        renderList();
      }
      for (const fold of collapsed) if (fold.startsWith(`${sessionId}\n`)) collapsed.delete(fold);
      for (const id of unfolded) if (id.startsWith(`${sessionId}\n`)) unfolded.delete(id);
    },
  };
}
