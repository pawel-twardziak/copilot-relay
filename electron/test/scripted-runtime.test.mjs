// Tests for the scripted Copilot runtime and the fake SDK the UI checks and the SDK backend's tests run against
// (electron/test/fixtures/sdk/scripted-runtime.mjs, scripted-sdk.mjs). The runtime runs as a real child process; the
// last tests start it through createCopilotRuntime as the app does. Expected orders are those of the recordings in
// fixtures/sdk/events (named where a test leans on one).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCopilotRuntime, loadCopilotSdk } from "../copilot-runtime.mjs";
import { CopilotClient, RuntimeConnection } from "./fixtures/sdk/scripted-sdk.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures", "sdk");
const RUNTIME = path.join(FIXTURES, "scripted-runtime.mjs");
const SDK = path.join(FIXTURES, "scripted-sdk.mjs");
const TOKEN = "test-token";
const HEADLESS = ["--headless", "--no-auto-update", "--port", "0"];
// the installed SDK's folder, found as Node finds the package (its exports do not offer package.json)
const SDK_DIR = (() => {
  const entry = fileURLToPath(import.meta.resolve("@microsoft/copilot-sdk"));
  return entry.slice(0, entry.lastIndexOf("copilot-sdk") + "copilot-sdk".length);
})();
const posixOnly = { skip: process.platform === "win32" && "POSIX process groups and signals" };

const tmp = mkdtempSync(path.join(os.tmpdir(), "scripted-runtime-"));
// the children are killed and gone by then (startRuntime: t.after); the retries cover a handle Windows releases late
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
  [{ u: call }, { perm: { toolCallId: "t1", title: "rm x", kind: "execute", status: "pending" } }, { u: done }, { u: text("m3", "removed") }, { end: "end_turn" }],
];
const SCENARIO = scenarioFile({ prompts: PROMPTS });

/** The runtime as the app starts it (with the headless flags), with a fresh COPILOT_HOME unless one is given. The
 *  test t kills it when it ends and waits for its exit; its clients are stopped. */
async function startRuntime(t, { scenario = SCENARIO, env = {}, args = [], home = freshDir("home"), stdin = "ignore" } = {}) {
  const proc = spawn(process.execPath, [RUNTIME, ...args, ...HEADLESS], {
    env: { ...process.env, COPILOT_CONNECTION_TOKEN: TOKEN, COPILOT_HOME: home, ...(scenario ? { SCRIPTED_SCENARIO: scenario } : {}), ...env },
    stdio: [stdin, "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (b) => (stderr += b));
  const exited = new Promise((resolve) => proc.once("exit", (code) => resolve(code)));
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
  return { proc, port, home, client, connect, stop, exited, stderr: () => stderr };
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
  // without the runtime's queue bookkeeping and the stream's markers, which nobody reads here
  const SKIP = new Set(["pending_messages.modified", "assistant.message_start", "assistant.message_delta", "assistant.reasoning_delta"]);
  const types = (from = 0, to = events.length) => events.slice(from, to).map((e) => e.type).filter((t) => !SKIP.has(t));
  return { events, onEvent, waitFor, types };
}

const noResult = () => ({ kind: "no-result" });
async function newSession(client, cwd, more = {}) {
  const rec = recorder();
  const session = await client.createSession({ workingDirectory: cwd, permissions: { onRequest: noResult }, events: { onEvent: rec.onEvent }, ...more });
  return { session, rec };
}
const isType = (type) => (e) => e.type === type;
const historyFile = (home, id) => path.join(home, "session-state", id, "events.jsonl");
const readHistory = (home, id) => readFileSync(historyFile(home, id), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const BOOKKEEPING = ["session.tool_baseline", "session.usage_record"];
/** Every event's parent is the last event before it that is not ephemeral (fixture turn 24-52). */
function assertChain(events, start = null) {
  let last = start;
  for (const e of events) {
    assert.equal(e.parentId, last, `the parent of ${e.type}`);
    if (!e.ephemeral) last = e.id;
  }
}

/** One request on a raw connection (after connect), for what the fake SDK cannot send. */
async function rawCall(port, method, params = {}) {
  const socket = net.connect({ host: "127.0.0.1", port });
  await new Promise((r) => socket.once("connect", r));
  let buffer = "";
  const answers = new Map();
  socket.on("data", (b) => {
    buffer += b;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (msg.id != null) answers.get(msg.id)?.(msg);
    }
  });
  const ask = (id, m, p) => new Promise((r) => { answers.set(id, r); socket.write(JSON.stringify({ id, method: m, params: p }) + "\n"); });
  await ask(1, "connect", { token: TOKEN });
  const answer = await ask(2, method, params);
  socket.destroy();
  return answer;
}

test("prints its port line, refuses a wrong token, and writes the argv, env and pid files", async (t) => {
  const argvFile = path.join(tmp, `argv-${++dirs}.jsonl`);
  const envFile = path.join(tmp, `env-${dirs}.jsonl`);
  const pidDir = path.join(tmp, `pids-${dirs}`); // made by the runtime
  const rt = await startRuntime(t, { env: { SCRIPTED_ARGV_FILE: argvFile, SCRIPTED_ENV_FILE: envFile, SCRIPTED_PID_DIR: pidDir, COPILOT_RELAY_MANAGED: "1" }, args: ["--tag"] });
  await assert.rejects(rt.connect("wrong"), /Invalid connection token/);
  const client = await rt.connect();
  assert.equal((await client.ping("hi")).protocolVersion, 4);
  assert.deepEqual(readFileSync(argvFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)), [["--tag", ...HEADLESS]]);
  assert.deepEqual(readFileSync(envFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)), [{ COPILOT_RELAY_MANAGED: "1" }]);
  // as the scripted agent's: <pid>.json with the process's pid and folder, for the UI-check driver on Windows
  assert.deepEqual(readdirSync(pidDir), [`${rt.proc.pid}.json`]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(pidDir, `${rt.proc.pid}.json`), "utf8")), { pid: rt.proc.pid, cwd: process.cwd() });
});

test("a runtime whose launch folder is gone (the UI-check driver removed it while the runtime started) ends and makes no folder", async (t) => {
  const launch = path.join(tmp, `gone-${++dirs}`); // never made: as after the driver's close()
  const proc = spawn(process.execPath, [RUNTIME, ...HEADLESS], {
    env: { ...process.env, COPILOT_CONNECTION_TOKEN: TOKEN, SCRIPTED_SCENARIO: SCENARIO, SCRIPTED_PID_DIR: path.join(launch, "runtime-pids") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => proc.once("exit", (code) => resolve(code)));
  t.after(async () => {
    proc.kill();
    await exited;
  });
  const code = await Promise.race([exited, sleep(10_000).then(() => "still running")]);
  assert.equal(code, 0);
  assert.equal(existsSync(launch), false, "the launch folder was not made again");
});

test("a protocol version the SDK does not speak fails the start in the real SDK's words", async (t) => {
  const rt = await startRuntime(t, { args: ["--protocol-version", "3"] });
  await assert.rejects(rt.connect(), /SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 3/);
});

test("a session is created with scripted- and the folder's name; its start reaches onEvent; bookkeeping stays in the file", async (t) => {
  const rt = await startRuntime(t);
  const cwd = freshDir();
  const { session, rec } = await newSession(await rt.connect(), cwd);
  assert.equal(session.sessionId, `scripted-${path.basename(cwd)}`);
  assert.deepEqual(rec.types(), ["session.start"]);
  assert.equal(rec.events[0].data.context.cwd, cwd);
  assert.deepEqual((await session.getEvents()).map((e) => e.type), ["session.start"]);
  // stored from the first turn on, with what came before it (see the test of a session before its first turn)
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("session.idle"));
  assert.deepEqual(readHistory(rt.home, session.sessionId).slice(0, 3).map((e) => e.type), ["session.start", "session.tool_baseline", "user.message"]);
});

test("a session before its first turn is not stored: not listed, no resume, no persisted events, its folder kept until a delete; a turn or a name at the create stores it", async (t) => {
  const rt = await startRuntime(t);
  const client = await rt.connect();
  const listed = async () => (await client.rpc.sessions.list({})).sessions.map((s) => s.sessionId);
  const folder = (id) => path.join(rt.home, "session-state", id);
  const { session } = await newSession(client, freshDir());
  const id = session.sessionId;
  await session.rpc.name.set({ name: "renamed" }); // a later name does not store it [run]
  assert.deepEqual(await listed(), [], "not listed while open");
  await assert.rejects(client.rpc.sessions.readPersistedEvents({ sessionId: id }), /Request sessions\.readPersistedEvents failed with message: Persisted event journal is unavailable for session /);
  await session.disconnect();
  assert.deepEqual(await listed(), [], "not listed after the disconnect");
  assert.equal(existsSync(folder(id)), true, "the folder stays");
  assert.equal(existsSync(historyFile(rt.home, id)), false, "no history file");
  await assert.rejects(client.resumeSession(id, { workingDirectory: freshDir() }), new RegExp(`^Error: Request session\\.resume failed with message: Failed to load session events: Session not found: ${id}$`));
  await assert.rejects(client.rpc.sessions.fork({ sessionId: id }), /Persisted event journal is unavailable/);
  await client.deleteSession(id);
  assert.equal(existsSync(folder(id)), false, "a delete removes it");
  // the same words for a deleted session and an id the runtime never had [run] (the backend's recreate reads them)
  const noJournal = (sid) => new RegExp(`^Error: Request sessions\\.readPersistedEvents failed with message: Persisted event journal is unavailable for session ${sid}$`);
  await assert.rejects(client.rpc.sessions.readPersistedEvents({ sessionId: id, max: 1 }), noJournal(id));
  await assert.rejects(client.rpc.sessions.readPersistedEvents({ sessionId: "never-was", max: 1 }), noJournal("never-was"));

  // a turn stores it
  const turned = await newSession(client, freshDir());
  await turned.session.send({ prompt: "x" });
  await turned.rec.waitFor(isType("session.idle"));
  assert.deepEqual(await listed(), [turned.session.sessionId], "listed from its first turn on, also while open");
  assert.equal((await client.rpc.sessions.readPersistedEvents({ sessionId: turned.session.sessionId, max: 1 })).events[0].type, "session.start", "its events answer");
  // a name at the create stores it at its disconnect, not before [run]
  const named = await newSession(client, freshDir(), { name: "Named" });
  assert.equal((await listed()).includes(named.session.sessionId), false, "not listed while open");
  await assert.rejects(client.rpc.sessions.readPersistedEvents({ sessionId: named.session.sessionId, max: 1 }), noJournal(named.session.sessionId), "no events while open [run]");
  await named.session.disconnect();
  assert.equal((await listed()).includes(named.session.sessionId), true, "listed after the disconnect");
  assert.equal((await client.rpc.sessions.readPersistedEvents({ sessionId: named.session.sessionId, max: 1 })).events[0].type, "session.start", "its events answer after the disconnect [run]");
  const again = await client.resumeSession(named.session.sessionId, { workingDirectory: freshDir() });
  assert.deepEqual((await again.getEvents()).map((e) => e.type), ["session.start", "session.shutdown", "session.resume"], "as the real runtime's [run]");
});

test("a detach ends the id on its connection: a second resume's calls fail after the first one's disconnect, a resume under way is cancelled, another connection keeps its session", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PROMPTS[1]], load: { delay: 400 } }) });
  const client = await rt.connect();
  const cwd = freshDir();
  const named = await newSession(client, cwd, { name: "Twice" });
  const id = named.session.sessionId;
  await named.session.disconnect(); // named at its create: stored at its disconnect [run]
  const notLoaded = new RegExp(`Session not found for sessionId: ${id}`);
  // two resumes on one connection, the first one disconnected: the second one's calls fail [run]
  const first = await client.resumeSession(id, { workingDirectory: cwd });
  const second = await client.resumeSession(id, { workingDirectory: cwd });
  await first.disconnect();
  await assert.rejects(second.rpc.name.set({ name: "x" }), notLoaded);
  await assert.rejects(second.rpc.model.getCurrent(), notLoaded);
  // a resume loads it again
  const third = await client.resumeSession(id, { workingDirectory: cwd });
  assert.deepEqual(await third.rpc.name.get(), { name: "Twice" });
  // a detach that comes while a resume of the id on the connection is under way cancels it [run]
  const pending = client.resumeSession(id, { workingDirectory: cwd });
  await sleep(100);
  await third.disconnect();
  await assert.rejects(pending, (e) => e.code === -32800 && e.message === "session.resume was cancelled");
  // another connection's session of the id is not touched by this one's detach
  const other = await rt.connect();
  const elsewhere = await other.resumeSession(id, { workingDirectory: cwd });
  const mine = await client.resumeSession(id, { workingDirectory: cwd });
  await mine.disconnect();
  assert.deepEqual(await elsewhere.rpc.name.get(), { name: "Twice" });
  await elsewhere.disconnect();
});

test("a create with a sessionId takes it: a free id, one whose folder stayed, one that is open, a stored one (replaced, its name kept)", async (t) => {
  const rt = await startRuntime(t);
  const client = await rt.connect();
  const cwd = freshDir();
  const id = "00000000-0000-4000-8000-000000000001";
  const free = await newSession(client, cwd, { sessionId: id });
  assert.equal(free.session.sessionId, id);
  assert.equal(free.rec.events[0].data.sessionId, id);
  // over the same id while it is open, and once more after its disconnect (the folder stayed): not refused [run]
  const over = await newSession(client, cwd, { sessionId: id });
  assert.equal(over.session.sessionId, id);
  await over.session.disconnect();
  const kept = await newSession(client, cwd, { sessionId: id });
  assert.deepEqual(kept.rec.types(), ["session.start"], "a new session");
  // over a stored session: a new one, which keeps the name ([run] with a name given at the create; here by name.set)
  await kept.session.rpc.name.set({ name: "Kept" });
  await kept.session.send({ prompt: "x" });
  await kept.rec.waitFor(isType("session.idle"));
  await kept.session.disconnect();
  const replaced = await newSession(client, cwd, { sessionId: id });
  assert.deepEqual((await replaced.session.getEvents()).map((e) => e.type), ["session.start"], "the old history is gone");
  assert.deepEqual(await replaced.session.rpc.name.get(), { name: "Kept" });
});

