// Tests for backend/sdk-backend.mjs: the SDK backend on the fake SDK (fixtures/sdk/scripted-sdk.mjs) and the scripted
// runtime (fixtures/sdk/scripted-runtime.mjs), started through the real createCopilotRuntime as the app starts it.
// Where a test needs the SDK to do what the double cannot be told to (a send() that never answers, a session in use
// elsewhere), the lease's client is wrapped; the wrapping is named in the test.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IN_USE_TEXT, LOGIN_HINT, createSdkBackend, needsLogin } from "../backend/sdk-backend.mjs";
import { CANCELLED_TEXT, createTranslator } from "../backend/sdk-events.mjs";
import { createCopilotRuntime } from "../copilot-runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures", "sdk");
const RUNTIME = path.join(FIXTURES, "scripted-runtime.mjs");
const SDK = path.join(FIXTURES, "scripted-sdk.mjs");
const sdk = () => import(pathToFileURL(SDK).href);
const command = (...flags) => [`"${process.execPath}"`, `"${RUNTIME}"`, ...flags].join(" ");

const tmp = mkdtempSync(path.join(os.tmpdir(), "sdk-backend-"));
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
let dirs = 0;
const fresh = (name = "work") => {
  const dir = path.join(tmp, `${name}-${++dirs}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 5000, what = "a condition") {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A scenario module; its default export is source text. */
function scenarioFile(source) {
  const file = path.join(tmp, `scenario-${++dirs}.mjs`);
  writeFileSync(file, `export default ${source};\n`);
  return file;
}

// The prompts by their text (the n-th send of a session plays prompts(text, n)):
//   "wait"       a chunk, a long pause, a chunk (for Stop and close during a turn)
//   "perm"       a shell tool that asks, then its completion and a reply
//   "perm wait"  a shell tool that asks, then a long pause
//   "relay"      a relay tool of the app's own server that asks (no call is made: tests reject or stop it)
//   "sub"        a sub-agent's tool (its start event as a sub-agent's), whose request has no envelope owner
//   "error"      a prompt that cannot run (fixture error)
//   anything else "Answer to <text>." in two chunks
const SCENARIO_SOURCE = `{
  early: [{ sessionUpdate: "session_info_update", title: "Early title" }],
  prompts: (text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
    const shell = { toolCallId: "t" + n, title: "rm x", kind: "execute", status: "pending" };
    if (text === "wait") return [chunk("Working"), { wait: 10000 }, chunk(" done."), { end: "end_turn" }];
    if (text === "perm") return [{ u: { sessionUpdate: "tool_call", ...shell } }, { perm: shell }, { u: { sessionUpdate: "tool_call_update", toolCallId: "t" + n, status: "completed" } }, chunk("Removed."), { end: "end_turn" }];
    if (text === "perm wait") return [{ u: { sessionUpdate: "tool_call", ...shell } }, { perm: shell }, { wait: 10000 }, chunk("Removed."), { end: "end_turn" }];
    if (text === "relay") {
      const call = { toolCallId: "r" + n, title: "relay-send_message", kind: "other", status: "pending", rawInput: { to: "bob", text: "hi" } };
      return [{ u: { sessionUpdate: "tool_call", ...call } }, { perm: call }, { end: "end_turn" }];
    }
    if (text === "sub") {
      return [
        { e: { type: "tool.execution_start", agentId: "sub-1", data: { toolCallId: "s" + n, toolName: "bash", arguments: { command: "ls" }, shellToolInfo: {} } } },
        { perm: { toolCallId: "s" + n, title: "ls", kind: "execute", status: "pending" } },
        { end: "end_turn" },
      ];
    }
    if (text === "error") return [{ error: "The model is not available." }];
    return [chunk("Answer to "), chunk(text + "."), { end: "end_turn" }];
  },
}`;
const SCENARIO = scenarioFile(SCENARIO_SOURCE);

/** A session's SDK object with some members replaced: hooks[name](target) gives the member. */
function wrapSession(session, hooks = {}) {
  return new Proxy(session, {
    get(target, key) {
      if (Object.hasOwn(hooks, key)) return hooks[key](target);
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** The client of a lease, wrapped: `raw` gets every event the SDK hands the session (before the backend sees it),
 *  `session` hooks wrap the sessions it gives, `rpc(rpc)` replaces client.rpc. */
function wrapClient(client, w) {
  const tap = (options) => ({ ...options, events: { ...options.events, onEvent: (e) => (w.raw.push(e), options.events.onEvent(e)) } });
  return new Proxy(client, {
    get(target, key) {
      if (key === "createSession") return async (options) => wrapSession(await target.createSession(tap(options)), w.session);
      if (key === "resumeSession") return async (id, options) => wrapSession(await target.resumeSession(id, tap(options)), w.session);
      if (key === "rpc" && w.rpc) return w.rpc(target.rpc);
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * A backend on a runtime of its own, with a fresh COPILOT_HOME and the scenario in the runtime's environment (the
 * runtime copies the environment when it spawns, so both are set until the test ends). Every lease is recorded
 * (released or not). The backend's stopAll runs when the test ends.
 */
async function setup(t, { scenario = SCENARIO, cancelWaitMs = 5000, wrap = {}, ...deps } = {}) {
  const env = { SCRIPTED_SCENARIO: scenario, COPILOT_HOME: fresh("home") };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const rt = createCopilotRuntime({ loadSdk: sdk, killGraceMs: 500 });
  const w = { raw: [], session: {}, ...wrap };
  const leases = [];
  const runtime = {
    async acquire(c) {
      const l = await rt.acquire(c);
      const lease = { ...l, client: wrapClient(l.client, w), released: false, release: () => ((lease.released = true), l.release()) };
      leases.push(lease);
      return lease;
    },
    stopAll: () => rt.stopAll(),
  };
  const settings = { command: command(), source: "settings" };
  const promptRoot = fresh("prompts");
  const backend = createSdkBackend({ runtime, settingsCommand: () => settings, promptRoot, cancelWaitMs, ...deps });
  t.after(async () => {
    await backend.stopAll();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const params = (extra = {}) => ({ cwd: fresh(), command: settings, tier: "default", promptText: "", relay: null, ...extra });
  return { backend, rt, leases, w, settings, promptRoot, params };
}

/** What a handle emits, in order: [kind, payload]. */
function record(handle) {
  const seen = [];
  for (const kind of ["update", "permission", "notice", "exit", "tier"]) handle.on(kind, (p) => seen.push([kind, p]));
  const of = (kind) => seen.filter(([k]) => k === kind).map(([, p]) => p);
  return { seen, of, updates: () => of("update"), wait: (pred, ms, what) => until(() => seen.some(([k, p]) => pred(k, p)), ms, what) };
}
const textOf = (updates) => updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
const settledState = (promise) => Promise.race([promise.then((v) => ({ value: v }), (e) => ({ error: e.message })), sleep(0).then(() => "pending")]);

async function created(t, s, extra) {
  const handle = await s.backend.createSession(s.params(extra));
  const rec = record(handle);
  await handle.start();
  return { handle, rec };
}

// ---- create and prompt -----------------------------------------------------------------------------------------

test("create: the options reach the runtime, early events wait for start(), a streamed turn gives the translator's updates", async (t) => {
  const s = await setup(t);
  const relay = () => ({ name: "relay", url: "http://127.0.0.1:1/mcp?peer=x", headers: { h: "1" } });
  const handle = await s.backend.createSession(s.params({ relay, promptText: "Be brief.", tier: "long_context" }));
  assert.match(handle.sessionId, /^scripted-work-/);
  const rec = record(handle);
  await sleep(50);
  assert.deepEqual(rec.seen, [], "nothing before start()");
  const started = await handle.start();
  assert.deepEqual(started, { configOptions: [] });
  assert.deepEqual(rec.updates()[0], { sessionUpdate: "session_info_update", title: "Early title" });

  // what the runtime got: the scripted runtime records the options of every create as the fake SDK sends them
  const { starts } = JSON.parse((await import("node:fs")).readFileSync(path.join(process.env.COPILOT_HOME, "session-state", handle.sessionId, "scripted-runtime.json"), "utf8"));
  const o = starts[0].options;
  assert.equal(o.clientName, "copilot-relay-desktop");
  assert.equal(o.enableConfigDiscovery, true);
  assert.deepEqual(o.permissions.request, true);
  assert.deepEqual(o.events, { streaming: true, includeSubAgentStreamingEvents: true });
  assert.deepEqual(o.mcp.servers.relay, { type: "http", url: "http://127.0.0.1:1/mcp?peer=x", headers: { h: "1" }, tools: ["*"] });
  assert.deepEqual(o.inference, { contextTier: "long_context" });
  assert.equal("model" in o, false);
  assert.deepEqual(starts[0].instructions, ["Be brief."]);
  assert.equal(readdirSync(path.join(s.promptRoot, "run")).length, 1, "one prompt folder for the handle");

  assert.equal(await handle.prompt([{ type: "text", text: "hi" }]), "end_turn");
  assert.equal(textOf(rec.updates()), "Answer to hi.");
  const translator = createTranslator();
  assert.deepEqual(rec.updates(), s.w.raw.flatMap((e) => translator.push(e).updates));
  assert.equal(handle.busy, false);
  await handle.close();
  assert.deepEqual(readdirSync(path.join(s.promptRoot, "run")), [], "close removes the prompt folder");
  assert.equal(s.leases.every((l) => l.released), true);
});

test("an image block goes out as a blob attachment", async (t) => {
  const s = await setup(t);
  const sent = [];
  s.w.session.send = (target) => (o) => (sent.push(o), target.send(o));
  const { handle } = await created(t, s);
  assert.equal(await handle.prompt([{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "iVBO", uri: pathToFileURL(path.join(tmp, "p.png")).href }]), "end_turn");
  assert.equal(sent[0].prompt, "look");
  assert.deepEqual(sent[0].attachments, [{ type: "blob", data: "iVBO", mimeType: "image/png", displayName: "p.png" }]);
  assert.match(sent[0].clientTurnId, /^[0-9a-f-]{36}$/);
  await assert.rejects(handle.prompt([{ type: "audio" }]), /type audio/);
});

test("two prompts in a row, and two sent without waiting go out one send() at a time", async (t) => {
  const s = await setup(t);
  const log = [];
  s.w.session.send = (target) => async (o) => {
    log.push(`send ${o.prompt}`);
    const id = await target.send(o);
    log.push(`answer ${o.prompt}`);
    return id;
  };
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.prompt([{ type: "text", text: "one" }]), "end_turn");
  assert.equal(await handle.prompt([{ type: "text", text: "two" }]), "end_turn");
  log.length = 0;
  const both = [handle.prompt([{ type: "text", text: "three" }]), handle.prompt([{ type: "text", text: "four" }])];
  assert.deepEqual(await Promise.all(both), ["end_turn", "end_turn"]);
  assert.deepEqual(log, ["send three", "answer three", "send four", "answer four"]);
  assert.equal(textOf(rec.updates()), "Answer to one.Answer to two.Answer to three.Answer to four.");
  const ids = new Set(s.w.raw.filter((e) => e.type === "user.message").map((e) => e.data.clientTurnId));
  assert.equal(ids.size, 4, "a fresh clientTurnId per prompt");
});

test("a prompt that cannot run rejects with the runtime's error", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  await assert.rejects(handle.prompt([{ type: "text", text: "error" }]), /The model is not available/);
  assert.equal(await handle.prompt([{ type: "text", text: "after" }]), "end_turn");
});

test("a send() that fails rejects its prompt (sendFailed), and the chain goes on", async (t) => {
  const s = await setup(t);
  let fail = true;
  s.w.session.send = (target) => async (o) => {
    if (fail) {
      fail = false;
      throw new Error("Request session.send failed with message: refused");
    }
    return target.send(o);
  };
  const { handle } = await created(t, s);
  const first = handle.prompt([{ type: "text", text: "one" }]);
  const second = handle.prompt([{ type: "text", text: "two" }]);
  await assert.rejects(first, /refused/);
  assert.equal(await second, "end_turn");
  assert.equal(s.leases.some((l) => l.released), false, "an answer of the runtime is no lost connection");
});

// ---- Stop -------------------------------------------------------------------------------------------------------

test("Stop during a turn: cancelled, the cancellation line, the order clear then abort; the next prompt runs", async (t) => {
  const s = await setup(t);
  const calls = [];
  s.w.session.abort = (target) => () => (calls.push("abort"), target.abort());
  const { handle, rec } = await created(t, s);
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, u) => k === "update" && u.content?.text === "Working", 5000, "the first chunk");
  await handle.cancel();
  assert.equal(await p, "cancelled");
  assert.ok(rec.updates().some((u) => u.content?.text === CANCELLED_TEXT));
  assert.deepEqual(calls, ["abort"]);
  assert.equal(await handle.prompt([{ type: "text", text: "next" }]), "end_turn");
});

test("the cancel gate: queue.clear before abort, prompts queued in the chain settle cancelled at once", async (t) => {
  const s = await setup(t);
  const calls = [];
  s.w.session.abort = (target) => () => (calls.push("abort"), target.abort());
  s.w.session.rpc = (target) => ({ ...target.rpc, queue: { ...target.rpc.queue, clear: () => (calls.push("clear"), target.rpc.queue.clear()) } });
  const { handle, rec } = await created(t, s);
  const running = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, u) => k === "update" && u.content?.text === "Working");
  const waiting = handle.prompt([{ type: "text", text: "queued by the runtime" }]);
  await until(() => s.w.raw.some((e) => e.type === "pending_messages.modified"), 5000, "the runtime's queue");
  const stopping = handle.cancel();
  assert.deepEqual(await Promise.all([running, waiting]), ["cancelled", "cancelled"]);
  await stopping;
  assert.deepEqual(calls, ["clear", "abort"]);
});

test("Stop with nothing running settles nothing and leaves the session usable", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  await handle.cancel();
  await handle.cancel();
  assert.equal(await handle.prompt([{ type: "text", text: "x" }]), "end_turn");
});

test("Stop while a send() answers late: the cancel waits for it, the prompt is cancelled", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), sendDelay: 400 }`) });
  const { handle } = await created(t, s);
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await sleep(50);
  const t0 = Date.now();
  await handle.cancel();
  assert.ok(Date.now() - t0 >= 250, "it waited for the send under way");
  assert.equal(await p, "cancelled");
  assert.equal(await handle.prompt([{ type: "text", text: "x" }]), "end_turn");
});

