// What main.mjs must do because an SDK handle differs from an ACP one, read from main's text (main cannot be loaded
// without Electron; see backend-seam.test.mjs for the same approach).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(path.join(ROOT, "main.mjs"), "utf8").replace(/\r\n/g, "\n");
const appJs = readFileSync(path.join(ROOT, "renderer", "app.js"), "utf8").replace(/\r\n/g, "\n");

/** The text of a top-level function or IPC handler, from its first line to the next line that is a lone "}" or "});". */
function body(start) {
  const at = main.indexOf(start);
  assert.notEqual(at, -1, `not found: ${start}`);
  const end = main.slice(at).search(/\n\}\)?;?\n/);
  return main.slice(at, at + end);
}

test("a failed create or open takes the session out of `open` itself: an SDK close() gives no exit", () => {
  const drop = body("function dropFailedStart(");
  assert.match(drop, /open\.get\(sessionId\)/);
  assert.match(drop, /entry\?\.handle === handle/, "only the entry of this handle");
  for (const call of ["open.delete(sessionId)", "keeper.closed(sessionId)", "dropReopenCards(sessionId)", "dropLinkCards(sessionId)", "heldCache.drop(sessionId)", "pendingRequests.dropForParent(sessionId)", "usage.forget(sessionId)", "tracker.closed(sessionId)", "entry.relay?.stop()"]) {
    assert.ok(drop.includes(call), call);
  }
  // before attach() there is no relay client: what relayPrepare() gives has no stop(), and a throw here would hide the
  // start's own error and skip stopHandle()
  assert.doesNotMatch(drop, /\belse\b/);
  assert.match(drop, /\n  stopHandle\(handle\);$/, "the handle is stopped in every case");
  assert.match(body("async function createSession("), /catch \(e\) \{\n\s+dropFailedStart\(handle\.sessionId, handle\);/);
  assert.match(body("async function openSession("), /catch \(e\) \{\n\s+dropFailedStart\(sessionId, handle\);/);
});

test("a delete cancels a running turn, also one the app did not start, closes the session, then asks the backend", () => {
  const del = body('handle("sessions:delete"');
  assert.doesNotMatch(del, /unbuilt/, "the SDK backend's delete is built (3.25)");
  // an SDK handle's close is a detach that sends no clear or abort: its cancel is awaited first, bounded; ACP's is not
  assert.match(
    del,
    /if \(turnRunning\(e\) \|\| e\?\.handle\.pendingPermissions\) \{\n\s+const cancelling = cancelTurn\(sessionId, e\);\n(\s+\/\/.*\n)*\s+if \(e\.handle\.capabilities\?\.nativeHistory\) await settledOrAfter\(cancelling, DELETE_CANCEL_WAIT_MS\);\n\s+\}\n/,
  );
  assert.match(body("function cancelTurn("), /\n  return e\.handle\.cancel\(\);$/, "the handle's cancel promise is handed on");
  const order = ["deleting.add(sessionId)", "if (turnRunning(e)", "await settledOrAfter(cancelling", "await closeAndWait(sessionId)", "await backend.delete(sessionId", "records.forget(sessionId)"].map((s) => del.indexOf(s));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `in order: ${order}`);
  // longer than the handle's own wait for a send under way (5 s, design 4.2), so its clear and abort still go out
  const wait = Number(/\nconst DELETE_CANCEL_WAIT_MS = ([\d_]+);/.exec(main)?.[1].replaceAll("_", ""));
  assert.ok(wait > 5000, `DELETE_CANCEL_WAIT_MS ${wait}`);
  const settled = body("function settledOrAfter(");
  assert.match(settled, /Promise\.race\(\[Promise\.resolve\(promise\)\.catch\(\(\) => \{\}\), after\]\)\.finally\(\(\) => clearTimeout\(timer\)\)/);
  // the Stop button's answer does not wait for the cancel, as before
  assert.match(body('handle("sessions:cancel"'), /\{\n\s+cancelTurn\(sessionId, getOpen\(sessionId\)\);/);
});

test("a fork, a delete and a count of a session that is not open run on its own command's runtime", () => {
  assert.match(body('handle("sessions:delete"'), /await backend\.delete\(sessionId, \{ command: commandFor\(sessionId\) \}\);/);
  assert.match(body('handle("sessions:fork"'), /await backend\.fork\(sessionId, target, \{ [^}]*command: commandFor\(sessionId\) \}\);/);
  assert.match(main, /handle\("sessions:countFrom", async \(sessionId, target\) => backend\.countFrom\(sessionId, cutTarget\(target\), \{ command: commandFor\(sessionId\) \}\)\);/);
  // the command store is cleaned only after the backend's delete, which reads it through commandFor
  const del = body('handle("sessions:delete"');
  assert.ok(del.indexOf("await backend.delete(") < del.indexOf("commands.delete(sessionId)"));
});

test("a truncate of an open SDK session runs on its handle, which closes itself; main then cleans up as for a close", () => {
  const cut = body('handle("sessions:truncate"');
  // after the prompt refusal and inside historyOp, before the ACP path's countFrom and closeAndWait
  const native = cut.indexOf("if (entry?.handle.capabilities?.nativeHistory) return truncateOpen(sessionId, entry, target);");
  assert.ok(native > cut.indexOf("await refuseWhilePrompting(sessionId);") && native > cut.indexOf("return historyOp(sessionId"));
  assert.ok(native < cut.indexOf("await backend.countFrom(sessionId, target)"));
  assert.ok(native < cut.indexOf("await closeAndWait(sessionId)"));
  assert.match(cut, /if \(!backend\.truncate\) throw new Error\("This session is not open\./, "a session that is not open is refused before anything changes");
  const open = body("async function truncateOpen(");
  assert.match(open, /await entry\.handle\.truncate\(target\)/);
  assert.match(open, /pendingForwards\.drop\(sessionId\)/);
  assert.match(open, /finally \{\n\s+if \(open\.get\(sessionId\) === entry && entry\.handle\.exited\) await closeEntry\(sessionId\);/, "the clean-up also after a failed cut that closed the handle");
});

test("a fork is named after the title the window shows, and gets the source's folder", () => {
  assert.match(main, /if \(u\?\.sessionUpdate === "session_info_update" && u\.title\) entry\.title = u\.title;/);
  const fork = body('handle("sessions:fork"');
  assert.match(fork, /const source = open\.get\(sessionId\);\n\s+const res = await backend\.fork\(sessionId, target, \{ cwd: source\?\.cwd \?\? null, name: source\?\.title \?\? null, /);
});

test("the context tier: the handle reads main's stored tier, the Context select shows its live tier, a live set that turns into a reopen is refused", () => {
  assert.match(main, /const viewConfig = \(sessionId, configOptions\) => withContextOption\(configOptions, tiers\.get\(sessionId\), loadSettings\(\)\.contextTier, open\.get\(sessionId\)\?\.handle\?\.liveTier\);/);
  assert.match(body("async function createSession("), /tierOf: sessionTier,/);
  assert.match(body("async function openSession("), /tierOf: sessionTier,/);
  const live = body("function liveTierSwitch(");
  assert.match(live, /if \(res\.refused\) throw new Error\(res\.refused\);\n\s+(\/\/.*\n\s+)*if \(res\.reopen \|\| !Array\.isArray\(res\.configOptions\)\) throw new Error\(LIVE_TIER_LOST\);/);
});

test("a new prompt alone goes to the open session live; the restart stays for the rest", () => {
  const set = body('handle("sessions:setPrompt"');
  assert.match(set, /const entry = open\.get\(sessionId\);/);
  assert.match(set, /await entry\.handle\.setPrompt\(promptFor\(sessionId\)\)/, "the prompt as saved, as a reopen builds it");
  assert.match(set, /if \(res\?\.applied\) keeper\.activity\(sessionId\);/);
  assert.match(set, /saveSetup\(\{ \.\.\.restartGuards\(sessionId\), sessionId, own, command, prompts, commands, live \}\)/);
});

test("a slash command of the session's list that the owner typed runs as Copilot's command; anything else is a prompt", () => {
  // which text is a command is sdk-commands.mjs commandCall's (tested there): the owner's sources, the session's names
  const prompt = body('handle("sessions:prompt"');
  assert.match(prompt, /const cmd = session\.capabilities\.commands \? commandCall\(\{ source, text, names: entry\.commandNames \}\) : null;/);
  assert.match(prompt, /const stop = cmd \? await session\.command\(cmd\.name, cmd\.input\) : await session\.prompt\(blocks\);/);
  // a command takes no images and makes no notes about them
  assert.match(prompt, /cmd\n\s+\? \{ blocks: \[\], notes: \[\] \}\n\s+: await promptBlocks\(text, cwd,/);
  // the command and the prompt share the rest: whenIdle, the keeper's turn, beginPrompt, the reply fallback's chain
  assert.ok(prompt.indexOf("await keeper.whenIdle(sessionId)") < prompt.indexOf("const cmd ="));
  assert.ok(prompt.indexOf("if (beginPrompt(entry))") < prompt.indexOf("const stop = cmd ?"));
  // the names come from the session's last list, also one that arrives during a keeper turn
  const attach = body("function attach(");
  assert.match(attach, /if \(u\?\.sessionUpdate === "available_commands_update"\) entry\.commandNames = commandNames\(u\.availableCommands\);/);
  assert.ok(attach.indexOf("entry.commandNames =") < attach.indexOf("const turn = entry.keeping;"));
});

test("rename gives back the name as the handle set it; a delegated child is created with its name", () => {
  assert.match(body('handle("sessions:rename"'), /return slashRename\(sessionId, entry, name\);/);
  assert.match(body("async function slashRename("), /const set = await entry\.handle\.rename\(name\);\n\s+return typeof set === "string" && set \? set : name;/);
  assert.match(body("async function createSession("), /name: link\.name,/);
});

test("the keeper's compaction: the backend's line when no reply streamed, so the notice can count the messages", () => {
  const run = body("async function keeperRun(");
  assert.match(run, /if \(kind === "compact"\) compacted = await entry\.handle\.compact\(text\);/);
  assert.match(run, /const said = turn\.text \|\| \(kind === "compact" && typeof compacted\?\.text === "string" \? compacted\.text : ""\);/);
  assert.match(run, /error = said\.trim\(\)\.slice\(0, 300\) \|\| "Copilot did not confirm it\.";/);
  assert.match(run, /return \{ text: said, toolCalled: turn\.toolCalled, error \};/);
});

test("the keeper counts a session whose history is being cut as busy, and plans again when the cut leaves it open", () => {
  // a ping that started during the truncate's read would run under the cut (the handle refuses it then, too)
  assert.match(body("function keeperFacts("), /\n\s+busy: [^\n]*\|\| historyBusy\.has\(sessionId\),\n/);
  assert.match(body("async function historyOp("), /finally \{\n\s+historyBusy\.delete\(sessionId\);\n\s+if \(open\.has\(sessionId\)\) keeper\.replan\(sessionId\);\n\s+\}/);
});

test("the keeper and the meter follow a turn the app did not start (the handle's busy)", () => {
  assert.match(body("function keeperFacts("), /busy: Boolean\(e\.prompting\) \|\| Boolean\(e\.handle\.busy\) \|\|/);
  const attach = body("function attach(");
  const on = attach.slice(attach.indexOf('handle.on("busy"'));
  assert.ok(on.length > 0, "attach listens to busy");
  assert.match(on, /if \(open\.get\(sessionId\) !== entry\) return;/);
  assert.match(on, /if \(busy\) \{\n\s+keeper\.activity\(sessionId\);\n\s+if \(keeperOn\(sessionId\)\) keeper\.turnStarted\(sessionId\);\n\s+\} else \{\n\s+usage\.refresh\(sessionId\);\n\s+keeper\.turnEnded\(sessionId\);/);
});

test("a slash command a person types in the relay page waits for the end of the turn, as a typed one does", () => {
  // a command runs through commands.invoke and interrupts nothing: delivered mid-turn it would leave the running task
  // marked interrupted and send its "continue" for nothing (message-queue.js canDeliverMidTurn reads head.command)
  assert.match(appJs, /const command = human && SlashCommands\.isCommandPrompt\(String\(m\.prompt \?\? ""\)\);\n[^\n]*\n    this\.enqueue\(\{ kind: "relay", [^\n]*, command \}\);/);
});

test("quitting: the handles are closed first, the runtimes stop after the backend's stop (a session without a turn is deleted on its runtime first)", () => {
  const kill = body("function killAll(");
  const order = ["stopHandle(handle)", "open.clear()", "backend.stopAll()", "runtime.stopAll()"].map((s) => kill.indexOf(s));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `in order: ${order}`);
  assert.match(kill, /\(runtimeStopping = Promise\.all\(\[runtimeStopping, backendStopped\.then\(\(\) => runtime\.stopAll\(\)\)\]\)\.catch\(\(\) => \{\}\)\)/, "the runtimes' stop waits for the backend's, and will-quit for both");
  assert.match(kill, /const backendStopped = Promise\.resolve\(\)\n\s+\.then\(\(\) => backend\.stopAll\(\)\)\n\s+\.catch\(\(\) => \{\}\);/, "a backend stop that throws or rejects still stops the runtimes");
  assert.equal((kill.match(/runtime\.stopAll\(\)/g) ?? []).length, 1);
});

test("a delegated child discarded before its task prompt is deleted once its handle is closed, only without a turn, bounded and logged (design 4.6)", () => {
  const create = body("async function createChild(");
  const from = create.indexOf("const discard = async () => {");
  const discard = create.slice(from, create.indexOf("\n  };", from));
  const order = ["const { handle } = child.entry;", "const own = open.get(child.sessionId) === child.entry && !opening.has(child.sessionId);", "closeEntry(child.sessionId)", "deleteDiscarded(child.sessionId)", 'send("delegation:closed"'].map((s) => discard.indexOf(s));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `in order: ${order}`);
  // only a child without a turn (the user may have typed into it meanwhile), read from the SDK handle after the close;
  // never while its ACP process lingers, and never on ACP (its handle has no hadTurn: undefined is not false)
  // and only the entry createChild made, read before the close: a restart during the registration wait reopened
  // the session under the same id (a resume the user may work in), and that one is never deleted
  assert.match(discard, /\n\s+if \(own && closed && handle\.hadTurn === false\) await deleteDiscarded\(child\.sessionId\);/);
  assert.doesNotMatch(discard, /closeEntry\(child\.sessionId, \{ wait: true \}\)/, "no wait: ACP never deletes, the SDK close ignores it");
  assert.equal((discard.match(/deleteDiscarded\(/g) ?? []).length, 1);
  // every discard goes through it: the card's choice refused, the relay not registered in time, a setup error
  assert.equal((create.match(/await discard\(\);/g) ?? []).length, 3);
  const del = body("async function deleteDiscarded(");
  assert.match(del, /backend\.delete\(sessionId, \{ command: commandFor\(sessionId\) \}\)/, "on the child's own command's runtime");
  assert.match(del, /await settledOrAfter\(deleting, DISCARD_DELETE_WAIT_MS\)/, "bounded");
  assert.match(del, /\(e\) => \{\n\s+console\.warn\(`\[delegation\] could not delete the discarded session/, "a failure is logged");
  assert.doesNotMatch(del, /\bthrow\b/);
});

test("the MCP servers (design 3.7): main keeps the last list for a window that reloads; the reload is refused during a turn and on a handle without it", () => {
  assert.match(body("function attach("), /\n\s+if \(u\?\.sessionUpdate === "mcp_servers_update"\) entry\.mcp = u;/);
  // the view a reloaded window builds for a session still open gets the list: it is sent only when it changes
  const resume = body("async function resumeSession(");
  const already = resume.slice(0, resume.indexOf("alreadyOpen: true"));
  assert.match(already, /const mcp = open\.get\(sessionId\)\.mcp;\n\s+if \(mcp\) send\("session:update", \{ sessionId, update: mcp \}\);\n\s+return \{ sessionId, cwd, configOptions: null, $/);
  const reload = body('handle("sessions:mcpReload"');
  const order = ["await keeper.whenIdle(sessionId);", "const entry = getOpen(sessionId);", 'typeof entry.handle.reloadMcp !== "function"', "if (turnRunning(entry)) throw", "await entry.handle.reloadMcp();"].map((s) => reload.indexOf(s));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `in order: ${order}`);
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8");
  assert.match(preload, /mcpReload: \(sessionId\) => call\("sessions:mcpReload", sessionId\),/);
});

/** A method of the window's SessionView, from its name to the end of its body. */
const method = (name) => {
  const at = appJs.indexOf(`\n  ${name}(`);
  return appJs.slice(at, appJs.indexOf("\n  }\n", at));
};

test("the window's MCP chip: shown from mcp_servers_update, kept for a view not built yet, cleared with the view or its death; a notice waits for its view", () => {
  assert.match(appJs, /case "mcp_servers_update":\n\s+this\.setMcp\(u\.servers \?\? \[\]\);\n\s+break;/);
  assert.match(appJs, /function flushEarly\(v\) \{[^}]*\n  if \(lastMcp\.has\(v\.sessionId\)\) v\.setMcp\(lastMcp\.get\(v\.sessionId\)\);/);
  const drop = appJs.slice(appJs.indexOf("function dropView("), appJs.indexOf("\n}\n", appJs.indexOf("function dropView(")));
  assert.match(drop, /lastMcp\.delete\(id\);/);
  assert.match(drop, /v\?\.toggleMcp\(false\);/, "its document listener goes");
  const dead = appJs.slice(appJs.indexOf("  markDead({"), appJs.indexOf("\n  }\n", appJs.indexOf("  markDead({")));
  assert.match(dead, /lastMcp\.delete\(this\.sessionId\);[^\n]*\n\s+this\.setMcp\(\[\]\);/);
  // the relay's line may come before a new session's view: kept for it as the relay's messages are
  assert.match(appJs, /api\.onNotice\(\(n\) => \{\n\s+if \(!closedIds\.has\(n\.sessionId\)\) forView\(n\.sessionId, \(v\) => v\.system\(n\.text\)\);\n\}\);/);
  // the chip sits beside the selects, in a box hidden without servers (no empty slot over ACP); mcp-status.js is
  // loaded before app.js
  assert.match(appJs, /this\.mcpBox = h\("div", \{ class: "mcp", hidden: true \}, this\.mcpChip, this\.mcpPop\);/);
  assert.match(appJs, /\n\s+this\.mcpBox,\n\s+this\.selects,/);
  const setMcp = method("setMcp");
  assert.match(setMcp, /this\.mcpBox\.hidden = !sum;/);
  // the chip's look: every level summary gives (mcp-status.test.mjs), the others off
  assert.match(setMcp, /for \(const level of McpStatus\.LEVELS\) this\.mcpChip\.classList\.toggle\(level, level === sum\.level\);/);
  // an open list follows the new servers, and is placed again (a long error widens it)
  assert.match(setMcp, /if \(!this\.mcpPop\.hidden\) \{\n\s+this\.renderMcp\(\);\n\s+this\.placeMcp\(\);[^\n]*\n\s+\}/);
  // the list's note (why some are not started) above its rows
  assert.match(method("renderMcp"), /const note = McpStatus\.note\(this\.mcpServers\);\n\s+this\.mcpRows\.replaceChildren\(\n\s+\.\.\.\(note \? \[h\("div", \{ class: "mcp-note" \}, note\)\] : \[\]\),\n\s+\.\.\.McpStatus\.rows\(/);
  const html =readFileSync(path.join(ROOT, "renderer", "index.html"), "utf8");
  assert.ok(html.indexOf('<script src="mcp-status.js">') > 0 && html.indexOf('<script src="mcp-status.js">') < html.indexOf('<script src="app.js">'));
});

test("a view closed in this run: a late MCP list or notice of its old handle is not kept for a later view of the id", () => {
  assert.match(appJs, /if \(update\?\.sessionUpdate === "mcp_servers_update" && !closedIds\.has\(sessionId\)\) lastMcp\.set\(sessionId, update\.servers \?\? \[\]\);/);
  const drop = appJs.slice(appJs.indexOf("function dropView("), appJs.indexOf("\n}\n", appJs.indexOf("function dropView(")));
  assert.match(drop, /closedIds\.add\(id\);/);
  // opened again: its new handle's list and lines are the new view's
  const open = appJs.slice(appJs.indexOf("async function openSession("), appJs.indexOf("\n}\n", appJs.indexOf("async function openSession(")));
  assert.match(open, /views\.set\(s\.sessionId, v\);\n\s+closedIds\.delete\(s\.sessionId\);/);
});

test("Reload of the MCP list: not during a turn, in a dead or deleting view, or while one runs (canReload, mcp-status.js), in each place", () => {
  assert.match(method("mcpCanReload"), /McpStatus\.canReload\(\{ busy: this\.busy, dead: this\.dead, deleting: this\.deleting, reloading: this\.mcpReloading \}\)/);
  assert.match(method("setBusy"), /this\.setMcpReloadOff\(!this\.mcpCanReload\(\)\);/);
  assert.match(method("renderMcp"), /this\.setMcpReloadOff\(!this\.mcpCanReload\(\)\);/);
  assert.equal(appJs.match(/this\.mcpReloadBtn\.disabled = /g).length, 1, "only setMcpReloadOff turns Reload on or off");
  const reload = method("async reloadMcp");
  const guard = reload.indexOf("if (!this.mcpCanReload()) {");
  assert.ok(guard !== -1 && guard < reload.indexOf("api.mcpReload("), "the guard comes before the call");
  assert.ok(reload.indexOf("this.setMcpReloadOff(true);") > guard && reload.indexOf("this.setMcpReloadOff(true);") < reload.indexOf("api.mcpReload("));
  assert.match(reload, /if \(!this\.mcpCanReload\(\)\) \{\n\s+if \(this\.busy && !this\.mcpReloading\) this\.statusEl\.textContent = "Wait until Copilot finishes this turn\.";\n\s+return;\n\s+\}/);
});

test("the MCP list and the keyboard: the focus goes into it on open, leaves it closed on Esc, Tab out or a click elsewhere; it stays inside the window", () => {
  const toggle = method("toggleMcp");
  assert.match(toggle, /this\.placeMcp\(\);\n\s+\(this\.mcpReloadBtn\.disabled \? this\.mcpPop : this\.mcpReloadBtn\)\.focus\(\);/);
  assert.match(appJs, /"aria-label": "MCP servers", tabindex: "-1", hidden: true/);
  assert.match(appJs, /this\.mcpPop\.addEventListener\("focusout", \(e\) => \{\n\s+if \(!this\.mcpPop\.hidden && e\.relatedTarget && !this\.mcpPop\.contains\(e\.relatedTarget\) && e\.relatedTarget !== this\.mcpChip\) this\.toggleMcp\(false\);/);
  assert.match(method("placeMcp"), /McpStatus\.shiftInto\(this\.mcpPop\.getBoundingClientRect\(\), document\.documentElement\.clientWidth\)/);
  // a focused Reload that goes off (its click, a turn that starts) hands the focus to the list first: a disabled
  // button drops it to the page, where Esc no longer closes the list
  assert.match(method("setMcpReloadOff"), /if \(off && document\.activeElement === this\.mcpReloadBtn\) this\.mcpPop\.focus\(\);\n\s+this\.mcpReloadBtn\.disabled = off;/);
  // placed again while open when the window is resized; the listener goes with the list
  assert.match(appJs, /this\.onMcpResize = \(\) => this\.placeMcp\(\);/);
  assert.match(toggle, /document\.addEventListener\("pointerdown", this\.onMcpOutside, true\);\n\s+window\.addEventListener\("resize", this\.onMcpResize\);/);
  assert.match(toggle, /\} else \{\n\s+document\.removeEventListener\("pointerdown", this\.onMcpOutside, true\);\n\s+window\.removeEventListener\("resize", this\.onMcpResize\);\n\s+\}/);
});
