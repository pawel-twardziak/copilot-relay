// Tests for backend/sdk-backend.mjs in orders the scripted runtime cannot be told to produce (a send() that fails
// inside the cancel wait, an exit while a create is under way, a close during getEvents()...). A hand-made fake
// runtime stands in for createCopilotRuntime: every call is logged, every answer can be held back.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createSdkBackend, unreadText } from "../backend/sdk-backend.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sdk-backend-orders-"));
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
let dirs = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, ms = 2000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(5);
  }
}
const state = (p) => Promise.race([p.then((v) => ({ value: v }), (e) => ({ error: e.message })), tick().then(() => "pending")]);
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/** A fake SDK session: `impl.send(o)`, `impl.getEvents()`, `impl.disconnect()` ... replace the defaults. The calls the
 *  config options are read with answer a session on no named model with the default permissions; `impl[path]`
 *  ("model.getCurrent", ...) replaces one (it gets the params and the default answer's function), and `reads` counts
 *  them by path. The model catalog as measured (design 4.5, [run]): `catalog` false until model.list; until then a
 *  switchTo with requireAvailable answers `cancelled`. */
function fakeSession(id, options, log, noJournal = new Set()) {
  const reads = {};
  const calls = []; // every rpc call of the session as [path, params]
  const call = (p, fallback) => async (params) => {
    reads[p] = (reads[p] ?? 0) + 1;
    calls.push([p, params]);
    const original = () => (typeof fallback === "function" ? fallback(params) : fallback);
    return s.impl[p] ? s.impl[p](params, original) : original();
  };
  const s = {
    sessionId: id,
    options,
    impl: {},
    catalog: false, // the session's model catalog is resolved
    emit: (e) => {
      if (e?.type === "user.message" && !e.agentId) noJournal.delete(id); // a turn stores the session [run]
      return options.events.onEvent(e);
    },
    async send(o) {
      log.push(`send ${o.prompt}`);
      const answer = await (s.impl.send ? s.impl.send(o) : `m-${o.prompt}`);
      noJournal.delete(id); // the runtime took the message: the turn stores the session
      return answer;
    },
    async getEvents() {
      log.push("getEvents");
      return s.impl.getEvents ? s.impl.getEvents() : [];
    },
    async abort() {
      log.push("abort");
      if (s.impl.abort) return s.impl.abort();
    },
    async disconnect() {
      log.push(`disconnect ${id}`);
      if (options.name) noJournal.delete(id); // a name at the create stores the session at its disconnect [run]
      if (s.impl.disconnect) return s.impl.disconnect();
    },
    reads,
    calls,
    rpc: {
      queue: {
        clear: async () => {
          log.push("clear");
          if (s.impl.clear) return s.impl.clear();
        },
      },
      permissions: {
        handlePendingPermissionRequest: call("permissions.handlePendingPermissionRequest", { success: true }),
        getMode: call("permissions.getMode", { mode: "manual" }),
        getCapabilities: call("permissions.getCapabilities", { assistedApproval: false }),
        setMode: call("permissions.setMode", { success: true }),
      },
      model: {
        getCurrent: call("model.getCurrent", {}),
        startupAdmission: call("model.startupAdmission", () => ({ catalogReady: s.catalog, requiresEnablement: false, claimedEnablement: false })),
        list: call("model.list", () => ((s.catalog = true), { list: [], modelPriceCategories: [], quotaSnapshots: {}, resolvedAuthLogin: "fake", auto: { tiers: [] }, providers: [] })),
        switchTo: call("model.switchTo", (p) => (p?.requireAvailable && !s.catalog ? { status: "cancelled", deferred: false, modelState: {} } : { status: "applied" })),
      },
      mode: { get: call("mode.get", "interactive"), set: call("mode.set", { status: "unchanged", modeApplied: true }) },
      agent: { list: call("agent.list", { agents: [] }), getCurrent: call("agent.getCurrent", { agent: null }), select: call("agent.select", {}), deselect: call("agent.deselect", null) },
      name: { get: call("name.get", { name: null }), set: call("name.set", undefined) },
      plan: { readSqlTodos: call("plan.readSqlTodos", { rows: [] }) },
      commands: { list: call("commands.list", { commands: [] }), invoke: call("commands.invoke", { kind: "completed" }) },
      options: { update: call("options.update", { success: true }) },
      history: { truncate: call("history.truncate", { eventsRemoved: 0 }) },
      mcp: { list: call("mcp.list", { servers: [] }), listConfigured: call("mcp.listConfigured", { servers: [] }), reload: call("mcp.reload", {}) },
      interruptMainTurn: call("interruptMainTurn", { interrupted: false }),
    },
  };
  return s;
}

/** A fake runtime: `acquire` gives leases whose `exit(end)` plays the runtime's end; `impl.*` replaces calls.
 *  `noJournal`: the ids whose readPersistedEvents fails with the measured words (design 4.6 [run]): a session it
 *  created, until its first turn (or, named at its create, its disconnect), and one it deleted. Any other id answers
 *  STORED. */
function fakeRuntime() {
  const rt = { log: [], leases: [], sessions: [], impl: {}, stopped: 0, noJournal: new Set() };
  let n = 0;
  rt.acquire = async (command, options) => {
    if (rt.impl.acquire) await rt.impl.acquire(command, options);
    const listeners = new Set();
    const lease = {
      released: 0,
      lost: () => (lease.lostCalls++, Promise.resolve()),
      lostCalls: 0,
      release: () => (lease.released++, listeners.clear()),
      onExit: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
      exit: (end = { code: 1, signal: null, stderr: "" }) => [...listeners].forEach((fn) => fn(end)),
      client: {
        createSession: async (options) => {
          // the create's own id when it names one (the backend's recreate), as the runtime takes it [run]
          rt.log.push(options.sessionId ? `createSession ${options.sessionId}` : "createSession");
          const s = fakeSession(options.sessionId ?? `s${++n}`, options, rt.log, rt.noJournal);
          rt.noJournal.add(s.sessionId); // nothing stored before the first turn [run]
          rt.sessions.push(s);
          return rt.impl.create ? rt.impl.create(s, lease) : s;
        },
        resumeSession: async (id, options) => {
          rt.log.push(`resumeSession ${id}`);
          const s = fakeSession(id, options, rt.log, rt.noJournal);
          rt.sessions.push(s);
          return rt.impl.resume ? rt.impl.resume(s, lease) : s;
        },
        rpc: {
          sessions: {
            checkInUse: async (p) => (rt.impl.checkInUse ? rt.impl.checkInUse(p) : { inUse: [] }),
            list: async (p) => (rt.impl.list ? rt.impl.list(p) : { sessions: [] }),
            readPersistedEvents: async (p) => {
              rt.log.push(`readPersistedEvents ${p.sessionId}`);
              if (rt.impl.readPersistedEvents) return rt.impl.readPersistedEvents(p);
              if (rt.noJournal.has(p.sessionId)) throw new Error(`Request sessions.readPersistedEvents failed with message: ${NO_JOURNAL}${p.sessionId}`);
              return { events: STORED, hasMore: false, cursorStatus: "ok" };
            },
            fork: async (p) => (rt.impl.fork ? rt.impl.fork(p) : { sessionId: "forked" }),
          },
        },
        listModels: async () => (rt.impl.listModels ? rt.impl.listModels() : []),
        getSessionMetadata: async (id) => (rt.impl.metadata ? rt.impl.metadata(id) : undefined),
        deleteSession: async (id) => {
          rt.log.push(`deleteSession ${id}`);
          const answer = await (rt.impl.deleteSession ? rt.impl.deleteSession(id) : undefined);
          rt.noJournal.add(id); // a deleted session has no journal [run]
          return answer;
        },
      },
    };
    rt.leases.push(lease);
    return lease;
  };
  rt.stopAll = async () => void rt.stopped++;
  return rt;
}

function setup(t, deps = {}) {
  const rt = fakeRuntime();
  const promptRoot = path.join(tmp, `prompts-${++dirs}`);
  const backend = createSdkBackend({ runtime: rt, settingsCommand: () => ({ command: "copilot", source: "settings" }), promptRoot, cancelWaitMs: 100, closeWaitMs: 100, ...deps });
  t.after(() => backend.stopAll());
  const params = (x = {}) => ({ cwd: tmp, command: { command: "copilot", source: "settings" }, tier: null, promptText: "", relay: null, ...x });
  const runDir = () => {
    try {
      return readdirSync(path.join(promptRoot, "run"));
    } catch {
      return [];
    }
  };
  return { rt, backend, params, runDir };
}

function record(handle) {
  const seen = [];
  for (const k of ["update", "permission", "notice", "exit"]) handle.on(k, (p) => seen.push([k, p]));
  return seen;
}

// SDK events as the runtime sends them
let ids = 0;
const userMessage = (clientTurnId, text = "x") => ({ id: `e${++ids}`, type: "user.message", data: { content: text, clientTurnId, messageId: `u${ids}` } });
const sessionIdle = () => ({ id: `e${++ids}`, type: "session.idle", data: {} });
const toolStart = (toolCallId) => ({ id: `e${++ids}`, type: "tool.execution_start", data: { toolCallId, toolName: "bash", arguments: { command: "ls" } } });
// a stored history (readPersistedEvents): one message "x" and its reply
const STORED = [
  { id: "h1", type: "session.start", data: { context: { cwd: "/w" } } },
  { id: "h2", type: "user.message", data: { content: "x" } },
  { id: "h3", type: "assistant.message", data: { content: "y" } },
];
// what readPersistedEvents answers, before the id, for a session Copilot stores nothing of ([run] CLI 1.0.119, design 4.6)
const NO_JOURNAL = "Persisted event journal is unavailable for session ";

async function created(t, s, extra) {
  const handle = await s.backend.createSession(s.params(extra));
  const seen = record(handle);
  await handle.start();
  return { handle, seen, session: s.rt.sessions.at(-1), lease: s.rt.leases.at(-1) };
}

// ---- Stop -------------------------------------------------------------------------------------------------------

test("the send under way fails inside the cancel wait: Stop does not reject, and still clears and aborts", async (t) => {
  const s = setup(t, { cancelWaitMs: 1000 });
  const { handle, session } = await created(t, s);
  const send = deferred();
  session.impl.send = () => send.promise;
  const p = handle.prompt([{ type: "text", text: "one" }]);
  await tick();
  const stopping = handle.cancel();
  send.reject(new Error("Request session.send failed with message: refused"));
  await stopping;
  assert.equal(await p, "cancelled");
  assert.deepEqual(s.rt.log.slice(-2), ["clear", "abort"]);
});

test("a second Stop while one runs also cancels a prompt queued since the first", async (t) => {
  const s = setup(t, { cancelWaitMs: 300 });
  const { handle, session } = await created(t, s);
  session.impl.send = () => new Promise(() => {});
  const first = handle.prompt([{ type: "text", text: "one" }]);
  await tick();
  const stopping = handle.cancel();
  const queued = handle.prompt([{ type: "text", text: "two" }]);
  const again = handle.cancel();
  assert.equal(again, stopping, "the second Stop joins the gate");
  assert.equal(await queued, "cancelled");
  await stopping;
  assert.equal(await first, "cancelled");
  assert.equal(s.rt.log.filter((l) => l.startsWith("send")).length, 1);
});

test("the runtime ends during the cancel wait: no clear, no abort, the prompt rejects", async (t) => {
  const s = setup(t, { cancelWaitMs: 1000 });
  const { handle, session, lease } = await created(t, s);
  session.impl.send = () => new Promise(() => {});
  const p = handle.prompt([{ type: "text", text: "one" }]);
  await tick();
  const stopping = handle.cancel();
  lease.exit({ code: 3, signal: null, stderr: "" });
  await stopping;
  await assert.rejects(p, /Copilot stopped \(exit code 3\)/);
  assert.equal(s.rt.log.includes("clear"), false);
  assert.equal(s.rt.log.includes("abort"), false);
});

test("Stop after close does nothing", async (t) => {
  const s = setup(t);
  const { handle } = await created(t, s);
  await handle.close();
  await handle.cancel();
  assert.equal(s.rt.log.includes("clear"), false);
  assert.equal(s.rt.log.includes("abort"), false);
});

test("a queue.clear() that never answers: Stop still sends the abort, and the gate opens", async (t) => {
  const s = setup(t, { cancelWaitMs: 100 });
  const { handle, session } = await created(t, s);
  session.impl.clear = () => new Promise(() => {});
  const stopping = handle.cancel();
  const p = handle.prompt([{ type: "text", text: "after" }]);
  assert.equal(await Promise.race([stopping.then(() => "opened"), sleep(1500).then(() => "shut")]), "opened");
  assert.ok(s.rt.log.includes("abort"), "the abort went out");
  await until(() => s.rt.log.includes("send after"));
  assert.equal(await state(p), "pending");
});

test("a queue.clear() that answers after its bound settles nothing: a prompt sent after the Stop keeps waiting", async (t) => {
  const s = setup(t, { cancelWaitMs: 100 });
  const { handle, session } = await created(t, s);
  const clear = deferred();
  session.impl.clear = () => clear.promise;
  const stopping = handle.cancel();
  const p = handle.prompt([{ type: "text", text: "after" }]);
  await stopping;
  await until(() => s.rt.log.includes("send after"));
  await tick();
  clear.resolve(); // late: the gate is open, "after" waits in Copilot's queue
  await tick();
  await tick();
  assert.equal(await state(p), "pending");
});

test("an abort() that never answers does not keep the gate shut", async (t) => {
  const s = setup(t, { cancelWaitMs: 100 });
  const { handle, session } = await created(t, s);
  session.impl.abort = () => new Promise(() => {});
  const stopping = handle.cancel();
  const p = handle.prompt([{ type: "text", text: "after" }]);
  assert.equal(await Promise.race([stopping.then(() => "opened"), sleep(1500).then(() => "shut")]), "opened");
  await until(() => s.rt.log.includes("send after"));
  assert.equal(await state(p), "pending");
});

test("an RPC answer with a lost connection's words (a proxy's socket hang up) does not report the client lost", async (t) => {
  const s = setup(t);
  const answer = (words) => () => {
    throw Object.assign(new Error(`Request session.commands.invoke failed with message: ${words}`), { code: -32603 });
  };
  s.rt.impl.create = (session) => ((session.impl["commands.list"] = answer("socket hang up")), session);
  const { handle, session, lease } = await created(t, s);
  for (const words of ["socket hang up", "Connection closed", "read ECONNRESET"]) {
    session.impl["commands.invoke"] = answer(words);
    await assert.rejects(handle.command("context"), new RegExp(words));
  }
  assert.equal(lease.lostCalls, 0, "an answer came over the connection: it works");
  // the connection itself gone: told
  session.impl["commands.invoke"] = () => { throw new Error("Connection is disposed."); };
  await assert.rejects(handle.command("context"), /disposed/);
  assert.equal(lease.lostCalls, 1);
});

test("a prompt sent while the cancel gate is shut waits for the whole gate (clear and abort), then goes out", async (t) => {
  const s = setup(t);
  const { handle, session } = await created(t, s);
  const clear = deferred();
  const abort = deferred();
  session.impl.clear = () => clear.promise;
  session.impl.abort = () => abort.promise;
  const stopping = handle.cancel();
  const p = handle.prompt([{ type: "text", text: "after" }]);
  await sleep(20);
  clear.resolve();
  await sleep(20);
  assert.equal(s.rt.log.includes("send after"), false, "nothing sent while the gate is shut");
  abort.resolve();
  await stopping;
  assert.equal(await state(p), "pending");
  await tick();
  assert.ok(s.rt.log.includes("send after"));
});

// ---- the turn rules see every live event ------------------------------------------------------------------------

test("busy from a tool start of a turn the app did not start (every live event reaches the turn rules)", async (t) => {
  const s = setup(t);
  const { handle, session } = await created(t, s);
  assert.equal(handle.busy, false);
  session.emit(toolStart("other-1"));
  assert.equal(handle.busy, true);
  session.emit(sessionIdle());
  assert.equal(handle.busy, false);
  session.emit(userMessage("someone-else"));
  assert.equal(handle.busy, true);
});

// ---- create, open, start ----------------------------------------------------------------------------------------

test("create: a lost connection is told to the lease, and the lease and prompt folder are given back", async (t) => {
  const s = setup(t);
  s.rt.impl.create = () => Promise.reject(new Error("Connection is disposed."));
  await assert.rejects(s.backend.createSession(s.params({ promptText: "p" })), /disposed/);
  assert.equal(s.rt.leases[0].lostCalls, 1);
  assert.equal(s.rt.leases[0].released, 1);
  assert.deepEqual(s.runDir(), []);
  s.rt.impl.create = () => Promise.reject(new Error("bad options"));
  await assert.rejects(s.backend.createSession(s.params()), /bad options/);
  assert.equal(s.rt.leases[1].lostCalls, 0, "an answer of the runtime is no lost connection");
});

