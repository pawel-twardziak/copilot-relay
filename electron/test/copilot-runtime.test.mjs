import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { shellLine } from "../copilot-command.mjs";
import { createCopilotRuntime } from "../copilot-runtime.mjs";

const ARGS = ["--headless", "--no-auto-update", "--port", "0"];
const tick = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// auth: what client.getAuthStatus() answers (a function; it may throw or never resolve); startError: the message
// client.start() throws
// ping: what client.ping() does (the check of a leased process after an account call's deadline)
// lateTimers: clearTimeout does not stop a timer (one that was due already when it was cleared)
function harness({ platform = "linux", killExits = true, startFails = false, auth = () => ({ isAuthenticated: true }), startError = null, ping = async () => ({}), startWait = null, lateTimers = false } = {}) {
  let clock = 0;
  let timerId = 0;
  const timers = new Map();
  const h = { children: [], spawns: [], kills: [], forTcp: [], clients: [], tokens: 0, authCalls: 0, pings: 0 };
  h.pendingTimers = () => timers.size;
  const setTimeout_ = (fn, ms) => {
    const id = ++timerId;
    timers.set(id, { at: clock + ms, fn });
    return { id, unref() {} };
  };
  const clearTimeout_ = (t) => { if (t && !lateTimers) timers.delete(t.id); };
  h.advance = async (ms) => {
    const target = clock + ms;
    for (;;) {
      await tick(3);
      const due = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock = Math.max(clock, due[1].at);
      due[1].fn();
    }
    clock = target;
    await tick(3);
  };
  const spawn = (line, opts) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), pid: 1000 + h.children.length, exitCode: null, signalCode: null,
    });
    h.children.push(child);
    h.spawns.push({ line, opts });
    return child;
  };
  h.exit = (child, code = 0) => { child.exitCode = code; child.emit("exit", code, null); };
  const killTree = (child, signal, sync) => {
    h.kills.push({ child, signal, ...(sync ? { sync } : {}) });
    if (killExits && (signal === "SIGTERM" || signal === undefined)) queueMicrotask(() => h.exit(child, null));
  };
  const sdk = {
    RuntimeConnection: { forTcp: (host, port, opts) => { h.forTcp.push({ host, port, opts }); return { host, port }; } },
    CopilotClient: class {
      constructor(options) {
        this.options = options; this.started = false; this.stopped = 0;
        this.rpc = { account: { getQuota: async () => ({ quotaSnapshots: {} }) } };
        h.clients.push(this);
      }
      async start() { if (startFails) await new Promise(() => {}); if (startWait) await startWait(); if (startError) throw new Error(startError); this.started = true; }
      async getAuthStatus() { h.authCalls++; return auth(); }
      async ping() { h.pings++; return ping(); }
      async stop() { this.stopped++; }
    },
  };
  h.rt = createCopilotRuntime({
    spawn, loadSdk: async () => sdk, killTree, platform, homedir: () => "/home/x",
    randomUUID: () => `tok-${++h.tokens}`, now: () => clock, setTimeout: setTimeout_, clearTimeout: clearTimeout_,
  });
  h.port = async (child, text = "CLI server listening on port 41529\n") => { child.stdout.write(text); await tick(); };
  return h;
}

test("spawns the shell line", async () => {
  const h = harness();
  const p = h.rt.withClient({ command: '"/opt/my copilot" --flag' }, async () => 1);
  await tick();
  const { line, opts } = h.spawns[0];
  assert.equal(line, shellLine('"/opt/my copilot" --flag', ARGS));
  assert.equal(opts.shell, true);
  assert.equal(opts.cwd, "/home/x");
  assert.equal(opts.env.COPILOT_CONNECTION_TOKEN, "tok-1");
  assert.equal(opts.env.COPILOT_RELAY_MANAGED, "1"); // the extension stays out of the app's Copilot (copilotEnv)
  assert.equal(opts.detached, true);
  assert.equal(opts.windowsHide, true);
  await h.port(h.children[0]);
  assert.equal(await p, 1);
});

test("connects to the printed port with the token", async () => {
  const h = harness();
  let got;
  const p = h.rt.withClient({ command: "copilot" }, async (c) => { got = c; });
  await tick();
  await h.port(h.children[0]);
  await p;
  assert.deepEqual(h.forTcp, [{ host: "127.0.0.1", port: 41529, opts: { connectionToken: "tok-1" } }]);
  assert.equal(h.clients[0].options.mode, "coding-agent");
  assert.deepEqual(h.clients[0].options.runtime, { host: "127.0.0.1", port: 41529 });
  assert.equal(got, h.clients[0]);
  assert.equal(h.clients[0].started, true);
});

test("finds a split port line after other output", async () => {
  const h = harness();
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0], "warning: x\nCLI server listen");
  assert.equal(h.forTcp.length, 0);
  await h.port(h.children[0], "ing on port 7\n");
  await p;
  assert.equal(h.forTcp[0].port, 7);
});

test("shares one start between concurrent calls", async () => {
  const h = harness();
  let ran = 0;
  const a = h.rt.withClient({ command: "copilot" }, async () => { ran++; });
  const b = h.rt.withClient({ command: "copilot" }, async () => { ran++; });
  await tick();
  await h.port(h.children[0]);
  await Promise.all([a, b]);
  assert.equal(h.spawns.length, 1);
  assert.equal(ran, 2);
});