test("a prompt: user.message with send()'s id and clientTurnId, system.message, the turn, idle; the steps after end play as a turn of their own", async (t) => {
  const rt = await startRuntime(t);
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const messageId = await session.send({ prompt: "first", clientTurnId: "turn-1" });
  await rec.waitFor(isType("session.idle"), from);
  const events = rec.events.slice(from);
  assert.deepEqual(rec.types(from), [
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle",
    "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const user = events[0].data;
  assert.deepEqual([user.content, user.messageId, user.clientTurnId, user.delivery], ["first", messageId, "turn-1", "idle"]);
  assert.deepEqual(events.at(-1).data, { mode: "interactive" });
  // the stream: message_start, deltas, then the stored message with the turn's fields (fixture turn 28-44)
  assert.deepEqual(events.filter((e) => e.data.messageId === "m1").map((e) => [e.type, e.ephemeral ?? false]), [
    ["assistant.message_start", true], ["assistant.message_delta", true], ["assistant.message_delta", true], ["assistant.message", false],
  ]);
  const m1 = events.find((e) => e.type === "assistant.message" && e.data.messageId === "m1").data;
  assert.deepEqual([m1.content, m1.originatingMessageId, m1.turnId, m1.interactionId], ["one two", messageId, "0", user.interactionId]);
  assertChain(events, rec.events[from - 1].id);
  assert.ok(events.every((e) => typeof e.id === "string" && !Number.isNaN(Date.parse(e.timestamp))));
});

test("the history file holds every stored event with the ids getEvents() and readPersistedEvents give; system.message is stored once", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PROMPTS[0], [{ u: text("q", "again") }, { end: "end_turn" }]] }) });
  const client = await rt.connect();
  const { session, rec } = await newSession(client, freshDir());
  for (const prompt of ["first", "second"]) {
    const from = rec.events.length;
    await session.send({ prompt });
    await rec.waitFor(isType("session.idle"), from);
  }
  const file = readHistory(rt.home, session.sessionId);
  const persisted = (await client.rpc.sessions.readPersistedEvents({ sessionId: session.sessionId })).events;
  assert.deepEqual(persisted, file);
  const live = rec.events.filter((e) => !e.ephemeral);
  const systems = live.filter(isType("system.message"));
  assert.equal(systems.length, 2);
  // the first system.message is stored, the second is live-only: getEvents() has it, the file does not (design 7)
  assert.deepEqual(file.filter(isType("system.message")).map((e) => e.id), [systems[0].id]);
  const events = await session.getEvents();
  assert.deepEqual(events.map((e) => e.id), live.map((e) => e.id));
  assert.deepEqual(events.filter((e) => !BOOKKEEPING.includes(e.type) && e.id !== systems[1].id).map((e) => e.id), file.filter((e) => !BOOKKEEPING.includes(e.type)).map((e) => e.id));
  assert.deepEqual(file.filter((e) => BOOKKEEPING.includes(e.type)).map((e) => e.type), ["session.tool_baseline", "session.usage_record", "session.usage_record", "session.usage_record"]);
  // a cut may not name the live-only event (fork refuses it as the runtime does, [run])
  await assert.rejects(client.rpc.sessions.fork({ sessionId: session.sessionId, toEventId: systems[1].id }), /Request sessions\.fork failed with message: Event .* not found in session/);
  await session.disconnect();
  assert.equal(readHistory(rt.home, session.sessionId).at(-1).type, "session.shutdown");
});

test("one assistant turn per model call: a tool round ends the turn, the next content opens turn 1 (fixture permission-shell 54-56)", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PROMPTS[1]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  await session.send({ prompt: "go" });
  const i = await rec.waitFor(isType("permission.requested"), from);
  await session.rpc.permissions.handlePendingPermissionRequest({ requestId: rec.events[i].data.requestId, result: { kind: "approve-once" } });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from), [
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "tool.execution_start", "permission.requested", "permission.completed",
    "tool.execution_complete", "assistant.turn_end", "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const turns = rec.events.slice(from).filter((e) => e.type.startsWith("assistant.turn_"));
  assert.deepEqual(turns.map((e) => [e.type, e.data.turnId]), [["assistant.turn_start", "0"], ["assistant.turn_end", "0"], ["assistant.turn_start", "1"], ["assistant.turn_end", "1"]]);
  assert.equal(turns[0].data.interactionId, turns[2].data.interactionId);
  // the tool call is announced by a message that names it (fixture mcp 45)
  const announce = rec.events.slice(from).find(isType("assistant.message")).data;
  assert.deepEqual([announce.content, announce.toolRequests.map((r) => [r.toolCallId, r.name])], ["", [["t1", "bash"]]]);
  assert.equal(rec.events.slice(from).find(isType("tool.execution_complete")).data.turnId, "0");
  assert.equal(rec.events.slice(from).filter(isType("assistant.message"))[1].data.turnId, "1");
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
  assert.deepEqual(await session.rpc.permissions.handlePendingPermissionRequest({ requestId, result: { kind: "approve-for-session", approval: { kind: "commands", commandIdentifiers: ["rm"] } } }), { success: true });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.events.find(isType("permission.completed")).data.result, { kind: "approved-for-session", approval: { kind: "commands", commandIdentifiers: ["rm"] } });
  // a late answer is harmless
  assert.deepEqual(await session.rpc.permissions.handlePendingPermissionRequest({ requestId, result: { kind: "reject" } }), { success: false });
});

test("the runtime records every permission answer it got (scripted-runtime.json `answers`), a reject's feedback and a late one included", async (t) => {
  const home = freshDir("home");
  const rt = await startRuntime(t, { home, scenario: scenarioFile({ prompts: [PROMPTS[1]] }) });
  const rec = recorder();
  const session = await (await rt.connect()).createSession({ workingDirectory: freshDir(), permissions: { onRequest: () => ({ kind: "no-result" }) }, events: { onEvent: rec.onEvent } });
  const file = path.join(home, "session-state", session.sessionId, "scripted-runtime.json");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).answers, undefined, "no answer yet, no key");
  await session.send({ prompt: "go" });
  const { requestId } = rec.events[await rec.waitFor(isType("permission.requested"))].data;
  const feedback = { kind: "reject", feedback: "Not in this folder." };
  assert.deepEqual(await session.rpc.permissions.handlePendingPermissionRequest({ requestId, result: feedback }), { success: true });
  await rec.waitFor(isType("session.idle"));
  assert.deepEqual(await session.rpc.permissions.handlePendingPermissionRequest({ requestId, result: { kind: "approve-once" } }), { success: false });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).answers, [
    { requestId, result: feedback, settled: true },
    { requestId, result: { kind: "approve-once" }, settled: false },
  ]);
  // the completion carries the feedback as the runtime words it (from-update.mjs completedResult)
  assert.deepEqual(rec.events.find(isType("permission.completed")).data.result, { kind: "denied-interactively-by-user", feedback: "Not in this folder." });
});

test("permissions.request as the SDK sends it: no handler at create, no request; a resume always asks, and nobody answers", async (t) => {
  const home = freshDir("home");
  const scenario = scenarioFile({ prompts: [PROMPTS[1], PROMPTS[1]] });
  const rt = await startRuntime(t, { home, scenario });
  const client = await rt.connect();
  const cwd = freshDir();
  const bare = recorder();
  const session = await client.createSession({ workingDirectory: cwd, events: { onEvent: bare.onEvent } });
  await session.send({ prompt: "go" });
  await bare.waitFor(isType("session.idle"));
  assert.ok(!bare.events.some(isType("permission.requested")));
  const failed = bare.events.find(isType("tool.execution_complete")).data;
  assert.equal(failed.success, false);
  assert.match(failed.error.message, /Permission denied and could not request permission from user/);
  await session.disconnect();

  const resumed = recorder();
  const again = await client.resumeSession(session.sessionId, { workingDirectory: cwd, events: { onEvent: resumed.onEvent } });
  await again.send({ prompt: "again" });
  await resumed.waitFor(isType("permission.requested"));
  await sleep(150);
  assert.ok(!resumed.events.some(isType("permission.completed")), "nobody answered, the request stays open");
  assert.equal((await again.rpc.permissions.pendingRequests()).items.length, 1);
  const starts = JSON.parse(readFileSync(path.join(home, "session-state", session.sessionId, "scripted-runtime.json"), "utf8")).starts;
  assert.deepEqual(starts.map((s) => [s.kind, s.options.permissions.request]), [["create", false], ["resume", true]]);
});

test("Stop during a permission request: cancelled request, abort, cancellation info, interrupted call, aborted idle; nothing more plays", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PROMPTS[1]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  await session.send({ prompt: "go" });
  const i = await rec.waitFor(isType("permission.requested"), from);
  await session.abort();
  await rec.waitFor(isType("session.idle"), i);
  assert.deepEqual(rec.types(i), [
    "permission.requested", "permission.completed", "abort", "session.info", "agent.interrupted", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const at = (type) => rec.events.slice(i).find(isType(type)).data;
  assert.deepEqual(at("permission.completed").result, { kind: "cancelled", reason: "Session aborted" });
  assert.deepEqual(at("abort"), { reason: "user_initiated" });
  assert.deepEqual(at("session.info"), { infoType: "cancellation", message: "Operation cancelled by user" });
  assert.deepEqual(at("assistant.idle"), { aborted: true });
  assert.deepEqual(at("session.idle"), { aborted: true, mode: "interactive" });
  await sleep(200);
  assert.ok(!rec.events.some(isType("tool.execution_complete")), "a step after the abort was played");
});

const ASK = { question: "Which file?", choices: ["a.ts", "b.ts"], allowFreeform: true, toolCallId: "q1" };
const ASKING = [{ ask: ASK }, { u: text("m9", "thanks") }, { end: "end_turn" }];
const answersOf = (home, id) => JSON.parse(readFileSync(path.join(home, "session-state", id, "scripted-runtime.json"), "utf8")).answers;

test("an ask step: ask_user, user_input.requested, the handler gets the request as the SDK gives it; its answer completes the question and the tool, and is recorded", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [ASKING] }) });
  const asked = [];
  const answer = (request, invocation) => (asked.push({ request, invocation }), { answer: "b.ts", wasFreeform: false });
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { interaction: { onUserInputRequest: answer } });
  await session.send({ prompt: "go" });
  const i = await rec.waitFor(isType("session.idle"));
  // the tool's request is the model's message (as for the relay tool)
  assert.deepEqual(rec.types(0, i + 1).slice(-12), [
    "assistant.turn_start", "assistant.message", "tool.execution_start", "user_input.requested", "user_input.completed", "tool.execution_complete",
    "assistant.turn_end", "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const at = (type) => rec.events.find(isType(type));
  assert.deepEqual(at("tool.execution_start").data, { toolCallId: "q1", toolName: "ask_user", arguments: { question: "Which file?", choices: ["a.ts", "b.ts"], allowFreeform: true }, turnId: "0" });
  const requested = at("user_input.requested");
  assert.equal(requested.ephemeral, true);
  const { requestId } = requested.data;
  assert.deepEqual(requested.data, { requestId, question: "Which file?", choices: ["a.ts", "b.ts"], allowFreeform: true, toolCallId: "q1" });
  assert.deepEqual(asked, [{ request: { question: "Which file?", choices: ["a.ts", "b.ts"], allowFreeform: true, requestId }, invocation: { sessionId: session.sessionId } }]);
  assert.deepEqual(at("user_input.completed").data, { requestId, answer: "b.ts", wasFreeform: false });
  assert.equal(at("user_input.completed").ephemeral, true);
  const done = at("tool.execution_complete").data;
  assert.equal(done.success, true);
  assert.equal(done.result.content, "User answered: b.ts");
  assert.deepEqual(answersOf(rt.home, session.sessionId), [{ requestId, question: "Which file?", result: { answer: "b.ts", wasFreeform: false } }]);
  const starts = JSON.parse(readFileSync(path.join(rt.home, "session-state", session.sessionId, "scripted-runtime.json"), "utf8")).starts;
  assert.deepEqual(starts[0].options.interaction, { requestUserInput: true });
});

test("Stop during a question: user_input.completed without an answer, then the abort as for a permission; nothing more plays, a late answer is recorded", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [ASKING] }) });
  let answer;
  const waiting = new Promise((r) => (answer = r));
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { interaction: { onUserInputRequest: () => waiting } });
  await session.send({ prompt: "go" });
  const i = await rec.waitFor(isType("user_input.requested"));
  const { requestId } = rec.events[i].data;
  await sleep(100);
  assert.ok(!rec.events.slice(i).some(isType("assistant.message")), "the step after ask came before the answer");
  await session.abort();
  await rec.waitFor(isType("session.idle"), i);
  assert.deepEqual(rec.types(i), [
    "user_input.requested", "user_input.completed", "abort", "session.info", "agent.interrupted", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  assert.deepEqual(rec.events.slice(i).find(isType("user_input.completed")).data, { requestId });
  answer({ answer: "", wasFreeform: false });
  for (const end = Date.now() + 5000; answersOf(rt.home, session.sessionId)?.length !== 1 && Date.now() < end; ) await sleep(20);
  assert.deepEqual(answersOf(rt.home, session.sessionId), [{ requestId, question: "Which file?", result: { answer: "", wasFreeform: false } }]);
  await sleep(100);
  assert.ok(!rec.events.slice(i).some(isType("tool.execution_complete")), "the answer after the Stop completed the tool");
  assert.ok(!rec.events.slice(i).some(isType("assistant.message")), "a step after the abort was played");
});

test("an ask step for a session without a user-input handler plays nothing; a handler that throws fails the tool", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [ASKING, ASKING] }) });
  const client = await rt.connect();
  const bare = await newSession(client, freshDir());
  await bare.session.send({ prompt: "go" });
  await bare.rec.waitFor(isType("session.idle"));
  assert.ok(!bare.rec.events.some((e) => e.type.startsWith("user_input.") || e.type.startsWith("tool.")), bare.rec.types().join(", "));
  assert.ok(bare.rec.events.some(isType("assistant.message")));
  const starts = JSON.parse(readFileSync(path.join(rt.home, "session-state", bare.session.sessionId, "scripted-runtime.json"), "utf8")).starts;
  assert.equal(starts[0].options.interaction, undefined);

  const failing = await newSession(client, freshDir(), { interaction: { onUserInputRequest: () => { throw new Error("nope"); } } });
  await failing.session.send({ prompt: "go" });
  await failing.rec.waitFor(isType("session.idle"));
  const completed = failing.rec.events.find(isType("user_input.completed")).data;
  assert.deepEqual(Object.keys(completed), ["requestId"]);
  const tool = failing.rec.events.find(isType("tool.execution_complete")).data;
  assert.equal(tool.success, false);
  assert.match(tool.error.message, /Request userInput\.request failed with message: nope/);
  const [recorded] = answersOf(rt.home, failing.session.sessionId);
  assert.match(recorded.error, /Request userInput\.request failed with message: nope/);
});

