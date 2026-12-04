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

/** The text of a SessionView method of app.js, from its first line to the next line that is a lone "  }". */
function appMethod(start) {
  const at = appJs.indexOf(start);
  assert.notEqual(at, -1, `not found: ${start}`);
  return appJs.slice(at, at + appJs.slice(at).search(/\n  \}\n/));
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

test("a truncate of an open SDK session runs on its handle and leaves it open; a cut call that failed closes it, main cleans up as for a close", () => {
  const cut = body('handle("sessions:truncate"');
  // after the prompt refusal and inside historyOp, before the ACP path's countFrom and closeAndWait
  const native = cut.indexOf("if (entry?.handle.capabilities?.nativeHistory) return truncateOpen(sessionId, entry, target, requests);");
  assert.ok(native > cut.indexOf("await refuseWhilePrompting(sessionId);") && native > cut.indexOf("return await historyOp(sessionId"));
  assert.ok(native < cut.indexOf("await backend.countFrom(sessionId, target)"));
  assert.ok(native < cut.indexOf("await closeAndWait(sessionId)"));
  assert.match(cut, /if \(!backend\.truncate\) throw new Error\("This session is not open\./, "a session that is not open is refused before anything changes");
  const open = body("async function truncateOpen(");
  assert.match(open, /const \{ removedUserMessages, plan = null \} = await entry\.handle\.truncate\(target\);/);
  assert.match(open, /pendingForwards\.drop\(sessionId\)/);
  assert.doesNotMatch(open.slice(0, open.indexOf("} finally {")), /closeEntry/, "a cut that worked leaves the session open (task 4.3)");
  assert.match(open, /finally \{\n\s+if \(open\.get\(sessionId\) === entry && entry\.handle\.exited\) await closeEntry\(sessionId\);/, "the clean-up after a failed cut that closed the handle");
});

test("a truncate that leaves the SDK session open: the window cuts its view in place, and main's state of its turns follows the cut (4.3)", () => {
  const open = body("async function truncateOpen(");
  // in place only while the entry is still the one cut and its handle is open; the window gets the rows after the cut
  assert.match(open, /const inPlace = open\.get\(sessionId\) === entry && !entry\.handle\.exited;\n\s+const dropped = inPlace \? followCut\(sessionId, entry, requests\) : \[\];\n\s+return \{ removedUserMessages, inPlace, plan, dropped \};/);
  const follow = body("function followCut(");
  // as a reopen starts it: the meter reads the cut file (forget first, or the last turn's live figures stay), the
  // keeper waits for the next turn, the reply fallback's chain is over
  for (const call of ["entry.contextUsed = undefined;", "entry.chain.start();", "keeper.activity(sessionId);"]) assert.ok(follow.includes(call), call);
  assert.ok(follow.indexOf("usage.forget(sessionId);") !== -1 && follow.indexOf("usage.forget(sessionId);") < follow.indexOf("usage.refresh(sessionId);"), "forget, then refresh");
});

test("a cut in place drops the delegation requests whose cards the window cuts with their turns, as a reload dropped them (4.3)", () => {
  // the window names them (preload passes them on); main keeps at most 100 strings, and drops them once the cut stands
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8");
  assert.match(preload, /truncateSession: \(sessionId, target, opts\) => call\("sessions:truncate", sessionId, target, opts\)/);
  const cut = body('handle("sessions:truncate"');
  assert.match(cut, /^handle\("sessions:truncate", async \(sessionId, target, opts\) => \{/);
  assert.ok(cut.includes('const requests = Array.isArray(opts?.requests) ? opts.requests.filter((id) => typeof id === "string").slice(0, 100) : [];'));
  assert.ok(cut.includes("return truncateOpen(sessionId, entry, target, requests);"));
  assert.match(body("async function truncateOpen("), /^async function truncateOpen\(sessionId, entry, target, requests = \[\]\)/);
  const follow = body("function followCut(");
  assert.match(follow, /^function followCut\(sessionId, entry, requests = \[\]\)/);
  // the answer names the ids really dropped: the window takes only those cards away
  assert.match(follow, /\n\s+return pendingRequests\.dropIds\(sessionId, requests\);$/);
  // the window: both flows name the requests of the span; the span takes a delegation card along
  for (const flow of [appMethod("  async deleteFrom("), appMethod("  async sendEdit(")]) {
    assert.ok(flow.includes("await api.truncateSession(sessionId, target, { requests: this.cutRequests(span) });"));
  }
  assert.ok(appMethod("  cutSpan(").includes('.filter((el) => !this.openCards.has(el) || el._pending?.kind === "create");'), "only a delegation card of the cut turns goes");
  // every card not answered yet: an open one is dropped, one whose Approve is starting the child is marked
  assert.ok(appMethod("  cutRequests(").includes('.filter((el) => el._pending?.kind === "create" && !el.classList.contains("done")).map((el) => el._pending.id);'));
  const inPlace = appMethod("  cutInPlace(");
  assert.match(inPlace, /^  cutInPlace\(span, plan, dropped = \[\]\) \{/);
  // an open card main still holds (past the bound, answered meanwhile) stays in the view, answerable
  assert.ok(inPlace.includes("const removed = new Set(span.filter((el) => el.parentNode === this.log && (!this.openCards.has(el) || gone.has(el._pending?.id))));"));
  assert.match(inPlace, /if \(this\.openCards\.has\(el\)\) \{\n\s+this\.closeCard\(el\);\n\s+names\.push\(el\._pending\?\.name \?\? ""\);\n\s+\}/);
  // the line comes after the removal (it is appended to the log the cut left): a text check of the order, until the
  // hidden-window harness of the backlog (A1) can show it
  const loop = inPlace.indexOf("for (const el of removed) {");
  const line = inPlace.indexOf('for (const name of names) this.system(`The request to create session "${name}" was dropped with the deleted messages.`);');
  assert.ok(loop !== -1 && line > loop, "the line after the removal");
});

test("a delegation card a cut takes away while its Approve starts the child: a failed start ends the request, the card is not opened again (4.3)", () => {
  // main: the request being answered is known while the child starts; a cut in place marks it (followCut)
  const answer = body('handle("delegation:answer"');
  let at = 0;
  for (const step of [
    "answering.set(req.requestId, starting);",
    "result = await createChild(",
    "} finally {\n    answering.delete(req.requestId);\n  }",
    "if (!result.retry) return result;",
    "if (starting.cut) return { ...result, retry: false };",
    "pendingRequests.add(req);",
  ]) {
    const next = answer.indexOf(step, at);
    assert.ok(next >= at, `in order: ${step}`);
    at = next;
  }
  assert.match(body("function followCut("), /for \(const id of requests\) \{\n\s+const starting = answering\.get\(id\);\n\s+if \(starting\?\.parentSessionId === sessionId\) starting\.cut = true;\n\s+\}/);
  // the window: a card no longer in the log is not opened again (it would stay counted as waiting, out of sight)
  assert.ok(appMethod("  delegationCard(").includes('if (res?.outcome === "failed" && res.retry && card.isConnected) {'));
});

test("nothing of the view changes before the cut's answer: a refusal leaves it as it was (4.3)", () => {
  // a text check until the hidden-window harness (backlog A1): nothing before the refusal check removes or closes
  for (const [name, flow] of [["deleteFrom", appMethod("  async deleteFrom(")], ["sendEdit", appMethod("  async sendEdit(")]]) {
    const at = flow.indexOf("if (res?.refused) {");
    assert.ok(at > 0, name);
    const before = flow.slice(0, at);
    for (const change of ["closeCard(", ".remove(", "cutInPlace(", "removeGroup("]) assert.ok(!before.includes(change), `${name}: ${change}`);
  }
  for (const method of ["  cutSpan(", "  cutRequests("]) {
    for (const change of ["closeCard(", ".remove(", "removeGroup("]) assert.ok(!appMethod(method).includes(change), `${method}: ${change}`);
  }
});

test("a truncate an SDK session refused or failed before its cut answers { refused }: the session is open and untouched, the window keeps its view", () => {
  const cut = body('handle("sessions:truncate"');
  // every refusal: the prompt refusal, historyOp's, the handle's (a turn, a target not found, a history not read whole)
  assert.ok(cut.indexOf("try {") < cut.indexOf("await refuseWhilePrompting(sessionId);"));
  assert.match(cut, /\} catch \(err\) \{\n(\s+\/\/.*\n)*\s+const e = open\.get\(sessionId\);\n\s+if \(e\?\.handle\.capabilities\?\.nativeHistory && !e\.handle\.exited\) return \{ refused: friendly\(err\) \};\n\s+throw err;\n\s+\}/);
});

test("the window cuts its view in place after an SDK truncate, and reloads it otherwise (ACP, a view that does not match, a failed cut)", () => {
  const method = appMethod;
  for (const [name, flow, error] of [["deleteFrom", method("  async deleteFrom("), "Could not delete"], ["sendEdit", method("  async sendEdit("), "Could not replace the message"]]) {
    // what the cut removes is taken before the history is cut: what arrives meanwhile stays
    assert.ok(flow.indexOf("const span = this.cutSpan(") !== -1 && flow.indexOf("const span = this.cutSpan(") < flow.indexOf("await api.truncateSession("), name);
    // a refusal keeps the view (and an edit its text); nothing is reopened
    assert.match(flow, new RegExp(`if \\(res\\?\\.refused\\) \\{\\n(\\s+//.*\\n)*[^]*?this\\.setBusy\\(false\\);\\n\\s+this\\.error\\(\`${error}: \\$\\{res\\.refused\\}\`\\);\\n\\s+return;\\n\\s+\\}`), name);
    // in place: the cut view stays; a view that does not match is closed and reloaded from the history
    const inPlace = flow.indexOf("if (res?.inPlace) {");
    assert.ok(inPlace !== -1 && inPlace < flow.indexOf("reopenView("), name);
    assert.match(flow, /if \(span && !this\.dead\) \{\n(\s+\/\/.*\n)*[^]*?this\.cutInPlace\(span, res\.plan, res\.dropped\);/, name);
    assert.match(flow, /await api\.closeSession\(sessionId\)\.catch\(\(\) => \{\}\); \/\/ the view does not match the history: it is reloaded\n\s+\}/, name);
  }
  // the edited text goes out in the cut view, after the edit mode and the lock are released
  const edit = method("  async sendEdit(");
  let at = edit.indexOf("if (span && !this.dead) {");
  for (const step of ["this.clearEdit();", "this.cutInPlace(span, res.plan, res.dropped);", "this.historyOp = false;", "await this.runPrompt(text, this.userBubble(text), \"app\");"]) {
    const next = edit.indexOf(step, at);
    assert.ok(at !== -1 && next > at, `in order: ${step}`);
    at = next;
  }
  // cutInPlace: the span leaves the log at its scroll position; what tracks it and counts turns follows the cut
  const cut = method("  cutInPlace(");
  for (const call of [
    "if (groups.has(el)) this.removeGroup(el);",
    "this.activity.forget({ groups: goneGroups, tools: goneTools });",
    "this.runs.drop((r) => removed.has(r.el));",
    "ViewCut.turnAfterCut(",
    "this.followUp.drop();",
    "this.fbSeq = null;",
    "this.forwards = [];",
    "this.refreshBg();",
    "this.log.scrollTop = top;",
    "if (ViewCut.showPlan(shown, plan)) this.plan(plan);",
  ]) {
    assert.ok(cut.includes(call), call);
  }
  assert.ok(cut.indexOf("const top = this.log.scrollTop;") < cut.indexOf("el.remove()"), "the position is read before anything leaves");
  assert.match(method("  cutSpan("), /\.filter\(\(el\) => !this\.openCards\.has\(el\) \|\|/, "a card still waiting for an answer stays");
});

test("cutInPlace: what tracks the removed elements follows them; cutSpan: a plan block of the span takes no update (4.3)", () => {
  const cut = appMethod("  cutInPlace(");
  // a date line goes with the last message of its day: walked from the end, it stays only before a timed element
  assert.match(cut, /for \(const el of \[\.\.\.this\.log\.children\]\.reverse\(\)\) \{\n\s+if \(el\.classList\.contains\("day-sep"\)\) \{\n\s+if \(!timedAfter\) el\.remove\(\);\n\s+\} else if \(el\._time != null\) timedAfter = true;\n\s+\}/);
  // the tools of a removed group or a removed element, and the removed groups, leave the maps (activity.forget gets them)
  assert.match(cut, /for \(const \[id, t\] of this\.tools\) \{\n\s+if \(!groups\.has\(t\.group\) && !removed\.has\(t\.el\)\) continue;\n\s+this\.tools\.delete\(id\);\n\s+goneTools\.push\(id\);\n\s+\}/);
  assert.match(cut, /for \(const \[id, g\] of this\.groupEls\) \{\n\s+if \(!groups\.has\(g\)\) continue;\n\s+this\.groupEls\.delete\(id\);\n\s+goneGroups\.push\(id\);\n\s+\}/);
  // a recalled message that was cut: the box gets back what was typed before it was recalled
  assert.match(cut, /if \(this\.recallEl && removed\.has\(this\.recallEl\)\) \{\n(\s+\/\/.*\n)*\s+this\.setRecalled\(null\);\n\s+this\.input\.value = this\.draft;\n\s+this\.draft = "";\n\s+this\.autosize\(\);\n\s+\}/);
  assert.ok(cut.includes("if (this.planEl && !this.planEl.isConnected) this.planEl = null;"));
  // the sidebar's last activity is the cut history's
  assert.match(cut, /\n\s+scheduleRefresh\(\);[^\n]*$/, "the last step");
  // a plan update during the cut must not go into a block the cut removes
  assert.ok(appMethod("  cutSpan(").includes("if (span.includes(this.planEl)) this.planEl = null;"));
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
