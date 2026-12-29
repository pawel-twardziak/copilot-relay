// The Settings window: the list of sections beside the shown one (createPage), and the save of each setting as it
// changes (createSaver). Loaded as a classic <script> before app.js, which has the fields; createSaver is also loaded
// via require() in tests. Nothing here touches the DOM at load time.
"use strict";
(function () {
  /** Saves settings one key at a time. A key is "touched" while its field is being typed in and saved when the field is
   *  left, or by flush() when the section or the window closes first.
   *  read(key): the field's value; send(patch): the save; applied(key, value): after a save;
   *  status({ text, error }): what to show. A failed key stays in the status until a save of it succeeds;
   *  flush() tries it again. */
  function createSaver({ read, send, applied, status }) {
    const touched = new Set();
    const failed = new Map();
    const running = new Set(); // the saves not answered yet
    function save(key) {
      const p = saveNow(key).finally(() => running.delete(p));
      running.add(p);
      return p;
    }
    async function saveNow(key) {
      touched.delete(key);
      const value = read(key);
      try {
        await send({ [key]: value });
      } catch (e) {
        failed.set(key, e.message);
        status({ text: `Not saved: ${[...failed.values()].join(" ")}`, error: true });
        return;
      }
      failed.delete(key);
      status(failed.size ? { text: `Not saved: ${[...failed.values()].join(" ")}`, error: true } : { text: "Saved", error: false });
      await applied(key, value);
    }
    return {
      touch: (key) => touched.add(key),
      isTouched: (key) => touched.has(key),
      save,
      hasFailed: () => failed.size > 0,
      /** Resolves when every save has been answered, the earlier ones too; it does not reject. */
      flush() {
        for (const key of new Set([...touched, ...failed.keys()])) save(key);
        return Promise.allSettled([...running]);
      },
      /** The fields were read again: earlier failures no longer describe them. */
      reset() {
        touched.clear();
        failed.clear();
        status({ text: "", error: false });
      },
    };
  }

  /** The tab an arrow, Home or End key goes to from tab i of n, or null for another key. */
  function tabForKey(key, i, n) {
    switch (key) {
      case "ArrowDown": case "ArrowRight": return (i + 1) % n;
      case "ArrowUp": case "ArrowLeft": return (i - 1 + n) % n;
      case "Home": return 0;
      case "End": return n - 1;
      default: return null;
    }
  }

  /** The modal dialog with its tabs (role=tab, aria-controls: the section's id).
   *  load(): fills the fields before the window opens (it reports its own errors); flush(): saves what is still being
   *  typed; hooks: { [section id]: { show(arg), hide(), ownButton } } for a section with a life of its own
   *  (Hooks, Schedules); ownButton: another button opens it, so ⚙ does not come back to it. */
  function createPage({ dialog, load, flush, hooks = {} }) {
    const tabs = [...dialog.querySelectorAll('[role="tab"]')];
    const idOf = (tab) => tab.getAttribute("aria-controls");
    const body = dialog.querySelector(".page-body");
    // the narrow layout puts the list in rows above the section (style.css)
    const list = dialog.querySelector('[role="tablist"]');
    const narrow = matchMedia("(max-width: 899px)");
    const orient = () => list.setAttribute("aria-orientation", narrow.matches ? "horizontal" : "vertical");
    narrow.addEventListener("change", orient);
    orient();
    let current = null; // the shown section, null while the window is closed
    let last = idOf(tabs[0]); // what ⚙ opens: the last section shown without a button of its own
    let turn = 0;

    function select(id, arg) {
      if (current !== id) {
        leave();
        body.scrollTop = 0;
      }
      current = id;
      if (!hooks[id]?.ownButton) last = id;
      for (const tab of tabs) {
        const on = idOf(tab) === id;
        tab.setAttribute("aria-selected", String(on));
        tab.tabIndex = on ? 0 : -1;
        dialog.querySelector(`#${idOf(tab)}`).hidden = !on;
      }
      hooks[id]?.show(arg);
    }
    function leave() {
      flush();
      if (current) hooks[current]?.hide();
      current = null;
    }
    /** Shows a section (none given: the last one), opening the window when it is closed. The latest call wins. */
    async function open(id, arg) {
      const mine = ++turn;
      if (!dialog.open) {
        leave(); // after an Escape whose close event has not come yet
        await load();
        if (mine !== turn) return;
      }
      select(id ?? last, arg);
      if (!dialog.open) dialog.showModal();
      tabs.find((t) => idOf(t) === current).focus();
    }
    function close() {
      turn++;
      leave();
      if (dialog.open) dialog.close();
    }

    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => {
        if (idOf(tab) !== current) select(idOf(tab));
      });
      tab.addEventListener("keydown", (e) => {
        const to = tabForKey(e.key, i, tabs.length);
        if (to === null) return;
        e.preventDefault();
        select(idOf(tabs[to]));
        tabs[to].focus();
      });
    });
    // Escape closes the dialog itself, and its close event comes late: a window opened again meanwhile stays as it is
    dialog.addEventListener("close", () => {
      if (!dialog.open) leave();
    });
    return { open, close };
  }

  const SettingsPage = { createSaver, createPage, tabForKey };
  globalThis.SettingsPage = SettingsPage;
  if (typeof module !== "undefined") module.exports = SettingsPage;
})();
