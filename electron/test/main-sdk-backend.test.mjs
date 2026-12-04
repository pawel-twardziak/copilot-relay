// What main.mjs must do because an SDK handle differs from an ACP one, read from main's text (main cannot be loaded
// without Electron; see backend-seam.test.mjs for the same approach).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SESSION_STATE, TURN_CONTENT } from "../session-updates.mjs";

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

/** The text of a method of the window's SessionView, from its first line to its closing "  }". */
function method(start) {
  const at = appJs.indexOf(start);
  assert.notEqual(at, -1, `not found: ${start}`);
  const end = appJs.slice(at).search(/\n {2}\}\n/);
  return appJs.slice(at, at + end);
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
    /if \(turnRunning\(e\) \|\| e\?\.handle\.pendingPermissions \|\| e\?\.handle\.pendingQuestions\) \{\n\s+const cancelling = cancelTurn\(sessionId, e\);\n(\s+\/\/.*\n)*\s+if \(e\.handle\.capabilities\?\.nativeHistory\) await settledOrAfter\(cancelling, DELETE_CANCEL_WAIT_MS\);\n\s+\}\n/,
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
  const view = body("const viewConfig = ");
  assert.match(view, /const handle = open\.get\(sessionId\)\?\.handle;/);
  assert.match(view, /withContextOption\(configOptions, tiers\.get\(sessionId\), loadSettings\(\)\.contextTier, handle\?\.liveTier, /);
  assert.match(body("async function createSession("), /tierOf: sessionTier,/);
  assert.match(body("async function openSession("), /tierOf: sessionTier,/);
  const live = body("function liveTierSwitch(");
  assert.match(live, /if \(res\.refused\) throw new Error\(res\.refused\);\n\s+(\/\/.*\n\s+)*if \(res\.reopen \|\| !Array\.isArray\(res\.configOptions\)\) throw new Error\(LIVE_TIER_LOST\);/);
});

test("the Context select of an SDK session always switches live (task 4.2): no reopen, and no restart in its wording", () => {
  // the handle's capability decides the select's wording (context-tier.mjs contextOption) and its _meta.liveSwitch
  assert.match(body("const viewConfig = "), /handle\?\.liveTier, handle\?\.capabilities\?\.liveContextTier === true\);/);
  // the SDK handle has no canSetContextTier: its capability (always true) makes the switch live, so switchTier never
  // takes the reopen for an open SDK session
  const live = body("function liveTierSwitch(");
  assert.match(live, /const live = entry && \(entry\.handle\.canSetContextTier \? entry\.handle\.canSetContextTier\(tier\) : entry\.handle\.capabilities\.liveContextTier\);\n\s+if \(!live\) return null;/);
  assert.match(body('handle("sessions:setContextTier"'), /live: liveTierSwitch\(sessionId, value\)/);
  // the window: the select's flag goes to switchContext, whose line after a live change then names no restart
  assert.match(appJs, /if \(c\.id === "context_tier"\) return this\.switchContext\(sel, c\.currentValue, c\._meta\?\.liveSwitch === true\);/);
  const at = appJs.indexOf("  async switchContext(sel, previous, live = false) {");
  assert.notEqual(at, -1, "switchContext takes the flag");
  const fn = appJs.slice(at, appJs.indexOf("\n  }\n", at));
  assert.match(fn, /this\.statusEl\.textContent = live \? "Context window changed\." : "Context window changed \(no restart needed\)\.";/);
  assert.deepEqual(fn.match(/"[^"\n]*restart[^"\n]*"/g), ['"Context window changed (no restart needed)."'], "the only restart wording is the ACP line");
});

test("a new prompt alone goes to the open session live; the restart stays for the rest", () => {
  const set = body('handle("sessions:setPrompt"');
  assert.match(set, /const entry = open\.get\(sessionId\);/);
  assert.match(set, /await entry\.handle\.setPrompt\(promptFor\(sessionId\)\)/, "the prompt as saved, as a reopen builds it");
  assert.match(set, /if \(res\?\.applied\) keeper\.activity\(sessionId\);/);
  assert.match(set, /saveSetup\(\{ \.\.\.restartGuards\(sessionId\), sessionId, own, command, prompts, commands, live, reopen \}\)/);
});

