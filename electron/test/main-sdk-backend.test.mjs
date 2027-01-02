// What main.mjs must do with an SDK session handle, read from
// main's text (main cannot be loaded without Electron; see backend-seam.test.mjs for the same approach).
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
  // an SDK handle's close is a detach that sends no clear or abort: its cancel is awaited first, bounded
  assert.match(
    del,
    /if \(turnRunning\(e\) \|\| waitsForUser\(e\?\.handle\)\) \{\n\s+const cancelling = cancelTurn\(sessionId, e\);\n(\s+\/\/.*\n)*\s+await settledOrAfter\(cancelling, DELETE_CANCEL_WAIT_MS\);\n\s+\}\n/,
  );
  assert.match(body("function cancelTurn("), /\n  return e\.handle\.cancel\(\);$/, "the handle's cancel promise is handed on");
  const order = ["deleting.add(sessionId)", "if (turnRunning(e)", "await settledOrAfter(cancelling", "await closeEntry(sessionId)", "await backend.delete(sessionId", "records.forget(sessionId)"].map((s) => del.indexOf(s));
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
  // after the prompt refusal and inside historyOp; a session that is not open is refused before anything changes
  const native = cut.indexOf("return truncateOpen(sessionId, entry, target, requests);");
  assert.ok(native > cut.indexOf("await refuseWhilePrompting(sessionId);") && native > cut.indexOf("return await historyOp(sessionId"));
  assert.match(cut, /const entry = open\.get\(sessionId\);\n(\s+\/\/.*\n)*\s+if \(!entry\) throw new Error\("This session is not open\.[^\n]*\n\s+return truncateOpen\(sessionId, entry, target, requests\);/);
  // the ACP path (close, cut the files, reopen) went in task 3.33
  for (const gone of ["closeAndWait", "backend.truncate", "backend.countFrom"]) assert.ok(!cut.includes(gone), gone);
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
  for (const flow of [method("  async deleteFrom("), method("  async sendEdit(")]) {
    assert.ok(flow.includes("await api.truncateSession(sessionId, target, { requests: this.cutRequests(span) });"));
  }
  assert.ok(method("  cutSpan(").includes('.filter((el) => !this.openCards.has(el) || el._pending?.kind === "create");'), "only a delegation card of the cut turns goes");
  // every card not answered yet: an open one is dropped, one whose Approve is starting the child is marked
  assert.ok(method("  cutRequests(").includes('.filter((el) => el._pending?.kind === "create" && !el.classList.contains("done")).map((el) => el._pending.id);'));
  const inPlace = method("  cutInPlace(");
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
  assert.ok(method("  delegationCard(").includes('if (res?.outcome === "failed" && res.retry && card.isConnected) {'));
});

test("nothing of the view changes before the cut's answer: a refusal leaves it as it was (4.3)", () => {
  // a text check until the hidden-window harness (backlog A1): nothing before the refusal check removes or closes
  for (const [name, flow] of [["deleteFrom", method("  async deleteFrom(")], ["sendEdit", method("  async sendEdit(")]]) {
    const at = flow.indexOf("if (res?.refused) {");
    assert.ok(at > 0, name);
    const before = flow.slice(0, at);
    for (const change of ["closeCard(", ".remove(", "cutInPlace(", "removeGroup("]) assert.ok(!before.includes(change), `${name}: ${change}`);
  }
  for (const start of ["  cutSpan(", "  cutRequests("]) {
    for (const change of ["closeCard(", ".remove(", "removeGroup("]) assert.ok(!method(start).includes(change), `${start}: ${change}`);
  }
});

test("a truncate an SDK session refused or failed before its cut answers { refused }: the session is open and untouched, the window keeps its view", () => {
  const cut = body('handle("sessions:truncate"');
  // every refusal: the prompt refusal, historyOp's, the handle's (a turn, a target not found, a history not read whole)
  assert.ok(cut.indexOf("try {") < cut.indexOf("await refuseWhilePrompting(sessionId);"));
  assert.match(cut, /\} catch \(err\) \{\n(\s+\/\/.*\n)*\s+const e = open\.get\(sessionId\);\n\s+if \(e && !e\.handle\.exited\) return \{ refused: friendly\(err\) \};\n\s+throw err;\n\s+\}/);
});

test("the window cuts its view in place after an SDK truncate, and reloads it otherwise (a view that does not match, a failed cut)", () => {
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
  const cut = method("  cutInPlace(");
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
  assert.ok(method("  cutSpan(").includes("if (span.includes(this.planEl)) this.planEl = null;"));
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
  assert.match(live, /if \(res\.refused\) throw new Error\(res\.refused\);\n\s+(\/\/.*\n\s+)*if \(!Array\.isArray\(res\.configOptions\)\) throw new Error\(LIVE_TIER_LOST\);/);
});