const PLAN = { summary: "- Make hello.txt", planContent: "# Plan\n\n1. Make it.", toolCallId: "p1" };
const PLANNING = [{ planExit: PLAN }, { u: text("m9", "next") }, { end: "end_turn" }];
const startsOf = (home, id) => JSON.parse(readFileSync(path.join(home, "session-state", id, "scripted-runtime.json"), "utf8")).starts;

test("a planExit step: exit_plan_mode, exit_plan_mode.requested, the handler gets the request as the SDK gives it; an approval changes the mode, completes the request and the tool, and is recorded", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PLANNING] }) });
  const asked = [];
  const decide = (request, invocation) => (asked.push({ request, invocation }), { approved: true, selectedAction: "interactive" });
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { interaction: { onExitPlanModeRequest: decide } });
  await session.rpc.mode.set({ mode: "plan" });
  const from = rec.events.length;
  await session.send({ prompt: "go" });
  const i = await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from, i + 1).slice(-13), [
    "assistant.turn_start", "assistant.message", "tool.execution_start", "exit_plan_mode.requested", "exit_plan_mode.completed", "session.mode_changed", "tool.execution_complete",
    "assistant.turn_end", "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const at = (type) => rec.events.slice(from).find(isType(type));
  // the shapes of fixture plan-mode
  assert.deepEqual(at("tool.execution_start").data, { toolCallId: "p1", toolName: "exit_plan_mode", arguments: { summary: PLAN.summary, recommendedAction: "interactive" }, toolTitle: "Plan ready for review", turnId: "0" });
  const requested = at("exit_plan_mode.requested");
  assert.equal(requested.ephemeral, true);
  const { requestId } = requested.data;
  assert.deepEqual(requested.data, { requestId, summary: PLAN.summary, actions: ["autopilot", "interactive", "exit_only"], recommendedAction: "interactive", toolCallId: "p1", planContent: PLAN.planContent });
  assert.deepEqual(asked, [{ request: { summary: PLAN.summary, planContent: PLAN.planContent, actions: ["autopilot", "interactive", "exit_only"], recommendedAction: "interactive", requestId }, invocation: { sessionId: session.sessionId } }]);
  assert.deepEqual(at("exit_plan_mode.completed").data, { approved: true, selectedAction: "interactive", requestId });
  assert.equal(at("exit_plan_mode.completed").ephemeral, true);
  assert.deepEqual(at("session.mode_changed").data, { previousMode: "plan", newMode: "interactive" });
  assert.equal(await session.rpc.mode.get(), "interactive");
  assert.deepEqual(rec.events.slice(from).find(isType("session.idle")).data, { mode: "interactive" });
  const done = at("tool.execution_complete").data;
  assert.equal(done.success, true);
  assert.match(done.result.content, /^Plan approved\./);
  assert.deepEqual(answersOf(rt.home, session.sessionId), [{ requestId, summary: PLAN.summary, result: { approved: true, selectedAction: "interactive" } }]);
  // the fake SDK sends the handler as the real one does
  assert.deepEqual(startsOf(rt.home, session.sessionId)[0].options.interaction, { requestUserInput: false, requestExitPlanMode: true });
});

test("a planExit step kept with feedback: the fixture's words, the mode stays plan; the action names the mode an approval leaves for", async (t) => {
  const autopilot = [{ planExit: { ...PLAN, actions: ["autopilot", "exit_only"], recommendedAction: "autopilot" } }, { end: "end_turn" }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PLANNING, autopilot, autopilot] }) });
  const answers = [{ approved: false, feedback: "Add a test step." }, { approved: true, selectedAction: "autopilot" }];
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { interaction: { onExitPlanModeRequest: () => answers.shift() } });
  await session.rpc.mode.set({ mode: "plan" });
  let from = rec.events.length;
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"), from);
  const kept = rec.events.slice(from);
  const { requestId } = kept.find(isType("exit_plan_mode.requested")).data;
  assert.deepEqual(kept.find(isType("exit_plan_mode.completed")).data, { approved: false, feedback: "Add a test step.", requestId });
  assert.deepEqual(kept.find(isType("tool.execution_complete")).data.result, {
    content: "Plan not approved. User feedback:\n\nAdd a test step.\n\nPlease update the plan based on this feedback and try again.",
    detailedContent: "📝 Plan changes requested",
  });
  assert.ok(!kept.some(isType("session.mode_changed")));
  assert.equal(await session.rpc.mode.get(), "plan");
  from = rec.events.length;
  await session.send({ prompt: "again" });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.events.slice(from).find(isType("session.mode_changed")).data, { previousMode: "plan", newMode: "autopilot" });
});

test("Stop during a plan exit: exit_plan_mode.completed without a decision, then the abort; nothing more plays, a late answer is recorded", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PLANNING] }) });
  let decide;
  const waiting = new Promise((r) => (decide = r));
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { interaction: { onExitPlanModeRequest: () => waiting } });
  await session.rpc.mode.set({ mode: "plan" });
  await session.send({ prompt: "go" });
  const i = await rec.waitFor(isType("exit_plan_mode.requested"));
  const { requestId } = rec.events[i].data;
  await sleep(100);
  assert.ok(!rec.events.slice(i).some(isType("assistant.message")), "the step after planExit came before the decision");
  await session.abort();
  await rec.waitFor(isType("session.idle"), i);
  assert.deepEqual(rec.types(i), [
    "exit_plan_mode.requested", "exit_plan_mode.completed", "abort", "session.info", "agent.interrupted", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  assert.deepEqual(rec.events.slice(i).find(isType("exit_plan_mode.completed")).data, { requestId });
  decide({ approved: false });
  for (const end = Date.now() + 5000; answersOf(rt.home, session.sessionId)?.length !== 1 && Date.now() < end; ) await sleep(20);
  assert.deepEqual(answersOf(rt.home, session.sessionId), [{ requestId, summary: PLAN.summary, result: { approved: false } }]);
  await sleep(100);
  assert.ok(!rec.events.slice(i).some((e) => e.type === "tool.execution_complete" || e.type === "session.mode_changed"), "the answer after the Stop completed the tool");
  assert.equal(await session.rpc.mode.get(), "plan");
});

test("a planExit step for a session without the handler plays nothing; a handler that throws fails the tool", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [PLANNING, PLANNING] }) });
  const client = await rt.connect();
  const bare = await newSession(client, freshDir(), { interaction: { onUserInputRequest: () => ({ answer: "", wasFreeform: false }) } });
  await bare.session.send({ prompt: "go" });
  await bare.rec.waitFor(isType("session.idle"));
  assert.ok(!bare.rec.events.some((e) => e.type.startsWith("exit_plan_mode.") || e.type.startsWith("tool.")), bare.rec.types().join(", "));
  assert.ok(bare.rec.events.some(isType("assistant.message")));
  assert.deepEqual(startsOf(rt.home, bare.session.sessionId)[0].options.interaction, { requestUserInput: true });
  // a request that reached such a session anyway: the SDK approves it itself (session.js _handleExitPlanModeRequest)
  assert.deepEqual(await bare.session._handleExitPlanModeRequest({ summary: "S", actions: ["interactive"], recommendedAction: "interactive" }), { approved: true });

  const failing = await newSession(client, freshDir(), { interaction: { onExitPlanModeRequest: () => { throw new Error("nope"); } } });
  await failing.session.send({ prompt: "go" });
  await failing.rec.waitFor(isType("session.idle"));
  assert.deepEqual(Object.keys(failing.rec.events.find(isType("exit_plan_mode.completed")).data), ["requestId"]);
  const tool = failing.rec.events.find(isType("tool.execution_complete")).data;
  assert.equal(tool.success, false);
  assert.match(tool.error.message, /Request exitPlanMode\.request failed with message: nope/);
  const [recorded] = answersOf(rt.home, failing.session.sessionId);
  assert.match(recorded.error, /Request exitPlanMode\.request failed with message: nope/);
});

test("Stop during a message stores no partial message (fixture abort 45-61)", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ u: text("m1", "before") }, { wait: 5000 }, { u: text("m1", "after") }]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("assistant.message_delta"));
  const started = Date.now();
  await session.abort();
  assert.ok(Date.now() - started < 1000);
  await rec.waitFor(isType("session.idle"));
  assert.ok(!rec.events.some(isType("assistant.message")), "a partial message was sent");
  assert.ok(!(await session.getEvents()).some(isType("assistant.message")));
  assert.ok(!readHistory(rt.home, session.sessionId).some(isType("assistant.message")), "a partial message was stored");
});

const SLOW = [{ u: text("s1", "slow") }, { wait: 400 }, { end: "end_turn" }];
const QUICK = (id) => [{ u: text(id, id) }, { end: "end_turn" }];

test("a send during a turn is queued and runs when the turn ends, with no idle between; its messages name it, or the first prompt when sent immediate", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [SLOW, QUICK("q1"), QUICK("q2")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const first = await session.send({ prompt: "first", clientTurnId: "c1" });
  await rec.waitFor(isType("assistant.message_delta"), from);
  const second = await session.send({ prompt: "second", clientTurnId: "c2", mode: "immediate" });
  const third = await session.send({ prompt: "third", clientTurnId: "c3", mode: "enqueue" });
  // the one sent immediate waits in the steering lane (rpc.d.ts QueuePendingItemsResult.steeringMessages, task 4.7)
  const pending = await session.rpc.queue.pendingItems();
  assert.deepEqual(pending.items.map((i) => i.messageId), [third]);
  assert.deepEqual(pending.steeringMessages, ["second"]);
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from), [
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "assistant.turn_end",
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "assistant.turn_end",
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const users = rec.events.slice(from).filter(isType("user.message"));
  assert.deepEqual(users.map((e) => [e.data.messageId, e.data.clientTurnId, e.data.delivery]), [[first, "c1", "idle"], [second, "c2", "queued"], [third, "c3", "queued"]]);
  // fixture queue: the prompt sent immediate (221) names the first prompt, the one sent enqueue (252) itself
  assert.deepEqual(rec.events.slice(from).filter(isType("assistant.message")).map((e) => e.data.originatingMessageId), [first, first, third]);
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

// ---- mode "immediate": the steering lane (task 4.7) --------------------------------------------------------------

// a turn with a tool round, then a model call: the call after the tool takes what waits in the steering lane.
// Measured (fixture steering-immediate): where the message is taken and its delivery. The double's guesses, asserted
// here as the double's behaviour, not the runtime's: the clientTurnId echo on a steering message (the probe sent none),
// where its steps play, and that queue.clear() empties the lane (backlog 2026-12-04-sdk-native-queue-deferred.md, A1).
const TOOL_TURN = [{ u: call }, { wait: 400 }, { u: done }, { u: text("m1", "after the tool") }, { end: "end_turn" }];

test("immediate during a turn with a tool round: injected at the next model call as delivery steering; its steps play inside that turn; one idle", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [TOOL_TURN, [{ u: text("m2", "noted") }]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const first = await session.send({ prompt: "first", clientTurnId: "c1" });
  await rec.waitFor(isType("tool.execution_start"), from);
  const second = await session.send({ prompt: "steer", clientTurnId: "c2", mode: "immediate" });
  const pending = await session.rpc.queue.pendingItems();
  assert.deepEqual([pending.items, pending.steeringMessages], [[], ["steer"]], "it waits in the steering lane, not in the queue");
  await rec.waitFor(isType("session.idle"), from);
  // fixture steering-immediate 29-36: the tool's end, the next model call's turn, then the steering message
  assert.deepEqual(rec.types(from), [
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "tool.execution_start", "tool.execution_complete", "assistant.turn_end",
    "assistant.turn_start", "user.message", "assistant.message", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  const users = rec.events.slice(from).filter(isType("user.message"));
  assert.deepEqual(users.map((e) => [e.data.messageId, e.data.clientTurnId, e.data.delivery]), [[first, "c1", "idle"], [second, "c2", "steering"]]);
  assert.equal(users[1].data.turnId, "1", "a user message of the model call that took it");
  const lane = rec.events.findIndex((e, i) => i > rec.events.indexOf(users[0]) && e.type === "pending_messages.modified" && i < rec.events.indexOf(users[1]));
  assert.ok(lane > 0, "the lane's change before the steering message");
  // the running prompt's text, then the steered one's steps, all in the first prompt's chain of turns
  const answers = rec.events.slice(from).filter((e) => e.type === "assistant.message" && e.data.content);
  assert.deepEqual(answers.map((e) => [e.data.content, e.data.originatingMessageId]), [["after the tool", first], ["noted", first]]);
  assert.deepEqual((await session.rpc.queue.pendingItems()).steeringMessages, []);
  assert.equal(readHistory(rt.home, session.sessionId).filter((e) => e.type === "user.message" && e.data.delivery === "steering").length, 1, "stored as the runtime stores it");
});

test("two immediate messages during one tool round: the next model call takes both, in the order sent; their steps play in that order", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [TOOL_TURN, [{ u: text("m2", "one") }], [{ u: text("m3", "two") }]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const first = await session.send({ prompt: "first" });
  await rec.waitFor(isType("tool.execution_start"), from);
  const one = await session.send({ prompt: "steer one", mode: "immediate" });
  const two = await session.send({ prompt: "steer two", mode: "immediate" });
  assert.deepEqual((await session.rpc.queue.pendingItems()).steeringMessages, ["steer one", "steer two"]);
  await rec.waitFor(isType("session.idle"), from);
  const users = rec.events.slice(from).filter(isType("user.message"));
  assert.deepEqual(users.map((e) => [e.data.messageId, e.data.delivery]), [[first, "idle"], [one, "steering"], [two, "steering"]]);
  const answers = rec.events.slice(from).filter((e) => e.type === "assistant.message" && e.data.content).map((e) => e.data.content);
  assert.deepEqual(answers, ["after the tool", "one", "two"]);
  assert.equal(rec.events.slice(from).filter(isType("assistant.idle")).length, 1, "one turn");
});

test("immediate in a turn without a model call after it (text only): runs as a queued prompt of its own after the turn, ahead of the queue", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [SLOW, QUICK("q1"), QUICK("q2")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const first = await session.send({ prompt: "first" });
  await rec.waitFor(isType("assistant.message_delta"), from);
  const queued = await session.send({ prompt: "queued", mode: "enqueue" });
  const steer = await session.send({ prompt: "steer", mode: "immediate" });
  await rec.waitFor(isType("session.idle"), from);
  // fixture queue: the immediate one (sent after the enqueued one) ran first, delivered as queued
  const users = rec.events.slice(from).filter(isType("user.message"));
  assert.deepEqual(users.map((e) => [e.data.messageId, e.data.delivery]), [[first, "idle"], [steer, "queued"], [queued, "queued"]]);
  assert.equal(rec.events.slice(from).filter(isType("assistant.idle")).length, 1, "no idle between the turns");
});

test("queue.clear empties the steering lane: a message still waiting there never comes", async (t) => {
  // the double's guess (the types say "all pending queued items"; no run had a steering message waiting): A1
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [TOOL_TURN, QUICK("q1")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("tool.execution_start"));
  await session.send({ prompt: "steer", mode: "immediate" });
  await session.rpc.queue.clear();
  assert.deepEqual((await session.rpc.queue.pendingItems()).steeringMessages, []);
  await rec.waitFor(isType("session.idle"));
  assert.equal(rec.events.filter(isType("user.message")).length, 1);
  assert.ok(!rec.events.some((e) => e.type === "assistant.message" && e.data.content === "q1"));
});

test("immediate while the session is idle is a plain send (delivery idle)", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [QUICK("q1")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const id = await session.send({ prompt: "alone", mode: "immediate" });
  await rec.waitFor(isType("session.idle"));
  assert.deepEqual(rec.events.filter(isType("user.message")).map((e) => [e.data.messageId, e.data.delivery]), [[id, "idle"]]);
});

test("a send() still being admitted is cut off by queue.clear() and by abort(), in the runtime's words", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ sendDelay: 300, prompts: [QUICK("a"), QUICK("b"), QUICK("c")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const cut = session.send({ prompt: "first" });
  await sleep(50);
  assert.equal(await session.rpc.queue.clear(), null);
  await assert.rejects(cut, (e) => e.message === "Request session.send failed with message: Plugin admission was canceled");
  const aborted = session.send({ prompt: "second" });
  await sleep(50);
  await session.abort();
  await assert.rejects(aborted, /Plugin admission was canceled/);
  // one that is let in runs as usual
  await session.send({ prompt: "third" });
  await rec.waitFor(isType("session.idle"));
  assert.deepEqual(rec.events.filter(isType("user.message")).map((e) => e.data.content), ["third"]);
});

const LONG = [{ u: text("s1", "slow") }, { wait: 5000 }, { end: "end_turn" }];

test("interruptMainTurn with flushQueued: interrupted call, turn end, abort user_abort, cancellation, then the queued prompt's turn without idle", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [LONG, QUICK("q1")] }) });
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
  // no partial message is stored (fixture interrupt-queued 57-63)
  assert.deepEqual(rec.types(from), [
    "agent.interrupted", "assistant.turn_end", "abort", "session.info",
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  assert.deepEqual(rec.events.slice(from).find(isType("abort")).data, { reason: "user_abort" });
  assert.equal(rec.events.slice(from).find(isType("user.message")).data.messageId, second);
  // the queued prompt's messages name it (fixture interrupt-queued 87)
  assert.equal(rec.events.slice(from).find(isType("assistant.message")).data.originatingMessageId, second);
});

test("interruptMainTurn without flushQueued clears the queue as a plain abort does; the session goes on", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [LONG, QUICK("q1"), QUICK("q2")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("assistant.message_delta"));
  await session.send({ prompt: "second", mode: "enqueue" });
  const from = rec.events.length;
  assert.deepEqual(await session.rpc.interruptMainTurn({}), { interrupted: true });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from), ["agent.interrupted", "assistant.turn_end", "abort", "session.info", "assistant.idle", "session.idle"]);
  assert.deepEqual(rec.events.at(-1).data, { aborted: true, mode: "interactive" });
  assert.deepEqual((await session.rpc.queue.pendingItems()).items, []);
  const next = rec.events.length;
  await session.send({ prompt: "third" });
  await rec.waitFor(isType("session.idle"), next);
  assert.equal(rec.events.slice(next).find(isType("assistant.message")).data.content, "q2");
});

