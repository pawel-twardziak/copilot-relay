// Tests for electron/backend/acp-backend.mjs: the ACP backend against the scripted agent (fixtures/acp), started as the
// Copilot command the way the app starts Copilot (through the system shell, SCRIPTED_SCENARIO in the environment).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
// the ACP backend itself: backend/index.mjs gives the SDK backend since task 3.7
import { createAcpBackend as createBackend } from "../backend/acp-backend.mjs";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "acp");
const AGENT = `"${process.execPath}" "${path.join(FIXTURES, "scripted-agent.mjs")}"`;
const SCENARIOS = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "scenarios");
const SCENARIO = path.join(SCENARIOS, "backend-scenario.mjs");
const SETUP_TEXT = "setup deadline passed";

const tmp = mkdtempSync(path.join(os.tmpdir(), "acp-backend-"));
// the agents are killed and gone by then; the retries cover a handle Windows releases late
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const promptRoot = path.join(tmp, "prompts");
let dirs = 0;
const freshCwd = () => {
  const dir = path.join(tmp, `work-${++dirs}`);
  mkdirSync(dir);
  return dir;
};

const command = (line = AGENT) => ({ command: line, source: "settings" });
const baseEnv = { ...process.env };
delete baseEnv.COPILOT_RELAY_MANAGED; // the backend adds it (copilotEnv)
const backendWith = (env = {}, deps = {}) =>
  createBackend({ settingsCommand: () => command(), promptRoot, startTimeoutMs: 20_000, setupTimeoutText: SETUP_TEXT, env: { ...baseEnv, SCRIPTED_SCENARIO: SCENARIO, ...env }, ...deps });
const backend = backendWith();

let files = 0;
const freshFile = (name) => path.join(tmp, `${name}-${++files}.jsonl`);
/** The JSON lines of a file the scripted agent appends to ($SCRIPTED_LOG_FILE, $SCRIPTED_ARGV_FILE…); none yet: []. */
const linesOf = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
/** A backend whose agents record every message they read ($SCRIPTED_LOG_FILE); `received()` lists them in order. */
function logged(env = {}, deps = {}) {
  const log = freshFile("received");
  const b = backendWith({ SCRIPTED_LOG_FILE: log, ...env }, deps);
  b.received = () => linesOf(log).map((l) => l.message);
  b.log = () => linesOf(log);
  return b;
}
/** The answers the agent got to its permission requests, in order (the messages it read without a method). */
const permissionAnswers = (b) => b.received().filter((m) => !m.method).map((m) => m.result);

