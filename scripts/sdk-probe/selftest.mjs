#!/usr/bin/env node
// Runs the migration scenarios against a fake SDK, to catch crashes in the scenarios themselves before a real
// (paid) run. It proves nothing about Copilot: the fake answers the way the type definitions suggest.
//
//   node selftest.mjs [--only a,b] [--verbose]
//
// Needs no `npm install`, no Copilot CLI and no network. Exit code 1 when a scenario throws.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { G, Skip } from "./core.mjs";
import { cleanText, errorInfo, isWin, rmrf, sleep } from "./lib.mjs";
import { migrationScenarios } from "./scenarios-migration.mjs";

const { values: opt } = parseArgs({ options: { only: { type: "string" }, verbose: { type: "boolean", default: false } } });

// ---------------------------------------------------------------------------------------------------------------
// The fake SDK

let counter = 0;
const uid = (p) => `${p}-${++counter}`;
const states = new Map(); // sessionId -> shared state of a session (as the runtime and the disk hold it)
const stateDir = (id) => path.join(G.copilotHome, "session-state", id);

const unknownCalls = new Set(); // RPC paths the fake has no handler for: a misspelt name in a scenario shows up here

/** Any path of calls answers `{}` unless `handlers["a.b"]` exists. */
function rpcProxy(handlers, prefix = "") {
  return new Proxy(function () {}, {
    get(_t, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      const full = prefix ? `${prefix}.${prop}` : prop;
      return handlers[full] ?? rpcProxy(handlers, full);
    },
    apply: async () => {
      unknownCalls.add(prefix);
      return {};
    },
  });
}

let store = null; // a session-store.db shaped like Copilot's: sessions, a table with a foreign key to it, a search index

function persist(st) {
  if (store && !store.prepare("SELECT 1 FROM sessions WHERE id = ?").get(st.id)) {
    store.prepare("INSERT INTO sessions (id) VALUES (?)").run(st.id);
    store.prepare("INSERT INTO turns (session_id) VALUES (?)").run(st.id);
    store.prepare("INSERT INTO search_index (content, session_id) VALUES ('text', ?)").run(st.id);
  }
  fs.mkdirSync(stateDir(st.id), { recursive: true });
  fs.writeFileSync(path.join(stateDir(st.id), "events.jsonl"), st.stored.map((e) => JSON.stringify(e)).join("\n"));
}

function emit(st, type, data = {}, { ephemeral = false } = {}) {
  const e = { id: uid("ev"), timestamp: new Date().toISOString(), parentId: st.stored.at(-1)?.id ?? null, type, data, ...(ephemeral ? { ephemeral: true } : {}) };
  if (!ephemeral) st.stored.push(e);
  for (const fn of [...st.listeners]) fn(e);
  return e;
}

const codeWords = (st) => st.stored.filter((e) => e.type === "user.message").flatMap((e) => [...String(e.data.content).matchAll(/Remember the code word ([A-Z]+-\d)/g)].map((m) => m[1]));

function instructionWord(st) {
  const texts = [st.options.systemMessage?.content ?? ""];
  for (const dir of st.options.instructions?.directories ?? []) {
    try {
      texts.push(fs.readFileSync(path.join(dir, ".github", "instructions", "session.instructions.md"), "utf8"));
    } catch {}
  }
  return /code word is ([A-Z]+-\d)/.exec(texts.join("\n"))?.[1] ?? "NONE";
}

async function compaction(st) {
  emit(st, "session.compaction_start", { trigger: "manual", currentTokens: 5000 });
  await sleep(50);
  emit(st, "session.compaction_complete", { success: true, preCompactionTokens: 5000, postCompactionTokens: 800, tokensRemoved: 4200, messagesRemoved: 4, summaryContent: "summary", trigger: "manual" });
  emit(st, "session.usage_info", { currentTokens: 800, tokenLimit: 128000, messagesLength: 2 }, { ephemeral: true });
  return { success: true, tokensRemoved: 4200, messagesRemoved: 4, summaryContent: "summary" };
}

