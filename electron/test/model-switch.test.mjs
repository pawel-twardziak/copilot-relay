// Tests for renderer/model-switch.js: the pure part of the dialog of a model switch Copilot asks to confirm (task 4.1,
// design section 4.5), and the dialog's wiring in renderer/app.js and index.html, read from their text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { confirmationOf, decisionCall, DECISIONS, tokensText } from "../backend/sdk-config.mjs";
import { formatTokens } from "../usage.mjs";

const require = createRequire(import.meta.url);
const ModelSwitch = require("../renderer/model-switch.js");

// the question as the SDK handle gives it ([run] CLI 1.0.117: 136k tokens into a 128k model)
const asked = { id: "q1", modelId: "gpt-5-mini", name: "GPT-5 mini", currentTokens: 136000, targetLimit: 128000, longContextLimit: null };
const offered = { ...asked, longContextLimit: 1000000 };

test("the dialog's words: the target, the conversation's size and the target's window; a long context button only when offered", () => {
  const v = ModelSwitch.view(asked);
  assert.equal(v.title, "Switch to GPT-5 mini?");
  assert.equal(v.text, "The conversation (136k tokens) is larger than GPT-5 mini's context window (128k).");
  assert.deepEqual([v.compactLabel, v.cancelLabel, v.longLabel], ["Compact and switch", "Cancel", null]);
  assert.match(v.hint, /model request/);
  assert.equal(ModelSwitch.view(offered).longLabel, "Use the long context window (1M)");
  // a figure Copilot did not give is left out; no name: the model's id
  const bare = ModelSwitch.view({ id: "q2", modelId: "gpt-5-mini", name: null, currentTokens: null, targetLimit: null, longContextLimit: null });
  assert.equal(bare.text, "The conversation is larger than gpt-5-mini's context window.");
  assert.equal(ModelSwitch.view(undefined).title, "Switch to the new model?");
});

test("the figures are the context meter's, and the backend's", () => {
  for (const n of [0, 4, 999, 1000, 16293, 22899, 128000, 136000, 199999, 200000, 999999, 1000000, 1250000]) {
    assert.equal(ModelSwitch.tokens(n), formatTokens(n), String(n));
    assert.equal(tokensText(n), formatTokens(n), String(n));
  }
});

test("the answer of a button or of Esc: anything but compact and an offered long context window is cancel", () => {
  assert.equal(ModelSwitch.decisionOf("compact", asked), "compact");
  assert.equal(ModelSwitch.decisionOf("long_context", offered), "long_context");
  assert.equal(ModelSwitch.decisionOf("long_context", asked), "cancel", "not offered");
  for (const v of ["", "cancel", undefined, null, "delete"]) assert.equal(ModelSwitch.decisionOf(v, offered), "cancel", String(v));
  // every answer is one the backend takes, and makes a call of it
  for (const rv of ["compact", "long_context", "cancel", ""]) {
    const d = ModelSwitch.decisionOf(rv, offered);
    assert.ok(DECISIONS.includes(d), d);
    assert.equal(decisionCall(d, "gpt-5-mini", { modelId: "m-a", tier: "default" }).method, "model.switchTo");
  }
});

test("the question the window gets is the one the backend reads from Copilot's answer", () => {
  const read = confirmationOf({ status: "confirmation_required", confirmation: { targetModelDisplayName: "GPT-5 mini", currentTokens: 136000, targetLimit: 128000, longContextLimit: 1000000 } });
  assert.deepEqual(ModelSwitch.view({ id: "q", modelId: "gpt-5-mini", ...read }), ModelSwitch.view(offered));
});

test("the status line while an answer runs: a compaction and a long context switch; a cancel shows none", () => {
  assert.equal(ModelSwitch.workingText("compact", asked), "Compacting the conversation for GPT-5 mini… (Stop ends the wait)");
  assert.equal(ModelSwitch.workingText("long_context", offered), "Switching to GPT-5 mini with the long context window…");
  assert.equal(ModelSwitch.workingText("cancel", asked), null);
});

test("the line after main's answer", () => {
  const opts = [{ id: "model" }];
  assert.deepEqual(ModelSwitch.outcome({ applied: true, compacted: { before: 135400, after: 22100 }, configOptions: opts }, asked, "compact"), {
    line: "Model: GPT-5 mini. Copilot compacted the conversation first (135.4k → 22.1k tokens).",
  });
  assert.deepEqual(ModelSwitch.outcome({ applied: true, configOptions: opts }, asked, "compact"), { line: "Model: GPT-5 mini. Copilot compacted the conversation first." });
  assert.deepEqual(ModelSwitch.outcome({ applied: true, configOptions: opts }, offered, "long_context"), { line: "Model: GPT-5 mini, with the long context window (1M)." });
  // Copilot switched and kept another tier: the model only (the handle's notice says which tier runs)
  assert.deepEqual(ModelSwitch.outcome({ applied: true, tierKept: true, configOptions: opts }, offered, "long_context"), { line: "Model: GPT-5 mini." });
  assert.deepEqual(ModelSwitch.outcome({ applied: true, deferred: true, configOptions: opts }, offered, "long_context"), {
    line: "Model: GPT-5 mini, with the long context window (1M). It applies when this turn ends.",
  });
  assert.deepEqual(ModelSwitch.outcome({ cancelled: true, configOptions: opts }, asked, "cancel"), {}, "a cancel says nothing: the select went back");
  assert.deepEqual(ModelSwitch.outcome({ refused: "Copilot cancelled the switch to GPT-5 mini.", configOptions: opts }, asked, "compact"), {
    error: "Could not change Model: Copilot cancelled the switch to GPT-5 mini.",
  });
  assert.match(ModelSwitch.outcome({ stopped: true, configOptions: opts }, asked, "compact").line, /^Stopped waiting\. Copilot may still finish the compaction and switch to GPT-5 mini/);
  assert.deepEqual(ModelSwitch.outcome({ confirm: offered, configOptions: opts }, asked, "compact"), { again: offered });
  assert.deepEqual(ModelSwitch.outcome(null, asked, "compact"), { error: "The switch to GPT-5 mini is no longer open: choose the model again." });
  // a cancel of a question a new pick replaced (the UI check's Esc, then a pick before the dialog's close event): the
  // switch it cancelled does not happen all the same, so nothing to say
  assert.deepEqual(ModelSwitch.outcome(null, asked, "cancel"), {});
});

