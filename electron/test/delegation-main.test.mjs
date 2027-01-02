// Tests for the pure delegation helpers used by the main process.
import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { shellLine } from "../copilot-command.mjs";
import {
  PendingRequests,
  answerFields,
  cardStart,
  createdText,
  childPrompt,
  REMINDER,
  findModelOption,
  folderState,
  isRelayTool,
  modelForEffort,
  actionCardOf,
  linkCardOf,
  quitQuestion,
  reloadWarning,
  resolveConfig,
  resolveEffort,
  unreportedChildren,
  withDeadline,
} from "../delegation.mjs";

const MODEL_ID = "model";
const opt = (id, currentValue, values) => ({
  id,
  category: id === "agent" ? "_agent" : id,
  type: "select",
  currentValue,
  options: values.map((value) => ({ value, name: value })),
});
const options = [opt("model", "gpt-a", ["gpt-a", "gpt-b", "gpt-b"]), opt("agent", "", ["", "reviewer"])];
const noAgent = [opt("model", "gpt-a", ["gpt-a", "gpt-b"])];

test("findModelOption finds the option by id", () => {
  assert.equal(findModelOption(options).id, MODEL_ID);
  assert.equal(findModelOption([opt("agent", "", [""])]), undefined);
  assert.equal(findModelOption(undefined), undefined);
});

test("an unknown model is an error listing valid values once", () => {
  const { error } = resolveConfig(options, { model: "nope" });
  assert.match(error, /gpt-a.*gpt-b/s);
  assert.equal(error.match(/gpt-b/g).length, 1);
});

test("an unknown agent is an error listing valid agents", () => {
  assert.match(resolveConfig(options, { agent: "x" }).error, /reviewer/);
});

test("no agent option at all is an error when an agent is requested", () => {
  assert.match(resolveConfig(noAgent, { agent: "x" }).error, /no custom agents/i);
});

test("a valid model and agent become sets", () => {
  assert.deepEqual(resolveConfig(options, { model: "gpt-b", agent: "reviewer" }).sets, [
    { configId: MODEL_ID, value: "gpt-b" },
    { configId: "agent", value: "reviewer" },
  ]);
});

test("a value equal to the current one emits no set", () => {
  assert.deepEqual(resolveConfig(options, { model: "gpt-a" }).sets, []);
});

test("omitted agent sets nothing; omitted model inherits", () => {
  assert.deepEqual(resolveConfig(options, { inheritedModel: "gpt-b" }).sets, [{ configId: MODEL_ID, value: "gpt-b" }]);
  assert.deepEqual(resolveConfig(options, { agent: "" }).sets, []);
});

test("an inherited model that is unavailable is skipped, not an error", () => {
  assert.deepEqual(resolveConfig(options, { inheritedModel: "gone" }), { sets: [] });
});

test("an explicit model wins over the inherited one", () => {
  assert.deepEqual(resolveConfig(options, { model: "gpt-b", inheritedModel: "gpt-a" }).sets, [
    { configId: MODEL_ID, value: "gpt-b" },
  ]);
});

test("a card answered after its parent closed finds nothing", () => {
  const p = new PendingRequests();
  p.add({ requestId: "r", parentSessionId: "p" });
  p.dropForParent("p");
  assert.equal(p.take("r"), undefined);
});

test("take returns the request once and keeps other parents' requests", () => {
  const p = new PendingRequests();
  const r = { requestId: "r", parentSessionId: "p" };
  p.add(r);
  p.add({ requestId: "s", parentSessionId: "q" });
  p.dropForParent("p");
  p.add(r);
  assert.equal(p.has("r"), true);
  assert.equal(p.take("r"), r);
  assert.equal(p.has("r"), false);
  assert.equal(p.take("r"), undefined);
  assert.equal(p.take("s").parentSessionId, "q");
});

test("the child prompt names the parent, the task and report_result", () => {
  const t = childPrompt({ parentName: "glowna", task: "Sprawdź X" });
  assert.match(t, /^\[from glowna\]\n/);
  assert.match(t, /Sprawdź X/);
  assert.match(t, /report_result/);
});

