// Tests for src/sdk-agent.mjs in orders the scripted runtime cannot be told to produce (a send() that never answers or
// answers after the Stop, an abort that fails, a stop during the start, a turn of the runtime's own while a prompt
// waits, the exit while a card is open...). A hand-made fake runtime stands in for createCopilotRuntime: every call is
// logged, every answer can be held back, and the test plays the session's events itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SdkAgent } from "../../src/sdk-agent.mjs";

const EVENTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const fixture = (name) => readFileSync(path.join(EVENTS, `${name}.jsonl`), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, what, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  promise.catch(() => {});
  return { promise, resolve, reject };
}
const lostError = () => new Error("Connection is disposed.");
const refused = (what) => Object.assign(new Error(`Request ${what} failed with message: refused`), { code: -32603 });

/** A fake SDK session: `impl.send(o)`, `impl.clear()`, `impl.abort()`, `impl.disconnect()`, `impl.answer(p)` replace
 *  the defaults (which answer at once). `emit(e)` plays an event of the runtime. */
function fakeSession(id, options, log) {
  const s = {
    sessionId: id,
    options,
    impl: {},
    sent: [],
    emit: (e) => options.events.onEvent(e),
    async send(o) {
      log.push(`send ${o.prompt}`);
      s.sent.push(o);
      return s.impl.send ? s.impl.send(o) : `m-${o.prompt}`;
    },
    async abort() {
      log.push("abort");
      if (s.impl.abort) return s.impl.abort();
    },
    async disconnect() {
      log.push("disconnect");
      if (s.impl.disconnect) return s.impl.disconnect();
    },
    rpc: {
      queue: {
        clear: async () => {
          log.push("clear");
          if (s.impl.clear) return s.impl.clear();
        },
      },
      permissions: {
        handlePendingPermissionRequest: async (p) => {
          log.push(`answer ${p.requestId} ${p.result.kind}`);
          return s.impl.answer ? s.impl.answer(p) : { success: true };
        },
      },
    },
  };
  return s;
}

/** A fake runtime: leases whose `exit(end)` plays the runtime's end; `impl.acquire()`, `impl.create(session)` replace
 *  the calls. */
function fakeRuntime() {
  const rt = { log: [], leases: [], sessions: [], impl: {} };
  rt.acquire = async () => {
    rt.log.push("acquire");
    if (rt.impl.acquire) await rt.impl.acquire();
    const listeners = new Set();
    const lease = {
      released: 0,
      lostCalls: 0,
      lost: () => (lease.lostCalls++, Promise.resolve()),
      release: () => (lease.released++, listeners.clear()),
      onExit: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
      exit: (end = { code: 1, signal: null, stderr: "" }) => [...listeners].forEach((fn) => fn(end)),
      client: {
        createSession: async (options) => {
          rt.log.push("createSession");
          const s = fakeSession(`s${rt.sessions.length + 1}`, options, rt.log);
          rt.sessions.push(s);
          return rt.impl.create ? rt.impl.create(s) : s;
        },
      },
    };
    rt.leases.push(lease);
    return lease;
  };
  return rt;
}

function record(agent) {
  const seen = [];
  for (const kind of ["status", "update", "queue", "turn_end", "permission", "permission_done", "notice", "error", "log"]) agent.on(kind, (p) => seen.push([kind, p]));
  const of = (kind) => seen.filter(([k]) => k === kind).map(([, p]) => p);
  return { seen, of, count: (kind) => of(kind).length, states: () => of("status").map((s) => s.state) };
}

function make(rt, o = {}) {
  let n = 0;
  const agent = new SdkAgent({
    name: "bob-1", role: "ROLE", cwd: "/work", relay: { url: "http://127.0.0.1:9/mcp?peer=broker%3Abob" }, runtime: rt, command: "copilot",
    cancelWaitMs: 50, settleWaitMs: 50, newId: () => `turn-${++n}`, ...o,
  });
  return { agent, rec: record(agent) };
}