test("a deadline without the port line fails and kills", async () => {
  const h = harness();
  const caught = h.rt.withClient({ command: "copilot" }, async () => {}).catch((e) => e);
  await tick();
  await h.advance(20_000);
  const e = await caught;
  assert.match(e.message, /Could not start ".*": .*port/);
  assert.ok(h.kills.some((k) => k.child === h.children[0]));
});

test("exit before the port line fails with the stderr tail", async () => {
  const h = harness();
  const caught = h.rt.withClient({ command: "copilot" }, async () => {}).catch((e) => e);
  await tick();
  h.children[0].stderr.write("not logged in");
  await tick();
  h.exit(h.children[0], 1);
  const e = await caught;
  assert.match(e.message, /Could not start "copilot": /);
  assert.match(e.message, /\nnot logged in$/);
});

test("a client that does not start in 10 s fails", async () => {
  const h = harness({ startFails: true });
  const caught = h.rt.withClient({ command: "copilot" }, async () => {}).catch((e) => e);
  await tick();
  await h.port(h.children[0]);
  await h.advance(10_000);
  const e = await caught;
  assert.match(e.message, /Could not start "copilot": /);
  assert.ok(h.kills.some((k) => k.child === h.children[0]));
});

test("holds a failure for 60 s", async () => {
  const h = harness();
  const first = h.rt.withClient({ command: "copilot" }, async () => {}).catch((e) => e);
  await tick();
  h.exit(h.children[0], 1);
  await first;
  await h.advance(59_999);
  await assert.rejects(h.rt.withClient({ command: "copilot" }, async () => {}), /Could not start/);
  assert.equal(h.spawns.length, 1);
  await h.advance(1);
  h.rt.withClient({ command: "copilot" }, async () => {}).catch(() => {});
  await tick();
  assert.equal(h.spawns.length, 2);
});

test("a died process is replaced on the next call", async () => {
  const h = harness();
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await p;
  assert.equal(h.rt.size(), 1);
  h.exit(h.children[0], 0);
  await tick();
  assert.equal(h.rt.size(), 0);
  const q = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  assert.equal(h.spawns.length, 2);
  await h.port(h.children[1]);
  await q;
});

test("stops after 5 min idle, not during a call", async () => {
  const h = harness();
  let release;
  const p = h.rt.withClient({ command: "copilot" }, () => new Promise((r) => { release = r; }));
  await tick();
  await h.port(h.children[0]);
  await h.advance(300_000);
  assert.equal(h.kills.length, 0);
  release();
  await p;
  await h.advance(299_999);
  assert.equal(h.kills.length, 0);
  await h.advance(1);
  assert.equal(h.clients[0].stopped, 1);
  // SIGTERM, then the sweep of the process group once the leader has exited
  assert.deepEqual(h.kills.map((k) => k.signal), ["SIGTERM", "SIGKILL"]);
  assert.equal(h.rt.size(), 0);
});

test("a call past its deadline stops the CLI and the next call spawns a new one", async () => {
  const h = harness();
  const p = h.rt.withClient({ command: "copilot", deadlineMs: 10_000 }, () => new Promise(() => {})).catch((e) => e);
  await tick();
  await h.port(h.children[0]);
  assert.equal(h.rt.size(), 1);
  await h.advance(10_000);
  const err = await p;
  assert.match(err.message, /did not answer in 10 s/);
  assert.ok(h.kills.some((k) => k.child === h.children[0]));
  await h.advance(1);
  assert.equal(h.rt.size(), 0);
  const q = h.rt.withClient({ command: "copilot" }, async () => 7);
  await tick();
  assert.equal(h.spawns.length, 2);
  await h.port(h.children[1]);
  assert.equal(await q, 7);
});

test("POSIX: SIGKILL after the grace", async () => {
  const h = harness({ killExits: false });
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await p;
  await h.advance(300_000);
  assert.deepEqual(h.kills.map((k) => k.signal), ["SIGTERM"]);
  await h.advance(2_999);
  assert.deepEqual(h.kills.map((k) => k.signal), ["SIGTERM"]);
  await h.advance(1);
  assert.deepEqual(h.kills.map((k) => k.signal), ["SIGTERM", "SIGKILL"]);
});

test("Windows: one killTree without a signal", async () => {
  const h = harness({ platform: "win32" });
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  assert.equal(h.spawns[0].opts.detached, false);
  await h.port(h.children[0]);
  await p;
  await h.advance(300_000);
  await h.advance(10_000);
  assert.deepEqual(h.kills.map((k) => k.signal), [undefined]);
});

