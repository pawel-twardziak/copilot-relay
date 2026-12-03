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

test("a delete the backend has not built is refused before anything is cancelled or closed", () => {
  const del = body('handle("sessions:delete"');
  const refusal = del.indexOf("if (backend.unbuilt?.delete) return { refused: backend.unbuilt.delete };");
  assert.notEqual(refusal, -1);
  for (const later of ["deleting.add(sessionId)", "cancelTurn(", "closeAndWait(", "backend.delete("]) {
    const at = del.indexOf(later);
    assert.ok(at > refusal, `${later} after the refusal`);
  }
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
