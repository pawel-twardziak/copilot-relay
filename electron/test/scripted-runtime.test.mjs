// Tests for the scripted Copilot runtime and the fake SDK the UI checks and the SDK backend's tests run against
// (electron/test/fixtures/sdk/scripted-runtime.mjs, scripted-sdk.mjs). The runtime runs as a real child process; the
// last tests start it through createCopilotRuntime as the app does.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCopilotRuntime, loadCopilotSdk } from "../copilot-runtime.mjs";
import { CopilotClient, RuntimeConnection } from "./fixtures/sdk/scripted-sdk.mjs";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk");
const RUNTIME = path.join(FIXTURES, "scripted-runtime.mjs");
const SDK = path.join(FIXTURES, "scripted-sdk.mjs");
const TOKEN = "test-token";
const HEADLESS = ["--headless", "--no-auto-update", "--port", "0"];
const posixOnly = { skip: process.platform === "win32" && "POSIX process groups and signals" };

const tmp = mkdtempSync(path.join(os.tmpdir(), "scripted-runtime-"));
// the children are killed and gone by then (start: t.after); the retries cover a handle Windows releases late
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
let dirs = 0;
const freshDir = (name = "work") => {
  const dir = path.join(tmp, `${name}-${++dirs}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid, ms = 5000) {
  const until = Date.now() + ms;
  while (alive(pid) && Date.now() < until) await sleep(50);
  return !alive(pid);
}

/** A scenario file: `body` is the module's default export as source text, or an object written as JSON. */
function scenarioFile(body) {
  const file = path.join(tmp, `scenario-${++dirs}.mjs`);
  writeFileSync(file, `export default ${typeof body === "string" ? body : JSON.stringify(body)};\n`);
  return file;
}

const text = (messageId, t) => ({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: t } });
const call = { sessionUpdate: "tool_call", toolCallId: "t1", title: "rm x", kind: "execute", status: "pending" };
const done = { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" };
const PROMPTS = [
  [{ u: text("m1", "one") }, { u: text("m1", " two") }, { end: "end_turn" }, { wait: 20 }, { u: text("m2", "after the answer") }],
  [{ u: call }, { perm: { toolCallId: "t1", title: "rm x", kind: "execute", status: "pending" } }, { u: done }, { end: "end_turn" }],
];
const SCENARIO = scenarioFile({ prompts: PROMPTS });

/** The runtime as the app starts it (with the headless flags), with a fresh COPILOT_HOME unless one is given. The
 *  test t kills it when it ends and waits for its exit; its clients are stopped. */
async function startRuntime(t, { scenario = SCENARIO, env = {}, args = [], home = freshDir("home") } = {}) {
  const proc = spawn(process.execPath, [RUNTIME, ...args, ...HEADLESS], {
    env: { ...process.env, COPILOT_CONNECTION_TOKEN: TOKEN, COPILOT_HOME: home, ...(scenario ? { SCRIPTED_SCENARIO: scenario } : {}), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (b) => (stderr += b));
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((c) => c.forceStop()));
    proc.kill();
    await exited;
  });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    proc.stdout.on("data", (b) => {
      out += b;
      const m = /listening on port (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    proc.once("exit", (code) => reject(new Error(`the runtime exited (${code}): ${stderr}`)));
  });
  const client = (token = TOKEN) => {
    const c = new CopilotClient({ mode: "coding-agent", runtime: RuntimeConnection.forTcp("127.0.0.1", port, { connectionToken: token }) });
    clients.push(c);
    return c;
  };
  const connect = async (token) => {
    const c = client(token);
    await c.start();
    return c;
  };
  const stop = async () => {
    proc.kill();
    await exited;
  };
  return { proc, port, home, client, connect, stop, stderr: () => stderr };
}

/** Events as a session's handler sees them, with a wait for one that matches. */
function recorder() {
  const events = [];
  const waiters = new Set();
  const onEvent = (e) => {
    events.push(e);
    for (const w of [...waiters]) w();
  };
  const waitFor = (pred, from = 0, ms = 5000) =>
    new Promise((resolve, reject) => {
      const check = () => {
        const i = events.findIndex((e, k) => k >= from && pred(e));
        if (i < 0) return;
        waiters.delete(check);
        clearTimeout(timer);
        resolve(i);
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`timed out; seen: ${events.slice(from).map((e) => e.type).join(", ")}`));
      }, ms);
      waiters.add(check);
      check();
    });
  // the runtime's queue bookkeeping, which nobody reads
  const types = (from = 0, to = events.length) => events.slice(from, to).map((e) => e.type).filter((t) => t !== "pending_messages.modified");
  return { events, onEvent, waitFor, types };
}

const noResult = () => ({ kind: "no-result" });
async function newSession(client, cwd, more = {}) {
  const rec = recorder();
  const session = await client.createSession({ workingDirectory: cwd, permissions: { onRequest: noResult }, events: { onEvent: rec.onEvent }, ...more });
  return { session, rec };
}
const isType = (type) => (e) => e.type === type;

test("prints its port line, refuses a wrong token, and writes the argv and env files", async (t) => {
  const argvFile = path.join(tmp, `argv-${++dirs}.jsonl`);
  const envFile = path.join(tmp, `env-${dirs}.jsonl`);
  const rt = await startRuntime(t, { env: { SCRIPTED_ARGV_FILE: argvFile, SCRIPTED_ENV_FILE: envFile, COPILOT_RELAY_MANAGED: "1" }, args: ["--tag"] });
  await assert.rejects(rt.connect("wrong"), /Invalid connection token/);
  const client = await rt.connect();
  assert.equal((await client.ping("hi")).protocolVersion, 4);
  assert.deepEqual(readFileSync(argvFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)), [["--tag", ...HEADLESS]]);
  assert.deepEqual(readFileSync(envFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)), [{ COPILOT_RELAY_MANAGED: "1" }]);
});

test("a protocol version the SDK does not speak fails the start in the real SDK's words", async (t) => {
  const rt = await startRuntime(t, { args: ["--protocol-version", "3"] });
  await assert.rejects(rt.connect(), /SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 3/);
});

test("a session is created with scripted- and the folder's name, and its start event reaches onEvent", async (t) => {
  const rt = await startRuntime(t);
  const cwd = freshDir();
  const { session, rec } = await newSession(await rt.connect(), cwd);
  assert.equal(session.sessionId, `scripted-${path.basename(cwd)}`);
  assert.equal(rec.events[0].type, "session.start");
  assert.equal(rec.events[0].data.context.cwd, cwd);
});

test("a prompt: user.message with send()'s id, the turn, idle; steps after end play after the idle as a turn of their own", async (t) => {
  const rt = await startRuntime(t);
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const messageId = await session.send({ prompt: "first" });
  await rec.waitFor(isType("session.idle"), from);
  const events = rec.events.slice(from);
  assert.deepEqual(rec.types(from), [
    "user.message", "assistant.turn_start", "assistant.message_delta", "assistant.message_delta", "assistant.message", "assistant.turn_end", "assistant.idle",
    "assistant.turn_start", "assistant.message_delta", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  assert.deepEqual(events[0].data.content, "first");
  assert.equal(events[0].data.messageId, messageId);
  assert.equal(events[0].data.delivery, "idle");
  assert.deepEqual(events.filter(isType("assistant.message")).map((e) => [e.data.messageId, e.data.content]), [["m1", "one two"], ["m2", "after the answer"]]);
  // the envelope: ids, times, each event's parent is the one before it
  for (let i = 1; i < events.length; i++) assert.equal(events[i].parentId, events[i - 1].id);
  assert.ok(events.every((e) => typeof e.id === "string" && !Number.isNaN(Date.parse(e.timestamp))));
  // ephemeral events are not stored
  const stored = await session.getEvents();
  assert.ok(stored.every((e) => !e.ephemeral));
  assert.ok(stored.some((e) => e.type === "assistant.message" && e.data.messageId === "m2"));
});

test("a perm step: the handler is asked, answers no-result, the decision by RPC lets the next step play", async (t) => {
  const rt = await startRuntime(t);
  const asked = [];
  const rec = recorder();
  const client = await rt.connect();
  const session = await client.createSession({
    workingDirectory: freshDir(),
    permissions: { onRequest: (request, invocation) => (asked.push({ request, invocation }), { kind: "no-result" }) },
    events: { onEvent: rec.onEvent },
  });
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("session.idle"));
  const from = rec.events.length;
  await session.send({ prompt: "second" });
  const i = await rec.waitFor(isType("permission.requested"), from);
  const { requestId, permissionRequest } = rec.events[i].data;
  assert.equal(permissionRequest.kind, "shell");
  assert.equal(permissionRequest.toolCallId, "t1");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].invocation.sessionId, session.sessionId);
  assert.equal(asked[0].invocation.promptRequest.kind, "commands");
  assert.deepEqual(await session.rpc.permissions.pendingRequests(), { items: [{ requestId, request: rec.events[i].data.promptRequest }] });
  await sleep(200);
  assert.ok(!rec.events.slice(i).some(isType("tool.execution_complete")), "the step after perm came before the decision");
  assert.deepEqual(await session.rpc.permissions.handlePendingPermissionRequest({ requestId, result: { kind: "approve-once" } }), { success: true });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(i), ["permission.requested", "permission.completed", "tool.execution_complete", "assistant.turn_end", "assistant.idle", "session.idle"]);
  assert.deepEqual(rec.events.find(isType("permission.completed")).data.result, { kind: "approved" });
  // a late answer is harmless
  assert.deepEqual(await session.rpc.permissions.handlePendingPermissionRequest({ requestId, result: { kind: "reject" } }), { success: false });
});

test("a handler's own decision is sent for it; without a handler no request comes and the tool fails", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PROMPTS[1], PROMPTS[1]] }) });
  const client = await rt.connect();
  const rec = recorder();
  const session = await client.createSession({ workingDirectory: freshDir(), permissions: { onRequest: () => ({ kind: "reject", feedback: "no" }) }, events: { onEvent: rec.onEvent } });
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"));
  assert.deepEqual(rec.events.find(isType("permission.completed")).data.result, { kind: "denied-interactively-by-user", feedback: "no" });

  const bare = recorder();
  const other = await client.createSession({ workingDirectory: freshDir(), events: { onEvent: bare.onEvent } });
  await other.send({ prompt: "go" });
  await bare.waitFor(isType("session.idle"));
  assert.ok(!bare.events.some(isType("permission.requested")));
  const failed = bare.events.filter(isType("tool.execution_complete"))[0];
  assert.equal(failed.data.success, false);
  assert.match(failed.data.error.message, /Permission denied/);
});

test("abort during a permission request: cancelled request, abort, cancellation info, aborted idle; nothing more plays", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PROMPTS[1]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  await session.send({ prompt: "go" });
  const i = await rec.waitFor(isType("permission.requested"), from);
  await session.abort();
  assert.deepEqual(rec.types(i), [
    "permission.requested", "permission.completed", "abort", "session.info", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const at = (type) => rec.events.slice(i).find(isType(type)).data;
  assert.deepEqual(at("permission.completed").result, { kind: "cancelled", reason: "Session aborted" });
  assert.deepEqual(at("abort"), { reason: "user_initiated" });
  assert.deepEqual(at("session.info"), { infoType: "cancellation", message: "Operation cancelled by user" });
  assert.deepEqual(at("assistant.idle"), { aborted: true });
  assert.equal(at("session.idle").aborted, true);
  await sleep(200);
  assert.ok(!rec.events.some(isType("tool.execution_complete")), "a step after the abort was played");
});

test("abort during a wait ends the turn at once", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ u: text("m1", "before") }, { wait: 5000 }, { u: text("m1", "after") }]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  await session.send({ prompt: "go" });
  await rec.waitFor((e) => e.type === "assistant.message_delta");
  const started = Date.now();
  await session.abort();
  assert.ok(Date.now() - started < 1000);
  assert.ok(rec.events.some((e) => e.type === "assistant.idle" && e.data.aborted));
  // the partial message is kept, as a stored message
  assert.ok((await session.getEvents()).some((e) => e.type === "assistant.message" && e.data.content === "before"));
});

const SLOW = [{ u: text("s1", "slow") }, { wait: 400 }, { end: "end_turn" }];
const QUICK = (id) => [{ u: text(id, id) }, { end: "end_turn" }];

test("a send during a turn is queued and runs when the turn ends, with no idle between", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [SLOW, QUICK("q1")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const first = await session.send({ prompt: "first" });
  await rec.waitFor(isType("assistant.message_delta"), from);
  const second = await session.send({ prompt: "second" });
  assert.equal((await session.rpc.queue.pendingItems()).items[0].messageId, second);
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from), [
    "user.message", "assistant.turn_start", "assistant.message_delta", "assistant.message", "assistant.turn_end",
    "user.message", "assistant.turn_start", "assistant.message_delta", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const users = rec.events.slice(from).filter(isType("user.message"));
  assert.deepEqual(users.map((e) => [e.data.messageId, e.data.delivery]), [[first, "idle"], [second, "queued"]]);
});

test("queue.clear drops the queued prompts", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [SLOW, QUICK("q1")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("assistant.message_delta"));
  await session.send({ prompt: "second" });
  await session.rpc.queue.clear();
  assert.deepEqual((await session.rpc.queue.pendingItems()).items, []);
  await rec.waitFor(isType("session.idle"));
  assert.equal(rec.events.filter(isType("user.message")).length, 1);
});

test("interruptMainTurn with flushQueued: turn end, abort user_abort, cancellation, then the queued prompt's turn without idle", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ u: text("s1", "slow") }, { wait: 5000 }, { end: "end_turn" }], QUICK("q1")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  assert.deepEqual(await session.rpc.interruptMainTurn({ flushQueued: true }), { interrupted: false }); // nothing runs
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("assistant.message_delta"));
  const second = await session.send({ prompt: "second", mode: "enqueue" });
  const from = rec.events.length;
  const started = Date.now();
  assert.deepEqual(await session.rpc.interruptMainTurn({ flushQueued: true }), { interrupted: true });
  await rec.waitFor(isType("session.idle"), from);
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(rec.types(from), [
    "assistant.message", "agent.interrupted", "assistant.turn_end", "abort", "session.info",
    "user.message", "assistant.turn_start", "assistant.message_delta", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  assert.deepEqual(rec.events.slice(from).find(isType("abort")).data, { reason: "user_abort" });
  assert.equal(rec.events.slice(from).find(isType("user.message")).data.messageId, second);
});

test("an error step first: session.error names the prompt, then idle; the prompt never becomes a user.message", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ error: 'Model "x" is not available.' }], QUICK("q1")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const messageId = await session.send({ prompt: "first" });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from), ["session.error", "assistant.idle", "session.idle"]);
  assert.deepEqual(rec.events[from].data, { errorType: "query", message: 'Model "x" is not available.', originatingMessageId: messageId });
  // the next prompt is the second of the scenario
  const next = rec.events.length;
  await session.send({ prompt: "second" });
  await rec.waitFor(isType("session.idle"), next);
  assert.equal(rec.events.slice(next).find(isType("assistant.message")).data.content, "q1");
});

test("an { e } step sends the event as given, with id, timestamp and parent", async (t) => {
  const event = { type: "system.notification", data: { kind: "shell_completed" }, ephemeral: true };
  const owned = { type: "subagent.started", data: { toolCallId: "t9", agentName: "explore" }, agentId: "a-1" };
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ e: event }, { e: owned }, { end: "end_turn" }]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"));
  const got = rec.events.find(isType("system.notification"));
  assert.deepEqual([got.data, got.ephemeral], [event.data, true]);
  const sub = rec.events.find(isType("subagent.started"));
  assert.equal(sub.agentId, "a-1");
  assert.equal(sub.parentId, got.id);
  assert.ok((await session.getEvents()).some(isType("subagent.started")));
  assert.ok(!(await session.getEvents()).some(isType("system.notification")));
});

const select = (id, currentValue, values) => ({ id, name: id, type: "select", currentValue, options: values.map((v) => ({ value: v, name: v ? v.toUpperCase() : "Default" })) });

test("config options: models, mode, agent and permissions through their calls, with the runtime's events; refuse", async (t) => {
  const home = freshDir("home");
  const rt = await startRuntime(t, {
    home,
    scenario: scenarioFile({
      configOptions: [select("mode", "interactive", ["interactive", "plan"]), select("model", "m-a", ["m-a", "m-b", "small"]), select("agent", "", ["", "limited", "open"]), select("allow_all", "off", ["off", "on"])],
      agentTools: { limited: ["read"] },
      refuse: { model: ["small"] },
    }),
  });
  const client = await rt.connect();
  assert.deepEqual((await client.listModels()).map((m) => [m.id, m.name, m.policy.state]), [["m-a", "M-A", "enabled"], ["m-b", "M-B", "enabled"], ["small", "SMALL", "enabled"]]);
  const { session, rec } = await newSession(client, freshDir());
  const rpc = session.rpc;
  assert.equal(rec.events[0].data.selectedModel, "m-a");
  assert.deepEqual(await rpc.model.getCurrent(), { modelId: "m-a" });

  let from = rec.events.length;
  assert.deepEqual(await rpc.model.switchTo({ modelId: "m-b", contextTier: "long_context", requireAvailable: true }), {
    status: "applied", modelId: "m-b", modelState: { modelId: "m-b", contextTier: "long_context" },
  });
  assert.deepEqual(rec.events.slice(from).map((e) => [e.type, e.data.previousModel, e.data.newModel, e.data.contextTier]), [["session.model_change", "m-a", "m-b", "long_context"]]);
  await assert.rejects(rpc.model.switchTo({ modelId: "nope", requireAvailable: true }), /not available/);
  from = rec.events.length;
  const refused = await rpc.model.switchTo({ modelId: "small", requireAvailable: true });
  assert.equal(refused.status, "confirmation_required");
  assert.equal(rec.events.length, from, "a refused switch sends no event");
  assert.equal((await rpc.model.getCurrent()).modelId, "m-b");

  assert.equal(await rpc.mode.get(), "interactive");
  assert.equal((await rpc.mode.set({ mode: "plan" })).modeApplied, true);
  assert.equal(await rpc.mode.get(), "plan");
  assert.deepEqual(rec.events.at(-1).data, { previousMode: "interactive", newMode: "plan" });

  assert.deepEqual((await rpc.agent.list()).agents.map((a) => [a.name, a.displayName]), [["limited", "LIMITED"], ["open", "OPEN"]]);
  assert.deepEqual(await rpc.agent.getCurrent(), { agent: null });
  assert.equal((await rpc.agent.select({ name: "limited" })).agent.name, "limited");
  assert.equal((await rpc.agent.getCurrent()).agent.name, "limited");
  await rpc.agent.deselect();
  await rpc.agent.select({ name: "open" });
  assert.deepEqual(rec.events.filter((e) => e.type.startsWith("subagent.")).map((e) => [e.type, e.data, e.agentId]), [
    ["subagent.selected", { agentName: "limited", agentDisplayName: "LIMITED", tools: ["read"] }, undefined],
    ["subagent.deselected", {}, undefined],
    ["subagent.selected", { agentName: "open", agentDisplayName: "OPEN" }, undefined],
  ]);
  // the history file gets what the scripted agent writes there
  const lines = readFileSync(path.join(home, "session-state", session.sessionId, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => e.type), ["session.start", "subagent.selected", "subagent.deselected", "subagent.selected"]);

  assert.deepEqual(await rpc.permissions.getMode(), { mode: "manual" });
  assert.deepEqual(await rpc.permissions.setMode({ mode: "allow-all" }), { success: true, mode: "allow-all" });
  assert.deepEqual(rec.events.at(-1).data, { previousMode: "manual", mode: "allow-all" });
});

test("a session resumes in a new process with its stored events; the options of every start are recorded", async (t) => {
  const home = freshDir("home");
  const cwd = freshDir();
  const prompt = path.join(tmp, `prompt-${dirs}`);
  mkdirSync(path.join(prompt, ".github", "instructions"), { recursive: true });
  writeFileSync(path.join(prompt, ".github", "instructions", "session.instructions.md"), "Be brief.\n");
  const relay = { type: "http", url: "http://127.0.0.1:1/mcp", headers: { "X-Relay-Session": "s1" }, tools: ["*"] };

  const a = await startRuntime(t, { home });
  const first = await newSession(await a.connect(), cwd, { name: "Mine", instructions: { directories: [prompt] }, inference: { contextTier: "long_context" }, mcp: { servers: { relay } }, clientName: "copilot-relay-desktop" });
  await first.session.send({ prompt: "first" });
  await first.rec.waitFor(isType("session.idle"));
  const stored = await first.session.getEvents();
  await first.session.disconnect();
  await a.stop();

  const b = await startRuntime(t, { home });
  const client = await b.connect();
  const listed = (await client.rpc.sessions.list({ source: "local" })).sessions;
  assert.deepEqual(listed.map((s) => [s.sessionId, s.name, s.context.cwd, s.isRemote]), [[first.session.sessionId, "Mine", cwd, false]]);
  assert.equal((await client.listSessions())[0].name, undefined, "listSessions drops the name, as the real SDK");
  const rec = recorder();
  const session = await client.resumeSession(first.session.sessionId, { workingDirectory: cwd, permissions: { onRequest: noResult }, events: { onEvent: rec.onEvent } });
  const events = await session.getEvents();
  assert.deepEqual(events.slice(0, -1), stored);
  assert.equal(events.at(-1).type, "session.resume");
  assert.equal(events.at(-1).data.contextTier, "long_context");
  assert.equal(rec.events[0].type, "session.resume");

  const { starts } = JSON.parse(readFileSync(path.join(cwd, ".scripted-runtime.json"), "utf8")).sessions[session.sessionId];
  assert.deepEqual(starts.map((s) => [s.kind, s.instructions]), [["create", ["Be brief."]], ["resume", []]]);
  const created = starts[0].options;
  assert.equal(created.workingDirectory, cwd);
  assert.equal(created.name, "Mine");
  assert.equal(created.inference.contextTier, "long_context");
  assert.deepEqual(created.mcp.servers.relay, relay);
  assert.equal(created.permissions.onRequest, true);
  assert.equal(created.events.onEvent, true);

  // the next prompt of the scenario is the session's second, also in the new process
  const from = rec.events.length;
  await session.send({ prompt: "second" });
  await rec.waitFor(isType("permission.requested"), from);
});

test("fork, truncate, readPersistedEvents and delete work on the stored events", async (t) => {
  const rt = await startRuntime(t);
  const client = await rt.connect();
  const cwd = freshDir();
  const { session, rec } = await newSession(client, cwd);
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("session.idle"));
  const events = await session.getEvents();
  const turnStart = events.find(isType("assistant.turn_start"));

  const fork = await client.rpc.sessions.fork({ sessionId: session.sessionId, toEventId: turnStart.id, name: "Fork of it" });
  assert.equal(fork.name, "Fork of it");
  const forked = await client.rpc.sessions.readPersistedEvents({ sessionId: fork.sessionId });
  assert.deepEqual(forked.events, events.slice(0, events.indexOf(turnStart)), "a fork keeps the events before the named one, ids included");
  await assert.rejects(client.rpc.sessions.fork({ sessionId: session.sessionId, toEventId: "no-such-event" }), /not found in session/);

  // paging
  const page = await client.rpc.sessions.readPersistedEvents({ sessionId: session.sessionId, max: 2 });
  assert.deepEqual([page.events, page.hasMore, page.cursorStatus], [events.slice(0, 2), true, "ok"]);
  const next = await client.rpc.sessions.readPersistedEvents({ sessionId: session.sessionId, max: 2, cursor: page.cursor });
  assert.deepEqual(next.events, events.slice(2, 4));

  const user = events.find(isType("user.message"));
  assert.deepEqual(await session.rpc.history.truncate({ eventId: user.id }), { eventsRemoved: events.length - events.indexOf(user) });
  assert.deepEqual(await session.getEvents(), events.slice(0, events.indexOf(user)));

  const listed = async () => (await client.rpc.sessions.list({})).sessions.map((s) => s.sessionId).sort();
  assert.deepEqual(await listed(), [fork.sessionId, session.sessionId].sort());
  await client.deleteSession(fork.sessionId);
  assert.deepEqual(await listed(), [session.sessionId]);
  await assert.rejects(client.resumeSession(fork.sessionId, { workingDirectory: cwd }), /Session not found/);
  await assert.rejects(client.deleteSession(fork.sessionId), /Failed to delete session/);
});

test("a method the runtime does not have fails with -32601 and Unhandled method", async (t) => {
  const rt = await startRuntime(t);
  const client = await rt.connect();
  await assert.rejects(client.rpc.nothing.here({}), (e) => e.code === -32601 && e.message === "Unhandled method nothing.here");
  const { session } = await newSession(client, freshDir());
  await assert.rejects(session.rpc.history.rewind({ eventId: "x" }), (e) => e.code === -32601 && e.message === "Unhandled method session.history.rewind");
});

test("the account and the session's other calls: quota, auth, name, commands, compaction, to-dos, context", async (t) => {
  const steps = [
    { u: { sessionUpdate: "plan", entries: [{ content: "Read a.txt", status: "completed" }, { content: "Sum up", status: "pending" }] } },
    { u: { sessionUpdate: "usage_update", used: 160000, size: 200000 } },
    { u: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "probe-greet", description: "Greets", input: { hint: "name" } }] } },
    { end: "end_turn" },
  ];
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [steps] }) });
  const client = await rt.connect();
  assert.equal((await client.rpc.account.getQuota({})).quotaSnapshots.premium_interactions.entitlementRequests, 1500);
  assert.equal((await client.getAuthStatus()).isAuthenticated, true);
  const { session, rec } = await newSession(client, freshDir());
  const rpc = session.rpc;
  assert.deepEqual(await rpc.metadata.contextInfo({ promptTokenLimit: 0, outputTokenLimit: 0 }), { contextInfo: null });
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"));
  assert.deepEqual(rec.events.filter((e) => ["session.todos_changed", "session.usage_info", "commands.changed"].includes(e.type)).map((e) => e.type), ["session.todos_changed", "session.usage_info", "commands.changed"]);
  assert.deepEqual((await rpc.plan.readSqlTodos()).rows.map((r) => [r.title, r.status]), [["Read a.txt", "done"], ["Sum up", "pending"]]);
  const info = (await rpc.metadata.contextInfo({ promptTokenLimit: 0, outputTokenLimit: 0 })).contextInfo;
  assert.deepEqual([info.totalTokens, info.limit], [160000, 200000]);
  const commands = (await rpc.commands.list({ includeBuiltins: true, includeSkills: true })).commands;
  assert.ok(commands.some((c) => c.name === "compact" && c.kind === "builtin"));
  assert.deepEqual(commands.find((c) => c.name === "probe-greet"), { name: "probe-greet", description: "Greets", kind: "skill", input: { hint: "name" }, allowDuringAgentExecution: false });
  assert.deepEqual(await rpc.commands.invoke({ name: "probe-greet", input: "you" }), { kind: "agent-prompt", prompt: "/probe-greet you", displayPrompt: "/probe-greet you" });
  assert.equal((await rpc.commands.invoke({ name: "compact" })).kind, "text");
  await assert.rejects(rpc.commands.invoke({ name: "nope" }), /Unknown slash command/);
  assert.equal((await rpc.history.compact({})).success, true);
  assert.ok(rec.events.some(isType("session.compaction_complete")));

  assert.deepEqual(await rpc.name.get(), { name: null });
  await rpc.name.set({ name: "Renamed" });
  assert.deepEqual(await rpc.name.get(), { name: "Renamed" });
  assert.deepEqual(rec.events.at(-1).data, { title: "Renamed" });
  await assert.rejects(rpc.name.set({ name: "x".repeat(101) }), /between 1 and 100/);
});

test("prompts as a function play what it returns for each prompt's text and index; a relay step without a relay server says so", async (t) => {
  const byText = scenarioFile(`{ prompts: (text, n) => text === "adopt_session x" ? [{ relay: "prompt" }] : [{ u: { sessionUpdate: "agent_message_chunk", messageId: "f" + n, content: { type: "text", text: n + ":" + text } } }] }`);
  const rt = await startRuntime(t, { scenario: byText });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  for (const prompt of ["first", "second", "adopt_session x"]) {
    const from = rec.events.length;
    await session.send({ prompt });
    await rec.waitFor(isType("session.idle"), from);
  }
  assert.deepEqual(rec.events.filter(isType("assistant.message")).map((e) => e.data.content), ["0:first", "1:second", "scripted runtime: no MCP server named relay was given"]);
});

test("a checkpoint step writes the usage checkpoint the scripted agent writes, and sends the runtime's own", async (t) => {
  const home = freshDir("home");
  const play = [{ checkpoint: { ttlMs: 9000, model: "claude-opus-5.5" } }, { end: "end_turn" }];
  const rt = await startRuntime(t, { home, scenario: scenarioFile({ prompts: [play, play] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  for (const prompt of ["first", "second"]) {
    const from = rec.events.length;
    await session.send({ prompt });
    await rec.waitFor(isType("session.idle"), from);
  }
  const lines = readFileSync(path.join(home, "session-state", session.sessionId, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => e.type), ["session.start", "user.message", "session.usage_checkpoint", "user.message", "session.usage_checkpoint"]);
  assert.deepEqual(lines.filter(isType("user.message")).map((e) => e.data.content), ["first", "second"]);
  const [state] = lines[2].data.modelCacheState;
  assert.deepEqual([state.modelId, state.cacheTtlSeconds], ["claude-opus-5.5", 9]);
  assert.equal(rec.events.filter(isType("session.usage_checkpoint")).length, 2);
});

test("uniqueIds gives a second session in a folder its own id; SCRIPTED_SESSION_ID names a session", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ uniqueIds: true, prompts: [] }) });
  const client = await rt.connect();
  const cwd = freshDir();
  const a = await newSession(client, cwd);
  const b = await newSession(client, cwd);
  assert.deepEqual([a.session.sessionId, b.session.sessionId], [`scripted-${path.basename(cwd)}`, `scripted-${path.basename(cwd)}-2`]);

  const fixed = "0b6e1a4c-1d4e-4a52-9a43-3f0b1c2d3e4f";
  const other = await startRuntime(t, { env: { SCRIPTED_SESSION_ID: fixed } });
  assert.equal((await newSession(await other.connect(), freshDir())).session.sessionId, fixed);
});

test("a scenario's load option holds the resume back and makes it fail", async (t) => {
  const home = freshDir("home");
  const cwd = freshDir();
  const a = await startRuntime(t, { home });
  const { session } = await newSession(await a.connect(), cwd);
  await a.stop();
  const b = await startRuntime(t, { home, scenario: scenarioFile({ prompts: [], load: { delay: 150, error: "no luck" } }) });
  const started = Date.now();
  await assert.rejects((await b.connect()).resumeSession(session.sessionId, { workingDirectory: cwd }), /no luck/);
  assert.ok(Date.now() - started >= 140);
});

// ---- the runtime started as the app starts it ------------------------------------------------------------------

const command = (...flags) => [`"${process.execPath}"`, `"${RUNTIME}"`, ...flags].join(" ");
const sdk = () => import(pathToFileURL(SDK).href);

test("COPILOT_RELAY_SDK_MODULE: the default loadSdk loads the fake SDK, and a lease serves sessions on the double", { timeout: 30_000 }, async (t) => {
  const before = process.env.COPILOT_RELAY_SDK_MODULE;
  process.env.COPILOT_RELAY_SDK_MODULE = SDK;
  t.after(() => {
    if (before === undefined) delete process.env.COPILOT_RELAY_SDK_MODULE;
    else process.env.COPILOT_RELAY_SDK_MODULE = before;
  });
  assert.equal((await loadCopilotSdk()).CopilotClient, CopilotClient);
  const rt = createCopilotRuntime();
  t.after(() => rt.stopAll());
  const lease = await rt.acquire(command());
  assert.ok(lease.client instanceof CopilotClient);
  const { pid } = await lease.client.getStatus();
  const { session, rec } = await newSession(lease.client, freshDir());
  assert.equal(rec.events[0].type, "session.start");
  await session.disconnect();
  lease.release();
  await rt.stopAll();
  assert.ok(await gone(pid), "the runtime is gone after stopAll");
});

test("a lease hears the end when the runtime exits by itself", { timeout: 30_000 }, async (t) => {
  const rt = createCopilotRuntime({ loadSdk: sdk });
  t.after(() => rt.stopAll());
  const lease = await rt.acquire(command());
  const ended = new Promise((resolve) => lease.onExit(resolve));
  await lease.client.rpc.runtime.shutdown();
  const end = await ended;
  assert.equal(end.code, 0);
  assert.match(end.stderr, /scripted runtime: shutdown/);
});

test("lost() replaces the process: every lease hears the end, the next acquire starts a new one", { timeout: 30_000 }, async (t) => {
  const rt = createCopilotRuntime({ loadSdk: sdk });
  t.after(() => rt.stopAll());
  const first = await rt.acquire(command());
  const other = await rt.acquire(command());
  const pid = (await first.client.getStatus()).pid;
  const heard = Promise.all([new Promise((r) => first.onExit(r)), new Promise((r) => other.onExit(r))]);
  await first.lost();
  await heard;
  assert.ok(await gone(pid), "the old runtime is gone");
  const next = await rt.acquire(command());
  assert.notEqual((await next.client.getStatus()).pid, pid);
  next.release();
});

test("a runtime that ignores SIGTERM is killed after the grace time", { ...posixOnly, timeout: 30_000 }, async (t) => {
  const rt = createCopilotRuntime({ loadSdk: sdk, killGraceMs: 500 });
  t.after(() => rt.stopAll());
  const lease = await rt.acquire(command("--ignore-sigterm"));
  const { pid } = await lease.client.getStatus();
  const ended = new Promise((resolve) => lease.onExit(resolve));
  const started = Date.now();
  await rt.stopAll();
  await ended;
  assert.ok(Date.now() - started >= 450, "it was given the grace time");
  assert.ok(await gone(pid));
});

test("a runtime that leaves a child behind has its process group swept", { ...posixOnly, timeout: 30_000 }, async (t) => {
  const rt = createCopilotRuntime({ loadSdk: sdk, killGraceMs: 500 });
  t.after(() => rt.stopAll());
  const lease = await rt.acquire(command("--leave-child"));
  const { pid, childPid } = await lease.client.getStatus();
  assert.ok(alive(childPid));
  await rt.stopAll();
  assert.ok(await gone(pid));
  assert.ok(await gone(childPid), "the child that ignores SIGTERM went with the group");
});