test("two commands get two processes", async () => {
  const h = harness();
  const a = h.rt.withClient({ command: "a" }, async () => {});
  const b = h.rt.withClient({ command: "b" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await h.port(h.children[1]);
  await Promise.all([a, b]);
  assert.equal(h.spawns.length, 2);
  assert.equal(h.rt.size(), 2);
});

test("stopAll kills a start in progress", async () => {
  const h = harness();
  const caught = h.rt.withClient({ command: "copilot" }, async () => {}).catch((e) => e);
  await tick();
  await h.rt.stopAll();
  assert.ok(h.kills.some((k) => k.child === h.children[0]));
  assert.ok((await caught) instanceof Error);
  assert.equal(h.rt.size(), 0);
});

test("a call during stopAll is refused and spawns nothing", async () => {
  const h = harness({ killExits: false });
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await p;
  const stopping = h.rt.stopAll();
  await assert.rejects(h.rt.withClient({ command: "other" }, async () => {}), /Copilot is stopping/);
  assert.equal(h.spawns.length, 1);
  await h.advance(3_500);
  await stopping;
  assert.equal(h.rt.size(), 0);
  assert.equal(h.spawns.length, 1);
});

test("a call after stopAll resolved starts a fresh process", async () => {
  const h = harness();
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await p;
  await h.rt.stopAll();
  const q = h.rt.withClient({ command: "copilot" }, async () => 5);
  await tick();
  assert.equal(h.spawns.length, 2);
  await h.port(h.children[1]);
  assert.equal(await q, 5);
});

test("stopAll resolves even if a process never exits", async () => {
  const h = harness({ killExits: false });
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await p;
  let done = false;
  h.rt.stopAll().then(() => { done = true; });
  await h.advance(3_499);
  assert.equal(done, false);
  await h.advance(1);
  assert.equal(done, true);
});

// The broker exits after a bounded wait for stopAll(); what is still alive then is killed synchronously (W6)
test("killAllSync kills, and waits for, the trees a stopAll has not finished with", async () => {
  const h = harness({ killExits: false });
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await p;
  h.rt.stopAll();
  h.rt.killAllSync();
  assert.deepEqual(h.kills.map((k) => [k.child === h.children[0], k.signal, k.sync === true]), [[true, "SIGTERM", false], [true, "SIGKILL", true]]);
});

test("killAllSync still kills a tree whose stopAll gave up on it (the 3.5 s cap came first)", async () => {
  const h = harness({ killExits: false });
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await p;
  let done = false;
  h.rt.stopAll().then(() => (done = true));
  await h.advance(3_500);
  assert.equal(done, true, "stopAll gave up on the process");
  h.rt.killAllSync();
  assert.equal(h.kills.filter((k) => k.child === h.children[0] && k.sync).length, 1);
  h.exit(h.children[0], null);
  await tick();
  h.rt.killAllSync();
  assert.equal(h.kills.filter((k) => k.sync).length, 1, "not after it exited");
});

test("killAllSync kills a process nobody stops, and leaves one that exited alone", async () => {
  const h = harness();
  const p = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await p;
  h.rt.killAllSync();
  assert.deepEqual(h.kills.map((k) => [k.signal, k.sync === true]), [["SIGKILL", true]]);
  h.exit(h.children[0], 0); // POSIX: the exit sweeps the group itself (not synchronously)
  h.rt.killAllSync();
  assert.equal(h.kills.filter((k) => k.sync).length, 1);
});
// --- leases (sessions hold the process)

/** A started runtime with one lease on "copilot". */
async function leased(h, command = "copilot") {
  const p = h.rt.acquire(command);
  p.catch(() => {}); // a test that expects a failure reads it from the returned promise
  await tick();
  await h.port(h.children.at(-1));
  return p;
}

test("a leased process is not stopped when idle; after the release the idle rule applies again", async () => {
  const h = harness();
  const lease = await leased(h);
  assert.equal(lease.client, h.clients[0]);
  await h.advance(900_000);
  assert.equal(h.kills.length, 0);
  assert.equal(h.rt.size(), 1);
  lease.release();
  await h.advance(299_999);
  assert.equal(h.kills.length, 0);
  await h.advance(1);
  assert.equal(h.clients[0].stopped, 1);
  assert.equal(h.rt.size(), 0);
});

test("two leases share one process; it stays while one of them is held", async () => {
  const h = harness();
  const a = await leased(h);
  const b = await h.rt.acquire("copilot");
  assert.equal(h.spawns.length, 1);
  assert.equal(a.client, b.client);
  a.release();
  a.release(); // twice is harmless
  await h.advance(900_000);
  assert.equal(h.kills.length, 0);
  b.release();
  await h.advance(300_000);
  assert.equal(h.rt.size(), 0);
});

test("the end of the process reaches every lease with code, signal and the stderr tail, once", async () => {
  const h = harness();
  const a = await leased(h);
  const b = await h.rt.acquire("copilot");
  const c = await h.rt.acquire("copilot");
  const heard = [];
  a.onExit((e) => heard.push(["a", e]));
  a.onExit((e) => heard.push(["a2", e]));
  b.onExit((e) => heard.push(["b", e]));
  const remove = c.onExit((e) => heard.push(["c", e]));
  remove();
  h.children[0].stderr.write("fatal: out of memory\n");
  await tick();
  h.children[0].exitCode = 3;
  h.children[0].emit("exit", 3, null);
  await tick();
  assert.deepEqual(heard.map(([who]) => who), ["a", "a2", "b"]);
  assert.deepEqual(heard[0][1], { code: 3, signal: null, stderr: "fatal: out of memory\n" });
  assert.equal(h.rt.size(), 0);
  // nothing more after the end: a release, a second exit event
  a.release();
  h.children[0].emit("exit", 3, null);
  await tick();
  assert.equal(heard.length, 3);
});

test("a signal that ended the process is reported", async () => {
  const h = harness();
  const lease = await leased(h);
  let end = null;
  lease.onExit((e) => { end = e; });
  h.children[0].signalCode = "SIGKILL";
  h.children[0].emit("exit", null, "SIGKILL");
  await tick();
  assert.deepEqual(end, { code: null, signal: "SIGKILL", stderr: "" });
});

test("a released lease hears nothing", async () => {
  const h = harness();
  const a = await leased(h);
  const b = await h.rt.acquire("copilot");
  let heardA = 0;
  let heardB = 0;
  a.onExit(() => heardA++);
  b.onExit(() => heardB++);
  a.release();
  assert.equal(typeof a.onExit(() => heardA++), "function"); // listening after a release: nothing, and no throw
  h.exit(h.children[0], 1);
  await tick();
  assert.equal(heardA, 0);
  assert.equal(heardB, 1);
  // also not when it asks after the end, or releases right after asking
  a.onExit(() => heardA++);
  b.onExit(() => heardB++);
  b.release();
  await tick();
  assert.equal(heardA, 0);
  assert.equal(heardB, 1);
});

test("a listener added after the process ended is still told", async () => {
  const h = harness();
  const lease = await leased(h);
  h.exit(h.children[0], 9);
  await tick();
  let end = null;
  lease.onExit((e) => { end = e; });
  await tick();
  assert.equal(end.code, 9);
});

test("a listener that throws does not keep the others from hearing", async () => {
  const h = harness();
  const lease = await leased(h);
  let heard = 0;
  lease.onExit(() => { throw new Error("mine"); });
  lease.onExit(() => heard++);
  h.exit(h.children[0], 1);
  await tick();
  assert.equal(heard, 1);
});

test("a leased process that died is replaced on the next acquire", async () => {
  const h = harness();
  const first = await leased(h);
  h.exit(h.children[0], 1);
  await tick();
  const second = await leased(h);
  assert.equal(h.spawns.length, 2);
  assert.notEqual(second.client, first.client);
  let heard = 0;
  second.onExit(() => heard++);
  first.release(); // the old lease: no effect on the new process
  await h.advance(900_000);
  assert.equal(h.kills.filter((k) => k.child === h.children[1]).length, 0);
  assert.equal(heard, 0);
});

test("stopAll tells the leases", async () => {
  const h = harness();
  const lease = await leased(h);
  let end = null;
  lease.onExit((e) => { end = e; });
  await h.rt.stopAll();
  assert.deepEqual(end, { code: null, signal: null, stderr: "" });
  assert.equal(h.rt.size(), 0);
});

test("stopAll tells the leases of a process that never exits", async () => {
  const h = harness({ killExits: false });
  const lease = await leased(h);
  let end = null;
  lease.onExit((e) => { end = e; });
  const stopping = h.rt.stopAll();
  await h.advance(3_499);
  assert.equal(end, null);
  await h.advance(1);
  await stopping;
  assert.deepEqual(end, { code: null, signal: null, stderr: "" });
});

test("acquire during stopAll is refused and spawns nothing", async () => {
  const h = harness({ killExits: false });
  await leased(h);
  const stopping = h.rt.stopAll();
  await assert.rejects(h.rt.acquire("copilot"), /Copilot is stopping/);
  assert.equal(h.spawns.length, 1);
  await h.advance(3_500);
  await stopping;
});

test("acquire fails like a call when the start fails, and the failure is held", async () => {
  const h = harness();
  const caught = h.rt.acquire("copilot").catch((e) => e);
  await tick();
  h.exit(h.children[0], 1);
  const e = await caught;
  assert.match(e.message, /Could not start "copilot": the process ended before it printed its port/);
  await assert.rejects(h.rt.acquire("copilot"), (again) => again === e);
  assert.equal(h.spawns.length, 1);
});

test("an acquire the user asked for (`retry`) starts a held failed command again; its failure is held in turn, and other acquires keep the hold", async () => {
  const h = harness();
  const first = h.rt.acquire("copilot").catch((e) => e);
  await tick();
  h.exit(h.children[0], 1);
  const e = await first;
  const retried = h.rt.acquire("copilot", { retry: true }).catch((x) => x);
  await tick();
  assert.equal(h.spawns.length, 2, "started again although the failure was held");
  h.exit(h.children[1], 1);
  const again = await retried;
  assert.match(again.message, /Could not start "copilot"/);
  assert.notEqual(again, e);
  await assert.rejects(h.rt.acquire("copilot"), (x) => x === again, "the new failure is held");
  assert.equal(h.spawns.length, 2);
});

test("an account call past its deadline does not stop a process that sessions hold, when the process still answers", async () => {
  const h = harness();
  const lease = await leased(h);
  let ended = 0;
  lease.onExit(() => ended++);
  const err = h.rt.withClient({ command: "copilot", deadlineMs: 10_000 }, () => new Promise(() => {})).catch((e) => e);
  await h.advance(10_000);
  assert.match((await err).message, /did not answer in 10 s/);
  assert.equal(h.pings, 1);
  await h.advance(900_000);
  assert.equal(h.kills.length, 0);
  assert.equal(ended, 0);
  assert.equal(h.rt.size(), 1);
  // the call that ran out of time no longer counts: after the release the idle rule stops the process
  lease.release();
  await h.advance(300_000);
  assert.equal(h.rt.size(), 0);
});

test("an acquire clears the idle timer a call armed: none is pending while the lease is held", async () => {
  const h = harness();
  const call = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await call;
  assert.equal(h.pendingTimers(), 1, "the call's end armed the idle timer");
  const lease = await h.rt.acquire("copilot");
  assert.equal(h.pendingTimers(), 0, "the acquire cleared it");
  await h.advance(900_000);
  assert.equal(h.kills.length, 0);
  lease.release();
});

test("the idle timer that fires while a lease is held (it was due when the acquire cleared it) stops nothing", async () => {
  const h = harness({ lateTimers: true });
  const call = h.rt.withClient({ command: "copilot" }, async () => {});
  await tick();
  await h.port(h.children[0]);
  await call;
  const lease = await h.rt.acquire("copilot");
  let end = null;
  lease.onExit((e) => { end = e; });
  await h.advance(900_000);
  assert.equal(end, null);
  assert.equal(h.kills.length, 0);
  assert.equal(h.clients[0].stopped, 0);
  assert.equal(h.rt.size(), 1);
});

test("a call and a lease share the process; the call's end does not start the idle timer", async () => {
  const h = harness();
  const lease = await leased(h);
  assert.equal(await h.rt.withClient({ command: "copilot" }, async (client) => client === lease.client), true);
  await tick();
  assert.equal(h.pendingTimers(), 0, "no idle timer is armed while a lease is held");
  await h.advance(900_000);
  assert.equal(h.kills.length, 0);
});

// --- start checks

test("a CLI that is not signed in gives no lease, with needsLogin on the error; it is asked again on the next try", async () => {
  let signedIn = false;
  const h = harness({ auth: () => ({ isAuthenticated: signedIn, statusMessage: signedIn ? undefined : " Run copilot login " }) });
  const e = await leased(h).catch((x) => x);
  assert.equal(e.needsLogin, true);
  assert.equal(e.message, 'Copilot ("copilot") is not signed in: Run copilot login');
  // no lease was taken: the process idles out
  assert.equal(h.rt.size(), 1);
  signedIn = true;
  const lease = await h.rt.acquire("copilot"); // not held as a failed start
  assert.equal(h.spawns.length, 1);
  assert.equal(lease.client, h.clients[0]);
  assert.equal(h.authCalls, 2);
});

test("not signed in: without a lease the process stops when idle", async () => {
  const h = harness({ auth: () => ({ isAuthenticated: false }) });
  const e = await leased(h).catch((x) => x);
  assert.equal(e.message, 'Copilot ("copilot") is not signed in');
  await h.advance(300_000);
  assert.equal(h.rt.size(), 0);
});

test("an account call does not ask whether the CLI is signed in", async () => {
  const h = harness({ auth: () => ({ isAuthenticated: false }) });
  const p = h.rt.withClient({ command: "copilot" }, async () => 4);
  await tick();
  await h.port(h.children[0]);
  assert.equal(await p, 4);
  assert.equal(h.authCalls, 0);
});

test("a runtime that cannot say whether it is signed in gives the lease", async () => {
  for (const auth of [() => { throw new Error("Unhandled method auth.getStatus"); }, () => null, () => ({})]) {
    const h = harness({ auth });
    const lease = await leased(h);
    assert.equal(lease.client, h.clients[0]);
  }
});

test("a runtime that does not answer the sign-in question in 10 s, but answers a ping, gives the lease", async () => {
  const h = harness({ auth: () => new Promise(() => {}) });
  let lease = null;
  h.rt.acquire("copilot").then((l) => { lease = l; });
  await tick();
  await h.port(h.children[0]); // the question is asked now, at time 0
  await h.advance(9_999);
  assert.equal(lease, null);
  await h.advance(1);
  await tick();
  assert.equal(h.pings, 1);
  assert.equal(lease.client, h.clients[0]);
});

test("a process that ends during the sign-in question gives no lease", async () => {
  let answer;
  const h = harness({ auth: () => new Promise((r) => { answer = r; }) });
  const caught = leased(h).catch((e) => e);
  await tick();
  h.exit(h.children[0], 1);
  await tick();
  answer({ isAuthenticated: true });
  assert.match((await caught).message, /stopped while it was starting/);
});

test("a CLI that speaks another protocol version fails the start in the app's words", async () => {
  const h = harness({ startError: "SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 3. Please update your SDK or server to ensure compatibility." });
  const e = await leased(h).catch((x) => x);
  assert.equal(e.protocolMismatch, true);
  assert.equal(e.message, 'Could not start "copilot": this Copilot speaks protocol version 3; version 4 is needed');
  assert.ok(h.kills.some((k) => k.child === h.children[0]), "the process is stopped");
  // held like any failed start, for calls and for leases
  await assert.rejects(h.rt.withClient({ command: "copilot" }, async () => 1), (again) => again === e);
  assert.equal(h.spawns.length, 1);
});

test("a protocol mismatch without a version, and a range of versions", async () => {
  let h = harness({ startError: "SDK protocol version mismatch: SDK supports versions 4-6, but server does not report a protocol version. Please update your server to ensure compatibility." });
  let e = await leased(h).catch((x) => x);
  assert.equal(e.protocolMismatch, true);
  assert.equal(e.message, 'Could not start "copilot": this Copilot speaks no known protocol version; versions 4 to 6 are needed');
  h = harness({ startError: "connect ECONNREFUSED 127.0.0.1:41529" });
  e = await leased(h).catch((x) => x);
  assert.equal(e.protocolMismatch, undefined);
  assert.match(e.message, /ECONNREFUSED/);
});
// --- leases: found by the review of tasks 2.1 and 2.2

test("an acquire from inside an exit listener gets a new process", async () => {
  const h = harness();
  const lease = await leased(h);
  let again = null;
  lease.onExit(() => { again = h.rt.acquire("copilot"); });
  h.exit(h.children[0], 1);
  await tick();
  assert.equal(h.spawns.length, 2);
  await h.port(h.children[1]);
  assert.equal((await again).client, h.clients[1]);
});

test("a client that lost its connection gives no lease: the process is stopped and replaced", async () => {
  let broken = false;
  const dead = () => { if (broken) throw new Error("Connection is disposed."); };
  const h = harness({ auth: () => { dead(); return { isAuthenticated: true }; }, ping: () => { dead(); return {}; } });
  const held = await leased(h);
  let end = null;
  held.onExit((e) => { end = e; });
  broken = true;
  await assert.rejects(h.rt.acquire("copilot"), /Copilot \("copilot"\) does not answer: Connection is disposed\./);
  await tick();
  assert.ok(h.kills.some((k) => k.child === h.children[0]), "the process with the dead client is stopped");
  assert.ok(end, "the sessions on it are told");
  broken = false;
  const fresh = await leased(h);
  assert.equal(h.spawns.length, 2);
  assert.equal(fresh.client, h.clients[1]);
});

test("lost() of one lease stops the process for all of them, and the next acquire starts a new one", async () => {
  const h = harness({ ping: () => { throw new Error("Connection is disposed."); } });
  const a = await leased(h);
  const b = await h.rt.acquire("copilot");
  const heard = [];
  a.onExit(() => heard.push("a"));
  b.onExit(() => heard.push("b"));
  await a.lost();
  assert.deepEqual(heard, ["a", "b"]);
  assert.equal(h.clients[0].stopped, 1);
  assert.equal(h.rt.size(), 0);
  await a.lost(); // after the end: nothing
  assert.equal(h.clients[0].stopped, 1);
  await leased(h);
  assert.equal(h.spawns.length, 2);
});

test("lost() of a client that still answers a ping stops nothing: one session's failed call does not end the others", async () => {
  const h = harness();
  const a = await leased(h);
  const b = await h.rt.acquire("copilot");
  let end = null;
  b.onExit((e) => { end = e; });
  assert.equal(await a.lost(), false, "nothing was stopped");
  assert.equal(h.pings, 1, "the ping confirms");
  assert.equal(end, null);
  assert.equal(h.clients[0].stopped, 0);
  assert.equal(h.kills.length, 0);
  assert.equal(h.rt.size(), 1);
});

test("two lost() calls at once share one ping; a dead client's lost() resolves true", async () => {
  let answer;
  const h = harness({ ping: () => new Promise((_, no) => { answer = no; }) });
  const a = await leased(h);
  const b = await h.rt.acquire("copilot");
  const first = a.lost();
  const second = b.lost();
  await tick();
  assert.equal(h.pings, 1, "one check for both");
  answer(new Error("Connection is disposed."));
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(h.clients[0].stopped, 1);
});

test("lost() of a client whose ping does not answer in time stops the process", async () => {
  const h = harness({ ping: () => new Promise(() => {}) });
  const a = await leased(h);
  let end = null;
  a.onExit((e) => { end = e; });
  const lost = a.lost();
  await h.advance(5_000);
  await lost;
  assert.ok(end, "the lease hears the end");
  assert.equal(h.rt.size(), 0);
});

test("an acquire that is still asking when everything is stopped gets no lease", async () => {
  let answer;
  const h = harness({ killExits: false, auth: () => new Promise((r) => { answer = r; }) });
  const caught = h.rt.acquire("copilot").catch((e) => e);
  await tick();
  await h.port(h.children[0]);
  const stopping = h.rt.stopAll();
  await tick();
  answer({ isAuthenticated: true }); // the process has not exited yet: only the stop tells
  assert.match((await caught).message, /stopped while it was starting/);
  await h.advance(3_500);
  await stopping;
});

test("an account call's deadline spares a process a session is about to take", async () => {
  let answer;
  const h = harness({ auth: () => new Promise((r) => { answer = r; }) });
  let lease = null;
  h.rt.acquire("copilot").then((l) => { lease = l; });
  await tick();
  await h.port(h.children[0]);
  const err = h.rt.withClient({ command: "copilot", deadlineMs: 5_000 }, () => new Promise(() => {})).catch((e) => e);
  await h.advance(5_000);
  assert.match((await err).message, /did not answer in 5 s/);
  assert.equal(h.kills.length, 0);
  answer({ isAuthenticated: true });
  await tick();
  assert.equal(lease.client, h.clients[0]);
});

test("a leased process whose account call ran out of time is asked once whether it answers; if not, it is replaced", async () => {
  for (const ping of [() => new Promise(() => {}), () => { throw new Error("Connection is disposed."); }]) {
    const h = harness({ ping });
    const lease = await leased(h);
    let end = null;
    lease.onExit((e) => { end = e; });
    const err = h.rt.withClient({ command: "copilot", deadlineMs: 10_000 }, () => new Promise(() => {})).catch((e) => e);
    await h.advance(10_000);
    await err;
    await h.advance(5_000); // the ping's own bound
    assert.ok(h.kills.some((k) => k.child === h.children[0]), "stopped");
    assert.ok(end, "the lease is told");
    assert.equal(h.rt.size(), 0);
  }
});

test("a listener that releases its own lease stops the lease's other listeners", async () => {
  const h = harness();
  const lease = await leased(h);
  let later = 0;
  lease.onExit(() => lease.release());
  lease.onExit(() => later++);
  h.exit(h.children[0], 1);
  await tick();
  assert.equal(later, 0);
});

test("the remover of a listener added after the end cancels the pending call", async () => {
  const h = harness();
  const lease = await leased(h);
  h.exit(h.children[0], 1);
  await tick();
  let heard = 0;
  lease.onExit(() => heard++)();
  await tick();
  assert.equal(heard, 0);
});

test("a late listener hears how the process really ended, not that the app gave up on it", async () => {
  const h = harness({ killExits: false });
  const lease = await leased(h);
  const stopping = h.rt.stopAll();
  await tick();
  h.children[0].exitCode = 3;
  h.children[0].emit("exit", 3, null); // it exits by itself while the stop waits
  await h.advance(3_500);
  await stopping;
  let end = null;
  lease.onExit((e) => { end = e; });
  await tick();
  assert.deepEqual(end, { code: 3, signal: null, stderr: "" });
});

test("a failed start carries its reason alone, for a caller that words the failure itself", async () => {
  const h = harness();
  const caught = h.rt.acquire("copilot").catch((e) => e);
  await tick();
  h.children[0].stderr.write("boom");
  await tick();
  h.exit(h.children[0], 2);
  const e = await caught;
  assert.equal(e.detail, "the process ended before it printed its port (exit code 2)");
  assert.match(e.message, /^Could not start "copilot": the process ended before it printed its port \(exit code 2\)\nboom$/);
});

test("a protocol mismatch says which side is behind", async () => {
  const side = async (startError) => (await leased(harness({ startError })).catch((x) => x));
  let e = await side("SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 3. Please update.");
  assert.deepEqual([e.protocolMismatch, e.protocolSide, e.detail], [true, "cli-older", "this Copilot speaks protocol version 3; version 4 is needed"]);
  e = await side("SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 5. Please update.");
  assert.equal(e.protocolSide, "cli-newer");
  e = await side("SDK protocol version mismatch: SDK supports versions 4-4, but server does not report a protocol version.");
  assert.equal(e.protocolSide, null);
});
// --- leases: found by the re-review of the fix round

test("an account call's deadline leaves alone a start that a session waits for", async () => {
  const h = harness();
  const got = h.rt.acquire("copilot").then((l) => ({ l }), (e) => ({ e }));
  await tick();
  const err = h.rt.withClient({ command: "copilot", deadlineMs: 10_000 }, () => 1).catch((e) => e);
  await h.advance(10_000); // the port line has not come yet (its deadline is 20 s)
  assert.match((await err).message, /did not answer in 10 s/);
  await tick();
  assert.equal(h.kills.length, 0);
  assert.equal(h.pings, 0);
  await h.port(h.children[0]);
  const r = await got;
  assert.ok(r.l, `acquire failed: ${r.e?.message}`);
});

test("an error answer to the sign-in question ends nobody's session: the client still answers, so the lease is given", async () => {
  let bad = false;
  const h = harness({ auth: () => { if (bad) throw Object.assign(new Error("Internal error: token fetch failed"), { code: -32603 }); return { isAuthenticated: true }; } });
  const a = await leased(h);
  let end = null;
  a.onExit((e) => { end = e; });
  bad = true;
  const b = await h.rt.acquire("copilot");
  await tick();
  assert.equal(b.client, h.clients[0]);
  assert.equal(h.pings, 1);
  assert.equal(end, null);
  assert.equal(h.kills.length, 0);
});

test("a runtime without the sign-in call, told by the error's code alone, gives the lease without a ping", async () => {
  const h = harness({ auth: () => { throw Object.assign(new Error("x"), { code: -32601 }); } });
  const lease = await leased(h);
  assert.equal(lease.client, h.clients[0]);
  assert.equal(h.pings, 0);
});

test("lost() of a lease that was given back does not end the other sessions", async () => {
  const h = harness();
  const a = await leased(h);
  const b = await h.rt.acquire("copilot");
  let end = null;
  b.onExit((e) => { end = e; });
  a.release();
  await a.lost();
  assert.equal(end, null);
  assert.equal(h.kills.length, 0);
});

test("an acquire that is still asking when another lease reports the client lost gets no lease", async () => {
  let answer = null;
  let n = 0;
  const h = harness({ killExits: false, auth: () => (++n === 1 ? { isAuthenticated: true } : new Promise((r) => { answer = r; })), ping: () => { throw new Error("Connection is disposed."); } });
  const a = await leased(h);
  const caught = h.rt.acquire("copilot").catch((e) => e);
  await tick();
  const lost = a.lost();
  await tick();
  answer({ isAuthenticated: true });
  assert.match((await caught).message, /stopped while it was starting/);
  await h.advance(10_000);
  await lost;
});

test("a second stop of the same process joins the first one", async () => {
  const h = harness({ killExits: false, ping: () => { throw new Error("Connection is disposed."); } });
  const a = await leased(h);
  const b = await h.rt.acquire("copilot");
  const first = a.lost();
  const second = b.lost();
  await h.advance(10_000);
  await Promise.all([first, second]);
  assert.equal(h.clients[0].stopped, 1, "the client is asked to stop once");
});
// --- leases: found by the second re-review

test("stopAll kills a process that another caller is still stopping gently", async () => {
  const h = harness({ killExits: false, ping: () => { throw new Error("Connection is disposed."); } });
  const lease = await leased(h);
  h.clients[0].stop = () => new Promise(() => {}); // the client never closes: the stop waits out its grace
  const lost = lease.lost();
  await tick();
  assert.equal(h.kills.length, 0);
  const all = h.rt.stopAll();
  await tick();
  assert.ok(h.kills.some((k) => k.child === h.children[0]), "killed at once, not after the grace");
  h.exit(h.children[0], 0);
  await all;
  await h.advance(10_000);
  await lost;
});

test("a CLI that answers neither the sign-in question nor a ping gives no lease, and is replaced", async () => {
  const h = harness({ auth: () => new Promise(() => {}), ping: () => new Promise(() => {}) });
  const caught = h.rt.acquire("copilot").catch((e) => e);
  await tick();
  await h.port(h.children[0]);
  await h.advance(10_000); // the question's bound
  await h.advance(5_000); // the ping's
  assert.match((await caught).message, /Copilot \("copilot"\) does not answer: no answer to the sign-in question in 10 s/);
  await tick();
  assert.ok(h.kills.some((k) => k.child === h.children[0]));
  assert.equal(h.rt.size(), 0);
});

test("a client that finishes connecting after its process was given up on is closed", async () => {
  let connected;
  const h = harness({ killExits: false, startWait: () => new Promise((r) => { connected = r; }) });
  const err = h.rt.withClient({ command: "copilot", deadlineMs: 5_000 }, () => 1).catch((e) => e);
  await tick();
  await h.port(h.children[0]);
  await h.advance(5_000); // the deadline stops the entry; the kill does not end this process
  assert.match((await err).message, /did not answer in 5 s/);
  await h.advance(4_000);
  assert.equal(h.clients[0].stopped, 0);
  connected();
  await tick();
  assert.equal(h.clients[0].stopped, 1);
});

test("a client whose start already failed by its own deadline is closed when it connects after all", async () => {
  let connected;
  const h = harness({ killExits: false, startWait: () => new Promise((r) => { connected = r; }) });
  const err = h.rt.acquire("copilot").catch((e) => e);
  await tick();
  await h.port(h.children[0]);
  await h.advance(10_000); // the start deadline: the start fails, no stop is under way
  assert.match((await err).message, /did not connect within 10 s/);
  assert.equal(h.clients[0].stopped, 0);
  connected();
  await tick();
  assert.equal(h.clients[0].stopped, 1);
  assert.equal(h.clients[0].started, true);
});

test("the default loadSdk is the real SDK: COPILOT_RELAY_SDK_MODULE does not swap it", async (t) => {
  // the first bytes on the wire tell the SDKs apart: the real one frames JSON-RPC with Content-Length headers, the
  // fake one (scripted-sdk.mjs) writes one JSON object per line
  const { createServer } = await import("node:net");
  const { fileURLToPath } = await import("node:url");
  const before = process.env.COPILOT_RELAY_SDK_MODULE;
  process.env.COPILOT_RELAY_SDK_MODULE = fileURLToPath(new URL("./fixtures/sdk/scripted-sdk.mjs", import.meta.url));
  t.after(() => {
    if (before === undefined) delete process.env.COPILOT_RELAY_SDK_MODULE;
    else process.env.COPILOT_RELAY_SDK_MODULE = before;
  });
  let first;
  const got = new Promise((resolve) => (first = resolve));
  const sockets = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.once("data", (b) => first(b.toString()));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: 4242 });
  let exited = false;
  const killTree = () => {
    if (exited) return;
    exited = true;
    queueMicrotask(() => child.emit("exit", 0, null));
  };
  const rt = createCopilotRuntime({ spawn: () => child, killTree, platform: "linux", homedir: () => "/home/x", startDeadlineMs: 2_000 });
  const acquired = rt.acquire("copilot").catch(() => {});
  child.stdout.write(`CLI server listening on port ${server.address().port}\n`);
  assert.match(await got, /^Content-Length: \d+/);
  await rt.stopAll();
  await acquired;
});
