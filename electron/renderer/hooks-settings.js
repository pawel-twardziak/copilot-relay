// The Hooks section of Settings: the app's Copilot hooks of one scope (all repositories or one), the form of a hook,
// and read-only the hooks defined elsewhere. Loaded as a classic <script> before app.js (sets globalThis.HooksSettings);
// the pure helpers are also loaded via require() in tests. Nothing here touches the DOM, AppUi or window.api at load
// time. Names, paths and commands come from files a cloned repository may bring: they are only ever text nodes.
"use strict";
(function () {
  const ALL = "All repositories";
  const ONLY_POWERSHELL = "This script has only PowerShell. In a repository it blocks the tools of people on Linux and macOS.";
  const OUTSIDE = "This file is outside the repository. Others will not have it.";
  const OUTSIDE_BLOCKS = "This file is outside the repository. Others will not have it, and the hook would block their tool calls.";
  const COMMIT_HINT = "These files are meant to be committed. The app does not commit them.";
  const RELOAD_HINT = "Open sessions take changes when they are idle. Sessions in the relay's web page take them when they start again.";
  const RELOAD_FAILED = "Not applied to an open session: it applies to new sessions.";
  const SHELLS = { bash: "bash", powershell: "PowerShell" };
  const KINDS = { script: "Script", prompt: "Prompt (text added to the session)" };

  // ---------------------------------------------------------------------------
  // pure helpers (tested in electron/test/hooks-settings.test.mjs)

  /** The form state for a hook of hooksList (null: a new one). It keeps the fields of every kind and source at once, so
   *  switching between them keeps what was typed. shells: the script fields, the current system's first. */
  function formFromHook(hook, platform) {
    const shells = platform === "win32" ? ["powershell", "bash"] : ["bash", "powershell"];
    if (!hook) return { shells, enabled: true, event: "sessionStart", name: "", kind: "script", source: "inline", bash: "", powershell: "", text: "", file: "", matcher: "", timeout: "30" };
    const { id, enabled, event, name, kind, source, bash, powershell, text, file, matcher, timeoutSec } = hook;
    return { shells, id, enabled, event, name, kind, source, bash, powershell, text, file, matcher, timeout: String(timeoutSec) };
  }

  /** The hooksSave input for a form state; main empties the fields the hook does not use. */
  function payloadFromForm(f) {
    return {
      ...(f.id ? { id: f.id } : {}),
      event: f.event, name: f.name.trim(), kind: f.kind, source: f.source, bash: f.bash, powershell: f.powershell, text: f.text,
      file: f.file.trim(), matcher: f.matcher.trim(), timeoutSec: Number(f.timeout), enabled: f.enabled,
    };
  }

  const kindsFor = (event, events) => (events.find((e) => e.event === event)?.prompt ? ["script", "prompt"] : ["script"]);

  function setEvent(f, event, events) {
    f.event = event;
    if (!kindsFor(event, events).includes(f.kind)) f.kind = "script";
  }

  /** After a refused save: the next one is based on `list`, read again. The form has no field for on/off, so that comes
   *  from the hook as it is now (a hook that is gone: as it was). */
  function rebase(f, list) {
    f.rev = list.rev;
    f.enabled = (f.id && list.hooks.find((h) => h.id === f.id)?.enabled) ?? f.enabled;
  }

  /** [{ event, hooks }] in the order of `events`; an event the app does not know (a file edited by hand) comes last. */
  function groupByEvent(hooks, events) {
    const names = new Set([...events.map((e) => e.event), ...hooks.map((h) => h.event)]);
    return [...names].map((event) => ({ event, hooks: hooks.filter((h) => h.event === event) })).filter((g) => g.hooks.length);
  }

  /** Whether a typed path leads out of the repository. `~/` counts as inside only when the root itself shows the home. */
  function isOutside(file, root, platform) {
    const norm = (p) => (platform === "win32" ? p.replaceAll("\\", "/").toLowerCase() : p);
    const base = norm(root).replace(/\/+$/, "");
    let full = norm(file.trim());
    if (full.startsWith("~/")) {
      const home = /^(\/home\/[^/]+|\/users\/[^/]+|\/root|[a-z]:\/users\/[^/]+)(?=\/|$)/i.exec(base)?.[1];
      if (!home) return true;
      full = home + full.slice(1);
    } else if (!/^([a-z]:)?\//i.test(full)) full = `${base}/${full}`;
    const parts = [];
    for (const part of full.split("/")) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    return !`/${parts.join("/")}/`.startsWith(`/${base.replace(/^\/+/, "")}/`);
  }

  /** What the form warns about, in a repository's scope (root null: all repositories). It does not stop a save. */
  function formWarnings(f, { root, platform }) {
    if (root === null) return [];
    const file = f.source === "file" ? f.file.trim() : "";
    const onlyPowershell = f.kind === "script" && (f.source === "file" ? /\.ps1$/i.test(file) : !f.bash.trim() && Boolean(f.powershell.trim()));
    return [
      f.event === "preToolUse" && onlyPowershell && ONLY_POWERSHELL,
      file && isOutside(file, root, platform) && (f.event === "preToolUse" && f.kind === "script" ? OUTSIDE_BLOCKS : OUTSIDE),
    ].filter(Boolean);
  }

  /** What is wrong with a hook of the list. A preToolUse script that cannot run denies the tool (Copilot's rule). */
  function hookMarks(hook) {
    const blocks = hook.kind === "script" && hook.event === "preToolUse" && hook.enabled
      ? ` It blocks every tool call${hook.matcher ? " the matcher fits" : ""}.` : "";
    return [
      hook.missing && (hook.kind === "script" ? `The script file is missing.${blocks}` : "The prompt's file is missing: no text is added."),
      hook.notExecutable && `The script file is not executable, so it cannot run (chmod +x makes it so).${blocks}`,
      !hook.runsHere && `This script has only PowerShell and does not run on this system.${blocks}`,
      hook.edited && "Edited outside the app: it may run something else than what is shown here.",
    ].filter(Boolean);
  }

  // ---------------------------------------------------------------------------
  // section

  // root: the list's scope; form: the open form's state, with the root and rev it saves to; list: the elements of the
  // list page, null while the form shows; data: the last hooksList answer; confirm: the id of the row that asks;
  // seq: the latest read of the list, a slower earlier one is dropped (othersSeq: the same for the other hooks)
  const st = {
    visible: false, subscribed: false, platform: null, root: null, scopes: null, form: null, list: null, data: null, others: null,
    confirm: null, busy: false, reloadFailed: null, seq: 0, othersSeq: 0,
  };
  const ui = () => globalThis.AppUi;
  const api = () => globalThis.api;
  const section = () => document.getElementById("sec-hooks");
  const scopeName = (root) => root ?? ALL;

  /** Called by the Settings window (settings-page.js) when the section is shown. An open form stays as it was left. */
  function show() {
    st.visible = true;
    if (!st.subscribed) {
      st.subscribed = true;
      api().onHooksReloadFailed(({ message }) => {
        st.reloadFailed = message;
        drawReloadFailed();
      });
    }
    readScopes();
    if (!st.form) openList(null);
  }

  /** Called when another section is shown or the window closes. */
  function hide() {
    st.visible = false;
    if (st.list) st.reloadFailed = null; // it was seen; one that came with the form open waits for the list
  }

  function page(title, side, ...body) {
    const { h } = ui();
    return h("div", { class: "sch-frame" }, h("div", { class: "set-head hk-head" }, h("h3", {}, title), side), h("div", { class: "sch-page" }, ...body));
  }

  // ---------------------------------------------------------------------------
  // list

  /** Main allows only the roots of its last answer. It may take seconds: the list of all repositories does not wait. */
  async function readScopes() {
    let error = "";
    try {
      st.scopes = await api().hooksScopes();
    } catch (e) {
      st.scopes ??= [];
      error = `The repositories could not be read: ${e.message}`;
    }
    drawScopes();
    if (error) say(error, true);
  }

  function drawScopes() {
    if (!st.list) return;
    const { h } = ui();
    // the shown scope stays in the list when its folder is gone
    const roots = [...new Set([...(st.scopes ?? []), ...(st.root === null ? [] : [st.root])])];
    st.list.scope.replaceChildren(
      h("option", { value: "" }, ALL),
      ...roots.map((r) => h("option", { value: r }, r)),
      ...(st.scopes ? [] : [h("option", { disabled: true, value: "?" }, "Reading the repositories…")]),
    );
    st.list.scope.value = st.root ?? "";
  }

  /** The list page of a scope; focus: the data-key of the control that gets the focus when the hooks are there. */
  function openList(root, focus = null) {
    const { h } = ui();
    st.form = null;
    const status = h("p", { class: "hk-status", role: "status" });
    const failed = h("p", { class: "hk-status hk-mark", role: "status" });
    const scope = h("select", { onchange: () => setScope(scope.value || null) });
    const hooks = h("div", { class: "hk-groups" });
    const add = h("button", { class: "primary", "data-key": "add", disabled: true, onclick: () => openForm(null) }, "+ Add hook");
    const commit = h("p", { class: "hint" }, COMMIT_HINT);
    const others = h("div", { class: "hk-others" });
    st.list = { status, failed, scope, hooks, add, commit, others };
    section().replaceChildren(page("Hooks", h("label", { class: "hk-scope" }, "Scope", scope),
      commit, status, hooks, h("div", {}, add), h("p", { class: "hint" }, RELOAD_HINT), failed,
      h("h4", {}, "Other hooks (read-only)"), others));
    setScope(root, focus);
    drawReloadFailed();
  }

  function setScope(root, focus) {
    Object.assign(st, { root, data: null, others: null, confirm: null });
    drawScopes();
    say("");
    st.list.commit.hidden = root === null;
    drawHooks(); // nothing of the last scope stays while this one is read
    drawOthers();
    readOthers();
    return readList(focus);
  }

  function say(text, error = false) {
    if (!st.list) return;
    st.list.status.textContent = text;
    st.list.status.classList.toggle("sch-error", error);
  }

  function drawReloadFailed() {
    if (!st.list) return;
    st.list.failed.textContent = st.reloadFailed === null ? "" : RELOAD_FAILED;
    st.list.failed.title = st.reloadFailed ?? "";
  }

  async function readList(focus = null) {
    const seq = ++st.seq;
    let data = null;
    let error = "";
    try {
      const [answer, platform] = await Promise.all([api().hooksList(st.root), st.platform ?? api().getSettings().then((s) => s.platform)]);
      st.platform = platform;
      data = answer;
      if (data.error) error = `The hook file cannot be read, so it is not changed here: ${data.error}\n${data.file}`;
    } catch (e) {
      error = e.message;
    }
    if (seq !== st.seq || !st.list) return;
    st.data = data;
    if (error) say(error, true);
    drawHooks(focus);
    drawOthers(); // the items added by hand to the app's file are in this answer
  }

  async function readOthers() {
    const seq = ++st.othersSeq;
    const answer = await api().hooksOthers(st.root).catch((e) => ({ hooks: [], warnings: [], errors: [], failed: e.message }));
    if (seq !== st.othersSeq) return;
    st.others = answer;
    drawOthers();
  }

  function drawHooks(focus = null) {
    const { h } = ui();
    const { data } = st;
    const box = st.list.hooks;
    // the control in use is replaced: the focus goes to the one with its key (a confirmation's Cancel has Delete's)
    const key = focus ?? (box.contains(document.activeElement) ? document.activeElement.dataset.key ?? "" : null);
    st.list.add.disabled = !data || Boolean(data.error);
    const groups = data ? groupByEvent(data.hooks, data.events) : [];
    const empty = data && !data.error && !groups.length;
    box.replaceChildren(...groups.map((g) => h("div", { class: "hk-group" }, h("h4", {}, g.event), h("div", { class: "sch-list" }, g.hooks.map(row)))),
      ...(empty ? [h("p", { class: "hint" }, "No hooks here yet.")] : []));
    if (key !== null) ([...section().querySelectorAll("[data-key]")].find((e) => e.dataset.key === key && !e.disabled) ?? section()).focus();
  }

  function row(hook) {
    const { h } = ui();
    const { id, name } = hook;
    const off = Boolean(st.data.error);
    const toggle = h("input", {
      type: "checkbox", checked: hook.enabled, disabled: off, "data-key": `on:${id}`, "aria-label": `Hook ${name}`, title: hook.enabled ? "Switch off" : "Switch on",
      onclick: (e) => (st.busy ? e.preventDefault() : write((root, rev) => api().hooksSetEnabled(root, id, e.target.checked, rev))),
    });
    const ask = (on) => () => ((st.confirm = on ? id : null), drawHooks());
    const actions = st.confirm === id
      ? [
          h("span", { id: "hk-ask" }, `Delete "${name}"?`),
          h("button", { class: "danger", disabled: off, "aria-describedby": "hk-ask", onclick: () => write((root, rev) => api().hooksDelete(root, id, rev)) }, "Delete"),
          h("button", { "data-key": `delete:${id}`, "aria-describedby": "hk-ask", onclick: ask(false) }, "Cancel"),
        ]
      : [
          h("button", { disabled: off, "data-key": `edit:${id}`, "aria-label": `Edit ${name}`, onclick: () => openForm(hook) }, "Edit"),
          h("button", { class: "danger", disabled: off, "data-key": `delete:${id}`, "aria-label": `Delete ${name}`, onclick: ask(true) }, "Delete"),
        ];
    return h("div", { class: "sch-row hk-row" }, toggle,
      h("div", { class: "sch-main" }, h("b", { title: name }, name),
        h("div", { class: "m" }, `${hook.kind} · ${hook.source === "file" ? hook.file : "inline"}`),
        hook.matcher && h("div", { class: "m" }, "matcher ", h("code", {}, hook.matcher)),
        hookMarks(hook).map((text) => h("div", { class: "hk-mark" }, text))),
      h("div", { class: "sch-actions" }, actions));
  }

  /** A write's answer. The failed reload it replaces is forgotten only when something was written: otherwise no reload
   *  runs. (A new failure may come before the answer.) */
  async function send(call) {
    const before = st.reloadFailed;
    st.reloadFailed = null;
    let written = false;
    try {
      const r = await call();
      written = !r.changed;
      return r;
    } finally {
      if (!written) st.reloadFailed ??= before;
      drawReloadFailed();
    }
  }

  /** One write at a time, each based on the list read after the last one. */
  async function write(fn) {
    if (st.busy) return;
    st.busy = true;
    say("");
    const { root, list } = st;
    try {
      const r = await send(() => fn(root, st.data.rev));
      if (st.list === list && st.root === root) say(r.changed ? r.message : "");
    } catch (e) {
      if (st.list === list && st.root === root) say(e.message, true);
    }
    if (st.list === list && st.root === root) { // else the scope shown now is read by itself
      st.confirm = null;
      await readList();
    }
    st.busy = false;
  }

  function drawOthers() {
    if (!st.list) return;
    const { h } = ui();
    const { data, others } = st;
    const line = (event, origin, source, state) => h("tr", {}, [event, origin, source, state].map((text) => h("td", {}, text)));
    const rows = [
      ...(data?.foreign ?? []).map(({ event }) => line(event, "added by hand", data.file, "on")),
      ...(others?.hooks ?? []).map((o) => line(o.event, o.origin, o.source, o.enabled ? "on" : "off")),
    ];
    const none = others && others.failed === null && !rows.length && !others.errors.length;
    st.list.others.replaceChildren(...[
      rows.length && h("table", {}, h("thead", {}, h("tr", {}, ["Event", "Origin", "Source", "State"].map((t) => h("th", { scope: "col" }, t)))), h("tbody", {}, rows)),
      !others && h("p", { class: "hint" }, "Asking Copilot…"),
      none && h("p", { class: "hint" }, "None."),
      others && others.failed !== null && h("p", { class: "hint" }, `Copilot did not list the other hooks: ${others.failed}`),
      ...(others?.warnings ?? []).map((t) => h("p", { class: "hk-mark" }, t)),
      ...(others?.errors ?? []).map((t) => h("p", { class: "sch-error" }, t)),
    ].filter(Boolean));
  }

  // ---------------------------------------------------------------------------
  // form

  function closeForm(f) {
    openList(f.root, f.id ? `edit:${f.id}` : "add");
  }

  /** The form replaces the list with its scope select, so what is typed can only go to the scope it was opened in. */
  function openForm(hook) {
    if (st.busy) return; // the list, and with it the rev, is about to change
    const { h } = ui();
    const { events } = st.data;
    const f = { ...formFromHook(hook, st.platform), root: st.root, rev: st.data.rev, saving: false };
    Object.assign(st, { form: f, list: null });

    const err = h("p", { class: "sch-error hk-status", role: "status" });
    const save = h("button", { class: "primary", type: "submit" }, "Save");
    const warnings = h("div", { class: "hk-status", role: "status" });
    const warn = () => {
      const texts = formWarnings(f, { root: f.root, events, platform: st.platform });
      if (texts.join() !== [...warnings.children].map((e) => e.textContent).join()) warnings.replaceChildren(...texts.map((t) => h("p", { class: "hk-mark" }, t)));
    };
    const field = (label, control, hint) => h("div", { class: "sch-field" }, h("label", {}, label, control), hint && h("p", { class: "hint" }, hint));
    const bind = (el, key) => (el.addEventListener("input", () => ((f[key] = el.value), warn())), el);
    const area = (key, rows, attrs) => bind(h("textarea", { class: "sch-mono", rows, spellcheck: "false", ...attrs }, f[key]), key);
    const choice = (options, value, onchange, attrs) => {
      const el = h("select", { ...attrs, onchange: () => onchange(el.value) }, options.map(([v, label]) => h("option", { value: v, selected: v === value }, label)));
      return el;
    };

    const note = h("p", { class: "hint", id: "hk-note" });
    const kind = h("div", {});
    const content = h("div", { class: "hk-content" });
    const matcher = field("Matcher", bind(h("input", { class: "sch-mono", value: f.matcher, spellcheck: "false" }), "matcher"),
      "A regular expression that picks when the hook runs; for tools it is about the tool's name, such as bash|powershell. Empty: always.");

    function scriptFields() {
      return [...f.shells.map((s) => field(SHELLS[s], area(s, 5))),
        h("p", { class: "hint" }, "At least one of the two.")];
    }
    function fileField() {
      const path = bind(h("input", { type: "text", class: "sch-mono", id: "hk-file", value: f.file, required: true, spellcheck: "false", placeholder: f.root === null ? "an absolute path, or ~/…" : "a path in the repository" }), "file");
      const browse = h("button", { type: "button", onclick: async () => {
        try {
          const picked = await api().pickFile(f.kind === "prompt" ? "Choose the prompt's file" : "Choose the script", f.file.trim() || (f.root ?? undefined));
          if (picked) path.value = f.file = picked;
          warn();
        } catch (e) { err.textContent = e.message; }
      } }, "Browse…");
      return h("div", { class: "sch-field" }, h("label", { for: "hk-file" }, "File"), h("div", { class: "sch-inline" }, path, browse),
        h("p", { class: "hint" }, f.kind === "prompt" ? "A text file in UTF-8. Read each time the hook runs: an edit of the file needs no save here."
          : "A .sh file runs in bash, a .ps1 file in PowerShell, any other file directly: outside Windows it must be executable."));
    }
    /** What depends on the event, the kind and the source; what was typed is in f. */
    function draw() {
      const event = events.find((e) => e.event === f.event);
      note.textContent = event?.note ?? "";
      matcher.hidden = !event?.matcher;
      content.replaceChildren(...(f.source === "file" ? [fileField()]
        : f.kind === "prompt" ? [field("Text", area("text", 8, { required: true }))] : scriptFields()));
      warn();
    }
    function drawKind() {
      kind.replaceChildren(field("Kind", choice(kindsFor(f.event, events).map((k) => [k, KINDS[k]]), f.kind, (v) => ((f.kind = v), draw()), { class: "hk-kind" }),
        kindsFor(f.event, events).length === 1 && "This event takes no prompt: its output cannot add text."));
    }
    // an event the app does not know (the file was edited by hand) stays chosen until another one is
    const names = [...new Set([...events.map((e) => e.event), f.event])];
    const event = choice(names.map((n) => [n, n]), f.event, (v) => (setEvent(f, v, events), drawKind(), draw()), { class: "hk-event", "aria-describedby": "hk-note" });
    const name = bind(h("input", { class: "hk-name", value: f.name, required: true }), "name");
    drawKind();
    draw();

    async function submit() {
      if (f.saving) return;
      f.saving = true; // the button stays enabled: disabled, it would lose the focus
      err.textContent = "";
      try {
        const r = await send(() => api().hooksSave(f.root, payloadFromForm(f), f.rev));
        if (!r.changed) {
          if (st.form === f) closeForm({ ...f, id: r.id });
          else if (st.list && st.root === f.root) readList(); // cancelled meanwhile
          return;
        }
        // nothing was written: the next save is based on the file as it is now
        const now = await api().hooksList(f.root);
        rebase(f, now);
        err.textContent = now.error || `${r.message} Your change is not saved yet: save again to write it.`;
      } catch (e) {
        err.textContent = e.message;
      } finally {
        f.saving = false;
      }
    }

    section().replaceChildren(page(f.id ? `Edit "${f.name}"` : "New hook", null,
      h("p", { class: "hint hk-where" }, `Scope: ${scopeName(f.root)}`),
      h("form", { class: "sch-form", onsubmit: (e) => (e.preventDefault(), submit()) },
        h("div", { class: "sch-field" }, h("label", {}, "Event", event), note),
        field("Name", name),
        kind,
        field("Source", choice([["inline", "Typed here"], ["file", "From a file"]], f.source, (v) => ((f.source = v), draw()), { class: "hk-source" })),
        content,
        matcher,
        field("Timeout (seconds)", bind(h("input", { type: "number", min: 1, max: 600, step: 1, value: f.timeout, required: true }), "timeout")),
        warnings,
        err,
        h("div", { class: "dialog-actions" }, h("button", { type: "button", onclick: () => closeForm(f) }, "Cancel"), save))));
    name.focus();
  }

  const HooksSettings = { show, hide, isOpen: () => st.visible, formFromHook, payloadFromForm, kindsFor, setEvent, rebase, groupByEvent, formWarnings, hookMarks };
  globalThis.HooksSettings = HooksSettings;
  if (typeof module !== "undefined") module.exports = HooksSettings;
})();
