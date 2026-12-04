// Tests for backend/sdk-backend.mjs on the double (fixtures/sdk/scripted-sdk.mjs and scripted-runtime.mjs, through the
// real createCopilotRuntime): Copilot's slash commands and their list (task 3.9a, design 4.3) and the keeper's
// compaction (task 3.15, design 4.4). The helpers are in sdk-backend-helper.mjs; main's part (which text runs as a
// command) is in sdk-commands.test.mjs and, read from main's text, in main-sdk-backend.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { created, fresh, record, scenarioFile, setup as setupWith, sleep, spyRpc, textOf, until } from "./sdk-backend-helper.mjs";

// The prompts by their text (the n-th send of a session plays prompts(text, n)):
//   "wait"         a chunk, a long pause, a chunk (for Stop and close during a turn)
//   "new skill"    the session's skills change: a second skill (commands.changed)
//   "same skills"  session.skills_loaded with the skills as they were
//   anything else  "Answer to <text>." in two chunks
// The session starts with one skill (probe-greet); commandResults are the scenario's own built-ins.
const SCENARIO_SOURCE = `{
  early: [{ sessionUpdate: "available_commands_update", availableCommands: [{ name: "probe-greet", description: "Greets", input: { hint: "name" } }] }],
  commandResults: {
    greet: (input) => ({ kind: "agent-prompt", prompt: "Greet " + input + " warmly.", displayPrompt: "/greet " + input, mode: "plan", notice: "Greeting now." }),
    stats: { kind: "text", text: "\\u001b[1mTokens\\u001b[0m: 12" },
    model: { kind: "completed" },
    note: { kind: "add-timeline-entry", entry: { type: "info", text: "Saved." } },
    picker: { kind: "select-subcommand", subcommands: [] },
  },
  prompts: (text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
    const skills = (...names) => ({ u: { sessionUpdate: "available_commands_update", availableCommands: names.map((name) => ({ name, description: name })) } });
    if (text === "wait") return [chunk("Working"), { wait: 10000 }, chunk(" done."), { end: "end_turn" }];
    if (text === "new skill") return [skills("probe-greet", "probe-bye"), chunk("ok"), { end: "end_turn" }];
    if (text === "same skills") return [{ e: { type: "session.skills_loaded", data: {} } }, chunk("ok"), { end: "end_turn" }];
    return [chunk("Answer to "), chunk(text + "."), { end: "end_turn" }];
  },
}`;
const SCENARIO = scenarioFile(SCENARIO_SOURCE);

const setup = (t, o = {}) => setupWith(t, { scenario: SCENARIO, ...o });
const lists = (rec) => rec.updates().filter((u) => u.sessionUpdate === "available_commands_update");
const names = (update) => update.availableCommands.map((c) => c.name);

// ---- the list ----------------------------------------------------------------------------------------------------

