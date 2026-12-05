// Live check of local Ollama models through the real SDK backend (docs/superpowers/specs/2026-12-05-ollama-local-models*).
// Opt-in twice: COPILOT_LIVE_TEST=1, and a local Ollama that answers GET http://127.0.0.1:11434/api/version within 2 s.
// COSTS NO PREMIUM REQUEST: the session's model is switched to a local one before the only turn, and the premium
// `usedRequests` of account.getQuota is asserted unchanged. A turn is never sent to a Copilot model. The model is
// $OLLAMA_LIVE_MODEL (default gemma4:12b); its first turn may take a minute (model load).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBackend } from "../backend/index.mjs";
import { resolveCommand } from "../copilot-command.mjs";
import { createCopilotRuntime } from "../copilot-runtime.mjs";

const LIVE = process.env.COPILOT_LIVE_TEST === "1";
const MODEL = process.env.OLLAMA_LIVE_MODEL || "gemma4:12b";
const PASSWORD = "plum-giraffe-4417";

async function ollamaUp() {
  try {
    const r = await fetch("http://127.0.0.1:11434/api/version", { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}
const skip = !LIVE ? "set COPILOT_LIVE_TEST=1 to run it" : (await ollamaUp()) ? false : "Ollama does not answer on 127.0.0.1:11434";

const copilotHome = () => process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");

test("live: a local Ollama model answers a turn with a tool call, no premium request", { skip, timeout: 600_000 }, async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sdk-backend-local-live-"));
  const cwd = path.join(tmp, "work");
  mkdirSync(cwd);
  writeFileSync(path.join(cwd, "secret.txt"), `The password is ${PASSWORD}\n`);

  const rt = createCopilotRuntime({ spawn: (...a) => spawn(...a) });
  const settings = resolveCommand({ envPath: process.env.COPILOT_PATH });
  const backend = createBackend({
    runtime: rt,
    settingsCommand: () => settings,
    promptRoot: path.join(tmp, "prompts"),
    localModels: () => ({ enabled: true }),
  });
  let handle = null;
  t.after(async () => {
    const id = handle?.sessionId;
    await handle?.close().catch(() => {});
    if (id) {
      try {
        await backend.delete(id, { command: settings });
      } catch (e) {
        console.warn(`[live] could not delete the test's session ${id}: ${e?.message ?? e}`);
      }
      if (existsSync(path.join(copilotHome(), "session-state", id))) console.warn(`[live] session folder of ${id} is still there`);
    }
    await backend.stopAll().catch(() => {});
    rt.killAllSync();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const used = async () => {
    const q = await rt.withClient({ command: settings.command, deadlineMs: 15_000 }, (client) => client.rpc.account.getQuota({}));
    return q.quotaSnapshots?.premium_interactions?.usedRequests;
  };
  const usedBefore = await used();
  assert.ok(Number.isFinite(usedBefore), `the premium counter is readable: ${usedBefore}`);
  t.diagnostic(`premium usedRequests before: ${usedBefore}`);

  handle = await backend.createSession({ cwd, command: settings, tier: "default", tierOf: () => "default", promptText: "A live test of local models.", relay: null });
  const seen = [];
  const answered = [];
  handle.on("update", (u) => seen.push(u));
  handle.on("permission", (card) => {
    answered.push(card.toolCall?.kind);
    t.diagnostic(`permission: ${card.toolCall?.kind} ${card.toolCall?.title}`);
    const reject = card.options?.find((o) => o.kind === "reject_once")?.optionId ?? "reject_once";
    // only reads are approved; a shell command is refused with a hint, so the model tries the read tool
    if (card.toolCall?.kind === "read") handle.answerPermission(card.reqId, "allow_once");
    else handle.answerPermission(card.reqId, reject, "Shell commands are not allowed. Use the read tool on secret.txt.");
  });
  await handle.start();

  assert.ok(Array.isArray(handle.localModels) && handle.localModels.length > 0, "local models were discovered");
  const local = handle.localModels.find((m) => m.id.endsWith(`/${MODEL}`));
  assert.ok(local, `${MODEL} is among ${handle.localModels.map((m) => m.id)}`);
  const modelOpt = handle.configOptions.find((o) => o.id === "model");
  assert.ok(modelOpt, "the model option exists");
  assert.ok(modelOpt.options.some((o) => o.value === local.id), "the model option offers the local id");
  t.diagnostic(`local model: ${local.id}`);

  const opts = await handle.setConfigOption("model", local.id);
  assert.equal(opts.find((o) => o.id === "model").currentValue, local.id, "switched to the local model");

  const start = Date.now();
  const stop = await handle.prompt([{ type: "text", text: "Read secret.txt and answer with the password" }]);
  t.diagnostic(`turn: ${Date.now() - start} ms, stop ${stop}`);
  assert.equal(stop, "end_turn");
  const reply = seen
    .filter((u) => u.sessionUpdate === "agent_message_chunk")
    .map((u) => u.content?.text ?? "")
    .join("");
  t.diagnostic(`reply: ${reply.slice(0, 300)}`);
  assert.ok(reply.includes(PASSWORD), `the reply contains the password: ${reply}`);
  assert.ok(answered.includes("read"), `a read permission was asked: ${answered}`);

  const usedAfter = await used();
  assert.ok(Number.isFinite(usedAfter), `the premium counter is readable after: ${usedAfter}`);
  t.diagnostic(`premium usedRequests after: ${usedAfter}`);
  assert.equal(usedAfter, usedBefore, "no premium request was used");
});
