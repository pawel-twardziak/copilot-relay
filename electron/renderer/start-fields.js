// The start fields of a new session: Name, Folder, Context, Agent, Model and Reasoning effort. The delegation card
// (mode "card": the values the parent asked for, with their "from" marks and notes) and the New session dialog (mode
// "dialog": the lists of start:lists) show the same fields, built here only (design 2026-12-11-session-start-actions,
// 3.1). effortEntries is pure; createStartFields builds DOM with the app's h.
// Loaded as a classic <script> (sets globalThis.StartFields) and via require() in tests.
(function () {
  "use strict";

  const FolderRow = globalThis.FolderRow ?? require("./folder-row.js");

  const LOADING = "loading…";
  const NAME_PLACEHOLDER = "optional, e.g. fix-login";
  const TIERS = [
    ["default", "200k"],
    ["long_context", "1M"],
  ];

  /** The effort select's entries for `modelValue`: "default" first, then the model's efforts. "" is the model the
   *  session starts on unnamed (the parent's on the card, Copilot's default in the dialog): its efforts are
   *  `inheritedEfforts`. A model with no efforts (or not listed) gives "default" only. */
  function effortEntries(models, modelValue, inheritedEfforts) {
    const efforts = modelValue === "" ? inheritedEfforts : (models ?? []).find((m) => m.value === modelValue)?.efforts;
    return [["", "default"], ...(efforts ?? []).map((e) => [e, e])];
  }

  /** A model-written "from" mark of `start` for `key` (the card's: the parent set that value), or null. */
  function fromMark(h, start, key) {
    return start.from?.[key] ? h("span", { class: "dc-from" }, `from ${start.parentName || "the session"}`) : null;
  }

  /** Why the parent's value for `key` was not taken (the card's), or null. */
  function noteOf(h, start, key) {
    return start.notes?.[key] ? h("p", { class: "hint dc-note" }, start.notes[key]) : null;
  }

  // "" is the default agent and the inherited or default model: the first entry stands for it
  const listed = (list) => (list ?? []).filter((o) => o.value !== "").map((o) => [o.value, o.name || o.value]);

  /**
   * The fields. start: the card's start (delegation.mjs cardStart: values, lists, from, notes, currentModel,
   * parentName), or for the dialog { cwd, defaultTier } (the Settings context, the Context select's first entry; left
   * on it, values().tier is null) with the lists set later by setLists. inheritedEfforts: the efforts of the model the
   * "" entry stands for. pick(current): the folder picker (FolderRow). h: the app's DOM helper.
   * setLists(null) shows "loading…" in the list selects (off until the lists come); setLists(lists) fills them, keeping
   * the chosen agent, model and effort where the new lists offer them. onChange(fn): fn(key) after a field changed
   * ("cwd", "tier", "agent", "model", "effort"; the name is read when needed).
   * @returns {{ el: HTMLElement, values(): { name: string, cwd: string, tier: string | null, agent: string,
   *   model: string, effort: string }, setDisabled(on: boolean): void, setLists(lists: object | null): void,
   *   onChange(fn: (key: string) => void): void }}
   */
  function createStartFields({ start = {}, mode, h, pick, inheritedEfforts = [] }) {
    const card = mode === "card";
    const marks = card ? start : {};
    const listeners = [];
    const changed = (key) => {
      for (const fn of listeners) fn(key);
    };
    let lists = { models: start.models ?? [], agents: start.agents ?? [] };
    let loading = false;
    let disabled = false;
    // the chosen agent, model and effort: what the selects show, and kept while they show "loading…"
    const chosen = { agent: start.agent ?? "", model: start.model ?? "", effort: start.effort ?? "" };
    const counts = { agent: 0, effort: 0 }; // entries of the selects that are off with only one

    const fill = (sel, entries, value) => {
      sel.replaceChildren(...entries.map(([v, label]) => h("option", { value: v }, label)));
      sel.value = entries.some(([v]) => v === value) ? value : entries[0][0];
      return entries.length;
    };
    const select = (cls, key, onPick) => {
      const sel = h("select", { class: cls });
      sel.addEventListener("change", () => {
        if (key in chosen) chosen[key] = sel.value;
        onPick?.();
        changed(key);
      });
      return sel;
    };

    const nameInput = h("input", { class: "sf-name dc-name", spellcheck: "false", placeholder: card ? null : NAME_PLACEHOLDER, required: card });
    nameInput.value = card ? (start.name ?? "") : "";
    const row = FolderRow.createFolderRow({ value: start.cwd ?? "", pick, h, onChange: () => changed("cwd") });
    const contextSel = select("dc-context", "tier");
    const tierLabel = TIERS.find(([v]) => v === start.defaultTier)?.[1] ?? TIERS[0][1];
    fill(contextSel, card ? TIERS : [["", `default (${tierLabel})`], ...TIERS], card ? start.tier : "");
    const agentSel = select("dc-agent", "agent");
    const effortSel = select("dc-effort", "effort");
    const modelSel = select("dc-model", "model", () => {
      fillEffort();
      applyDisabled();
    });
    const first = card ? ["", start.currentModel ? `inherited (${start.currentModel})` : "inherited"] : ["", "default"];

    function fillEffort() {
      counts.effort = fill(effortSel, effortEntries(lists.models, chosen.model, inheritedEfforts), chosen.effort);
      chosen.effort = effortSel.value;
    }
    function render() {
      if (loading) {
        for (const sel of [agentSel, modelSel, effortSel]) fill(sel, [["", LOADING]], "");
      } else {
        counts.agent = fill(agentSel, [["", "default"], ...listed(lists.agents)], chosen.agent);
        fill(modelSel, [first, ...listed(lists.models)], chosen.model);
        chosen.agent = agentSel.value;
        chosen.model = modelSel.value;
        fillEffort();
      }
      applyDisabled();
    }
    function applyDisabled() {
      nameInput.disabled = disabled;
      row.setDisabled(disabled);
      contextSel.disabled = disabled;
      modelSel.disabled = disabled || loading;
      // no custom agents (or a model without efforts): only the default, nothing to change
      agentSel.disabled = disabled || loading || counts.agent < 2;
      effortSel.disabled = disabled || loading || counts.effort < 2;
    }
    render();

    const field = (label, control, key) => [
      h("dt", {}, label),
      h("dd", {}, h("div", { class: "dc-value" }, control, fromMark(h, marks, key)), noteOf(h, marks, key)),
    ];
    const el = h(
      "dl",
      { class: "fields start-fields" },
      field("Name", nameInput, "name"),
      field("Folder", row.el, "cwd"),
      field("Context", contextSel, "tier"),
      field("Agent", agentSel, "agent"),
      field("Model", modelSel, "model"),
      field("Reasoning effort", effortSel, "effort"),
    );

    return {
      el,
      values: () => ({
        name: nameInput.value,
        cwd: row.value(),
        tier: contextSel.value === "" ? null : contextSel.value,
        // while loading the selects show only "loading…": what was chosen before
        ...(loading ? chosen : { agent: agentSel.value, model: modelSel.value, effort: effortSel.value }),
      }),
      setDisabled(on) {
        disabled = on;
        applyDisabled();
      },
      setLists(next) {
        // what the selects show now is what stays chosen while they load
        if (!loading) Object.assign(chosen, { agent: agentSel.value, model: modelSel.value, effort: effortSel.value });
        loading = !next;
        if (next) lists = { models: next.models ?? [], agents: next.agents ?? [] };
        render();
      },
      onChange(fn) {
        listeners.push(fn);
      },
    };
  }

  const StartFields = { createStartFields, effortEntries, fromMark, noteOf };
  globalThis.StartFields = StartFields;
  if (typeof module !== "undefined") module.exports = StartFields;
})();