test("the lease is given back when relay() or the prompt folder fails", async (t) => {
  const s = setup(t);
  await assert.rejects(
    s.backend.createSession(
      s.params({
        relay: () => {
          throw new Error("no relay");
        },
      }),
    ),
    /no relay/,
  );
  assert.equal(s.rt.leases[0].released, 1);
  const bad = setup(t, {});
  const file = path.join(tmp, `a-file-${++dirs}`);
  (await import("node:fs")).writeFileSync(file, "");
  const b = createSdkBackend({ runtime: bad.rt, settingsCommand: () => ({ command: "copilot", source: "settings" }), promptRoot: path.join(file, "sub") });
  const e = await b.createSession(bad.params({ promptText: "p" })).catch((x) => x);
  assert.match(e.message, /Could not write this session's prompt/);
  assert.equal(e.startFailure, true);
  assert.equal(bad.rt.leases[0].released, 1);
});

test("the runtime ends while the create is under way and the create answers all the same", async (t) => {
  const s = setup(t);
  s.rt.impl.create = async (session, lease) => {
    lease.exit({ code: 1, signal: null, stderr: "" });
    return session;
  };
  await assert.rejects(s.backend.createSession(s.params({ promptText: "p" })), /Copilot stopped \(exit code 1\)/);
  assert.ok(s.rt.log.includes("disconnect s1"), "the session nobody holds is disconnected");
  assert.equal(s.rt.leases[0].released, 1, "given back once, by the end");
  assert.deepEqual(s.runDir(), []);
  await s.backend.stopAll();
  assert.equal(s.rt.log.filter((l) => l === "disconnect s1").length, 1, "it is not in the backend's handles");
});

test("the default create bound: a create that never answers fails after startTimeoutMs, and is disconnected when it comes", async (t) => {
  const s = setup(t, { startTimeoutMs: 150 });
  const late = deferred();
  s.rt.impl.create = () => late.promise;
  await assert.rejects(s.backend.createSession(s.params()), /did not answer within 0\.15 seconds/);
  assert.equal(s.rt.leases[0].released, 1);
  late.resolve(s.rt.sessions[0]);
  await sleep(10);
  assert.ok(s.rt.log.includes("disconnect s1"));
});

test("the default create bound covers a runtime that never starts: the start's words, not a caller's", async (t) => {
  const s = setup(t, { startTimeoutMs: 150 });
  s.rt.impl.acquire = () => new Promise(() => {});
  await assert.rejects(s.backend.createSession(s.params()), /^Error: Copilot did not answer within 0\.15 seconds\.$/);
});

test("a checkInUse that fails or does not answer: the open goes on without the notice", async (t) => {
  const s = setup(t, { checkInUseMs: 100 });
  const warn = t.mock.method(console, "warn", () => {});
  s.rt.impl.checkInUse = () => Promise.reject(new Error("unknown method"));
  const a = await s.backend.openSession(s.params({ sessionId: "old-1" }));
  const seenA = record(a);
  await a.start();
  assert.deepEqual(seenA.filter(([k]) => k === "notice"), []);
  s.rt.impl.checkInUse = () => new Promise(() => {});
  const t0 = Date.now();
  const b = await s.backend.openSession(s.params({ sessionId: "old-2" }));
  assert.ok(Date.now() - t0 < 2000);
  await b.start();
  assert.equal(warn.mock.calls.length, 2);
});

test("close during getEvents(): start() rejects closed, nothing is replayed", async (t) => {
  const s = setup(t);
  const events = deferred();
  s.rt.impl.resume = (session) => ((session.impl.getEvents = () => events.promise), session);
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  const seen = record(handle);
  const starting = handle.start();
  await tick();
  await handle.close();
  events.resolve([userMessage("x", "stored")]);
  await assert.rejects(starting, /The session was closed/);
  assert.deepEqual(seen, []);
});

test("close during a getEvents() that never answers: start() rejects closed, it does not wait for ever", async (t) => {
  const s = setup(t);
  s.rt.impl.resume = (session) => ((session.impl.getEvents = () => new Promise(() => {})), session);
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  const seen = record(handle);
  const starting = handle.start();
  await tick();
  await handle.close();
  assert.match(String((await Promise.race([starting.then(() => "resolved", (e) => e.message), sleep(1000).then(() => "pending")]))), /The session was closed/);
  assert.deepEqual(seen, []);
});

test("nothing reaches the window after close: the runtime's events for the session are dropped", async (t) => {
  const s = setup(t);
  const { handle, session, seen } = await created(t, s);
  await handle.close();
  const before = seen.length;
  session.emit(userMessage("other", "late"));
  session.emit({ id: `e${++ids}`, type: "assistant.message", data: { messageId: "late-1", content: "late reply" } });
  session.emit(toolStart("late-tool"));
  session.emit({ id: `e${++ids}`, type: "permission.requested", data: { requestId: "late-req", permissionRequest: { kind: "shell", toolCallId: "late-tool", fullCommandText: "ls", commands: [{ identifier: "ls" }] }, promptRequest: { kind: "commands" } } });
  session.emit(sessionIdle());
  await tick();
  assert.deepEqual(seen.slice(before), []);
});

test("a user message both in the stored history and held during the replay is shown once", async (t) => {
  const s = setup(t);
  const events = deferred();
  let opened;
  s.rt.impl.resume = (session) => ((session.impl.getEvents = () => events.promise), (opened = session));
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  const seen = record(handle);
  const starting = handle.start();
  await tick();
  const message = { id: "both-1", type: "user.message", data: { content: "stored and held", messageId: "u-both" } };
  opened.emit(message); // held: start() has not replayed yet
  events.resolve([message]); // and stored by the time getEvents() answered
  await starting;
  await tick();
  await tick();
  const shown = seen.filter(([k, u]) => k === "update" && u.sessionUpdate === "user_message_chunk" && u.content?.text === "stored and held");
  assert.equal(shown.length, 1);
});

test("start() after close rejects closed", async (t) => {
  const s = setup(t);
  const handle = await s.backend.createSession(s.params());
  await handle.close();
  await assert.rejects(handle.start(), /The session was closed/);
});

// ---- close, exit, quit -------------------------------------------------------------------------------------------

test("close: the disconnect is bounded, the lease given back, the handle leaves the backend", async (t) => {
  const s = setup(t, { closeWaitMs: 100 });
  const { handle, session, lease } = await created(t, s);
  session.impl.disconnect = () => new Promise(() => {});
  const t0 = Date.now();
  await handle.close();
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(lease.released, 1);
  await s.backend.stopAll();
  assert.equal(lease.released, 1, "stopAll does not drop it again");
});

test("a shutdown of type error disconnects the session", async (t) => {
  const s = setup(t);
  const { handle, session, seen } = await created(t, s);
  session.emit({ id: "x", type: "session.shutdown", data: { shutdownType: "error", errorReason: "disk full" } });
  await tick();
  assert.ok(s.rt.log.includes("disconnect s1"));
  assert.deepEqual(seen.filter(([k]) => k === "exit"), [["exit", { code: null, signal: null, stderr: "disk full" }]]);
  assert.equal(handle.exited, true);
});

test("stopAll releases every handle's lease, without a disconnect", async (t) => {
  const s = setup(t);
  const a = await created(t, s);
  const b = await created(t, s);
  // sessions Copilot stores (a turn); a turnless one is deleted at quit (the tests of design 4.6 below)
  for (const { session } of [a, b]) session.emit(userMessage("other"));
  await s.backend.stopAll();
  assert.equal(a.lease.released, 1);
  assert.equal(b.lease.released, 1);
  assert.equal(s.rt.log.some((l) => l.startsWith("disconnect")), false);
  assert.equal(s.rt.stopped, 1);
});

// ---- a session before its first turn (design 4.6) ---------------------------------------------------------------

const deletes = (s) => s.rt.log.filter((l) => l.startsWith("deleteSession"));

test("a close before the first turn deletes the session after its disconnect, on its own lease; a turn, a send the runtime took or under way, or a name at the create keeps it", async (t) => {
  const s = setup(t);
  const turnless = await created(t, s);
  let releasedAtDelete = null;
  s.rt.impl.deleteSession = () => void (releasedAtDelete = turnless.lease.released);
  await turnless.handle.close();
  assert.deepEqual(s.rt.log.slice(-2), ["disconnect s1", "deleteSession s1"]);
  assert.equal(releasedAtDelete, 0, "deleted on the handle's lease, before it is given back");
  assert.equal(turnless.lease.released, 1);
  assert.equal(s.rt.leases.length, 1, "no lease of its own");
  // a sub-agent's user.message is no turn of the session
  const sub = await created(t, s);
  sub.session.emit({ ...userMessage("sub"), agentId: "sub-1" });
  await sub.handle.close();
  assert.equal(s.rt.log.at(-1), "deleteSession s2");

  // kept: a root user.message (here of a turn the app did not start), a send() the runtime answered, one under way,
  // a name at the create
  const turned = await created(t, s);
  turned.session.emit(userMessage("other"));
  const sent = await created(t, s);
  const p1 = sent.handle.prompt([{ type: "text", text: "one" }]);
  await until(() => s.rt.log.includes("send one"));
  await tick();
  const under = await created(t, s);
  under.session.impl.send = () => new Promise(() => {});
  const p2 = under.handle.prompt([{ type: "text", text: "two" }]);
  await until(() => s.rt.log.includes("send two"));
  const named = await created(t, s, { name: "Child" });
  for (const x of [turned, sent, under, named]) await x.handle.close();
  await assert.rejects(p1, /closed/);
  await assert.rejects(p2, /closed/);
  assert.deepEqual(deletes(s), ["deleteSession s1", "deleteSession s2"]);
  assert.ok(s.rt.leases.every((l) => l.released === 1));
});

test("a delete at the close that fails or does not answer is logged, never thrown; the lease is given back, the session is created again by an open", async (t) => {
  const s = setup(t, { closeWaitMs: 100, startTimeoutMs: 150 });
  const warn = t.mock.method(console, "warn", () => {});
  const a = await created(t, s);
  s.rt.impl.deleteSession = () => Promise.reject(new Error("Request session.delete failed with message: busy"));
  await a.handle.close();
  assert.equal(a.lease.released, 1);
  assert.match(String(warn.mock.calls.at(-1).arguments[0]), /could not delete the session s1, closed before its first turn: .*busy/);
  const b = await created(t, s);
  s.rt.impl.deleteSession = () => new Promise(() => {});
  const t0 = Date.now();
  await b.handle.close();
  assert.ok(Date.now() - t0 < 1000, "bounded by closeWaitMs");
  assert.equal(b.lease.released, 1);
  assert.match(String(warn.mock.calls.at(-1).arguments[0]), /the delete of the session s2, closed before its first turn, did not answer within 100 ms/);
  // Copilot keeps a folder a delete did not remove; a create with the id goes over it [run]
  assert.equal((await s.backend.openSession(s.params({ sessionId: "s1" }))).sessionId, "s1");
  // a delete still under way holds the create (it would remove the new session), within the start's bound
  await assert.rejects(s.backend.openSession(s.params({ sessionId: "s2" })), /did not answer within 0\.15 seconds/);
  assert.equal(s.rt.log.includes("createSession s2"), false);
});

test("an open the user asked for (`retry`: a Setup save, a dead view's reopen) asks the runtime to start a held failed command again, also as a recreate; other opens and creates keep the hold", async (t) => {
  const s = setup(t);
  const acquired = [];
  s.rt.impl.acquire = async (command, options) => void acquired.push(options ?? null);
  const turnless = await created(t, s);
  await turnless.handle.close();
  const recreated = await s.backend.openSession(s.params({ sessionId: turnless.handle.sessionId, retry: true }));
  const resumed = await s.backend.openSession(s.params({ sessionId: "x1", retry: true }));
  const plain = await s.backend.openSession(s.params({ sessionId: "x2" }));
  assert.deepEqual(acquired, [null, { retry: true }, { retry: true }, null]);
  for (const h of [recreated, resumed, plain]) await h.close();
});

test("a create the user asked for (`retry`: a Start in the New session dialog) asks the runtime to start a held failed command again; other creates keep the hold", async (t) => {
  const s = setup(t);
  const acquired = [];
  s.rt.impl.acquire = async (command, options) => void acquired.push(options ?? null);
  const asked = await s.backend.createSession(s.params({ retry: true }));
  const plain = await s.backend.createSession(s.params());
  assert.deepEqual(acquired, [{ retry: true }, null]);
  for (const h of [asked, plain]) await h.close();
});

test("an open of a session closed before its first turn creates it again: the same id, the open's command and options, the selects and the name set again, nothing replayed; its close deletes it again", async (t) => {
  const s = setup(t);
  const acquired = [];
  s.rt.impl.acquire = async (command) => void acquired.push(command);
  s.rt.impl.listModels = () => MODELS;
  const first = await created(t, s, { command: { command: "copilot-a", source: "session" } });
  first.session.impl["mode.set"] = ({ mode }) => (mode === "autopilot" ? { status: "confirmation_required", modeApplied: false, confirmation: { targetLimit: 5 } } : { status: "applied", modeApplied: true });
  await first.handle.setConfigOption("model", "m-b");
  await first.handle.setConfigOption("mode", "plan");
  await first.handle.setConfigOption("mode", "autopilot"); // not applied: not carried
  await first.handle.setConfigOption("model", "m-a"); // the last change of an option counts, in its place
  assert.equal(await first.handle.rename("Carried name"), "Carried name");
  await first.handle.close();
  assert.deepEqual(deletes(s), ["deleteSession s1"]);

  const handle = await s.backend.openSession(s.params({ sessionId: "s1", command: { command: "copilot-b", source: "session" }, tier: "long_context", promptText: "p" }));
  assert.equal(handle.sessionId, "s1");
  assert.deepEqual(acquired, ["copilot-a", "copilot-b"], "on the runtime of the open's command");
  assert.deepEqual(s.rt.log.filter((l) => /^(create|resume)Session/.test(l)), ["createSession", "createSession s1"]);
  const again = s.rt.sessions.at(-1);
  assert.equal(again.options.sessionId, "s1");
  assert.deepEqual(again.options.inference, { contextTier: "long_context" }, "the open's tier");
  assert.ok(again.options.instructions?.directories?.length === 1, "the open's prompt");
  assert.equal(again.options.name, undefined, "no name at the create: it would make Copilot store the session [run]");
  const seen = record(handle);
  await handle.start();
  assert.equal(s.rt.log.slice(s.rt.log.indexOf("createSession s1")).includes("getEvents"), false, "nothing replayed");
  assert.deepEqual(seen.filter(([k, u]) => k === "update" && /_chunk$/.test(u.sessionUpdate)), []);
  const sets = again.calls.filter(([p]) => ["mode.set", "model.switchTo", "name.set"].includes(p));
  assert.deepEqual(sets.map(([p, v]) => [p, v.mode ?? v.modelId ?? v.name]), [["mode.set", "plan"], ["model.switchTo", "m-a"], ["name.set", "Carried name"]]);
  assert.deepEqual(seen.filter(([k]) => k === "notice"), []);
  // turnless again: its close deletes it again, and an open creates it once more
  await handle.close();
  assert.deepEqual(deletes(s), ["deleteSession s1", "deleteSession s1"]);
  await (await s.backend.openSession(s.params({ sessionId: "s1" }))).close();
  assert.equal(s.rt.log.filter((l) => l === "createSession s1").length, 2);
});

test("a carried select Copilot refuses at the recreate is a notice; the others and the name are still set", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = () => MODELS;
  const first = await created(t, s);
  await first.handle.setConfigOption("model", "m-b");
  await first.handle.setConfigOption("mode", "plan");
  await first.handle.rename("N");
  await first.handle.close();
  // the measured answer to a model the session's catalog does not have (design 4.5, [run])
  s.rt.impl.create = (session) => ((session.impl["model.switchTo"] = () => ({ status: "cancelled", deferred: false, modelState: {} })), session);
  const handle = await s.backend.openSession(s.params({ sessionId: "s1" }));
  const seen = record(handle);
  await handle.start();
  assert.deepEqual(seen.filter(([k]) => k === "notice").map(([, n]) => n.text), ["Copilot did not set Model to M-B again after the restart: m-b is not available to this session (Copilot cancelled the switch)."]);
  assert.deepEqual(s.rt.sessions.at(-1).calls.filter(([p]) => ["mode.set", "name.set"].includes(p)).map(([p]) => p), ["mode.set", "name.set"]);
});

test("an id this backend did not close before its first turn is resumed, and Copilot's refusal stays a failure; a delete forgets a closed one", async (t) => {
  const s = setup(t);
  s.rt.impl.resume = (session) => {
    throw new Error(`Request session.resume failed with message: Failed to load session events: Session not found: ${session.sessionId}`);
  };
  await assert.rejects(s.backend.openSession(s.params({ sessionId: "other" })), /Session not found: other/);
  const a = await created(t, s);
  await a.handle.close();
  assert.deepEqual(await s.backend.delete("s1"), undefined);
  await assert.rejects(s.backend.openSession(s.params({ sessionId: "s1" })), /Session not found: s1/);
  assert.deepEqual(s.rt.log.filter((l) => /^(create|resume)Session/.test(l)), ["resumeSession other", "createSession", "resumeSession s1"]);
});

test("an end the app did not ask for, before the first turn: nothing is deleted, an open creates the session again", async (t) => {
  const s = setup(t);
  const a = await created(t, s);
  a.lease.exit();
  await tick();
  assert.equal(a.handle.exited, true);
  assert.deepEqual(deletes(s), []);
  assert.equal((await s.backend.openSession(s.params({ sessionId: "s1" }))).sessionId, "s1");
  assert.ok(s.rt.log.includes("createSession s1"));
});

test("the recreate waits for the close's delete: a create before it would be removed by it", async (t) => {
  const s = setup(t, { closeWaitMs: 50 });
  t.mock.method(console, "warn", () => {});
  const del = deferred();
  s.rt.impl.deleteSession = () => del.promise;
  const a = await created(t, s);
  await a.handle.close(); // after closeWaitMs, the delete still under way
  const opening = s.backend.openSession(s.params({ sessionId: "s1" }));
  await sleep(30);
  assert.equal(s.rt.log.includes("createSession s1"), false);
  del.resolve();
  assert.equal((await opening).sessionId, "s1");
  // then the check that Copilot stores nothing of it, then the create
  assert.deepEqual(s.rt.log.slice(-3), ["deleteSession s1", "readPersistedEvents s1", "createSession s1"]);
});

test("an open during a turnless close, before its disconnect answered, creates the session again after the disconnect and the delete", async (t) => {
  const s = setup(t, { closeWaitMs: 1000 });
  const a = await created(t, s);
  const disconnect = deferred();
  a.session.impl.disconnect = () => disconnect.promise;
  const closing = a.handle.close();
  await tick();
  const opening = s.backend.openSession(s.params({ sessionId: "s1" }));
  await sleep(30);
  assert.equal(s.rt.log.includes("resumeSession s1"), false, "no resume: Copilot stores nothing of it, the resume would fail");
  assert.equal(s.rt.log.includes("createSession s1"), false, "not before the disconnect and the delete");
  disconnect.resolve();
  await closing;
  assert.equal((await opening).sessionId, "s1");
  const at = (l) => s.rt.log.lastIndexOf(l);
  assert.ok(at("disconnect s1") < at("deleteSession s1") && at("deleteSession s1") < at("createSession s1"));
});

test("a recreate that fails keeps the id: a later open tries again", async (t) => {
  const s = setup(t);
  const a = await created(t, s);
  await a.handle.close();
  s.rt.impl.create = () => {
    throw new Error("Request session.create failed with message: no");
  };
  await assert.rejects(s.backend.openSession(s.params({ sessionId: "s1" })), /no/);
  delete s.rt.impl.create;
  assert.equal((await s.backend.openSession(s.params({ sessionId: "s1" }))).sessionId, "s1");
  assert.deepEqual(s.rt.log.filter((l) => /^(create|resume)Session/.test(l)), ["createSession", "createSession s1", "createSession s1"]);
});

// the check and the create or resume of a given id (a create without one, of a new session, is left out)
const opens = (s) => s.rt.log.filter((l) => /^(readPersistedEvents|createSession|resumeSession) /.test(l));

test("the recreate asks Copilot first, on the open's lease: an id it stores after all is resumed and forgotten; its measured words for that id create it", async (t) => {
  const s = setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  for (let i = 0; i < 3; i++) await (await created(t, s)).handle.close();
  assert.deepEqual(deletes(s), ["deleteSession s1", "deleteSession s2", "deleteSession s3"]);

  // Copilot stores s1 after all (a message it took although the handle never heard of it): a create would replace
  // its history [run], so it is resumed
  s.rt.impl.readPersistedEvents = async () => ({ events: STORED, hasMore: false, cursorStatus: "ok" });
  const leases = s.rt.leases.length;
  const resumed = await s.backend.openSession(s.params({ sessionId: "s1" }));
  assert.equal(s.rt.leases.length, leases + 1, "one lease: the check's is the handle's");
  assert.deepEqual(opens(s), ["readPersistedEvents s1", "resumeSession s1"]);
  assert.match(String(warn.mock.calls.at(-1).arguments[0]), /the session s1, closed before its first turn, is stored after all: it is resumed/);
  await resumed.start();
  assert.ok(s.rt.log.includes("getEvents"), "its history is replayed");
  await resumed.close();
  assert.equal(s.rt.leases.at(-1).released, 1);
  assert.deepEqual(deletes(s).length, 3, "a resumed session is stored: its close deletes nothing");
  // forgotten: the next open is a plain resume; so after a stored answer whose resume failed
  await (await s.backend.openSession(s.params({ sessionId: "s1" }))).close();
  s.rt.impl.resume = () => {
    throw new Error("Request session.resume failed with message: busy");
  };
  await assert.rejects(s.backend.openSession(s.params({ sessionId: "s2" })), /busy/);
  delete s.rt.impl.resume;
  await (await s.backend.openSession(s.params({ sessionId: "s2" }))).close();
  assert.deepEqual(opens(s), ["readPersistedEvents s1", "resumeSession s1", "resumeSession s1", "readPersistedEvents s2", "resumeSession s2", "resumeSession s2"]);
  assert.ok(s.rt.leases.every((l) => l.released === 1));

  // the measured words for s3 (the fake's own answer for a session without a turn or deleted): created again
  delete s.rt.impl.readPersistedEvents;
  const again = await s.backend.openSession(s.params({ sessionId: "s3" }));
  assert.deepEqual(opens(s).slice(-2), ["readPersistedEvents s3", "createSession s3"]);
  await again.close();
});

test("the recreate's check: any answer but the measured words for that id fails the open, creates nothing and keeps the id; a lost connection is told; no answer is bounded", async (t) => {
  const s = setup(t, { startTimeoutMs: 150 });
  t.mock.method(console, "warn", () => {});
  const a = await created(t, s);
  await a.handle.close();
  const failures = [
    ["Request sessions.readPersistedEvents failed with message: Session store is locked", /Session store is locked/],
    [`Request sessions.readPersistedEvents failed with message: ${NO_JOURNAL}s9`, /unavailable for session s9$/], // another id's words
    ["Connection is disposed.", /Connection is disposed/],
    [null, /did not answer within 0\.15 seconds/], // no answer
  ];
  for (const [words, shown] of failures) {
    s.rt.impl.readPersistedEvents = words === null ? () => new Promise(() => {}) : async () => Promise.reject(new Error(words));
    const err = await s.backend.openSession(s.params({ sessionId: "s1" })).then(() => null, (e) => e);
    assert.ok(err instanceof Error, `${words}: the open fails`);
    assert.match(err.message, /^Copilot did not say whether it has kept this session, so it was not opened: /);
    assert.match(err.message, shown);
    assert.equal(s.rt.leases.at(-1).released, 1, `${words}: the lease is given back`);
    assert.equal(s.rt.leases.at(-1).lostCalls, words?.startsWith("Connection") ? 1 : 0, `${words}: a lost connection is told`);
  }
  assert.deepEqual(opens(s), failures.map(() => "readPersistedEvents s1"), "nothing created or resumed");
  assert.equal(s.backend._openCount(), 0);
  assert.deepEqual(s.runDir(), [], "no prompt folder");
  // still remembered: once Copilot answers its words for s1, the open creates it
  delete s.rt.impl.readPersistedEvents;
  assert.equal((await s.backend.openSession(s.params({ sessionId: "s1" }))).sessionId, "s1");
  assert.deepEqual(opens(s).slice(-2), ["readPersistedEvents s1", "createSession s1"]);
});

test("a first send() given up on or failed makes the session maybe stored: its close deletes nothing and remembers nothing, its next open is a resume", async (t) => {
  const s = setup(t, { cancelWaitMs: 100 });
  // Stop gives up on a send() that does not answer: the runtime may still take its message (and store the session)
  const given = await created(t, s);
  given.session.impl.send = () => new Promise(() => {});
  const first = given.handle.prompt([{ type: "text", text: "one" }]);
  await until(() => s.rt.log.includes("send one"));
  await given.handle.cancel();
  assert.equal(await first, "cancelled");
  await given.handle.close();
  // a send() that fails: the message may have reached the runtime before its answer was lost
  const failed = await created(t, s);
  failed.session.impl.send = () => Promise.reject(new Error("Request session.send failed with message: busy"));
  await assert.rejects(failed.handle.prompt([{ type: "text", text: "two" }]), /busy/);
  await failed.handle.close();
  // the connection drops under a send(), then the runtime ends: not remembered for a recreate
  const lost = await created(t, s);
  lost.session.impl.send = () => Promise.reject(new Error("Connection is disposed."));
  await assert.rejects(lost.handle.prompt([{ type: "text", text: "three" }]), /disposed/);
  lost.lease.exit();
  await tick();
  assert.equal(lost.handle.exited, true);
  assert.deepEqual(deletes(s), [], "nothing deleted");
  for (const id of ["s1", "s2", "s3"]) await (await s.backend.openSession(s.params({ sessionId: id }))).close();
  assert.deepEqual(opens(s), ["resumeSession s1", "resumeSession s2", "resumeSession s3"]);
});