const exitOf = (handle) => (handle.exited ? Promise.resolve() : new Promise((r) => handle.once("exit", r)));
/** Kills the handle's agent when the test ends and waits until it is gone (a child left running keeps node --test). */
function cleanup(t, handle) {
  t.after(() => {
    const gone = exitOf(handle);
    handle.kill();
    return gone;
  });
  return handle;
}
/** Every event of the handle, in order, as [name, payload]. */
function record(handle) {
  const seen = [];
  for (const name of ["update", "permission", "tier", "notice", "exit"]) handle.on(name, (p) => seen.push([name, p]));
  return seen;
}
const updatesOf = (seen) => seen.filter(([n]) => n === "update").map(([, u]) => u);
const textOf = (seen) => updatesOf(seen).filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
const params = (cwd, extra = {}) => ({ cwd, command: command(), tier: "default", promptText: "", relay: () => null, ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (check()) return;
  throw new Error("timed out");
};

async function created(t, extra, b = backend) {
  const handle = cleanup(t, await b.createSession(params(freshCwd(), extra)));
  const seen = record(handle);
  await handle.start();
  return { handle, seen };
}

test("createSession: the session's id and options; updates sent before session/new answered are held until start()", async (t) => {
  const cwd = freshCwd();
  const handle = cleanup(t, await backend.createSession(params(cwd)));
  assert.equal(handle.sessionId, `scripted-${path.basename(cwd)}`);
  assert.deepEqual(handle.configOptions.map((o) => [o.id, o.currentValue]), [["model", "claude-sonnet-5.5"], ["context_size", "default"]]);
  assert.deepEqual(handle.capabilities, { images: false, liveContextTier: true, nativeHistory: false, modelConfirmation: false, commands: false });
  const seen = [];
  handle.on("update", (u) => seen.push(u));
  await sleep(200); // the early update has long arrived: nothing before start()
  assert.deepEqual(seen, []);
  await handle.start();
  assert.deepEqual(seen.map((u) => u.sessionUpdate), ["available_commands_update"]);
});

test("the start: the tier's flag on the command line, COPILOT_RELAY_MANAGED in the environment", async (t) => {
  const argvFile = freshFile("argv");
  const envFile = freshFile("env");
  const b = backendWith({ SCRIPTED_ARGV_FILE: argvFile, SCRIPTED_ENV_FILE: envFile });
  cleanup(t, await b.createSession(params(freshCwd(), { tier: "long_context" })));
  cleanup(t, await b.openSession(params(freshCwd(), { sessionId: "x", tier: "default" })));
  assert.deepEqual(linesOf(argvFile), [["--acp", "--stdio", "--context", "long_context"], ["--acp", "--stdio"]]);
  assert.equal(baseEnv.COPILOT_RELAY_MANAGED, undefined, "the backend was given an environment without it");
  assert.deepEqual(linesOf(envFile), [{ COPILOT_RELAY_MANAGED: "1" }, { COPILOT_RELAY_MANAGED: "1" }]);
});

test("the relay MCP server reaches session/new and session/load in ACP's shape; none without one", async (t) => {
  const relay = { name: "relay", url: "http://127.0.0.1:9/mcp?peer=app%3Ax", headers: { Authorization: "Bearer k", "X-Peer": "p" } };
  const expected = [{ type: "http", name: "relay", url: relay.url, headers: [{ name: "Authorization", value: "Bearer k" }, { name: "X-Peer", value: "p" }] }];
  const b = logged();
  const cwd = freshCwd();
  const first = cleanup(t, await b.createSession(params(cwd, { relay: () => relay })));
  await first.start();
  await first.close({ wait: true });
  const handle = cleanup(t, await b.openSession(params(cwd, { sessionId: first.sessionId, relay: () => relay })));
  await handle.start();
  cleanup(t, await b.createSession(params(freshCwd())));
  const opened = b.received().filter((m) => m.method === "session/new" || m.method === "session/load");
  assert.deepEqual(opened.map((m) => [m.method, m.params.mcpServers]), [["session/new", expected], ["session/load", expected], ["session/new", []]]);
});

test("a permission request that arrives before start() is held until start(), after the updates before it", async (t) => {
  const b = logged();
  const handle = cleanup(t, await b.createSession(params(freshCwd())));
  const seen = record(handle);
  const turn = handle.prompt([{ type: "text", text: "perm" }]); // a turn before start(): the agent asks at once
  await waitFor(() => b.log().some((l) => l.message.method === "session/prompt")); // the agent has the prompt
  await sleep(300); // and time to send its tool call and its request
  assert.deepEqual(seen, [], "nothing before start()");
  await handle.start();
  assert.deepEqual(seen.map(([n, p]) => (n === "update" ? p.sessionUpdate : n)), ["available_commands_update", "tool_call", "permission"]);
  handle.answerPermission(seen[2][1].reqId, "allow");
  assert.equal(await turn, "end_turn");
});

test("createSession: a caller's deadline that passed ends the start with the caller's text", async () => {
  await assert.rejects(backend.createSession(params(freshCwd(), { deadline: Date.now() - 1 })), (e) => e.startFailure === true && e.message.includes(SETUP_TEXT));
});

test("a start that fails explains the command and the remedy", async () => {
  const failing = createBackend({ settingsCommand: () => command("echo hi"), promptRoot, startTimeoutMs: 20_000, setupTimeoutText: SETUP_TEXT, env: process.env });
  await assert.rejects(failing.createSession(params(freshCwd(), { command: command("echo hi") })), (e) => {
    assert.equal(e.startFailure, true);
    assert.match(e.message, /^Could not start "echo hi": copilot exited \(0\)/);
    return true;
  });
});

test("a prompt with its own instructions folder: the folder goes when the process exits", async (t) => {
  const { handle } = await created(t, { promptText: "Be brief." });
  const run = path.join(promptRoot, "run");
  assert.equal(readdirSync(run).length, 1);
  assert.ok(backend.waitForExits(3500), "a process with a prompt folder is running");
  const gone = exitOf(handle);
  handle.kill();
  await gone;
  assert.equal(backend.waitForExits(3500), null);
  assert.deepEqual(readdirSync(run), []);
});

test("prompt: the updates stream as events and it resolves with the stop reason", async (t) => {
  const { handle, seen } = await created(t);
  assert.equal(await handle.prompt([{ type: "text", text: "hello" }]), "end_turn");
  assert.equal(textOf(seen), "Answer to hello.");
});

test("a permission request is an event with a reqId; the answer goes back through the handle", async (t) => {
  const { handle, seen } = await created(t);
  const asked = new Promise((r) => handle.once("permission", r));
  const turn = handle.prompt([{ type: "text", text: "perm" }]);
  const { reqId, toolCall, options } = await asked;
  assert.match(reqId, /^p\d+$/);
  assert.equal(toolCall.title, "rm x");
  assert.deepEqual(options.map((o) => o.kind), ["allow_once", "reject_once"]);
  assert.equal(handle.pendingPermissions, 1);
  assert.equal(handle.busy, false, "ACP never reports a turn the app did not start");
  assert.equal(handle.answerPermission(reqId, "allow"), true);
  assert.equal(handle.answerPermission(reqId, "allow"), false, "a request is answered once");
  assert.equal(handle.pendingPermissions, 0);
  assert.equal(await turn, "end_turn");
  assert.ok(updatesOf(seen).some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));
});