test("Stop while a send() takes longer than the wait: the clear cuts it off, the prompt is cancelled", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), sendDelay: 3000 }`), cancelWaitMs: 200 });
  const { handle } = await created(t, s);
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await sleep(50);
  const t0 = Date.now();
  await handle.cancel();
  assert.ok(Date.now() - t0 < 2000, "the wait is bounded");
  assert.equal(await p, "cancelled");
});

test("Stop while a send() never answers: the wait gives up on it, the prompt is cancelled, the next prompt goes out", async (t) => {
  const s = await setup(t, { cancelWaitMs: 200 });
  let calls = 0;
  s.w.session.send = (target) => (o) => (++calls === 1 ? new Promise(() => {}) : target.send(o));
  const { handle } = await created(t, s);
  const stuck = handle.prompt([{ type: "text", text: "one" }]);
  const behind = handle.prompt([{ type: "text", text: "two" }]);
  await sleep(50);
  await handle.cancel();
  assert.deepEqual(await Promise.all([stuck, behind]), ["cancelled", "cancelled"]);
  assert.equal(calls, 1, "nothing else was sent while the send was under way");
  assert.equal(await handle.prompt([{ type: "text", text: "three" }]), "end_turn");
  assert.equal(calls, 2);
});

test("close while a send() never answers: the prompt rejects, the link ends", async (t) => {
  const s = await setup(t);
  s.w.session.send = () => () => new Promise(() => {});
  const { handle } = await created(t, s);
  const stuck = handle.prompt([{ type: "text", text: "one" }]);
  await sleep(50);
  assert.equal(await settledState(stuck), "pending");
  await handle.close();
  await assert.rejects(stuck, /closed/);
});

test("a listener that throws cuts nothing short: the turn rules and the signals of that event still run", async (t) => {
  const s = await setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const handle = await s.backend.createSession(s.params());
  const rec = record(handle);
  // main's listener throws on the early title (held until start()) and on the echo of the user's message
  handle.on("update", (u) => {
    if (u.sessionUpdate === "session_info_update" || u.sessionUpdate === "user_message_chunk") throw new Error("listener");
  });
  handle.on("permission", () => {
    throw new Error("listener");
  });
  await handle.start();
  assert.equal(await handle.prompt([{ type: "text", text: "hi" }]), "end_turn", "the user.message reached the turn rules");
  assert.equal(textOf(rec.updates()), "Answer to hi.");
  const { p, card } = await asking(handle, rec);
  assert.equal(handle.pendingPermissions, 1, "the card's entry was kept although its listener threw");
  handle.answerPermission(card.reqId, "allow_once");
  assert.equal(await p, "end_turn");
  assert.ok(warn.mock.calls.some((c) => /a listener of "update" threw/.test(c.arguments[0])));
});

test("a listener that throws on a live event held during an open: no uncaught error, later events still come", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  t.mock.method(console, "warn", () => {});
  s.w.session.getEvents = (target) => async () => {
    await target.rpc.name.set({ name: "Live title" });
    await sleep(100);
    return target.getEvents();
  };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  const rec = record(handle);
  handle.on("update", (u) => {
    if (u.sessionUpdate === "session_info_update") throw new Error("listener");
  });
  await handle.start();
  await rec.wait((k, u) => k === "update" && u.sessionUpdate === "session_info_update", 5000, "the live title");
  assert.equal(await handle.prompt([{ type: "text", text: "third" }]), "end_turn", "the handle holds no more");
  assert.match(textOf(rec.updates()), /Answer to third\.$/);
});

test("a request a hook of Copilot answered gives no card and no entry", async (t) => {
  const s = await setup(t, {
    scenario: scenarioFile(`{ prompts: [[
      { e: { type: "permission.requested", data: { requestId: "h1", resolvedByHook: true, permissionRequest: { kind: "shell", toolCallId: "t1", fullCommandText: "ls", commands: [{ identifier: "ls" }] } } } },
      { u: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Done." } } },
      { end: "end_turn" },
    ]] }`),
  });
  const warn = t.mock.method(console, "warn", () => {});
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.prompt([{ type: "text", text: "x" }]), "end_turn");
  assert.ok(s.w.raw.some((e) => e.type === "permission.requested" && e.data.resolvedByHook));
  assert.deepEqual(rec.of("permission"), []);
  assert.equal(handle.pendingPermissions, 0);
  assert.deepEqual(warn.mock.calls.map((c) => c.arguments[0]), []);
});

test("a getEvents() that fails with a lost connection tells the lease: every handle ends", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  const other = await created(t, s);
  s.w.session.getEvents = () => async () => {
    throw new Error("Connection is disposed.");
  };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  await assert.rejects(handle.start(), /disposed/);
  await other.rec.wait((k) => k === "exit", 5000, "the other handle's exit");
});

// ---- permissions --------------------------------------------------------------------------------------------------

/** Starts a prompt that asks, and gives the prompt and its card. */
async function asking(handle, rec, text = "perm") {
  const n = rec.of("permission").length;
  const p = handle.prompt([{ type: "text", text }]);
  await rec.wait(() => rec.of("permission").length > n, 5000, "a card");
  return { p, card: rec.of("permission").at(-1) };
}
const completed = (s, requestId) => s.w.raw.find((e) => e.type === "permission.completed" && e.data.requestId === requestId);

test("a card, answered each way: once, for the session, deny, dismissed", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  for (const [optionId, kind] of [["allow_once", "approved"], ["allow_session", "approved-for-session"], ["reject_once", "denied-interactively-by-user"], [null, "denied-interactively-by-user"]]) {
    const { p, card } = await asking(handle, rec);
    assert.equal(card.toolCall.kind, "execute");
    assert.equal(card.relay, false);
    assert.deepEqual(card.options.map((o) => o.optionId), ["allow_once", "allow_session", "reject_once"]);
    assert.equal(handle.pendingPermissions, 1);
    assert.equal(handle.answerPermission(card.reqId, optionId), true, String(optionId));
    assert.equal(handle.pendingPermissions, 0);
    assert.equal(await p, "end_turn");
    assert.equal(completed(s, card.reqId).data.result.kind, kind, String(optionId));
  }
  const session = s.w.raw.find((e) => e.type === "permission.completed" && e.data.result.kind === "approved-for-session");
  assert.deepEqual(session.data.result.approval, { kind: "commands", commandIdentifiers: ["rm"] });
});

test("a card answered twice, an option it did not offer, and one the runtime completed first", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const { p, card } = await asking(handle, rec);
  assert.equal(handle.answerPermission(card.reqId, "allow_forever"), false, "not offered: the request stays open");
  assert.equal(handle.pendingPermissions, 1);
  assert.equal(handle.answerPermission(card.reqId, "allow_once"), true);
  assert.equal(handle.answerPermission(card.reqId, "reject_once"), false);
  assert.equal(handle.answerPermission("nope", "allow_once"), false);
  await p;
  assert.equal(s.w.raw.filter((e) => e.type === "permission.completed" && e.data.requestId === card.reqId).length, 1);

  // Stop during a request: the runtime cancels it (V6), its entry goes with permission.completed
  const second = await asking(handle, rec, "perm wait");
  await handle.cancel();
  assert.equal(await second.p, "cancelled");
  await until(() => handle.pendingPermissions === 0, 5000, "the entry to go");
  assert.equal(completed(s, second.card.reqId).data.result.kind, "cancelled");
  assert.equal(handle.answerPermission(second.card.reqId, "allow_once"), false);
});

test("the relay's own tool is marked relay: true only when the session has the relay", async (t) => {
  const s = await setup(t);
  const on = await created(t, s, { relay: () => ({ name: "relay", url: "http://127.0.0.1:1/mcp", headers: {} }) });
  const a = await asking(on.handle, on.rec, "relay");
  assert.equal(a.card.relay, true);
  assert.equal(a.card.toolCall.title, "relay-send_message");
  assert.deepEqual(a.card.options.map((o) => o.optionId), ["allow_once", "allow_session", "reject_once"]);
  on.handle.answerPermission(a.card.reqId, "reject_once");
  assert.equal(await a.p, "end_turn");

  const off = await created(t, s, { relay: () => null });
  const b = await asking(off.handle, off.rec, "relay");
  assert.equal(b.card.relay, false);
  off.handle.answerPermission(b.card.reqId, "reject_once");
  await b.p;
});

test("a sub-agent's card carries the owner of its tool's start", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const { p, card } = await asking(handle, rec, "sub");
  const request = s.w.raw.find((e) => e.type === "permission.requested" && e.data.requestId === card.reqId);
  assert.equal(request.agentId, undefined, "the request itself names no owner");
  assert.deepEqual(card.toolCall._meta, { "github.com/copilot": { agentId: "sub-1" } });
  handle.answerPermission(card.reqId, "allow_once");
  await p;
});

// ---- open ---------------------------------------------------------------------------------------------------------

/** A session with a history of two turns, closed again: { sessionId, cwd }. */
async function history(t, s) {
  const cwd = fresh();
  const handle = await s.backend.createSession(s.params({ cwd }));
  await handle.start();
  await handle.prompt([{ type: "text", text: "first" }]);
  await handle.prompt([{ type: "text", text: "second" }]);
  await handle.close();
  return { sessionId: handle.sessionId, cwd };
}

test("open: the history replayed in order, no signals and no turn rules from it; start() resolves after it", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  const rec = record(handle);
  await sleep(50);
  assert.deepEqual(rec.seen, [], "nothing before start()");
  const res = await handle.start();
  assert.deepEqual(res, { configOptions: [] });
  const kinds = rec.updates().map((u) => (u.sessionUpdate === "user_message_chunk" ? `user:${u.content.text}` : u.sessionUpdate === "agent_message_chunk" ? `agent:${u.content.text}` : u.sessionUpdate));
  assert.deepEqual(kinds, ["user:first", "agent:Answer to first.", "user:second", "agent:Answer to second."]);
  // the stored turns have no idle events: fed to the turn rules they would leave busy on
  assert.equal(handle.busy, false);
  assert.equal(await handle.prompt([{ type: "text", text: "third" }]), "end_turn");
  assert.equal(textOf(rec.updates()), "Answer to first.Answer to second.Answer to third.");
});

test("open: live events during the open are held and come after the replay, after start() resolved", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  let resolvedAt = -1;
  // getEvents() answers late; meanwhile the runtime sends a live event (a title change of another client)
  s.w.session.getEvents = (target) => async () => {
    await target.rpc.name.set({ name: "Live title" });
    await sleep(100);
    return target.getEvents();
  };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  const rec = record(handle);
  await handle.start().then(() => (resolvedAt = rec.seen.length));
  await rec.wait((k, u) => k === "update" && u.sessionUpdate === "session_info_update", 5000, "the live title");
  const at = rec.seen.findIndex(([k, u]) => k === "update" && u.sessionUpdate === "session_info_update");
  assert.equal(at, resolvedAt, "the live event follows the whole replay and the start");
  assert.equal(rec.updates().filter((u) => u.sessionUpdate === "user_message_chunk").length, 2);
});

test("open of a session in use elsewhere: a notice first, and the open goes on", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  s.w.rpc = (rpc) => ({ ...rpc, sessions: { ...rpc.sessions, checkInUse: async ({ sessionIds }) => ({ inUse: sessionIds }) } });
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  const rec = record(handle);
  await handle.start();
  assert.deepEqual(rec.seen[0], ["notice", { text: IN_USE_TEXT }]);
  assert.ok(rec.updates().length >= 4);
});

test("an open that fails rejects and gives everything back; a slow one waits", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), load: { error: "the history is broken" } }`) });
  const { sessionId, cwd } = await history(t, s);
  const before = s.leases.length;
  await assert.rejects(s.backend.openSession(s.params({ cwd, sessionId, promptText: "p" })), /the history is broken/);
  assert.equal(s.leases.length, before + 1);
  assert.equal(s.leases.at(-1).released, true, "the lease is given back");
  assert.deepEqual(readdirSync(path.join(s.promptRoot, "run")), [], "and the prompt folder removed");
  await assert.rejects(s.backend.openSession(s.params({ cwd: fresh(), sessionId: "no-such-session" })), /not found/i);

  const slow = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), load: { delay: 600 } }`) });
  const old = await history(t, slow);
  const t0 = Date.now();
  const handle = await slow.backend.openSession(slow.params(old));
  await handle.start();
  assert.ok(Date.now() - t0 >= 550);
});

test("a getEvents() that fails makes start() reject", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  s.w.session.getEvents = () => async () => {
    throw new Error("cannot read the history");
  };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  await assert.rejects(handle.start(), /cannot read the history/);
  await handle.close();
});

// ---- close, exit, quit ---------------------------------------------------------------------------------------------

test("close during a turn: the prompt rejects, nothing is emitted after, the lease is given back", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, u) => k === "update" && u.content?.text === "Working");
  const n = rec.seen.length;
  await handle.close();
  await assert.rejects(p, /The session was closed/);
  await assert.rejects(handle.prompt([{ type: "text", text: "late" }]), /closed/);
  await sleep(200);
  assert.equal(rec.seen.length, n);
  assert.equal(handle.exited, true);
  assert.equal(s.leases[0].released, true);
  assert.equal(handle.answerPermission("x", "allow_once"), false);
  await handle.close();
});

test("the runtime killed during a turn: every handle gets exit, prompts reject, a new create works", async (t) => {
  const s = await setup(t);
  const a = await created(t, s);
  const b = await created(t, s);
  const { pid } = await s.leases[0].client.getStatus();
  const p = a.handle.prompt([{ type: "text", text: "wait" }]);
  await a.rec.wait((k, u) => k === "update" && u.content?.text === "Working");
  process.kill(pid);
  await assert.rejects(p, /Copilot stopped/);
  await a.rec.wait((k) => k === "exit", 5000, "a's exit");
  await b.rec.wait((k) => k === "exit", 5000, "b's exit");
  assert.equal(a.rec.of("exit").length, 1);
  assert.deepEqual(Object.keys(a.rec.of("exit")[0]).sort(), ["code", "signal", "stderr"]);
  assert.equal(a.handle.exited, true);
  const c = await created(t, s);
  assert.equal(await c.handle.prompt([{ type: "text", text: "again" }]), "end_turn");
  assert.notEqual((await s.leases.at(-1).client.getStatus()).pid, pid);
});

test("a call that fails with a lost connection tells the lease, and every handle ends", async (t) => {
  const s = await setup(t);
  s.w.session.send = () => async () => {
    throw new Error("Connection is disposed.");
  };
  const a = await created(t, s);
  const b = await created(t, s);
  const { pid } = await s.leases[0].client.getStatus();
  await assert.rejects(a.handle.prompt([{ type: "text", text: "x" }]), /disposed/);
  await b.rec.wait((k) => k === "exit", 5000, "b's exit");
  await until(() => !alive(pid), 5000, "the runtime to stop");
});

test("a session.shutdown of type error ends that handle with exit, the stderr its reason", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ prompts: [[{ e: { type: "session.shutdown", data: { shutdownType: "error", errorReason: "disk full" } } }, { wait: 5000 }]] }`) });
  const { handle, rec } = await created(t, s);
  const other = await created(t, s);
  await assert.rejects(handle.prompt([{ type: "text", text: "x" }]), /disk full/);
  assert.deepEqual(rec.of("exit"), [{ code: null, signal: null, stderr: "disk full" }]);
  assert.equal(other.rec.of("exit").length, 0, "the runtime lives on");
  assert.equal(s.leases[0].released, true);
});