test("hadTurn (main's discard of a delegated child reads it): false after a create, a named one too; true from a root user.message, a send() answered, under way, given up on or failed; a resume counts", async (t) => {
  const s = setup(t, { cancelWaitMs: 100 });
  const plain = await created(t, s);
  const named = await created(t, s, { name: "Child" });
  assert.equal(plain.handle.hadTurn, false);
  assert.equal(named.handle.hadTurn, false, "a name at the create makes Copilot store the session, but is no turn");
  plain.session.emit({ ...userMessage("sub"), agentId: "sub-1" });
  assert.equal(plain.handle.hadTurn, false, "a sub-agent's user.message is no turn of the session");
  named.session.emit(userMessage("other"));
  assert.equal(named.handle.hadTurn, true, "a root user.message (here of a turn the app did not start)");

  const answered = await created(t, s);
  const p1 = answered.handle.prompt([{ type: "text", text: "one" }]);
  await until(() => s.rt.log.includes("send one"));
  await tick();
  assert.equal(answered.handle.hadTurn, true, "a send() the runtime answered");
  const under = await created(t, s);
  under.session.impl.send = () => new Promise(() => {});
  const p2 = under.handle.prompt([{ type: "text", text: "two" }]);
  await until(() => s.rt.log.includes("send two"));
  assert.equal(under.handle.hadTurn, true, "a send() under way");
  await under.handle.cancel(); // gives up on it after cancelWaitMs
  assert.equal(await p2, "cancelled");
  assert.equal(under.handle.hadTurn, true, "a send() given up on: maybe stored");
  const failed = await created(t, s);
  failed.session.impl.send = () => Promise.reject(new Error("Request session.send failed with message: busy"));
  await assert.rejects(failed.handle.prompt([{ type: "text", text: "three" }]), /busy/);
  assert.equal(failed.handle.hadTurn, true, "a send() that failed: maybe stored");
  const resumed = await s.backend.openSession(s.params({ sessionId: "stored-elsewhere" }));
  assert.equal(resumed.hadTurn, true, "a resumed session counts: its history is not looked at");

  for (const x of [plain, named, answered, under, failed]) await x.handle.close();
  await resumed.close();
  await assert.rejects(p1, /closed/);
  assert.deepEqual([plain, named, answered, under, failed].map((x) => x.handle.hadTurn), [false, true, true, true, true], "read after the close as before it");
});

test("stopAll: a session before its first turn is closed and deleted before the runtimes stop; a stored one is dropped; the wait is bounded", async (t) => {
  const s = setup(t, { closeWaitMs: 2000 });
  const turnless = await created(t, s);
  const kept = await created(t, s);
  kept.session.emit(userMessage("other"));
  const del = deferred();
  s.rt.impl.deleteSession = () => del.promise;
  const stopping = s.backend.stopAll();
  await until(() => s.rt.log.includes("deleteSession s1"));
  await sleep(20);
  assert.equal(s.rt.stopped, 0, "the runtimes wait for the delete");
  del.resolve();
  await stopping;
  assert.equal(s.rt.stopped, 1);
  assert.deepEqual(s.rt.log.filter((l) => /^(disconnect|deleteSession)/.test(l)), ["disconnect s1", "deleteSession s1"]);
  assert.equal(turnless.lease.released, 1);
  assert.equal(kept.lease.released, 1);

  // main closes its handles before the backend's stop (killAll): those closes are waited for too, within closeWaitMs
  const q = setup(t, { closeWaitMs: 100 });
  t.mock.method(console, "warn", () => {});
  const h = await created(t, q);
  q.rt.impl.deleteSession = () => new Promise(() => {});
  h.handle.close();
  const t0 = Date.now();
  await q.backend.stopAll();
  assert.ok(Date.now() - t0 >= 80 && Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.equal(q.rt.stopped, 1);
  await until(() => h.lease.released === 1); // the close gives it back at its own bound
});

// ---- the list ----------------------------------------------------------------------------------------------------

test("the list: an ordinary failure is no lost connection, a lost one is told; a list that hangs is bounded", async (t) => {
  const s = setup(t, { startTimeoutMs: 150 });
  s.rt.impl.list = () => Promise.reject(new Error("Request session.list failed"));
  await assert.rejects(s.backend.listSessions(), /failed/);
  assert.equal(s.rt.leases[0].lostCalls, 0);
  assert.equal(s.rt.leases[0].released, 1);
  s.rt.impl.list = () => Promise.reject(new Error("Connection is disposed."));
  await assert.rejects(s.backend.listSessions(), /disposed/);
  assert.equal(s.rt.leases[1].lostCalls, 1);
  s.rt.impl.list = () => new Promise(() => {});
  await assert.rejects(s.backend.listSessions(), /did not answer within/);
  assert.equal(s.rt.leases[2].released, 1);
});

// ---- review round 2 ----------------------------------------------------------------------------------------------

test("a request a hook of Copilot answered shows no card, and the next event is handled", async (t) => {
  const s = setup(t);
  const { handle, session, seen } = await created(t, s);
  session.emit({ id: "h1", type: "permission.requested", data: { requestId: "r1", resolvedByHook: true, permissionRequest: { kind: "shell", toolCallId: "c1", fullCommandText: "ls" } } });
  session.emit({ id: "h2", type: "session.title_changed", data: { title: "after the hook" } });
  await tick();
  assert.deepEqual(seen.filter(([k]) => k === "permission"), []);
  assert.equal(handle.pendingPermissions, 0);
  assert.equal(handle.answerPermission("r1", "allow_once"), false);
});

test("reject with feedback (task 4.6): the RPC carries the text with the reject; a blank text, an approval and a dismissal carry none", async (t) => {
  const s = setup(t);
  const { handle, session, seen } = await created(t, s);
  const ask = (requestId) =>
    session.emit({
      id: `p-${requestId}`,
      type: "permission.requested",
      data: {
        requestId,
        permissionRequest: { kind: "shell", toolCallId: `c-${requestId}`, fullCommandText: "rm -rf build", intention: "Clean", commands: [{ identifier: "rm", readOnly: false }], canOfferSessionApproval: true },
        promptRequest: { kind: "commands", commandIdentifiers: ["rm"] },
      },
    });
  const answers = [
    ["r1", "reject_once", "  Keep the build folder; delete dist instead.  "],
    ["r2", "reject_once", "   "],
    ["r3", "allow_once", "ignored"],
    ["r4", "allow_session", "ignored"],
    ["r5", null, "ignored"],
  ];
  for (const [requestId] of answers) ask(requestId);
  await tick();
  assert.deepEqual(seen.filter(([k]) => k === "permission").map(([, p]) => p.reqId), answers.map(([r]) => r), "a card each");
  for (const [requestId, optionId, feedback] of answers) assert.equal(handle.answerPermission(requestId, optionId, feedback), true, requestId);
  await until(() => session.calls.filter(([p]) => p === "permissions.handlePendingPermissionRequest").length === answers.length);
  assert.deepEqual(session.calls.filter(([p]) => p === "permissions.handlePendingPermissionRequest").map(([, params]) => params), [
    { requestId: "r1", result: { kind: "reject", feedback: "Keep the build folder; delete dist instead." } },
    { requestId: "r2", result: { kind: "reject" } },
    { requestId: "r3", result: { kind: "approve-once" } },
    { requestId: "r4", result: { kind: "approve-for-session", approval: { kind: "commands", commandIdentifiers: ["rm"] } } },
    { requestId: "r5", result: { kind: "reject" } },
  ]);
  assert.equal(handle.pendingPermissions, 0);
  // an answer with feedback to a request that is no longer open sends nothing
  assert.equal(handle.answerPermission("r1", "reject_once", "again"), false);
  await tick();
  assert.equal(session.calls.filter(([p]) => p === "permissions.handlePendingPermissionRequest").length, answers.length);
});

test("a closed and an ended handle leave the backend", async (t) => {
  const s = setup(t);
  const a = await created(t, s);
  const b = await created(t, s);
  assert.equal(s.backend._openCount(), 2);
  await a.handle.close();
  assert.equal(s.backend._openCount(), 1);
  b.lease.exit({ code: 3, signal: null, stderr: "" });
  await tick();
  assert.equal(b.handle.exited, true);
  assert.equal(s.backend._openCount(), 0);
});

test("the resume bound: a resume that never answers fails after startTimeoutMs, and is disconnected when it comes", async (t) => {
  const s = setup(t, { startTimeoutMs: 150 });
  const late = deferred();
  s.rt.impl.resume = () => late.promise;
  await assert.rejects(s.backend.openSession(s.params({ sessionId: "old-1", promptText: "p" })), /did not answer within 0\.15 seconds/);
  assert.equal(s.rt.leases[0].released, 1);
  assert.deepEqual(s.runDir(), []);
  late.resolve(s.rt.sessions[0]);
  await sleep(10);
  assert.ok(s.rt.log.includes("disconnect old-1"));
  assert.equal(s.backend._openCount(), 0);
});

// ---- config options (3.12, 3.13) --------------------------------------------------------------------------------

const modelChange = (data, extra = {}) => ({ id: `e${++ids}`, type: "session.model_change", data, ...extra });
const idle = () => ({ id: `e${++ids}`, type: "assistant.idle", data: {}, ephemeral: true });
const MODELS = [{ id: "m-a", name: "M-A", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" }, { id: "m-b", name: "M-B" }];
// m-b with the efforts of m-a (in MODELS it names none, so every effort on it is refused)
const EFFORTS_ON_B = [MODELS[0], { ...MODELS[1], supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" }];

test("close while start() reads the options: start() rejects closed, nothing is told", async (t) => {
  const s = setup(t);
  const read = deferred();
  s.rt.impl.listModels = () => read.promise;
  const handle = await s.backend.createSession(s.params());
  const seen = record(handle);
  const starting = handle.start();
  await tick();
  await handle.close();
  read.resolve(MODELS);
  await assert.rejects(starting, /The session was closed/);
  assert.deepEqual(seen, []);
});

test("a burst of config signals reads the options twice at most", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  const { handle, session, seen } = await created(t, s);
  session.impl["model.getCurrent"] = () => ({ modelId: "m-a" });
  const reads = session.reads["model.getCurrent"];
  // three config signals while the first read waits: one more read after it, not three
  const held = deferred();
  session.impl["mode.get"] = () => held.promise;
  for (let i = 0; i < 3; i++) session.emit({ id: `x${i}`, type: "session.custom_agents_updated", data: {} });
  await tick();
  held.resolve("plan");
  await until(() => session.reads["model.getCurrent"] === reads + 2);
  await sleep(50);
  assert.equal(session.reads["model.getCurrent"], reads + 2);
  assert.equal(handle.configOptions.find((o) => o.id === "mode").currentValue, "plan");
  assert.equal(seen.filter(([k, p]) => k === "update" && p.sessionUpdate === "config_option_update").length, 1);
});

test("Copilot's model change wins over the last getCurrent() when the read after it fails: the next switch names the new model", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  const { handle, session } = await created(t, s);
  session.impl["model.getCurrent"] = () => ({ modelId: "m-a", reasoningEffort: "low" });
  await handle.setConfigOption("model", "m-a"); // reads the model: m-a
  session.impl["model.getCurrent"] = () => Promise.reject(new Error("Request session.model.getCurrent failed with message: busy"));
  const warn = t.mock.method(console, "warn", () => {});
  session.emit({ id: "mc1", type: "session.model_change", data: { previousModel: "m-a", newModel: "m-b", source: "agent" } });
  await sleep(50);
  const calls = [];
  session.impl["model.switchTo"] = (p) => (calls.push(p), { status: "applied", modelState: { modelId: p.modelId, reasoningEffort: p.reasoningEffort } });
  await handle.setContextTier("long_context").catch(() => {});
  assert.equal(calls[0]?.modelId, "m-b", "the switch names the model Copilot changed to, not the stale answer");
  warn.mock.restore();
});

test("a sub-agent's assistant.idle does not send a queued switch again; the root's does", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  const { handle, session } = await created(t, s);
  session.impl["model.getCurrent"] = () => ({ modelId: "m-a" });
  await handle.setConfigOption("model", "m-a");
  session.impl["model.switchTo"] = (p) => ({ status: "applied", deferred: true, modelState: { modelId: "m-a" }, ...p });
  await handle.setConfigOption("model", "m-b"); // queued: the turn is still running
  const n = session.reads["model.switchTo"];
  session.emit({ ...idle(), agentId: "sub-1" });
  await sleep(50);
  assert.equal(session.reads["model.switchTo"], n, "nothing sent again at a sub-agent's idle");
  session.emit(idle());
  await until(() => session.reads["model.switchTo"] === n + 1);
});

test("a switchTo that throws ends what was queued: the error goes to the caller, the header reads again", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => EFFORTS_ON_B;
  const { handle, session } = await created(t, s);
  session.impl["model.getCurrent"] = () => ({ modelId: "m-a" });
  await handle.setConfigOption("model", "m-a"); // reads the model: m-a
  // a deferred switch, then one that throws: pending ends, the header shows what runs
  session.impl["model.switchTo"] = (p) => ({ status: "applied", deferred: true, modelState: { modelId: "m-a" }, ...p });
  assert.equal((await handle.setConfigOption("model", "m-b")).find((o) => o.id === "model").currentValue, "m-b");
  session.impl["model.switchTo"] = () => Promise.reject(new Error("Request session.model.switchTo failed with message: nope"));
  await assert.rejects(handle.setConfigOption("reasoning_effort", "high"), /nope/);
  assert.equal(handle.configOptions.find((o) => o.id === "model").currentValue, "m-a");
  // nothing is queued now: the idle sends nothing again
  const n = session.reads["model.switchTo"];
  session.emit(idle());
  await sleep(50);
  assert.equal(session.reads["model.switchTo"], n);
});

test("a switch sent again at the idle is deferred once more (a new turn began): it stays queued until its drain", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  const { handle, session, seen } = await created(t, s);
  session.impl["model.getCurrent"] = () => ({ modelId: "m-a" });
  const sent = [];
  session.impl["model.switchTo"] = (p) => (sent.push(p), { status: "applied", deferred: true, modelState: { modelId: "m-a" } });
  await handle.setConfigOption("model", "m-b");
  session.emit(idle());
  await until(() => sent.length === 2);
  assert.deepEqual(sent[1], { modelId: "m-b", contextTier: "default", requireAvailable: true }); // getCurrent without a tier: the default window
  await sleep(20);
  assert.equal(handle.configOptions.find((o) => o.id === "model").currentValue, "m-b", "still queued: still shown");
  // its drain ends it; the next idle sends nothing
  session.impl["model.getCurrent"] = () => ({ modelId: "m-b" });
  session.emit(modelChange({ source: "sdk", previousModel: "m-a", newModel: "m-b" }));
  session.emit(idle());
  await sleep(50);
  assert.equal(sent.length, 2);
  assert.deepEqual(seen.filter(([k]) => k === "notice"), []);
  // a sub-agent's change and a checkpoint record count for nothing
  session.emit(modelChange({ source: "sdk", previousModel: "m-b", newModel: "m-a" }, { agentId: "sub" }));
  await sleep(20);
  assert.equal(handle.configOptions.find((o) => o.id === "model").currentValue, "m-b");
});

// ---- the session's model catalog before a switch (design 4.5) ---------------------------------------------------

const catalogCalls = (session) => session.calls.map(([p]) => p).filter((p) => ["model.startupAdmission", "model.list", "model.switchTo"].includes(p));
const switched = (session) => session.calls.filter(([p]) => p === "model.switchTo").map(([, params]) => params);
/** The fake's switches answered as the runtime answers them ([run]): an applied one with the new state, which
 *  getCurrent() then reads; any other with the state as it is. `modelId`: the model the session runs on at first. */
function followSwitches(session, modelId = null) {
  let current = modelId ? { modelId } : {};
  session.impl["model.getCurrent"] = () => ({ ...current });
  session.impl["model.switchTo"] = (p, original) => {
    const r = original();
    if (r.status === "applied") current = { modelId: p.modelId, ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}), ...(p.contextTier ? { contextTier: p.contextTier } : {}) };
    return { ...r, ...(current.modelId ? { modelId: current.modelId } : {}), modelState: { ...current } };
  };
}

test("the model, effort and tier switches wait for the session's model catalog: one startupAdmission and one model.list, shared while it runs, kept after; each is made from what the one before it left", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => EFFORTS_ON_B;
  const { handle, session } = await created(t, s);
  followSwitches(session, "m-a");
  await handle.setConfigOption("mode", "plan"); // reads the model: m-a (a mode change needs no catalog)
  assert.deepEqual(catalogCalls(session), []);
  const listed = deferred();
  session.impl["model.list"] = (p, original) => listed.promise.then(original);
  const model = handle.setConfigOption("model", "m-b");
  const effort = handle.setConfigOption("reasoning_effort", "high");
  const tier = handle.setContextTier("long_context");
  await until(() => session.reads["model.list"] === 1);
  await sleep(20);
  assert.deepEqual(catalogCalls(session), ["model.startupAdmission", "model.list"], "nothing is sent before the catalog");
  listed.resolve();
  await Promise.all([model, effort, tier]);
  assert.deepEqual(catalogCalls(session), ["model.startupAdmission", "model.list", "model.switchTo", "model.switchTo", "model.switchTo"], "the three switches shared one list");
  // in the order asked for, each made once the one before it was answered: the effort goes on m-b, the tier keeps both
  assert.deepEqual(switched(session), [
    { modelId: "m-b", contextTier: "default", requireAvailable: true },
    { modelId: "m-b", reasoningEffort: "high", contextTier: "default", requireAvailable: true },
    { modelId: "m-b", contextTier: "long_context", reasoningEffort: "high", requireAvailable: true },
  ]);
  assert.deepEqual(await session.rpc.model.getCurrent(), { modelId: "m-b", reasoningEffort: "high", contextTier: "long_context" }, "no change undid the one before it");
  assert.equal(handle.configOptions.find((o) => o.id === "model").currentValue, "m-b");
  assert.equal(handle.configOptions.find((o) => o.id === "reasoning_effort").currentValue, "high");
  // resolved: later switches go at once
  await handle.setConfigOption("model", "m-a");
  assert.deepEqual(catalogCalls(session).slice(5), ["model.switchTo"]);
  assert.equal(s.rt.leases[0].lostCalls, 0);
  // one at a time: a switch asked for while one is unanswered goes out after that answer, and is made from it
  const answer = deferred();
  const follow = session.impl["model.switchTo"];
  session.impl["model.switchTo"] = (p, original) => answer.promise.then(() => follow(p, original));
  const toB = handle.setConfigOption("model", "m-b");
  const low = handle.setConfigOption("reasoning_effort", "low");
  await until(() => session.reads["model.switchTo"] === 5);
  await sleep(20);
  assert.equal(session.reads["model.switchTo"], 5, "the effort waits for the model's answer");
  answer.resolve();
  await Promise.all([toB, low]);
  assert.deepEqual(switched(session).slice(4), [
    { modelId: "m-b", contextTier: "long_context", requireAvailable: true },
    { modelId: "m-b", reasoningEffort: "low", contextTier: "long_context", requireAvailable: true },
  ]);

  // a session that has its catalog (a turn resolved it): the read says so, nothing is listed
  const other = await created(t, s);
  other.session.catalog = true;
  await other.handle.setConfigOption("model", "m-b");
  assert.deepEqual(catalogCalls(other.session), ["model.startupAdmission", "model.switchTo"]);
});

test("a model.list that fails refuses the switch with its reason and sends nothing; the next switch lists again; a lost connection is told", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  const { handle, session, lease } = await created(t, s);
  followSwitches(session, "m-a");
  await handle.setConfigOption("mode", "plan");
  session.impl["model.list"] = () => Promise.reject(new Error("Request session.model.list failed with message: offline"));
  await assert.rejects(handle.setConfigOption("model", "m-b"), /^Error: Copilot could not list the models of this session: Request session\.model\.list failed with message: offline$/);
  assert.deepEqual(await handle.setContextTier("long_context"), { refused: "Copilot could not list the models of this session: Request session.model.list failed with message: offline" });
  await assert.rejects(handle.setConfigOption("reasoning_effort", "high"), /could not list the models/);
  assert.equal(session.reads["model.list"], 3, "each switch tried again");
  assert.equal(session.reads["model.switchTo"], undefined, "nothing was sent");
  assert.equal(handle.configOptions.find((o) => o.id === "model").currentValue, "m-a");
  assert.equal(lease.lostCalls, 0, "a refusal is no lost connection");
  session.impl["model.list"] = () => Promise.reject(new Error("Connection is disposed."));
  await assert.rejects(handle.setConfigOption("model", "m-b"), /Connection is disposed/);
  assert.equal(lease.lostCalls, 1);
  delete session.impl["model.list"];
  assert.equal((await handle.setConfigOption("model", "m-b")).find((o) => o.id === "model").currentValue, "m-b");
  assert.deepEqual(catalogCalls(session).slice(-2), ["model.list", "model.switchTo"]);
});