test("an error step first: session.error names the prompt, then idle; the prompt never becomes a user.message", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ error: 'Model "x" is not available.' }], QUICK("q1")] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const from = rec.events.length;
  const messageId = await session.send({ prompt: "first" });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from), ["session.error", "assistant.idle", "session.idle"]);
  assert.deepEqual(rec.events[from].data, { errorType: "query", message: 'Model "x" is not available.', originatingMessageId: messageId });
  const next = rec.events.length;
  await session.send({ prompt: "second" });
  await rec.waitFor(isType("session.idle"), next);
  assert.equal(rec.events.slice(next).find(isType("assistant.message")).data.content, "q1");
});

test("an { e } step sends the event as given, with id, timestamp and parent; a stored one reaches the history", async (t) => {
  const stored = { type: "system.notification", data: { kind: { type: "shell_completed", shellId: "1" } } };
  const owned = { type: "subagent.started", data: { toolCallId: "t9", agentName: "explore" }, agentId: "a-1" };
  const passing = { type: "session.background_tasks_changed", data: {}, ephemeral: true };
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ e: stored }, { e: passing }, { e: owned }, { end: "end_turn" }]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"));
  const note = rec.events.find(isType("system.notification"));
  assert.deepEqual([note.data, note.ephemeral], [stored.data, undefined]);
  const sub = rec.events.find(isType("subagent.started"));
  assert.equal(sub.agentId, "a-1");
  assert.equal(sub.parentId, note.id, "the ephemeral event between them is no parent");
  const history = readHistory(rt.home, session.sessionId).map((e) => e.type);
  assert.ok(history.includes("system.notification") && history.includes("subagent.started"));
  assert.ok(!history.includes("session.background_tasks_changed"));
});

const select = (id, currentValue, values, describe = (v) => ({ name: v ? v.toUpperCase() : "Default" })) => ({ id, name: id, type: "select", currentValue, options: values.map((v) => ({ value: v, ...describe(v) })) });
const MODELS = select("model", "m-a", ["m-a", "m-b", "small"], (v) => ({
  name: v.toUpperCase(),
  description: v === "small" ? "Lightweight · Low cost" : "Versatile · Medium cost",
  _meta: { copilotUsage: v === "small" ? "0.33x" : "1x", copilotEnablement: "enabled" },
}));

test("config options: the model list, model switches as the runtime reports them, mode, agent, permissions; refuse", async (t) => {
  const home = freshDir("home");
  const rt = await startRuntime(t, {
    home,
    scenario: scenarioFile({
      configOptions: [select("mode", "interactive", ["interactive", "plan"]), MODELS, select("reasoning_effort", "medium", ["low", "medium", "high"]), select("agent", "", ["", "limited", "open"]), select("allow_all", "off", ["off", "auto", "on"])],
      agentTools: { limited: ["read"] },
      refuse: { model: ["small"], mode: ["autopilot"] },
    }),
  });
  const client = await rt.connect();
  const models = await client.listModels();
  assert.deepEqual(models.map((m) => [m.id, m.name, m.policy.state, m.modelPickerCategory, m.modelPickerPriceCategory, m.billing?.multiplier]), [
    ["m-a", "M-A", "enabled", "versatile", "medium", 1], ["m-b", "M-B", "enabled", "versatile", "medium", 1], ["small", "SMALL", "enabled", "lightweight", "low", 0.33],
  ]);
  assert.deepEqual([models[0].supportedReasoningEfforts, models[0].defaultReasoningEffort], [["low", "medium", "high"], "medium"]);
  const { session, rec } = await newSession(client, freshDir());
  const rpc = session.rpc;
  assert.equal(rec.events[0].data.selectedModel, "m-a");
  assert.deepEqual(await rpc.model.getCurrent(), { modelId: "m-a" });
  // the session's model catalog first (design 4.5, [run]): a switch with requireAvailable needs it
  await rpc.model.list({});

  // [run] spec2.log A: the event carries what was passed; an effort-only switch keeps the tier; a model-only switch
  // drops it (contextTier: null)
  let from = rec.events.length;
  const applied = await rpc.model.switchTo({ modelId: "m-b", contextTier: "long_context", requireAvailable: true });
  assert.deepEqual([applied.status, applied.modelState], ["applied", { modelId: "m-b", contextTier: "long_context" }]);
  await rpc.model.switchTo({ modelId: "m-b", reasoningEffort: "high" });
  assert.deepEqual(await rpc.model.getCurrent(), { modelId: "m-b", reasoningEffort: "high", contextTier: "long_context" });
  await rpc.model.switchTo({ modelId: "m-a" });
  assert.deepEqual(await rpc.model.getCurrent(), { modelId: "m-a", reasoningEffort: "high" });
  assert.deepEqual(rec.events.slice(from).map((e) => [e.type, e.data]), [
    ["session.model_change", { source: "sdk", contextTier: "long_context", previousModel: "m-a", newModel: "m-b", reasoningEffort: null }],
    ["session.model_change", { source: "sdk", previousModel: "m-b", newModel: "m-b", reasoningEffort: "high" }],
    ["session.model_change", { source: "sdk", contextTier: null, previousModel: "m-b", newModel: "m-a", previousReasoningEffort: "high", reasoningEffort: "high" }],
  ]);
  // [run] spec6b.log: a switch that names the tier the session has, with an effort, sends no tier key
  from = rec.events.length;
  await rpc.model.switchTo({ modelId: "m-a", contextTier: "long_context" });
  await rpc.model.switchTo({ modelId: "m-a", contextTier: "long_context", reasoningEffort: "low" });
  assert.deepEqual(rec.events.slice(from).map((e) => e.data.contextTier === undefined ? "no key" : e.data.contextTier), ["long_context", "no key"]);
  // [run] CLI 1.0.119: a model the catalog does not have is cancelled, not thrown; the answer names the model that runs
  from = rec.events.length;
  assert.deepEqual(await rpc.model.switchTo({ modelId: "nope", requireAvailable: true }), { status: "cancelled", deferred: false, modelId: "m-a", modelState: { modelId: "m-a", reasoningEffort: "low", contextTier: "long_context" } });
  assert.equal(rec.events.length, from, "a cancelled switch sends no event");
  await assert.rejects(rpc.model.switchTo({ contextTier: "default" }), /missing string parameter 'modelId'/);
  from = rec.events.length;
  const refused = await rpc.model.switchTo({ modelId: "small", requireAvailable: true });
  assert.equal(refused.status, "confirmation_required");
  assert.equal(rec.events.length, from, "a refused switch sends no event");

  assert.equal(await rpc.mode.get(), "interactive");
  assert.equal((await rpc.mode.set({ mode: "plan" })).modeApplied, true);
  assert.equal(await rpc.mode.get(), "plan");
  assert.deepEqual(rec.events.at(-1).data, { previousMode: "interactive", newMode: "plan" });
  const notApplied = await rpc.mode.set({ mode: "autopilot" });
  assert.deepEqual([notApplied.status, notApplied.modeApplied, typeof notApplied.confirmation.targetLimit], ["confirmation_required", false, "number"]);

  assert.deepEqual((await rpc.agent.list()).agents.map((a) => [a.name, a.displayName]), [["limited", "LIMITED"], ["open", "OPEN"]]);
  assert.deepEqual(await rpc.agent.getCurrent(), { agent: null });
  assert.equal((await rpc.agent.select({ name: "limited" })).agent.name, "limited");
  await rpc.agent.deselect();
  await rpc.agent.select({ name: "open" });
  assert.deepEqual(rec.events.filter((e) => e.type.startsWith("subagent.")).map((e) => [e.type, e.data, e.agentId]), [
    ["subagent.selected", { agentName: "limited", agentDisplayName: "LIMITED", tools: ["read"] }, undefined],
    ["subagent.deselected", {}, undefined],
    ["subagent.selected", { agentName: "open", agentDisplayName: "OPEN" }, undefined],
  ]);
  // the history file has them with the ids the client saw (the reply fallback reads the agent's tools there), once
  // the first turn has stored the session with what came before it
  assert.equal(existsSync(historyFile(home, session.sessionId)), false, "nothing stored before the first turn");
  const turn = rec.events.length;
  await session.send({ prompt: "store it" });
  await rec.waitFor(isType("session.idle"), turn);
  const file = readHistory(home, session.sessionId);
  assert.deepEqual(file.filter((e) => e.type.startsWith("subagent.")).map((e) => e.id), rec.events.filter((e) => e.type.startsWith("subagent.")).map((e) => e.id));

  assert.deepEqual(await rpc.permissions.getCapabilities(), { assistedApproval: true, bypassPermissions: true });
  assert.deepEqual(await rpc.permissions.getMode(), { mode: "manual" });
  assert.deepEqual(await rpc.permissions.setMode({ mode: "allow-all" }), { success: true, mode: "allow-all" });
  assert.deepEqual(rec.events.at(-1).data, { previousMode: "manual", mode: "allow-all" });
});

test("overflow: a switch the conversation does not fit asks for a decision; cancel changes nothing, compact compacts then switches, long_context applies; every switchTo is recorded", async (t) => {
  const home = freshDir("home");
  const rt = await startRuntime(t, {
    home,
    scenario: scenarioFile({
      configOptions: [MODELS],
      refuse: { model: ["m-b"] },
      overflow: { tokens: 136000, limits: { small: 128000 }, longContext: { small: 400000 }, compactedTokens: 22000 },
      prompts: [[{ u: { sessionUpdate: "usage_update", used: 136000, size: 200000 } }, { u: text("a1", "big") }, { end: "end_turn" }]],
    }),
  });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const rpc = session.rpc;
  await rpc.model.list({});
  // the figures of the conversation before a turn: the scenario's tokens; the long window only where it holds them
  const asked = await rpc.model.switchTo({ modelId: "small", requireAvailable: true });
  assert.deepEqual(asked, { status: "confirmation_required", modelId: "small", confirmation: { targetModelDisplayName: "SMALL", currentTokens: 136000, targetLimit: 128000, longContextLimit: 400000 } });
  // refuse.model asks always, with the made-up limit and no long window
  assert.deepEqual((await rpc.model.switchTo({ modelId: "m-b" })).confirmation, { targetModelDisplayName: "M-B", currentTokens: 136000, targetLimit: 128000 });
  let from = rec.events.length;
  assert.deepEqual(await rpc.model.switchTo({ modelId: "small", compactionDecision: "cancel", requireAvailable: true }), { status: "cancelled", deferred: false, modelId: "m-a", modelState: { modelId: "m-a" } });
  await assert.rejects(rpc.model.switchTo({ modelId: "small", compactionDecision: "later" }), /Unknown compactionDecision: later/);
  assert.equal(rec.events.length, from, "neither sends an event");
  assert.deepEqual(await rpc.model.getCurrent(), { modelId: "m-a" });

  // a turn's usage figure is the conversation's size from then on
  await session.send({ prompt: "fill" });
  await rec.waitFor(isType("session.idle"), from);
  // long_context, as the CLI's picker does it: the switch again with the tier and no decision
  from = rec.events.length;
  const long = await rpc.model.switchTo({ modelId: "small", contextTier: "long_context", requireAvailable: true });
  assert.deepEqual([long.status, long.modelState], ["applied", { modelId: "small", contextTier: "long_context" }]);
  assert.deepEqual(rec.types(from), ["session.model_change"]);
  await rpc.model.switchTo({ modelId: "m-a", requireAvailable: true });

  // compact: the compaction's events (stored, but the usage figure), the smaller conversation, then the switch
  from = rec.events.length;
  const compacted = await rpc.model.switchTo({ modelId: "small", compactionDecision: "compact", requireAvailable: true });
  assert.deepEqual([compacted.status, compacted.modelState], ["applied", { modelId: "small" }]);
  assert.deepEqual(rec.types(from), ["session.compaction_start", "session.compaction_complete", "session.usage_info", "session.model_change"]);
  const [start, complete, usage] = rec.events.slice(from);
  assert.deepEqual([start.data.trigger, start.data.switchTargetModel, start.data.model, start.data.currentTokens, start.data.tokenLimit], ["model_switch", "small", "m-a", 136000, 128000]);
  assert.deepEqual([complete.data.success, complete.data.trigger, complete.data.preCompactionTokens, complete.data.postCompactionTokens], [true, "model_switch", 136000, 22000]);
  assert.deepEqual([usage.ephemeral, usage.data.currentTokens, usage.data.tokenLimit], [true, 22000, 128000]);
  assert.equal(start.ephemeral, undefined, "the compaction is stored");
  // the smaller conversation fits the window now: no question
  await rpc.model.switchTo({ modelId: "m-a", requireAvailable: true });
  assert.equal((await rpc.model.switchTo({ modelId: "small", requireAvailable: true })).status, "applied");

  // every switchTo as it came, the refused and the failed ones included
  const { switches } = JSON.parse(readFileSync(path.join(home, "session-state", session.sessionId, "scripted-runtime.json"), "utf8"));
  assert.deepEqual(switches.map((p) => [p.modelId, p.compactionDecision ?? p.contextTier ?? "-"]), [
    ["small", "-"], ["m-b", "-"], ["small", "cancel"], ["small", "later"], ["small", "long_context"], ["m-a", "-"], ["small", "compact"], ["m-a", "-"], ["small", "-"],
  ]);
});

