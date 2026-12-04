// The Settings option "Send messages during a turn to Copilot at once (steering)" (task 4.7, design 4.2 of
// docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md): how main stores it and hands a steering prompt to the
// handle, and how the window offers it and decides when a message skips the app's queue, read from the text of
// main.mjs, preload.cjs, app.js and index.html (neither main nor the window loads without Electron; see
// main-sdk-backend.test.mjs). The rules themselves are tested in message-queue.test.mjs (canSteer, the chain),
// sdk-backend-orders.test.mjs and sdk-backend-midturn.test.mjs (the backend), scripted-runtime.test.mjs (the double).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const main = read("main.mjs");
const preload = read("preload.cjs");
const appJs = read("renderer", "app.js");
const html = read("renderer", "index.html");
const backend = read("backend", "sdk-backend.mjs");

/** The text from `start` to the next line that is a lone "}" or "});" (at the indentation of a top-level block). */
function body(text, start) {
  const at = text.indexOf(start);
  assert.notEqual(at, -1, `not found: ${start}`);
  const end = text.slice(at).search(/\n\}\)?;?\n/);
  return text.slice(at, at + end);
}
/** A method of SessionView in app.js, from its name to the next line that is a lone "  }". */
function method(start) {
  const at = appJs.indexOf(`\n  ${start}`);
  assert.notEqual(at, -1, `not found: ${start}`);
  const end = appJs.slice(at + 1).search(/\n  \}\n/);
  return appJs.slice(at + 1, at + 1 + end);
}

test("the setting is off by default: a settings file without it, or a form that does not send it, keeps it off", () => {
  const get = body(main, 'handle("settings:get"');
  assert.match(get, /\n  steerMidTurn: loadSettings\(\)\.steerMidTurn === true,\n/);
  assert.match(get, /\n  steerAvailable: backend\.steering === true,\n/, "the window learns whether the backend has Copilot's queue");
  const set = body(main, 'handle("settings:set"');
  assert.match(set, /\n  next\.steerMidTurn = s\.steerMidTurn === true;/);
  assert.ok(set.indexOf("next.steerMidTurn =") < set.indexOf("saveSettings("), "set before the save");
  // the SDK backend has it; the ACP one does not (no `steering` there: the window ignores the option)
  assert.match(backend, /\n    steering: true,\n/);
  assert.match(backend, /\n      steering: true, \/\/ prompt\(blocks, \{ steer \}\)/);
  assert.doesNotMatch(read("backend", "acp-backend.mjs"), /steering/);
});

test("the dialog: an unchecked box with its hint, read from and saved to the settings; the window applies it only where the backend has it", () => {
  assert.match(html, /<input id="set-steer" type="checkbox" \/> Send messages during a turn to Copilot at once \(steering\)/);
  assert.doesNotMatch(html, /id="set-steer"[^>]*checked/, "not checked by default");
  assert.match(html, /The app's queue \(edit, reorder, delete before sending\) is not used for it\./);
  const open = body(appJs, "async function openSettings(");
  assert.match(open, /\$\("#set-steer"\)\.checked = s\.steerMidTurn === true;/);
  assert.match(open, /\$\("#set-steer"\)\.disabled = !steerAvailable;/);
  assert.match(appJs, /\n    steerMidTurn: \$\("#set-steer"\)\.checked,/);
  assert.match(appJs, /\n  steerMidTurn = \$\("#set-steer"\)\.checked && steerAvailable;\n/);
  assert.match(appJs, /\n    steerMidTurn = s\.steerMidTurn === true && steerAvailable;\n/);
  assert.match(appJs, /\nlet steerMidTurn = false;\n/);
});

test("the window: a message typed while its prompt runs is asked of canSteer first; a steering one goes to runPrompt with { steer: true }, else the queue and the hold as before", () => {
  const send = method("send() {");
  const busy = send.slice(send.indexOf("if (this.busy) {"));
  const check = busy.indexOf("MessageQueue.canSteer(");
  assert.ok(check > 0 && check < busy.indexOf("const holdIt = this.holdsTyped();"), "before the queue and the hold");
  assert.match(busy, /const steer = \{ enabled: steerMidTurn, prompting: this\.prompting, blocked: this\.chain\.midTurnBlocked\(\), command: Boolean\(cmd \|\| rename \|\| command\) \};/);
  assert.match(
    busy,
    /\n\s+if \(MessageQueue\.canSteer\(\{ \.\.\.steer, edit: this\.edit, historyOp: this\.historyOp, deleting: this\.deleting, dead: this\.dead \}\)\) \{\n\s+this\.takeInput\(\);\n\s+this\.runPrompt\(text, this\.userBubble\(text\), "app", null, \{ steer: true \}\);\n\s+return;\n\s+\}/,
  );
  // the queue and the hold are unchanged behind it
  assert.match(busy, /if \(holdIt\) this\.holdTyped\(text, command\);\n\s+else this\.enqueue\(\{ kind: "app", text, prompt: text, command \}\);/);
  // Send is enabled for it only while a prompt of the view runs
  assert.match(method("sendsWhileBusy() {"), /return queueMidTurn \|\| this\.holdsTyped\(\) \|\| \(steerMidTurn && this\.prompting\);/);
});

test("runPrompt: only a steering prompt asks main to steer; it keeps the turn's delivery and the reply fallback's chain, and its bubble is marked", () => {
  const run = method("async runPrompt(");
  assert.match(run, /api\.prompt\(this\.sessionId, sent, source, fb\.meta \?\? undefined, steer \? \{ steer: true \} : undefined\)/);
  assert.match(run, /if \(!midTurn && !steer\) this\.delivery = delivery;/);
  assert.match(run, /this\.fallbackPrompt\(\{ source, item, midTurn: midTurn \|\| steer, answer, isCmd, isContinue \}\)/);
  assert.match(run, /this\.chain\.start\(\{ midTurn, delivery, steer \}\)/);
  assert.match(run, /if \(steer\) this\.steerNote\(bubble, MessageQueue\.STEER_NOTE\);/);
  assert.match(run, /if \(end\.steerStopped\) this\.steerNote\(bubble, MessageQueue\.STEER_STOPPED\);/);
  // the IPC carries the options to main
  assert.match(preload, /prompt: \(sessionId, text, source = "relay", meta, options\) => call\("sessions:prompt", sessionId, text, source, meta, options\),/);
});

test("main hands { steer } to the handle only for text the owner typed, never for a command, and only on a handle that has Copilot's queue", () => {
  const prompt = body(main, 'handle("sessions:prompt"');
  assert.match(prompt, /^handle\("sessions:prompt", async \(sessionId, text, source = "relay", meta = null, options = null\) => \{/);
  assert.match(prompt, /const steer = options\?\.steer === true && source === "app" && !cmd && session\.capabilities\.steering === true;/);
  assert.match(prompt, /await session\.prompt\(blocks, \{ steer \}\);/);
  // the rest of a prompt is shared: the keeper waits first, the turn counts as one of the app's
  assert.ok(prompt.indexOf("await keeper.whenIdle(sessionId)") < prompt.indexOf("const steer ="));
  assert.ok(prompt.indexOf("const steer =") < prompt.indexOf("if (beginPrompt(entry))"));
});