test("Setup's restart of an open session opens it again in main for the view the window keeps: the replay's turns stay out of it (design 4.5)", () => {
  const set = body('handle("sessions:setPrompt"');
  // only an open session: one that is not open (a dead view) is opened by the window, which builds its view again
  assert.match(set, /const reopen = entry \? \(\) => reopenInPlace\(sessionId, entry\.cwd\) : null;/);
  const again = body("async function reopenInPlace(");
  assert.match(again, /return \(await resumeSession\(sessionId, cwd, \{ inPlace: true, retry: true \}\)\)\.configOptions;/, "as sessions:open opens it, with its guards; the save is the user's restart (a held failed start is tried again)");
  assert.match(again, /throw new Error\(friendly\(e\)\);/, "a failure in the window's words (the login hint)");
  assert.match(body("async function resumeSession("), /return await openSession\(sessionId, cwd, \{ inPlace, retry \}\);/);
  assert.match(body("async function openSession("), /entry\.replayFilter = inPlace \? STATE_ONLY : createReplayFilter\(\);/);
  // the window's own open builds a new view: it gets the whole replay
  assert.match(body('handle("sessions:open"'), /return await resumeSession\(sessionId, cwd, \{ retry: restart === true \}\);/);
  // the filter itself, run: no turn content (the to-do rows included), the session's state through
  const src = main.match(/\nconst STATE_ONLY = (\{ pass: .*\});\n/)?.[1];
  assert.ok(src, "STATE_ONLY");
  const filter = new Function("TURN_CONTENT", `return ${src};`)(TURN_CONTENT);
  for (const kind of TURN_CONTENT) assert.equal(filter.pass({ sessionUpdate: kind }), false, kind);
  for (const kind of SESSION_STATE) assert.equal(filter.pass({ sessionUpdate: kind }), true, kind);
});