test("a close while the catalog is resolved rejects the switch closed and sends nothing", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  const { handle, session } = await created(t, s);
  followSwitches(session, "m-a");
  await handle.setConfigOption("mode", "plan");
  session.impl["model.list"] = () => new Promise(() => {}); // never answers
  const model = handle.setConfigOption("model", "m-b");
  const tier = handle.setContextTier("long_context");
  await until(() => session.reads["model.list"] === 1);
  await handle.close();
  await assert.rejects(model, /The session was closed/);
  await assert.rejects(tier, /The session was closed/);
  await assert.rejects(handle.setConfigOption("model", "m-b"), /The session was closed/);
  assert.equal(session.reads["model.switchTo"], undefined);
});

test("a startupAdmission that fails leads to the list; a runtime without model.list leaves the switch to answer, and Copilot's `cancelled` is refused with the reason", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  const warn = t.mock.method(console, "warn", () => {});
  const { handle, session } = await created(t, s);
  followSwitches(session);
  session.impl["model.startupAdmission"] = () => Promise.reject(new Error("Request session.model.startupAdmission failed with message: busy"));
  assert.equal((await handle.setConfigOption("model", "m-b")).find((o) => o.id === "model").currentValue, "m-b");
  assert.deepEqual(catalogCalls(session), ["model.startupAdmission", "model.list", "model.switchTo"]);
  assert.ok(warn.mock.calls.some((c) => /model\.startupAdmission: .*busy/.test(c.arguments[0])));

  // an older runtime: no session.model.list (method not found); the switch goes out all the same, and the measured
  // answer of a session whose catalog is not resolved is refused with words for the window, nothing carried
  const other = await created(t, s);
  other.session.impl["model.list"] = () => Promise.reject(Object.assign(new Error("Unhandled method session.model.list"), { code: -32601 }));
  await assert.rejects(other.handle.setConfigOption("model", "m-b"), /^Error: m-b is not available to this session \(Copilot cancelled the switch\)\.$/);
  assert.deepEqual(catalogCalls(other.session), ["model.startupAdmission", "model.list", "model.switchTo"]);
  assert.equal(other.handle.configOptions.find((o) => o.id === "model").currentValue, "", "the header shows what runs: no model yet");
  assert.deepEqual(other.seen.filter(([k]) => k === "notice"), [], "the refusal is the caller's error, no notice");
  await other.handle.close();
  await (await s.backend.openSession(s.params({ sessionId: other.session.sessionId }))).start();
  assert.deepEqual(s.rt.sessions.at(-1).calls.filter(([p]) => p === "model.switchTo"), [], "a refused model is not carried to the recreate");
});

/** A session on m-a (effort low, the long context window) with its catalog, whose switches answer as the runtime
 *  does ([run]): a model it does not have (m-x) `cancelled` with the running model only, any other applied. */
async function onLongContext(t, models = MODELS) {
  const s = setup(t);
  s.rt.impl.listModels = async () => models;
  const c = await created(t, s);
  c.session.catalog = true;
  c.live = { modelId: "m-a", reasoningEffort: "low", contextTier: "long_context" };
  c.session.impl["model.getCurrent"] = () => ({ ...c.live });
  c.session.impl["model.switchTo"] = (p, original) => {
    if (p.modelId === "m-x") return { status: "cancelled", deferred: false, modelId: c.live.modelId, modelState: { modelId: c.live.modelId } };
    const r = original();
    if (r.status === "applied" && r.deferred !== true) c.live = { modelId: p.modelId, reasoningEffort: p.reasoningEffort ?? c.live.reasoningEffort, contextTier: p.contextTier ?? c.live.contextTier };
    return { ...r, modelState: { ...c.live } };
  };
  await c.handle.setConfigOption("mode", "plan"); // reads the state
  return c;
}

test("a switch Copilot cancels changes nothing known: the next one keeps the tier and the effort", async (t) => {
  const c = await onLongContext(t);
  const { handle, session } = c;
  // the reads after the answers wait (on the runtime a read takes longer than a step): the next switch is made from
  // what the cancelled answer left, not from a read after it
  const hold = () => {
    const read = deferred();
    session.impl["model.getCurrent"] = () => read.promise.then(() => ({ ...c.live }));
    return read;
  };
  let read = hold();
  const refused = handle.setConfigOption("model", "m-x");
  const effort = handle.setConfigOption("reasoning_effort", "high");
  await until(() => session.reads["model.switchTo"] === 2);
  read.resolve();
  await assert.rejects(refused, /^Error: m-x is not available to this session \(Copilot cancelled the switch\)\.$/);
  await effort;
  assert.deepEqual(switched(session)[1], { modelId: "m-a", reasoningEffort: "high", contextTier: "long_context", requireAvailable: true }, "the tier the session runs with");
  read = hold();
  const again = handle.setConfigOption("model", "m-x");
  const tier = handle.setContextTier("default");
  await until(() => session.reads["model.switchTo"] === 4);
  read.resolve();
  await assert.rejects(again, /m-x is not available/);
  assert.ok((await tier).configOptions);
  assert.deepEqual(switched(session)[3], { modelId: "m-a", contextTier: "default", reasoningEffort: "high", requireAvailable: true }, "the effort the session runs with");
  assert.equal(handle.configOptions.find((o) => o.id === "reasoning_effort").currentValue, "high");
});

test("an effort asked for while a model change waits is checked against that model, in its turn: one it lacks, and any on a model that names none", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => [...MODELS, { id: "m-c", name: "M-C", supportedReasoningEfforts: ["low"], defaultReasoningEffort: "low" }];
  const { handle, session } = await created(t, s);
  followSwitches(session, "m-a");
  await handle.setConfigOption("mode", "plan");
  const listed = deferred();
  session.impl["model.list"] = (p, original) => listed.promise.then(original);
  const model = handle.setConfigOption("model", "m-c");
  const effort = handle.setConfigOption("reasoning_effort", "high"); // m-a has it, m-c does not
  await until(() => session.reads["model.list"] === 1);
  listed.resolve();
  await model;
  await assert.rejects(effort, /^Error: Reasoning effort was not changed: this model has no "high" effort\.$/);
  assert.deepEqual(switched(session), [{ modelId: "m-c", contextTier: "default", requireAvailable: true }], "nothing sent for the effort");
  assert.equal(handle.configOptions.find((o) => o.id === "reasoning_effort").currentValue, "low");
  // m-b names no effort (the Effort select offers none for it): an effort asked for on m-a is refused on m-b
  await handle.setConfigOption("model", "m-a");
  const answer = deferred();
  const follow = session.impl["model.switchTo"];
  session.impl["model.switchTo"] = (p, original) => answer.promise.then(() => follow(p, original));
  const toB = handle.setConfigOption("model", "m-b");
  const onB = handle.setConfigOption("reasoning_effort", "high");
  await until(() => session.reads["model.switchTo"] === 3);
  answer.resolve();
  await toB;
  await assert.rejects(onB, /^Error: Reasoning effort was not changed: this model has no reasoning effort levels\.$/);
  assert.equal(session.reads["model.switchTo"], 3, "nothing sent for the effort");
  assert.equal(handle.configOptions.find((o) => o.id === "reasoning_effort"), undefined, "no Effort select on m-b");
  // and at the ask, once m-b runs
  await assert.rejects(handle.setConfigOption("reasoning_effort", "low"), /this model has no reasoning effort levels/);
});

test("a switch Copilot cancels reads the options again: the window is told what runs", async (t) => {
  const c = await onLongContext(t);
  c.live = { modelId: "m-b" }; // Copilot runs m-b by now, and no event said so yet
  const reads = c.session.reads["model.getCurrent"];
  await assert.rejects(c.handle.setConfigOption("model", "m-x"), /m-x is not available/);
  assert.equal(c.session.reads["model.getCurrent"], reads + 1);
  assert.equal(c.handle.configOptions.find((o) => o.id === "model").currentValue, "m-b");
});

test("a queued switch sent again at the idle and cancelled: a notice with the reason, the header reads again", async (t) => {
  const c = await onLongContext(t);
  const { handle, session, seen } = c;
  const queue = session.impl["model.switchTo"];
  session.impl["model.switchTo"] = (p) => ({ status: "applied", deferred: true, modelState: { ...c.live } });
  assert.equal((await handle.setConfigOption("model", "m-x")).find((o) => o.id === "model").currentValue, "m-x", "queued: shown");
  session.impl["model.switchTo"] = queue;
  session.emit(idle());
  await until(() => seen.some(([k]) => k === "notice"));
  assert.deepEqual(switched(session)[1], { modelId: "m-x", contextTier: "long_context", requireAvailable: true });
  assert.deepEqual(seen.filter(([k]) => k === "notice").map(([, n]) => n.text), [
    "The switch to m-x (long_context) asked for during the turn was not applied: m-x is not available to this session (Copilot cancelled the switch).",
  ]);
  await until(() => handle.configOptions.find((o) => o.id === "model").currentValue === "m-a");
  assert.equal(handle.configOptions.find((o) => o.id === "reasoning_effort").currentValue, "low");
  session.emit(idle());
  await sleep(50);
  assert.equal(session.reads["model.switchTo"], 2, "the queue ended: nothing is sent again");
});

test("the resend at the idle waits for a switch in flight, and sends nothing when that one ended the queue", async (t) => {
  const c = await onLongContext(t, EFFORTS_ON_B);
  const { handle, session, seen } = c;
  const answer = session.impl["model.switchTo"];
  session.impl["model.switchTo"] = () => ({ status: "applied", deferred: true, modelState: { ...c.live } });
  await handle.setConfigOption("model", "m-b"); // queued: the turn is still running
  const held = deferred();
  session.impl["model.switchTo"] = (p, original) => held.promise.then(() => answer(p, original));
  const effort = handle.setConfigOption("reasoning_effort", "high"); // the turn ends meanwhile: it applies, the queue with it
  await until(() => session.reads["model.switchTo"] === 2);
  session.emit(idle());
  await sleep(20);
  assert.equal(session.reads["model.switchTo"], 2, "the resend waits for the switch before it");
  held.resolve();
  await effort;
  await sleep(50);
  assert.deepEqual(switched(session), [
    { modelId: "m-b", contextTier: "long_context", requireAvailable: true },
    { modelId: "m-b", reasoningEffort: "high", contextTier: "long_context", requireAvailable: true },
  ], "nothing sent again: the effort's answer ended the queue");
  assert.deepEqual(seen.filter(([k]) => k === "notice"), []);
  assert.deepEqual(c.live, { modelId: "m-b", reasoningEffort: "high", contextTier: "long_context" });
});

test("a switch never answered, then the end: it and the switches behind it reject with the end's words (closed, or Copilot stopped)", async (t) => {
  for (const [end, words] of [
    [(c) => c.handle.close(), /^Error: The session was closed\.$/],
    [(c) => c.lease.exit({ code: 3, signal: null, stderr: "" }), /^Error: Copilot stopped \(exit code 3\)\.$/],
  ]) {
    const c = await onLongContext(t);
    c.session.impl["model.switchTo"] = () => new Promise(() => {}); // never answers
    const model = c.handle.setConfigOption("model", "m-b");
    const effort = c.handle.setConfigOption("reasoning_effort", "high");
    const tier = c.handle.setContextTier("default");
    await until(() => c.session.reads["model.switchTo"] === 1);
    await end(c);
    await assert.rejects(model, words);
    await assert.rejects(effort, words);
    await assert.rejects(tier, words);
    assert.equal(c.session.reads["model.switchTo"], 1);
  }
});

test("a live tier switch refused: a switch queued behind it names the tier the session runs with, not the one main still stores", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  let stored = "default"; // main's store (switchTier: the new tier before the live switch, the old one back after a refusal)
  const { handle, session, seen } = await created(t, s, { tierOf: () => stored });
  let live = { modelId: "m-a", contextTier: "default" };
  session.impl["model.getCurrent"] = () => ({ ...live });
  session.impl["model.switchTo"] = (p, original) => {
    const r = original();
    if (r.status !== "applied") return r;
    // m-a has no long context window: a switch to it applies with the default one
    live = { modelId: p.modelId, contextTier: p.modelId === "m-b" && p.contextTier === "long_context" ? "long_context" : "default" };
    return { status: "applied", deferred: false, modelState: { ...live } };
  };
  await handle.setConfigOption("mode", "plan"); // reads m-a on the default window
  const listed = deferred();
  session.impl["model.list"] = (p, original) => listed.promise.then(original);
  // Context 1M, then quickly Model m-b, as main runs them
  stored = "long_context";
  const tier = handle.setContextTier("long_context").then((r) => {
    if (!r.configOptions) stored = "default";
    return r;
  });
  const model = handle.setConfigOption("model", "m-b");
  await until(() => session.reads["model.list"] === 1);
  listed.resolve();
  assert.deepEqual(await tier, { refused: "Copilot did not set the long context window for m-a: the session runs with the default context window." });
  await model;
  assert.deepEqual(switched(session), [
    { modelId: "m-a", contextTier: "long_context", requireAvailable: true },
    { modelId: "m-b", contextTier: "default", requireAvailable: true },
  ]);
  assert.deepEqual(live, { modelId: "m-b", contextTier: "default" }, "the session runs with the tier main's store says");
  assert.equal(stored, "default");
  assert.deepEqual(seen.filter(([k]) => k === "tier"), []);
  // main has put its tier back: from then on the store counts, whatever it says
  await tick();
  stored = "long_context";
  await handle.setConfigOption("model", "m-b");
  assert.deepEqual(switched(session)[2], { modelId: "m-b", contextTier: "long_context", requireAvailable: true });
});

// ---- the context tier before the first turn (task 4.2) -------------------------------------------------------------

const tierCalls = (session) => session.calls.filter(([p]) => p === "options.update" || p === "model.switchTo" || p === "model.getCurrent").map(([p]) => p);

test("the tier of a session without a model: options.update, then a getCurrent() sent after its answer says the live tier; no switchTo", async (t) => {
  const s = setup(t);
  const { handle, session, seen } = await created(t, s); // getCurrent() answers {}: no model, the default window
  assert.equal(handle.capabilities.liveContextTier, true);
  assert.equal(handle.liveTier, "default");
  session.calls.length = 0;
  const held = deferred();
  session.impl["options.update"] = () => held.promise;
  const setting = handle.setContextTier("long_context");
  await sleep(20);
  assert.deepEqual(tierCalls(session), ["options.update"], "nothing read before Copilot answered");
  assert.deepEqual(session.calls[0][1], { inference: { contextTier: "long_context" } });
  session.impl["model.getCurrent"] = () => ({ contextTier: "long_context" });
  held.resolve({ success: true });
  assert.deepEqual(await setting, { configOptions: handle.configOptions });
  assert.deepEqual(tierCalls(session), ["options.update", "model.getCurrent"]);
  assert.equal(handle.liveTier, "long_context");
  assert.ok(seen.some(([k, p]) => k === "update" && p.sessionUpdate === "config_option_update"), "the live tier changed: the window is told");
  assert.deepEqual(seen.filter(([k]) => k === "notice"), []);
});

test("the tier of a session without a model: a failed or refused update and a getCurrent() with another tier are refusals; a getCurrent() that fails keeps the answer's tier", async (t) => {
  const s = setup(t);
  const { handle, session, lease, seen } = await created(t, s);
  const warn = t.mock.method(console, "warn", () => {});
  session.impl["options.update"] = () => Promise.reject(new Error("Request session.options.update failed with message: nope"));
  assert.deepEqual(await handle.setContextTier("long_context"), { refused: "Request session.options.update failed with message: nope" });
  assert.equal(lease.lostCalls, 0, "an answer of the runtime is no lost connection");
  assert.equal(handle.liveTier, "default");
  session.impl["options.update"] = () => Promise.reject(new Error("Connection is disposed."));
  assert.deepEqual(await handle.setContextTier("long_context"), { refused: "Connection is disposed." });
  assert.equal(lease.lostCalls, 1, "a lost connection is told");
  session.impl["options.update"] = () => ({ success: false });
  assert.deepEqual(await handle.setContextTier("long_context"), { refused: "Copilot kept the setting." });
  assert.equal(handle.liveTier, "default");
  // applied, says Copilot, but getCurrent() reports the default window: what runs wins
  session.impl["options.update"] = () => ({ success: true });
  assert.deepEqual(await handle.setContextTier("long_context"), { refused: "Copilot did not set the long context window: the session runs with the default context window." });
  assert.equal(handle.liveTier, "default");
  // no getCurrent(): the answer's tier stands
  session.impl["model.getCurrent"] = () => Promise.reject(new Error("Request session.model.getCurrent failed with message: busy"));
  assert.deepEqual(await handle.setContextTier("long_context"), { configOptions: handle.configOptions });
  assert.equal(handle.liveTier, "long_context");
  assert.equal(session.calls.filter(([p]) => p === "model.switchTo").length, 0, "never a switchTo without a model");
  assert.deepEqual(seen.filter(([k]) => k === "notice"), []);
  warn.mock.restore();
});

test("the tier of a session without a model: a close while the update is under way rejects closed and tells nothing", async (t) => {
  const s = setup(t);
  const { handle, session, seen } = await created(t, s);
  const held = deferred();
  session.impl["options.update"] = () => held.promise;
  const setting = handle.setContextTier("long_context");
  await sleep(20);
  const n = seen.length;
  await handle.close();
  held.resolve({ success: true });
  await assert.rejects(setting, /The session was closed\./);
  assert.deepEqual(seen.slice(n), []);
});

test("the tier of a session without a model: a close that cuts the update off, or comes during the read after it, rejects closed too", async (t) => {
  const s = setup(t);
  // the update fails because of the close (the connection goes with it): the closed text, not Copilot's words, and no
  // lost connection told
  const cut = await created(t, s);
  const update = deferred();
  cut.session.impl["options.update"] = () => update.promise;
  const first = cut.handle.setContextTier("long_context");
  await sleep(20);
  await cut.handle.close();
  update.reject(new Error("Connection is disposed."));
  await assert.rejects(first, /^Error: The session was closed\.$/);
  assert.equal(cut.lease.lostCalls, 0);
  // Copilot took the tier, the close comes while getCurrent() is read: no answer of the tier
  const read = await created(t, s);
  const current = deferred();
  read.session.impl["options.update"] = () => ({ success: true });
  read.session.impl["model.getCurrent"] = () => current.promise;
  const second = read.handle.setContextTier("long_context");
  await until(() => read.session.calls.some(([p]) => p === "options.update") && read.session.calls.filter(([p]) => p === "model.getCurrent").length === 2);
  const n = read.seen.length;
  await read.handle.close();
  current.resolve({ contextTier: "long_context" });
  await assert.rejects(second, /^Error: The session was closed\.$/);
  assert.deepEqual(read.seen.slice(n), []);
});

test("the tier of a session without a model: an answer without `success` counts as set; getCurrent() decides", async (t) => {
  const s = setup(t);
  const { handle, session } = await created(t, s);
  session.impl["model.getCurrent"] = () => ({ contextTier: "long_context" });
  for (const answer of [undefined, {}, { pluginHookCount: 0 }]) {
    session.impl["options.update"] = () => answer;
    assert.deepEqual(await handle.setContextTier("long_context"), { configOptions: handle.configOptions }, JSON.stringify(answer));
    assert.equal(handle.liveTier, "long_context");
  }
});

/** A new session as the runtime keeps it: no model and the default window until options.update sets a tier or a
 *  switch applies (both [run]); switchTo answers as the catalog allows. Returns the state getCurrent() reads (given
 *  one, it sets it). */
function newSessionState(session) {
  let live = {};
  session.impl["model.getCurrent"] = () => ({ ...live });
  session.impl["options.update"] = (p) => ((live = { ...live, contextTier: p.inference.contextTier }), { success: true });
  session.impl["model.switchTo"] = (p, original) => {
    const r = original();
    if (r.status === "applied") live = { modelId: p.modelId, ...((p.contextTier ?? live.contextTier) ? { contextTier: p.contextTier ?? live.contextTier } : {}) };
    return { ...r, modelState: { ...live } };
  };
  return (next) => (next ? (live = next) : live);
}