/** An agent whose start has resolved. */
async function started(o) {
  const rt = fakeRuntime();
  const { agent, rec } = make(rt, o);
  await agent.start();
  return { rt, agent, rec, s: rt.sessions[0], lease: rt.leases[0] };
}

// The events of a prompt's turn as the runtime sends them (fixture turn), by the send() options it got.
const userMessage = (o, extra = {}) => ({ type: "user.message", data: { content: o.prompt, messageId: `m-${o.prompt}`, clientTurnId: o.clientTurnId, delivery: "idle", ...extra } });
const turnStart = { type: "assistant.turn_start", data: { turnId: "0" } };
const say = (t, id = "a1") => ({ type: "assistant.message_delta", data: { messageId: id, deltaContent: t } });
const turnEnd = { type: "assistant.turn_end", data: { turnId: "0" } };
const assistantIdle = (data = {}) => ({ type: "assistant.idle", data });
const sessionIdle = (data = {}) => ({ type: "session.idle", data });
function playTurn(s, o, text = "Done.") {
  for (const e of [userMessage(o), turnStart, say(text, `a-${o.prompt}`), turnEnd, assistantIdle(), sessionIdle()]) s.emit(e);
}

// ---- Stop ----

test("Stop when a send() never answers: the prompt is given up after the wait, the queue goes on, a late answer is ignored", async () => {
  const { agent, rec, s, rt } = await started();
  const late = deferred();
  s.impl.send = (o) => (o.prompt === "first" ? late.promise : `m-${o.prompt}`);
  agent.enqueue("first");
  agent.enqueue("second");
  await tick();
  await agent.cancel();
  assert.deepEqual(rec.of("turn_end"), ["cancelled"]);
  await until(() => s.sent.length === 2, "the second send");
  assert.deepEqual(rt.log.filter((l) => l !== "acquire" && l !== "createSession"), ["send first", "clear", "abort", "send second"]);
  late.resolve("m-first");
  await tick();
  playTurn(s, s.sent[1]);
  await until(() => rec.count("turn_end") === 2, "the second turn");
  assert.deepEqual(rec.of("turn_end"), ["cancelled", "end_turn"]);
  assert.deepEqual(rec.of("error"), []);
});

test("Stop when the send() answers after the clear and the abort: the agent lets go of the prompt; its late turn ends nothing", async () => {
  const { agent, rec, s, rt } = await started();
  const late = deferred();
  s.impl.send = (o) => (o.prompt === "first" ? late.promise : `m-${o.prompt}`);
  s.impl.abort = () => late.resolve("m-first"); // the answer comes right after the abort
  agent.enqueue("first");
  agent.enqueue("second");
  await tick();
  await agent.cancel();
  assert.deepEqual(rec.of("turn_end"), ["cancelled"]);
  await until(() => s.sent.length === 2, "the second send");
  // the runtime runs the first message after all, then the second from its queue, with no idle between (fixture queue)
  for (const e of [userMessage(s.sent[0]), turnStart, say("Late.", "a-first"), turnEnd]) s.emit(e);
  assert.deepEqual(rec.states().at(-1), "working", "the second prompt is out");
  playTurn(s, s.sent[1], "Second.");
  await until(() => rec.count("turn_end") === 2, "the second turn");
  assert.deepEqual(rec.of("turn_end"), ["cancelled", "end_turn"]);
  assert.deepEqual(rec.of("error"), []);
  assert.deepEqual(rt.log.filter((l) => l.startsWith("send")), ["send first", "send second"]);
  assert.equal(rec.states().at(-1), "idle");
});