test("the command list: once after a create, on the commands signal when it changed, once after a replay", async (t) => {
  const s = await setup(t);
  const calls = [];
  s.w.session.rpc = spyRpc(calls);
  const cwd = fresh();
  const { handle, rec } = await created(t, s, { cwd });
  assert.equal(handle.capabilities.commands, true);
  // read with the built-ins and the skills (design 3.4); the early commands.changed and the start's own read coalesce
  assert.ok(calls.some(([at, p]) => at === "commands.list" && p.includeBuiltins === true && p.includeSkills === true));
  assert.equal(lists(rec).length, 1, "one list after the create");
  assert.deepEqual(lists(rec)[0].availableCommands.find((c) => c.name === "probe-greet"), { name: "probe-greet", description: "Greets", input: { hint: "name" } });
  assert.deepEqual(names(lists(rec)[0]), ["compact", "usage", "greet", "stats", "model", "note", "picker", "probe-greet"]);

  // commands.changed: read again, and sent because it changed
  assert.equal(await handle.prompt([{ type: "text", text: "new skill" }]), "end_turn");
  await until(() => lists(rec).length === 2, 5000, "the changed list");
  assert.deepEqual(names(lists(rec)[1]).slice(-2), ["probe-greet", "probe-bye"]);
  // session.skills_loaded with nothing changed: read, not sent again
  const reads = calls.filter(([at]) => at === "commands.list").length;
  assert.equal(await handle.prompt([{ type: "text", text: "same skills" }]), "end_turn");
  await until(() => calls.filter(([at]) => at === "commands.list").length > reads, 5000, "the read on skills_loaded");
  await sleep(50);
  assert.equal(lists(rec).length, 2);
  await handle.close();

  // after a replay: the list once, after the history and the title, before start() resolves
  const opened = await s.backend.openSession(s.params({ cwd, sessionId: handle.sessionId }));
  const rec2 = record(opened);
  await opened.start();
  const kinds = rec2.updates().map((u) => u.sessionUpdate);
  assert.equal(kinds.at(-1), "available_commands_update");
  assert.equal(kinds.filter((k) => k === "available_commands_update").length, 1);
  assert.ok(kinds.indexOf("session_info_update") < kinds.indexOf("available_commands_update"));
  assert.deepEqual(names(lists(rec2)[0]).slice(-2), ["probe-greet", "probe-bye"]);
});

test("a command list that cannot be read: no list is sent, start() is not held, the session works", async (t) => {
  const s = await setup(t, { configReadMs: 200 });
  const warn = t.mock.method(console, "warn", () => {});
  s.w.session.rpc = spyRpc([], { "commands.list": () => Promise.reject(new Error("Request session.commands.list failed with message: nope")) });
  const { handle, rec } = await created(t, s);
  assert.equal(lists(rec).length, 0);
  assert.ok(warn.mock.calls.some((c) => /commands\.list: .*nope/.test(c.arguments[0])));
  s.w.session.rpc = spyRpc([], { "commands.list": () => new Promise(() => {}) });
  const t0 = Date.now();
  const other = await created(t, s);
  assert.ok(Date.now() - t0 < 3000, "a list that never answers does not hold start()");
  assert.equal(lists(other.rec).length, 0);
  assert.equal(await handle.prompt([{ type: "text", text: "hi" }]), "end_turn");
});

// ---- command() --------------------------------------------------------------------------------------------------

test("a skill: commands.invoke, then its prompt sent like a prompt with the typed text stored; the turn's result is the command's", async (t) => {
  const s = await setup(t);
  const calls = [];
  const sent = [];
  s.w.session.rpc = spyRpc(calls);
  s.w.session.send = (target) => (o) => (sent.push(o), target.send(o));
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.command("probe-greet", "you"), "end_turn");
  assert.deepEqual(calls.filter(([at]) => at === "commands.invoke"), [["commands.invoke", { name: "probe-greet", input: "you" }]]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].prompt, "/probe-greet you");
  assert.equal(sent[0].displayPrompt, "/probe-greet you");
  assert.match(sent[0].clientTurnId, /^[0-9a-f-]{36}$/, "through the send chain, with its own clientTurnId");
  assert.equal(textOf(rec.updates()), "Answer to /probe-greet you.");
  assert.equal(handle.busy, false, "the prompt's own turn: not another client's");
});

test("a command's agent-prompt: its notice first, its mode as agentMode, the displayPrompt as the stored message", async (t) => {
  const s = await setup(t);
  const sent = [];
  s.w.session.send = (target) => (o) => (sent.push(o), target.send(o));
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.command("greet", "you"), "end_turn");
  assert.deepEqual({ prompt: sent[0].prompt, displayPrompt: sent[0].displayPrompt, agentMode: sent[0].agentMode }, { prompt: "Greet you warmly.", displayPrompt: "/greet you", agentMode: "plan" });
  const message = s.w.raw.find((e) => e.type === "user.message");
  assert.equal(message.data.content, "/greet you", "the runtime stores the text the user typed");
  assert.equal(s.w.raw.find((e) => e.type === "assistant.turn_start").data.agentMode, "plan");
  const at = (pred) => rec.seen.findIndex(([k, p]) => pred(k, p));
  const notice = at((k, p) => k === "notice" && p.text === "Greeting now.");
  assert.ok(notice >= 0);
  assert.ok(notice < at((k, p) => k === "update" && p.sessionUpdate === "user_message_chunk"), "the notice before the prompt");
  assert.equal(textOf(rec.updates()), "Answer to Greet you warmly..");
});