test("answerPermission: null answers cancelled, any other id is selected as it is (also an empty one)", async (t) => {
  const b = logged();
  const { handle } = await created(t, {}, b);
  for (const optionId of ["", null]) {
    const asked = new Promise((r) => handle.once("permission", r));
    const turn = handle.prompt([{ type: "text", text: "perm" }]);
    assert.equal(handle.answerPermission((await asked).reqId, optionId), true);
    assert.equal(await turn, "end_turn");
  }
  assert.deepEqual(permissionAnswers(b), [{ outcome: { outcome: "selected", optionId: "" } }, { outcome: { outcome: "cancelled" } }]);
});

test("cancel answers an open permission request as cancelled, then sends session/cancel; the turn ends cancelled", async (t) => {
  const b = logged();
  const { handle } = await created(t, {}, b);
  const asked = new Promise((r) => handle.once("permission", r));
  const turn = handle.prompt([{ type: "text", text: "perm wait" }]); // after the answer the turn waits: only the cancel ends it
  const { reqId } = await asked;
  handle.cancel();
  assert.equal(handle.pendingPermissions, 0);
  assert.equal(handle.answerPermission(reqId, "allow"), false, "the request was settled by the cancel");
  assert.equal(await turn, "cancelled");
  // as the agent read them: the request's answer before the cancel (as main did it)
  const tail = () => b.received().filter((m) => !m.method || m.method === "session/cancel");
  await waitFor(() => tail().length >= 2);
  assert.deepEqual(tail().map((m) => m.method ?? m.result), [{ outcome: { outcome: "cancelled" } }, "session/cancel"]);
});

test("cancel during a running turn ends it at once", async (t) => {
  const { handle } = await created(t);
  const turn = handle.prompt([{ type: "text", text: "wait" }]);
  await sleep(200);
  const started = Date.now();
  handle.cancel();
  assert.equal(await turn, "cancelled");
  assert.ok(Date.now() - started < 2000);
});

test("openSession: start() replays the history and resolves after it with the load's options", async (t) => {
  const cwd = freshCwd();
  const first = cleanup(t, await backend.createSession(params(cwd)));
  await first.start();
  await first.prompt([{ type: "text", text: "hello" }]);
  await first.close({ wait: true });
  assert.equal(first.exited, true);

  const handle = cleanup(t, await backend.openSession(params(cwd, { sessionId: first.sessionId })));
  const seen = record(handle);
  await sleep(100);
  assert.deepEqual(seen, [], "nothing before start()");
  const res = await handle.start();
  const replay = updatesOf(seen);
  assert.deepEqual(replay[0], { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } });
  assert.equal(textOf(seen), "Answer to hello.");
  assert.deepEqual(res.configOptions.map((o) => o.id), ["model", "context_size"]);
  assert.equal(handle.configOptions, res.configOptions);
  await sleep(100);
  assert.equal(updatesOf(seen).length, replay.length, "no update after start() resolved");
});

test("openSession: a context option the replay changes is no tier event (a load's steps are not Copilot's change)", async (t) => {
  const cwd = freshCwd();
  const first = cleanup(t, await backend.createSession(params(cwd)));
  await first.start();
  await first.prompt([{ type: "text", text: "tier" }]);
  await first.prompt([{ type: "text", text: "tier back" }]);
  await first.close({ wait: true });

  const handle = cleanup(t, await backend.openSession(params(cwd, { sessionId: first.sessionId })));
  const seen = record(handle);
  await handle.start();
  const replayed = updatesOf(seen).filter((u) => u.sessionUpdate === "config_option_update");
  assert.deepEqual(replayed.map((u) => u.configOptions.find((o) => o.id === "context_size").currentValue), ["long_context", "default"]);
  assert.deepEqual(seen.filter(([n]) => n === "tier"), []);
  // after the load a change by Copilot is one again
  await handle.prompt([{ type: "text", text: "tier" }]);
  assert.deepEqual(seen.filter(([n]) => n === "tier").map(([, p]) => p), [{ tier: "long_context" }]);
});