/** Asks for a permission the way the runtime does; resolves with the decision, or null when the turn was stopped. */
async function permission(st, request) {
  const requestId = uid("perm");
  emit(st, "permission.requested", { requestId, permissionRequest: request });
  let decision;
  const handler = st.options.permissions?.onRequest;
  const pending = { requestId, request, resolve: null };
  const viaRpc = new Promise((r) => (pending.resolve = r));
  st.pending.set(requestId, pending);
  if (handler) {
    Promise.resolve(handler(request, { sessionId: st.id })).then((r) => r?.kind !== "no-result" && pending.resolve(r));
  }
  decision = await Promise.race([viaRpc, stopped(st)]);
  st.pending.delete(requestId);
  emit(st, "permission.completed", { requestId, result: decision ? { kind: decision.kind === "reject" ? "denied" : "approved" } : { kind: "cancelled" }, toolCallId: request.toolCallId });
  return decision ?? null;
}

/** Resolves (with undefined) when the running turn is aborted or interrupted. */
const stopped = (st) =>
  new Promise((resolve) => {
    const t = setInterval(() => {
      if (st.stop || !st.busy) {
        clearInterval(t);
        resolve(undefined);
      }
    }, 25);
  });

async function tool(st, toolName, args, { kind = "shell", ms = 60, fileEdits, detailedContent } = {}) {
  const toolCallId = uid("call");
  const request =
    kind === "write"
      ? { kind: "write", fileName: args.path, diff: "--- a\n+++ b\n@@\n-old\n+new\n", intention: "edit", canOfferSessionApproval: true, toolCallId }
      : kind === "read"
        ? { kind: "read", path: args.path, intention: "read", toolCallId }
        : { kind: "shell", fullCommandText: args.command, intention: "run", commands: [{ identifier: "node", readOnly: true }], possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: true, toolCallId };
  const decision = await permission(st, request);
  if (!decision) return false;
  emit(st, "tool.execution_start", { toolCallId, toolName, toolTitle: `${toolName} title`, arguments: args, ...(kind === "shell" ? { shellToolInfo: { possiblePaths: [], hasWriteFileRedirection: false } } : {}) });
  const approved = decision.kind !== "reject";
  for (let waited = 0; approved && waited < ms && !st.stop; waited += 20) await sleep(20);
  if (st.stop) return false;
  emit(st, "tool.execution_complete", approved ? { toolCallId, success: true, result: { content: "v24.0.0", ...(detailedContent ? { detailedContent } : {}) }, ...(fileEdits ? { fileEdits } : {}) } : { toolCallId, success: false, error: { message: decision.feedback ?? "denied" } });
  return true;
}