test("a command whose result is shown: text (without terminal codes), a timeline entry, completed, a dialog; no prompt is sent", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const shown = (n) => rec.seen.slice(n);
  for (const [name, expected] of [
    ["stats", ["update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tokens: 12" } }]],
    ["note", ["update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saved." } }]],
    ["model", ["notice", { text: "/model: done." }]],
    ["picker", ["notice", { text: "/picker needs Copilot's own terminal interface." }]],
  ]) {
    const n = rec.seen.length;
    assert.equal(await handle.command(name, ""), "end_turn", name);
    assert.deepEqual(shown(n), [expected], name);
  }
  // the double's own /usage and /compact answer text
  assert.equal(await handle.command("usage"), "end_turn");
  assert.match(textOf(rec.updates()), /Scripted runtime: no usage to show\./);
  assert.equal(s.w.raw.filter((e) => e.type === "user.message").length, 0, "no message is stored for them");
  assert.equal(handle.busy, false);
});

test("an unknown command rejects with the runtime's words; the session goes on", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  await assert.rejects(handle.command("nope", "x"), /Unknown slash command: \/nope/);
  assert.equal(s.leases.some((l) => l.released), false, "an answer of the runtime is no lost connection");
  assert.equal(await handle.prompt([{ type: "text", text: "hi" }]), "end_turn");
});

test("a Stop while a command is invoked: its prompt is not sent, the command is cancelled", async (t) => {
  const s = await setup(t);
  const calls = [];
  let release;
  const held = new Promise((r) => (release = r));
  s.w.session.rpc = spyRpc(calls, { "commands.invoke": (p, original) => held.then(() => original(p)) });
  const { handle } = await created(t, s);
  const p = handle.command("probe-greet", "you");
  await until(() => calls.some(([at]) => at === "commands.invoke"), 5000, "the invoke");
  await handle.cancel();
  release();
  assert.equal(await p, "cancelled");
  await sleep(100);
  assert.equal(s.w.raw.filter((e) => e.type === "user.message").length, 0, "nothing was sent");
  // the next command runs as usual
  assert.equal(await handle.command("probe-greet", "again"), "end_turn");
});

test("close while a command is invoked: it rejects with the close; a closed handle runs none", async (t) => {
  const s = await setup(t);
  s.w.session.rpc = spyRpc([], { "commands.invoke": () => new Promise(() => {}) });
  const { handle } = await created(t, s);
  const p = assert.rejects(handle.command("stats"), /The session was closed/);
  await sleep(50);
  await handle.close();
  await p;
  await assert.rejects(handle.command("stats"), /closed/);
});

// ---- compact() ----------------------------------------------------------------------------------------------------