test("the tier of a session without a model and a model switch keep the order they were asked in: each is made from what the one before it left", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  let stored = "default"; // main's store, as switchTier keeps it: the new tier before the call, the old one back after a refusal
  const ask = (handle, tier) => {
    const before = stored;
    stored = tier;
    return handle.setContextTier(tier).then((r) => {
      if (!r.configOptions) stored = before;
      return r;
    });
  };
  const held = (session, path) => {
    const gate = deferred();
    const answer = session.impl[path];
    session.impl[path] = (p, original) => gate.promise.then(() => (answer ? answer(p, original) : original()));
    return gate;
  };

  // Context 1M, then Model m-b while the catalog is listed: the tier goes out at once (it needs no catalog), the model
  // switch waits for its answer, and names it
  const a = await created(t, s, { tierOf: () => stored });
  const liveA = newSessionState(a.session);
  const listed = held(a.session, "model.list");
  const updated = held(a.session, "options.update");
  const tier = ask(a.handle, "long_context");
  const model = a.handle.setConfigOption("model", "m-b");
  await until(() => a.session.reads["options.update"] === 1 && a.session.reads["model.list"] === 1);
  listed.resolve();
  await sleep(20);
  assert.equal(a.session.reads["model.switchTo"], undefined, "the model switch waits for the tier's answer");
  updated.resolve();
  assert.ok((await tier).configOptions);
  await model;
  assert.deepEqual(switched(a.session), [{ modelId: "m-b", contextTier: "long_context", requireAvailable: true }]);
  assert.deepEqual(liveA(), { modelId: "m-b", contextTier: "long_context" });
  assert.equal(a.handle.liveTier, "long_context");
  assert.equal(a.handle.configOptions.find((o) => o.id === "model").currentValue, "m-b");
  assert.equal(stored, "long_context");

  // Model m-b, then Context 1M while the catalog is listed: the tier is made in its turn, on the model the switch
  // before it gave the session, a switchTo (no options.update)
  stored = "default";
  const b = await created(t, s, { tierOf: () => stored });
  const liveB = newSessionState(b.session);
  const listedB = held(b.session, "model.list");
  const modelB = b.handle.setConfigOption("model", "m-b");
  const tierB = ask(b.handle, "long_context");
  await until(() => b.session.reads["model.list"] === 1);
  await sleep(20);
  assert.equal(b.session.reads["options.update"], undefined, "the tier waits for the model switch before it");
  listedB.resolve();
  await modelB;
  assert.ok((await tierB).configOptions);
  assert.deepEqual(switched(b.session), [
    { modelId: "m-b", contextTier: "default", requireAvailable: true },
    { modelId: "m-b", contextTier: "long_context", requireAvailable: true },
  ]);
  assert.equal(b.session.reads["options.update"], undefined);
  assert.deepEqual(liveB(), { modelId: "m-b", contextTier: "long_context" });

  // Context 1M refused by the options (success: false), Model m-b behind it: the switch names the tier the session
  // runs with, not the one main still stores
  stored = "default";
  const c = await created(t, s, { tierOf: () => stored });
  const liveC = newSessionState(c.session);
  c.session.catalog = true;
  const refusedC = deferred();
  c.session.impl["options.update"] = () => refusedC.promise.then(() => ({ success: false }));
  const tierC = ask(c.handle, "long_context");
  const modelC = c.handle.setConfigOption("model", "m-b");
  await until(() => c.session.reads["options.update"] === 1);
  refusedC.resolve();
  assert.deepEqual(await tierC, { refused: "Copilot kept the setting." });
  await modelC;
  assert.deepEqual(switched(c.session), [{ modelId: "m-b", contextTier: "default", requireAvailable: true }]);
  assert.deepEqual(liveC(), { modelId: "m-b", contextTier: "default" });
  assert.equal(stored, "default");
});

test("a tier asked without a model and made in its turn on a model Copilot named meanwhile goes through the catalog first", async (t) => {
  const s = setup(t);
  s.rt.impl.listModels = async () => MODELS;
  const { handle, session } = await created(t, s);
  const live = newSessionState(session);
  const update = session.impl["options.update"];
  const first = deferred();
  session.impl["options.update"] = (p, original) => first.promise.then(() => update(p, original));
  const one = handle.setContextTier("long_context"); // something before it in the chain
  await until(() => session.reads["options.update"] === 1);
  const two = handle.setContextTier("default"); // no model at the ask: the session's options
  // the first turn's start names the model (its catalog is not resolved in the fake)
  live({ modelId: "m-a", contextTier: "long_context" });
  session.emit(modelChange({ previousModel: null, newModel: "m-a", source: "startup", contextTier: "long_context" }));
  first.resolve();
  // (main sends one tier at a time: the first one's read after its answer already sees the second, and calls it
  // refused; only the order and the second matter here)
  await one;
  assert.ok((await two).configOptions);
  assert.deepEqual(catalogCalls(session), ["model.startupAdmission", "model.list", "model.switchTo"], "a switchTo, once the catalog is resolved");
  assert.deepEqual(switched(session), [{ modelId: "m-a", contextTier: "default", requireAvailable: true }]);
  assert.equal(session.reads["options.update"], 1);
  assert.equal(handle.liveTier, "default");
});

// ---- the state after a replay (3.6) -----------------------------------------------------------------------------

test("open: a name.get that fails falls back to the list entry; to-do rows that never come do not hold start()", async (t) => {
  const s = setup(t, { configReadMs: 200 });
  const warn = t.mock.method(console, "warn", () => {});
  const asked = [];
  s.rt.impl.metadata = (id) => (asked.push(id), { sessionId: id, summary: "From the list" });
  s.rt.impl.resume = (session) => {
    session.impl["name.get"] = () => Promise.reject(new Error("unknown method"));
    session.impl["plan.readSqlTodos"] = () => new Promise(() => {});
    return session;
  };
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  const seen = record(handle);
  const t0 = Date.now();
  await handle.start();
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(asked, ["old"]);
  assert.deepEqual(seen.filter(([k]) => k === "update").map(([, u]) => u), [{ sessionUpdate: "session_info_update", title: "From the list" }]);
  assert.ok(warn.mock.calls.some((c) => /name\.get: unknown method/.test(c.arguments[0])));
});

test("the todos signal: a burst reads the rows twice at most; rows that did not change are not shown again", async (t) => {
  const s = setup(t);
  const { session, seen } = await created(t, s);
  const held = deferred();
  let rows = [{ id: "a", title: "A", status: "pending" }];
  session.impl["plan.readSqlTodos"] = () => held.promise.then(() => ({ rows }));
  for (let i = 0; i < 3; i++) session.emit({ id: `t${i}`, type: "session.todos_changed", data: {}, ephemeral: true });
  await tick();
  held.resolve();
  await until(() => session.reads["plan.readSqlTodos"] === 2);
  await sleep(20);
  const plans = () => seen.filter(([k, u]) => k === "update" && u.sessionUpdate === "plan").map(([, u]) => u.entries);
  assert.deepEqual(plans(), [[{ content: "A", status: "pending" }]]);
  rows = [];
  session.emit({ id: "t9", type: "session.todos_changed", data: {}, ephemeral: true });
  await until(() => plans().length === 2);
  assert.deepEqual(plans()[1], [], "an emptied list clears the one shown");
});

// ---- history (3.22 to 3.25) -------------------------------------------------------------------------------------

test("a history call whose read loses the connection tells the lease; one that never answers is bounded; both give it back", async (t) => {
  const s = setup(t, { startTimeoutMs: 100 });
  s.rt.impl.readPersistedEvents = async () => {
    throw new Error("Connection is disposed.");
  };
  await assert.rejects(s.backend.countFrom("gone", { ordinal: 1, text: "x", where: "beforeUser" }), /Connection is disposed/);
  assert.deepEqual([s.rt.leases[0].lostCalls, s.rt.leases[0].released], [1, 1]);

  s.rt.impl.readPersistedEvents = () => new Promise(() => {});
  await assert.rejects(s.backend.fork("s", { ordinal: 1, text: "x", where: "beforeUser" }), /did not answer within 0\.1 seconds/);
  assert.deepEqual([s.rt.leases[1].lostCalls, s.rt.leases[1].released], [0, 1]);

  // an answer of the runtime is no lost connection
  s.rt.impl.readPersistedEvents = async () => {
    throw new Error("Request sessions.readPersistedEvents failed with message: Session not found");
  };
  await assert.rejects(s.backend.countFrom("s", { ordinal: 1, text: "x", where: "beforeUser" }), /Session not found/);
  assert.deepEqual([s.rt.leases[2].lostCalls, s.rt.leases[2].released], [0, 1]);

  // a runtime that starts too slowly: the same bound, and the lease that comes late is given back
  s.rt.impl.acquire = () => sleep(300);
  await assert.rejects(s.backend.delete("s"), /did not answer within 0\.1 seconds/);
  await until(() => s.rt.leases.length === 4 && s.rt.leases[3].released === 1);
  assert.equal(s.rt.log.includes("deleteSession s"), false);
});

test("delete: a lost connection is told and is no delete; a failure for a session Copilot no longer lists is one", async (t) => {
  const s = setup(t);
  s.rt.impl.deleteSession = async () => {
    throw new Error("Connection is disposed.");
  };
  let listed = 0;
  s.rt.impl.list = async () => (listed++, { sessions: [] });
  await assert.rejects(s.backend.delete("s"), /Connection is disposed/);
  assert.deepEqual([s.rt.leases[0].lostCalls, s.rt.leases[0].released, listed], [1, 1, 0]);

  s.rt.impl.deleteSession = async (id) => {
    throw new Error(`Failed to delete session ${id}: Session not found`);
  };
  assert.deepEqual(await s.backend.delete("s"), undefined);
  assert.equal(listed, 1);
  // the list cannot be read: the delete's own error
  s.rt.impl.list = async () => {
    throw new Error("list failed");
  };
  const warned = t.mock.method(console, "warn", () => {});
  await assert.rejects(s.backend.delete("s"), /Session not found/);
  assert.ok(warned.mock.calls.some((c) => /the session list: list failed/.test(c.arguments[0])));
});

test("truncate: a close while the history is read makes no cut; a lost read tells the handle's lease and keeps it open", async (t) => {
  const s = setup(t);
  const { handle, session, lease } = await created(t, s);
  const read = deferred();
  s.rt.impl.readPersistedEvents = () => read.promise;
  const cut = handle.truncate({ ordinal: 1, text: "x", where: "beforeUser" });
  await tick();
  await handle.close();
  read.resolve({ events: STORED, hasMore: false, cursorStatus: "ok" });
  await assert.rejects(cut, /The session was closed\./);
  assert.equal(session.reads["history.truncate"], undefined, "no cut");

  const other = await created(t, s);
  s.rt.impl.readPersistedEvents = async () => {
    throw new Error("Connection is disposed.");
  };
  await assert.rejects(other.handle.truncate({ ordinal: 1, text: "x", where: "beforeUser" }), /Connection is disposed/);
  assert.equal(other.lease.lostCalls, 1);
  assert.equal(other.handle.exited, false, "the runtime's end closes it (the exit), not the truncate");
  assert.equal(lease.lostCalls, 0);

  // the cut itself: the event history-cut names; the session stays open (task 4.3)
  s.rt.impl.readPersistedEvents = async () => ({ events: STORED, hasMore: false, cursorStatus: "ok" });
  let asked;
  other.session.impl["history.truncate"] = async (p) => ((asked = p), { eventsRemoved: 2 });
  assert.deepEqual(await other.handle.truncate({ ordinal: 1, text: "x", where: "beforeUser" }), { removedUserMessages: 1, plan: [] });
  assert.deepEqual(asked, { eventId: "h2" });
  assert.equal(other.handle.exited, false);
  assert.equal(s.rt.log.includes(`disconnect ${other.session.sessionId}`), false);
});

// ---- truncate in place (4.3) -----------------------------------------------------------------------------------

const CUT = { ordinal: 1, text: "x", where: "beforeUser" };
/** Every session answers the stored list STORED (one created here has no journal until its first turn). */
const storedAll = (s) => (s.rt.impl.readPersistedEvents = async () => ({ events: STORED, hasMore: false, cursorStatus: "ok" }));

test("after a cut a reply whose message id was seen before the cut is shown (the translator's message state goes at the cut)", async (t) => {
  const s = setup(t);
  storedAll(s);
  const { handle, session, seen } = await created(t, s);
  const reply = (text) => ({ id: `e${++ids}`, type: "assistant.message", data: { messageId: "a1", content: text } });
  session.emit(reply("before the cut"));
  session.emit(sessionIdle());
  assert.deepEqual(await handle.truncate(CUT), { removedUserMessages: 1, plan: [] });
  session.emit(reply("after the cut"));
  const texts = seen.filter(([k, u]) => k === "update" && u.sessionUpdate === "agent_message_chunk").map(([, u]) => u.content.text);
  assert.deepEqual(texts, ["before the cut", "after the cut"]);
});

test("a reply that streams while the cut is under way is shown once", async (t) => {
  const s = setup(t);
  storedAll(s);
  const { handle, session, seen } = await created(t, s);
  const answer = deferred();
  session.impl["history.truncate"] = () => answer.promise;
  const cutting = handle.truncate(CUT);
  await until(() => session.calls.some(([p]) => p === "history.truncate"));
  session.emit({ id: `e${++ids}`, type: "assistant.message_delta", data: { messageId: "r1", deltaContent: "streamed" } });
  answer.resolve({ eventsRemoved: 2 });
  await cutting;
  session.emit({ id: `e${++ids}`, type: "assistant.message", data: { messageId: "r1", content: "streamed" } });
  const texts = seen.filter(([k, u]) => k === "update" && u.sessionUpdate === "agent_message_chunk").map(([, u]) => u.content.text);
  assert.deepEqual(texts, ["streamed"]);
});

test("after a cut the session goes on: the next prompt is sent on the same SDK session, nothing is closed or resumed", async (t) => {
  const s = setup(t);
  storedAll(s);
  const { handle } = await created(t, s);
  assert.deepEqual(await handle.truncate(CUT), { removedUserMessages: 1, plan: [] });
  const from = s.rt.log.length;
  handle.prompt([{ type: "text", text: "again" }]).catch(() => {}); // settles when the test's backend stops
  await until(() => s.rt.log.includes("send again"));
  assert.deepEqual(s.rt.log.slice(from), ["send again"], "no disconnect, no resume: the same session");
  assert.equal(s.rt.sessions.length, 1);
  assert.equal(s.rt.leases[0].released, 0, "the handle keeps its lease");
});

test("live sub-agents remain visible between root turns and disappear on completion, failure or root idle", async (t) => {
  const { handle, session } = await created(t, setup(t));
  const changes = [];
  handle.on("agents", () => changes.push(handle.runningAgents));
  const agent = (type, agentId, extra) => session.emit({ id: `e${++ids}`, type, agentId, data: { toolCallId: `t-${agentId}` }, ...extra });
  agent("subagent.started", "old", { checkpoint: true });
  agent("subagent.started", "A");
  agent("subagent.started", "A");
  agent("subagent.started", "B");
  session.emit(idle());
  session.emit({ ...sessionIdle(), agentId: "B" });
  assert.equal(handle.busy, false, "background work alone does not occupy a prompt");
  assert.deepEqual(changes, [["A"], ["A", "B"]]);
  agent("subagent.completed", "A");
  agent("subagent.failed", "B");
  agent("subagent.started", "C");
  session.emit(sessionIdle());
  assert.deepEqual(changes.slice(2), [["B"], [], ["C"], []]);
});

test("the runtime exiting leaves no agents in the activity snapshot", async (t) => {
  const { handle, session, lease } = await created(t, setup(t));
  session.emit({ id: "agent", type: "subagent.started", agentId: "A", data: { toolCallId: "task" } });
  assert.deepEqual(handle.runningAgents, ["A"]);
  lease.exit();
  assert.deepEqual(handle.runningAgents, []);
});

test("a cut is refused while a sub-agent runs, also after the turn that started it ended; its end, or a root session.idle, lets it through", async (t) => {
  const s = setup(t);
  storedAll(s);
  const { handle, session } = await created(t, s);
  // a background task's sub-agent: its events carry its agentId, and the turn rules ignore them (design 3.3, 3.5)
  const agent = (type, agentId) => ({ id: `e${++ids}`, type, agentId, data: { toolCallId: `task-${agentId}`, agentName: "explore" } });
  const WAIT = (e) => e.message === "Wait until Copilot's sub-agents have finished.";
  session.emit(agent("subagent.started", "A"));
  session.emit(agent("subagent.started", "B"));
  assert.equal(handle.busy, false, "not busy: no turn runs");
  await assert.rejects(handle.truncate(CUT), WAIT);
  session.emit(agent("subagent.completed", "A"));
  await assert.rejects(handle.truncate(CUT), WAIT, "B still runs");
  session.emit(agent("subagent.failed", "B"));
  assert.deepEqual(await handle.truncate(CUT), { removedUserMessages: 1, plan: [] });
  // one whose end never came: a root session.idle comes only when nothing runs in the background
  session.emit(agent("subagent.started", "C"));
  session.emit({ ...sessionIdle(), agentId: "C" });
  await assert.rejects(handle.truncate(CUT), WAIT, "a sub-agent's own idle says nothing of the others");
  session.emit(sessionIdle());
  assert.deepEqual(await handle.truncate(CUT), { removedUserMessages: 1, plan: [] });
  assert.equal(session.reads["history.truncate"], 2, "a refused cut sends nothing");
  assert.equal(handle.exited, false);
});

test("the sub-agent count skips checkpoint records, and counts a held event the open's replay already showed", async (t) => {
  const s = setup(t);
  storedAll(s);
  const agent = (type, agentId, extra = {}) => ({ id: `e${++ids}`, type, agentId, data: { toolCallId: `task-${agentId}` }, ...extra });
  const WAIT = (e) => e.message === "Wait until Copilot's sub-agents have finished.";
  // a checkpoint record is not news (as for #track): neither a start nor a root idle counts
  const one = await created(t, s);
  one.session.emit(agent("subagent.started", "D", { checkpoint: true }));
  assert.deepEqual(await one.handle.truncate(CUT), { removedUserMessages: 1, plan: [] });
  one.session.emit(agent("subagent.started", "E"));
  one.session.emit({ ...sessionIdle(), checkpoint: true });
  await assert.rejects(one.handle.truncate(CUT), WAIT, "a checkpoint idle clears nothing");

  // an open: a sub-agent that starts while the history is replayed is held, and shown by the replay too; it still runs
  const started = agent("subagent.started", "F");
  s.rt.impl.resume = (session) => ((session.impl.getEvents = async () => [started]), session);
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  s.rt.sessions.at(-1).emit(started);
  await handle.start();
  await tick(); // the held events are drained after the replay
  await assert.rejects(handle.truncate(CUT), WAIT);
});

test("a cut call that does not answer within the bound closes the session and throws: the history may be cut or not", async (t) => {
  const s = setup(t, { startTimeoutMs: 100 });
  storedAll(s);
  const { handle, session } = await created(t, s);
  session.impl["history.truncate"] = () => new Promise(() => {});
  await assert.rejects(handle.truncate(CUT), /did not answer within 0\.1 seconds/);
  assert.equal(handle.exited, true);
  assert.ok(s.rt.log.includes(`disconnect ${session.sessionId}`));
});

test("the rows after a cut: a read that fails or does not answer in time, or a close meanwhile, answers plan null; the cut stands", async (t) => {
  const s = setup(t, { configReadMs: 100 });
  storedAll(s);
  const warned = t.mock.method(console, "warn", () => {});
  const one = await created(t, s);
  one.session.impl["plan.readSqlTodos"] = async () => {
    throw new Error("no rows");
  };
  assert.deepEqual(await one.handle.truncate(CUT), { removedUserMessages: 1, plan: null });
  assert.equal(one.handle.exited, false);
  assert.ok(warned.mock.calls.some((c) => /plan\.readSqlTodos after a cut: no rows/.test(c.arguments[0])));

  const two = await created(t, s);
  two.session.impl["plan.readSqlTodos"] = () => new Promise(() => {});
  assert.deepEqual(await two.handle.truncate(CUT), { removedUserMessages: 1, plan: null });
  assert.equal(two.handle.exited, false);

  const three = await created(t, s);
  const read = deferred();
  three.session.impl["plan.readSqlTodos"] = () => read.promise;
  const cut = three.handle.truncate(CUT);
  await until(() => three.session.reads["plan.readSqlTodos"] === 1);
  await three.handle.close();
  read.resolve({ rows: [{ id: "t1", title: "Step", status: "pending" }] });
  assert.deepEqual(await cut, { removedUserMessages: 1, plan: null }, "the history was cut; the handle that ended shows nothing");
  assert.equal(three.session.reads["history.truncate"], 1);
});

test("a cancel under way refuses a truncate as a turn does", async (t) => {
  const s = setup(t, { cancelWaitMs: 1000 });
  const { handle, session } = await created(t, s);
  const clear = deferred();
  session.impl.clear = () => clear.promise;
  const stop = handle.cancel();
  await assert.rejects(handle.truncate({ ordinal: 1, text: "x", where: "beforeUser" }), /Wait until Copilot finishes this turn\./);
  clear.resolve();
  await stop;
  assert.equal(handle.exited, false);
});

// ---- review round of the history wave ---------------------------------------------------------------------------

test("a delete during a turn, in main's order: the cancel's clear and abort go out before the disconnect and the delete", async (t) => {
  const s = setup(t, { cancelWaitMs: 100 });
  // main's sessions:delete: cancelTurn, a wait for the cancel bounded longer than the
  // handle's own wait for a send under way, the close, then backend.delete
  const deleteAsMain = async (handle) => {
    const cancelling = handle.cancel();
    await Promise.race([cancelling, sleep(1000)]);
    await handle.close();
    return s.backend.delete(handle.sessionId, { command: { command: "copilot", source: "settings" } });
  };

  // a turn under way: its send() has answered
  const one = await created(t, s);
  const first = one.handle.prompt([{ type: "text", text: "one" }]);
  await until(() => s.rt.log.includes("send one"));
  const id = one.handle.sessionId;
  assert.deepEqual(await deleteAsMain(one.handle), undefined);
  assert.deepEqual(s.rt.log.slice(s.rt.log.indexOf("send one")), ["send one", "clear", "abort", `disconnect ${id}`, `deleteSession ${id}`]);
  assert.equal(await first, "cancelled", "its message had not started: the clear took it");
  // a send() that never answers: the handle gives up on it after cancelWaitMs, then still clears and aborts. The
  // runtime may have taken the message (maybe stored, design 4.6), so the close does not delete it: main's delete does
  const two = await created(t, s);
  two.session.impl.send = () => new Promise(() => {});
  const second = two.handle.prompt([{ type: "text", text: "two" }]);
  await until(() => s.rt.log.includes("send two"));
  const from = s.rt.log.length;
  await deleteAsMain(two.handle);
  const id2 = two.handle.sessionId;
  assert.deepEqual(s.rt.log.slice(from), ["clear", "abort", `disconnect ${id2}`, `deleteSession ${id2}`]);
  assert.equal(await second, "cancelled");
});