test("Stop with prompts queued: the next one goes out after the abort and is not cancelled", async () => {
  const { agent, rec, s, rt } = await started();
  agent.enqueue("first");
  agent.enqueue("second");
  await tick();
  s.emit(userMessage(s.sent[0]));
  s.emit(turnStart);
  s.impl.abort = () => {
    for (const e of [{ type: "abort", data: { reason: "user_initiated" } }, turnEnd, assistantIdle({ aborted: true }), sessionIdle({ aborted: true })]) s.emit(e);
  };
  await agent.cancel();
  await until(() => s.sent.length === 2, "the second send");
  assert.deepEqual(rt.log.filter((l) => l !== "acquire" && l !== "createSession"), ["send first", "clear", "abort", "send second"]);
  playTurn(s, s.sent[1]);
  await until(() => rec.count("turn_end") === 2, "the second turn");
  assert.deepEqual(rec.of("turn_end"), ["cancelled", "end_turn"]);
});

test("a Stop whose abort() fails: the error is shown, the prompt is let go of, and the gate opens again", async () => {
  const { agent, rec, s, rt } = await started();
  s.impl.abort = () => {
    throw refused("session.abort");
  };
  agent.enqueue("first");
  agent.enqueue("second");
  await tick();
  s.emit(userMessage(s.sent[0]));
  await agent.cancel();
  assert.match(rec.of("error")[0].message, /session\.abort failed/);
  assert.deepEqual(rec.of("turn_end"), ["cancelled"]);
  await until(() => s.sent.length === 2, "the second send");
  await agent.cancel(); // the gate is open: a second Stop runs
  assert.equal(rt.log.filter((l) => l === "clear").length, 2);
});

test("a Stop whose queue.clear() fails still aborts; a second Stop while one runs does nothing", async () => {
  const { agent, rec, s, rt } = await started();
  const clearing = deferred();
  s.impl.clear = () => clearing.promise;
  agent.enqueue("first");
  await tick();
  s.emit(userMessage(s.sent[0]));
  const one = agent.cancel();
  const two = agent.cancel();
  clearing.reject(refused("session.queue.clear"));
  await Promise.all([one, two]);
  assert.equal(rt.log.filter((l) => l === "clear").length, 1);
  assert.equal(rt.log.filter((l) => l === "abort").length, 1);
  assert.equal(rec.count("error"), 1);
});

test("Stop before the session exists and after a close does nothing", async () => {
  const rt = fakeRuntime();
  const { agent } = make(rt);
  await agent.cancel();
  await agent.start();
  agent.stop();
  await agent.cancel();
  assert.deepEqual(rt.log.filter((l) => l === "clear" || l === "abort"), []);
});

// ---- the start ----

test("a stop while the lease is being acquired: no session is created, the lease is given back", async () => {
  const rt = fakeRuntime();
  const gate = deferred();
  rt.impl.acquire = () => gate.promise;
  const { agent, rec } = make(rt);
  const starting = agent.start();
  agent.enqueue("hello");
  agent.stop();
  gate.resolve();
  await assert.rejects(starting, /closed/);
  assert.deepEqual(rt.log, ["acquire"]);
  assert.equal(rt.leases[0].released, 1);
  assert.deepEqual(rec.of("status"), []);
});

test("a stop while the session is being created: it is disconnected when it comes, and the lease is given back", async () => {
  const rt = fakeRuntime();
  const gate = deferred();
  rt.impl.create = (s) => gate.promise.then(() => s);
  const { agent, rec } = make(rt);
  const starting = agent.start();
  await until(() => rt.log.includes("createSession"), "the create");
  agent.enqueue("hello");
  agent.stop();
  gate.resolve();
  await assert.rejects(starting, /closed/);
  await tick();
  assert.ok(rt.log.includes("disconnect"));
  assert.ok(rt.leases[0].released >= 1);
  assert.deepEqual(rt.sessions[0].sent, [], "nothing was sent");
  assert.deepEqual(rec.of("status"), []);
});

