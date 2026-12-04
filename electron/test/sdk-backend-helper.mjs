// What the tests of backend/sdk-backend.mjs on the double share (sdk-backend.test.mjs, sdk-backend-config.test.mjs):
// a backend on the scripted runtime (fixtures/sdk/scripted-runtime.mjs) and the fake SDK (fixtures/sdk/scripted-sdk.mjs),
// started through the real createCopilotRuntime as the app starts it, and the recorders the tests read. Where a test
// needs the SDK to do what the double cannot be told to, the lease's client is wrapped (wrapClient, wrapSession).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSdkBackend } from "../backend/sdk-backend.mjs";
import { createCopilotRuntime } from "../copilot-runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures", "sdk");
const RUNTIME = path.join(FIXTURES, "scripted-runtime.mjs");
const SDK = path.join(FIXTURES, "scripted-sdk.mjs");
const sdk = () => import(pathToFileURL(SDK).href);
/** The command line of the scripted runtime, with flags of its own. */
export const command = (...flags) => [`"${process.execPath}"`, `"${RUNTIME}"`, ...flags].join(" ");

/** The test file's own temporary folder, removed when the file's tests end. */
export const tmp = mkdtempSync(path.join(os.tmpdir(), "sdk-backend-"));
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
let dirs = 0;
export const fresh = (name = "work") => {
  const dir = path.join(tmp, `${name}-${++dirs}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(pred, ms = 5000, what = "a condition") {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A scenario module; its default export is source text. */
export function scenarioFile(source) {
  const file = path.join(tmp, `scenario-${++dirs}.mjs`);
  writeFileSync(file, `export default ${source};\n`);
  return file;
}

/** A session's SDK object with some members replaced: hooks[name](target) gives the member. */
export function wrapSession(session, hooks = {}) {
  return new Proxy(session, {
    get(target, key) {
      if (Object.hasOwn(hooks, key)) return hooks[key](target);
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** The client of a lease, wrapped: `raw` gets every event the SDK hands the session (before the backend sees it),
 *  `session` hooks wrap the sessions it gives, `rpc(rpc)` replaces client.rpc, `client` hooks wrap its other members
 *  (hooks[name](target) gives the member). */
export function wrapClient(client, w) {
  const tap = (options) => ({ ...options, events: { ...options.events, onEvent: (e) => (w.raw.push(e), options.events.onEvent(e)) } });
  return new Proxy(client, {
    get(target, key) {
      if (key === "createSession") return async (options) => wrapSession(await target.createSession(tap(options)), w.session);
      if (key === "resumeSession") return async (id, options) => wrapSession(await target.resumeSession(id, tap(options)), w.session);
      if (key === "rpc" && w.rpc) return w.rpc(target.rpc);
      if (w.client && Object.hasOwn(w.client, key)) return w.client[key](target);
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** A session hook (wrap.session.rpc) that records every session RPC as [path, params] in `calls`; `impl[path]`
 *  (params, original) answers one in its place. A call of the rpc's own (interruptMainTurn) has its name as path. */
export function spyRpc(calls, impl = {}) {
  const spied = (owner, f, at) => (...args) => {
    calls.push([at, args[0]]);
    return impl[at] ? impl[at](args[0], (...a) => f.apply(owner, a)) : f.apply(owner, args);
  };
  return (target) =>
    new Proxy(target.rpc, {
      get(rpc, group) {
        const api = rpc[group];
        if (typeof api === "function") return spied(rpc, api, String(group));
        if (!api || typeof api !== "object") return api;
        return new Proxy(api, {
          get(g, name) {
            const f = g[name];
            if (typeof f !== "function") return f;
            const at = `${String(group)}.${String(name)}`;
            return (...args) => {
              calls.push([at, args[0]]);
              return impl[at] ? impl[at](args[0], (...a) => f.apply(g, a)) : f.apply(g, args);
            };
          },
        });
      },
    });
}

/**
 * A backend on a runtime of its own, with a fresh COPILOT_HOME and the scenario in the runtime's environment (the
 * runtime copies the environment when it spawns, so both are set until the test ends). Every lease is recorded
 * (released or not). The backend's stopAll runs when the test ends.
 */
export async function setup(t, { scenario, cancelWaitMs = 5000, wrap = {}, ...deps } = {}) {
  const env = { SCRIPTED_SCENARIO: scenario, COPILOT_HOME: fresh("home") };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const rt = createCopilotRuntime({ loadSdk: sdk, killGraceMs: 500 });
  const w = { raw: [], session: {}, ...wrap };
  const leases = [];
  // one wrapped client per runtime client: the leases of one runtime share its client, as they do in the app (the
  // backend tells a session held on the same runtime by its client, sdk-backend.mjs heldElsewhere)
  const wrapped = new WeakMap();
  const runtime = {
    async acquire(c, o) {
      const l = await rt.acquire(c, o);
      if (!wrapped.has(l.client)) wrapped.set(l.client, wrapClient(l.client, w));
      const lease = { ...l, client: wrapped.get(l.client), released: false, release: () => ((lease.released = true), l.release()) };
      leases.push(lease);
      return lease;
    },
    stopAll: () => rt.stopAll(),
  };
  const settings = { command: command(), source: "settings" };
  const promptRoot = fresh("prompts");
  const home = env.COPILOT_HOME;
  const backend = createSdkBackend({ runtime, settingsCommand: () => settings, promptRoot, cancelWaitMs, ...deps });
  t.after(async () => {
    await backend.stopAll();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const params = (extra = {}) => ({ cwd: fresh(), command: settings, tier: "default", promptText: "", relay: null, ...extra });
  /** What the scripted runtime keeps of a session besides its events (scripted-runtime.json). */
  const stored = (sessionId) => JSON.parse(readFileSync(path.join(home, "session-state", sessionId, "scripted-runtime.json"), "utf8"));
  return { backend, rt, leases, w, settings, promptRoot, params, home, stored };
}

/** What a handle emits, in order: [kind, payload]. */
export function record(handle) {
  const seen = [];
  for (const kind of ["update", "permission", "notice", "exit", "tier", "busy"]) handle.on(kind, (p) => seen.push([kind, p]));
  const of = (kind) => seen.filter(([k]) => k === kind).map(([, p]) => p);
  return { seen, of, updates: () => of("update"), wait: (pred, ms, what) => until(() => seen.some(([k, p]) => pred(k, p)), ms, what) };
}
export const textOf = (updates) => updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
export const settledState = (promise) => Promise.race([promise.then((v) => ({ value: v }), (e) => ({ error: e.message })), sleep(0).then(() => "pending")]);

/** A new session, recorded from before its start(). */
export async function created(t, s, extra) {
  const handle = await s.backend.createSession(s.params(extra));
  const rec = record(handle);
  await handle.start();
  return { handle, rec };
}