test("openSession: a load that fails rejects start() after the replay", async (t) => {
  const cwd = freshCwd();
  const first = cleanup(t, await backend.createSession(params(cwd)));
  await first.start();
  await first.prompt([{ type: "text", text: "hello" }]);
  await first.close({ wait: true });

  const failing = backendWith({ SCRIPTED_SCENARIO: path.join(SCENARIOS, "failing-load-scenario.mjs") });
  const handle = cleanup(t, await failing.openSession(params(cwd, { sessionId: first.sessionId })));
  const seen = record(handle);
  await assert.rejects(handle.start(), /scripted load failure/);
  assert.ok(updatesOf(seen).length > 0, "the replay came before the failure");
});

test("exit: a killed agent ends with an exit event", async (t) => {
  const { handle, seen } = await created(t);
  const gone = exitOf(handle);
  handle.kill();
  await gone;
  assert.equal(handle.exited, true);
  const exit = seen.find(([n]) => n === "exit")?.[1];
  assert.ok(exit && "code" in exit && "signal" in exit && typeof exit.stderr === "string");
  await assert.rejects(handle.prompt([{ type: "text", text: "late" }]), /copilot is not running/);
});

test("setConfigOption answers the options and keeps them on the handle", async (t) => {
  const { handle, seen } = await created(t);
  const options = await handle.setConfigOption("model", "gpt-5.5");
  assert.equal(options.find((o) => o.id === "model").currentValue, "gpt-5.5");
  assert.equal(handle.configOptions, options);
  assert.ok(!seen.some(([n]) => n === "tier"));
});

test("setConfigOption: an answer that moves Copilot's own context option is a tier event", async (t) => {
  const { handle, seen } = await created(t);
  // Copilot's update moves the handle's options to long_context; the agent's own stay at default, so the set's answer
  // brings the context option back to default, as Copilot does when a model switch resets it
  await handle.prompt([{ type: "text", text: "tier" }]);
  seen.length = 0;
  const options = await handle.setConfigOption("model", "claude-sonnet-5.5");
  assert.equal(options.find((o) => o.id === "context_size").currentValue, "default");
  assert.deepEqual(seen, [["tier", { tier: "default" }]]);
});

test("Copilot's own context option: a change by Copilot is a tier event before the update; setContextTier switches live", async (t) => {
  const { handle, seen } = await created(t);
  assert.equal(handle.liveTier, "default");
  await handle.prompt([{ type: "text", text: "tier" }]);
  const events = seen.filter(([n, p]) => n === "tier" || p?.sessionUpdate === "config_option_update").map(([n]) => n);
  assert.deepEqual(events, ["tier", "update"]);
  assert.deepEqual(seen.find(([n]) => n === "tier")[1], { tier: "long_context" });
  assert.equal(handle.liveTier, "long_context");

  assert.equal(handle.canSetContextTier("default"), true);
  const res = await handle.setContextTier("default");
  assert.equal(res.configOptions.find((o) => o.id === "context_size").currentValue, "default");
  assert.equal(handle.liveTier, "default");
  assert.deepEqual(await handle.setPrompt("other"), { reopen: true });
});

test("setContextTier: an answer after the deadline is refused, and followed when it comes", async (t) => {
  const slow = path.join(tmp, "slow-set-scenario.mjs");
  writeFileSync(slow, `import s from ${JSON.stringify(pathToFileURL(SCENARIO).href)};\nexport default { ...s, setDelay: 500 };\n`);
  const b = backendWith({ SCRIPTED_SCENARIO: slow }, { liveTierTimeoutMs: 50 });
  const { handle, seen } = await created(t, {}, b);
  const res = await handle.setContextTier("long_context");
  assert.match(res.refused, /did not answer in time/);
  assert.deepEqual(seen.filter(([n]) => n === "tier" || n === "update").map(([n]) => n), ["update"], "only start()'s early update so far");
  await waitFor(() => seen.some(([n, p]) => n === "update" && p.sessionUpdate === "config_option_update"));
  const late = seen.filter(([n, p]) => n === "tier" || p?.sessionUpdate === "config_option_update");
  assert.deepEqual(late.map(([n]) => n), ["tier", "update"]);
  assert.deepEqual(late[0][1], { tier: "long_context" });
  assert.equal(late[1][1].configOptions.find((o) => o.id === "context_size").currentValue, "long_context");
  assert.equal(handle.liveTier, "long_context");
});