async function runTurn(st, item) {
  st.busy = true;
  st.stop = null;
  st.steered = [];
  const prompt = item.prompt;
  emit(st, "user.message", { content: prompt, messageId: item.id, delivery: item.delivery, attachments: item.attachments });
  emit(st, "assistant.turn_start", { turnId: uid("turn") });
  let reply = /exactly: ([A-Z0-9-]+)/.exec(prompt)?.[1] ?? "ok";
  if (/Write the numbers from 1 to 250/.test(prompt)) {
    emit(st, "assistant.message_delta", { messageId: "m", deltaContent: "1\n" }, { ephemeral: true });
    for (let i = 0; i < 100 && !st.stop; i++) await sleep(30);
    reply = "1\n2\n250";
  } else if (/Run these three shell commands/.test(prompt)) {
    for (const word of ["one", "two", "three"]) if (!st.stop) await tool(st, "powershell", { command: `node -e ${word}` }, { ms: 400 });
  } else if (/one tool call per step/.test(prompt)) {
    await tool(st, "view", { path: "notes.txt" }, { kind: "read" });
    await tool(st, "create", { path: "new.txt" }, { kind: "write", fileEdits: [{ kind: "create", path: "new.txt" }] });
    await tool(st, "edit", { path: "notes.txt" }, { kind: "write", fileEdits: [{ kind: "edit", path: "notes.txt" }], detailedContent: "-old\n+new" });
    await tool(st, "powershell", { command: "node --version" });
  } else if (/leave plan mode/.test(prompt)) {
    emit(st, "session.plan_changed", { operation: "create" });
    emit(st, "session.todos_changed", {});
    const request = { summary: "plan", planContent: "1. a\n2. b\n3. c", actions: ["interactive", "autopilot", "exit_only"], recommendedAction: "interactive", requestId: uid("exit") };
    const handler = st.options.interaction?.onExitPlanModeRequest;
    let answer;
    if (handler) answer = await handler(request, { sessionId: st.id });
    else {
      emit(st, "exit_plan_mode.requested", request);
      answer = await Promise.race([new Promise((r) => (st.exitPlan = r)), stopped(st)]);
    }
    emit(st, "exit_plan_mode.completed", { requestId: request.requestId, approved: answer?.approved });
    if (answer?.approved) st.mode = "interactive";
    reply = answer?.approved ? "implemented" : "PLAN-KEPT";
  } else if (/shell command/.test(prompt)) {
    await tool(st, "powershell", { command: "node --version" });
    reply = `v24.0.0 ${reply === "ok" ? "" : reply}`;
  } else if (/code word did I ask|List every code word/.test(prompt)) {
    reply = codeWords(st).join(", ");
  } else if (/probe code word in your instructions/.test(prompt)) {
    reply = instructionWord(st);
  }
  for (const text of st.steered) reply += ` ${/the word ([A-Z0-9-]+)/.exec(text)?.[1] ?? ""}`;
  let message = null;
  if (st.stop) emit(st, "abort", { reason: "user_initiated" });
  else {
    emit(st, "assistant.message_delta", { messageId: "m", deltaContent: reply }, { ephemeral: true });
    message = emit(st, "assistant.message", { messageId: uid("msg"), content: reply, model: st.model });
    emit(st, "assistant.usage", { model: st.model, inputTokens: 100, outputTokens: 5 }, { ephemeral: true });
    emit(st, "session.usage_info", { currentTokens: 1000 + st.stored.length * 40, tokenLimit: st.tier === "long_context" ? 1000000 : 128000, messagesLength: st.stored.length }, { ephemeral: true });
  }
  emit(st, "assistant.turn_end", { turnId: "t" });
  const dropQueue = st.stop === "abort";
  persist(st);
  st.busy = false;
  if (dropQueue) for (const q of st.queue.splice(0)) q.done(null);
  emit(st, "session.idle", st.stop ? { aborted: true } : {}, { ephemeral: true });
  item.done(message);
  if (st.queue.length) runTurn(st, st.queue.shift());
}

/** Wraps every handler so that it fails once the connection of its client is gone. */
const guarded = (isDead, handlers) =>
  Object.fromEntries(
    Object.entries(handlers).map(([k, fn]) => [
      k,
      async (...a) => {
        if (isDead()) throw new Error("Connection is closed.");
        return fn(...a);
      },
    ]),
  );