test("the runtime ends while the session is being created: the start fails with the end's words", async () => {
  const rt = fakeRuntime();
  const gate = deferred();
  rt.impl.create = () => gate.promise;
  const { agent, rec } = make(rt);
  const starting = agent.start();
  await until(() => rt.log.includes("createSession"), "the create");
  rt.leases[0].exit({ code: 7, signal: null, stderr: "out of memory\n" });
  gate.reject(lostError());
  await assert.rejects(starting, /^Error: Copilot stopped \(exit code 7\)\.\nout of memory$/);
  assert.equal(rt.leases[0].released, 1);
  assert.equal(rt.leases[0].lostCalls, 0, "an end the lease reported needs no lost()");
  assert.deepEqual(rec.of("error"), [], "the start's rejection is the report");
});

test("a create that fails rejects the start and gives the lease back", async () => {
  const rt = fakeRuntime();
  rt.impl.create = () => {
    throw refused("session.create");
  };
  const { agent } = make(rt);
  await assert.rejects(agent.start(), /session\.create failed/);
  assert.equal(rt.leases[0].released, 1);
  assert.equal(rt.leases[0].lostCalls, 0);
});

test("events that come before the create answers are handled after it, in order, before the first status", async () => {
  const rt = fakeRuntime();
  rt.impl.create = (s) => {
    s.emit({ type: "session.start", data: { sessionId: s.sessionId } });
    s.emit({ type: "session.title_changed", data: { title: "Early title" } });
    return s;
  };
  const { agent, rec } = make(rt);
  await agent.start();
  assert.deepEqual(
    rec.seen.filter(([k]) => k === "update" || k === "status").map(([k, p]) => (k === "update" ? p.sessionUpdate : p.state)),
    ["session_info_update", "idle"],
  );
});

// ---- the shown state ----

test("a turn of the runtime's own while a prompt waits: the state stays working until the prompt settles", async () => {
  const { agent, rec, s } = await started();
  agent.enqueue("mine");
  await tick();
  await tick(); // send() has answered: the prompt waits for its user.message
  // a background shell ended and the runtime started a turn nobody sent (fixture steering-immediate)
  s.emit(turnStart);
  s.emit(say("Background done.", "bg"));
  s.emit(turnEnd);
  s.emit(assistantIdle());
  assert.deepEqual(rec.states(), ["idle", "working"], "no idle while the prompt waits");
  playTurn(s, s.sent[0]);
  assert.deepEqual(rec.states(), ["idle", "working", "idle"]);
  // and a turn of its own with nothing of the agent's out: working, then idle
  s.emit(turnStart);
  s.emit(assistantIdle());
  assert.deepEqual(rec.states(), ["idle", "working", "idle", "working", "idle"]);
  assert.deepEqual(rec.of("turn_end"), ["end_turn"]);
});

test("a prompt sent at assistant.idle with session.idle before its answer runs and ends end_turn", async () => {
  const { agent, rec, s } = await started();
  const answer = deferred();
  s.impl.send = (o) => (o.prompt === "two" ? answer.promise : `m-${o.prompt}`);
  agent.enqueue("one");
  agent.enqueue("two");
  await tick();
  for (const e of [userMessage(s.sent[0]), turnStart, say("One."), turnEnd, assistantIdle()]) s.emit(e);
  assert.deepEqual(rec.of("turn_end"), ["end_turn"]);
  await tick();
  assert.equal(s.sent.length, 2, "the next prompt went out at the settle");
  s.emit(sessionIdle()); // the turn's session.idle, before the new send() answered ([run])
  answer.resolve("m-two");
  await tick();
  playTurn(s, s.sent[1], "Two.");
  assert.deepEqual(rec.of("turn_end"), ["end_turn", "end_turn"]);
  assert.deepEqual(rec.of("error"), []);
  assert.deepEqual(rec.of("notice"), []);
});

// ---- the end ----