test("setContextTier without Copilot's own context option answers reopen", async (t) => {
  const plain = backendWith({ SCRIPTED_SCENARIO: path.join(SCENARIOS, "permission-wait-scenario.mjs") });
  const handle = cleanup(t, await plain.createSession(params(freshCwd())));
  await handle.start();
  assert.equal(handle.canSetContextTier("long_context"), false);
  assert.equal(handle.capabilities.liveContextTier, false);
  assert.deepEqual(await handle.setContextTier("long_context"), { reopen: true });
});

test("rename: Copilot's reply line is swallowed, the new title comes through", async (t) => {
  const { handle, seen } = await created(t);
  assert.equal(await handle.rename("New name"), "New name");
  const kinds = updatesOf(seen).map((u) => u.sessionUpdate);
  assert.ok(!kinds.includes("agent_message_chunk"), "the reply line reached the window");
  assert.deepEqual(updatesOf(seen).find((u) => u.sessionUpdate === "session_info_update"), { sessionUpdate: "session_info_update", title: "New name" });
  // the next turn's text is not swallowed
  await handle.prompt([{ type: "text", text: "hello" }]);
  assert.equal(textOf(seen), "Answer to hello.");
});

test("compact sends /compact with the instructions and reads Copilot's confirmation", async (t) => {
  const { handle, seen } = await created(t);
  const res = await handle.compact("Keep the last answer.");
  assert.equal(res.success, true);
  assert.match(res.text, /^Compacted/);
  assert.match(textOf(seen), /^Compacted/, "the reply is still an update (main keeps a keeper turn out of the window)");
  // a reply without "Compacted": Copilot did not compact
  assert.deepEqual(await handle.compact("nothing"), { success: false, text: "Nothing to compact yet." });
});

test("listSessions lists through a lister process of its own; settingsChanged stops it", { timeout: 20_000 }, async () => {
  const b = logged();
  const pages = [];
  const res = await b.listSessions({ onPage: (list) => pages.push(list) });
  assert.deepEqual(res, { sessions: [], complete: true });
  assert.deepEqual(pages, [[]]);
  await b.listSessions({ onPage: () => {} });
  const listers = () => [...new Set(b.log().filter((l) => l.message.method === "session/list").map((l) => l.pid))];
  assert.equal(listers().length, 1, "both lists went through one lister");
  const [pid] = listers();
  const alive = (p) => {
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  b.settingsChanged();
  try {
    await waitFor(() => !alive(pid)); // fails (rather than hangs) when it was not stopped
    await b.listSessions({ onPage: () => {} }); // a new lister, for the new settings
    assert.equal(listers().length, 2);
    await b.stopAll();
    await waitFor(() => !alive(listers()[1])); // stopAll stops the lister
  } finally {
    for (const p of listers()) if (alive(p)) process.kill(p); // a lister left running would keep node --test from exiting
    await b.stopAll();
  }
});

test("close sends session/close and ends the process; close({ wait }) waits until it is gone", async (t) => {
  const b = logged();
  const { handle } = await created(t, {}, b);
  const gone = exitOf(handle);
  await handle.close();
  await gone;
  assert.equal(handle.exited, true);
  assert.equal(b.lingering(handle.sessionId), false);
  assert.deepEqual(b.received().filter((m) => m.method === "session/close").map((m) => m.params), [{ sessionId: handle.sessionId }]);
  const second = (await created(t)).handle;
  await second.close({ wait: true });
  assert.equal(second.exited, true);
});

test("needsLogin: ACP's auth_required, or Copilot's own instruction to log in", () => {
  assert.equal(backend.needsLogin(Object.assign(new Error("x"), { code: -32000 })), true);
  assert.equal(backend.needsLogin(new Error("Please run copilot login first")), true);
  assert.equal(backend.needsLogin(Object.assign(new Error("not found"), { code: -32002 })), false);
});

test("purgeDeleted removes what failed deletes left in session-state", async () => {
  const home = path.join(tmp, "copilot-home");
  const left = path.join(home, "session-state", `.deleted-${"0".repeat(8)}-0000-0000-0000-000000000000-${"1".repeat(8)}-1111-1111-1111-111111111111`);
  mkdirSync(left, { recursive: true });
  const before = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = home;
  try {
    assert.equal(await backend.purgeDeleted(), 1);
    assert.equal(existsSync(left), false);
  } finally {
    if (before === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = before;
  }
});