test("overflow: a compaction takes compactMs, and an abort meanwhile does not end it", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS], refuse: { model: ["small"] }, overflow: { compactMs: 300 } }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  await session.rpc.model.list({});
  const from = rec.events.length;
  const started = Date.now();
  const compacting = session.rpc.model.switchTo({ modelId: "small", compactionDecision: "compact", requireAvailable: true });
  await rec.waitFor(isType("session.compaction_start"), from);
  await session.abort();
  assert.equal((await compacting).status, "applied");
  assert.ok(Date.now() - started >= 280, "the compaction took its time");
  assert.deepEqual(rec.types(from).filter((type) => type !== "abort"), ["session.compaction_start", "session.compaction_complete", "session.usage_info", "session.model_change"]);
});

test("a switch during a turn is deferred: the state before in the answer, one model_change per switch after the turn's end, each as of its call", async (t) => {
  const turn = [{ u: text("w1", "working") }, { wait: 400 }, { end: "end_turn" }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS], prompts: [turn, turn] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { inference: { contextTier: "long_context" } });
  const rpc = session.rpc;
  let from = rec.events.length;
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("assistant.message_delta"), from);
  const before = { modelId: "m-a", contextTier: "long_context" };
  // [run] spec6b.log H: a tier change, then an effort change; the second was resolved with the old tier
  const tier = await rpc.model.switchTo({ modelId: "m-a", contextTier: "default" });
  const effort = await rpc.model.switchTo({ modelId: "m-a", reasoningEffort: "high" });
  assert.deepEqual([tier.status, tier.deferred, tier.queueId, tier.modelState], ["applied", true, "1", before]);
  assert.deepEqual([effort.deferred, effort.queueId, effort.modelState], [true, "2", before]);
  assert.deepEqual(await rpc.model.getCurrent(), before, "getCurrent() does not change before the turn ends");
  assert.ok(!rec.events.slice(from).some(isType("session.model_change")));
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from).slice(-5), ["assistant.turn_end", "session.model_change", "session.model_change", "assistant.idle", "session.idle"]);
  assert.deepEqual(rec.events.slice(from).filter(isType("session.model_change")).map((e) => e.data), [
    { source: "sdk", contextTier: "default", newModel: "m-a", previousModel: "m-a", reasoningEffort: null },
    { source: "sdk", contextTier: "long_context", newModel: "m-a", previousModel: "m-a", reasoningEffort: "high" },
  ]);
  assert.deepEqual(await rpc.model.getCurrent(), { modelId: "m-a", reasoningEffort: "high", contextTier: "long_context" });

  // queue.clear() drops the switches that wait
  from = rec.events.length;
  await session.send({ prompt: "again" });
  await rec.waitFor(isType("assistant.message_delta"), from);
  assert.equal((await rpc.model.switchTo({ modelId: "m-b", contextTier: "long_context" })).deferred, true);
  await rpc.queue.clear();
  await rec.waitFor(isType("session.idle"), from);
  assert.ok(!rec.events.slice(from).some(isType("session.model_change")));
  assert.equal((await rpc.model.getCurrent()).modelId, "m-a");
  // a switch while idle applies at once, and a model change carries the effort over ([run] spec6.log H)
  const idle = await rpc.model.switchTo({ modelId: "m-b", contextTier: "long_context" });
  assert.deepEqual([idle.deferred, idle.modelState], [false, { modelId: "m-b", reasoningEffort: "high", contextTier: "long_context" }]);
});

test("a deferred switch waits in the queue as a command, in call order with the prompts: it applies between them", async (t) => {
  const turn = [{ u: text("w1", "working") }, { wait: 400 }, { end: "end_turn" }];
  const quick = [{ u: text("q", "quick") }, { end: "end_turn" }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS], prompts: [turn, quick, LONG, quick] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const rpc = session.rpc;
  let from = rec.events.length;
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("assistant.message_delta"), from);
  const at = rec.events.length;
  const deferred = await rpc.model.switchTo({ modelId: "m-b" });
  assert.equal(deferred.deferred, true);
  assert.equal(rec.events[at]?.type, "pending_messages.modified", "the queue changed with the switch ([run] spec6b.log H)");
  const second = await session.send({ prompt: "second", mode: "enqueue" });
  assert.deepEqual((await rpc.queue.pendingItems()).items.map((i) => [i.kind, i.id, i.messageId, i.displayText]), [["command", deferred.queueId, undefined, "/model m-b"], ["message", (await rpc.queue.pendingItems()).items[1].id, second, "second"]]);
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.types(from), [
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "assistant.turn_end",
    "session.model_change",
    "user.message", "system.message", "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle",
  ]);
  assert.equal((await rpc.model.getCurrent()).modelId, "m-b", "the second prompt ran on the new model");

  // the same after interruptMainTurn({ flushQueued: true })
  from = rec.events.length;
  await session.send({ prompt: "third" });
  await rec.waitFor(isType("assistant.message_delta"), from);
  await rpc.model.switchTo({ modelId: "m-a" });
  await session.send({ prompt: "fourth", mode: "enqueue" });
  await rpc.interruptMainTurn({ flushQueued: true });
  await rec.waitFor(isType("session.idle"), from);
  const types = rec.types(from);
  const change = types.indexOf("session.model_change");
  assert.deepEqual(types.slice(change - 3, change + 2), ["assistant.turn_end", "abort", "session.info", "session.model_change", "user.message"]);
  assert.equal((await rpc.model.getCurrent()).modelId, "m-a");
});

test("startupModel: a session on no named model learns it at its first prompt, before the user message, with its tier", async (t) => {
  const turn = [{ u: text("a1", "hi") }, { end: "end_turn" }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ configOptions: [select("model", "", ["m-a", "m-b"])], startupModel: "m-b", prompts: [turn, turn] }) });
  const client = await rt.connect();
  assert.deepEqual((await client.listModels()).map((m) => m.id), ["m-a", "m-b"]);
  const { session, rec } = await newSession(client, freshDir(), { inference: { contextTier: "long_context" } });
  assert.equal(rec.events[0].data.selectedModel, undefined);
  assert.deepEqual(await session.rpc.model.getCurrent(), { contextTier: "long_context" });
  let from = rec.events.length;
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"), from);
  const types = rec.types(from);
  assert.deepEqual(types.slice(0, 2), ["session.model_change", "user.message"]);
  assert.deepEqual(rec.events.find(isType("session.model_change")).data, { previousModel: null, newModel: "m-b", source: "startup", contextTier: "long_context" });
  assert.deepEqual(await session.rpc.model.getCurrent(), { modelId: "m-b", contextTier: "long_context" });
  // only once: the second prompt runs on the model
  from = rec.events.length;
  await session.send({ prompt: "again" });
  await rec.waitFor(isType("session.idle"), from);
  assert.ok(!rec.events.slice(from).some(isType("session.model_change")));
});

test("the session's model catalog: none until model.list or a turn, a switch with requireAvailable cancelled before; a resume in a new runtime has none again; catalogReady keeps it", async (t) => {
  // [run] CLI 1.0.119 (design 4.5): the answers measured on a new session and on a session resumed in a fresh runtime
  const home = freshDir("home");
  const cwd = freshDir();
  const turn = [{ u: text("a1", "hi") }, { end: "end_turn" }];
  const sc = scenarioFile({ configOptions: [select("model", "", ["m-a", "m-b"])], startupModel: "m-b", prompts: [turn] });
  const NOT_READY = { catalogReady: false, requiresEnablement: false, claimedEnablement: false };
  const a = await startRuntime(t, { home, scenario: sc });
  const client = await a.connect();
  const { session, rec } = await newSession(client, cwd, { name: "stored at its disconnect" });
  const rpc = session.rpc;
  assert.deepEqual(await rpc.model.startupAdmission({}), NOT_READY);
  const from = rec.events.length;
  assert.deepEqual(await rpc.model.switchTo({ modelId: "m-a", requireAvailable: true }), { status: "cancelled", deferred: false, modelState: {} });
  assert.equal(rec.events.length, from, "nothing changed: no event");
  await client.listModels();
  assert.deepEqual(await rpc.model.startupAdmission({}), NOT_READY, "the account's list does not resolve the session's catalog");
  const list = await rpc.model.list({});
  assert.deepEqual(Object.keys(list), ["list", "modelPriceCategories", "quotaSnapshots", "resolvedAuthLogin", "auto", "providers"], "the keys of the real answer");
  assert.deepEqual(list.list.map((m) => m.id), ["m-a", "m-b"]);
  assert.deepEqual(await rpc.model.startupAdmission({}), { ...NOT_READY, catalogReady: true });
  const applied = await rpc.model.switchTo({ modelId: "m-a", requireAvailable: true });
  assert.deepEqual([applied.status, applied.deferred, applied.modelState], ["applied", false, { modelId: "m-a" }]);
  assert.deepEqual(await rpc.model.startupAdmission({}), { selectedModel: "m-a", ...NOT_READY, catalogReady: true });
  await session.disconnect();
  await a.stop();

  // a new runtime: the resumed session holds its model, not its catalog; a turn resolves it
  const b = await startRuntime(t, { home, scenario: sc });
  const resumed = recorder();
  const again = await (await b.connect()).resumeSession(session.sessionId, { workingDirectory: cwd, permissions: { onRequest: noResult }, events: { onEvent: resumed.onEvent } });
  assert.deepEqual(await again.rpc.model.startupAdmission({}), { selectedModel: "m-a", ...NOT_READY });
  assert.deepEqual(await again.rpc.model.switchTo({ modelId: "m-b", requireAvailable: true }), { status: "cancelled", deferred: false, modelId: "m-a", modelState: { modelId: "m-a" } });
  assert.deepEqual(await again.rpc.model.switchTo({ modelId: "m-b" }).then((r) => r.status), "applied", "without requireAvailable any id applies");
  await again.send({ prompt: "go" });
  await resumed.waitFor(isType("session.idle"));
  assert.equal((await again.rpc.model.startupAdmission({})).catalogReady, true, "a turn resolves it");

  const c = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS], catalogReady: true }) });
  const ready = await newSession(await c.connect(), freshDir());
  assert.equal((await ready.session.rpc.model.startupAdmission({})).catalogReady, true, "the scenario's catalogReady");
  assert.equal((await ready.session.rpc.model.switchTo({ modelId: "m-b", requireAvailable: true })).status, "applied");
});

test("options.update with inference.contextTier sets the tier: getCurrent() reports it, no event; the first turn's startup change carries it", async (t) => {
  const turn = [{ u: text("a1", "hi") }, { end: "end_turn" }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ configOptions: [select("model", "", ["m-a", "m-b"])], startupModel: "m-b", prompts: [turn] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { inference: { contextTier: "default" } });
  assert.deepEqual(await session.rpc.model.getCurrent(), { contextTier: "default" });
  const from = rec.events.length;
  // [run] CLI 1.0.119, a session without a turn: { success: true }, then getCurrent() has the tier, and no event comes
  assert.deepEqual(await session.rpc.options.update({ inference: { contextTier: "long_context" } }), { success: true });
  assert.deepEqual(await session.rpc.model.getCurrent(), { contextTier: "long_context" });
  // an update without the tier leaves it (the double's; not measured on the real runtime)
  assert.deepEqual(await session.rpc.options.update({ instructions: { directories: [] } }), { success: true });
  assert.deepEqual(await session.rpc.model.getCurrent(), { contextTier: "long_context" });
  assert.deepEqual(rec.events.slice(from), [], "no event: answers and events leave in order, so one would have come by now");
  // the first turn starts on it (a guess: it needs a turn to measure)
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.events.find(isType("session.model_change")).data, { previousModel: null, newModel: "m-b", source: "startup", contextTier: "long_context" });
  assert.deepEqual(await session.rpc.model.getCurrent(), { modelId: "m-b", contextTier: "long_context" });
});

test("a switch step: Copilot changes the model state by itself, one root model_change with the source and what changed", async (t) => {
  const steps = [{ switch: { contextTier: "default" } }, { switch: { modelId: "m-b", reasoningEffort: "high", source: "agent" } }, { end: "end_turn" }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS], prompts: [steps] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { inference: { contextTier: "long_context" } });
  const from = rec.events.length;
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(rec.events.slice(from).filter(isType("session.model_change")).map((e) => [e.data, e.agentId]), [
    [{ source: "automatic", contextTier: "default", previousModel: "m-a", newModel: "m-a", reasoningEffort: null }, undefined],
    [{ source: "agent", previousModel: "m-a", newModel: "m-b", reasoningEffort: "high" }, undefined],
  ]);
  assert.deepEqual(await session.rpc.model.getCurrent(), { modelId: "m-b", reasoningEffort: "high", contextTier: "default" });
});