test("a session with its own command, closed, is counted, forked and deleted on that command's runtime; an open one on its handle's", async (t) => {
  const s = setup(t);
  const acquired = [];
  s.rt.impl.acquire = async (command) => void acquired.push(command); // the command's text: one runtime per text
  const own = { command: "own-copilot", source: "session" };
  const target = { ordinal: 1, text: "x", where: "beforeUser" };
  const { handle, session } = await created(t, s, { command: own });
  session.emit(userMessage("other")); // a stored session: one without a turn is deleted at its close (design 4.6)
  const id = handle.sessionId;
  // open here: the runtime the handle runs on, whatever main passes
  await s.backend.countFrom(id, target, { command: { command: "other-copilot", source: "session" } });
  // main closed it: the command it passes, the one an open of the session would start
  await handle.close();
  await s.backend.countFrom(id, target, { command: own });
  assert.equal((await s.backend.fork(id, target, { cwd: null, name: "x", command: own })).sessionId, "forked");
  assert.deepEqual(await s.backend.delete(id, { command: own }), undefined);
  // no command, or one without its text: the Settings command
  await s.backend.delete("s9");
  await s.backend.delete("s9", { command: { command: "", source: "session" } });
  assert.deepEqual(acquired, ["own-copilot", "own-copilot", "own-copilot", "own-copilot", "own-copilot", "copilot", "copilot"]);
  assert.ok(s.rt.leases.every((l) => l.released > 0), "every lease given back");
});

test("truncate checks again after reading the history: a prompt, a turn the app did not start or a Stop begun meanwhile refuses the cut", async (t) => {
  const s = setup(t, { cancelWaitMs: 1000 });
  const target = { ordinal: 1, text: "x", where: "beforeUser" };
  const during = async (what, start) => {
    const { handle, session } = await created(t, s);
    const read = deferred();
    s.rt.impl.readPersistedEvents = () => read.promise;
    const cut = handle.truncate(target);
    await tick();
    const done = await start(handle, session);
    read.resolve({ events: STORED, hasMore: false, cursorStatus: "ok" });
    await assert.rejects(cut, /Wait until Copilot finishes this turn\./, what);
    assert.equal(session.reads["history.truncate"], undefined, `${what}: no cut`);
    assert.equal(handle.exited, false, `${what}: the session stays open`);
    done?.();
  };
  // the keeper's ping, or any prompt (a relay message), sent while the history is read
  await during("a prompt", (handle) => void handle.prompt([{ type: "text", text: "ping" }]));
  // a turn another client started on the session
  await during("busy", (handle, session) => session.emit(toolStart("other-2")));
  // a Stop whose queue.clear has not answered yet
  await during("a cancel", (handle, session) => {
    const clear = deferred();
    session.impl.clear = () => clear.promise;
    handle.cancel();
    return () => clear.resolve();
  });
});

// ---- MCP servers (design 3.7, task 4.7) --------------------------------------------------------------------------

const mcpStatus = (name, status) => ({ id: `e${++ids}`, type: "session.mcp_server_status_changed", data: { serverName: name, status }, ephemeral: true });
const titleEvent = (title) => ({ id: `e${++ids}`, type: "session.title_changed", data: { title }, ephemeral: true });
/** What the window was given so far: the titles, and the kinds of the other updates. */
const given = (seen) => seen.filter(([k]) => k === "update").map(([, u]) => (u.sessionUpdate === "session_info_update" ? `title ${u.title}` : u.sessionUpdate));
const mcpCalls = (session) => session.calls.map(([p]) => p).filter((p) => p.startsWith("mcp."));

test("a new session's mcp.list() goes out once start() played what it held (the answer is newer than those events)", async (t) => {
  const s = setup(t);
  let seen;
  let atList = null;
  s.rt.impl.create = (session) => {
    session.emit(titleEvent("held at the create"));
    session.impl["mcp.list"] = () => ((atList = given(seen)), { servers: [] });
    return session;
  };
  const handle = await s.backend.createSession(s.params());
  seen = record(handle);
  await handle.start();
  await until(() => atList);
  assert.ok(atList.includes("title held at the create"), `given before the list: ${atList}`);
  assert.deepEqual(mcpCalls(s.rt.sessions.at(-1)), ["mcp.list"]);
});

test("an opened session starts no MCP server: mcp.listConfigured() after the replay and the held events, each server not started, no mcp.list()", async (t) => {
  const s = setup(t);
  let seen;
  let atConfigured = null;
  s.rt.impl.resume = (session) => {
    session.emit(titleEvent("held at the resume"));
    session.impl["mcp.listConfigured"] = () => ((atConfigured = given(seen)), { servers: [{ name: "files", enabled: true, source: "workspace", live: { status: "not_configured" } }] });
    return session;
  };
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  seen = record(handle);
  await handle.start();
  await until(() => atConfigured);
  assert.ok(atConfigured.includes("title held at the resume"), `given before the configured list: ${atConfigured}`);
  await until(() => given(seen).includes("mcp_servers_update"));
  assert.deepEqual(seen.filter(([k, u]) => k === "update" && u.sessionUpdate === "mcp_servers_update").map(([, u]) => u.servers), [[{ name: "files", status: "not_started", source: "workspace" }]]);
  await sleep(20);
  assert.deepEqual(mcpCalls(s.rt.sessions.at(-1)), ["mcp.listConfigured"]);
});

test("an opened session's first root user.message reads mcp.list() once; a sub-agent's does not", async (t) => {
  const s = setup(t);
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  record(handle);
  await handle.start();
  const session = s.rt.sessions.at(-1);
  await until(() => mcpCalls(session).length === 1);
  session.emit({ ...userMessage("sub"), agentId: "sub-1" });
  await sleep(20);
  assert.deepEqual(mcpCalls(session), ["mcp.listConfigured"]);
  session.emit(userMessage("t1"));
  session.emit(sessionIdle());
  session.emit(userMessage("t2"));
  await sleep(20);
  assert.deepEqual(mcpCalls(session), ["mcp.listConfigured", "mcp.list"]);
});

test("an opened session whose servers are loading already (a held MCP event) reads mcp.list(), and no listConfigured", async (t) => {
  const s = setup(t);
  s.rt.impl.resume = (session) => {
    session.emit(mcpStatus("files", "pending"));
    return session;
  };
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  record(handle);
  await handle.start();
  const session = s.rt.sessions.at(-1);
  await until(() => mcpCalls(session).length > 0);
  await sleep(20);
  assert.deepEqual(mcpCalls(session), ["mcp.list"]);
});

test("start() waits for neither MCP read: a mcp.list() or mcp.listConfigured() that never answers holds up no create or open", async (t) => {
  const s = setup(t);
  const never = () => new Promise(() => {});
  s.rt.impl.create = (session) => ((session.impl["mcp.list"] = never), session);
  s.rt.impl.resume = (session) => ((session.impl["mcp.listConfigured"] = never), (session.impl["mcp.list"] = never), session);
  const bounded = (p, what) => Promise.race([p, sleep(2000).then(() => assert.fail(`${what} waited for the MCP read`))]);
  await bounded(created(t, s), "the create");
  assert.deepEqual(mcpCalls(s.rt.sessions.at(-1)), ["mcp.list"]);
  const opened = await s.backend.openSession(s.params({ sessionId: "old" }));
  record(opened);
  await bounded(opened.start(), "the open");
  await until(() => mcpCalls(s.rt.sessions.at(-1)).length === 1);
});

const mcpShown = (seen) => seen.filter(([k, u]) => k === "update" && u.sessionUpdate === "mcp_servers_update").map(([, u]) => u.servers);

test("a configured list that answers after the list was asked for is dropped: the servers stay as the load left them", async (t) => {
  const s = setup(t);
  const configured = deferred();
  s.rt.impl.resume = (session) => {
    session.impl["mcp.listConfigured"] = () => configured.promise;
    session.impl["mcp.list"] = () => ({ servers: [{ name: "files", status: "connected", source: "workspace" }] });
    return session;
  };
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  const seen = record(handle);
  await handle.start();
  const session = s.rt.sessions.at(-1);
  await until(() => mcpCalls(session).length === 1);
  // the first prompt's load (the runtime answers listConfigured at once during a load [run]): events, the list
  session.emit(mcpStatus("files", "pending"));
  session.emit(mcpStatus("files", "connected"));
  await until(() => mcpCalls(session).includes("mcp.list"));
  await tick();
  configured.resolve({ servers: [{ name: "files", enabled: true, source: "workspace", live: { status: "not_configured" } }] });
  await sleep(20);
  assert.deepEqual(mcpShown(seen).at(-1), [{ name: "files", status: "connected", source: "workspace" }]);
  assert.ok(mcpShown(seen).every((list) => list.every((x) => x.status !== "not_started")), "never shown as not started");
});

test("Reload of an opened session whose servers never loaded is the list alone (a reload would start only the relay, then the list again)", async (t) => {
  const s = setup(t);
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  record(handle);
  await handle.start();
  const session = s.rt.sessions.at(-1);
  await until(() => mcpCalls(session).length === 1);
  await handle.reloadMcp();
  assert.deepEqual(mcpCalls(session), ["mcp.listConfigured", "mcp.list"]);
  // once they loaded, a reload is a reload, then the list
  await handle.reloadMcp();
  assert.deepEqual(mcpCalls(session), ["mcp.listConfigured", "mcp.list", "mcp.reload", "mcp.list"]);
});

test("a configured list that fails: a lost connection is told to the lease and logged; after a close nothing is", async (t) => {
  const s = setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const failing = deferred();
  s.rt.impl.resume = (session) => ((session.impl["mcp.listConfigured"] = () => failing.promise), session);
  const handle = await s.backend.openSession(s.params({ sessionId: "old" }));
  record(handle);
  await handle.start();
  await until(() => mcpCalls(s.rt.sessions.at(-1)).length === 1);
  failing.reject(new Error("Connection is disposed."));
  const lease = s.rt.leases.at(-1);
  await until(() => lease.lostCalls === 1);
  const told = () => warn.mock.calls.filter((c) => /mcp\.listConfigured/.test(String(c.arguments[0]))).length;
  assert.equal(told(), 1);
  // the same failure after the handle was closed: nothing is told
  const late = deferred();
  s.rt.impl.resume = (session) => ((session.impl["mcp.listConfigured"] = () => late.promise), session);
  const other = await s.backend.openSession(s.params({ sessionId: "old-2" }));
  record(other);
  await other.start();
  await until(() => mcpCalls(s.rt.sessions.at(-1)).length === 1);
  await other.close();
  const lostBefore = s.rt.leases.at(-1).lostCalls;
  late.reject(new Error("Connection is disposed."));
  await sleep(20);
  assert.equal(told(), 1, "no line after the close");
  assert.equal(s.rt.leases.at(-1).lostCalls, lostBefore, "a closed handle tells its lease nothing");
});

// ---- Copilot's own queue (steering, the owner's option, design 4.2, task 4.7) -----------------------------------

/** A fake session whose send() records its options and answers m-<prompt>; `msg(o, delivery)` is the user.message the
 *  runtime sends for the message `o` (its clientTurnId echoed). */
async function steerSession(t, s) {
  const c = await created(t, s);
  const sent = [];
  c.session.impl.send = (o) => (sent.push(o), `m-${o.prompt}`);
  const msg = (o, delivery) => ({ id: `e${++ids}`, type: "user.message", data: { content: o.prompt, clientTurnId: o.clientTurnId, messageId: `m-${o.prompt}`, delivery } });
  const interrupts = () => c.session.calls.filter(([at]) => at === "interruptMainTurn");
  return { ...c, sent, msg, interrupts };
}
const steerText = (x) => [{ type: "text", text: x }];
const assistantIdle = (aborted) => ({ id: `e${++ids}`, type: "assistant.idle", data: aborted ? { aborted: true } : {} });
const notices = (seen) => seen.filter(([k]) => k === "notice").map(([, p]) => p.text);

test("steer: sent with mode immediate while a prompt of the backend runs, no interrupt; its steering user.message joins the run: both settle at its end", async (t) => {
  const s = setup(t);
  const { handle, session, sent, msg, interrupts, seen } = await steerSession(t, s);
  const first = handle.prompt(steerText("one"));
  await until(() => sent.length === 1);
  session.emit(msg(sent[0], "idle"));
  const second = handle.prompt(steerText("two"), { steer: true });
  await until(() => sent.length === 2);
  assert.equal(sent[0].mode, undefined);
  assert.equal(sent[1].mode, "immediate");
  await sleep(20);
  assert.deepEqual(interrupts(), [], "a steering send interrupts nothing");
  session.emit(msg(sent[1], "steering"));
  assert.deepEqual([await state(first), await state(second)], ["pending", "pending"], "it joined the running prompt");
  session.emit(assistantIdle());
  assert.deepEqual(await Promise.all([first, second]), ["end_turn", "end_turn"]);
  assert.deepEqual(notices(seen), []);
});

test("steer: Copilot queued it instead (a turn with no more model call): the first settles at its user.message, the second at its own turn's end", async (t) => {
  const s = setup(t);
  const { handle, session, sent, msg, interrupts } = await steerSession(t, s);
  const first = handle.prompt(steerText("one"));
  await until(() => sent.length === 1);
  session.emit(msg(sent[0], "idle"));
  const second = handle.prompt(steerText("two"), { steer: true });
  await until(() => sent.length === 2);
  session.emit(msg(sent[1], "queued"));
  assert.equal(await first, "end_turn");
  assert.equal(await state(second), "pending");
  session.emit(assistantIdle());
  assert.equal(await second, "end_turn");
  assert.deepEqual(interrupts(), []);
});

test("steer with nothing of the backend running (idle, or the first prompt still waiting) is a plain send; without steer a mid-turn send still interrupts", async (t) => {
  const s = setup(t);
  const { handle, session, sent, msg, interrupts } = await steerSession(t, s);
  const alone = handle.prompt(steerText("alone"), { steer: true });
  await until(() => sent.length === 1);
  assert.equal(sent[0].mode, undefined, "the session is idle");
  const waiting = handle.prompt(steerText("next"), { steer: true });
  await until(() => sent.length === 2);
  assert.equal(sent[1].mode, undefined, "the first one has not started: nothing runs");
  session.emit(msg(sent[0], "idle"));
  // the parity rule with the option off (design 4.2, task 3.30): enqueue, then the interrupt
  const parity = handle.prompt(steerText("parity"));
  await until(() => sent.length === 3);
  assert.equal(sent[2].mode, "enqueue");
  await until(() => interrupts().length === 1);
  assert.deepEqual(interrupts()[0][1], { flushQueued: true });
  session.emit(msg(sent[1], "queued"));
  session.emit(msg(sent[2], "queued"));
  session.emit(assistantIdle());
  assert.deepEqual(await Promise.all([alone, waiting, parity]), ["end_turn", "end_turn", "end_turn"]);
});

test("steer: a send() that fails rejects only the steering prompt; the running one goes on; no notice", async (t) => {
  const s = setup(t);
  const { handle, session, sent, msg, seen } = await steerSession(t, s);
  const first = handle.prompt(steerText("one"));
  await until(() => sent.length === 1);
  session.emit(msg(sent[0], "idle"));
  session.impl.send = (o) => (sent.push(o), Promise.reject(new Error("Request session.send failed with message: refused")));
  await assert.rejects(handle.prompt(steerText("two"), { steer: true }), /refused/);
  assert.equal(await state(first), "pending");
  session.emit(assistantIdle());
  assert.equal(await first, "end_turn");
  assert.deepEqual(notices(seen), []);
});

test("steer + Stop: one still in Copilot's queue settles cancelled at the clear and is told as unread; one that joined is not", async (t) => {
  const s = setup(t);
  // still waiting in the queue when the Stop comes
  {
    const { handle, session, sent, msg, seen } = await steerSession(t, s);
    const first = handle.prompt(steerText("one"));
    await until(() => sent.length === 1);
    session.emit(msg(sent[0], "idle"));
    const second = handle.prompt(steerText("read me   later"), { steer: true });
    await until(() => sent.length === 2);
    await tick();
    session.impl.abort = () => session.emit(assistantIdle(true));
    await handle.cancel();
    assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
    await tick();
    assert.deepEqual(notices(seen), [unreadText("read me later")]);
    // hedged: that the clear takes a steering message out of Copilot's queue is not measured (backlog A1)
    assert.match(notices(seen)[0], /^Copilot may not have read your message "read me later": it was still waiting when the turn was stopped\.$/);
  }
  // it joined the turn before the Stop: Copilot read it
  {
    const { handle, session, sent, msg, seen } = await steerSession(t, s);
    const first = handle.prompt(steerText("one"));
    await until(() => sent.length === 1);
    session.emit(msg(sent[0], "idle"));
    const second = handle.prompt(steerText("two"), { steer: true });
    await until(() => sent.length === 2);
    session.emit(msg(sent[1], "steering"));
    session.impl.abort = () => session.emit(assistantIdle(true));
    await handle.cancel();
    assert.deepEqual(await Promise.all([first, second]), ["cancelled", "cancelled"]);
    await tick();
    assert.deepEqual(notices(seen), []);
  }
});

test("onUnread (review 4.7, finding 2): called before the promise resolves for any prompt that settles cancelled without Copilot taking its message; never for one it took, a failure or an end", async (t) => {
  const s = setup(t);
  const { handle, session, sent, msg, interrupts } = await steerSession(t, s);
  const told = [];
  const track = (name, promise) => promise.then((v) => [name, v, told.includes(name)]);
  const how = (name, extra = {}) => ({ ...extra, onUnread: () => told.push(name) });
  // a prompt that ran and ended
  const done = track("done", handle.prompt(steerText("done"), how("done")));
  await until(() => sent.length === 1);
  session.emit(msg(sent[0], "idle"));
  session.emit(assistantIdle());
  assert.deepEqual(await done, ["done", "end_turn", false]);
  // A runs; B, a mid-turn send of the app's queue (3.30), waits in Copilot's queue; C waits in the send chain behind
  // B's interrupt; a Stop: A was read, B was cleared, C never went out
  const a = track("A", handle.prompt(steerText("A"), how("A")));
  await until(() => sent.length === 2);
  session.emit(msg(sent[1], "idle"));
  const hold = deferred();
  session.impl.interruptMainTurn = () => hold.promise; // B's link waits on its interrupt
  const b = track("B", handle.prompt(steerText("B"), how("B")));
  await until(() => sent.length === 3);
  assert.equal(sent[2].mode, "enqueue");
  await until(() => interrupts().length === 1);
  const c = track("C", handle.prompt(steerText("C"), how("C")));
  session.impl.abort = () => session.emit(assistantIdle(true));
  const stopping = handle.cancel();
  hold.resolve({ interrupted: false });
  await stopping;
  assert.deepEqual(await Promise.all([a, b, c]), [["A", "cancelled", false], ["B", "cancelled", true], ["C", "cancelled", true]]);
  assert.equal(sent.length, 3, "C was never sent");
  // a send that fails rejects: not unread
  session.impl.send = (o) => (sent.push(o), Promise.reject(new Error("refused")));
  await assert.rejects(handle.prompt(steerText("F"), how("F")), /refused/);
  assert.deepEqual(told, ["C", "B"], "C at the Stop's start (still in the send chain), B at the clear");
});

test("unreadText: the message on one line, cut at 80 characters", () => {
  assert.equal(unreadText("a\n\n b"), 'Copilot may not have read your message "a b": it was still waiting when the turn was stopped.');
  const long = unreadText("x".repeat(200));
  assert.ok(long.includes(`"${"x".repeat(79)}…"`), long);
});

// ---- Questions of the agent (design 5.1) -----------------------------------------------------------------------

/** The handler the backend gave the SDK, and what the handle emits for questions: [kind, payload]. */
function asking(handle, session) {
  const told = [];
  handle.on("question", (c) => told.push(["question", c]));
  handle.on("questionDone", (d) => told.push(["questionDone", d]));
  const ask = (request) => session.options.interaction.onUserInputRequest(request, { sessionId: session.sessionId });
  return { told, ask };
}
const CANCELLED = { answer: "", wasFreeform: false };