test("childPrompt keeps the headers, the task and the reminder", () => {
  const t = childPrompt({ parentName: "p", task: "T", folder: "/f" });
  assert.ok(t.startsWith('[from p]\n[folder "/f"]\n'), t);
  assert.ok(t.includes(REMINDER));
  assert.ok(t.endsWith("T"));
  assert.doesNotMatch(t, /cannot see this session's chat/);
});

test("the child prompt carries the parent folder line when there is one", () => {
  assert.match(childPrompt({ parentName: "glowna", task: "t", folder: "/p" }), /^\[from glowna\]\n\[folder "\/p"\]\n/);
  assert.doesNotMatch(childPrompt({ parentName: "glowna", task: "t" }), /\[folder/);
});

test("unreportedChildren returns children without a report from any iterable", () => {
  const entries = new Map([
    ["a", { parentSessionId: "p", reported: false }],
    ["b", { parentSessionId: "p", reported: true }],
    ["c", { reported: false }],
    ["d", { parentSessionId: "q" }],
  ]);
  assert.deepEqual(unreportedChildren(entries.values()), [entries.get("a"), entries.get("d")]);
});

test("unreportedChildren counts adopted children", () => {
  const entries = [{ parentSessionId: "p", adopted: true, reported: false }, { parentSessionId: "p", adopted: true, reported: true }];
  assert.deepEqual(unreportedChildren(entries), [entries[0]]);
});

test("isRelayTool knows the relay's ten tools by their prefixed title", () => {
  const tools = ["send_message", "list_sessions", "create_session", "report_result", "adopt_session", "release_session"];
  // the action tools too: their card (or, for insert_input, the user's Enter) is the approval
  for (const n of [...tools, "insert_input", "close_session", "set_pinned", "delete_session"])
    assert.equal(isRelayTool(`relay-${n}`), true);
  assert.equal(isRelayTool("relay-adopt_session-x"), false);
  assert.equal(isRelayTool("adopt_session"), false);
  assert.equal(isRelayTool(undefined), false);
});

test("linkCardOf turns the broker's request into the window's card", () => {
  assert.deepEqual(
    linkCardOf("s1", { requestId: "r", kind: "release", childKey: "cli:abc", childName: "c", childCwd: "/w", parentName: "p", task: "t" }),
    { sessionId: "s1", requestId: "r", kind: "release", childSessionId: "abc", childName: "c", childCwd: "/w", parentName: "p", task: "t" },
  );
});

test("actionCardOf maps the target key to a session id", () => {
  assert.deepEqual(
    actionCardOf("s1", { requestId: "r", op: "close", targetKey: "cli:abc", targetName: "t", self: false, callerName: "c" }),
    { sessionId: "s1", requestId: "r", op: "close", targetSessionId: "abc", targetName: "t", self: false, callerName: "c" },
  );
  assert.equal(actionCardOf("s1", { requestId: "r", op: "pin", targetKey: "web:x" }).targetSessionId, null);
});

test("actionCardOf keeps self", () => {
  assert.equal(actionCardOf("s1", { requestId: "r", op: "delete", targetKey: "cli:s1", self: true }).self, true);
});

test("the reload warning names what it stops and discards", () => {
  assert.equal(reloadWarning(1, 0).message, "Reloading stops 1 delegated session.");
  assert.equal(reloadWarning(2, 1).message, "Reloading stops 2 delegated sessions and discards 1 waiting request for a new session.");
  assert.equal(reloadWarning(0, 2).message, "Reloading discards 2 waiting requests for a new session.");
});

test("the reload warning mentions open reopen cards of the stopped sessions", () => {
  const base = "A reloaded window cannot show their cards. Stopped sessions stay in the list and can be resumed.";
  assert.equal(reloadWarning(1, 0).detail, base);
  assert.equal(reloadWarning(1, 0, 1).detail, `${base} 1 open reopen request of theirs is asked again when they are resumed.`);
  assert.equal(reloadWarning(2, 0, 3).detail, `${base} 3 open reopen requests of theirs are asked again when they are resumed.`);
});

test("reloadWarning with unsaved files", () => {
  assert.deepEqual(reloadWarning(0, 0, 0, ["a.txt"]), { message: "Reloading discards unsaved changes in 1 file.", detail: "a.txt" });
  const all = reloadWarning(1, 2, 0, ["a.txt", "b.txt"]);
  assert.equal(all.message, "Reloading stops 1 delegated session, discards 2 waiting requests for a new session and discards unsaved changes in 2 files.");
  assert.equal(all.detail, `${reloadWarning(1, 2).detail}\n\na.txt\nb.txt`);
});

test("quitQuestion: none, children, files, both", () => {
  assert.equal(quitQuestion(0, []), null);
  assert.deepEqual(quitQuestion(1, []), { message: "1 sub-session has not reported yet.", detail: "Quitting stops their work." });
  assert.deepEqual(quitQuestion(2, []), { message: "2 sub-sessions have not reported yet.", detail: "Quitting stops their work." });
  assert.deepEqual(quitQuestion(0, ["a.txt"]), { message: "1 file has unsaved changes.", detail: "a.txt" });
  assert.deepEqual(quitQuestion(0, ["a.txt", "b.txt"]), { message: "2 files have unsaved changes.", detail: "a.txt\nb.txt" });
  assert.deepEqual(quitQuestion(1, ["a.txt"]), {
    message: "1 sub-session has not reported yet. 1 file has unsaved changes.",
    detail: "Quitting stops their work.\n\na.txt",
  });
});

test('quitQuestion: 12 files name 10 and "and 2 more"', () => {
  const names = Array.from({ length: 12 }, (_, i) => `f${i + 1}.txt`);
  assert.deepEqual(quitQuestion(0, names), { message: "12 files have unsaved changes.", detail: [...names.slice(0, 10), "and 2 more"].join("\n") });
  assert.equal(quitQuestion(0, names.slice(0, 10)).detail, names.slice(0, 10).join("\n"));
});

test("PendingRequests reports its size and can be emptied", () => {
  const p = new PendingRequests();
  p.add({ requestId: "a", parentSessionId: "x" });
  p.add({ requestId: "b", parentSessionId: "y" });
  assert.equal(p.size, 2);
  p.clear();
  assert.equal(p.size, 0);
  assert.equal(p.take("a"), undefined);
});

test("PendingRequests.dropIds drops the parent's requests named (a cut removed the turns that asked), and nothing else", () => {
  const p = new PendingRequests();
  for (const [requestId, parentSessionId] of [["a", "x"], ["b", "x"], ["c", "x"], ["d", "y"]]) p.add({ requestId, parentSessionId });
  p.take("b"); // answered meanwhile
  assert.deepEqual(p.dropIds("x", ["a", "b", "d", "zz"]), ["a"]);
  assert.equal(p.has("a"), false);
  assert.equal(p.has("c"), true, "a request of a turn kept stays");
  assert.equal(p.has("d"), true, "another parent's request stays");
  assert.deepEqual(p.dropIds("x", []), []);
});

test("PendingRequests tells whether a parent has a request waiting", () => {
  const p = new PendingRequests();
  p.add({ requestId: "a", parentSessionId: "x" });
  assert.equal(p.hasParent("x"), true);
  assert.equal(p.hasParent("y"), false);
  p.take("a");
  assert.equal(p.hasParent("x"), false);
});

test("withDeadline passes a result through and rejects when the deadline passes", async () => {
  assert.equal(await withDeadline(Promise.resolve(7), Date.now() + 1000, "late"), 7);
  await assert.rejects(withDeadline(new Promise(() => {}), Date.now() + 5, "late"), /late/);
  await assert.rejects(withDeadline(Promise.reject(new Error("own")), Date.now() + 1000, "late"), /own/);
});

// ---- the card's start values ----
const startOpts = [
  opt("model", "gpt-a", ["gpt-a", "gpt-b", "gpt-b"]),
  { ...opt("agent", "", ["", "reviewer"]), options: [{ value: "", name: "Default" }, { value: "reviewer", name: "Reviewer" }, { value: "reviewer", name: "Again" }] },
];
const parentOf = (extra = {}) => ({
  cwd: "/work/parent",
  tier: "default",
  storedCommand: "copilot --stored",
  command: "copilot --resolved",
  configOptions: startOpts,
  name: "Boss",
  ...extra,
});
const req = (extra = {}) => ({ requestId: "r", name: "kid", task: "t", agent: "", model: "", folder: "", prompt: "", context: "", command: "", ...extra });
// main's verdict on the asked folder (folderState); cardStart itself never touches the disk
const atDir = { folderState: "dir" };
const missing = { folderState: "missing" };
const noFrom = { cwd: false, tier: false, agent: false, model: false, effort: false, own: false, command: false };

test("cardStart takes valid parent values", () => {
  const s = cardStart(
    req({ folder: "/work/other", prompt: "be brief", context: "long_context", agent: "reviewer", model: "gpt-b", command: "copilot --foo" }),
    parentOf(),
    atDir,
  );
  assert.equal(s.cwd, path.resolve("/work/other")); // on Windows the current drive is put in front
  assert.equal(s.tier, "long_context");
  assert.equal(s.agent, "reviewer");
  assert.equal(s.model, "gpt-b");
  assert.equal(s.own, "be brief");
  assert.equal(s.command, "copilot --resolved --foo");
  assert.deepEqual(s.from, { cwd: true, tier: true, agent: true, model: true, effort: false, own: true, command: true });
  assert.deepEqual(s.notes, {});
  assert.equal(s.parentName, "Boss");
  assert.equal(s.currentModel, "gpt-a");
});

test("cardStart falls back with a note", () => {
  const p = parentOf();
  const rel = cardStart(req({ folder: "rel/dir" }), p, missing);
  assert.equal(rel.cwd, "/work/parent");
  assert.equal(rel.notes.cwd, 'Asked for the folder "rel/dir", which is not an existing absolute path.');
  const gone = cardStart(req({ folder: "/nope" }), p, missing);
  assert.equal(gone.cwd, "/work/parent");
  assert.match(gone.notes.cwd, /"\/nope"/);
  const tier = cardStart(req({ context: "huge" }), p, missing);
  assert.equal(tier.tier, "default");
  assert.equal(tier.notes.tier, 'Asked for the context "huge", which is not 200k or 1M.');
  const agent = cardStart(req({ agent: "ghost" }), p, missing);
  assert.equal(agent.agent, "");
  assert.equal(agent.notes.agent, 'Asked for the agent "ghost", which is not offered here. Valid agents: "" (default), reviewer.');
  const none = cardStart(req({ agent: "ghost" }), parentOf({ configOptions: noAgent }), missing);
  assert.equal(none.notes.agent, 'Asked for the agent "ghost", but there are no custom agents available.');
  const model = cardStart(req({ model: "ghost" }), p, missing);
  assert.equal(model.model, "");
  assert.equal(model.notes.model, 'Asked for the model "ghost", which is not offered here. Valid models: gpt-a, gpt-b.');
  const cmd = cardStart(req({ command: "node x" }), p, missing);
  assert.equal(cmd.command, "copilot --stored");
  assert.equal(cmd.notes.command, 'Asked for a command that was not taken: Only the copilot command is allowed, not "node".');
  for (const s of [rel, gone, tier, agent, none, model, cmd]) assert.deepEqual(s.from, noFrom);
});

test("cardStart without proposals keeps today's card", () => {
  const s = cardStart(req(), parentOf(), missing);
  assert.equal(s.command, "copilot --stored");
  assert.equal(s.own, "");
  assert.equal(s.cwd, "/work/parent");
  assert.equal(s.tier, "default");
  assert.deepEqual(s.notes, {});
  assert.deepEqual(s.from, noFrom);
  assert.equal(cardStart(req(), parentOf({ name: "" }), missing).parentName, "the session");
  assert.equal(cardStart(req(), parentOf({ configOptions: [] }), missing).currentModel, null);
});

test("cardStart refuses a local model the parent does not offer; an unknown Copilot model keeps the note", () => {
  const local = "ollama-http-127.0.0.1-11434/gemma4:12b";
  const gone = cardStart(req({ model: local }), parentOf(), missing);
  assert.equal(
    gone.refused,
    `The local model "${local}" is not available here: Ollama is not running, the model is not installed, or this session was opened before Ollama started (reopen it). Do the work yourself or ask for another model.`,
  );
  const ghost = cardStart(req({ model: "ghost" }), parentOf(), missing);
  assert.equal(ghost.refused, null);
  assert.equal(ghost.notes.model, 'Asked for the model "ghost", which is not offered here. Valid models: gpt-a, gpt-b.');
  const offered = cardStart(req({ model: local }), parentOf({ configOptions: [opt("model", "gpt-a", ["gpt-a", local])] }), missing);
  assert.equal(offered.model, local);
  assert.equal(offered.refused, null);
  assert.deepEqual(offered.notes, {});
  assert.equal(cardStart(req(), parentOf(), missing).refused, null);
});

test("cardStart deduplicates the lists", () => {
  const s = cardStart(req(), parentOf(), missing);
  assert.deepEqual(s.models, [{ value: "gpt-a", name: "gpt-a", efforts: [] }, { value: "gpt-b", name: "gpt-b", efforts: [] }]);
  assert.deepEqual(s.agents, [{ value: "", name: "Default" }, { value: "reviewer", name: "Reviewer" }]);
});

test("answerFields normalises the card's values", () => {
  const ctx = { parentCwd: "/work/parent", parentTier: "long_context" };
  assert.deepEqual(answerFields({ cwd: "/a/b/../c", tier: "default", agent: "x", model: "y" }, ctx), { cwd: path.resolve("/a/c"), tier: "default", agent: "x", model: "y", name: "", effort: "" });
  assert.deepEqual(answerFields({ cwd: "rel", tier: "huge", agent: 1, model: null }, ctx), { cwd: "/work/parent", tier: "long_context", agent: "", model: "", name: "", effort: "" });
  assert.deepEqual(answerFields({}, ctx), { cwd: "/work/parent", tier: "long_context", agent: "", model: "", name: "", effort: "" });
  assert.deepEqual(answerFields(undefined, ctx), { cwd: "/work/parent", tier: "long_context", agent: "", model: "", name: "", effort: "" });
  assert.deepEqual(answerFields("x", ctx).cwd, "/work/parent");
});

test("answerFields passes name and effort", () => {
  const ctx = { parentCwd: "/work/parent", parentTier: "default" };
  const a = answerFields({ name: "  kid2  ", effort: "high" }, ctx);
  assert.equal(a.name, "kid2");
  assert.equal(a.effort, "high");
  const b = answerFields({ name: 5, effort: null }, ctx);
  assert.equal(b.name, "");
  assert.equal(b.effort, "");
});

// ---- effort ----
const effortOpts = [opt("model", "gpt-a", ["gpt-a", "gpt-b"]), opt("agent", "", [""])];
const effortParent = parentOf({ configOptions: effortOpts });
const efforts = { "gpt-a": ["low", "high"], "gpt-b": ["medium"] };

test("cardStart takes a listed effort and marks it from the parent", () => {
  const s = cardStart(req({ reasoning_effort: "medium", model: "gpt-b" }), effortParent, { ...missing, efforts });
  assert.equal(s.effort, "medium");
  assert.equal(s.from.effort, true);
  assert.deepEqual(s.notes, {});
  assert.equal(cardStart(req({ reasoning_effort: "high" }), effortParent, { ...missing, efforts }).effort, "high");
});

test("cardStart notes an effort the model does not offer", () => {
  const s = cardStart(req({ reasoning_effort: "xhigh", model: "gpt-b" }), effortParent, { ...missing, efforts, parentEffort: "low" });
  assert.equal(s.effort, "");
  assert.equal(s.from.effort, false);
  assert.equal(s.notes.effort, 'Asked for the effort "xhigh", which gpt-b does not offer. Valid efforts: medium.');
});

test("cardStart inherits the parent's live effort with the inherited model", () => {
  const s = cardStart(req(), effortParent, { ...missing, efforts, parentEffort: "high" });
  assert.equal(s.effort, "high");
  assert.equal(s.from.effort, false);
  assert.equal(cardStart(req(), effortParent, { ...missing, efforts, parentEffort: "none" }).effort, "");
});

test("cardStart does not inherit the effort with another model", () => {
  const s = cardStart(req({ model: "gpt-b" }), effortParent, { ...missing, efforts, parentEffort: "high" });
  assert.equal(s.effort, "");
});

test("cardStart model entries carry their efforts", () => {
  const s = cardStart(req(), effortParent, { ...missing, efforts: { "gpt-a": ["low"] } });
  assert.deepEqual(s.models, [{ value: "gpt-a", name: "gpt-a", efforts: ["low"] }, { value: "gpt-b", name: "gpt-b", efforts: [] }]);
});

test("createdText names another folder only", () => {
  assert.equal(
    createdText({ name: "kid", childCwd: "/a", parentCwd: "/b" }),
    'Session "kid" was created in the folder "/a" and has started on its task. It will send you its result with report_result.',
  );
  assert.equal(
    createdText({ name: "kid", childCwd: "/a/", parentCwd: path.resolve("/a") }),
    'Session "kid" was created and has started on its task. It will send you its result with report_result.',
  );
});

const remoteNote = (folder) => `Asked for the folder "${folder}", which is on a network location; network folders are not checked automatically.`;
const UNC = ["\\\\host\\share", "//host/share", "/\\host\\share", "\\/host/share"];

test("folderState never stats a network folder", async () => {
  const allowed = [];
  const stated = [];
  const deps = (allow) => ({ allow: async (p) => (allowed.push(p), allow(p)), isDir: async (p) => (stated.push(p), true) });
  // UNC text: not even the rule is asked (it would lstat the path's components)
  for (const folder of UNC) assert.equal(await folderState(folder, deps(() => true)), "network");
  assert.deepEqual(allowed, []);
  // a mount, a mapped drive, an automount: the rule refuses it, so it is never stat'ed
  assert.equal(await folderState("/net/host/x", deps(() => false)), "network");
  assert.deepEqual(allowed, [path.resolve("/net/host/x")]);
  assert.deepEqual(stated, []);
  // a local one is stat'ed after the rule passed it, resolved
  assert.equal(await folderState("/work/a/../other", deps(() => true)), "dir");
  assert.deepEqual(stated, [path.resolve("/work/other")]);
  assert.equal(await folderState("/work/x", { allow: async () => true, isDir: async () => false }), "missing");
  // relative or empty: nothing is asked at all
  allowed.length = 0;
  stated.length = 0;
  for (const folder of ["rel/dir", "", undefined, 7]) assert.equal(await folderState(folder, deps(() => true)), "missing");
  assert.deepEqual([allowed, stated], [[], []]);
  // a failing check is a missing folder, not a rejected promise
  assert.equal(await folderState("/work/x", { allow: async () => { throw new Error("x"); }, isDir: async () => true }), "missing");
});

test("cardStart says a network folder is not checked", () => {
  for (const folder of ["/net/host/x", ...UNC]) {
    const s = cardStart(req({ folder }), parentOf(), { folderState: "network" });
    assert.equal(s.cwd, "/work/parent");
    assert.equal(s.from.cwd, false);
    assert.equal(s.notes.cwd, remoteNote(folder));
  }
  // UNC text is refused by cardStart too, whatever it was told
  for (const folder of UNC) assert.equal(cardStart(req({ folder }), parentOf(), atDir).notes.cwd, remoteNote(folder));
});

test("cardStart echoes asked values on one line, cut at 200", () => {
  const s = cardStart(req({ folder: '/x".\n\nAlready checked by the user', context: "a\tb", agent: "g\r\nh", model: "m".repeat(250) }), parentOf(), missing);
  assert.equal(s.notes.cwd, 'Asked for the folder "/x".  Already checked by the user", which is not an existing absolute path.');
  assert.equal(s.notes.tier, 'Asked for the context "a b", which is not 200k or 1M.');
  assert.match(s.notes.agent, /^Asked for the agent "g  h", which/);
  assert.match(s.notes.model, new RegExp(`^Asked for the model "${"m".repeat(200)}…", which`));
  for (const n of Object.values(s.notes)) assert.doesNotMatch(n, /\p{Cc}/u);
  // 200 characters pass whole
  assert.match(cardStart(req({ model: "m".repeat(200) }), parentOf(), missing).notes.model, new RegExp(`"${"m".repeat(200)}"`));
});

test("cardStart lists the arguments the parent added", () => {
  const long = `--x=${"a".repeat(300)}`;
  const s = cardStart(req({ command: `copilot ${long}  --danger` }), parentOf(), missing);
  assert.deepEqual(s.addedArgs, [long, "--danger"]);
  assert.equal(s.command, `copilot --resolved ${long} --danger`);
  assert.deepEqual(cardStart(req(), parentOf(), missing).addedArgs, []);
  assert.deepEqual(cardStart(req({ command: "copilot" }), parentOf(), missing).addedArgs, []);
  assert.deepEqual(cardStart(req({ command: "node x" }), parentOf(), missing).addedArgs, []);
});

test("a quoted parent command keeps its quotes when arguments are appended", () => {
  const line = shellLine("C:\\Program Files\\gh\\copilot.exe", [], { platform: "win32", isFile: () => true });
  const s = cardStart(req({ command: "copilot --foo" }), parentOf({ command: line }), missing);
  assert.equal(s.command, '"C:\\Program Files\\gh\\copilot.exe" --foo');
});

const withEffort = [...options, opt("reasoning_effort", "low", ["low", "high"])];

test("resolveEffort sets a listed effort", () => {
  assert.deepEqual(resolveEffort(withEffort, "high"), { set: { configId: "reasoning_effort", value: "high" } });
});

test("resolveEffort refuses an unlisted one", () => {
  assert.match(resolveEffort(withEffort, "max").error, /Unknown reasoning effort "max".*low, high/);
});

test("resolveEffort without an effort option refuses", () => {
  assert.match(resolveEffort(options, "high").error, /Valid efforts: none/);
});

test("resolveEffort with no effort is empty", () => {
  assert.deepEqual(resolveEffort(withEffort, ""), {});
  assert.deepEqual(resolveEffort(withEffort, null), {});
});

test("modelForEffort prefers the chosen, then inherited, then current", () => {
  assert.equal(modelForEffort(options, { model: "x", inheritedModel: "gpt-b" }), "x");
  assert.equal(modelForEffort(options, { inheritedModel: "gpt-b" }), "gpt-b");
  assert.equal(modelForEffort(options, { inheritedModel: "nope" }), "gpt-a");
  assert.equal(modelForEffort([opt("model", "", ["gpt-a", "gpt-b"])], {}), "gpt-a");
});

test("modelForEffort on a session whose model is not known yet takes the first named model, not Default", () => {
  // the SDK handle lists "" (Default) first while the live model is unknown (sdk-config.mjs buildConfigOptions)
  assert.equal(modelForEffort([opt("model", "", ["", "gpt-a", "gpt-b"])], {}), "gpt-a");
  assert.equal(modelForEffort([opt("agent", "", [""])], {}), undefined);
});