test("the scenario's models option is the model list as given; no auto value means no assisted approval", async (t) => {
  const models = [{ id: "x", name: "X", capabilities: { supports: {}, limits: { max_context_window_tokens: 1 } }, policy: { state: "disabled", terms: "" } }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ models, configOptions: [select("allow_all", "off", ["off", "on"])] }) });
  const client = await rt.connect();
  assert.deepEqual(await client.listModels(), models);
  const { session } = await newSession(client, freshDir());
  assert.equal((await session.rpc.permissions.getCapabilities()).assistedApproval, false);
});

test("a session resumes in a new process with its stored events; the tier follows inference; the options of every start are recorded", async (t) => {
  const home = freshDir("home");
  const cwd = freshDir();
  const prompt = path.join(tmp, `prompt-${dirs}`);
  mkdirSync(path.join(prompt, ".github", "instructions"), { recursive: true });
  writeFileSync(path.join(prompt, ".github", "instructions", "session.instructions.md"), "Be brief.\n");
  const relay = { type: "http", url: "http://127.0.0.1:1/mcp", headers: { "X-Relay-Session": "s1" }, tools: ["*"] };

  const a = await startRuntime(t, { home });
  const first = await newSession(await a.connect(), cwd, { name: "Mine", instructions: { directories: [prompt] }, inference: { contextTier: "long_context" }, mcp: { servers: { relay } }, clientName: "copilot-relay-desktop" });
  assert.equal(first.rec.events[0].data.contextTier, "long_context");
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
  const session = await client.resumeSession(first.session.sessionId, { workingDirectory: cwd, permissions: { onRequest: noResult }, inference: { contextTier: "default" }, events: { onEvent: rec.onEvent } });
  const events = await session.getEvents();
  assert.deepEqual(events.slice(0, stored.length), stored);
  assert.deepEqual(events.slice(stored.length).map((e) => e.type), ["session.shutdown", "session.resume"]);
  assert.equal(events.at(-1).data.contextTier, "default");
  assert.deepEqual(rec.types(), ["session.resume"]);
  assert.equal(rec.events[0].parentId, events.at(-2).id);
  await session.disconnect();
  // [run] spec2.log D: after a plain resume a session on the default tier reports none
  const plain = await client.resumeSession(first.session.sessionId, { workingDirectory: cwd });
  assert.equal("contextTier" in (await plain.getEvents()).at(-1).data, false);
  assert.deepEqual(await plain.rpc.model.getCurrent(), {});
  await plain.disconnect();
  // [run] spec6.log G: a plain resume keeps the tier the session was left with
  await (await client.resumeSession(first.session.sessionId, { workingDirectory: cwd, inference: { contextTier: "long_context" } })).disconnect();
  const kept = await client.resumeSession(first.session.sessionId, { workingDirectory: cwd });
  assert.equal((await kept.getEvents()).at(-1).data.contextTier, "long_context");
  assert.deepEqual(await kept.rpc.model.getCurrent(), { contextTier: "long_context" });
  await kept.disconnect();

  const { starts } = JSON.parse(readFileSync(path.join(home, "session-state", session.sessionId, "scripted-runtime.json"), "utf8"));
  assert.deepEqual(starts.map((s) => [s.kind, s.instructions]), [["create", ["Be brief."]], ["resume", []], ["resume", []], ["resume", []], ["resume", []]]);
  const created = starts[0].options;
  assert.equal(created.workingDirectory, cwd);
  assert.equal(created.name, "Mine");
  assert.equal(created.inference.contextTier, "long_context");
  assert.deepEqual(created.mcp.servers.relay, relay);
  assert.deepEqual(created.permissions, { request: true });
  assert.deepEqual(created.events, { includeSubAgentStreamingEvents: true });

  // the next prompt of the scenario is the session's second, also in the new process
  const r2 = recorder();
  const again = await client.resumeSession(first.session.sessionId, { workingDirectory: cwd, permissions: { onRequest: noResult }, events: { onEvent: r2.onEvent } });
  await again.send({ prompt: "second" });
  await r2.waitFor(isType("permission.requested"));
});

test("fork copies the folder and cuts the file; the source notes it; truncate rewrites; readPersistedEvents pages both ways; delete removes the folder", async (t) => {
  const rt = await startRuntime(t);
  const client = await rt.connect();
  const cwd = freshDir();
  const { session, rec } = await newSession(client, cwd);
  await session.send({ prompt: "first" });
  await rec.waitFor(isType("session.idle"));
  writeFileSync(path.join(rt.home, "session-state", session.sessionId, "workspace.yaml"), "id: x\n"); // a file of Copilot's own
  const file = readHistory(rt.home, session.sessionId);
  const turnStart = file.find(isType("assistant.turn_start"));

  const fork = await client.rpc.sessions.fork({ sessionId: session.sessionId, toEventId: turnStart.id, name: "Fork of it" });
  assert.equal(fork.name, "Fork of it");
  const cut = file.slice(0, file.indexOf(turnStart));
  assert.deepEqual(readHistory(rt.home, fork.sessionId), cut, "a fork keeps the events before the named one, ids included");
  assert.deepEqual((await client.rpc.sessions.readPersistedEvents({ sessionId: fork.sessionId })).events, cut);
  assert.ok(existsSync(path.join(rt.home, "session-state", fork.sessionId, "workspace.yaml")), "the folder was copied");
  const note = readHistory(rt.home, session.sessionId).at(-1);
  assert.deepEqual([note.type, note.data.infoType, note.data.message], ["session.info", "fork", `Forked this session into "Fork of it" (${fork.sessionId}) before event ${turnStart.id}.`]);
  assert.equal(rec.events.at(-1).id, note.id, "the open source session sees the note");
  await assert.rejects(client.rpc.sessions.fork({ sessionId: session.sessionId, toEventId: "no-such-event" }), /not found in session/);

  // paging, forward and backward, each page in the file's order
  const all = readHistory(rt.home, session.sessionId);
  const page = await client.rpc.sessions.readPersistedEvents({ sessionId: session.sessionId, max: 2 });
  assert.deepEqual([page.events, page.hasMore, page.cursorStatus], [all.slice(0, 2), true, "ok"]);
  const next = await client.rpc.sessions.readPersistedEvents({ sessionId: session.sessionId, max: 2, cursor: page.cursor });
  assert.deepEqual(next.events, all.slice(2, 4));
  const back = await client.rpc.sessions.readPersistedEvents({ sessionId: session.sessionId, max: 3, direction: "backward" });
  assert.deepEqual([back.events, back.hasMore], [all.slice(-3), true]);
  const before = await client.rpc.sessions.readPersistedEvents({ sessionId: session.sessionId, max: 3, direction: "backward", cursor: back.cursor });
  assert.deepEqual(before.events, all.slice(-6, -3));

  const user = all.find(isType("user.message"));
  const kept = all.slice(0, all.indexOf(user));
  const from = rec.events.length;
  assert.deepEqual(await session.rpc.history.truncate({ eventId: user.id }), { eventsRemoved: all.length - kept.length });
  assert.deepEqual(readHistory(rt.home, session.sessionId), kept);
  assert.deepEqual(await session.getEvents(), kept.filter((e) => !BOOKKEEPING.includes(e.type)));
  // the rewind, whose parent is the last event kept (fixture history 92); the prompt count goes back with the cut
  const rewind = rec.events[from];
  assert.deepEqual([rewind.type, rewind.data, rewind.parentId], ["session.snapshot_rewind", { upToEventId: user.id, eventsRemoved: all.length - kept.length }, kept.findLast((e) => !BOOKKEEPING.includes(e.type)).id]);
  await session.send({ prompt: "first again" });
  await rec.waitFor(isType("session.idle"), from);
  assert.equal(rec.events.slice(from).find(isType("assistant.message")).data.content, "one two", "the first prompt plays again");

  const listed = async () => (await client.rpc.sessions.list({})).sessions.map((s) => s.sessionId).sort();
  assert.deepEqual(await listed(), [fork.sessionId, session.sessionId].sort());
  await client.deleteSession(fork.sessionId);
  assert.ok(!existsSync(path.join(rt.home, "session-state", fork.sessionId)), "the folder is gone");
  assert.deepEqual(await listed(), [session.sessionId]);
  await assert.rejects(client.resumeSession(fork.sessionId, { workingDirectory: cwd }), /Session not found/);
  await assert.rejects(client.deleteSession(fork.sessionId), /Failed to delete session/);
});

test("checkInUse counts the sessions other connections hold, not the caller's own", async (t) => {
  const rt = await startRuntime(t);
  const holder = await rt.connect();
  const other = await rt.connect();
  const { session } = await newSession(holder, freshDir());
  assert.deepEqual(await holder.rpc.sessions.checkInUse({ sessionIds: [session.sessionId] }), { inUse: [] });
  assert.deepEqual(await other.rpc.sessions.checkInUse({ sessionIds: [session.sessionId, "nobody"] }), { inUse: [session.sessionId] });
});

test("rpc has the real SDK's paths only: a missing one throws the real TypeError; before start() the real error; not a thenable", async (t) => {
  const rt = await startRuntime(t);
  const client = new CopilotClient({ mode: "coding-agent", runtime: RuntimeConnection.forTcp("127.0.0.1", rt.port, { connectionToken: TOKEN }) });
  t.after(() => client.forceStop());
  assert.throws(() => client.rpc, { message: "Client is not connected. Call start() first." });
  await client.start();
  const { createServerRpc } = await import(pathToFileURL(path.join(SDK_DIR, "dist", "generated", "rpc.js")).href);
  const real = createServerRpc({ sendRequest: async () => ({}) });
  let realError;
  try {
    real.nothing.here({});
  } catch (e) {
    realError = e;
  }
  assert.throws(() => client.rpc.nothing.here({}), { name: realError.name, message: realError.message });
  assert.equal(client.rpc.sessions.getMessages, undefined, "a wire name of the class methods is not an rpc path");
  assert.equal(client.rpc.then, undefined);
  assert.equal(await client.rpc, client.rpc, "awaiting rpc gives rpc");
  const { session } = await newSession(client, freshDir());
  assert.equal(session.rpc.then, undefined);
  assert.equal(session.rpc.detach, undefined);
  assert.equal(typeof session.rpc.permissions.getCapabilities, "function");
  // the runtime's own answer to a method it does not have
  const answer = await rawCall(rt.port, "nothing.here");
  assert.deepEqual(answer.error, { code: -32601, message: "Unhandled method nothing.here" });
  await assert.rejects(session.rpc.history.rewind({ eventId: "x" }), (e) => e.code === -32601 && e.message === "Unhandled method session.history.rewind");
});

test("rpc-paths.json was made from the installed SDK version", () => {
  const list = JSON.parse(readFileSync(path.join(FIXTURES, "rpc-paths.json"), "utf8"));
  const installed = JSON.parse(readFileSync(path.join(SDK_DIR, "package.json"), "utf8")).version;
  assert.equal(list.sdkVersion, installed, "run node electron/test/fixtures/sdk/make-rpc-paths.mjs");
  assert.ok(Object.keys(list.server).length > 50 && Object.keys(list.session).length > 100);
});

