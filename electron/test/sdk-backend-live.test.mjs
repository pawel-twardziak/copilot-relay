// Live smoke test of the SDK backend (task 3.32 of docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md): the
// backend of the build (backend/index.mjs, createSdkBackend) over the real createCopilotRuntime and the real Copilot CLI
// (`copilot`, or $COPILOT_PATH), signed in, with the user's own Copilot home folder. Opt-in like
// copilot-runtime-live.test.mjs: skipped unless COPILOT_LIVE_TEST=1.
//
// NO MODEL REQUESTS: nothing here calls prompt(), command() or compact(), or anything else that starts a turn (the
// owner's premium requests). What runs: the session list, a create in a fresh temporary folder, the config options and
// the command list, a mode change and back, a rename, a prompt change, the Context tier answer, a model change before
// the first turn (the session's model list first: a fetch, no model request), a close (a disconnect,
// then the delete of a session without a turn), an open of it (the check of its persisted events, a create with the
// same id) and its close, a session made on the runtime itself and disconnected, its refused resume and persisted
// events (also after its delete), two deletes, an open that fails, a session named at its create and two resumes of
// it on one client (the first one disconnected), the runtime's stop. Only the sessions this test
// created are changed or deleted; the list of the user's sessions is read, never printed.
//
// The runtime is wrapped only to record: every lease (released or not), the ids of the sessions the SDK created (so
// the clean-up deletes a session even when the backend gave up on its create) and what client.deleteSession answered.
// Main reads its Settings file for the command; this test takes `copilot` or $COPILOT_PATH as main does without one.
//
// What it checks live, by section of docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md:
// - 2: a handle emits nothing before start(); start() resolves { configOptions }; `capabilities` of a new session
//   (`liveContextTier` true also while its model is not known, task 4.2); `busy` false, no open permission; close()
//   emits no `exit`, leaves `exited` true and the backend holds no handle.
// - 3.4: the command list is read after the create and sent once as `available_commands_update` (built-ins included);
//   a set sends `config_option_update`; a rename arrives as `session_info_update`.
// - 4.1: one runtime per command (one process for the list, the creates, the open and the deletes; every lease is
//   given back); the list's shape and `complete: true`; an open of an id the backend did not close before its first
//   turn is a resume, and one Copilot refuses fails and gives everything back (handle, lease, prompt folder).
// - 4.4: rename() returns the name as set.
// - 4.5: the tier passed at create is the live tier at once (`liveTier` "default"); setContextTier() while the model is
//   not known goes to the session's options and answers { configOptions }, getCurrent() then reports the tier
//   (`liveTier`), both ways (task 4.2); one prompt folder per handle, a prompt change is a new folder and
//   { applied: true }, the folder goes at close. A model chosen before the first turn applies (the backend resolves
//   the session's model catalog first; without it Copilot cancels the switch), and so does its carry to the recreate.
// - 4.6: close() disconnects, removes the prompt folder, releases the lease; the close of a session without a turn
//   deletes it (Copilot removes its folder); an open of it in the same run checks its persisted events (Copilot's
//   words for a session it stores nothing of) and creates it again with the same id: start() replays nothing, the
//   mode, the model and the name are set again, the session is still not listed, and its close deletes it again. Those words
//   are pinned for a session without a turn and for a deleted one. A disconnect ends the session id on the client,
//   not only the SDK session object that sent it: after two resumes of a stored session on one client and the first
//   one's disconnect, the second one's call fails "Session not found" (so the backend's close leaves a session that
//   another handle or open holds on the same runtime alone: sdk-backend.mjs heldElsewhere).
// - 6: the options in the window's order, ids, names and categories (mode, model, agent when there is one, allow_all); the
//   mode values; the model of a new session is "Default" ("") until its first turn (O9); no reasoning effort while the
//   model is not known; no context option of Copilot's own, and main's Context select (withContextOption, fed with
//   `liveTier`) shows "inherit"; a mode change applies and goes back.
// - 7: delete() answers { leftover: null, store: {} }, Copilot removes the session's folder; a second delete, of a
//   session Copilot no longer has, counts as done.
// - The runtime's process tree is gone after stopAll().
//
// Measured (design 4.6; docs/superpowers/backlog/2026-12-03-sdk-live-smoke-deferred.md, A1): Copilot (CLI 1.0.119)
// stores nothing of a session before its first turn. Such a session is not in the list, its resume fails, and its
// folder stays after the disconnect until a delete. The backend therefore deletes it at its close and creates it again
// at an open; the test pins Copilot's own behaviour on a session made on the runtime directly (not listed, open or
// disconnected; the folder kept; the resume refused), and fails with a pointer to A1 when Copilot changes. Not checked
// here, because each needs a turn: the session approvals of section 5 (backlog A2), the replay of a stored history,
// fork and truncate (D1, D2).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBackend } from "../backend/index.mjs";
import { sessionOptions } from "../backend/sdk-options.mjs";
import { resolveCommand } from "../copilot-command.mjs";
import { createCopilotRuntime } from "../copilot-runtime.mjs";
import { CONTEXT_OPTION_ID, INHERIT, withContextOption } from "../context-tier.mjs";