test("compact: history.compact with the keeper's instructions; its success is the answer, also with nothing removed", async (t) => {
  const s = await setup(t);
  const calls = [];
  let answer = null;
  s.w.session.rpc = spyRpc(calls, { "history.compact": (p, original) => (answer ? answer : original(p)) });
  const { handle, rec } = await created(t, s);
  const n = rec.seen.length;
  // the double answers success with tokensRemoved 0 and messagesRemoved 0, as the runtime did [run]
  assert.deepEqual(await handle.compact("Keep the last exchange."), { success: true, text: "Compacted conversation history." });
  assert.deepEqual(calls.filter(([at]) => at === "history.compact"), [["history.compact", { customInstructions: "Keep the last exchange." }]]);
  assert.ok(s.w.raw.some((e) => e.type === "session.compaction_complete"));
  assert.deepEqual(rec.seen.slice(n), [], "the compaction shows nothing in the window");
  answer = { success: true, tokensRemoved: 900, messagesRemoved: 4 };
  assert.deepEqual(await handle.compact(""), { success: true, text: "Compacted conversation history and removed 4 messages." });
  assert.deepEqual(calls.filter(([at]) => at === "history.compact").at(-1), ["history.compact", {}], "no instructions: none sent");
  answer = { success: false, tokensRemoved: 0, messagesRemoved: 0 };
  assert.deepEqual(await handle.compact("i"), { success: false, text: "" });
  assert.equal(handle.busy, false);
  assert.equal(await handle.prompt([{ type: "text", text: "hi" }]), "end_turn");
});

test("compact: a failed call rejects with the runtime's words; a close ends the wait; a closed handle compacts nothing", async (t) => {
  const s = await setup(t);
  let impl = () => Promise.reject(new Error("Request session.history.compact failed with message: Nothing to compact"));
  s.w.session.rpc = spyRpc([], { "history.compact": (...a) => impl(...a) });
  const { handle } = await created(t, s);
  await assert.rejects(handle.compact("i"), /Nothing to compact/);
  assert.equal(s.leases.some((l) => l.released), false, "an answer of the runtime is no lost connection");
  impl = () => new Promise(() => {});
  const p = assert.rejects(handle.compact("i"), /The session was closed/);
  await sleep(50);
  await handle.close();
  await p;
  await assert.rejects(handle.compact("i"), /closed/);
});

// ---- built-ins the app does not run (final review 2026-12-04) ----------------------------------------------------

test("the built-ins that act on the whole shared runtime or send prompts on a schedule are not offered, and refused when typed", async (t) => {
  const refusedNames = ["every", "after", "autopilot", "allow-all", "permissions", "reset-allowed-tools", "plugin", "mcp"];
  // a skill named like a refused built-in's alias (goal: autopilot) is a skill: offered, and it runs
  const scenario = scenarioFile(`{
    early: [{ sessionUpdate: "available_commands_update", availableCommands: [{ name: "goal", description: "A skill" }] }],
    commandResults: { ${[...refusedNames, "context"].map((n) => `${JSON.stringify(n)}: { kind: "completed", message: "ran ${n}" }`).join(", ")} },
    prompts: () => [{ end: "end_turn" }],
  }`);
  const s = await setupWith(t, { scenario });
  const calls = [];
  s.w.session.rpc = spyRpc(calls);
  const { handle, rec } = await created(t, s);
  const offered = names(lists(rec).at(-1));
  assert.ok(offered.includes("context"), "the others stay");
  for (const name of refusedNames) assert.equal(offered.includes(name), false, `/${name} is not offered`);
  assert.ok(offered.includes("goal"), "a skill named like an alias stays");
  for (const name of ["allow-all", "autopilot", "permissions", "reset-allowed-tools", "plugin", "mcp"]) {
    await assert.rejects(handle.command(name), { message: `/${name} is not available in the app: it changes the whole Copilot process, which other sessions share.` });
  }
  for (const name of ["every", "after"]) {
    await assert.rejects(handle.command(name, "5m check"), { message: `/${name} is not available in the app: it sends prompts on a schedule, which the app cannot show or stop.` });
  }
  assert.equal(calls.filter(([at]) => at === "commands.invoke").length, 0, "never invoked");
  assert.equal(await handle.command("context"), "end_turn");
  assert.equal(calls.filter(([at]) => at === "commands.invoke").length, 1);
  assert.equal(await handle.command("goal"), "end_turn", "the skill runs");
  assert.deepEqual(calls.filter(([at]) => at === "commands.invoke").at(-1)[1], { name: "goal" });
});