test("the fake SDK handles one message per macrotask: code after an answer runs before the next event's handler", async (t) => {
  // a runtime of the test's own that writes an answer and an event in one write
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (b) => {
      buffer += b;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if (msg.method === "connect") socket.write(JSON.stringify({ id: msg.id, result: { protocolVersion: 4 } }) + "\n");
        else if (msg.method === "session.create") socket.write(JSON.stringify({ id: msg.id, result: { sessionId: "s1" } }) + "\n");
        else if (msg.method === "ping") {
          const event = { type: "session.idle", data: {}, id: "e1", timestamp: new Date().toISOString(), parentId: null, ephemeral: true };
          socket.write(JSON.stringify({ id: msg.id, result: { message: "pong" } }) + "\n" + JSON.stringify({ method: "session.event", params: { sessionId: "s1", event } }) + "\n");
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const client = new CopilotClient({ runtime: RuntimeConnection.forTcp("127.0.0.1", server.address().port, {}) });
  t.after(async () => {
    await client.forceStop();
    server.close();
  });
  await client.start();
  const order = [];
  let seen;
  const idle = new Promise((r) => (seen = r));
  await client.createSession({ events: { onEvent: (e) => (order.push(e.type), seen()) } });
  await client.ping("x");
  order.push("after ping");
  await idle;
  assert.deepEqual(order, ["after ping", "session.idle"]);
});

test("events of a session whose create has not answered are held for it, and dropped after a while", async (t) => {
  // a runtime of the test's own: an event of session s1 comes before the create's answer, which comes after `delay`
  let delay = 0;
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (b) => {
      buffer += b;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if (msg.method === "connect") socket.write(JSON.stringify({ id: msg.id, result: { protocolVersion: 4 } }) + "\n");
        else if (msg.method === "session.create") {
          const event = { type: "session.start", data: {}, id: "e1", timestamp: new Date().toISOString(), parentId: null };
          socket.write(JSON.stringify({ method: "session.event", params: { sessionId: "s1", event } }) + "\n");
          setTimeout(() => socket.write(JSON.stringify({ id: msg.id, result: { sessionId: "s1" } }) + "\n"), delay);
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const before = CopilotClient.holdEventsMs;
  CopilotClient.holdEventsMs = 100;
  const clients = [];
  t.after(async () => {
    CopilotClient.holdEventsMs = before;
    await Promise.all(clients.map((c) => c.forceStop()));
    server.close();
  });
  const created = async () => {
    const client = new CopilotClient({ runtime: RuntimeConnection.forTcp("127.0.0.1", server.address().port, {}) });
    clients.push(client);
    await client.start();
    const seen = [];
    await client.createSession({ events: { onEvent: (e) => seen.push(e.type) } });
    await sleep(20);
    return seen;
  };
  assert.deepEqual(await created(), ["session.start"], "an event before the answer reaches the new session");
  delay = 300;
  assert.deepEqual(await created(), [], "held longer than holdEventsMs: dropped");
});

test("a resume that fails forgets its session: the events of a later session of that id reach only the later one", async (t) => {
  const home = freshDir("home");
  const cwd = freshDir();
  const a = await startRuntime(t, { home });
  const { session, rec } = await newSession(await a.connect(), cwd);
  await session.send({ prompt: "x" }); // stored: a session without a turn has nothing to resume
  await rec.waitFor(isType("session.idle"));
  await a.stop();
  const b = await startRuntime(t, { home, scenario: scenarioFile({ prompts: [], load: { delay: 150, error: "no luck" } }) });
  const client = await b.connect();
  const failed = recorder();
  const started = Date.now();
  await assert.rejects(client.resumeSession(session.sessionId, { workingDirectory: cwd, events: { onEvent: failed.onEvent } }), /Request session\.resume failed with message: no luck/);
  assert.ok(Date.now() - started >= 140);
  // a new session in the folder takes the same id
  const later = await newSession(client, cwd);
  assert.equal(later.session.sessionId, session.sessionId);
  assert.deepEqual(later.rec.types(), ["session.start"]);
  assert.deepEqual(failed.events, []);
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
  const compacted = await rpc.history.compact({});
  assert.deepEqual([compacted.success, compacted.messagesRemoved], [true, 0]);
  assert.ok(rec.events.some(isType("session.compaction_complete")));

  assert.deepEqual(await rpc.name.get(), { name: null });
  await rpc.name.set({ name: "Renamed" });
  assert.deepEqual(await rpc.name.get(), { name: "Renamed" });
  assert.deepEqual(rec.events.at(-1).data, { title: "Renamed" });
  await assert.rejects(rpc.name.set({ name: "x".repeat(101) }), /between 1 and 100/);
});

test("todosRead: the step after a plan holds until the to-dos were read (plan.readSqlTodos), at most its time", async (t) => {
  const plan = { u: { sessionUpdate: "plan", entries: [{ content: "Read a.txt", status: "pending" }] } };
  const after = (id, ms) => [plan, { todosRead: ms }, { u: text(id, "after") }, { end: "end_turn" }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [after("m1", 5000), after("m2", 300)] }) });
  const client = await rt.connect();
  const { session, rec } = await newSession(client, freshDir());
  const chunk = (id) => (e) => e.data?.messageId === id; // the text step's events
  await session.send({ prompt: "one" });
  await rec.waitFor(isType("session.todos_changed"));
  await sleep(300);
  assert.equal(rec.events.some(chunk("m1")), false, "held while the to-dos are not read");
  const read = Date.now();
  await session.rpc.plan.readSqlTodos();
  await rec.waitFor(chunk("m1"));
  assert.ok(Date.now() - read < 1000, "goes on after the read");
  await rec.waitFor(isType("session.idle"));
  // nobody reads: the step ends after its time
  const from = rec.events.length;
  const sent = Date.now();
  await session.send({ prompt: "two" });
  await rec.waitFor(chunk("m2"), from);
  assert.ok(Date.now() - sent >= 280, "held for its time");
  await session.disconnect();
});

test("commandResults: the scenario's own commands are listed as built-ins, and invoke answers their result as given", async (t) => {
  const rt = await startRuntime(t, {
    scenario: scenarioFile(`{ commandResults: {
      model: { kind: "completed" },
      plan: { kind: "completed", message: "Plan mode on.", mode: "plan" },
      compact: { kind: "completed", message: "Mine." },
      echo: (input) => { if (input === "bad") throw new Error("no echo of bad"); return { kind: "text", text: "echo " + input }; },
    } }`),
  });
  const client = await rt.connect();
  const { session } = await newSession(client, freshDir());
  const rpc = session.rpc;
  const listed = (await rpc.commands.list({ includeBuiltins: true, includeSkills: true })).commands;
  assert.deepEqual(listed.map((c) => c.name), ["compact", "usage", "model", "plan", "echo"], "a built-in of the double's own is listed once");
  assert.deepEqual(listed.find((c) => c.name === "echo"), { name: "echo", description: "Scripted /echo", kind: "builtin", allowDuringAgentExecution: false });
  assert.deepEqual((await rpc.commands.list({ includeBuiltins: false, includeSkills: true })).commands, []);
  assert.deepEqual(await rpc.commands.invoke({ name: "model" }), { kind: "completed" });
  assert.deepEqual(await rpc.commands.invoke({ name: "plan" }), { kind: "completed", message: "Plan mode on.", mode: "plan" });
  assert.deepEqual(await rpc.commands.invoke({ name: "compact" }), { kind: "completed", message: "Mine." }, "the scenario's answer wins");
  assert.deepEqual(await rpc.commands.invoke({ name: "echo", input: "hi" }), { kind: "text", text: "echo hi" });
  await assert.rejects(rpc.commands.invoke({ name: "echo", input: "bad" }), /failed with message: no echo of bad/);
  assert.equal((await rpc.commands.invoke({ name: "usage" })).kind, "text", "the double's own answers stay for the rest");
});

test("messagesRemoved: history.compact and its compaction_complete report that many removed messages", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ messagesRemoved: 4 }) });
  const client = await rt.connect();
  const { session, rec } = await newSession(client, freshDir());
  const done = await session.rpc.history.compact({ customInstructions: "Keep it short." });
  assert.deepEqual([done.success, done.messagesRemoved], [true, 4]);
  assert.equal(rec.events.find(isType("session.compaction_complete")).data.messagesRemoved, 4);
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

/** An MCP server of the test's own with the relay tool adopt_session; calls: the arguments it got. */
async function relayServer(t) {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { z } = await import("zod");
  const calls = [];
  const http = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const mcp = new McpServer({ name: "relay", version: "1" });
    mcp.registerTool("adopt_session", { description: "Adopts a session", inputSchema: { name: z.string() } }, async (args) => {
      calls.push({ args, header: req.headers["x-relay-session"] });
      return { content: [{ type: "text", text: `adopted ${args.name}` }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { http.closeAllConnections?.(); http.close(r); }));
  return { url: `http://127.0.0.1:${http.address().port}/mcp`, calls };
}

test("a relay step calls the relay tool the real way: an MCP tool start, its permission request, the call after approval, then the answer", async (t) => {
  const relay = await relayServer(t);
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ relay: "prompt" }, { end: "end_turn" }], [{ relay: "prompt" }, { end: "end_turn" }]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { mcp: { servers: { relay: { type: "http", url: relay.url, headers: { "X-Relay-Session": "s1" }, tools: ["*"] } } } });
  let from = rec.events.length;
  await session.send({ prompt: "adopt_session worker" });
  const i = await rec.waitFor(isType("permission.requested"), from);
  const announce = rec.events.slice(from).find(isType("assistant.message")).data;
  const start = rec.events.slice(from).find(isType("tool.execution_start")).data;
  const fields = { toolTitle: "adopt_session", mcpServerName: "relay", mcpConfigServerName: "relay", mcpTransport: "http", mcpConfigSource: "user", mcpToolName: "adopt_session" };
  assert.deepEqual(announce.toolRequests, [{ toolCallId: start.toolCallId, name: "relay-adopt_session", arguments: { name: "worker" }, type: "function", toolTitle: "adopt_session", mcpServerName: "relay", mcpToolName: "adopt_session" }]);
  assert.deepEqual(start, { toolCallId: start.toolCallId, toolName: "relay-adopt_session", arguments: { name: "worker" }, ...fields, turnId: "0" });
  const { permissionRequest, promptRequest } = rec.events[i].data;
  assert.deepEqual(permissionRequest, { kind: "mcp", toolCallId: start.toolCallId, serverName: "relay", toolName: "relay-adopt_session", toolTitle: "adopt_session", args: { name: "worker" }, readOnly: false });
  assert.deepEqual(promptRequest, { kind: "mcp", serverName: "relay", toolName: "adopt_session", toolTitle: "adopt_session", args: { name: "worker" }, toolCallId: start.toolCallId });
  await sleep(100);
  assert.deepEqual(relay.calls, [], "the tool ran before the decision");
  await session.rpc.permissions.handlePendingPermissionRequest({ requestId: rec.events[i].data.requestId, result: { kind: "approve-once" } });
  await rec.waitFor(isType("session.idle"), from);
  assert.deepEqual(relay.calls, [{ args: { name: "worker" }, header: "s1" }]);
  assert.deepEqual(rec.types(i), ["permission.requested", "permission.completed", "tool.execution_complete", "assistant.turn_end", "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.idle", "session.idle"]);
  const complete = rec.events.slice(i).find(isType("tool.execution_complete")).data;
  assert.deepEqual([complete.success, complete.result.content], [true, "adopted worker"]);
  assert.equal(rec.events.slice(i).filter(isType("assistant.message")).at(-1).data.content, "adopted worker");

  // a rejected relay tool fails and is not called
  from = rec.events.length;
  await session.send({ prompt: "adopt_session other" });
  const j = await rec.waitFor(isType("permission.requested"), from);
  await session.rpc.permissions.handlePendingPermissionRequest({ requestId: rec.events[j].data.requestId, result: { kind: "reject" } });
  await rec.waitFor(isType("session.idle"), from);
  assert.equal(rec.events.slice(j).find(isType("tool.execution_complete")).data.success, false);
  assert.equal(relay.calls.length, 1);
});