test("the Context select of an SDK session always switches live (task 4.2): no reopen, and no restart in its wording", () => {
  // the handle's capability decides the select's wording (context-tier.mjs contextOption) and its _meta.liveSwitch
  assert.match(body("const viewConfig = "), /handle\?\.liveTier, handle\?\.capabilities\?\.liveContextTier === true\);/);
  // the handle's capability (always true) makes the switch live, so switchTier never takes the reopen for an open
  // SDK session
  const live = body("function liveTierSwitch(");
  assert.match(live, /const live = entry && entry\.handle\.capabilities\.liveContextTier;\n\s+if \(!live\) return null;/);
  assert.match(body('handle("sessions:setContextTier"'), /live: liveTierSwitch\(sessionId, value\)/);
  // the window: the select's flag goes to switchContext, whose line after a live change then names no restart
  assert.match(appJs, /if \(c\.id === "context_tier"\) return this\.switchContext\(sel, c\.currentValue, c\._meta\?\.liveSwitch === true\);/);
  const at = appJs.indexOf("  async switchContext(sel, previous, live = false) {");
  assert.notEqual(at, -1, "switchContext takes the flag");
  const fn = appJs.slice(at, appJs.indexOf("\n  }\n", at));
  assert.match(fn, /this\.statusEl\.textContent = live \? "Context window changed\." : "Context window changed \(no restart needed\)\.";/);
  assert.deepEqual(fn.match(/"[^"\n]*restart[^"\n]*"/g), ['"Context window changed (no restart needed)."'], "the only restart wording is the line without the flag");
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
  assert.match(prompt, /const cmd = commandCall\(\{ source, text, names: entry\.commandNames \}\);/);
  assert.match(prompt, /const stop = cmd \? await session\.command\(cmd\.name, cmd\.input\) : await session\.prompt\(blocks, \{ steer, onUnread \}\);/);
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
  assert.match(on, /if \(busy\) \{\n\s+keeper\.activity\(sessionId\);\n\s+if \(!entry\.afterKeeper && keeperOn\(sessionId\)\) keeper\.turnStarted\(sessionId\);\n\s+\} else \{\n\s+usage\.refresh\(sessionId\);\n\s+if \(!entry\.afterKeeper\) keeper\.turnEnded\(sessionId\);/);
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
  assert.match(answer, /return session\.answerQuestion\(String\(reqId\), answer \?\? null\);/);
  // the keeper does not ping while a question waits for its answer; a delete cancels first (a subagent's question
  // outlives its turn: no queue.clear or abort would go out otherwise); the broker counts the session as working
  assertWaitsForUser();
  // the window: the card, and its end
  assert.match(appJs, /\napi\.onQuestion\(\(p\) => views\.get\(p\.sessionId\)\?\.question\(p\)\);\n/);
  assert.match(appJs, /\napi\.onQuestionDone\(\(p\) => views\.get\(p\.sessionId\)\?\.questionDone\(p\)\);\n/);
});

/** keeperFacts, the delete and broker:status read what waits for the user's answer through waitsForUser: permission
 *  requests, questions of the agent (design 5.1), plan-mode exit requests (5.2) and a model switch question (4.1). */
