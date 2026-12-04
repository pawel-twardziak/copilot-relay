// Pure helpers for the slash-command popup, the agent picker and the header selects (no DOM).
// Loaded as a classic <script> (sets globalThis.SlashCommands) and via require() in tests.
"use strict";

// Text after the leading "/" up to the caret, while the caret is still inside the first word.
function commandToken(text, caret) {
  if (text[0] !== "/" || caret < 1) return null;
  const head = text.slice(0, caret);
  if (/\s/.test(head)) return null;
  return head.slice(1);
}

// Prefix matches first, then substring matches; original order kept within each group.
function filterCommands(commands, token) {
  const t = token.toLowerCase();
  const starts = [];
  const contains = [];
  for (const c of commands) {
    const i = c.name.toLowerCase().indexOf(t);
    if (i === 0) starts.push(c);
    else if (i > 0) contains.push(c);
  }
  return [...starts, ...contains];
}

function insertCommand(text, name) {
  const rest = text.replace(/^\/\S*/, "").replace(/^\s+/, "");
  const head = `/${name} `;
  return { text: head + rest, caret: head.length };
}

function parseWithArg(text, command) {
  const m = new RegExp(`^/${command}(?:\\s+([\\s\\S]*))?$`).exec(text.trim());
  return m ? (m[1] ?? "").trim() : null;
}

function parseAgentCommand(text) {
  const arg = parseWithArg(text, "agent");
  return arg === null ? null : { arg };
}

function parseRenameCommand(text) {
  const name = parseWithArg(text, "rename");
  return name ? { name } : null;
}

function isCommandPrompt(text) {
  return text.trimStart().startsWith("/");
}

function matchAgent(options, arg) {
  const a = arg.trim().toLowerCase();
  if (!a) return null;
  const found = options.find((o) => String(o.value).toLowerCase() === a || String(o.name ?? "").toLowerCase() === a);
  if (found) return found;
  if (a === "copilot" || a === "default") return options.find((o) => o.value === "") ?? null;
  return null;
}

function agentPickerModel(option) {
  const entries = [];
  const seen = new Set();
  for (const o of option?.options ?? []) {
    if (seen.has(o.value)) continue;
    seen.add(o.value);
    entries.push({ value: o.value, name: o.name ?? o.value, description: o.description ?? "" });
  }
  const current = option?.currentValue ?? "";
  if (option?.currentValue != null && !seen.has(current)) {
    entries.push({ value: current, name: `${current} (not found)`, description: "", missing: true });
  }
  return { show: entries.length > 1, entries, current };
}

/** The line for a model select change Copilot answered without applying it (its option in `updated` still holds
 *  another value), or null when it was applied or there is nothing to compare with. A switch the conversation does
 *  not fit is a question, which the window shows as the model switch dialog (task 4.1, model-switch.js); a switch
 *  Copilot refuses throws (the window says why); one during a turn is queued and the options show it. So this line is
 *  left for an answer none of these covers (a status no run has shown), where the context size is the likeliest
 *  reason; during a turn Copilot may only defer the switch to the turn's end, hence the softer wording when `busy`.
 *  It also fires when a later pick's switch went out before an earlier pick's answer was read (backlog
 *  2026-12-04-sdk-model-switch-dialog-deferred.md, C8). Only the model: another option Copilot may answer first and
 *  apply a moment later (a config_option_update), which would read as a refusal. */
function configNotApplied({ option, requested, updated, busy = false }) {
  if (option.id !== "model") return null;
  const now = Array.isArray(updated) ? updated.find((c) => c.id === option.id) : null;
  if (!now || now.currentValue === requested) return null;
  const nameOf = (value) => (now.options ?? option.options ?? []).find((o) => o.value === value)?.name ?? value;
  const kept = `"${nameOf(now.currentValue)}"`;
  const target = `"${nameOf(requested)}"`;
  const fix = "compact it (/compact), or choose a larger context window if that model has one, then try again.";
  if (busy) {
    return `Model is still ${kept}: Copilot may switch to ${target} when this turn ends. If it does not, the session's context is probably too large for ${target}: ${fix}`;
  }
  return `Model was not changed: Copilot kept ${kept}. The session's context is probably too large for ${target}: ${fix}`;
}

const SlashCommands = {
  commandToken,
  filterCommands,
  insertCommand,
  parseAgentCommand,
  parseRenameCommand,
  isCommandPrompt,
  matchAgent,
  agentPickerModel,
  configNotApplied,
};
globalThis.SlashCommands = SlashCommands;
if (typeof module !== "undefined") module.exports = SlashCommands;