function sessionRpc(st, isDead = () => false) {
  return rpcProxy(guarded(isDead, {
    "name.get": async () => ({ name: st.name }),
    "name.set": async ({ name }) => {
      if (!name || name.length > 100) throw new Error("invalid session name");
      st.name = name;
      emit(st, "session.title_changed", { title: name });
    },
    "model.list": async () => ({ list: [{ id: "fake-long", capabilities: { limits: { max_prompt_tokens: 128000 } } }, { id: "fake-small", capabilities: { limits: { max_prompt_tokens: 64000 } } }], modelPriceCategories: [] }),
    "model.getCurrent": async () => ({ modelId: st.model, contextTier: st.tier }),
    "model.switchTo": async ({ modelId, contextTier }) => {
      st.model = modelId;
      st.tier = contextTier ?? st.tier;
      emit(st, "session.model_change", { newModel: modelId, contextTier: st.tier });
      return { status: "applied", modelId };
    },
    "mode.get": async () => st.mode,
    "mode.set": async ({ mode }) => {
      emit(st, "session.mode_changed", { previousMode: st.mode, newMode: mode });
      st.mode = mode;
      return { status: "applied", modelChanged: false, modeApplied: true };
    },
    "metadata.isProcessing": async () => ({ processing: st.busy }),
    "permissions.pendingRequests": async () => ({ items: [...st.pending.values()].map((p) => ({ requestId: p.requestId, request: p.request })) }),
    "permissions.handlePendingPermissionRequest": async ({ requestId, result }) => {
      const p = st.pending.get(requestId);
      if (!p) return { success: false };
      p.resolve(result);
      return { success: true };
    },
    "queue.pendingItems": async () => ({ items: st.queue.map((q) => ({ id: `q-${q.id}`, messageId: q.id, kind: "message", displayText: q.prompt, agentMode: "interactive" })), steeringMessages: st.steered }),
    "queue.sendNow": async ({ id }) => {
      const at = st.queue.findIndex((q) => `q-${q.id}` === id);
      if (at < 0 || !st.busy) return { steered: false };
      const [q] = st.queue.splice(at, 1);
      st.steered.push(q.prompt);
      emit(st, "user.message", { content: q.prompt, messageId: q.id, delivery: "steering" });
      q.done(null);
      return { steered: true };
    },
    interruptMainTurn: async () => {
      if (!st.busy) return { interrupted: false };
      st.stop = "interrupt";
      return { interrupted: true };
    },
    "history.compact": async () => compaction(st),
    "history.truncate": async ({ eventId }) => {
      const at = st.stored.findIndex((e) => e.id === eventId);
      if (at < 0) throw new Error(`unknown event ${eventId}`);
      const removed = st.stored.splice(at).length;
      persist(st);
      return { eventsRemoved: removed };
    },
    "history.listRewindPoints": async () => ({ fileChangeTrackingEnabled: true, points: st.stored.filter((e) => e.type === "user.message").map((e) => ({ eventId: e.id, userMessage: e.data.content, timestamp: e.timestamp })) }),
    "commands.list": async () => ({ commands: [{ name: "compact", description: "Compact", kind: "builtin", allowDuringAgentExecution: false }, { name: "review", description: "A skill", kind: "skill", allowDuringAgentExecution: false }] }),
    "commands.invoke": async ({ name }) => {
      if (name === "compact") await compaction(st);
      return { kind: "completed", message: "done" };
    },
    "commands.enqueue": async () => {
      compaction(st);
      return { queued: true, queueId: uid("q") };
    },
    "plan.read": async () => ({ exists: true, content: "1. a\n2. b\n3. c", path: path.join(stateDir(st.id), "plan.md") }),
    "plan.readSqlTodos": async () => ({ rows: [{ id: "1", title: "a", status: "pending" }] }),
    "ui.handlePendingExitPlanMode": async ({ response }) => {
      st.exitPlan?.(response);
      return { success: Boolean(st.exitPlan) };
    },
    "options.update": async (patch) => {
      Object.assign(st.options, patch);
      return { success: true };
    },
    "instructions.getSources": async () => ({ sources: [] }),
  }));
}

class FakeSession {
  constructor(st, options, client) {
    this.st = st;
    this.sessionId = st.id;
    this.client = client;
    this.listener = options.events?.onEvent;
    if (this.listener) st.listeners.add(this.listener);
    st.options = { ...st.options, ...options };
    this.rpc = sessionRpc(st, () => client.dead);
    client.open.add(this);
  }
  guard() {
    if (this.client.dead) throw new Error("Connection is closed.");
  }
  async send(o) {
    this.guard();
    const st = this.st;
    const id = uid("msg");
    if (o.mode === "immediate" && st.busy) {
      st.steered.push(o.prompt);
      emit(st, "user.message", { content: o.prompt, messageId: id, delivery: "steering" });
      return id;
    }
    const item = { id, prompt: o.prompt, attachments: o.attachments, delivery: st.busy ? "queued" : "idle", done: () => {} };
    item.finished = new Promise((r) => (item.done = r));
    this.last = item;
    if (st.busy) st.queue.push(item);
    else runTurn(st, item);
    return id;
  }
  async sendAndWait(o, ms = 60_000) {
    await this.send(o);
    const item = this.last;
    return Promise.race([item.finished, sleep(ms).then(() => Promise.reject(new Error("Timeout waiting for session.idle")))]);
  }
  async abort() {
    this.guard();
    if (this.st.busy) this.st.stop = "abort";
  }
  async disconnect() {
    if (this.listener) this.st.listeners.delete(this.listener);
    this.client.open.delete(this);
  }
  async getEvents() {
    this.guard();
    return [...this.st.stored];
  }
  async setModel() {}
}

