#!/usr/bin/env node
// Prompt-cache TTL and compaction cost, as the Copilot CLI records them.
//
//   node cache-ttl.mjs                      free: scans the session history in COPILOT_HOME, sends nothing
//   node cache-ttl.mjs --live               lists the models the live test can use, sends nothing (needs `npm install`)
//   node cache-ttl.mjs --quota              free: billing mode of the account (account.getQuota; needs `npm install`)
//   node cache-ttl.mjs --live --model <id>  two prompts and the cache keeper's compaction through the SDK, in a
//                                           temporary folder (2 premium requests × the model multiplier, and the
//                                           compaction's AI credits)
//
// The live test runs a session the way the app does: the app's runtime start (electron/copilot-runtime.mjs: the
// Copilot command in headless TCP mode), its session options (electron/backend/sdk-options.mjs) and the keeper's
// compaction (history.compact with the instructions of electron/cache-keeper.mjs). It was ported from ACP to the SDK
// on 2026-12-04 and has NOT been run against Copilot since (a run costs premium requests).
//
// Options: --sessions <n> (newest sessions scanned, default 300), --cli <command> (the Copilot command, as in the
// app's Settings; default COPILOT_PATH, then "copilot"), --keep (keep the test session). The report goes to
// results/cache-ttl-<time>.md (ignored by git). It holds model names, numbers and endpoints only: no prompts, no
// answers, no file names.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanText, resolveCli, sleep, withTimeout } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : def;
};
const copilotHome = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
const stateDir = path.join(copilotHome, "session-state");
const out = [];
const say = (line = "") => {
  console.log(line);
  out.push(line);
};

// ---------------------------------------------------------------------------------------------------------------
// Reading events.jsonl

const WANTED = /"type":"(session\.usage_checkpoint|session\.compaction_start|session\.compaction_complete|user\.message|assistant\.turn_start|session\.shutdown)"/;

function readEvents(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split("\n")) {
    if (!WANTED.test(line)) continue; // skip the big lines (system prompt, messages) without parsing them
    try {
      events.push(JSON.parse(line));
    } catch {}
  }
  return events;
}

/** Facts from one session's events: TTL per model, endpoints, and the cost of each compaction. */
function analyse(events) {
  const ttl = []; // { model, ttl, observed }
  const endpoints = []; // { model, vendor, api_endpoint, marks }
  const compactions = []; // { trigger, model, premiumDelta, aiuDelta, ownAiu, clean }
  const prices = []; // { model, type, per1M } nano-AIU per 1M tokens, from the compaction calls
  const spend = []; // { id, month, premium, aiu }: what each checkpoint added since the one before
  let last = null; // last checkpoint
  let open = null; // compaction in progress
  let turnSinceCheckpoint = false; // a user turn after `last`: its premium request lands in the next checkpoint
  for (const e of events) {
    const d = e.data ?? {};
    if (e.type === "session.usage_checkpoint") {
      if (e.timestamp) {
        const premium = (d.totalPremiumRequests ?? 0) - (last?.totalPremiumRequests ?? 0);
        const aiu = ((d.totalNanoAiu ?? 0) - (last?.totalNanoAiu ?? 0)) / 1e9;
        spend.push({ id: e.id, month: e.timestamp.slice(0, 7), premium, aiu });
      }
      for (const m of d.modelCacheState ?? []) {
        const observed = m.cacheExpiresAt && e.timestamp ? Math.round((Date.parse(m.cacheExpiresAt) - Date.parse(e.timestamp)) / 1000) : null;
        ttl.push({ model: m.modelId, ttl: m.cacheTtlSeconds, observed });
      }
      for (const p of d.promptCacheBreakState ?? []) {
        for (const [model, v] of Object.entries(p.models ?? {})) {
          const c = v?.cache_config ?? {};
          endpoints.push({ model, vendor: v?.vendor, api_endpoint: v?.api_endpoint, marks: `system=${c.marks_system_prompt} conversation=${c.marks_conversation}` });
        }
      }
      if (open?.complete) {
        const before = open.before;
        compactions.push({
          ...open.complete,
          premiumDelta: before ? (d.totalPremiumRequests ?? 0) - (before.totalPremiumRequests ?? 0) : null,
          aiuDelta: before ? (d.totalNanoAiu ?? 0) - (before.totalNanoAiu ?? 0) : null,
          clean: open.clean,
        });
        open = null;
      }
      last = d;
      turnSinceCheckpoint = false;
    } else if (e.type === "session.compaction_start") {
      // clean = no user turn between the checkpoint before and the one after (a threshold compaction often runs
      // inside a turn, whose premium request would otherwise be counted as the compaction's)
      open = { before: last, clean: !turnSinceCheckpoint, complete: null };
    } else if (e.type === "session.compaction_complete") {
      const used = d.compactionTokensUsed ?? {};
      for (const t of used.copilotUsage?.tokenDetails ?? []) {
        if (t?.batchSize) prices.push({ model: t.model ?? used.model ?? "?", type: t.tokenType, per1M: Math.round((t.costPerBatch * 1_000_000) / t.batchSize) });
      }
      const entry = { trigger: d.trigger ?? "?", model: used.model ?? d.behaviorModelId ?? "?", ownAiu: used.copilotUsage?.totalNanoAiu ?? null, success: d.success };
      if (open) open.complete = entry;
      else compactions.push({ ...entry, premiumDelta: null, aiuDelta: null, clean: false });
    } else if (e.type === "user.message" || e.type === "assistant.turn_start") {
      turnSinceCheckpoint = true;
      if (open) open.clean = false; // a turn between the checkpoints: the deltas are not the compaction's alone
    } else if (e.type === "session.shutdown" && open?.complete) {
      const s = d.accountingSnapshot ?? {};
      const before = open.before;
      compactions.push({
        ...open.complete,
        premiumDelta: before ? (s.totalPremiumRequestCost ?? 0) - (before.totalPremiumRequests ?? 0) : null,
        aiuDelta: before ? (s.totalNanoAiu ?? 0) - (before.totalNanoAiu ?? 0) : null,
        clean: open.clean,
      });
      open = null;
    }
  }
  if (open?.complete) compactions.push({ ...open.complete, premiumDelta: null, aiuDelta: null, clean: false });
  return { ttl, endpoints, compactions, prices, spend };
}

