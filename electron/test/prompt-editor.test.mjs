// Tests for the pure part of electron/renderer/prompt-editor.js: what picking a template does to the own part, and the
// Setup dialog's words and what a view does with main's answer to a save.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const { pickTemplate, createPromptEditor, commandHint, WINDOWS_QUOTES, SETUP_OK, SETUP_NOTE, setupSaving, setupOutcome } = createRequire(import.meta.url)("../renderer/prompt-editor.js");

const rev = { text: "Review only." };

test("pickTemplate replaces an empty text", () => {
  assert.deepEqual(pickTemplate({ text: "", lastTemplateText: null }, rev), { text: "Review only.", lastTemplateText: "Review only." });
  // only blanks: nothing typed that could be lost
  assert.deepEqual(pickTemplate({ text: "  \n", lastTemplateText: "Other." }, rev), { text: "Review only.", lastTemplateText: "Review only." });
});

test("pickTemplate replaces the untouched text of the last template", () => {
  assert.deepEqual(pickTemplate({ text: "Other.", lastTemplateText: "Other." }, rev), { text: "Review only.", lastTemplateText: "Review only." });
  // the same template again over its own untouched text
  assert.deepEqual(pickTemplate({ text: "Review only.", lastTemplateText: "Review only." }, rev), { text: "Review only.", lastTemplateText: "Review only." });
});

test("pickTemplate asks when the text was typed or edited", () => {
  assert.deepEqual(pickTemplate({ text: "Mine.", lastTemplateText: null }, rev), { ask: true });
  assert.deepEqual(pickTemplate({ text: "Other. Be brief.", lastTemplateText: "Other." }, rev), { ask: true });
  assert.deepEqual(pickTemplate({ text: "Review only. Be brief.", lastTemplateText: "Review only." }, rev), { ask: true });
});

// A DOM-less stand-in for the app's h: just enough element (attributes as properties, children, class lookup) for
// createPromptEditor to build and the tests to read back.
class FakeEl {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this.value = "";
    this.hidden = false;
    this.textContent = "";
  }
  setAttribute(k, v) {
    if (k === "maxlength") this.maxLength = Number(v);
    else this[k] = v;
  }
  addEventListener() {}
  append(...kids) {
    this.children.push(...kids);
  }
  focus() {}
  querySelector(sel) {
    const cls = sel.slice(1);
    for (const c of this.children) {
      if (!(c instanceof FakeEl)) continue;
      if (c.className.split(" ").includes(cls)) return c;
      const found = c.querySelector(sel);
      if (found) return found;
    }
    return null;
  }
}
function h(tag, attrs = {}, ...kids) {
  const el = new FakeEl(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c);
  return el;
}
const base = { defaultPart: "", childPart: null, templates: [], own: "", h };

test("the command field shows the stored command and the Settings one as placeholder", () => {
  const e = createPromptEditor({ ...base, command: { value: "cop --x", settings: "copilot" } });
  const input = e.el.querySelector(".pe-command");
  assert.equal(input.value, "cop --x");
  assert.equal(input.placeholder, "Settings: copilot");
  assert.equal(input.maxLength, 4000);
  assert.equal(e.command(), "cop --x");
});

test("the command field's hint names the Windows quoting rule only on Windows", () => {
  // the fake element keeps text children as strings
  const hintOf = (platform) => createPromptEditor({ ...base, command: { value: "", settings: "copilot", platform } }).el.querySelector(".pe-command-row").querySelector(".hint").children.join("");
  assert.equal(hintOf("linux"), "Empty: the command from Settings. May carry arguments; the app adds --headless --no-auto-update --port 0 at the end.");
  assert.equal(hintOf(undefined), hintOf("linux"));
  assert.equal(hintOf("win32"), 'Empty: the command from Settings. May carry arguments; the app adds --headless --no-auto-update --port 0 at the end. On Windows only double quotes ("…") group an argument.');
  assert.equal(commandHint("win32"), hintOf("win32"));
  assert.equal(WINDOWS_QUOTES, 'On Windows only double quotes ("…") group an argument.');
});

test("without command there is no field", () => {
  const e = createPromptEditor(base);
  assert.equal(e.el.querySelector(".pe-command"), null);
  assert.equal(e.command(), "");
});

// ---- the Setup dialog of a running session (design 4.5) ----

test("the Setup dialog promises no restart for a prompt: Save, and a note that names what restarts", () => {
  assert.equal(SETUP_OK, "Save");
  assert.equal(SETUP_NOTE, "A new prompt applies at once. A new command restarts this session's Copilot; the conversation stays.");
});

test("the status while a Setup save runs names a restart only for a new command (main trims the field)", () => {
  const RESTART = "Restarting this session's Copilot with the new command…";
  const SAVING = "Saving the setup…";
  assert.equal(setupSaving("", "copilot --x"), RESTART);
  assert.equal(setupSaving("copilot --x", ""), RESTART, "back to the Settings command");
  assert.equal(setupSaving("copilot --x", "copilot --y"), RESTART);
  assert.equal(setupSaving("copilot --x", "  copilot --x  "), SAVING);
  assert.equal(setupSaving("", "   "), SAVING);
  assert.equal(setupSaving(undefined, undefined), SAVING);
});

test("main's answer to a Setup save: what the view does", () => {
  const options = [{ id: "model", currentValue: "m" }];
  for (const dead of [false, true]) assert.deepEqual(setupOutcome({ refused: "Wait until Copilot finishes this turn." }, { dead }), { refused: "Wait until Copilot finishes this turn." });
  // main had nothing open to keep: the view is built again from the history
  assert.deepEqual(setupOutcome({ reopen: true }, { dead: true }), { rebuild: true });
  assert.deepEqual(setupOutcome({ reopen: true }, { dead: false }), { rebuild: true }, "the session had ended before the view knew");
  assert.deepEqual(setupOutcome({ unchanged: true }, { dead: true }), { rebuild: true }, "a dead view reopens even unchanged");
  // nothing was closed
  assert.deepEqual(setupOutcome({ unchanged: true }, { dead: false }), { status: null });
  assert.deepEqual(setupOutcome({ applied: true }), { status: "Session prompt changed (no restart needed)." });
  // main restarted it: the view stays
  assert.deepEqual(setupOutcome({ moved: true, configOptions: options }), { moved: true, configOptions: options, status: "Copilot restarted with the new setup. The conversation stays." });
  assert.equal(setupOutcome({ moved: true, configOptions: null }).configOptions, null, "no options: the header keeps its own");
  assert.deepEqual(setupOutcome({ closed: "spawn nope ENOENT" }), {
    dead: "Could not resume this session with the new setup: spawn nope ENOENT\nThe setup is saved. Change it in Setup, or click the session in the list to resume it again.",
  });
});