class FakeClient {
  constructor({ runtime } = {}) {
    this.open = new Set();
    this.dead = false;
    this.runtime = runtime ?? {};
    const guard = (fn) => async (...a) => {
      if (this.dead) throw new Error("Connection is closed.");
      return fn(...a);
    };
    const entries = () => [...states.values()].filter((st) => fs.existsSync(stateDir(st.id))).map((st) => ({ sessionId: st.id, startTime: st.created, modifiedTime: new Date().toISOString(), summary: "summary", ...(st.name ? { name: st.name } : {}), isRemote: false, context: { cwd: st.options.workingDirectory } }));
    const remove = (id) => {
      for (const sql of ["DELETE FROM turns WHERE session_id = ?", "DELETE FROM search_index WHERE session_id = ?", "DELETE FROM sessions WHERE id = ?"]) store?.prepare(sql).run(id);
      rmrf(stateDir(id));
      states.delete(id);
    };
    this.listSessions = guard(async () => entries());
    // the long context tier is declared the way the SDK's Model type declares it for Copilot models
    this.listModels = guard(async () => [
      { id: "fake-long", capabilities: { supports: { vision: true }, limits: { vision: { max_prompt_image_size: 3145728, max_prompt_images: 5 } } }, billing: { tokenPrices: { longContext: { inputPrice: 2 } } } },
      { id: "fake-blind", capabilities: { supports: { vision: false } } },
    ]);
    this.ping = guard(async (message) => ({ message, timestamp: Date.now() }));
    this.getStatus = guard(async () => ({ version: "fake", protocolVersion: 4 }));
    this.getSessionMetadata = guard(async (id) => entries().find((e) => e.sessionId === id));
    this.deleteSession = guard(async (id) => remove(id));
    this.rpc = rpcProxy({
      "sessions.list": guard(async () => ({ sessions: entries() })),
      "sessions.fork": guard(async ({ sessionId, toEventId, name }) => {
        const src = states.get(sessionId);
        if (!src) throw new Error(`unknown session ${sessionId}`);
        const at = toEventId ? src.stored.findIndex((e) => e.id === toEventId) : src.stored.length;
        if (at < 0) throw new Error(`unknown event ${toEventId}`);
        const st = newState({ ...src.options }, name);
        st.stored = src.stored.slice(0, at);
        st.model = src.model;
        persist(st);
        return { sessionId: st.id, name };
      }),
      "sessions.checkInUse": guard(async ({ sessionIds }) => ({ inUse: sessionIds.filter((id) => (states.get(id)?.listeners.size ?? 0) > 0) })),
      "sessions.bulkDelete": guard(async ({ sessionIds }) => ({ freedBytes: Object.fromEntries(sessionIds.map((id) => (remove(id), [id, 1]))) })),
      "commands.list": guard(async () => ({ commands: [] })),
    });
  }
  /** Over TCP the client holds a real socket to the runtime process, so it notices when that process is killed. */
  async start() {
    if (!this.runtime.port) return;
    await new Promise((resolve, reject) => {
      this.socket = net.connect(this.runtime.port, this.runtime.host, resolve);
      this.socket.on("error", (e) => ((this.dead = true), reject(e)));
      this.socket.on("close", () => (this.dead = true));
    });
  }
  async stop() {
    this.dead = true;
    this.socket?.destroy();
  }
  async forceStop() {
    return this.stop();
  }
  onLifecycle() {}
  async createSession(options) {
    if (this.dead) throw new Error("Connection is closed.");
    const st = newState(options, options.name);
    if (options.name) persist(st);
    const session = new FakeSession(st, options, this);
    emit(st, "session.start", { context: { cwd: options.workingDirectory } });
    return session;
  }
  async resumeSession(id, options) {
    if (this.dead) throw new Error("Connection is closed.");
    const st = states.get(id);
    if (!st) throw new Error(`Session not found: ${id}`);
    // options given on resume replace the stored ones, as a cold resume would
    st.options = { workingDirectory: st.options.workingDirectory };
    const alreadyInUse = st.listeners.size > 0;
    const session = new FakeSession(st, options, this);
    emit(st, "session.resume", { eventCount: st.stored.length, resumeTime: new Date().toISOString(), selectedModel: st.model, contextTier: st.tier, alreadyInUse }, { ephemeral: true });
    return session;
  }
}

function newState(options, name) {
  const st = { id: options.sessionId ?? uid("fake-session"), created: new Date().toISOString(), stored: [], listeners: new Set(), options: { ...options }, name: name ?? null, model: options.model ?? "fake-long", tier: "default", mode: "interactive", queue: [], pending: new Map(), steered: [], busy: false, stop: null };
  states.set(st.id, st);
  return st;
}