function assertWaitsForUser() {
  assert.match(
    main,
    /\nconst waitsForUser = \(handle\) =>\n\s+Boolean\(handle\) && \(handle\.pendingPermissions > 0 \|\| handle\.pendingQuestions > 0 \|\| handle\.pendingPlanExits > 0 \|\| Boolean\(handle\.modelQuestion\)\);\n/,
  );
  assert.match(body("function keeperFacts("), /busy: Boolean\(e\.prompting\) \|\| Boolean\(e\.handle\.busy\) \|\| waitsForUser\(e\.handle\) \|\|/);
  assert.match(body('handle("sessions:delete"'), /if \(turnRunning\(e\) \|\| waitsForUser\(e\?\.handle\)\) \{/);
  assert.match(body('handle("broker:status"'), /filter\(\(e\) => e\.working \|\| waitsForUser\(e\.handle\)\)/);
}

test("a plan-mode exit request (design 5.2): the plan kept at once in a keeper turn and the turn stopped, else a card; the decision goes to the handle", () => {
  const attach = body("function attach(");
  const from = attach.indexOf('handle.on("planExit"');
  assert.notEqual(from, -1, "attach listens to planExit");
  const on = attach.slice(from, attach.indexOf("\n  });", from));
  assert.match(
    on,
    /const route = routePlanExit\(\{ keeping: Boolean\(entry\.keeping\) \}\);\n\s+if \(route\.action === "refuse"\) \{\n\s+handle\.answerPlanExit\(card\.reqId, route\.answer\);\n\s+return stopKeeperTurn\(sessionId, entry, entry\.keeping\);\n\s+\}/,
  );
  // nothing reaches the window, the keeper or a notification before the keeper's refusal
  for (const later of ['send("session:planExit"', "keeper.activity(sessionId)", "notifyIfUnfocused("]) assert.ok(on.indexOf("routePlanExit(") < on.indexOf(later), later);
  assert.match(on, /\n\s+send\("session:planExit", \{ sessionId, \.\.\.card \}\);$/);
  assert.match(attach, /handle\.on\("planExitDone", \(\{ reqId, reason \}\) => send\("session:planExitDone", \{ sessionId, reqId, reason \}\)\);/);
  const answer = body('handle("planExit:answer"');
  assert.match(answer, /return session\.answerPlanExit\(String\(reqId\), decision \?\? null\);/);
  // the keeper does not ping while the request waits; a delete cancels first; the broker counts the session as working
  assertWaitsForUser();
  // the window: the card, and its end
  assert.match(appJs, /\napi\.onPlanExit\(\(p\) => views\.get\(p\.sessionId\)\?\.planExit\(p\)\);\n/);
  assert.match(appJs, /\napi\.onPlanExitDone\(\(p\) => views\.get\(p\.sessionId\)\?\.planExitDone\(p\)\);\n/);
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
  // pending from the call until the last stop settles (a second killAll adds its stop to the pending one)
  assert.match(kill, /^function killAll\(\) \{\n\s+runtimeStopPending = true;\n/);
  assert.match(kill, /stopping\.then\(\(\) => \{\n\s+if \(runtimeStopping === stopping\) runtimeStopPending = false;\n\s+\}\);/);
  // will-quit holds the quit back once while that stop is pending, and quits again when it has settled: without the
  // wait a session without a turn would not be deleted on its runtime, and a runtime's CLI would be left running
  const at = main.indexOf('app.on("will-quit", (e) => {');
  assert.notEqual(at, -1, "will-quit");
  const quit = main.slice(at, main.indexOf("\n  });", at));
  assert.match(quit, /\{\n\s+if \(stopsAwaited \|\| !\(runtimeStopPending \|\| fileEdit\.saving\(\)\)\) return;\n\s+stopsAwaited = true;\n\s+e\.preventDefault\(\);\n\s+Promise\.all\(\[runtimeStopping, fileEdit\.idle\(\)\]\)\.then\(\(\) => app\.quit\(\)\);$/);
  assert.match(main, /\n {2}let stopsAwaited = false;\n {2}app\.on\("will-quit", /);
  // and killAll runs before it: in before-quit, once the user confirmed leaving the delegated children
  const before = main.slice(main.indexOf('app.on("before-quit", (e) => {'));
  assert.match(before, /^app\.on\("before-quit", \(e\) => \{\n\s+if \(confirmLeavingChildren\(\)\) \{\n\s+killAll\(\);/);
});

test("a restart for a new context window or setup is refused while the session is busy, deleted, opening or cut", () => {
  // restartGuards: the refusal switchTier and saveSetup ask before they close the session. A restart during a delete
  // would close the session and open it again under the delete
  const guards = body("function restartGuards(");
  const refusal = guards.slice(guards.indexOf("const refusal = () => {"), guards.indexOf("const close = async () => {"));
  for (const line of [
    "if (turnRunning(entry)) return busyText(entry);",
    'if (deleting.has(sessionId)) return "This session is being deleted.";',
    'if (opening.has(sessionId)) return "This session is still opening. Try again when it has loaded.";',
    'if (historyBusy.has(sessionId)) return "Wait until the delete of a message has finished.";',
  ]) {
    assert.ok(refusal.includes(line), line);
  }
  // the close is marked in historyBusy, so a delete or a cut of the session is refused meanwhile
  assert.match(guards, /historyBusy\.add\(sessionId\);\n\s+try \{\n\s+await closeEntry\(sessionId\);\n\s+\} finally \{\n\s+historyBusy\.delete\(sessionId\);/);
  assert.match(body('handle("sessions:delete"'), /if \(historyBusy\.has\(sessionId\)\) return \{ refused: /);
  // both restarts ask it
  assert.match(body('handle("sessions:setContextTier"'), /switchTier\(\{ sessionId, value, tiers, \.\.\.restartGuards\(sessionId\), live: liveTierSwitch\(sessionId, value\) \}\)/);
  assert.match(body('handle("sessions:setPrompt"'), /saveSetup\(\{ \.\.\.restartGuards\(sessionId\), /);
});

test("a delegated child discarded before its task prompt is deleted once its handle is closed, only without a turn, bounded and logged (design 4.6)", () => {
  const create = body("async function createChild(");
  const from = create.indexOf("const discard = async () => {");
  const discard = create.slice(from, create.indexOf("\n  };", from));
  const steps = ["await closeDiscarded(child.sessionId, child.entry);", 'send("delegation:closed"'].map((s) => discard.indexOf(s));
  assert.ok(steps.every((at, i) => at !== -1 && (i === 0 || at > steps[i - 1])), `in order: ${steps}`);
  // the close and delete, shared with a discarded session of the New session dialog (sessions:new)
  const closing = body("async function closeDiscarded(");
  const order = ["const { handle } = entry;", "const own = open.get(sessionId) === entry && !opening.has(sessionId);", "closeEntry(sessionId)", "deleteDiscarded(sessionId)"].map((s) => closing.indexOf(s));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `in order: ${order}`);
  // only a session without a turn (the user may have typed into it meanwhile), read from the SDK handle after the
  // close, and only the entry the start made, read before the close: a restart during the registration wait reopened
  // the session under the same id (a resume the user may work in), and that one is never deleted
  assert.match(closing, /\n\s+if \(own && closed && handle\.hadTurn === false\) await deleteDiscarded\(sessionId\);/);
  assert.doesNotMatch(closing, /closeEntry\(sessionId, \{/, "a plain close");
  assert.equal((closing.match(/deleteDiscarded\(/g) ?? []).length, 1);
  assert.match(body('handle("sessions:new"'), /\} catch \(e\) \{\n\s+await closeDiscarded\(sessionId, entry\);/);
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

test("the MCP servers (design 3.7): main keeps the last list for a window that reloads; the reload is refused during a turn", () => {
  assert.match(body("function attach("), /\n\s+if \(u\?\.sessionUpdate === "mcp_servers_update"\) entry\.mcp = u;/);
  // the view a reloaded window builds for a session still open gets the list: it is sent only when it changes
  const resume = body("async function resumeSession(");
  const already = resume.slice(0, resume.indexOf("alreadyOpen: true"));
  assert.match(already, /const mcp = open\.get\(sessionId\)\.mcp;\n\s+if \(mcp\) send\("session:update", \{ sessionId, update: mcp \}\);\n/);
  // and the hold of a session waiting for its local model (design 2026-12-05-ollama-local-models, 5.2), and the header
  assert.match(already, /\n\s+if \(handle\.localHold\) send\("session:hold", \{ sessionId, held: true, \.\.\.handle\.localHold \}\);\n/);
  assert.match(already, /return \{ sessionId, cwd, configOptions: viewConfig\(sessionId, open\.get\(sessionId\)\.configOptions\), $/);
  // a new handle starts unheld: a view kept across a restart drops the old handle's line
  assert.match(body("function attach("), /\n\s+send\("session:hold", \{ sessionId, held: false \}\);\n\s+handle\.on\("hold", /);
  const reload = body('handle("sessions:mcpReload"');
  const order = ["await keeper.whenIdle(sessionId);", "const entry = getOpen(sessionId);", "if (turnRunning(entry)) throw", "await entry.handle.reloadMcp();"].map((s) => reload.indexOf(s));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `in order: ${order}`);
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8");
  assert.match(preload, /mcpReload: \(sessionId\) => call\("sessions:mcpReload", sessionId\),/);
});

test("the hold line (design 2026-12-05-ollama-local-models, 5.2): dropped for a closed view, cleared in a dead one", () => {
  assert.match(appJs, /\napi\.onHold\(\(e\) => \{\n\s+if \(!closedIds\.has\(e\.sessionId\)\) forView\(e\.sessionId, \(v\) => v\.setHeld\(e\)\);\n\}\);/);
  const dead = appJs.slice(appJs.indexOf("  goDead(text) {"), appJs.indexOf("\n  }\n", appJs.indexOf("  goDead(text) {")));
  assert.match(dead, /this\.setHeld\(\{ held: false \}\);/);
});

test("the window's MCP chip: shown from mcp_servers_update, kept for a view not built yet, cleared with the view or its death; a notice waits for its view", () => {
  assert.match(appJs, /case "mcp_servers_update":\n\s+this\.setMcp\(u\.servers \?\? \[\]\);\n\s+break;/);
  assert.match(appJs, /function flushEarly\(v\) \{[^}]*\n  if \(lastMcp\.has\(v\.sessionId\)\) v\.setMcp\(lastMcp\.get\(v\.sessionId\)\);/);
  const drop = appJs.slice(appJs.indexOf("function dropView("), appJs.indexOf("\n}\n", appJs.indexOf("function dropView(")));
  assert.match(drop, /lastMcp\.delete\(id\);/);
  assert.match(drop, /v\?\.toggleMcp\(false\);/, "its document listener goes");
  // a death (the process ended, or a restart for a new setup could not open it again: goDead) clears the chip
  assert.match(method("  goDead(text) {"), /this\.error\(text\);\n\s+lastMcp\.delete\(this\.sessionId\);[^\n]*\n\s+this\.setMcp\(\[\]\);/);
  // the relay's line may come before a new session's view: kept for it as the relay's messages are
  assert.match(appJs, /api\.onNotice\(\(n\) => \{\n\s+if \(!closedIds\.has\(n\.sessionId\)\) forView\(n\.sessionId, \(v\) => v\.system\(n\.text\)\);\n\}\);/);
  // the chip sits beside the selects, in a box hidden without servers (no empty slot); mcp-status.js is
  // loaded before app.js
  assert.match(appJs, /this\.mcpBox = h\("div", \{ class: "mcp", hidden: true \}, this\.mcpChip, this\.mcpPop\);/);
  assert.match(appJs, /\n\s+this\.mcpBox,\n\s+this\.selects,/);
  const setMcp = method("  setMcp(");
  assert.match(setMcp, /this\.mcpBox\.hidden = !sum;/);
  // the chip's look: every level summary gives (mcp-status.test.mjs), the others off
  assert.match(setMcp, /for \(const level of McpStatus\.LEVELS\) this\.mcpChip\.classList\.toggle\(level, level === sum\.level\);/);
  // an open list follows the new servers, and is placed again (a long error widens it)
  assert.match(setMcp, /if \(!this\.mcpPop\.hidden\) \{\n\s+this\.renderMcp\(\);\n\s+this\.placeMcp\(\);[^\n]*\n\s+\}/);
  // the list's note (why some are not started) above its rows
  assert.match(method("  renderMcp("), /const note = McpStatus\.note\(this\.mcpServers\);\n\s+this\.mcpRows\.replaceChildren\(\n\s+\.\.\.\(note \? \[h\("div", \{ class: "mcp-note" \}, note\)\] : \[\]\),\n\s+\.\.\.McpStatus\.rows\(/);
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
  assert.match(method("  mcpCanReload("), /McpStatus\.canReload\(\{ busy: this\.busy, dead: this\.dead, deleting: this\.deleting, reloading: this\.mcpReloading \}\)/);
  assert.match(method("  setBusy("), /this\.setMcpReloadOff\(!this\.mcpCanReload\(\)\);/);
  assert.match(method("  renderMcp("), /this\.setMcpReloadOff\(!this\.mcpCanReload\(\)\);/);
  assert.equal(appJs.match(/this\.mcpReloadBtn\.disabled = /g).length, 1, "only setMcpReloadOff turns Reload on or off");
  const reload = method("  async reloadMcp(");
  const guard = reload.indexOf("if (!this.mcpCanReload()) {");
  assert.ok(guard !== -1 && guard < reload.indexOf("api.mcpReload("), "the guard comes before the call");
  assert.ok(reload.indexOf("this.setMcpReloadOff(true);") > guard && reload.indexOf("this.setMcpReloadOff(true);") < reload.indexOf("api.mcpReload("));
  assert.match(reload, /if \(!this\.mcpCanReload\(\)\) \{\n\s+if \(this\.busy && !this\.mcpReloading\) this\.statusEl\.textContent = "Wait until Copilot finishes this turn\.";\n\s+return;\n\s+\}/);
});

test("the MCP list and the keyboard: the focus goes into it on open, leaves it closed on Esc, Tab out or a click elsewhere; it stays inside the window", () => {
  const toggle = method("  toggleMcp(");
  assert.match(toggle, /this\.placeMcp\(\);\n\s+\(this\.mcpReloadBtn\.disabled \? this\.mcpPop : this\.mcpReloadBtn\)\.focus\(\);/);
  assert.match(appJs, /"aria-label": "MCP servers", tabindex: "-1", hidden: true/);
  assert.match(appJs, /this\.mcpPop\.addEventListener\("focusout", \(e\) => \{\n\s+if \(!this\.mcpPop\.hidden && e\.relatedTarget && !this\.mcpPop\.contains\(e\.relatedTarget\) && e\.relatedTarget !== this\.mcpChip\) this\.toggleMcp\(false\);/);
  assert.match(method("  placeMcp("), /McpStatus\.shiftInto\(this\.mcpPop\.getBoundingClientRect\(\), document\.documentElement\.clientWidth\)/);
  // a focused Reload that goes off (its click, a turn that starts) hands the focus to the list first: a disabled
  // button drops it to the page, where Esc no longer closes the list
  assert.match(method("  setMcpReloadOff("), /if \(off && document\.activeElement === this\.mcpReloadBtn\) this\.mcpPop\.focus\(\);\n\s+this\.mcpReloadBtn\.disabled = off;/);
  // placed again while open when the window is resized; the listener goes with the list
  assert.match(appJs, /this\.onMcpResize = \(\) => this\.placeMcp\(\);/);
  assert.match(toggle, /document\.addEventListener\("pointerdown", this\.onMcpOutside, true\);\n\s+window\.addEventListener\("resize", this\.onMcpResize\);/);
  assert.match(toggle, /\} else \{\n\s+document\.removeEventListener\("pointerdown", this\.onMcpOutside, true\);\n\s+window\.removeEventListener\("resize", this\.onMcpResize\);\n\s+\}/);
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

test("a model switch Copilot asks to confirm (task 4.1): the window's set asks with confirm; the answer through main, its options as viewConfig makes them", () => {
  const set = body('handle("sessions:setConfig"');
  assert.match(set, /const confirm = entry\.handle\.capabilities\?\.modelConfirmation === true;/);
  // a window that reloaded while the switch was on its way shows no dialog: main answers the question "cancel" (the
  // new page's open may have come before the question, so resumeSession found none)
  assert.match(main, /\nlet windowLoad = 0;\n/);
  assert.match(main, /win\.webContents\.on\("did-start-navigation", \(details\) => \{\n\s+if \(details\.isMainFrame && !details\.isSameDocument\) windowLoad\+\+;\n\s+\}\);/);
  assert.match(
    set,
    /const load = windowLoad;\n\s+const updated = await setConfigFollowing\([^\n]+\n\s+if \(updated\?\.confirm && load !== windowLoad\) \{\n(\s+\/\/[^\n]*\n)+\s+const res = await entry\.handle\.confirmModelSwitch\(updated\.confirm\.id, "cancel"\)\.catch\(/,
  );
  assert.match(set, /return viewSet\(sessionId, res\?\.configOptions \?\? updated\.configOptions\);\n\s+\}\n\s+return updated && viewSet\(sessionId, updated\);/);
  assert.match(set, /const updated = await setConfigFollowing\(sessionId, entry, configId, value, confirm \? \{ confirm: true \} : undefined\);\n/);
  // the delegated child's sets and every other caller ask without it: nobody to show a question there (the handle
  // answers it "cancel" and refuses)
  assert.match(body("async function setConfigFollowing("), /const updated = await entry\.handle\.setConfigOption\(configId, value, opts\);/);
  const start = body("async function applyStart(");
  assert.match(start, /const set = \(configId, value\) => withDeadline\(setConfigFollowing\(sessionId, entry, configId, value\), deadline, SETUP_TIMEOUT_TEXT\);/);
  assert.match(start, /for \(const \{ configId, value \} of config\.sets\) await set\(configId, value\);/);
  // a set's answer: the options, or an object whose options go through viewConfig (the Context select with them)
  const view = body("const viewSet = ");
  assert.match(view, /if \(Array\.isArray\(res\)\) return viewConfig\(sessionId, res\);/);
  assert.match(view, /return Array\.isArray\(res\.configOptions\) \? \{ \.\.\.res, configOptions: viewConfig\(sessionId, res\.configOptions\) \} : res;/);

  const answer = body('handle("sessions:confirmModelSwitch"');
  assert.match(answer, /^handle\("sessions:confirmModelSwitch", async \(sessionId, confirmId, decision\) => \{\n\s+await keeper\.whenIdle\(sessionId\);\n\s+const entry = getOpen\(sessionId\);\n\s+keeper\.activity\(sessionId\);/);
  assert.match(answer, /const ask = \(answer\) => entry\.handle\.confirmModelSwitch\(String\(confirmId\), answer\);/);
  // the long context window: stored while it is asked for, kept only when it applied (longContextSwitch), a restart or
  // a delete refused meanwhile, as for a live tier switch
  assert.match(answer, /if \(decision === "long_context"\) \{\n\s+historyBusy\.add\(sessionId\);[^\n]*\n\s+try \{\n\s+return viewSet\(sessionId, await longContextSwitch\(\{ sessionId, tiers, run: \(\) => ask\(decision\), cancel: \(\) => ask\("cancel"\) \}\)\);\n\s+\} finally \{\n\s+historyBusy\.delete\(sessionId\);/);
  // the compaction: counted as a prompt (the session is busy for the window, a cut and a rename), the meter and the
  // keeper's plan after it, as after the keeper's own compaction
  assert.match(
    answer,
    /if \(beginPrompt\(entry\)\) reportActivity\(sessionId, entry\);\n\s+try \{\n\s+return viewSet\(sessionId, await ask\(decision\)\);\n\s+\} finally \{\n\s+if \(endPrompt\(entry\)\) \{\n\s+reportActivity\(sessionId, entry\);\n\s+if \(open\.get\(sessionId\) === entry\) \{\n\s+usage\.refresh\(sessionId\);[^\n]*\n\s+keeper\.replan\(sessionId\);/,
  );
  assert.ok(answer.indexOf('if (decision !== "compact") return viewSet(sessionId, await ask(decision));') < answer.indexOf("beginPrompt(entry)"), "a cancel is no prompt");
  // a Stop reaches the handle's cancel(), which ends the wait for the compaction
  assert.match(body('handle("sessions:cancel"'), /cancelTurn\(sessionId, getOpen\(sessionId\)\);/);
  // a compaction for a switch (also after a Stop ended the wait) is no turn: main's refusals say so (busyText)
  assert.match(main, /\nconst busyText = \(entry\) => \(entry\?\.handle\?\.compacting \? "Wait until Copilot finishes compacting the conversation\." : "Wait until Copilot finishes this turn\."\);\n/);
  // an open question waits for the user (the keeper stays away: assertWaitsForUser); a window that opens the session
  // again has lost the dialog with its old view: the question is answered "cancel"
  assertWaitsForUser();
  const again = body("async function resumeSession(");
  assert.match(again, /const asked = handle\.modelQuestion;\n\s+if \(asked\) handle\.confirmModelSwitch\(asked\.id, "cancel"\)\.catch\(/);
  assert.ok(again.indexOf("handle.confirmModelSwitch(asked.id") < again.indexOf("alreadyOpen: true"), "before the answer to the window");
});

test("reply fallback (backlog A1 of the UI checks): an SDK session's agent tools come from its handle (currentAgent), the history only when the handle cannot say", () => {
  // Copilot stores nothing of a session before its first turn, so a delegated child's history has no subagent.selected
  // when its first prompt asks for the note: the handle knows the tools from agent.select's answer and agent.getCurrent()
  const helper = body("function handleRelayTools(");
  assert.match(helper, /if \(!agent\) return null;/);
  assert.match(helper, /return current\?\.name === agent \? listRelayTools\(current\.tools\) : null;/, "only for the agent the header shows");
  assert.match(body("function relayToolsOf("), /return handleRelayTools\(entry, agent\) \?\? relayToolsFor\(/);
  const note = main.slice(main.indexOf('handle("fallback:note"'), main.indexOf('handle("fallback:chainEnded"'));
  assert.match(note, /const tools = handleRelayTools\(entry, agent\) \?\? \(await relayToolsAfterSet\(/);
});

test("an explicit restart (a Setup save, a dead view's reopen) asks the runtime to try a held failed start again; other opens keep the hold (backlog A2 of the UI checks)", () => {
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8").replace(/\r\n/g, "\n");
  assert.match(preload, /\n  openSession: \(sessionId, cwd, replayId, restart\) => call\("sessions:open", sessionId, cwd, replayId, restart === true\),\n/);
  assert.match(main, /\nhandle\("sessions:open", async \(sessionId, cwd, replayId, restart = false\) => \{\n  try \{\n    return await resumeSession\(sessionId, cwd, \{ retry: restart === true \}\);/);
  assert.match(body("async function resumeSession("), /return await openSession\(sessionId, cwd, \{ inPlace, retry \}\);/);
  assert.match(body("async function openSession("), /await backend\.openSession\(\{ [^\n]*relay: \(\) => \(relay = relayPrepare\(\)\)\.server, retry \}\);/);
  // the window: the restart after a setup or context change, and a click that reopens a dead view
  assert.match(appJs, /await reopenView\(this, failure && `Could not change \$\{what\}: \$\{failure\.message\}`, \{ restart: true \}\);/);
  assert.match(appJs, /\n  await openSession\(\{ sessionId, cwd, title, parentSessionId, seenDeliveries, pendingNotes, holdInbox, held, discarded \}, \{ restart, stamp: false \}\);/);
  assert.match(appJs, /const res = await api\.openSession\(s\.sessionId, s\.cwd, replayId, restart\);/);
  assert.match(appJs, /return openSession\(s, \{ restart: Boolean\(v\?\.dead\) \}\);/);
  assert.match(appJs, /: openSession\(s, \{ restart: Boolean\(views\.get\(s\.sessionId\)\?\.dead\) \}\)\),/);
  assert.equal((appJs.match(/restart: true/g) ?? []).length, 1, "no other reopen counts as the user's restart");
});

test("images a session's model does not take: the notice names the model (the handle's capabilities.images), and the images are not read", () => {
  const blocks = body("async function promptBlocks(");
  assert.match(blocks, /if \(files\.size && !imagesSupported\) \{\n\s+notes\.push\("The model of this session does not take images; image mentions were sent as text only\."\);\n\s+return \{ blocks, notes \};/);
  assert.doesNotMatch(blocks, /\bACP\b|Copilot CLI does not/);
  assert.match(main, /imagesSupported: session\.capabilities\.images,/);
});

test("V23: the keeper does not act in Autopilot, and work that follows a keeper turn starts no new pause", () => {
  assert.match(body("function keeperFacts("), /\n\s+busy: [^\n]*\|\| autopilotOn\(e\.configOptions\) \|\|[^\n]*,\n/);
  // set before the keeper's request goes out, cleared only by a prompt of the window or the relay
  const run = body("async function keeperRun(");
  assert.ok(run.indexOf("entry.afterKeeper = true;") !== -1 && run.indexOf("entry.afterKeeper = true;") < run.indexOf("entry.handle.prompt("));
  const prompt = body('handle("sessions:prompt"');
  assert.ok(prompt.indexOf("entry.afterKeeper = false;") !== -1 && prompt.indexOf("entry.afterKeeper = false;") < prompt.indexOf("if (beginPrompt(entry))"));
  assert.equal(main.split("entry.afterKeeper = false;").length, 2, "cleared in one place only");
  const busy = body("function attach(").split('handle.on("busy"')[1].split("handle.on(")[0];
  assert.match(busy, /if \(!entry\.afterKeeper && keeperOn\(sessionId\)\) keeper\.turnStarted\(sessionId\);/);
  assert.match(busy, /if \(!entry\.afterKeeper\) keeper\.turnEnded\(sessionId\);/);
  assert.equal(busy.split("keeper.turnEnded(").length, 2, "no other turnEnded in the busy handler");
});

// Rules of main that no other test held (final review, 2026-12-04): each assertion fails when its rule is taken out.
test("pinned rules: images only for the app, a keeper turn's stops, the refusals of fork, resume and delete", () => {
  // a relay message must never make the app read local image files
  assert.match(body('handle("sessions:prompt"'), /await promptBlocks\(text, cwd, \{\n\s+attachImages: source === "app",\n/);
  assert.match(body("async function promptBlocks("), /\n  if \(!attachImages\) return \{ blocks, notes \};\n/);
  // a tool call in a keeper turn stops it; the keeper's flag reaches the permission route
  const attach = body("function attach(");
  const keeping = attach.slice(attach.indexOf("if (turn) {"), attach.indexOf("return;", attach.indexOf("if (turn) {")));
  assert.ok(keeping.includes('\n      if (u?.sessionUpdate === "tool_call") stopKeeperTurn(sessionId, entry, turn);\n'), "a tool call stops a keeper turn");
  assert.match(attach, /routePermission\(\{ keeping: Boolean\(entry\.keeping\), relayOn: Boolean\(entry\.relay\), card \}\)/);
  // a close during a ping or compaction cancels it before the close
  const close = body('handle("sessions:close"');
  assert.match(close, /\n  if \(e\?\.keeping\) cancelTurn\(sessionId, e\);/);
  assert.ok(close.indexOf("cancelTurn(sessionId, e)") < close.indexOf("await closeEntry(sessionId)"));
  // the keeper's compaction counts as failed unless Copilot confirmed it
  assert.match(body("async function keeperRun("), /\n  if \(!error && kind === "compact" && !compacted\?\.success\) error = /);
  // a fork waits for no turn: it is refused during one, and during a delete
  const fork = body('handle("sessions:fork"');
  assert.match(fork, /\n  await refuseWhilePrompting\(sessionId\);\n  refuseWhileDeleting\(sessionId\);\n/);
  assert.ok(fork.indexOf("refuseWhileDeleting(sessionId)") < fork.indexOf("await backend.fork("));
  // a resume of a session being deleted is refused before it opens
  const resume = body("async function resumeSession(");
  assert.match(resume, /\n  refuseWhileDeleting\(sessionId\);\n/);
  assert.ok(resume.indexOf("refuseWhileDeleting(sessionId);") < resume.indexOf("opening.set(sessionId"));
  // a delete while the session opens is refused, before anything is closed
  const del = body('handle("sessions:delete"');
  assert.match(del, /\n  if \(opening\.has\(sessionId\)\) return \{ refused: "This session is still opening\. Try again when it has loaded\." \};\n/);
  assert.ok(del.indexOf("opening.has(sessionId)") < del.indexOf("deleting.add(sessionId)"));
});

test("pinned rules: the window's page is sandboxed and never navigates away", () => {
  const make = body("function createWindow(");
  assert.match(make, /webPreferences: \{\n\s+preload: [^\n]*\n\s+contextIsolation: true,\n\s+sandbox: true,\n\s+nodeIntegration: false,\n/);
  assert.match(make, /win\.webContents\.on\("will-navigate", \(e, url\) => \{\n\s+if \(url !== win\.webContents\.getURL\(\)\) \{\n\s+e\.preventDefault\(\);\n\s+openWeb\(url\);/);
  assert.match(make, /win\.webContents\.setWindowOpenHandler\(\(\{ url \}\) => \{\n\s+openWeb\(url\);\n\s+return \{ action: "deny" \};/);
});

test("local models (design 2026-12-05-ollama-local-models, 5.1-5.4): the setting, the discovery, the pins and the hold reach main's places", () => {
  // the stores in userData
  assert.match(main, /const pins = createPinStore\(path\.join\(app\.getPath\("userData"\), "local-pins\.json"\)\);/);
  assert.match(main, /const discovery = createDiscoveryState\(path\.join\(app\.getPath\("userData"\), "local-discovery\.json"\)\);/);
  // the backend asks the setting each time, and its latest discovery is stored
  const made = main.slice(main.indexOf("const backend = createBackend({"), main.indexOf("/** Stop a handle"));
  assert.match(made, /localModels: \(\) => normalizeLocalModels\(loadSettings\(\)\.localModels\),/);
  assert.match(made, /onLocalDiscovery: \(r\) => discovery\.set\(r\),/);
  // the helper line from Settings alone
  assert.match(body("function promptFor("), /helperPart: helperPart\(normalizeLocalModels\(s\.localModels\)\)/);
  // no keeper turns for a pinned session
  assert.match(main, /const keeperOn = \(sessionId\) => [^\n]*&& !pins\.get\(sessionId\);/);
  // ... nor timers armed before the pin came: the runner counts a pinned session as opted out
  // (and so one whose credit limit is reached, until its card is answered or the limit is raised)
  assert.match(main, /\n  optedOut: \(sessionId\) => keeperOptOut\.get\(sessionId\) \|\| Boolean\(pins\.get\(sessionId\)\) \|\| Boolean\(open\.get\(sessionId\)\?\.limit\.blocked\(\)\),\n/);
  // the handle's events: its pin as it says, its hold to the window
  const wire = body("function attach(");
  assert.match(wire, /handle\.on\("local", \(\{ modelId \}\) => \{\n    pins\.set\(sessionId, modelId\);\n    keeper\.replan\(sessionId\);[^\n]*\n  \}\);/);
  assert.match(wire, /handle\.on\("hold", \(h\) => send\("session:hold", \{ sessionId, \.\.\.h \}\)\);/);
  // a create has the pin it is given (a local model of the New session dialog), kept in the store; a resume carries
  // the stored one; a delete drops it
  assert.match(body("async function createSession("), /\n    localPin,\n/);
  assert.match(body("async function createSession("), /\n    if \(localPin\) pins\.set\(handle\.sessionId, localPin\);\n/);
  assert.match(body('handle("sessions:new"'), /const local = isLocalModelId\(model\) \? model : null;/);
  // a Start in the dialog is the user's: a failed start the dialog's lists fetch left held is tried again (as
  // sessions:open with restart); a child's create keeps the hold
  assert.match(body('handle("sessions:new"'), /await createSession\(f\.cwd, link, undefined, tier, own, text\(f\.command\), "session", local, true\);/);
  assert.match(body("async function createSession("), /\n    retry,\n/);
  assert.doesNotMatch(body("async function createChild("), /"card", [^)]*true\)/);
  assert.match(body("async function openSession("), /localPin: pins\.get\(sessionId\)/);
  assert.match(body('handle("sessions:delete"'), /\n    pins\.delete\(sessionId\);\n/);
  // a fork keeps its source's pin, so its first turn does not run on a paid model
  assert.match(body('handle("sessions:fork"'), /\n  pins\.copy\(sessionId, res\.sessionId\);[^\n]*\n/);
  // Settings: the setting (normalized) and the last discovery; saved only when sent
  const get = main.slice(main.indexOf('handle("settings:get"'), main.indexOf('handle("settings:set"'));
  assert.match(get, /localModels: normalizeLocalModels\(loadSettings\(\)\.localModels\),/);
  assert.match(get, /localDiscovery: discovery\.get\(\),/);
  assert.match(body('handle("settings:set"'), /saveSettings\(applySettings\(loadSettings\(\), s\)\);/);
});

test("a create_session for a local model that is not available is refused to the parent, with no card", () => {
  const req = body("async function sessionRequested(");
  const refusal = req.indexOf("if (start.refused) {");
  assert.ok(refusal > req.indexOf("const start = cardStart("), "after the start values");
  assert.ok(refusal < req.indexOf('send("delegation:request"'), "before the card");
  assert.match(req, /if \(start\.refused\) \{\n    pendingRequests\.take\(req\.requestId\);\n    tellParent\(req, "rejected", start\.refused\);\n    return /);
});

test("the keeper counts an open reopen, link or action card as waiting for the user", () => {
  assert.match(body("function keeperFacts("), /\[\.\.\.reopenCards\.values\(\), \.\.\.linkCards\.values\(\), \.\.\.actionCards\.values\(\)\]/);
});

test("an action the window settles without a card (already pinned) leaves no open card for the keeper or a reload", () => {
  // action:done is the only answer such a request gets: main forgets its card there, as action:answer does
  assert.match(body('handle("action:done"'), /actionCards\.delete\(requestId\);[^\n]*\n\s+keeper\.activity\(sessionId\);\n\s+return actionRelay\(sessionId\)\.actionDone\(/);
});