test("the runtime's exit with a prompt running and a card open: the card goes, the reason once, then exited", async () => {
  const { agent, rec, s, lease, rt } = await started();
  agent.enqueue("p");
  agent.enqueue("queued");
  await tick();
  s.emit(userMessage(s.sent[0]));
  s.emit({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "bash", arguments: { command: "ls" } } });
  s.emit({ type: "permission.requested", data: { requestId: "r1", permissionRequest: { kind: "shell", toolCallId: "t1", fullCommandText: "ls", intention: "List", commands: [{ identifier: "ls" }] } } });
  assert.equal(rec.of("permission")[0].reqId, "bob-1:r1");
  const before = rec.seen.length;
  lease.exit({ code: 3, signal: null, stderr: "boom\n" });
  lease.exit({ code: 3, signal: null, stderr: "boom\n" }); // told twice: still once
  assert.deepEqual(rec.seen.slice(before).filter(([k]) => k !== "log").map(([k, p]) => [k, k === "error" ? p.message : p]), [
    ["queue", 0],
    ["permission_done", { reqId: "bob-1:r1" }],
    ["error", "Copilot stopped (exit code 3).\nboom"],
    ["status", { state: "exited", code: 3 }],
  ]);
  assert.equal(lease.released, 1);
  assert.equal(rt.log.includes("disconnect"), false, "the runtime is gone: nothing to disconnect");
  assert.equal(agent.enqueue("after"), false);
  assert.equal(agent.answerPermission("bob-1:r1", "allow_once"), false);
});

test("the runtime's exit without a prompt: the reason once, then exited", async () => {
  const { rec, lease } = await started();
  lease.exit({ code: null, signal: "SIGKILL", stderr: "" });
  assert.deepEqual(rec.of("error").map((e) => e.message), ["Copilot stopped (SIGKILL)."]);
  assert.deepEqual(rec.of("status").at(-1), { state: "exited", code: null });
});

test("session.shutdown of type error ends the session with its reason; the session is disconnected", async () => {
  const { rec, s, lease, rt } = await started();
  s.emit({ type: "session.shutdown", data: { shutdownType: "error", errorReason: "The model crashed" } });
  await tick();
  assert.deepEqual(rec.of("error").map((e) => e.message), ["Copilot ended the session with an error: The model crashed"]);
  assert.deepEqual(rec.of("status").at(-1), { state: "exited", code: null });
  assert.ok(rt.log.includes("disconnect"));
  assert.equal(lease.released, 1);
  s.emit({ type: "session.shutdown", data: { shutdownType: "routine" } });
  assert.equal(rec.count("error"), 1);
});

test("a send() that finds the connection lost stops the runtime; the exit, not the send, is reported", async () => {
  const { agent, rec, s, lease } = await started();
  s.impl.send = () => {
    throw lostError();
  };
  agent.enqueue("p");
  agent.enqueue("q");
  await until(() => lease.lostCalls === 1, "lost()");
  assert.deepEqual(rec.of("error"), []);
  assert.deepEqual(rec.states(), ["idle", "working"], "no idle in between");
  assert.equal(s.sent.length, 1, "nothing more is sent into a lost connection");
  assert.equal(agent.enqueue("r"), false, "no message is taken that the exit would drop");
  lease.exit({ code: 1, signal: null, stderr: "" });
  assert.equal(rec.count("error"), 1);
  assert.deepEqual(rec.of("turn_end"), []);
});

test("a send() that fails like a lost connection while Copilot still answers (lost() stops nothing): the error is shown, the queue goes on", async () => {
  const { agent, rec, s, lease } = await started();
  lease.lost = () => (lease.lostCalls++, Promise.resolve(false)); // the runtime's ping answered: no exit comes
  let n = 0;
  s.impl.send = (o) => {
    if (++n === 1) throw Object.assign(new Error("Request session.send failed: could not encode the message"), { code: -32099 });
    return `m-${o.prompt}`;
  };
  agent.enqueue("p");
  agent.enqueue("q");
  await until(() => lease.lostCalls === 1, "lost()");
  await until(() => s.sent.length === 2, "the next prompt");
  assert.deepEqual(rec.of("error").map((e) => e.message), ["Request session.send failed: could not encode the message"]);
  assert.equal(s.sent[1].prompt, "q");
  assert.equal(agent.enqueue("r"), true, "the agent takes messages again");
});