test("stopAll: prompts reject, prompt folders go, the runtime stops, no exit is emitted", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s, { promptText: "p" });
  const { pid } = await s.leases[0].client.getStatus();
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, u) => k === "update" && u.content?.text === "Working");
  await s.backend.stopAll();
  await assert.rejects(p, /closed/);
  assert.deepEqual(readdirSync(path.join(s.promptRoot, "run")), []);
  await until(() => !alive(pid), 5000, "the runtime to stop");
  await sleep(100);
  assert.equal(rec.of("exit").length, 0);
});

// ---- list, login, placeholders ---------------------------------------------------------------------------------

test("listSessions: entries by rpc.sessions.list, title from the name, else the summary, the lease given back", async (t) => {
  const s = await setup(t);
  const listed = [];
  s.w.rpc = (rpc) => ({ ...rpc, sessions: { ...rpc.sessions, list: (p) => (listed.push(p), rpc.sessions.list(p)) } });
  const named = await created(t, s, { name: "Named child" });
  const plain = await created(t, s);
  await plain.handle.prompt([{ type: "text", text: "hi" }]);
  const before = s.leases.length;
  const { sessions, complete } = await s.backend.listSessions();
  assert.equal(complete, true);
  assert.deepEqual(listed, [{ source: "local" }]);
  assert.equal(s.leases.length, before + 1);
  assert.equal(s.leases.at(-1).released, true);
  const byId = new Map(sessions.map((x) => [x.sessionId, x]));
  assert.equal(byId.get(named.handle.sessionId).title, "Named child");
  assert.equal(byId.get(plain.handle.sessionId).title, "Early title");
  for (const x of sessions) {
    assert.deepEqual(Object.keys(x).sort(), ["cwd", "sessionId", "title", "updatedAt"]);
    assert.ok(existsSync(x.cwd));
    assert.equal(typeof x.updatedAt, "string");
  }
});