// a "runtime" for headlessRuntime(): listens on a port, prints the port line and waits to be killed
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-sdk-probe-selftest-"));
const runtimeScript = path.join(tmp, "fake-runtime.mjs");
const runtimeLines = [
  'import net from "node:net";',
  'if (process.argv.includes("--acp")) process.exit(3);',
  'const server = net.createServer((c) => c.on("error", () => {}));',
  'server.listen(0, "127.0.0.1", () => console.log("CLI server listening on port " + server.address().port));',
];
fs.writeFileSync(runtimeScript, `${runtimeLines.join("\n")}\n`);
const launcher = path.join(tmp, isWin ? "fake-copilot.cmd" : "fake-copilot.sh");
const launcherLines = isWin ? ["@echo off", `"${process.execPath}" "${runtimeScript}" %*`] : ["#!/bin/sh", `exec "${process.execPath}" "${runtimeScript}" "$@"`];
fs.writeFileSync(launcher, `${launcherLines.join(isWin ? "\r\n" : "\n")}\n`, { mode: 0o755 });

G.sdk = {
  CopilotClient: FakeClient,
  RuntimeConnection: { forSpawnedStdio: () => ({}), forSpawnedTcp: () => ({}), forInProcess: () => ({}), forTcp: (host, port) => ({ host, port }) },
};
G.variant = "inprocess";
G.cli = { wanted: launcher, command: launcher, executable: isWin ? null : launcher, script: null, candidates: [launcher] };
G.copilotHome = path.join(tmp, "copilot-home");
G.tmpRoot = path.join(tmp, "work");
fs.mkdirSync(G.tmpRoot, { recursive: true });
G.cwd = fs.mkdtempSync(path.join(G.tmpRoot, "repo-"));
G.opt = { turnTimeout: 20_000, "permission-wait": "5", invoke: "review" };
fs.mkdirSync(G.copilotHome, { recursive: true });
const { DatabaseSync } = await import("node:sqlite");
store = new DatabaseSync(path.join(G.copilotHome, "session-store.db"));
store.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); CREATE TABLE turns (id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id)); CREATE VIRTUAL TABLE search_index USING fts5(content, session_id UNINDEXED);");

// ---------------------------------------------------------------------------------------------------------------
// Runner

persist(newState({ workingDirectory: G.cwd }, "an earlier session")); // the list of a real machine is never empty

const only = opt.only ? new Set(opt.only.split(",").map((x) => x.trim())) : null;
const MARK = { true: "PASS", false: "FAIL", null: "INFO" };
let crashed = 0;
let failedChecks = 0;
for (const sc of migrationScenarios) {
  if (only && !only.has(sc.id)) continue;
  const entry = { checks: [], notes: [], data: {} };
  const s = {
    data: entry.data,
    check: (name, pass, note = "") => entry.checks.push({ name, pass: pass === null || pass === undefined ? null : Boolean(pass), note: cleanText(note ?? "", 400) }),
    note: (text) => entry.notes.push(text),
    saveEvents: () => {},
  };
  const t0 = Date.now();
  let status = "ok";
  try {
    await sc.run(s);
  } catch (e) {
    if (e instanceof Skip) status = `skipped (${e.message})`;
    else {
      status = `CRASHED: ${errorInfo(e).message}\n${e.stack}`;
      crashed++;
    }
  }
  const fails = entry.checks.filter((c) => c.pass === false);
  failedChecks += fails.length;
  console.log(`${sc.id.padEnd(18)} ${status}  (${((Date.now() - t0) / 1000).toFixed(1)} s, ${entry.checks.length} checks, ${fails.length} FAIL)`);
  for (const c of entry.checks) if (opt.verbose || c.pass === false) console.log(`    ${MARK[String(c.pass)]}  ${c.name}: ${c.note.slice(0, 220)}`);
}

store.close();
rmrf(tmp);
console.log(`\n${crashed} scenarios crashed, ${failedChecks} checks failed against the fake (a FAIL here is a hint to read the scenario, not a result).`);
if (unknownCalls.size) console.log(`RPC calls the fake does not know (check the names against the SDK's types): ${[...unknownCalls].join(", ")}`);
process.exit(crashed || unknownCalls.size ? 1 : 0);