const LIVE = process.env.COPILOT_LIVE_TEST === "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms, what) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** Every process as [pid, parent pid]. */
function processTable() {
  const out =
    process.platform === "win32"
      ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ParentProcessId }"], { encoding: "utf8", windowsHide: true, timeout: 60_000 })
      : execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 60_000 });
  return out
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((p) => p.length === 2 && p.every(Number.isInteger));
}
/** The process `root` and its descendants, as they are now. */
function treeOf(root) {
  const table = processTable();
  const tree = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of table) {
      if (tree.has(ppid) && !tree.has(pid)) {
        tree.add(pid);
        grew = true;
      }
    }
  }
  return tree;
}

const copilotHome = () => process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
const A1 = "see backlog A1 of 2026-12-03-sdk-live-smoke-deferred.md";
const NAME = "copilot-relay live smoke test";

/** true when readPersistedEvents of `id` fails with the measured words of a session Copilot stores nothing of (the
 *  words the recreate's check reads, design 4.6), else what it did instead. A free call. */
const noJournal = (client, id) =>
  client.rpc.sessions.readPersistedEvents({ sessionId: id, max: 1 }).then(
    () => "it answered",
    (e) => String(e?.message ?? e).endsWith(`Persisted event journal is unavailable for session ${id}`) || String(e?.message ?? e),
  );