test("a start that fails is worded for the user; a signed-out Copilot needs the login hint", async (t) => {
  const s = await setup(t);
  const signedOut = { command: command("--signed-out"), source: "settings" };
  const e = await s.backend.createSession(s.params({ command: signedOut })).catch((x) => x);
  assert.equal(e.startFailure, true);
  assert.equal(s.backend.needsLogin(e), true);
  assert.ok(e.message.includes(LOGIN_HINT));
  const missing = await s.backend.createSession(s.params({ command: { command: `"${path.join(tmp, "no-such-copilot.exe")}"`, source: "session" } })).catch((x) => x);
  assert.equal(missing.startFailure, true);
  assert.match(missing.message, /^Could not start/);
  assert.match(missing.message, /session's own command/);
  assert.equal(needsLogin(new Error("Run copilot login first")), true);
  assert.equal(needsLogin(new Error("other")), false);
});

test("a caller's deadline bounds the create", async (t) => {
  const s = await setup(t, { setupTimeoutText: "too slow" });
  await assert.rejects(s.backend.createSession(s.params({ deadline: Date.now() - 1 })), /too slow/);
  // the lease that came after the deadline is given back
  await until(() => s.leases.length === 1 && s.leases[0].released, 10000, "the late lease to be given back");
});

test("the members not built yet answer honestly", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  assert.deepEqual(handle.capabilities, { images: true, liveContextTier: false, nativeHistory: false, modelConfirmation: false, commands: false });
  assert.deepEqual(handle.configOptions, []);
  assert.equal(handle.liveTier, null);
  assert.equal(await handle.setConfigOption("model", "x"), null);
  assert.deepEqual(await handle.setContextTier("long_context"), { reopen: true });
  assert.deepEqual(await handle.setPrompt("p"), { reopen: true });
  await assert.rejects(handle.command("compact", ""), /task 3\.9a/);
  await assert.rejects(handle.rename("n"), /task 3\.14/);
  await assert.rejects(handle.compact("i"), /task 3\.15/);
  await assert.rejects(handle.truncate({}), /task 3\.24/);
  await assert.rejects(s.backend.fork("x", {}, {}), /task 3\.23/);
  await assert.rejects(s.backend.countFrom("x", {}), /task 3\.22/);
  await assert.rejects(s.backend.delete("x"), (e) => e.message === s.backend.unbuilt.delete);
  assert.match(s.backend.unbuilt.delete, /task 3\.25/);
});