test("Setup in the window: Save, a status that names a restart only for a new command; a restarted session keeps its view", () => {
  assert.doesNotMatch(appJs, /RESTART_NOTE|Save and restart|Restarting Copilot with the new setup/);
  const edit = method("  async editPrompt() {");
  assert.match(edit, /okLabel: PromptEditor\.SETUP_OK, note: PromptEditor\.SETUP_NOTE/);
  assert.match(edit, /this\.statusEl\.textContent = PromptEditor\.setupSaving\(p\.command, command\);/);
  assert.match(edit, /const next = PromptEditor\.setupOutcome\(res, \{ dead \}\);/);
  assert.match(edit, /if \(next\.rebuild\) return void \(rebuild = true\);/);
  assert.match(edit, /if \(next\.dead\) return void this\.goDead\(next\.dead\);/);
  assert.match(edit, /if \(next\.moved\) this\.moved\(next\.configOptions\);\n\s+if \(!dead \|\| next\.moved\) this\.setBusy\(false\);/);
  assert.match(edit, /if \(rebuild\) await this\.restarted\(failure, "the setup"\);/);
  // nothing in moved() builds a view or replays: the messages, the scroll position, the to-do rows and the meter stay
  const moved = method("  moved(configOptions) {");
  assert.doesNotMatch(moved, /reopenView|openSession|toBottom|replaceChildren/);
  for (const call of ["this.dismissPermissions();", "card._gone?.()", "this.settleGroups();", "this.setConfig(configOptions);", "this.keeperHeldSent = null;", "this.reportKeeperHeld();"]) assert.ok(moved.includes(call), call);
  assert.match(moved, /if \(this\.dead\) \{\n\s+this\.dead = false;/, "a view that died during the save is alive again");
  // dead in place: after an exit, and when the restart could not open the session again
  assert.match(method("  markDead({ code, signal, stderr }) {"), /this\.goDead\(`Copilot process exited/);
  assert.ok(method("  goDead(text) {").includes("card._gone?.()"), "the delegation cards whose requests main dropped end");
  // a delegation card can end that way, but not by _dismiss: a turn's end must leave it open
  const card = appJs.slice(appJs.indexOf("  delegationCard({"), appJs.indexOf("  /** A relative of this session sent a message"));
  assert.match(card, /card\._gone = \(\) => \{\n\s+this\.closeCard\(card\);\n\s+card\.classList\.add\("done"\);\n\s+opts\.replaceChildren\(h\("span", \{\}, "This request is no longer open\."\)\);/);
  assert.doesNotMatch(card, /card\._dismiss/);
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

test("a question of the agent (design 5.1): refused at once in a keeper turn and the turn stopped, else a card; the answer goes to the handle", () => {
  const attach = body("function attach(");
  const from = attach.indexOf('handle.on("question"');
  assert.notEqual(from, -1, "attach listens to question");
  const on = attach.slice(from, attach.indexOf("\n  });", from));
  assert.match(
    on,
    /const route = routeQuestion\(\{ keeping: Boolean\(entry\.keeping\) \}\);\n\s+if \(route\.action === "refuse"\) \{\n\s+handle\.answerQuestion\(card\.reqId, route\.answer\);\n\s+return stopKeeperTurn\(sessionId, entry, entry\.keeping\);\n\s+\}/,
  );
  // nothing reaches the window, the keeper or a notification before the keeper's refusal
  for (const later of ['send("session:question"', "keeper.activity(sessionId)", "notifyIfUnfocused("]) assert.ok(on.indexOf("routeQuestion(") < on.indexOf(later), later);
  assert.match(on, /\n\s+send\("session:question", \{ sessionId, \.\.\.card \}\);$/);
  assert.match(attach, /handle\.on\("questionDone", \(\{ reqId, reason \}\) => send\("session:questionDone", \{ sessionId, reqId, reason \}\)\);/);
  const answer = body('handle("question:answer"');
  assert.match(answer, /if \(typeof session\.answerQuestion !== "function"\) return false;/, "an ACP handle asks none");
  assert.match(answer, /return session\.answerQuestion\(String\(reqId\), answer \?\? null\);/);
  // the keeper does not ping while a question waits for its answer; a delete cancels first (a subagent's question
  // outlives its turn: no queue.clear or abort would go out otherwise); the broker counts the session as working
  assert.match(body("function keeperFacts("), /\|\| e\.handle\.pendingQuestions > 0 \|\|/);
  assert.match(body('handle("sessions:delete"'), /if \(turnRunning\(e\) \|\| e\?\.handle\.pendingPermissions \|\| e\?\.handle\.pendingQuestions\) \{/);
  assert.match(body('handle("broker:status"'), /filter\(\(e\) => e\.prompting \|\| e\.handle\.pendingPermissions \|\| e\.handle\.pendingQuestions\)/);
  // the window: the card, and its end
  assert.match(appJs, /\napi\.onQuestion\(\(p\) => views\.get\(p\.sessionId\)\?\.question\(p\)\);\n/);
  assert.match(appJs, /\napi\.onQuestionDone\(\(p\) => views\.get\(p\.sessionId\)\?\.questionDone\(p\)\);\n/);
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

test("a close while the session's open waits for Copilot's resume drops that open's handle when the answer comes (no entry, no replay)", () => {
  // an SDK open has no handle (so no entry a close could end) until the resume answers: the window's close of a view
  // that is still resuming is counted, and an open that started before it stops its handle instead of attaching it
  const close = body('handle("sessions:close"');
  assert.match(close, /^handle\("sessions:close", async \(sessionId\) => \{\n  if \(opening\.has\(sessionId\)\) closedWhileOpening\.set\(sessionId, \(closedWhileOpening\.get\(sessionId\) \?\? 0\) \+ 1\);/);
  const openFn = body("async function openSession(");
  const order = ["const closes = closedWhileOpening.get(sessionId) ?? 0;", "await backend.openSession(", "if ((closedWhileOpening.get(sessionId) ?? 0) !== closes) {", "stopHandle(handle);", "throw new Error(", "attach(sessionId, handle, cwd, relay)"].map((s) => openFn.indexOf(s));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `in order: ${order}`);
  // the count lives as long as an open of the session is in flight
  const resume = body("async function resumeSession(");
  assert.match(resume, /else \{\n\s+opening\.delete\(sessionId\);\n\s+closedWhileOpening\.delete\(sessionId\);\n\s+\}/);
});

test("reject with feedback (task 4.6): the window's text reaches the handle; main's own answers carry none", () => {
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8").replace(/\r\n/g, "\n");
  assert.match(preload, /\n  answerPermission: \(sessionId, reqId, optionId, feedback\) => call\("permission:answer", sessionId, reqId, optionId, feedback\),\n/);
  // the handle decides what the text goes with (resultFor: a reject only), so main hands it on as it came
  assert.match(main, /\nhandle\("permission:answer", async \(sessionId, reqId, optionId, feedback\) => \{\n  return getOpen\(sessionId\)\.handle\.answerPermission\(reqId, optionId \|\| null, feedback\);/);
  // the keeper's refusal and the relay's approval are main's answers, never the user's: no feedback
  const permission = main.slice(main.indexOf('handle.on("permission", (card) => {'), main.indexOf('handle.on("exit"'));
  assert.match(permission, /handle\.answerPermission\(reqId, null\);/);
  assert.match(permission, /handle\.answerPermission\(reqId, route\.optionId\)/);
  assert.equal((permission.match(/answerPermission\(/g) ?? []).length, 2);
  // the card: the choice sends the card's reject option with the text; Enter sends, Escape goes back to the choices
  const card = appJs.slice(appJs.indexOf("  permission({ reqId, toolCall, options }) {"), appJs.indexOf("  /** This session asks for a new session."));
  assert.match(card, /const answer = ToolCalls\.rejectWithFeedback\(options, input\.value\);\n\s+await api\.answerPermission\(this\.sessionId, reqId, answer\.optionId, answer\.feedback\)/);
  assert.match(card, /if \(e\.key === "Enter"\) \{\n\s+e\.preventDefault\(\);\n\s+send\(\);\n\s+\} else if \(e\.key === "Escape"\) \{\n\s+e\.preventDefault\(\);\n\s+e\.stopPropagation\(\);\n\s+back\(\);/);
  assert.match(card, /const back = \(\) => \{\n\s+opts\.replaceChildren\(\.\.\.choices\);/);
  // one word on the card: the button, the field's send button and the answered line take the reject option's name
  assert.match(card, /const why = ToolCalls\.rejectWithFeedback\(options, ""\);/);
  assert.match(card, /const whyBtn = why \? h\("button", \{ class: "perm-why", onclick: askWhy \}, `\$\{why\.name\} with feedback…`\) : null;/);
  assert.match(card, /h\("button", \{ onclick: send \}, why\.name\)/);
  assert.doesNotMatch(card, /"Reject with feedback…"|\{ onclick: send \}, "Reject"\)/);
  // the other choices answer as before: their option, no text
  assert.match(card, /await api\.answerPermission\(this\.sessionId, reqId, o\.optionId\)\.catch/);
});

test("reply fallback (backlog A1 of the UI checks): an SDK session's agent tools come from its handle (currentAgent), the history only when the handle cannot say", () => {
  // Copilot stores nothing of a session before its first turn, so a delegated child's history has no subagent.selected
  // when its first prompt asks for the note: the handle knows the tools from agent.select's answer and agent.getCurrent()
  const helper = body("function handleRelayTools(");
  assert.match(helper, /if \(!agent \|\| !\("currentAgent" in entry\.handle\)\) return null;/, "an ACP handle has none: the history is read");
  assert.match(helper, /return current\?\.name === agent \? listRelayTools\(current\.tools\) : null;/, "only for the agent the header shows");
  assert.match(body("function relayToolsOf("), /return handleRelayTools\(entry, agent\) \?\? relayToolsFor\(/);
  const note = main.slice(main.indexOf('handle("fallback:note"'), main.indexOf('handle("fallback:chainEnded"'));
  assert.match(note, /const tools = handleRelayTools\(entry, agent\) \?\? \(await relayToolsAfterSet\(/);
});

test("an explicit restart (Save and restart, a dead view's reopen) asks the runtime to try a held failed start again; other opens keep the hold (backlog A2 of the UI checks)", () => {
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8").replace(/\r\n/g, "\n");
  assert.match(preload, /\n  openSession: \(sessionId, cwd, replayId, restart\) => call\("sessions:open", sessionId, cwd, replayId, restart === true\),\n/);
  assert.match(main, /\nhandle\("sessions:open", async \(sessionId, cwd, replayId, restart = false\) => \{\n  try \{\n    return await resumeSession\(sessionId, cwd, \{ retry: restart === true \}\);/);
  assert.match(body("async function resumeSession("), /return await openSession\(sessionId, cwd, \{ inPlace, retry \}\);/);
  assert.match(body("async function openSession("), /await backend\.openSession\(\{ [^\n]*relay: \(\) => \(relay = relayPrepare\(\)\)\.server, retry \}\);/);
  // the window: the restart after a setup or context change, and a click that reopens a dead view
  assert.match(appJs, /await reopenView\(this, failure && `Could not change \$\{what\}: \$\{failure\.message\}`, \{ restart: true \}\);/);
  assert.match(appJs, /\n  await openSession\(\{ sessionId, cwd, title, parentSessionId, seenDeliveries, pendingNotes, holdInbox, held, discarded \}, \{ restart \}\);/);
  assert.match(appJs, /const res = await api\.openSession\(s\.sessionId, s\.cwd, replayId, restart\);/);
  assert.match(appJs, /return openSession\(s, \{ restart: Boolean\(v\?\.dead\) \}\);/);
  assert.match(appJs, /: openSession\(s, \{ restart: Boolean\(views\.get\(s\.sessionId\)\?\.dead\) \}\)\),/);
  assert.equal((appJs.match(/restart: true/g) ?? []).length, 1, "no other reopen counts as the user's restart");
});