test("a session.error whose text reads like a lost connection is the turn's error: the runtime is not stopped", async () => {
  const { agent, rec, s, lease } = await started();
  agent.enqueue("p");
  await until(() => s.sent.length === 1, "the send");
  await tick();
  const o = s.sent[0];
  s.emit(userMessage(o));
  s.emit(turnStart);
  s.emit({ type: "session.error", data: { errorType: "query", message: "Execution failed: read ECONNRESET", originatingMessageId: `m-${o.prompt}` } });
  for (const e of [turnEnd, assistantIdle(), sessionIdle()]) s.emit(e);
  await until(() => rec.count("error") === 1, "the turn's error");
  assert.match(rec.of("error")[0].message, /ECONNRESET/);
  assert.equal(lease.lostCalls, 0);
  assert.equal(rec.states().at(-1), "idle");
});

test("a send() given up by a Stop: its late message is a turn nobody of the agent sent, and a second Stop does not wait for it", async () => {
  const { agent, rec, s } = await started({ cancelWaitMs: 300 });
  const late = deferred();
  s.impl.send = (o) => (o.prompt === "first" ? late.promise : `m-${o.prompt}`);
  agent.enqueue("first");
  await tick();
  await agent.cancel();
  assert.deepEqual(rec.of("turn_end"), ["cancelled"]);
  assert.equal(rec.states().at(-1), "idle");
  // another client's turn while that send() still has not answered: a Stop of it does not wait for the given-up send
  s.emit(userMessage({ prompt: "other", clientTurnId: "other-client" }));
  s.emit(turnStart);
  assert.equal(rec.states().at(-1), "working");
  const t0 = Date.now();
  await agent.cancel();
  assert.ok(Date.now() - t0 < 250, "the second Stop did not wait for the given-up send");
  for (const e of [turnEnd, assistantIdle(), sessionIdle()]) s.emit(e);
  assert.equal(rec.states().at(-1), "idle");
  // the runtime answers and runs the given-up message after all: busy, as another client's turn
  late.resolve("m-first");
  await tick();
  s.emit(userMessage(s.sent[0]));
  s.emit(turnStart);
  assert.equal(rec.states().at(-1), "working");
  for (const e of [turnEnd, assistantIdle(), sessionIdle()]) s.emit(e);
  assert.equal(rec.states().at(-1), "idle");
  assert.deepEqual(rec.of("turn_end"), ["cancelled"]);
});

test("a send() the runtime refuses: the error is shown and the queue goes on", async () => {
  const { agent, rec, s } = await started();
  s.impl.send = (o) => {
    if (o.prompt === "bad") throw refused("session.send");
    return `m-${o.prompt}`;
  };
  agent.enqueue("bad");
  agent.enqueue("good");
  await until(() => s.sent.length === 2, "the second send");
  assert.match(rec.of("error")[0].message, /session\.send failed/);
  playTurn(s, s.sent[1]);
  assert.deepEqual(rec.of("turn_end"), ["end_turn"]);
});

test("stop(): disconnect and release behind it, the prompt in flight ends without a word", async () => {
  const { agent, rec, s, lease, rt } = await started();
  agent.enqueue("p");
  agent.enqueue("q");
  await tick();
  s.emit(userMessage(s.sent[0]));
  const before = rec.seen.length;
  agent.stop();
  await tick();
  assert.deepEqual(rec.seen.slice(before).filter(([k]) => k !== "log"), [["queue", 0]]);
  assert.ok(rt.log.includes("disconnect"));
  assert.equal(rt.log.includes("abort"), false, "no abort: the disconnect ends the turn");
  assert.equal(lease.released, 1);
  for (const e of [turnEnd, assistantIdle(), sessionIdle()]) s.emit(e);
  assert.deepEqual(rec.seen.slice(before).filter(([k]) => k !== "log"), [["queue", 0]]);
});