test("a question: the handler is given at create, open and recreate; its card is held until start(), its answer goes back; one the card cannot take keeps it open", async (t) => {
  const s = setup(t);
  const handle = await s.backend.createSession(s.params());
  const session = s.rt.sessions.at(-1);
  const { told, ask } = asking(handle, session);
  assert.equal(typeof session.options.interaction?.onUserInputRequest, "function");
  const answer = ask({ question: "Which?", choices: ["a", "b"], allowFreeform: false, requestId: "q1" });
  await tick();
  assert.deepEqual(told, [], "nothing before start()");
  assert.equal(handle.pendingQuestions, 1);
  await handle.start();
  assert.deepEqual(told, [["question", { reqId: "q1", question: "Which?", choices: ["a", "b"], allowFreeform: false, toolCall: { toolCallId: null } }]]);
  assert.equal(handle.answerQuestion("q1", { answer: "c", wasFreeform: false }), false, "not one of the choices");
  assert.equal(handle.answerQuestion("q1", { answer: "c", wasFreeform: true }), true, "words are taken, also where the card offered none");
  assert.deepEqual(await answer, { answer: "c", wasFreeform: true });
  assert.equal(handle.pendingQuestions, 0);
  assert.equal(handle.answerQuestion("q1", { answer: "a", wasFreeform: false }), false, "answered already");
  // no requestId, or one in use: an id of its own; null cancels
  const plain = ask({ question: "Name?" });
  const twin = ask({ question: "Again?", requestId: "q1" });
  const busy = ask({ question: "And?", requestId: "q1" });
  await tick();
  const ids = told.slice(1).map(([, c]) => c.reqId);
  assert.equal(ids[1], "q1");
  assert.match(ids[0], /^question-[0-9a-f-]{36}$/);
  assert.match(ids[2], /^question-[0-9a-f-]{36}$/);
  assert.deepEqual(told[1][1], { reqId: ids[0], question: "Name?", choices: [], allowFreeform: true, toolCall: { toolCallId: null } });
  assert.equal(handle.answerQuestion(ids[0], { answer: "  ", wasFreeform: true }), false, "blank words");
  assert.equal(handle.answerQuestion(ids[0], null), true);
  assert.deepEqual(await plain, CANCELLED);
  assert.equal(handle.answerQuestion("q1", { answer: "yes", wasFreeform: true }), true);
  assert.equal(handle.answerQuestion(ids[2], { answer: "no", wasFreeform: true }), true);
  assert.deepEqual([await twin, await busy], [{ answer: "yes", wasFreeform: true }, { answer: "no", wasFreeform: true }]);
  assert.deepEqual(told.filter(([k]) => k === "questionDone"), []);
  // a resume and a recreate are given the handler too
  await handle.close();
  const reopened = await s.backend.openSession(s.params({ sessionId: "s1" }));
  assert.equal(s.rt.log.at(-1), "createSession s1");
  assert.equal(typeof s.rt.sessions.at(-1).options.interaction?.onUserInputRequest, "function", "recreate");
  await reopened.close();
  await (await s.backend.openSession(s.params({ sessionId: "stored-1" }))).close();
  assert.ok(s.rt.log.includes("resumeSession stored-1"));
  assert.equal(typeof s.rt.sessions.at(-1).options.interaction?.onUserInputRequest, "function", "resume");
});

test("a question's event names its tool call and owner for the request after it; Copilot's end of a question takes its card away", async (t) => {
  const s = setup(t);
  const { handle, session } = await created(t, s);
  const { told, ask } = asking(handle, session);
  session.emit({ id: "u1", type: "user_input.requested", data: { requestId: "q2", question: "Which?", toolCallId: "t9" }, agentId: "sub-1", ephemeral: true });
  await tick();
  const answer = ask({ question: "Which?", requestId: "q2" });
  await tick();
  assert.deepEqual(told, [["question", { reqId: "q2", question: "Which?", choices: [], allowFreeform: true, toolCall: { toolCallId: "t9", _meta: { "github.com/copilot": { agentId: "sub-1" } } } }]]);
  session.emit({ id: "u2", type: "user_input.completed", data: { requestId: "q2", answer: "from elsewhere", wasFreeform: true }, ephemeral: true });
  await tick();
  assert.deepEqual(await answer, CANCELLED, "the runtime has its answer already");
  assert.deepEqual(told.at(-1), ["questionDone", { reqId: "q2", reason: "ended" }]);
  assert.equal(handle.pendingQuestions, 0);
  assert.equal(handle.answerQuestion("q2", { answer: "late", wasFreeform: true }), false);
  // the end of a question this handle never had, and the request event after its request, change nothing
  const later = ask({ question: "Then?", requestId: "q3" });
  await tick();
  session.emit({ id: "u3", type: "user_input.requested", data: { requestId: "q3", question: "Then?", toolCallId: "t10" }, ephemeral: true });
  session.emit({ id: "u4", type: "user_input.completed", data: { requestId: "zz" }, ephemeral: true });
  await tick();
  assert.equal(handle.pendingQuestions, 1);
  assert.deepEqual(told.at(-1)[1].toolCall, { toolCallId: null });
  assert.equal(handle.answerQuestion("q3", { answer: "ok", wasFreeform: true }), true);
  assert.deepEqual(await later, { answer: "ok", wasFreeform: true });
});

test("Stop: an open question's card goes at once, before the clear; its answer, cancelled, waits for the abort; a question during the gate gets no card and the same answer", async (t) => {
  const s = setup(t);
  const { handle, session } = await created(t, s);
  const { told, ask } = asking(handle, session);
  const answer = ask({ question: "Go on?", choices: ["yes", "no"], requestId: "q4" });
  answer.then(() => s.rt.log.push("answered q4"));
  handle.on("questionDone", () => s.rt.log.push("questionDone"));
  await tick();
  const clear = deferred();
  const abort = deferred();
  session.impl.clear = () => (s.rt.log.push(`open at the clear: ${handle.pendingQuestions}`), clear.promise);
  session.impl.abort = () => abort.promise;
  const stopping = handle.cancel();
  assert.deepEqual(told.at(-1), ["questionDone", { reqId: "q4", reason: "cancelled" }]);
  assert.equal(handle.pendingQuestions, 0);
  assert.equal(handle.answerQuestion("q4", { answer: "yes", wasFreeform: false }), false, "no longer open");
  // the gate is shut until the abort: a question now gets no card, and waits with the first
  const during = ask({ question: "Now?", requestId: "q5" });
  during.then(() => s.rt.log.push("answered q5"));
  await tick();
  assert.equal(await state(answer), "pending", "not before the abort (this pins the wait, not the order of the abort call and the answer: on the wire the abort comes first either way)");
  assert.equal(await state(during), "pending");
  clear.resolve();
  await until(() => s.rt.log.includes("abort"));
  assert.deepEqual(await answer, CANCELLED, "answered while the abort's answer is still awaited");
  assert.deepEqual(await during, CANCELLED);
  const at = (l) => s.rt.log.indexOf(l);
  assert.ok(at("questionDone") < at("clear") && at("clear") < at("abort") && at("abort") < at("answered q4") && at("abort") < at("answered q5"), s.rt.log.join(", "));
  assert.ok(s.rt.log.includes("open at the clear: 0"), s.rt.log.join(", "));
  // after the abort went out, a question in the gate is answered at once
  assert.deepEqual(await ask({ question: "Still?", requestId: "q5b" }), CANCELLED);
  abort.resolve();
  await stopping;
  assert.deepEqual(told.filter(([k, c]) => k === "question" && c.reqId !== "q4"), [], "no card during the gate");
  // after the gate a question has its card again
  const after = ask({ question: "Later?", requestId: "q6" });
  await tick();
  assert.equal(told.at(-1)[1].reqId, "q6");
  assert.equal(handle.answerQuestion("q6", { answer: "fine", wasFreeform: true }), true);
  assert.deepEqual(await after, { answer: "fine", wasFreeform: true });
});

test("a Stop whose gate ends without an abort (the runtime ended) still answers the questions it took", async (t) => {
  const s = setup(t, { cancelWaitMs: 1000 });
  const { handle, session, lease } = await created(t, s);
  const { ask } = asking(handle, session);
  session.impl.send = () => new Promise(() => {});
  const p = handle.prompt([{ type: "text", text: "one" }]);
  p.catch(() => {});
  await tick();
  const answer = ask({ question: "Go on?", requestId: "q4" });
  await tick();
  const stopping = handle.cancel();
  lease.exit({ code: 3, signal: null, stderr: "" });
  await stopping;
  assert.deepEqual(await answer, CANCELLED);
  assert.equal(s.rt.log.includes("abort"), false);
});

test("close and the runtime's end answer an open question as cancelled, without a card's end; a question after them is cancelled at once", async (t) => {
  const s = setup(t);
  const a = await created(t, s);
  const one = asking(a.handle, a.session);
  const closing = one.ask({ question: "Keep?", requestId: "q7" });
  await tick();
  await a.handle.close();
  assert.deepEqual(await closing, CANCELLED);
  assert.deepEqual(await one.ask({ question: "Still?" }), CANCELLED);
  assert.equal(a.handle.answerQuestion("q7", { answer: "x", wasFreeform: true }), false);
  assert.deepEqual(one.told.map(([k]) => k), ["question"]);

  const b = await created(t, s);
  const two = asking(b.handle, b.session);
  const ending = two.ask({ question: "Keep?", requestId: "q8" });
  await tick();
  b.lease.exit({ code: 3, signal: null, stderr: "" });
  assert.deepEqual(await ending, CANCELLED);
  assert.equal(b.handle.pendingQuestions, 0);
  assert.deepEqual(await two.ask({ question: "Still?" }), CANCELLED);
  assert.deepEqual(two.told.map(([k]) => k), ["question"]);
});

test("a question held before start() that a Stop answered meanwhile is not shown", async (t) => {
  const s = setup(t);
  const handle = await s.backend.createSession(s.params());
  const session = s.rt.sessions.at(-1);
  const { told, ask } = asking(handle, session);
  const answer = ask({ question: "Early?", requestId: "q9" });
  await handle.cancel();
  assert.deepEqual(await answer, CANCELLED);
  await handle.start();
  assert.deepEqual(told, [], "no card, and no end of a card nobody saw");
});

// ---- a model switch Copilot asks to confirm (4.1) ---------------------------------------------------------------

// [run] CLI 1.0.117, model-overflow: the answer to a switch the conversation does not fit (the long window made up)
const ASKED = { status: "confirmation_required", modelId: "m-b", confirmation: { targetModelDisplayName: "M-B", currentTokens: 136000, targetLimit: 128000, longContextLimit: 1000000 } };

/** A session on m-a with its catalog whose switch to m-b without a decision asks (ASKED), as the runtime does; a
 *  "cancel" decision answers `cancelled` with the state as it is; `c.decide(p)`, when set, answers the other
 *  switches (else applied). Every switch is in the runtime's log too, in its order with the disconnect. */
async function onAsking(t, extra, models = MODELS) {
  const s = setup(t);
  s.rt.impl.listModels = async () => models;
  const c = await created(t, s, extra);
  c.s = s;
  c.session.catalog = true;
  c.live = { modelId: "m-a", contextTier: "default" };
  c.decide = null;
  c.session.impl["model.getCurrent"] = () => ({ ...c.live });
  c.session.impl["model.switchTo"] = async (p) => {
    s.rt.log.push(`switchTo ${p.modelId} ${p.compactionDecision ?? p.contextTier ?? ""}`.trim());
    if (p.modelId === "m-b" && !p.compactionDecision && p.contextTier !== "long_context") return structuredClone(ASKED);
    if (p.compactionDecision === "cancel") return { status: "cancelled", deferred: false, modelId: c.live.modelId, modelState: { ...c.live } };
    const r = c.decide ? await c.decide(p) : null;
    if (r) return r;
    c.live = { modelId: p.modelId, contextTier: p.contextTier ?? c.live.contextTier, ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}) };
    return { status: "applied", deferred: false, modelId: p.modelId, modelState: { ...c.live } };
  };
  await c.handle.setConfigOption("mode", "plan"); // reads the state
  c.ask = async () => (await c.handle.setConfigOption("model", "m-b", { confirm: true })).confirm;
  return c;
}

test("compact: Copilot asks again (a new question for the window), refuses with its words or without, or the call fails", async (t) => {
  const c = await onAsking(t);
  let q = await c.ask();
  c.decide = () => structuredClone(ASKED); // the compaction did not make it fit
  const again = await c.handle.confirmModelSwitch(q.id, "compact");
  assert.deepEqual(Object.keys(again).sort(), ["configOptions", "confirm"]);
  assert.notEqual(again.confirm.id, q.id);
  assert.deepEqual([again.confirm.modelId, again.confirm.longContextLimit], ["m-b", 1000000]);
  assert.equal(await c.handle.confirmModelSwitch(q.id, "cancel"), null, "the old question is gone");

  c.decide = () => ({ status: "cancelled", deferred: false, message: "Compaction failed: rate limited.", modelState: { ...c.live } });
  assert.deepEqual(await c.handle.confirmModelSwitch(again.confirm.id, "compact"), { refused: "Compaction failed: rate limited.", configOptions: c.handle.configOptions });
  q = await c.ask();
  c.decide = () => ({ status: "cancelled", deferred: false, modelState: { ...c.live } });
  assert.equal((await c.handle.confirmModelSwitch(q.id, "compact")).refused, "Copilot cancelled the switch to M-B.", "not 'not available': the question just passed it");
  q = await c.ask();
  c.decide = () => Promise.reject(new Error("Request session.model.switchTo failed with message: boom"));
  assert.equal((await c.handle.confirmModelSwitch(q.id, "compact")).refused, "Request session.model.switchTo failed with message: boom");
  assert.equal(c.handle.configOptions.find((o) => o.id === "model").currentValue, "m-a");
  assert.equal(c.handle.busy, false);
  assert.deepEqual(notices(c.seen), []);
});

test("compact: a prompt waits for it; a Stop ends the wait once and cancels the prompt; a question Copilot asks after it is cancelled and said", async (t) => {
  const c = await onAsking(t);
  const q = await c.ask();
  const held = deferred();
  c.decide = () => held.promise.then(() => structuredClone(ASKED));
  const answer = c.handle.confirmModelSwitch(q.id, "compact");
  await until(() => c.session.reads["model.switchTo"] === 2);
  assert.equal(c.handle.busy, true);
  const prompted = c.handle.prompt([{ type: "text", text: "later" }]);
  await sleep(20);
  assert.equal(c.s.rt.log.includes("send later"), false, "held while Copilot compacts");
  const stopping = c.handle.cancel();
  assert.deepEqual(await state(answer), { value: { stopped: true, configOptions: c.handle.configOptions } }, "at once");
  c.handle.cancel(); // a second Stop changes nothing
  await stopping;
  assert.equal(await prompted, "cancelled");
  assert.equal(c.handle.busy, true, "Copilot still compacts");
  held.resolve();
  await until(() => notices(c.seen).length === 1);
  assert.deepEqual(notices(c.seen), ["Copilot did not switch to M-B: the conversation (136k tokens) is larger than M-B's context window (128k)."]);
  await until(() => switched(c.session).length === 3);
  assert.deepEqual(switched(c.session).at(-1), { modelId: "m-b", compactionDecision: "cancel", requireAvailable: true }, "nobody sees the new question");
  assert.equal(c.handle.busy, false);
  assert.equal(c.s.rt.log.includes("send later"), false);
  await sleep(20);
  assert.equal(notices(c.seen).length, 1, "once");
});

test("long_context: a switch asked while it runs does not take main's stored tier; Copilot's refusal is one, a kept tier is applied and said", async (t) => {
  let stored = "default";
  const c = await onAsking(t, { tierOf: () => stored });
  let q = await c.ask();
  const held = deferred();
  c.decide = (p) => (p.contextTier === "long_context" ? held.promise.then(() => ({ status: "cancelled", deferred: false, message: "No long context window today.", modelState: { ...c.live } })) : null);
  stored = "long_context"; // main stores it before it asks (longContextSwitch)
  const long = c.handle.confirmModelSwitch(q.id, "long_context");
  const effort = c.handle.setConfigOption("reasoning_effort", "high");
  await until(() => c.session.reads["model.switchTo"] === 3);
  held.resolve();
  const res = await long;
  stored = "default"; // main puts it back: not applied
  assert.deepEqual(res, { refused: "No long context window today.", configOptions: res.configOptions });
  await effort;
  assert.deepEqual(switched(c.session).slice(-3), [
    { modelId: "m-b", compactionDecision: "cancel", requireAvailable: true },
    { modelId: "m-b", contextTier: "long_context", requireAvailable: true },
    { modelId: "m-a", reasoningEffort: "high", contextTier: "default", requireAvailable: true },
  ]);
  assert.equal(c.handle.liveTier, "default");

  // applied with another tier (the target has no long window after all): the model switched, so applied, with
  // `tierKept` (main puts its tier back) and the line that says which tier runs; carried to a recreate as applied
  assert.deepEqual(notices(c.seen), []);
  q = await c.ask();
  c.decide = (p) => ((c.live = { modelId: p.modelId, contextTier: "default" }), { status: "applied", deferred: false, modelId: p.modelId, modelState: { modelId: p.modelId } });
  const kept = await c.handle.confirmModelSwitch(q.id, "long_context");
  assert.deepEqual(kept, { applied: true, tierKept: true, configOptions: kept.configOptions });
  assert.equal(kept.configOptions.find((o) => o.id === "model").currentValue, "m-b");
  assert.deepEqual(notices(c.seen), ["Copilot did not set the long context window for m-b: the session runs with the default context window."]);
  assert.equal(c.handle.liveTier, "default");
});

test("a question left open is answered cancel at the close, before the disconnect; after the runtime's end nothing is sent", async (t) => {
  const c = await onAsking(t);
  await c.ask();
  await c.handle.close();
  const log = c.s.rt.log;
  assert.deepEqual(log.slice(log.indexOf("switchTo m-b cancel"), log.indexOf("switchTo m-b cancel") + 2), ["switchTo m-b cancel", `disconnect ${c.session.sessionId}`]);

  const d = await onAsking(t);
  const q = await d.ask();
  const before = d.session.reads["model.switchTo"];
  d.lease.exit();
  await tick();
  assert.equal(d.handle.modelQuestion, null, "nobody can answer it: main's waitsForUser must not count it");
  await assert.rejects(d.handle.confirmModelSwitch(q.id, "cancel"), /The session was closed|Copilot stopped/);
  assert.equal(d.session.reads["model.switchTo"], before);
});

test("a question's answer is no snapshot of a switch: a switch made right after it builds on the state that runs", async (t) => {
  const c = await onAsking(t);
  c.live = { modelId: "m-a", contextTier: "default", reasoningEffort: "high" };
  await c.handle.setConfigOption("mode", "interactive"); // reads the state
  const answer = c.session.impl["model.switchTo"];
  // a question that carries a state (the types allow one): not the state the session runs with
  c.session.impl["model.switchTo"] = async (p, o) => {
    const r = await answer(p, o);
    return r.status === "confirmation_required" ? { ...r, modelState: { modelId: "m-b", contextTier: "long_context" } } : r;
  };
  c.session.impl["model.getCurrent"] = () => sleep(30).then(() => ({ ...c.live })); // the read after it comes late
  const asking = c.handle.setConfigOption("model", "m-b", { confirm: true });
  const effort = c.handle.setConfigOption("reasoning_effort", "low"); // made when the question's answer came
  assert.ok((await asking).confirm);
  await effort;
  assert.deepEqual(switched(c.session).at(-1), { modelId: "m-a", reasoningEffort: "low", contextTier: "default", requireAvailable: true });
});

test("a compaction whose wait a Stop ended is asked again while the options are read: only its own question is cancelled, the one the window shows stays open", async (t) => {
  const c = await onAsking(t);
  const q = await c.ask();
  const held = deferred();
  c.decide = () => held.promise.then(() => structuredClone(ASKED)); // the compaction did not make it fit
  const answer = c.handle.confirmModelSwitch(q.id, "compact");
  await until(() => c.session.reads["model.switchTo"] === 2);
  await c.handle.cancel();
  assert.equal((await answer).stopped, true);
  const reading = deferred();
  c.session.impl["model.getCurrent"] = () => reading.promise.then(() => ({ ...c.live })); // the read after it waits
  held.resolve();
  await until(() => !c.handle.busy);
  const again = c.handle.modelQuestion; // Copilot's new question, nobody sees it
  assert.ok(again && again.id !== q.id);
  // the user picks the model again meanwhile: the new question cancels the old one first, then asks
  const picked = c.handle.setConfigOption("model", "m-b", { confirm: true });
  await until(() => c.session.reads["model.switchTo"] === 4);
  reading.resolve();
  const shown = (await picked).confirm;
  await until(() => notices(c.seen).length === 1);
  await sleep(20);
  assert.equal(c.handle.modelQuestion?.id, shown.id, "the window's question is open");
  assert.deepEqual(c.s.rt.log.filter((l) => l.startsWith("switchTo")).slice(-4), ["switchTo m-b default", "switchTo m-b compact", "switchTo m-b cancel", "switchTo m-b default"]);
  assert.deepEqual(await c.handle.confirmModelSwitch(shown.id, "cancel"), { cancelled: true, configOptions: c.handle.configOptions });
});

test("while Copilot compacts for a switch (also after a Stop): a model, effort or tier switch and a command are refused at once; after it they go out", async (t) => {
  const c = await onAsking(t, undefined, EFFORTS_ON_B);
  const q = await c.ask();
  const held = deferred();
  c.decide = (p) => (p.compactionDecision === "compact" ? held.promise.then(() => null) : null);
  const answer = c.handle.confirmModelSwitch(q.id, "compact");
  await until(() => c.session.reads["model.switchTo"] === 2);
  assert.equal(c.handle.compacting, true, "main's refusals read it (busyText)");
  const words = { message: "Wait until Copilot finishes compacting the conversation." };
  const refused = async () => {
    await assert.rejects(c.handle.setConfigOption("model", "m-c", { confirm: true }), words);
    await assert.rejects(c.handle.setConfigOption("reasoning_effort", "high"), words);
    assert.deepEqual(await c.handle.setContextTier("long_context"), { refused: words.message });
    await assert.rejects(c.handle.command("compact"), words);
  };
  await refused();
  await c.handle.cancel();
  assert.equal((await answer).stopped, true);
  await refused();
  assert.equal(c.session.reads["model.switchTo"], 2, "no switch waits behind the compaction");
  assert.equal(c.session.reads["commands.invoke"] ?? 0, 0, "no second compaction");
  held.resolve();
  await until(() => !c.handle.busy);
  assert.equal(c.handle.compacting, false);
  await c.handle.setConfigOption("reasoning_effort", "high");
  assert.deepEqual(switched(c.session).at(-1), { modelId: "m-b", reasoningEffort: "high", contextTier: "default", requireAvailable: true });
});

