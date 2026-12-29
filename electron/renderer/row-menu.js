// The context menu of a session row in the sidebar: which items it has (rowMenuItems, no DOM), where it goes (place),
// and the menu itself (openRowMenu). The caller does what an item stands for (onPick). Folder names are set as text.
// Loaded as a classic <script> (sets globalThis.RowMenu) and via require() in tests.
(function () {
  "use strict";

  const UiState = globalThis.UiState ?? require("./ui-state.js");

  const GAP = 4; // px kept to the window's edges

  /**
   * The items for a session. main: a main session (only these are pinned); open / dead / busy: its view here; relayOn:
   * the broker can keep a sub-session's link. Each { id, label, title?, disabled }.
   */
  function rowMenuItems({ cwd, main, pinned, open, dead, busy, deleting, relayOn }) {
    const item = (id, label, reason = null) => ({ id, label, ...(reason ? { title: reason } : {}), disabled: Boolean(deleting || reason) });
    const noRename = !open || dead ? "Open the session to rename it" : busy ? "Wait until Copilot finishes this turn" : null;
    return [
      ...(cwd ? [{ id: "folder", label: UiState.folderName(cwd), title: cwd, disabled: false }] : []),
      ...(main ? [item("pin", pinned ? "Unpin" : "Pin")] : []),
      item("rename", "Rename…", noRename),
      item("child", "New sub-session…", relayOn ? null : "Sub-sessions need the relay (Settings → Relay)"),
      item("delete", "Delete…"),
    ];
  }

  /** The top left corner for a menu of `size` asked for at `at`, moved so that it stays inside the window. */
  function place(at, size, win) {
    const fit = (p, len, room) => Math.max(GAP, Math.min(p, room - len - GAP));
    return { left: fit(at.x, size.width, win.width), top: fit(at.y, size.height, win.height) };
  }

  /**
   * Shows the menu at (x, y). onPick(id): an item was chosen (the menu is closed already); onClose(byKey): it closed
   * without a choice, byKey with Escape or Tab. One click elsewhere, a wheel turn, a resize or the window losing the
   * focus closes it. Returns { el, close() }.
   */
  function openRowMenu({ items, x, y, h, onPick, onClose }) {
    const pick = (id) => {
      close();
      onPick(id);
    };
    const button = (i) => h("button", { type: "button", role: "menuitem", tabindex: "-1", class: `rm-${i.id}`, title: i.title, disabled: i.disabled, onclick: () => pick(i.id) }, i.label);
    const line = () => h("hr", { role: "separator" });
    const nodes = items.flatMap((i) => {
      if (i.id === "delete") return [line(), button(i)];
      if (i.id !== "folder") return [button(i)];
      const add = h("button", { type: "button", role: "menuitem", tabindex: "-1", class: "rm-new", title: `New session in ${i.title}`, "aria-label": `New session in ${i.title}`, onclick: () => pick("folder") }, "+");
      return [h("div", { class: "rm-folder", role: "none" }, h("span", { class: "rm-path", title: i.title }, `📁 ${i.label}`), add), line()];
    });
    const el = h("div", { class: "row-menu", role: "menu", tabindex: "-1", "aria-label": "Session" }, ...nodes);

    let open = true;
    const dismiss = (byKey) => {
      if (!open) return;
      close();
      onClose?.(byKey);
    };
    const outside = (e) => !el.contains(e.target) && dismiss(false);
    const away = () => dismiss(false);
    function close() {
      if (!open) return;
      open = false;
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("wheel", outside, true);
      window.removeEventListener("resize", away);
      window.removeEventListener("blur", away);
      el.remove();
    }
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener("keydown", (e) => {
      const list = [...el.querySelectorAll("button:not(:disabled)")];
      const at = list.indexOf(document.activeElement);
      const to = { ArrowDown: at + 1, ArrowUp: at <= 0 ? list.length - 1 : at - 1, Home: 0, End: list.length - 1 }[e.key];
      if (to !== undefined) list[to % list.length]?.focus();
      else if (e.key === "Escape" || e.key === "Tab") dismiss(true);
      else return;
      e.preventDefault();
      e.stopPropagation(); // Escape stops a turn elsewhere
    });
    // the focus was moved elsewhere (a closed view, a dialog): Escape would act there with the menu still shown
    el.addEventListener("focusout", (e) => e.relatedTarget && !el.contains(e.relatedTarget) && dismiss(false));
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("wheel", outside, { capture: true, passive: true });
    window.addEventListener("resize", away);
    window.addEventListener("blur", away);

    document.body.append(el);
    const { left, top } = place({ x, y }, el.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight });
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.focus();
    return { el, close };
  }

  const RowMenu = { rowMenuItems, place, openRowMenu };
  globalThis.RowMenu = RowMenu;
  if (typeof module !== "undefined") module.exports = RowMenu;
})();
