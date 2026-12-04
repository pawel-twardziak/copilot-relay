// The dialog of a model switch Copilot asks to confirm (task 4.1; docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md
// section 4.5), without the DOM: its words and buttons, the answer of a button or of Esc, the status line while the
// answer runs, and the line after it. Main gives the question as the SDK handle keeps it: { id, modelId, name,
// currentTokens, targetLimit, longContextLimit } (a figure Copilot did not give is null; longContextLimit is null
// unless Copilot offers the target's long context window). Loaded as a classic <script> (sets globalThis.ModelSwitch)
// and via require() in tests.
"use strict";

/** A token count as the context meter shows it (usage.mjs formatTokens): 999, 22.9k, 128k, 1.25M. */
function tokens(n) {
  if (n < 1000) return String(Math.round(n));
  const trim = (x, d) => x.toFixed(d).replace(/\.?0+$/, "");
  return n < 1e6 ? `${trim(n / 1e3, 1)}k` : `${trim(n / 1e6, 2)}M`;
}

const figure = (n) => typeof n === "number" && Number.isFinite(n) && n > 0;
const nameOf = (confirm) => (typeof confirm?.name === "string" && confirm.name) || confirm?.modelId || "the new model";

/**
 * What the dialog shows. Cancel comes first and has the focus (the dialog's autofocus): the other two answers cost
 * something that cannot be taken back (a compaction is a model request that replaces the earlier messages with a
 * summary; a long context window may count more per request), and a stray Enter must not choose one. "Use the long
 * context window" is there only when Copilot offers it (`longLabel` null otherwise).
 */
function view(confirm) {
  const c = confirm ?? {};
  const name = nameOf(c);
  const size = figure(c.currentTokens) ? ` (${tokens(c.currentTokens)} tokens)` : "";
  const limit = figure(c.targetLimit) ? ` (${tokens(c.targetLimit)})` : "";
  return {
    name,
    title: `Switch to ${name}?`,
    text: `The conversation${size} is larger than ${name}'s context window${limit}.`,
    hint:
      "Compact and switch: Copilot first summarizes the earlier messages with a model request, which takes a while " +
      "and cannot be undone. Cancel keeps the current model.",
    compactLabel: "Compact and switch",
    longLabel: figure(c.longContextLimit) ? `Use the long context window (${tokens(c.longContextLimit)})` : null,
    cancelLabel: "Cancel",
  };
}

/** The answer of the dialog's returnValue: "compact" or "long_context" (only when offered); anything else, Esc's
 *  empty value included, is "cancel". */
function decisionOf(returnValue, confirm) {
  if (returnValue === "compact") return "compact";
  if (returnValue === "long_context" && figure(confirm?.longContextLimit)) return "long_context";
  return "cancel";
}

/** The status line while the answer runs (the view is busy meanwhile, Stop ends the wait), or null for a cancel,
 *  which is quick and changes nothing. */
function workingText(decision, confirm) {
  const name = nameOf(confirm);
  if (decision === "compact") return `Compacting the conversation for ${name}… (Stop ends the wait)`;
  if (decision === "long_context") return `Switching to ${name} with the long context window…`;
  return null;
}

/**
 * What the view does with main's answer (preload confirmModelSwitch): { line } a line for the log, { error } an error
 * line, { again } a new question to show (Copilot asked again), or {} (nothing to say: a cancel). The options of the
 * answer are the view's to show first (the Model select goes back on a cancel or a refusal, shows the new model once
 * it applied).
 */
function outcome(res, confirm, decision) {
  const name = nameOf(confirm);
  // a question no longer open: a cancel wanted no switch, and none comes of it (a pick made right after the dialog
  // closed went to the handle first and replaced it: that pick's own answer speaks); any other answer was not sent
  if (!res) return decision === "cancel" ? {} : { error: `The switch to ${name} is no longer open: choose the model again.` };
  if (res.confirm) return { again: res.confirm };
  if (res.refused) return { error: `Could not change Model: ${res.refused}` };
  if (res.stopped) return { line: `Stopped waiting. Copilot may still finish the compaction and switch to ${name}: a line here says so when it does.` };
  if (res.applied) {
    const when = res.deferred ? " It applies when this turn ends." : "";
    if (decision === "long_context" && res.tierKept) return { line: `Model: ${name}.${when}` }; // a notice says the tier
    if (decision === "long_context") {
      const long = figure(confirm?.longContextLimit) ? ` (${tokens(confirm.longContextLimit)})` : "";
      return { line: `Model: ${name}, with the long context window${long}.${when}` };
    }
    const c = res.compacted;
    const figures = c && Number.isFinite(c.before) && Number.isFinite(c.after) ? ` (${tokens(c.before)} → ${tokens(c.after)} tokens)` : "";
    return { line: `Model: ${name}. Copilot compacted the conversation first${figures}.${when}` };
  }
  return {};
}

const ModelSwitch = { tokens, view, decisionOf, workingText, outcome };
globalThis.ModelSwitch = ModelSwitch;
if (typeof module !== "undefined") module.exports = ModelSwitch;
