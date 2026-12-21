// Live test of the session's credit limit (design 2026-12-21-credit-limit) on the real Copilot CLI, through the backend
// of the build. Skipped unless COPILOT_LIVE_TURNS=1. Run this file alone: sdk-backend-live-turns.test.mjs has the same
// switch and costs more.
//   COPILOT_LIVE_TURNS=1 node --test electron/test/sdk-backend-limits-live.test.mjs
//
// IT SPENDS AI CREDITS: one turn on claude-haiku-5.5 ("Reply with the single word
// OK."), measured under 2 credits. The limit is never crossed (30 is the runtime's minimum, far above one such turn).
// A model call on another model stops the turn. Only the sessions this test created are changed or deleted.
//
// What it checks: a limit set on a session without a turn (printed: the events its journal then reads; a readable journal
// is not a stored session: without a turn it is neither listed nor resumed, with a limit or without); a turn under a
// limit of 30; closed and opened again, the handle reports 30 (the live session.resume reaches observeLimit); clearing
// it gives null; a set of 10 is refused with the runtime's words. Printed: the credits used (usage.getMetrics), the
// runtime's version, and the limit a fork of a limited session has.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBackend } from "../backend/index.mjs";
import { resolveCommand } from "../copilot-command.mjs";
import { createCopilotRuntime } from "../copilot-runtime.mjs";

const LIVE = process.env.COPILOT_LIVE_TURNS === "1";
const MODEL = "claude-haiku-5.5";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** true once pred() holds, false after `ms`. */
async function waitFor(pred, ms) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) return false;
    await sleep(25);
  }
  return true;
}
const folderOf = (id) => path.join(process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), "session-state", id);

test("live: the session's credit limit on the real Copilot CLI (spends AI credits: one turn)", { skip: LIVE ? false : "set COPILOT_LIVE_TURNS=1 to run it (this file alone): it spends AI credits", timeout: 300_000 }, async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sdk-backend-limits-live-"));
  const cwd = path.join(tmp, "work");
  mkdirSync(cwd);
  const rt = createCopilotRuntime();
  const created = new Set(); // ids of the sessions this test made
  const resumed = []; // ids of the sessions resumed, in order
  const sdkSessions = new Map(); // id -> the SDK session of its last create or resume
  let client = null;
  let active = null;
  let wrongModel = null;
  const tee = (options) => {
    const onEvent = options?.events?.onEvent;
    if (typeof onEvent !== "function") return options;
    const guard = (event) => {
      const model = event?.type === "assistant.usage" && !event.agentId ? event.data?.model : null;
      if (model && model !== MODEL && !wrongModel) {
        wrongModel = model;
        setImmediate(() => active?.cancel());
      }
      return onEvent(event);
    };
    return { ...options, events: { ...options.events, onEvent: guard } };
  };
  const keep = (session) => (sdkSessions.set(session.sessionId, session), session);
  const runtime = {
    async acquire(command) {
      const l = await rt.acquire(command);
      client = new Proxy(l.client, {
        get(target, key) {
          if (key === "createSession")
            return async (options) => {
              const session = await target.createSession(tee(options));
              created.add(session.sessionId);
              return keep(session);
            };
          if (key === "resumeSession")
            return async (id, options) => {
              const session = await target.resumeSession(id, tee(options));
              resumed.push(id);
              return keep(session);
            };
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return { ...l, client };
    },
    stopAll: () => rt.stopAll(),
  };
  const settings = resolveCommand({ envPath: process.env.COPILOT_PATH });
  const backend = createBackend({ runtime, settingsCommand: () => settings, promptRoot: path.join(tmp, "prompts") });
  const handles = [];
  const start = async (handle) => {
    handles.push(handle);
    handle.on("notice", ({ text }) => t.diagnostic(`notice: ${text}`));
    await handle.start();
    return handle;
  };
  const credits = async (id) => (await sdkSessions.get(id).rpc.usage.getMetrics()).totalNanoAiu / 1e9;
  const snapshotLimit = async (id) => (await sdkSessions.get(id).rpc.metadata.snapshot()).sessionLimits ?? null;

  t.after(async () => {
    for (const h of handles) await h.close().catch(() => {});
    for (const id of created) {
      if (!existsSync(folderOf(id))) continue;
      await backend.delete(id, { command: settings }).catch((e) => console.warn(`[live] could not delete the test's session ${id}: ${e?.message ?? e}`));
      if (existsSync(folderOf(id))) console.warn(`[live] the folder of the test's session ${id} is still in Copilot's session-state`);
    }
    await backend.stopAll().catch(() => {});
    rt.killAllSync();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  let handle = await start(await backend.createSession({ cwd, command: settings }));
  const id = handle.sessionId;
  t.diagnostic(`runtime ${(await client.getStatus()).version}`);
  // before any turn (free)
  assert.deepEqual(await handle.setCreditLimit(30), { limit: 30 });
  await sleep(3000);
  const journal = await client.rpc.sessions.readPersistedEvents({ sessionId: id, max: 50 }).then(
    (r) => (r.events ?? []).map((e) => e.type).join(", "),
    (e) => `not readable (${e?.message ?? e})`,
  );
  t.diagnostic(`the journal after a limit set before the first turn: ${journal}`);

  const set = await handle.setConfigOption("model", MODEL);
  assert.equal(set.find((o) => o.id === "model")?.currentValue, MODEL, "the model set did not apply: no model request");

  active = handle;
  await handle.prompt([{ type: "text", text: "Reply with the single word OK. Do not use any tools." }]);
  assert.equal(wrongModel, null, `the turn ran on ${wrongModel}`);
  t.diagnostic(`credits used after the turn: ${await credits(id)}`);

  const reopen = async (sessionId) => start(await backend.openSession({ sessionId, cwd, command: settings }));
  await handle.close();
  handle = await reopen(id);
  assert.deepEqual(resumed, [id], "the reopen was a resume");
  await waitFor(() => handle.creditLimit === 30, 10_000);
  assert.equal(handle.creditLimit, 30, `after the resume; the snapshot says ${JSON.stringify(await snapshotLimit(id))}`);
  t.diagnostic(`credits used after the resume: ${await credits(id)}`);

  // a fork of the limited session (free: no turn)
  const fork = await client.rpc.sessions.fork({ sessionId: id, name: "Fork of the credit limit live test" });
  assert.ok(fork?.sessionId, "the fork has an id");
  created.add(fork.sessionId);
  const forked = await reopen(fork.sessionId);
  await waitFor(() => forked.creditLimit !== null, 5000);
  t.diagnostic(`a fork of a session limited to 30: creditLimit ${forked.creditLimit}, snapshot ${JSON.stringify(await snapshotLimit(fork.sessionId))}, credits used ${await credits(fork.sessionId)}`);
  await forked.close();

  assert.deepEqual(await handle.setCreditLimit(null), { limit: null });
  assert.equal(await snapshotLimit(id), null);
  await assert.rejects(handle.setCreditLimit(10), /Minimum session limit is 30/);
  assert.equal(handle.creditLimit, null);
  t.diagnostic(`credits used by the session at the end: ${await credits(id)}`);
});