// ---- the dialog in app.js and index.html (no DOM harness: their text, as question-card.test.mjs reads app.js) -----

const here = path.dirname(fileURLToPath(import.meta.url));
const appJs = readFileSync(path.join(here, "..", "renderer", "app.js"), "utf8").replace(/\r\n/g, "\n");
const indexHtml = readFileSync(path.join(here, "..", "renderer", "index.html"), "utf8").replace(/\r\n/g, "\n");
/** The text of a method of a class in app.js: from its first line to its closing brace at the same indentation. */
function method(start) {
  const at = appJs.indexOf(`\n  ${start}`);
  assert.notEqual(at, -1, `not found: ${start}`);
  const end = appJs.indexOf("\n  }\n", at);
  return appJs.slice(at, end + 4);
}

test("index.html: the dialog in the delete dialog's style, Cancel first and focused, the long context button hidden; its script before app.js", () => {
  const dlg = indexHtml.slice(indexHtml.indexOf('<dialog id="model-switch">'), indexHtml.indexOf("</dialog>", indexHtml.indexOf('<dialog id="model-switch">')));
  assert.match(dlg, /<form method="dialog">/);
  assert.match(
    dlg,
    /<div class="dialog-actions">\n\s+<button value="cancel" id="ms-cancel" autofocus>Cancel<\/button>\n\s+<button value="long_context" id="ms-long" hidden><\/button>\n\s+<button value="compact" id="ms-compact" class="primary">Compact and switch<\/button>\n\s+<\/div>/,
  );
  assert.ok(indexHtml.indexOf('<script src="model-switch.js">') > 0 && indexHtml.indexOf('<script src="model-switch.js">') < indexHtml.indexOf('<script src="app.js">'));
});

test("app.js: a select set that Copilot asks to confirm shows the old model, then the dialog; configNotApplied stays for every other answer", () => {
  const set = method("setConfig(configOptions) {");
  assert.match(
    set,
    /const updated = await api\.setConfig\(this\.sessionId, c\.id, requested\);\n(?:\s+\/\/.*\n)+\s+if \(updated\?\.confirm\) \{\n\s+this\.setConfig\(updated\.configOptions\);\n\s+return this\.confirmModelSwitch\(updated\.confirm\);\n\s+\}\n\s+if \(updated\) this\.setConfig\(updated\);/,
  );
  assert.match(set, /const notApplied = SlashCommands\.configNotApplied\(\{ option: c, requested, updated, busy \}\);/);
});

test("app.js: the dialog: Esc is Cancel, the answer through main, busy while it runs, the options of the answer, a new question shown again", () => {
  const m = method("async confirmModelSwitch(confirm) {");
  assert.match(m, /dlg\.returnValue = ""; \/\/ Escape keeps the previous value: Esc is Cancel\n\s+this\.modelQuestion = dlg;[^\n]*\n\s+dlg\.showModal\(\);/);
  assert.match(m, /const decision = ModelSwitch\.decisionOf\(answer, confirm\);/);
  assert.match(m, /long\.hidden = !v\.longLabel;/);
  assert.match(m, /if \(working\) \{\n\s+this\.setBusy\(true\);[^\n]*\n\s+this\.statusEl\.textContent = working;\n\s+\}/);
  assert.match(m, /res = await api\.confirmModelSwitch\(this\.sessionId, confirm\.id, decision\);/);
  assert.match(m, /if \(working\) this\.setBusy\(false\);/);
  assert.match(m, /if \(res\?\.configOptions\) this\.setConfig\(res\.configOptions\);\n\s+const out = ModelSwitch\.outcome\(res, confirm, decision\);\n\s+if \(out\.again\) return this\.confirmModelSwitch\(out\.again\);/);
  // a dead view: the dialog closes as a cancel (the handle's close answered it), nothing is sent after it
  assert.match(m, /this\.modelQuestion = null;\n\s+if \(this\.dead\) return;/);
  assert.match(method("goDead(text) {"), /if \(this\.modelQuestion\?\.open\) this\.modelQuestion\.close\("cancel"\);/);
});

test("preload: the answer goes to main's sessions:confirmModelSwitch", () => {
  const preload = readFileSync(path.join(here, "..", "preload.cjs"), "utf8");
  assert.match(preload, /confirmModelSwitch: \(sessionId, confirmId, decision\) => call\("sessions:confirmModelSwitch", sessionId, confirmId, decision\),/);
});