const count = (items, key) => {
  const m = new Map();
  for (const i of items) {
    const k = key(i);
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
};

function report(results, title) {
  const ttl = results.flatMap((r) => r.ttl);
  const endpoints = results.flatMap((r) => r.endpoints);
  const compactions = results.flatMap((r) => r.compactions);
  const prices = results.flatMap((r) => r.prices ?? []);
  // a forked session carries copies of its parent's checkpoints (same event ids): count each checkpoint once
  const seenIds = new Set();
  const spend = results.flatMap((r) => r.spend ?? []).filter((x) => !x.id || (!seenIds.has(x.id) && seenIds.add(x.id)));

  say(`## ${title}`);
  say();
  say("### Cache TTL per model (session.usage_checkpoint → modelCacheState)");
  say();
  if (!ttl.length) say("No checkpoint with modelCacheState found (the CLI version may not record it).");
  else {
    say("Negative differences are stale entries: a checkpoint written after the cache had already expired.");
    say();
    say("| model | cacheTtlSeconds | expiresAt − checkpoint time (s), fresh | stale | checkpoints |");
    say("|---|---|---|---|---|");
    for (const [k, n] of count(ttl, (t) => `${t.model}|${t.ttl}`)) {
      const [model, t] = k.split("|");
      const all = ttl.filter((x) => x.model === model && String(x.ttl) === t && x.observed != null).map((x) => x.observed);
      const obs = all.filter((o) => o >= 0);
      const range = obs.length ? `${Math.min(...obs)}–${Math.max(...obs)}` : "–";
      say(`| ${model} | ${t} | ${range} | ${all.length - obs.length} | ${n} |`);
    }
  }
  say();
  say("### Where the requests go (promptCacheBreakState)");
  say();
  if (!endpoints.length) say("None recorded.");
  else {
    say("| model | vendor | api_endpoint | cache marks | checkpoints |");
    say("|---|---|---|---|---|");
    for (const [k, n] of count(endpoints, (e) => `${e.model}|${e.vendor}|${e.api_endpoint}|${e.marks}`)) say(`| ${k.split("|").join(" | ")} | ${n} |`);
  }
  say();
  say("### Monthly totals (sum of what each checkpoint added, by UTC month)");
  say();
  if (!spend.length) say("None recorded.");
  else {
    say("Compare with `usedRequests` of the premium_interactions pool (`--quota`): the column that matches it is the unit of the pool.");
    say();
    say("| month | premium requests | AI credits (AIU) | checkpoints |");
    say("|---|---|---|---|");
    const months = [...new Set(spend.map((x) => x.month))].sort().slice(-4);
    for (const m of months) {
      const rows = spend.filter((x) => x.month === m);
      const sum = (k) => rows.reduce((a, x) => a + (x[k] > 0 ? x[k] : 0), 0);
      say(`| ${m} | ${Math.round(sum("premium"))} | ${Math.round(sum("aiu"))} | ${rows.length} |`);
    }
  }
  say();
  say("### Token prices of the compaction calls (nano-AIU per 1M tokens)");
  say();
  if (!prices.length) say("None recorded.");
  else {
    say("| model | input | cache_read | cache_write | output | calls |");
    say("|---|---|---|---|---|---|");
    for (const model of [...new Set(prices.map((p) => p.model))]) {
      const of = (type) => [...new Set(prices.filter((p) => p.model === model && p.type === type).map((p) => p.per1M))].join(" / ") || "–";
      say(`| ${model} | ${of("input")} | ${of("cache_read")} | ${of("cache_write")} | ${of("output")} | ${prices.filter((p) => p.model === model && p.type === "input").length} |`);
    }
  }
  say();
  say("### Compactions (premium requests and AI units around each one)");
  say();
  if (!compactions.length) say("No compaction found.");
  else {
    const row = (c) => say(`| ${c.trigger} | ${c.model} | ${c.success} | ${c.premiumDelta ?? "?"} | ${c.aiuDelta ?? "?"} | ${c.ownAiu ?? "?"} |`);
    const head = () => {
      say("| trigger | model | success | premium Δ | nano-AIU Δ | nano-AIU of the call |");
      say("|---|---|---|---|---|---|");
    };
    const clean = compactions.filter((c) => c.clean && c.premiumDelta != null);
    say("Summary (clean = no user turn between the checkpoints around the compaction, so the Δ is the compaction's own):");
    say();
    say("| trigger | all | clean | clean with premium Δ > 0 |");
    say("|---|---|---|---|");
    for (const [trigger, n] of count(compactions, (c) => c.trigger)) {
      const cl = clean.filter((c) => c.trigger === trigger);
      say(`| ${trigger} | ${n} | ${cl.length} | ${cl.filter((c) => c.premiumDelta > 0).length} |`);
    }
    say();
    say(`Clean compactions (${clean.length}):`);
    say();
    if (clean.length) {
      head();
      clean.forEach(row);
    } else say("None.");
    say();
    // every trigger: the keeper's compactions carry none ("?"), a threshold compaction often runs inside a turn
    const unclean = compactions.filter((c) => !clean.includes(c));
    say(`Compactions that are not clean (${unclean.length}: a turn in between, so the Δ includes that turn, or no checkpoint after them, so the Δ is unknown):`);
    say();
    if (!unclean.length) say("None.");
    for (const [trigger, n] of count(unclean, (c) => c.trigger)) {
      say(`Trigger ${trigger} (${n}${n > 20 ? ", the first 20" : ""}):`);
      say();
      head();
      unclean.filter((c) => c.trigger === trigger).slice(0, 20).forEach(row);
      say();
    }
  }
  say();
}

// ---------------------------------------------------------------------------------------------------------------
// Free scan

function scan() {
  const limit = Number(value("sessions", "300"));
  let dirs = [];
  try {
    dirs = fs.readdirSync(stateDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(stateDir, d.name, "events.jsonl")).filter((f) => fs.existsSync(f));
  } catch (e) {
    say(`Cannot read ${stateDir}: ${e.message}`);
    return;
  }
  dirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const picked = dirs.slice(0, limit);
  const results = picked.map((f) => analyse(readEvents(f)));
  report(results, `Session history: ${picked.length} of ${dirs.length} sessions in ${stateDir}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The SDK, for --quota and --live (installed in this folder by `npm install`)

async function loadSdk() {
  try {
    return await import("@microsoft/copilot-sdk");
  } catch (e) {
    throw new Error(`Cannot load @microsoft/copilot-sdk (run \`npm install\` in scripts/sdk-probe first): ${e.message}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Billing mode (account.getQuota through the SDK)

async function quota() {
  const sdk = await loadSdk();
  const cli = resolveCli(value("cli"));
  // the SDK spawns a file directly: the CLI executable, or the JavaScript entry behind an npm shim (copilot.cmd)
  const file = cli.executable ?? cli.script;
  const runtime = file ? sdk.RuntimeConnection.forSpawnedStdio({ path: file }) : sdk.RuntimeConnection.forSpawnedStdio({});
  const client = new sdk.CopilotClient({ mode: "coding-agent", runtime });
  say("## Billing mode (account.getQuota)");
  say();
  say(`Runtime: ${file ?? "the one bundled with the SDK (no Copilot CLI file found)"}`);
  try {
    await withTimeout(client.start(), 90_000, "client.start()");
    const answer = await withTimeout(client.rpc.account.getQuota({}), 30_000, "account.getQuota");
    const pools = answer?.quotaSnapshots ?? {};
    const other = Object.keys(answer ?? {}).filter((k) => k !== "quotaSnapshots");
    if (other.length) say(`Other fields in the answer: ${other.join(", ")}`);
    say();
    const names = Object.keys(pools);
    if (!names.length) {
      say("The answer holds no quota pools.");
      return;
    }
    // every field of every pool: they are counters, flags and the reset date
    const fields = [...new Set(names.flatMap((n) => Object.keys(pools[n] ?? {})))];
    say(`| field | ${names.join(" | ")} |`);
    say(`|---|${names.map(() => "---").join("|")}|`);
    for (const f of fields) say(`| ${f} | ${names.map((n) => (typeof pools[n]?.[f] === "object" ? JSON.stringify(pools[n][f]) : String(pools[n]?.[f] ?? "–"))).join(" | ")} |`);
    say();
    const metered = names.filter((n) => pools[n]?.entitlementRequests > 0 || pools[n]?.isUnlimitedEntitlement || pools[n]?.usedRequests > 0);
    const tokens = metered.filter((n) => pools[n]?.tokenBasedBilling === true);
    say(`Pools in use: ${metered.join(", ") || "none"}; with tokenBasedBilling = true: ${tokens.join(", ") || "none"}.`);
    say("To tell the unit of a pool, compare its usedRequests with the monthly totals of the free scan (`node cache-ttl.mjs`).");
  } finally {
    await withTimeout(client.stop(), 25_000, "client.stop()").catch(() => client.forceStop().catch(() => {}));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Live test through the SDK, run as the app runs a session and the cache keeper's compaction

/** Resolves true once `file` holds `text`, false after `ms`. */
async function fileHolds(file, text, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
    try {
      if (fs.readFileSync(file, "utf8").includes(text)) return true;
    } catch {}
  }
  return false;
}

async function live() {
  const sdk = await loadSdk();
  // the app's own modules, loaded here only: the free scan and --quota do not need them
  const { createCopilotRuntime } = await import("../../electron/copilot-runtime.mjs");
  const { resolveCommand } = await import("../../electron/copilot-command.mjs");
  const { sessionOptions } = await import("../../electron/backend/sdk-options.mjs");
  const { compactText } = await import("../../electron/cache-keeper.mjs");
  const command = value("cli") ?? resolveCommand({ envPath: process.env.COPILOT_PATH }).command;
  const model = value("model");
  const keep = flag("keep");
  const runtime = createCopilotRuntime({ loadSdk: () => sdk });
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-relay-cache-ttl-"));
  let lease = null;
  let session = null;
  let sessionId = null;
  // Ctrl+C or a stop skips the finally below: the test session would stay in session-state, and on macOS and Linux the
  // runtime, started detached as the app starts it, would keep running. A second signal does not wait for the delete.
  let interrupted = false;
  const onSignal = async (signal) => {
    if (!interrupted) {
      interrupted = true;
      say(`Interrupted (${signal}): deleting the test session and stopping Copilot.`);
      if (lease && sessionId && !keep) await withTimeout(lease.client.deleteSession(sessionId), 5_000, "deleteSession").catch(() => {});
    }
    runtime.killAllSync();
    cleanup(ws, sessionId && !keep ? path.join(stateDir, sessionId) : null);
    process.exit(signal === "SIGTERM" ? 143 : 130);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  say("## Live test through the SDK");
  say();
  say(`Copilot command: ${cleanText(command)}`);
  try {
    lease = await withTimeout(runtime.acquire(command), 120_000, "start the Copilot runtime");
    const { client } = lease;
    const status = await withTimeout(client.getStatus(), 20_000, "getStatus").catch(() => null);
    say(`Runtime: ${status?.version ?? "?"}, protocol ${status?.protocolVersion ?? "?"}`);
    const models = await withTimeout(client.listModels(), 60_000, "listModels");
    if (!model) {
      say();
      say("Models (pass one with --model <id>; pick a Claude model to see its TTL):");
      for (const m of models) say(`- ${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ""}`);
      return;
    }
    if (!models.some((m) => m.id === model)) throw new Error(`unknown model ${model}; run with --live alone to list them`);
    // a new session as the app creates it; its permission handler answers no-result, so a tool call would wait for an
    // answer that never comes: the prompts ask for no tool. The id is our own (the SDK takes one), so that a stop
    // during the create still knows which session to remove.
    sessionId = randomUUID();
    session = await withTimeout(client.createSession({ ...sessionOptions({ cwd: ws, onEvent: () => {}, create: true }), sessionId }), 120_000, "createSession");
    // a new session answers every switchTo with status "cancelled" until model.list has resolved its model catalog
    // (measured with CLI 1.0.119; the app's own fix of this is on fix/sdk-model-catalog)
    await withTimeout(session.rpc.model.list({}), 30_000, "model.list");
    const switched = await withTimeout(session.rpc.model.switchTo({ modelId: model, requireAvailable: true }), 60_000, "model.switchTo");
    if (switched?.status !== undefined && switched.status !== "applied") throw new Error(`model.switchTo did not apply ${model}: ${switched.message ?? switched.status}`);
    say(`Model: ${model}`);
    // the second turn reads the cache of the first: only then does the CLI reliably record modelCacheState.
    // sendAndWait is session.send() and the wait for session.idle that the app does itself
    for (const word of ["alpha", "beta"]) {
      const t0 = Date.now();
      await withTimeout(session.sendAndWait({ prompt: `Reply with the single word: ${word}. Do not use any tools.` }, 300_000), 310_000, `turn ${word}`);
      say(`Turn ${word}: ${Date.now() - t0} ms`);
    }
    // the cache keeper's compaction (compact() in electron/backend/sdk-backend.mjs)
    const t0 = Date.now();
    const done = await withTimeout(session.rpc.history.compact({ customInstructions: compactText({ parent: false }) }), 300_000, "history.compact");
    say(`history.compact: success=${done?.success}, ${Date.now() - t0} ms, tokensRemoved=${done?.tokensRemoved ?? "?"}, messagesRemoved=${done?.messagesRemoved ?? "?"}`);
    await withTimeout(session.disconnect(), 30_000, "session.disconnect()");
    session = null;
    // no checkpoint follows the compaction: its premium Δ comes from the session.shutdown the disconnect writes
    const file = path.join(stateDir, sessionId, "events.jsonl");
    if (!(await fileHolds(file, '"session.shutdown"', 15_000))) say("No session.shutdown in events.jsonl 15 s after the disconnect: the compaction's premium Δ stays unknown (?).");
    say();
    report([analyse(readEvents(file))], `Test session ${sessionId}`);
  } finally {
    if (session) await withTimeout(session.disconnect(), 30_000, "session.disconnect()").catch(() => {});
    // the app deletes a session with deleteSession; what it leaves behind is removed by cleanup(). A session that was
    // never stored (no turn) has nothing to delete: its refusal is not reported.
    if (lease && sessionId && !keep) {
      await withTimeout(lease.client.deleteSession(sessionId), 30_000, "deleteSession").catch((e) => {
        if (fs.existsSync(path.join(stateDir, sessionId))) say(`deleteSession failed (${cleanText(e.message, 200)}): the session's folder is removed by hand; Copilot's session-store.db may keep its rows.`);
      });
    }
    lease?.release();
    await withTimeout(runtime.stopAll(), 20_000, "stop the Copilot runtime").catch(() => {});
    runtime.killAllSync();
    cleanup(ws, sessionId && !keep ? path.join(stateDir, sessionId) : null);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

function cleanup(ws, sessionDir) {
  for (const d of [ws, sessionDir].filter(Boolean)) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch (e) {
      say(`Could not remove ${cleanText(d)}: ${cleanText(e.message)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------

say(`# Cache TTL probe (${new Date().toISOString()}, ${process.platform})`);
say();
try {
  if (flag("quota")) await quota();
  else if (flag("live")) await live();
  else scan();
} catch (e) {
  // a failed runtime start carries the end of Copilot's stderr: home paths, proxy URLs, tokens are cut
  say(`ERROR: ${cleanText(String(e?.message ?? e), 1200)}`);
  process.exitCode = 1;
}
const dir = path.join(here, "results");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `cache-ttl-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
fs.writeFileSync(file, `${out.join("\n")}\n`);
console.log(`\nDone: ${file}`);
process.exit(); // a client or socket of the live test must not keep the script running