test("a steered message during a compaction for a switch waits for it as a queued one does (Copilot's own queue, task 4.7)", async (t) => {
  const c = await onAsking(t);
  const q = await c.ask();
  const held = deferred();
  c.decide = (p) => (p.compactionDecision === "compact" ? held.promise.then(() => null) : null);
  const answer = c.handle.confirmModelSwitch(q.id, "compact");
  await until(() => c.session.reads["model.switchTo"] === 2);
  const steered = c.handle.prompt([{ type: "text", text: "steer" }], { steer: true });
  steered.catch(() => {});
  await sleep(30);
  assert.equal(c.s.rt.log.includes("send steer"), false, "held while Copilot compacts");
  held.resolve();
  assert.equal((await answer).applied, true);
  await until(() => c.s.rt.log.includes("send steer"));
  assert.ok(c.s.rt.log.indexOf("switchTo m-b compact") < c.s.rt.log.indexOf("send steer"));
});

test("a long context switch Copilot applied with another tier: the handle learns the tier it kept, so a switch after it names that one (no stored tier from main)", async (t) => {
  const c = await onAsking(t, undefined, EFFORTS_ON_B);
  const q = await c.ask();
  c.decide = (p) => ((c.live = { modelId: p.modelId, contextTier: "default" }), { status: "applied", deferred: false, modelId: p.modelId, modelState: { modelId: p.modelId } });
  assert.equal((await c.handle.confirmModelSwitch(q.id, "long_context")).tierKept, true);
  c.decide = null;
  await new Promise((r) => setImmediate(r)); // the long window's mark (#tierAsked) is gone a macrotask later
  await c.handle.setConfigOption("reasoning_effort", "high");
  assert.deepEqual(switched(c.session).at(-1), { modelId: "m-b", reasoningEffort: "high", contextTier: "default", requireAvailable: true });
});

test("an applied answer is carried to a recreate as a select the app set: the model of a compacted switch, of a long context window", async (t) => {
  for (const decision of ["compact", "long_context"]) {
    const c = await onAsking(t);
    const q = await c.ask();
    assert.equal((await c.handle.confirmModelSwitch(q.id, decision)).applied, true, decision);
    await c.handle.close(); // before the first turn: the next open creates the session again, with what was set
    const handle = await c.s.backend.openSession(c.s.params({ sessionId: c.session.sessionId }));
    await handle.start();
    assert.deepEqual(switched(c.s.rt.sessions.at(-1)).map((p) => p.modelId), ["m-b"], decision);
    await handle.close();
  }
});

// ---- Plan-mode exit requests (design 5.2) ----------------------------------------------------------------------

/** The exit-plan-mode handler the backend gave the SDK, and what the handle emits for plan exits: [kind, payload]. */
function planning(handle, session) {
  const told = [];
  handle.on("planExit", (c) => told.push(["planExit", c]));
  handle.on("planExitDone", (d) => told.push(["planExitDone", d]));
  const exit = (request) => session.options.interaction.onExitPlanModeRequest(request, { sessionId: session.sessionId });
  return { told, exit };
}
const PLAN = { summary: "- Make hello.txt", planContent: "# Plan\n\n1. Make it.", actions: ["autopilot", "interactive", "exit_only"], recommendedAction: "interactive" };
const KEPT = { approved: false };

test("a plan exit: the handler is given at create, open and recreate; its card is held until start(), its decision goes back; one the card cannot take keeps it open", async (t) => {
  const s = setup(t);
  const handle = await s.backend.createSession(s.params());
  const session = s.rt.sessions.at(-1);
  const { told, exit } = planning(handle, session);
  assert.equal(typeof session.options.interaction?.onExitPlanModeRequest, "function");
  assert.equal(typeof session.options.interaction?.onUserInputRequest, "function", "next to the questions' handler");
  const decision = exit({ ...PLAN, requestId: "p1" });
  await tick();
  assert.deepEqual(told, [], "nothing before start()");
  assert.equal(handle.pendingPlanExits, 1);
  assert.equal(handle.pendingQuestions, 0, "not a question");
  await handle.start();
  assert.deepEqual(told, [["planExit", { reqId: "p1", ...PLAN, toolCall: { toolCallId: null } }]]);
  assert.equal(handle.answerPlanExit("p1", { approved: true, selectedAction: "autopilot_fleet" }), false, "not offered");
  assert.equal(handle.answerPlanExit("p1", { approved: true }), false, "an approval picks an action");
  assert.equal(handle.answerPlanExit("p1", "yes"), false);
  assert.equal(handle.answerQuestion("p1", { answer: "x", wasFreeform: true }), false, "a plan exit is not a question");
  assert.equal(handle.pendingPlanExits, 1);
  assert.equal(handle.answerPlanExit("p1", { approved: true, selectedAction: "interactive" }), true);
  assert.deepEqual(await decision, { approved: true, selectedAction: "interactive" });
  assert.equal(handle.pendingPlanExits, 0);
  assert.equal(handle.answerPlanExit("p1", { approved: false }), false, "decided already");
  // no requestId, or one in use: an id of its own; words keep the plan; null cancels
  const plain = exit({ summary: "S", actions: ["interactive"], recommendedAction: "interactive" });
  const twin = exit({ ...PLAN, requestId: "p2" });
  const busy = exit({ ...PLAN, requestId: "p2" });
  await tick();
  const ids = told.slice(1).map(([, c]) => c.reqId);
  assert.equal(ids[1], "p2");
  assert.match(ids[0], /^plan-exit-[0-9a-f-]{36}$/);
  assert.match(ids[2], /^plan-exit-[0-9a-f-]{36}$/);
  assert.equal(handle.answerPlanExit(ids[0], null), true);
  assert.deepEqual(await plain, KEPT);
  assert.equal(handle.answerPlanExit("p2", { approved: false, feedback: "  Add a test step. " }), true);
  assert.equal(handle.answerPlanExit(ids[2], { approved: false, feedback: "   " }), true);
  assert.deepEqual([await twin, await busy], [{ approved: false, feedback: "Add a test step." }, KEPT]);
  assert.deepEqual(told.filter(([k]) => k === "planExitDone"), []);
  // a question's answer cannot settle a plan exit, nor a plan exit's a question
  const asked = session.options.interaction.onUserInputRequest({ question: "Q?", requestId: "q1" }, { sessionId: session.sessionId });
  await tick();
  assert.deepEqual([handle.pendingQuestions, handle.pendingPlanExits], [1, 0], "a question is not a plan exit");
  assert.equal(handle.answerPlanExit("q1", { approved: false }), false);
  assert.equal(handle.answerQuestion("q1", { answer: "a", wasFreeform: true }), true);
  assert.deepEqual(await asked, { answer: "a", wasFreeform: true });
  // a resume and a recreate are given the handler too
  await handle.close();
  const reopened = await s.backend.openSession(s.params({ sessionId: "s1" }));
  assert.equal(s.rt.log.at(-1), "createSession s1");
  assert.equal(typeof s.rt.sessions.at(-1).options.interaction?.onExitPlanModeRequest, "function", "recreate");
  await reopened.close();
  await (await s.backend.openSession(s.params({ sessionId: "stored-1" }))).close();
  assert.ok(s.rt.log.includes("resumeSession stored-1"));
  assert.equal(typeof s.rt.sessions.at(-1).options.interaction?.onExitPlanModeRequest, "function", "resume");
});

test("a plan exit's event names its tool call and owner for the request after it; Copilot's end takes the card away; an approval reads the config options again", async (t) => {
  const s = setup(t);
  const { handle, session } = await created(t, s);
  const { told, exit } = planning(handle, session);
  session.emit({ id: "x1", type: "exit_plan_mode.requested", data: { requestId: "p3", ...PLAN, toolCallId: "t9" }, agentId: "sub-1", ephemeral: true });
  await tick();
  const decision = exit({ ...PLAN, requestId: "p3" });
  await tick();
  assert.deepEqual(told, [["planExit", { reqId: "p3", ...PLAN, toolCall: { toolCallId: "t9", _meta: { "github.com/copilot": { agentId: "sub-1" } } } }]]);
  // a question's events do not touch a plan exit of the same id
  session.emit({ id: "x2", type: "user_input.completed", data: { requestId: "p3" }, ephemeral: true });
  await tick();
  assert.equal(handle.pendingPlanExits, 1);
  const reads = session.reads["mode.get"] ?? 0;
  session.emit({ id: "x3", type: "exit_plan_mode.completed", data: { requestId: "p3", approved: true, selectedAction: "interactive" }, ephemeral: true });
  await tick();
  assert.deepEqual(await decision, KEPT, "the runtime has its decision already");
  assert.deepEqual(told.at(-1), ["planExitDone", { reqId: "p3", reason: "ended" }]);
  assert.equal(handle.pendingPlanExits, 0);
  assert.equal(handle.answerPlanExit("p3", { approved: true, selectedAction: "interactive" }), false);
  await until(() => (session.reads["mode.get"] ?? 0) > reads);
  // a plan kept, and a sub-agent's approval, change no mode: no read
  const after = session.reads["mode.get"];
  session.emit({ id: "x4", type: "exit_plan_mode.completed", data: { requestId: "zz", approved: false }, ephemeral: true });
  session.emit({ id: "x5", type: "exit_plan_mode.completed", agentId: "sub-1", data: { requestId: "zy", approved: true }, ephemeral: true });
  await sleep(50);
  assert.equal(session.reads["mode.get"], after);
  // the request's event after its request changes nothing
  const later = exit({ ...PLAN, requestId: "p4" });
  await tick();
  session.emit({ id: "x6", type: "exit_plan_mode.requested", data: { requestId: "p4", ...PLAN, toolCallId: "t10" }, ephemeral: true });
  await tick();
  assert.deepEqual(told.at(-1)[1].toolCall, { toolCallId: null });
  assert.equal(handle.answerPlanExit("p4", { approved: true, selectedAction: "exit_only" }), true);
  assert.deepEqual(await later, { approved: true, selectedAction: "exit_only" });
});

test("Stop: open plan exits and questions go at once, before the clear, each with its own end; their answers, cancelled, wait for the abort; a plan exit during the gate gets no card", async (t) => {
  const s = setup(t);
  const { handle, session } = await created(t, s);
  const { told, exit } = planning(handle, session);
  handle.on("questionDone", (d) => told.push(["questionDone", d]));
  const decision = exit({ ...PLAN, requestId: "p5" });
  decision.then(() => s.rt.log.push("answered p5"));
  const asked = session.options.interaction.onUserInputRequest({ question: "Q?", requestId: "q5" }, { sessionId: session.sessionId });
  await tick();
  const clear = deferred();
  const abort = deferred();
  session.impl.clear = () => (s.rt.log.push(`open at the clear: ${handle.pendingPlanExits + handle.pendingQuestions}`), clear.promise);
  session.impl.abort = () => abort.promise;
  const stopping = handle.cancel();
  assert.deepEqual(told.slice(-2), [["planExitDone", { reqId: "p5", reason: "cancelled" }], ["questionDone", { reqId: "q5", reason: "cancelled" }]]);
  assert.equal(handle.pendingPlanExits, 0);
  assert.equal(handle.answerPlanExit("p5", { approved: true, selectedAction: "interactive" }), false, "no longer open");
  const during = exit({ ...PLAN, requestId: "p6" });
  await tick();
  assert.equal(await state(decision), "pending", "not before the abort");
  assert.equal(await state(during), "pending");
  clear.resolve();
  await until(() => s.rt.log.includes("abort"));
  assert.deepEqual(await decision, KEPT);
  assert.deepEqual(await during, KEPT);
  assert.deepEqual(await asked, { answer: "", wasFreeform: false }, "the question its own cancel answer");
  const at = (l) => s.rt.log.indexOf(l);
  assert.ok(at("clear") < at("abort") && at("abort") < at("answered p5"), s.rt.log.join(", "));
  assert.ok(s.rt.log.includes("open at the clear: 0"), s.rt.log.join(", "));
  assert.deepEqual(await exit({ ...PLAN, requestId: "p6b" }), KEPT, "after the abort went out: at once");
  abort.resolve();
  await stopping;
  assert.deepEqual(told.filter(([k, c]) => k === "planExit" && c.reqId !== "p5"), [], "no card during the gate");
  const after = exit({ ...PLAN, requestId: "p7" });
  await tick();
  assert.equal(told.at(-1)[1].reqId, "p7");
  assert.equal(handle.answerPlanExit("p7", { approved: true, selectedAction: "autopilot" }), true);
  assert.deepEqual(await after, { approved: true, selectedAction: "autopilot" });
});

test("close and the runtime's end keep the plan of an open plan exit, without a card's end; a plan exit after them is answered at once", async (t) => {
  const s = setup(t);
  const a = await created(t, s);
  const one = planning(a.handle, a.session);
  const closing = one.exit({ ...PLAN, requestId: "p8" });
  await tick();
  await a.handle.close();
  assert.deepEqual(await closing, KEPT);
  assert.deepEqual(await one.exit(PLAN), KEPT);
  assert.equal(a.handle.answerPlanExit("p8", { approved: true, selectedAction: "interactive" }), false);
  assert.deepEqual(one.told.map(([k]) => k), ["planExit"]);

  const b = await created(t, s);
  const two = planning(b.handle, b.session);
  const ending = two.exit({ ...PLAN, requestId: "p9" });
  await tick();
  b.lease.exit({ code: 3, signal: null, stderr: "" });
  assert.deepEqual(await ending, KEPT);
  assert.equal(b.handle.pendingPlanExits, 0);
  assert.deepEqual(await two.exit(PLAN), KEPT);
  assert.deepEqual(two.told.map(([k]) => k), ["planExit"]);
});

test("a plan exit held before start() that a Stop answered meanwhile is not shown", async (t) => {
  const s = setup(t);
  const handle = await s.backend.createSession(s.params());
  const session = s.rt.sessions.at(-1);
  const { told, exit } = planning(handle, session);
  const decision = exit({ ...PLAN, requestId: "p10" });
  await handle.cancel();
  assert.deepEqual(await decision, KEPT);
  await handle.start();
  assert.deepEqual(told, [], "no card, and no end of a card nobody saw");
});

test("a request that came while the events were held takes the tool call and owner of its held .requested event; one shown before its event keeps none", async (t) => {
  const s = setup(t);
  const handle = await s.backend.createSession(s.params());
  const session = s.rt.sessions.at(-1);
  const { told, exit } = planning(handle, session);
  handle.on("question", (c) => told.push(["question", c]));
  const owner = { _meta: { "github.com/copilot": { agentId: "sub-1" } } };
  // before start(): the events are held, the requests come after them
  session.emit({ id: "h1", type: "exit_plan_mode.requested", data: { requestId: "p11", ...PLAN, toolCallId: "t11" }, agentId: "sub-1", ephemeral: true });
  session.emit({ id: "h2", type: "user_input.requested", data: { requestId: "q11", question: "Q?", toolCallId: "t12" }, agentId: "sub-1", ephemeral: true });
  const decision = exit({ ...PLAN, requestId: "p11" });
  const asked = session.options.interaction.onUserInputRequest({ question: "Q?", requestId: "q11" }, { sessionId: session.sessionId });
  // a request before its event, both held: the card goes first, without them
  const early = exit({ ...PLAN, requestId: "p12" });
  session.emit({ id: "h3", type: "exit_plan_mode.requested", data: { requestId: "p12", ...PLAN, toolCallId: "t13" }, ephemeral: true });
  await tick();
  assert.deepEqual(told, [], "nothing before start()");
  await handle.start();
  assert.deepEqual(told.map(([k, c]) => [k, c.reqId, c.toolCall]), [
    ["planExit", "p11", { toolCallId: "t11", ...owner }],
    ["question", "q11", { toolCallId: "t12", ...owner }],
    ["planExit", "p12", { toolCallId: null }],
  ]);
  assert.equal(handle.answerPlanExit("p11", { approved: false }), true);
  assert.equal(handle.answerQuestion("q11", { answer: "a", wasFreeform: true }), true);
  assert.equal(handle.answerPlanExit("p12", { approved: false }), true);
  await Promise.all([decision, asked, early]);
});

test("a held .requested event of the other kind does not touch a held card of the same id", async (t) => {
  const s = setup(t);
  const handle = await s.backend.createSession(s.params());
  const session = s.rt.sessions.at(-1);
  const { told, exit } = planning(handle, session);
  session.emit({ id: "k1", type: "user_input.requested", data: { requestId: "same", question: "Q?", toolCallId: "tq" }, ephemeral: true });
  const decision = exit({ ...PLAN, requestId: "same" });
  await tick();
  await handle.start();
  assert.deepEqual(told[0][1].toolCall, { toolCallId: null });
  assert.equal(handle.answerPlanExit("same", null), true);
  assert.deepEqual(await decision, KEPT);
});

// ---- permission requests before the open answers (docs/superpowers/specs/2026-12-07-early-permission-requests-design.md)

// What the SDK does with a permission.requested event (session.js _dispatchEvent): the onRequest handler first, then
// onEvent, in one synchronous dispatch. Returns the handler's answer (the SDK sends one other than no-result by RPC).
function ask(session, requestId, permissionRequest) {
  const answer = session.options.permissions.onRequest(permissionRequest, { sessionId: session.sessionId });
  session.emit({ id: `p-${requestId}`, type: "permission.requested", data: { requestId, permissionRequest } });
  return answer;
}
const REFUSED_OTHER = "Copilot asked to start the extension user:other before the session was open. The app refused, because it cannot ask you until the session is open.";
const REFUSED_SHELL = "Copilot asked for permission (ls) before the session was open. The app refused, because it cannot ask you until the session is open.";

test("a permission request before the create answers is refused: a notice, no card, none for the relay's own extension; one after the open gets a card", async (t) => {
  const s = setup(t);
  const answers = [];
  s.rt.impl.create = (session) => {
    answers.push(ask(session, "r-ext", { kind: "extension-launch", extensionName: "user:other" }));
    answers.push(ask(session, "r-relay", { kind: "extension-launch", extensionName: "user:copilot-relay" }));
    answers.push(ask(session, "r-shell", { kind: "shell", toolCallId: "c1", fullCommandText: "ls", commands: [{ identifier: "ls" }] }));
    // a hook answered it: the SDK does not call the handler
    session.emit({ id: "p-hook", type: "permission.requested", data: { requestId: "r-hook", resolvedByHook: true, permissionRequest: { kind: "shell", toolCallId: "c2", fullCommandText: "pwd" } } });
    return session;
  };
  const { handle, session, seen } = await created(t, s);
  assert.deepEqual(answers, [{ kind: "reject" }, { kind: "reject" }, { kind: "reject" }]);
  assert.deepEqual(seen.filter(([k]) => k === "permission"), []);
  assert.deepEqual(seen.filter(([k]) => k === "notice").map(([, n]) => n.text), [REFUSED_OTHER, REFUSED_SHELL]);
  assert.equal(handle.pendingPermissions, 0);
  assert.deepEqual(ask(session, "r-late", { kind: "shell", toolCallId: "c3", fullCommandText: "ls", commands: [{ identifier: "ls" }] }), { kind: "no-result" });
  await tick();
  assert.deepEqual(seen.filter(([k]) => k === "permission").map(([, p]) => p.reqId), ["r-late"]);
});

test("a permission request before a resume or a recreate answers is refused too: the open goes on, a notice, no card; one after the open but before start() still gets a card", async (t) => {
  const s = setup(t);
  const turnless = await created(t, s);
  await turnless.handle.close();
  const answers = [];
  const early = (session) => (answers.push(ask(session, `r-${session.sessionId}`, { kind: "extension-launch", extensionName: "user:other" })), session);
  s.rt.impl.resume = early;
  s.rt.impl.create = early;
  for (const sessionId of ["old", turnless.handle.sessionId]) {
    const handle = await s.backend.openSession(s.params({ sessionId }));
    const seen = record(handle);
    const mid = ask(s.rt.sessions.at(-1), `r-mid-${sessionId}`, { kind: "shell", toolCallId: "c1", fullCommandText: "ls", commands: [{ identifier: "ls" }] });
    assert.deepEqual(mid, { kind: "no-result" }, sessionId);
    await handle.start();
    await tick(); // a resume plays the held events after start() resolved
    assert.deepEqual(seen.filter(([k]) => k === "permission").map(([, p]) => p.reqId), [`r-mid-${sessionId}`], sessionId);
    assert.deepEqual(seen.filter(([k]) => k === "notice").map(([, n]) => n.text), [REFUSED_OTHER], sessionId);
    await handle.close();
  }
  assert.deepEqual(answers, [{ kind: "reject" }, { kind: "reject" }]);
  assert.ok(s.rt.log.includes("resumeSession old"), "the first open is a resume");
  assert.ok(s.rt.log.includes(`createSession ${turnless.handle.sessionId}`), "the second open is a recreate");
});