// ---- permissions ----

const shellRequest = (requestId, extra = {}) => ({
  type: "permission.requested",
  data: { requestId, permissionRequest: { kind: "shell", toolCallId: "t1", fullCommandText: "ls", intention: "List", commands: [{ identifier: "ls" }] }, ...extra },
});

test("a permission answer that comes too late (success: false) needs nothing; a refused one is shown; a lost connection stops the runtime", async () => {
  const { agent, rec, s, lease } = await started();
  s.impl.answer = () => ({ success: false });
  s.emit(shellRequest("r1"));
  assert.equal(agent.answerPermission("bob-1:r1", "allow_once"), true);
  await tick();
  assert.deepEqual(rec.of("error"), []);
  assert.ok(rec.of("log").some((l) => l.includes("too late")));

  s.impl.answer = () => {
    throw refused("session.permissions.handlePendingPermissionRequest");
  };
  s.emit(shellRequest("r2"));
  assert.equal(agent.answerPermission("bob-1:r2", "reject_once"), true);
  await tick();
  assert.equal(rec.count("error"), 1);
  assert.equal(lease.lostCalls, 0);

  s.impl.answer = () => {
    throw lostError();
  };
  s.emit(shellRequest("r3"));
  assert.equal(agent.answerPermission("bob-1:r3", null), true);
  await until(() => lease.lostCalls === 1, "lost()");
  assert.equal(rec.count("error"), 1);
});

test("a request a hook answered shows no card", async () => {
  const { rec, s } = await started();
  s.emit(shellRequest("r1", { resolvedByHook: true }));
  assert.deepEqual(rec.of("permission"), []);
});

/** The events of fixture mcp up to its permission request, with the probe's tool renamed (and `edit` applied). */
function mcpEvents(edit = (e) => e, tool = "send_message") {
  const events = fixture("mcp").map((e) => JSON.parse(JSON.stringify(e).replaceAll("probe_echo", tool)));
  return events.slice(0, events.findIndex((e) => e.type === "permission.requested") + 1).map(edit);
}

test("auto-approval on the events of fixture mcp: the relay's own server is marked, with the tool's bare name", async () => {
  const { rec, s } = await started();
  for (const e of mcpEvents()) s.emit(e);
  const [p] = rec.of("permission");
  assert.equal(p.relay, true);
  assert.equal(p.tool, "send_message");
  assert.equal(p.toolCall.title, "relay-send_message");
});

test("fixture mcp: a server named relay from another source, or a tool that is no relay tool, is not marked", async () => {
  const project = (e) => (e.type === "tool.execution_start" ? { ...e, data: { ...e.data, mcpConfigSource: "project" } } : e);
  for (const events of [mcpEvents(project), mcpEvents(undefined, "probe_echo")]) {
    const { rec, s } = await started();
    for (const e of events) s.emit(e);
    const [p] = rec.of("permission");
    assert.equal(p.relay, false);
    assert.equal("tool" in p, false);
  }
});

// ---- robustness ----

test("a listener that throws does not stop the turn rules", async () => {
  const { agent, rec, s } = await started();
  agent.on("update", () => {
    throw new Error("listener bug");
  });
  agent.enqueue("p");
  await tick();
  playTurn(s, s.sent[0]);
  assert.deepEqual(rec.of("turn_end"), ["end_turn"]);
  assert.ok(rec.of("log").some((l) => l.includes("listener bug") && l.endsWith("\n")));
});

test("a notice of the turn rules is emitted as a notice", async () => {
  const { rec, s } = await started();
  s.emit({ type: "session.error", data: { message: "Something went wrong for the whole session." } });
  assert.deepEqual(rec.of("notice"), ["Something went wrong for the whole session."]);
});