test('a relay step on "relay_json <tool> <json>" calls that tool with the JSON object as its arguments', async (t) => {
  const relay = await relayServer(t);
  const rt = await startRuntime(t, { scenario: scenarioFile({ prompts: [[{ relay: "prompt" }, { end: "end_turn" }]] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { mcp: { servers: { relay: { type: "http", url: relay.url, headers: { "X-Relay-Session": "s1" }, tools: ["*"] } } } });
  await session.send({ prompt: 'a note first\n\nrelay_json adopt_session {"name":"worker two"}' });
  const i = await rec.waitFor(isType("permission.requested"));
  assert.equal(rec.events[i].data.permissionRequest.toolName, "relay-adopt_session");
  await session.rpc.permissions.handlePendingPermissionRequest({ requestId: rec.events[i].data.requestId, result: { kind: "approve-once" } });
  await rec.waitFor(isType("session.idle"), i);
  assert.deepEqual(relay.calls, [{ args: { name: "worker two" }, header: "s1" }]);
});

const isMcp = (e) => e.type.startsWith("session.mcp_");
/** An MCP event as [type, server, status or tool count, its other data fields by name]. */
const mcpBrief = (e) => {
  const { serverName, status, toolCount, servers, ...rest } = e.data;
  if (servers) return [e.type, servers];
  return [e.type, serverName, status ?? toolCount, ...Object.keys(rest).sort().map((k) => `${k}=${rest[k]}`)];
};

test("the mcp option: the servers load at the first mcp.list(), never at the create, their events before its answer; a prompt's summary; a { mcp } step; reload", async (t) => {
  const rt = await startRuntime(t, {
    scenario: scenarioFile({
      mcp: {
        servers: [
          { name: "github-mcp-server", source: "builtin", displayName: "GitHub MCP Server", tools: 6 },
          { name: "files", status: "failed", error: "spawn files ENOENT", source: "workspace", reload: { status: "connected" } },
        ],
      },
      prompts: [[{ mcp: { name: "relay", status: "failed", error: "connection refused" } }, { u: text("m1", "one") }, { end: "end_turn" }]],
    }),
  });
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { mcp: { servers: { relay: { type: "http", url: "http://127.0.0.1:1/mcp", headers: {}, tools: ["*"] } } } });
  await sleep(100);
  assert.deepEqual(rec.events.filter(isMcp), [], "nothing at the create ([run])");
  // what is configured, without a load: not_configured before it ([run])
  assert.deepEqual(await session.rpc.mcp.listConfigured(), {
    servers: [
      { name: "relay", enabled: true, live: { status: "not_configured" } },
      { name: "github-mcp-server", enabled: true, source: "builtin", displayName: "GitHub MCP Server", live: { status: "not_configured" } },
      { name: "files", enabled: true, source: "workspace", live: { status: "not_configured" } },
    ],
  });
  await sleep(50);
  assert.deepEqual(rec.events.filter(isMcp), [], "listConfigured starts nothing");

  let from = rec.events.length;
  const list = await session.rpc.mcp.list();
  const load = rec.events.slice(from).filter(isMcp);
  assert.ok(load.every((e) => e.ephemeral === true));
  assert.deepEqual(load.map(mcpBrief), [
    ["session.mcp_server_status_changed", "relay", "pending"],
    ["session.mcp_server_status_changed", "relay", "connected", "configSource=user"],
    ["session.mcp_server_tools_loaded", "relay", 1],
    ["session.mcp_server_status_changed", "github-mcp-server", "pending"],
    ["session.mcp_server_status_changed", "github-mcp-server", "connected", "configSource=builtin"],
    ["session.mcp_server_tools_loaded", "github-mcp-server", 6],
    ["session.mcp_server_status_changed", "files", "pending"],
    ["session.mcp_server_status_changed", "files", "failed", "configSource=workspace", "error=spawn files ENOENT", "errorClassification=unclassified"],
  ], "the load's events came before the answer");
  const summaries = [
    { name: "relay", status: "connected" },
    { name: "github-mcp-server", status: "connected", source: "builtin", displayName: "GitHub MCP Server" },
    { name: "files", status: "failed", source: "workspace", error: "spawn files ENOENT" },
  ];
  assert.deepEqual(list, { servers: summaries });
  // after the load, each server's live status
  assert.deepEqual((await session.rpc.mcp.listConfigured()).servers.map((x) => [x.name, x.live]), [
    ["relay", { status: "connected", toolsLoaded: true }],
    ["github-mcp-server", { status: "connected", toolsLoaded: true }],
    ["files", { status: "failed", toolsLoaded: false, error: "spawn files ENOENT" }],
  ]);
  from = rec.events.length;
  assert.deepEqual(await session.rpc.mcp.list(), { servers: summaries });
  await sleep(50);
  assert.deepEqual(rec.events.slice(from).filter(isMcp), [], "loaded once");

  // a prompt: the summary before its user.message; the step's change
  from = rec.events.length;
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"), from);
  const turn = rec.events.slice(from);
  const at = turn.findIndex(isType("session.mcp_servers_loaded"));
  assert.ok(at >= 0 && at < turn.findIndex(isType("user.message")), "the summary comes before the user message");
  assert.deepEqual(turn[at].data, { servers: summaries });
  assert.deepEqual(turn.filter(isMcp).slice(1).map(mcpBrief), [
    ["session.mcp_server_status_changed", "relay", "failed", "configSource=user", "error=connection refused", "errorClassification=unclassified"],
  ]);
  assert.equal((await session.rpc.mcp.list()).servers[0].status, "failed");

  // a reload: every server pending first, then each one's status; files is connected after it, the relay stays failed
  from = rec.events.length;
  assert.deepEqual(await session.rpc.mcp.reload(), {});
  assert.deepEqual(rec.events.slice(from).filter(isMcp).map(mcpBrief), [
    ["session.mcp_server_status_changed", "relay", "pending"],
    ["session.mcp_server_status_changed", "github-mcp-server", "pending"],
    ["session.mcp_server_status_changed", "files", "pending"],
    ["session.mcp_server_status_changed", "relay", "failed", "configSource=user", "error=connection refused", "errorClassification=unclassified"],
    ["session.mcp_server_status_changed", "github-mcp-server", "connected", "configSource=builtin"],
    ["session.mcp_server_tools_loaded", "github-mcp-server", 6],
    ["session.mcp_server_status_changed", "files", "connected", "configSource=workspace"],
    ["session.mcp_server_tools_loaded", "files", 1],
  ]);
  assert.deepEqual((await session.rpc.mcp.list()).servers.map((s) => [s.name, s.status]), [["relay", "failed"], ["github-mcp-server", "connected"], ["files", "connected"]]);
  // every MCP event is ephemeral: none is stored
  assert.ok(!readHistory(rt.home, session.sessionId).some(isMcp));
});

test("without the mcp option there are no MCP servers: mcp.list answers none, mcp.reload {}, a prompt sends no MCP event", async (t) => {
  const rt = await startRuntime(t);
  const { session, rec } = await newSession(await rt.connect(), freshDir(), { mcp: { servers: { relay: { type: "http", url: "http://127.0.0.1:1/mcp", headers: {}, tools: ["*"] } } } });
  assert.deepEqual(await session.rpc.mcp.list(), { servers: [] });
  assert.deepEqual(await session.rpc.mcp.listConfigured(), { servers: [] });
  assert.deepEqual(await session.rpc.mcp.reload(), {});
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"));
  assert.deepEqual(rec.events.filter(isMcp), []);
});

test("a checkpoint step stores the usage checkpoint, so the history file has it after the prompt's user message", async (t) => {
  const home = freshDir("home");
  const play = [{ checkpoint: { ttlMs: 9000, model: "claude-opus-5.5" } }, { end: "end_turn" }];
  const rt = await startRuntime(t, { home, scenario: scenarioFile({ prompts: [play, play] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  for (const prompt of ["first", "second"]) {
    const from = rec.events.length;
    await session.send({ prompt });
    await rec.waitFor(isType("session.idle"), from);
  }
  const lines = readHistory(home, session.sessionId).filter((e) => ["user.message", "session.usage_checkpoint"].includes(e.type));
  assert.deepEqual(lines.map((e) => e.type), ["user.message", "session.usage_checkpoint", "user.message", "session.usage_checkpoint"]);
  assert.deepEqual(lines.filter(isType("user.message")).map((e) => e.data.content), ["first", "second"]);
  const [state] = lines[1].data.modelCacheState;
  assert.deepEqual([state.modelId, state.cacheTtlSeconds], ["claude-opus-5.5", 9]);
  assert.deepEqual(rec.events.filter(isType("session.usage_checkpoint")).map((e) => e.id), lines.filter(isType("session.usage_checkpoint")).map((e) => e.id));
});

test("uniqueIds counts every session of a folder: a deleted one does not free a number another holds; SCRIPTED_SESSION_ID names a session", async (t) => {
  const rt = await startRuntime(t, { scenario: scenarioFile({ uniqueIds: true, prompts: [] }) });
  const client = await rt.connect();
  const cwd = freshDir();
  const base = `scripted-${path.basename(cwd)}`;
  const a = await newSession(client, cwd);
  const b = await newSession(client, cwd);
  assert.deepEqual([a.session.sessionId, b.session.sessionId], [base, `${base}-2`]);
  await client.deleteSession(a.session.sessionId);
  const c = await newSession(client, cwd);
  assert.equal(c.session.sessionId, `${base}-3`);
  assert.ok((await b.session.getEvents()).some(isType("session.start")), "B is still there");

  const fixed = "0b6e1a4c-1d4e-4a52-9a43-3f0b1c2d3e4f";
  const other = await startRuntime(t, { env: { SCRIPTED_SESSION_ID: fixed } });
  assert.equal((await newSession(await other.connect(), freshDir())).session.sessionId, fixed);
});

test("storage: one file per session, written whole and only when it changed; a file that cannot be read fails the call", async (t) => {
  const home = freshDir("home");
  const steps = [{ u: text("m1", "a") }, { wait: 60 }, { u: text("m1", "b") }, { u: text("m2", "c") }, { end: "end_turn" }];
  const rt = await startRuntime(t, { home, scenario: scenarioFile({ prompts: [steps] }) });
  const client = await rt.connect();
  const cwd = freshDir();
  const { session, rec } = await newSession(client, cwd);
  const recordFile = path.join(home, "session-state", session.sessionId, "scripted-runtime.json");
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("assistant.message_delta"));
  const written = statSync(recordFile).mtimeMs;
  await rec.waitFor(isType("session.idle"));
  assert.equal(statSync(recordFile).mtimeMs, written, "text steps rewrote the session's record");
  assert.deepEqual(readdirSync(path.dirname(recordFile)).sort(), ["events.jsonl", "scripted-runtime.json"], "no temp file is left");
  assert.equal(existsSync(path.join(cwd, ".scripted-runtime.json")), false, "nothing is written to the working folder");
  await session.disconnect();
  await rt.stop();
  // a new process reads the files (the old one answered from the session it held)
  writeFileSync(recordFile, "{ not json");
  const next = await startRuntime(t, { home });
  await assert.rejects((await next.connect()).resumeSession(session.sessionId, { workingDirectory: cwd }), /cannot be read/);
});

test("the runtime exits when the pipe of its stdin ends, and after --idle-exit-ms without a connection", async (t) => {
  const piped = await startRuntime(t, { stdin: "pipe" });
  piped.proc.stdin.end();
  assert.equal(await Promise.race([piped.exited, sleep(5000).then(() => "still running")]), 0);
  assert.match(piped.stderr(), /stdin ended/);

  const idle = await startRuntime(t, { args: ["--idle-exit-ms", "400"] });
  const client = await idle.connect();
  assert.equal(await Promise.race([idle.exited, sleep(800).then(() => "still running")]), "still running", "it left while a client was connected");
  await client.forceStop();
  assert.equal(await Promise.race([idle.exited, sleep(5000).then(() => "still running")]), 0);
  assert.match(idle.stderr(), /no connection for 400 ms/);
});

// ---- the runtime started as the app starts it ------------------------------------------------------------------

const command = (...flags) => [`"${process.execPath}"`, `"${RUNTIME}"`, ...flags].join(" ");
const sdk = () => import(pathToFileURL(SDK).href);

test("COPILOT_RELAY_SDK_MODULE: loadCopilotSdk loads the fake SDK, and a lease serves sessions on the double", { timeout: 30_000 }, async (t) => {
  const before = process.env.COPILOT_RELAY_SDK_MODULE;
  process.env.COPILOT_RELAY_SDK_MODULE = SDK;
  t.after(() => {
    if (before === undefined) delete process.env.COPILOT_RELAY_SDK_MODULE;
    else process.env.COPILOT_RELAY_SDK_MODULE = before;
  });
  assert.equal((await loadCopilotSdk()).CopilotClient, CopilotClient);
  // as main passes it in an unpackaged app
  const rt = createCopilotRuntime({ loadSdk: () => loadCopilotSdk() });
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
  // lost() confirms with a ping first (a client that answers is left alone): this one's connection is gone
  first.client.ping = async () => { throw new Error("Connection is disposed."); };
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
  // `exec`: the double itself leads the process group. Without it /bin/sh is the leader: SIGTERM ends the shell and
  // the exit sweep kills the group at once (Linux CI), so no grace is given (backlog: the runtime under sh -c)
  const lease = await rt.acquire(`exec ${command("--ignore-sigterm")}`);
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

// ---- Ollama (scenario option `ollama`, design 2026-12-05-ollama-local-models section 3) ------------------------------

const OLLAMA = { models: [{ name: "gemma4:12b", toolCalls: true, contextWindow: 128000 }, { name: "plain:1b", toolCalls: false, contextWindow: 4096 }] };
const LOCAL_ID = "ollama-http-127.0.0.1-11434/gemma4:12b";

/** The discovery chain the backend runs (sdk-local.mjs), call by call. */
async function ollamaChain(rpc, model = OLLAMA.models[0]) {
  const catalog = await rpc.providers.getCatalog();
  const discovered = await rpc.providers.discover({ adapterId: catalog.providers[0].adapterId });
  const instance = discovered.instances[0];
  const listed = await rpc.providers.models.list({ instance: instance.reference });
  const listedModel = listed.models.find((m) => m.id === model.name);
  const plan = await rpc.providers.models.prepareConfiguration({ instance, model: listedModel });
  return { catalog, discovered, listed, plan };
}

test("ollama: the chain discover, list, prepare, add; the model is in model.list and switchTo applies", async (t) => {
  const turn = [{ u: text("a1", "hi") }, { end: "end_turn" }];
  const rt = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS], ollama: OLLAMA, prompts: [turn] }) });
  const { session, rec } = await newSession(await rt.connect(), freshDir());
  const rpc = session.rpc;
  const { catalog, discovered, listed, plan } = await ollamaChain(rpc);
  assert.deepEqual(catalog.providers, [{ adapterId: "ollama", providerKind: "ollama", automaticDiscovery: { mode: "automatic", networkScope: "loopbackOnly" } }]);
  assert.equal(discovered.outcome.code, "success");
  assert.equal(discovered.instances.length, 1);
  assert.equal(discovered.instances[0].reference.id, "ollama:http://127.0.0.1:11434");
  assert.deepEqual(listed.models.map((m) => [m.id, m.capabilities.supports.toolCalls, m.capabilities.limits.max_context_window_tokens]), [["gemma4:12b", true, 128000], ["plain:1b", false, 4096]]);
  assert.equal(plan.selectionId, LOCAL_ID);
  assert.deepEqual(plan.provider, { name: "ollama-http-127.0.0.1-11434", type: "openai", wireApi: "completions", transport: "http", baseUrl: "http://127.0.0.1:11434/v1", modelProvider: "ollama" });
  assert.deepEqual([plan.providerDisposition, plan.modelDisposition], ["create", "create"]);
  assert.deepEqual([plan.model.id, plan.model.wireModel, plan.model.name, plan.model.provider], ["gemma4:12b", "gemma4:12b", "gemma4:12b", "ollama-http-127.0.0.1-11434"]);
  // nothing from Ollama is in the catalog before provider.add
  assert.ok(!(await rpc.model.list({})).list.some((m) => m.id === LOCAL_ID));
  const added = await rpc.provider.add({ providers: [plan.provider], models: [plan.model] });
  assert.equal(added.models.length, 1);
  assert.deepEqual([added.models[0].id, added.models[0].billing], [LOCAL_ID, { multiplier: 0 }]);
  assert.deepEqual((await rpc.model.list({})).list.map((m) => m.id), ["m-a", "m-b", "small", LOCAL_ID]);
  // a second prepare knows what the session has
  const again = await rpc.providers.models.prepareConfiguration({ instance: discovered.instances[0], model: listed.models[0] });
  assert.deepEqual([again.providerDisposition, again.modelDisposition], ["alreadyConfigured", "alreadyConfigured"]);
  const switched = await rpc.model.switchTo({ modelId: LOCAL_ID, requireAvailable: true });
  assert.deepEqual([switched.status, switched.modelState], ["applied", { modelId: LOCAL_ID }]);
  assert.deepEqual(await rpc.model.getCurrent(), { modelId: LOCAL_ID });
  // a local model's turn plays the scenario's steps
  const from = rec.events.length;
  await session.send({ prompt: "go" });
  await rec.waitFor(isType("session.idle"), from);
  assert.ok(rec.events.slice(from).some((e) => e.type === "assistant.message" && e.data.content === "hi"));
});

test("ollama: a model that was not added is refused by switchTo with requireAvailable; down: no instance; no option: no adapter", async (t) => {
  const down = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS], ollama: { ...OLLAMA, down: true } }) });
  const a = (await newSession(await down.connect(), freshDir())).session.rpc;
  assert.equal((await a.providers.getCatalog()).providers[0].providerKind, "ollama");
  const discovered = await a.providers.discover({ adapterId: "ollama" });
  assert.deepEqual(discovered.instances, []);
  assert.notEqual(discovered.outcome.code, "success");
  await a.model.list({});
  assert.equal((await a.model.switchTo({ modelId: LOCAL_ID, requireAvailable: true })).status, "cancelled");
  const none = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS] }) });
  const b = (await newSession(await none.connect(), freshDir())).session.rpc;
  assert.deepEqual(await b.providers.getCatalog(), { providers: [] });
});

test("ollama: resumeDeselects: a resume of a session on a local model leaves it on no model, with a root session.model_deselected; without it the model stays", async (t) => {
  for (const resumeDeselects of [true, false]) {
    const turn = [{ u: text("a1", "hi") }, { end: "end_turn" }];
    const rt = await startRuntime(t, { scenario: scenarioFile({ configOptions: [MODELS], ollama: { ...OLLAMA, resumeDeselects }, prompts: [turn] }) });
    const client = await rt.connect();
    const cwd = freshDir();
    const first = await newSession(client, cwd);
    const { plan } = await ollamaChain(first.session.rpc);
    await first.session.rpc.provider.add({ providers: [plan.provider], models: [plan.model] });
    await first.session.rpc.model.switchTo({ modelId: LOCAL_ID });
    await first.session.send({ prompt: "go" });
    await first.rec.waitFor(isType("session.idle"));
    await first.session.disconnect();
    const rec = recorder();
    const resumed = await client.resumeSession(first.session.sessionId, { workingDirectory: cwd, permissions: { onRequest: noResult }, events: { onEvent: rec.onEvent } });
    const history = (await resumed.getEvents()).map((e) => e.type);
    assert.equal(history.includes("session.model_deselected"), resumeDeselects);
    if (resumeDeselects) assert.equal((await resumed.getEvents()).find(isType("session.model_deselected")).data.reason, "provider_withdrawn");
    assert.deepEqual(await resumed.rpc.model.getCurrent(), resumeDeselects ? {} : { modelId: LOCAL_ID });
    // the resumed session has none of the added models until the chain runs again
    assert.ok(!(await resumed.rpc.model.list({})).list.some((m) => m.id === LOCAL_ID));
  }
});

test("ollama: spyRpc records nested groups with the full path, and impl answers them", async () => {
  const { spyRpc } = await import("./sdk-backend-helper.mjs");
  const calls = [];
  const target = { rpc: { interruptMainTurn: async () => "own", model: { list: async () => "real" }, providers: { models: { list: async (p) => ["real", p] } } } };
  const rpc = spyRpc(calls, { "providers.models.list": async () => "fake" })(target);
  assert.equal(await rpc.interruptMainTurn(), "own");
  assert.equal(await rpc.model.list({ a: 1 }), "real");
  assert.equal(await rpc.providers.models.list({ b: 2 }), "fake");
  assert.deepEqual(calls, [["interruptMainTurn", undefined], ["model.list", { a: 1 }], ["providers.models.list", { b: 2 }]]);
});