test("live: the SDK backend on the real Copilot CLI, without a model request: list, create, options, close, open, delete", { skip: LIVE ? false : "set COPILOT_LIVE_TEST=1 to run it", timeout: 180_000 }, async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sdk-backend-live-"));
  const cwd = path.join(tmp, "work");
  const promptRoot = path.join(tmp, "prompts");
  mkdirSync(cwd);
  const runDirs = () => (existsSync(path.join(promptRoot, "run")) ? readdirSync(path.join(promptRoot, "run")) : []);

  // the real runtime, as main makes it; its spawns are counted (copilot-runtime-live.test.mjs)
  const pids = [];
  const rt = createCopilotRuntime({ spawn: (...a) => { const c = spawn(...a); pids.push(c.pid); return c; } });
  const leases = [];
  const created = new Set(); // ids of every session the SDK created for this test
  const sdkSessions = new Map(); // id -> the SDK session of its last create, for the free reads of the catalog check
  const deletes = []; // what client.deleteSession did: "ok" or "refused"
  const runtime = {
    async acquire(command) {
      const l = await rt.acquire(command);
      const client = new Proxy(l.client, {
        get(target, key) {
          if (key === "createSession")
            return async (options) => {
              const session = await target.createSession(options);
              created.add(session.sessionId);
              sdkSessions.set(session.sessionId, session);
              return session;
            };
          if (key === "deleteSession")
            return async (id) => {
              try {
                const r = await target.deleteSession(id);
                deletes.push("ok");
                return r;
              } catch (e) {
                deletes.push("refused");
                throw e;
              }
            };
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const lease = { ...l, client, released: false, release: () => ((lease.released = true), l.release()) };
      leases.push(lease);
      return lease;
    },
    stopAll: () => rt.stopAll(),
  };
  const settings = resolveCommand({ envPath: process.env.COPILOT_PATH });
  const backend = createBackend({ runtime, settingsCommand: () => settings, promptRoot });
  const handles = [];
  const tree = new Set();

  const folderOf = (sid) => path.join(copilotHome(), "session-state", sid);

  // whatever happened: the open handles closed (a session without a turn is deleted by its close), the sessions of this
  // test whose folder is still there deleted, the runtime stopped, the temporary folder gone
  t.after(async () => {
    for (const h of handles) await h.close().catch(() => {});
    for (const id of created) {
      if (!existsSync(folderOf(id))) continue;
      try {
        await backend.delete(id, { command: settings });
      } catch (e) {
        console.warn(`[live] could not delete the test's session ${id}: ${e?.message ?? e}`);
      }
      // the backend counts a refused delete as done when the session is not listed, and a session without a turn
      // never is (backlog A1): the folder itself says whether it went
      if (existsSync(folderOf(id))) console.warn(`[live] the folder of the test's session ${id} is still in Copilot's session-state`);
    }
    await backend.stopAll().catch(() => {});
    rt.killAllSync();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** fn(), with its time in the test's output. */
  const timed = async (what, fn) => {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      t.diagnostic(`${what}: ${Math.round(performance.now() - start)} ms`);
    }
  };
  const params = { cwd, command: settings, tier: "default", tierOf: () => "default", promptText: "A live smoke test of copilot-relay.", relay: null };

  // ---- the list (4.1): it starts the runtime --------------------------------------------------------------------
  const before = await timed("the runtime's start and the session list", () => backend.listSessions());
  assert.equal(before.complete, true);
  assert.ok(Array.isArray(before.sessions));
  const misshaped = before.sessions.filter((s) => typeof s?.sessionId !== "string" || typeof s.cwd !== "string" || !s.cwd || typeof s.title !== "string" || !(s.updatedAt === null || typeof s.updatedAt === "string"));
  assert.equal(misshaped.length, 0, "every entry is { sessionId, cwd, title, updatedAt }");
  assert.equal(pids.length, 1, "one runtime");

  // ---- create (2, 4.1) --------------------------------------------------------------------------------------------
  const handle = await timed("create", () => backend.createSession(params));
  handles.push(handle);
  const id = handle.sessionId;
  assert.equal(typeof id, "string");
  assert.ok(created.has(id));
  assert.equal(handle.cwd, cwd);
  const seen = [];
  for (const kind of ["update", "permission", "notice", "exit", "tier", "busy"]) handle.on(kind, (p) => seen.push([kind, p]));
  const updates = () => seen.filter(([k]) => k === "update").map(([, u]) => u);
  await sleep(200);
  assert.deepEqual(seen, [], "nothing before start()");
  const started = await timed("start (the options and the commands)", () => handle.start());
  assert.ok(Array.isArray(started.configOptions));
  assert.deepEqual(started.configOptions, handle.configOptions);
  assert.deepEqual(seen.filter(([k]) => k !== "update"), [], "no notice, permission, exit, tier or busy at the start");
  const content = updates().filter((u) => /_chunk$|^tool_call|^plan$/.test(u.sessionUpdate));
  assert.deepEqual(content, [], "a new session shows no content");

  // the command list, read after the create (3.4) and sent once
  const lists = updates().filter((u) => u.sessionUpdate === "available_commands_update");
  assert.equal(lists.length, 1, "one available_commands_update");
  const commands = lists[0].availableCommands;
  assert.ok(commands.length > 0, "Copilot has commands");
  assert.equal(commands.filter((c) => typeof c?.name !== "string" || !c.name || typeof c.description !== "string").length, 0, "every command has a name and a description");
  for (const name of ["compact", "model"]) assert.ok(commands.some((c) => c.name === name), `the built-in /${name} is listed`);

  // the handle's state (2, 4.5)
  assert.deepEqual(handle.capabilities, { images: true, liveContextTier: true, nativeHistory: true, modelConfirmation: true, commands: true, steering: true }, "the capabilities (liveContextTier also without a model: task 4.2; the model switch dialog: task 4.1; Copilot's own queue: task 4.7)");
  assert.equal(handle.liveTier, "default", "the tier passed at create is the live tier at once");
  assert.equal(handle.busy, false);
  assert.equal(handle.pendingPermissions, 0);
  assert.equal(handle.exited, false);
  assert.equal(backend._openCount(), 1);
  const firstDir = runDirs();
  assert.equal(firstDir.length, 1, "one prompt folder for the handle");

  // ---- the config options (6) -------------------------------------------------------------------------------------
  const options = handle.configOptions;
  const ids = options.map((o) => o.id);
  const byId = (opts, oid) => opts.find((o) => o.id === oid);
  assert.equal(ids[0], "mode");
  assert.equal(ids[1], "model");
  assert.equal(ids.at(-1), "allow_all");
  assert.deepEqual(ids.filter((x) => !["mode", "model", "agent", "allow_all"].includes(x)), [], "no other option (no reasoning effort while the model is not known)");
  for (const o of options) {
    assert.equal(o.type, "select", o.id);
    assert.ok(Array.isArray(o.options) && o.options.length > 0, o.id);
    assert.ok(o.options.some((v) => v.value === o.currentValue), `${o.id}: the current value is one of its values`);
  }
  const mode = byId(options, "mode");
  assert.deepEqual([mode.name, mode.category], ["Mode", "mode"]);
  assert.deepEqual(mode.options.map((v) => [v.value, v.name]), [["interactive", "Agent"], ["plan", "Plan"], ["autopilot", "Autopilot"]]);
  assert.equal(mode.currentValue, "interactive");
  const model = byId(options, "model");
  assert.deepEqual([model.name, model.category], ["Model", "model"]);
  assert.equal(model.currentValue, "", "the model of a new session is not known before its first turn (O9)");
  assert.deepEqual(model.options[0], { value: "", name: "Default" });
  const models = model.options.slice(1).map((v) => v.value);
  assert.ok(models.length > 0, "the account has models");
  assert.ok(models.every((v) => typeof v === "string" && v), "every model has an id");
  assert.equal(new Set(models).size, models.length, "each model once");
  const agent = byId(options, "agent");
  if (agent) {
    assert.deepEqual([agent.name, agent.category, agent.options[0].value], ["Agent", "_agent", ""]);
    assert.equal(ids.indexOf("agent"), ids.length - 2, "the agent before the permissions");
  }
  const perms = byId(options, "allow_all");
  assert.deepEqual([perms.name, perms.category], ["Permissions", "permissions"]);
  const permValues = perms.options.map((v) => v.value);
  assert.ok(["off", "on"].every((v) => permValues.includes(v)) && permValues.every((v) => ["off", "auto", "on"].includes(v)), `the Permissions values: ${permValues}`);
  // the Context select is main's own: Copilot's options have none, and main's view shows the live tier as "inherit"
  assert.ok(!options.some((o) => o.options?.some((v) => v?.value === "long_context")), "no context option of Copilot's own");
  const view = withContextOption(options, null, "default", handle.liveTier);
  assert.deepEqual(view.slice(0, -1), options);
  assert.equal(view.at(-1).id, CONTEXT_OPTION_ID);
  assert.equal(view.at(-1).currentValue, INHERIT);

  // ---- free changes: the tier, the mode and back, the name, the prompt (4.4, 4.5, 6) ----------------------------
  // no model yet: the session's options take the tier, and getCurrent() reports it (task 4.2; measured: backlog A1).
  // A read that failed would leave the tier of the answer (sdk-backend.mjs #tierOption) and log a warning: none may come
  const warned = [];
  const warn = t.mock.method(console, "warn", (...a) => void warned.push(a.join(" ")));
  assert.deepEqual(await timed("context tier long_context (options.update, getCurrent)", () => handle.setContextTier("long_context")), { configOptions: handle.configOptions }, "no model yet: the tier is set live");
  assert.equal(handle.liveTier, "long_context", "getCurrent() reports the tier");
  assert.deepEqual(await timed("context tier default", () => handle.setContextTier("default")), { configOptions: handle.configOptions }, "and back");
  assert.equal(handle.liveTier, "default");
  warn.mock.restore();
  assert.deepEqual(warned, [], "every read after the tier answered");
  const permsBefore = perms.currentValue;
  for (const value of ["plan", "interactive"]) {
    const after = await timed(`mode ${value}`, () => handle.setConfigOption("mode", value));
    assert.equal(byId(after, "mode").currentValue, value, `mode ${value}: applied`);
    await until(() => updates().some((u) => u.sessionUpdate === "config_option_update" && byId(u.configOptions, "mode")?.currentValue === value), 5000, `the config_option_update of mode ${value}`);
  }
  assert.equal(byId(handle.configOptions, "mode").currentValue, "interactive");
  assert.equal(byId(handle.configOptions, "allow_all").currentValue, permsBefore, "the permissions are left alone");
  assert.equal(await timed("rename", () => handle.rename(NAME)), NAME);
  await until(() => updates().some((u) => u.sessionUpdate === "session_info_update" && u.title === NAME), 5000, "the title of the rename");
  assert.deepEqual(await timed("prompt change", () => handle.setPrompt("A live smoke test of copilot-relay, changed.")), { applied: true });
  const secondDir = runDirs();
  assert.equal(secondDir.length, 1, "the old prompt folder is gone");
  assert.notEqual(secondDir[0], firstDir[0], "a prompt change is a new folder");
  // the model, before any turn (4.5): Copilot cancels every switch until the session's model catalog is resolved
  // ([run] CLI 1.0.119); the backend lists the session's models first (a fetch, no model request). "Default" is no
  // model to go back to: the session is deleted at its close
  const target = models.find((v) => v !== "auto") ?? models[0];
  const catalogReady = async () => (await sdkSessions.get(id).rpc.model.startupAdmission({})).catalogReady;
  assert.equal(await catalogReady(), false, "Copilot now resolves a new session's model catalog by itself: the backend's list before a switch (design 4.5) may go");
  const switched = await timed(`model ${target} (the session's models listed first)`, () => handle.setConfigOption("model", target));
  assert.equal(byId(switched, "model").currentValue, target, "a model chosen before the first turn applies");
  await until(() => updates().some((u) => u.sessionUpdate === "config_option_update" && byId(u.configOptions, "model")?.currentValue === target), 5000, "the config_option_update of the model");
  assert.equal(handle.capabilities.liveContextTier, true, "the model is known now: the tier can change live");
  assert.equal(await catalogReady(), true, "the backend resolved the session's model catalog");
  assert.deepEqual(seen.filter(([k]) => k !== "update"), [], "no notice, permission, exit, tier or busy");
  assert.deepEqual(updates().filter((u) => /_chunk$|^tool_call|^plan$/.test(u.sessionUpdate)), [], "no content after the free changes: no turn started");

  // a session without a turn is not in the list, also while it is open (measured, design 4.6, backlog A1)
  const listed = await backend.listSessions();
  assert.equal(listed.sessions.some((s) => s.sessionId === id), false, `Copilot now lists a session without a turn: ${A1}`);
  assert.equal(pids.length, 1, "one runtime");
  for (const pid of treeOf(pids[0])) tree.add(pid);

  // ---- close (4.6): a session without a turn is deleted by its close -----------------------------------------------
  const folder = folderOf(id);
  assert.equal(existsSync(folder), true, "Copilot made the session's folder at the create");
  await timed("close (a disconnect and the delete)", () => handle.close());
  await sleep(200);
  assert.equal(handle.exited, true);
  assert.deepEqual(seen.filter(([k]) => k === "exit"), [], "a close is no exit");
  assert.equal(backend._openCount(), 0);
  assert.deepEqual(runDirs(), [], "the prompt folder went with the close");
  assert.ok(leases.every((l) => l.released), "every lease given back");
  assert.deepEqual(deletes, ["ok"], "the close deleted the session: it had no turn");
  assert.equal(existsSync(folder), false, "Copilot removed its folder");

  // ---- open (4.6): the session is created again with the same id, nothing replayed -----------------------------------
  const reopened = await timed("open (the check of its persisted events, a create with the same id)", () => backend.openSession({ ...params, sessionId: id }));
  handles.push(reopened);
  assert.equal(reopened.sessionId, id, "the same id");
  const seenAgain = [];
  for (const kind of ["update", "permission", "notice", "exit", "tier", "busy"]) reopened.on(kind, (p) => seenAgain.push([kind, p]));
  const updatesAgain = () => seenAgain.filter(([k]) => k === "update").map(([, u]) => u);
  const startedAgain = await timed("start of the session created again (the mode and the name set again)", () => reopened.start());
  assert.deepEqual(startedAgain.configOptions, reopened.configOptions);
  assert.deepEqual(updatesAgain().filter((u) => /_chunk$|^tool_call|^plan$/.test(u.sessionUpdate)), [], "nothing replayed");
  assert.equal(byId(reopened.configOptions, "mode").currentValue, "interactive", "the mode it had");
  assert.equal(byId(reopened.configOptions, "model").currentValue, target, "the model it had (its catalog listed again: a new session)");
  await until(() => updatesAgain().some((u) => u.sessionUpdate === "session_info_update" && u.title === NAME), 5000, "the name set again");
  assert.deepEqual(seenAgain.filter(([k]) => k !== "update"), [], "no notice, permission, exit, tier or busy");
  assert.equal(existsSync(folder), true, "Copilot made the folder again");
  assert.equal((await backend.listSessions()).sessions.some((s) => s.sessionId === id), false, `still not listed: no turn (${A1})`);
  assert.equal(pids.length, 1, "on the runtime of the open's command");
  await timed("close of the session created again (and its delete)", () => reopened.close());
  assert.deepEqual(deletes, ["ok", "ok"], "its close deleted it again");
  assert.equal(existsSync(folder), false, "Copilot removed its folder again");
  assert.equal(backend._openCount(), 0);
  assert.deepEqual(runDirs(), []);
  assert.ok(leases.every((l) => l.released), "every lease given back");

  // ---- Copilot's own behaviour before the first turn (backlog A1), on a session made on the runtime itself -----------
  const raw = await runtime.acquire(settings.command);
  let rawId;
  try {
    const session = await raw.client.createSession(sessionOptions({ cwd, onEvent: () => {}, create: true }));
    rawId = session.sessionId;
    const rawListed = async () => (await raw.client.rpc.sessions.list({ source: "local" })).sessions.some((s) => s.sessionId === rawId);
    assert.equal(await rawListed(), false, `Copilot now lists a session without a turn while it is open: ${A1}`);
    await session.disconnect();
    assert.equal(await rawListed(), false, `Copilot now lists a session without a turn after its disconnect: ${A1}`);
    assert.equal(existsSync(folderOf(rawId)), true, `Copilot no longer keeps the folder of a session without a turn: ${A1}`);
    const refused = await timed("resume (refused)", () =>
      raw.client.resumeSession(rawId, sessionOptions({ cwd, onEvent: () => {} })).then(
        (s) => (Promise.resolve().then(() => s.disconnect()).catch(() => {}), null),
        (e) => e,
      ),
    );
    assert.ok(refused instanceof Error, `Copilot now resumes a session without a turn: the close need not delete it, ${A1}`);
    // the measured refusal only: a resume that fails for another reason (a hang, a lost connection) is not this case
    assert.match(refused.message, /Failed to load session events: Session not found/, `the resume failed for another reason than A1: ${refused.message}`);
    // the words the recreate's check reads (design 4.6): with others, the open of a session closed before its first
    // turn fails instead of creating it again
    assert.equal(await noJournal(raw.client, rawId), true, "the words of readPersistedEvents for a session without a turn changed");
  } finally {
    raw.release();
  }
  assert.equal(typeof rawId, "string");

  // ---- delete (7) -------------------------------------------------------------------------------------------------
  assert.deepEqual(await timed("delete", () => backend.delete(rawId, { command: settings })), { leftover: null, store: {} });
  assert.deepEqual(deletes, ["ok", "ok", "ok"], "Copilot deleted it");
  assert.equal(existsSync(folderOf(rawId)), false, "Copilot removed the session's folder");
  const after = await runtime.acquire(settings.command);
  try {
    assert.equal(await noJournal(after.client, rawId), true, "the words of readPersistedEvents for a deleted session changed");
  } finally {
    after.release();
  }

  // ---- open (4.1): an id the backend did not close before its first turn is resumed; Copilot refuses, nothing is left
  const opened = await timed("open (refused)", () =>
    backend.openSession({ ...params, sessionId: rawId }).then(
      (h) => {
        handles.push(h);
        return h;
      },
      (e) => e,
    ),
  );
  assert.ok(opened instanceof Error, "Copilot resumed a session it had deleted");
  assert.match(opened.message, /Session not found/, `the open failed for another reason: ${opened.message}`);
  assert.equal(backend._openCount(), 0, "no handle of a failed open");
  assert.deepEqual(runDirs(), [], "no prompt folder of a failed open");
  assert.ok(leases.every((l) => l.released), "every lease given back");

  assert.deepEqual(await backend.delete(rawId, { command: settings }), { leftover: null, store: {} }, "a session Copilot no longer has counts as deleted");
  assert.deepEqual(deletes, ["ok", "ok", "ok", "refused"]);
  assert.ok(leases.every((l) => l.released), "every lease given back");
  assert.deepEqual([...created].sort(), [id, rawId].sort(), "the test created two sessions (one of them twice)");

  // the check's other side (design 4.6): a stored session answers readPersistedEvents, so an open of a remembered id
  // that Copilot stored meanwhile resumes it instead of creating it again over its history. A session named at its
  // create is stored at its disconnect (measured): no turn, no model request
  const stored = await runtime.acquire(settings.command);
  let storedId;
  try {
    const session = await stored.client.createSession(sessionOptions({ cwd, name: `${NAME} (stored)`, onEvent: () => {}, create: true }));
    storedId = session.sessionId;
    await session.disconnect();
    assert.equal(await noJournal(stored.client, storedId), "it answered", "a stored session no longer answers readPersistedEvents: the recreate's check would take it for one without a turn and create it again over its history");
    // two resumes of it on one client, the first one disconnected: the second one's session is gone too (design 4.6)
    const first = await timed("resume (first)", () => stored.client.resumeSession(storedId, sessionOptions({ cwd, onEvent: () => {} })));
    const second = await timed("resume (second)", () => stored.client.resumeSession(storedId, sessionOptions({ cwd, onEvent: () => {} })));
    await timed("disconnect (first)", () => first.disconnect());
    const ended = await second.rpc.model.getCurrent().then(() => "it answered", (e) => String(e?.message ?? e));
    assert.match(ended, /Session not found/, "a disconnect no longer ends another resume of the id on the same client: the backend's close could disconnect a dropped open again (sdk-backend.mjs heldElsewhere)");
    t.diagnostic(`the second resume's call after the first one's disconnect: ${ended.replace(storedId, "<id>")}`);
    await second.disconnect().catch(() => {});
    await stored.client.deleteSession(storedId);
  } finally {
    stored.release();
  }
  assert.equal(existsSync(folderOf(storedId)), false, "Copilot removed the stored session's folder");
  assert.deepEqual(deletes, ["ok", "ok", "ok", "refused", "ok"]);
  assert.equal(pids.length, 1, "one runtime for the list, the creates, the opens and the deletes");

  // ---- the runtime's stop: no process of this test is left ---------------------------------------------------------
  for (const pid of treeOf(pids[0])) tree.add(pid);
  if (process.platform === "win32") assert.ok(tree.size >= 2, "the shell and Copilot under it");
  t.diagnostic(`the runtime's process tree: ${tree.size} processes`);
  await timed("stop, until no process of the runtime runs", async () => {
    await backend.stopAll();
    await until(() => [...tree].every((pid) => !alive(pid)), 15_000, "the runtime's processes to end").catch(() => {});
  });
  assert.equal(rt.size(), 0);
  assert.deepEqual([...tree].filter(alive), [], "no process of the runtime is left");
});
