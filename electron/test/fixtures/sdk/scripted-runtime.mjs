#!/usr/bin/env node
// A scripted Copilot runtime for tests and the UI checks: it stands in for `copilot --headless --port 0` as
// electron/copilot-runtime.mjs starts it, and speaks to the fake SDK (scripted-sdk.mjs), not to the real one. It
// listens on 127.0.0.1, prints "CLI server listening on port <n>", and takes one JSON object per line on each
// connection: a request { id, method, params } is answered with { id, result } or { id, error: { code, message } };
// a session's event goes out as { method: "session.event", params: { sessionId, event } }. Answers and events of a
// connection leave in the order they happen. The method names are the wire names of the real SDK ("session.create",
// "session.model.switchTo", "sessions.list", …); a method it does not have is answered with code -32601 and
// "Unhandled method <name>", as the real runtime does. The first request must be `connect` with the token of
// $COPILOT_CONNECTION_TOKEN (any token when that is not set).
//
// It plays the scenario format of the scripted ACP agent (../acp/scripted-agent.mjs; read its header) unchanged:
// SCRIPTED_SCENARIO is a module whose default export has `prompts` (an array, or (text, n) => steps), and the
// options `load`, `uniqueIds`, `configOptions`, `agentTools`, `refuse`. SCRIPTED_ARGV_FILE, SCRIPTED_ENV_FILE,
// SCRIPTED_SESSION_ID and COPILOT_HOME mean what they mean there. The n-th send() of a session plays prompts[n].
// Steps, as SDK events (the conversion is from-update.mjs):
//   { u: update }        the events of a session update (from-update.mjs)
//   { e: event }         one SDK event as given ({ type, data, agentId?, ephemeral? }; id, timestamp, parentId added)
//   { perm: toolCall }   permission.requested of the matching kind; the next step waits for the decision
//                        (session.permissions.handlePendingPermissionRequest), which ends in permission.completed.
//                        A session created without a permission handler gets no request: the tool fails at once
//   { wait: ms }         a pause
//   { end: reason }      the turn's end: assistant.turn_end, then the next queued prompt or assistant.idle. The steps
//                        after it play as a turn nobody sent (their content opens a turn of its own). "cancelled"
//                        ends it as Stop does; any other reason as "end_turn" (the SDK has no stop reason)
//   { error: message }   the turn fails: session.error { originatingMessageId } and idle. As the first step the
//                        prompt never starts (no user.message), as fixture `error` shows
//   { checkpoint }, { relay } as in the scripted agent (relay: the MCP server named relay of the session options)
// A prompt is user.message { messageId of send(), delivery }, assistant.turn_start, its steps, assistant.turn_end,
// then assistant.idle and session.idle (fixture turn). A send() during a turn is queued (delivery "queued") and runs
// when the turn ends, with no idle between (fixture queue). abort() and interruptMainTurn() as design section 3.5.
//
// Sessions are kept in <working directory>/.scripted-runtime.json ({ sessions: { [id]: record } }: the stored
// events, the prompt count, the config options, the options of every create, resume and options.update in
// `starts`), and listed in $COPILOT_HOME/scripted-runtime-sessions.json ({ [id]: folder }; without COPILOT_HOME the
// list is this process's only). So resume, getEvents, sessions.list, readPersistedEvents, fork, truncate and delete
// work across a disconnect and a restart.
//
// Flags (after the command; the app's --headless --no-auto-update --port 0 are ignored):
//   --ignore-sigterm         only SIGKILL ends it
//   --leave-child            starts a child that ignores SIGTERM (in its process group) and exits 0 on SIGTERM
//   --protocol-version <n>   the protocol version `connect` reports (default 4, the SDK 2.0.1's)
//   --signed-out             auth.getStatus says it is not signed in
// status.get (client.getStatus()) also answers the process's pid and the left child's, for tests.
// runtime.shutdown answers, writes a line to stderr and exits with code 0.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { agentEvent, completedResult, configEvents, commandRows, createConverter, PERMISSION_MODES, todoRows } from "./from-update.mjs";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const PROTOCOL_VERSION = Number(option("--protocol-version") ?? 4);

const scenario = process.env.SCRIPTED_SCENARIO ? (await import(pathToFileURL(process.env.SCRIPTED_SCENARIO).href)).default : {};
const { prompts = [], load = {}, uniqueIds = false, configOptions = [], agentTools = {}, refuse = {} } = scenario;

// the same files as the scripted agent's: what reached the process through its command line and environment
if (process.env.SCRIPTED_ARGV_FILE) appendFileSync(process.env.SCRIPTED_ARGV_FILE, JSON.stringify(argv) + "\n");
if (process.env.SCRIPTED_ENV_FILE) appendFileSync(process.env.SCRIPTED_ENV_FILE, JSON.stringify({ COPILOT_RELAY_MANAGED: process.env.COPILOT_RELAY_MANAGED ?? null }) + "\n");

if (flag("--ignore-sigterm")) process.on("SIGTERM", () => {});
let childPid = null;
if (flag("--leave-child")) {
  childPid = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid;
  process.on("SIGTERM", () => process.exit(0));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const sessionIdOf = (cwd) => process.env.SCRIPTED_SESSION_ID || (UUID.test(path.basename(cwd)) ? path.basename(cwd) : `scripted-${path.basename(cwd)}`);
const fail = (message, code = -32603) => Object.assign(new Error(message), { code });
const notFound = (id) => fail(`Session not found: ${id}`); // the message is a guess; the probe saw "Session not found"

// ---- storage -------------------------------------------------------------------------------------------------

const FOLDER_FILE = ".scripted-runtime.json";
const folderFile = (cwd) => path.join(cwd, FOLDER_FILE);
const readFolder = (cwd) => {
  try {
    return JSON.parse(readFileSync(folderFile(cwd), "utf8"));
  } catch {
    return { sessions: {} };
  }
};
const indexFile = () => (process.env.COPILOT_HOME ? path.join(process.env.COPILOT_HOME, "scripted-runtime-sessions.json") : null);
const memoryIndex = {};
function readIndex() {
  const file = indexFile();
  if (!file) return memoryIndex;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}
function writeIndex(change) {
  const index = readIndex();
  change(index);
  const file = indexFile();
  if (!file) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(index, null, 2));
}
function saveRecord(record) {
  const folder = readFolder(record.cwd);
  folder.sessions[record.sessionId] = record;
  writeFileSync(folderFile(record.cwd), JSON.stringify(folder, null, 2));
}
function dropRecord(record) {
  const folder = readFolder(record.cwd);
  delete folder.sessions[record.sessionId];
  writeFileSync(folderFile(record.cwd), JSON.stringify(folder, null, 2));
  writeIndex((index) => delete index[record.sessionId]);
}
/** The stored record of a session: from the folder it was asked for, else from the index. */
function findRecord(id, cwd) {
  if (cwd) {
    const record = readFolder(cwd).sessions[id];
    if (record) return record;
  }
  const folder = readIndex()[id];
  return folder ? (readFolder(folder).sessions[id] ?? null) : null;
}

/** The custom instructions in the given folders, as the agent reads them: every *.instructions.md of
 *  <dir>/.github/instructions/, trimmed, in the order of the folders and by file name. */
function instructionsIn(dirs) {
  const out = [];
  for (const dir of dirs ?? []) {
    const folder = path.join(dir, ".github", "instructions");
    let names = [];
    try {
      names = readdirSync(folder).filter((n) => n.endsWith(".instructions.md")).sort();
    } catch {} // a folder without instructions
    for (const n of names) out.push(readFileSync(path.join(folder, n), "utf8").trim());
  }
  return out;
}

// ---- Copilot's history file (only what the scripted agent writes there) ---------------------------------------

function appendHistory(s, events, at = Date.now()) {
  const dir = path.join(process.env.COPILOT_HOME, "session-state", s.id);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "events.jsonl");
  const line = (type, data) => JSON.stringify({ type, id: randomUUID(), timestamp: new Date(at).toISOString(), data });
  const lines = [];
  if (!existsSync(file) || !readFileSync(file, "utf8").includes('"type":"session.start"')) lines.push(line("session.start", { sessionId: s.id, context: { cwd: s.record.cwd } }));
  for (const [type, data] of events) lines.push(line(type, data));
  appendFileSync(file, lines.join("\n") + "\n");
}

// ---- sessions --------------------------------------------------------------------------------------------------

const live = new Map(); // session id -> the session this process holds

const optionOf = (s, id) => s.record.configOptions.find((o) => o.id === id);
const optionsFor = (cwd) => structuredClone((typeof configOptions === "function" ? configOptions(cwd) : configOptions) ?? []);
const currentMode = (s) => optionOf(s, "mode")?.currentValue ?? s.record.mode ?? "interactive";

function newRecord(id, cwd, options) {
  const t = now();
  return {
    sessionId: id, cwd, name: options.name ?? null, summary: null, clientName: options.clientName ?? null, startTime: t, modifiedTime: t,
    prompts: 0, events: [], configOptions: optionsFor(cwd), model: { contextTier: options.inference?.contextTier ?? null, reasoningEffort: options.inference?.reasoningEffort ?? null },
    mode: null, permissionMode: null, todos: [], commands: [], starts: [],
  };
}

function hold(record, conn, options) {
  const old = live.get(record.sessionId);
  if (old) stopPlayers(old);
  const s = {
    id: record.sessionId, record, conn,
    hasPermissionHandler: Boolean(options.permissions?.onRequest),
    mcpServers: options.mcp?.servers ?? {},
    queue: [], turn: null, players: new Set(), waiters: [], perms: new Map(), idleOwed: false,
    converter: createConverter(), lastEventId: record.events.at(-1)?.id ?? null, usage: null,
  };
  live.set(s.id, s);
  writeIndex((index) => (index[s.id] = record.cwd));
  return s;
}

/** Records what reached the runtime at a create, resume or options.update: the options as sent (functions as true)
 *  and the instructions of their instructions.directories. */
function recordStart(s, kind, options) {
  s.record.starts.push({ kind, instructions: instructionsIn(options.instructions?.directories), options });
  saveRecord(s.record);
}

function emit(s, ev) {
  const event = {
    type: ev.type, data: ev.data ?? {}, id: randomUUID(), timestamp: now(), parentId: s.lastEventId,
    ...(ev.agentId ? { agentId: ev.agentId } : {}), ...(ev.ephemeral ? { ephemeral: true } : {}),
  };
  s.lastEventId = event.id;
  if (!ev.ephemeral) {
    s.record.events.push(event);
    s.record.modifiedTime = event.timestamp;
    saveRecord(s.record);
  }
  s.conn?.send({ method: "session.event", params: { sessionId: s.id, event } });
  return event;
}
const emitAll = (s, events) => events.forEach((e) => emit(s, e));

// ---- turns -----------------------------------------------------------------------------------------------------

function openTurn(s, owner, messageId = null) {
  s.turn = { owner, turnId: "0", interactionId: randomUUID(), messageId };
  emit(s, { type: "assistant.turn_start", data: { turnId: "0", interactionId: s.turn.interactionId, agentMode: currentMode(s) } });
}

/** After a turn, or a prompt that never started: the next queued prompt at once (no idle between: fixture queue),
 *  else assistant.idle, a turn some player waits for, and session.idle when nothing is left to play. */
function afterTurn(s, { aborted = false } = {}) {
  s.turn = null;
  if (s.queue.length) return startPrompt(s, s.queue.shift());
  emit(s, { type: "assistant.idle", data: aborted ? { aborted: true } : {}, ephemeral: true });
  const waiter = s.waiters.shift();
  if (waiter) return waiter();
  s.idleOwed = true;
  s.idleAborted = aborted;
  settleIdle(s);
}
/** session.idle only when nothing runs: the runtime sends it late when work goes on after a turn (design 3.5). */
function settleIdle(s) {
  if (!s.idleOwed || s.turn || s.queue.length || s.players.size) return;
  s.idleOwed = false;
  emit(s, { type: "session.idle", data: s.idleAborted ? { aborted: true, mode: "interactive" } : { mode: "interactive" }, ephemeral: true });
}

function closeTurn(s) {
  emitAll(s, s.converter.flush());
  emit(s, { type: "assistant.turn_end", data: { turnId: s.turn.turnId } });
  afterTurn(s);
}

/** Every open permission request ends as "cancelled" (fixture permission-abort). */
function cancelPermissions(s) {
  for (const [requestId, p] of s.perms) {
    s.perms.delete(requestId);
    emit(s, { type: "permission.completed", data: { requestId, toolCallId: p.toolCallId, result: { kind: "cancelled", reason: "Session aborted" } }, ...(p.agentId ? { agentId: p.agentId } : {}) });
    p.resolve();
  }
}

/** Stop as the runtime does it (fixtures abort, permission-abort): permission.completed for open requests, abort,
 *  the cancellation info, the turn's end and an aborted idle. */
function stopTurn(s) {
  cancelPermissions(s);
  emit(s, { type: "abort", data: { reason: "user_initiated" } });
  emit(s, { type: "session.info", data: { infoType: "cancellation", message: "Operation cancelled by user" }, ephemeral: true });
  emitAll(s, s.converter.flush());
  emit(s, { type: "assistant.turn_end", data: { turnId: s.turn.turnId } });
  afterTurn(s, { aborted: true });
}

function stopPlayers(s, which = [...s.players]) {
  for (const p of which) p.stop();
  s.waiters = s.waiters.filter((w) => !which.some((p) => p.waiter === w));
}

function startPrompt(s, job) {
  if (job.steps[0] && "error" in job.steps[0]) {
    // a prompt that cannot run: no user.message and no turn (fixture error)
    emit(s, { type: "session.error", data: { errorType: "query", message: String(job.steps[0].error), originatingMessageId: job.messageId } });
    return afterTurn(s);
  }
  const player = createPlayer(s, job.steps, job.text);
  s.turn = { owner: player, turnId: "0", interactionId: randomUUID(), messageId: job.messageId };
  emit(s, {
    type: "user.message",
    data: { content: job.content, messageId: job.messageId, delivery: job.delivery, interactionId: s.turn.interactionId, turnId: "0", ...(job.source ? { source: job.source } : {}), ...(job.attachments ? { attachments: job.attachments } : {}) },
  });
  emit(s, { type: "assistant.turn_start", data: { turnId: "0", interactionId: s.turn.interactionId, agentMode: job.agentMode ?? currentMode(s) } });
  player.run();
}

const pump = (s) => {
  if (!s.turn && s.queue.length && live.get(s.id) === s) startPrompt(s, s.queue.shift());
};

/** One prompt's steps, or what is left of them after its end. */
function createPlayer(s, steps, text) {
  let stopped = false;
  let wake = () => {};
  const cancelled = new Promise((r) => (wake = r));
  const player = {
    waiter: null,
    stop() {
      stopped = true;
      s.players.delete(player);
      wake();
    },
    run: () => play().catch((e) => {
      // a broken scenario (a checkpoint without $COPILOT_HOME, a steps function that throws): said on stderr, and
      // the turn ends so that the session stays usable
      process.stderr.write(`scripted runtime: ${e?.stack ?? e}\n`);
      const owned = s.turn?.owner === player;
      player.stop();
      if (owned) closeTurn(s);
      settleIdle(s);
    }),
  };
  s.players.add(player);
  const owns = () => s.turn?.owner === player;
  /** The turn this player's content belongs to: its own, a new one when none runs, else the next after the one that
   *  runs (a turn nobody sent waits for the turns before it). */
  async function turn() {
    if (owns()) return;
    if (s.turn) {
      await Promise.race([new Promise((r) => { player.waiter = r; s.waiters.push(r); }), cancelled]);
      player.waiter = null;
      if (stopped) return;
    }
    openTurn(s, player);
  }

  async function play() {
    for (const step of steps) {
      if (stopped) return;
      if ("end" in step) {
        if (!owns()) continue;
        if (step.end === "cancelled") stopTurn(s);
        else closeTurn(s);
      } else if ("u" in step) {
        const u = step.u;
        if (["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(u.sessionUpdate)) await turn();
        if (stopped) return;
        sideEffects(s, u);
        emitAll(s, s.converter.convert(u));
      } else if ("e" in step) {
        emitAll(s, s.converter.flush());
        emit(s, step.e);
      } else if ("perm" in step) {
        await turn();
        if (stopped) return;
        await ask(step.perm);
      } else if ("relay" in step) {
        const reply = await Promise.race([relayTool(s, text), cancelled]);
        if (stopped || !reply) continue;
        await turn();
        if (stopped) return;
        emitAll(s, s.converter.convert({ sessionUpdate: "agent_message_chunk", messageId: `relay-${s.record.events.length}`, content: { type: "text", text: reply } }));
      } else if ("wait" in step) await Promise.race([sleep(step.wait), cancelled]);
      else if ("checkpoint" in step) checkpoint(s, step.checkpoint, text);
      else if ("error" in step) {
        await turn();
        if (stopped) return;
        // an error inside a turn was never seen in a run: the error, then the turn's end and idle (a guess)
        emitAll(s, s.converter.flush());
        emit(s, { type: "session.error", data: { errorType: "query", message: String(step.error), ...(s.turn.messageId ? { originatingMessageId: s.turn.messageId } : {}) } });
        closeTurn(s);
        break;
      }
    }
    if (stopped) return;
    if (owns()) closeTurn(s);
    s.players.delete(player);
    settleIdle(s);
  }

  async function ask(toolCall) {
    emitAll(s, s.converter.flush());
    if (!s.hasPermissionHandler) {
      // no handler, no request: the tool fails at once (API notes 6, V6). The error code is a guess.
      const agentId = s.converter.ownerOf(toolCall.toolCallId);
      emit(s, { type: "tool.execution_complete", data: { toolCallId: toolCall.toolCallId, success: false, error: { message: "Permission denied and could not request permission from user", code: "denied" } }, ...(agentId ? { agentId } : {}) });
      return;
    }
    const requestId = randomUUID();
    const event = s.converter.permission(toolCall, requestId);
    const decided = new Promise((resolve) => s.perms.set(requestId, { toolCallId: toolCall.toolCallId, agentId: event.agentId ?? null, request: event.data.promptRequest, resolve }));
    emit(s, event);
    await Promise.race([decided, cancelled]);
  }

  return player;
}

/** What a { u } step changes besides its events: the state the runtime's calls answer from. */
function sideEffects(s, u) {
  if (u.sessionUpdate === "plan") s.record.todos = todoRows(u);
  else if (u.sessionUpdate === "available_commands_update") s.record.commands = commandRows(u);
  else if (u.sessionUpdate === "session_info_update" && u.title) s.record.summary = u.title;
  else if (u.sessionUpdate === "usage_update") s.usage = { used: u.used, size: u.size };
  else if (u.sessionUpdate === "config_option_update") {
    const before = s.record.configOptions;
    s.record.configOptions = structuredClone(u.configOptions ?? []);
    emitAll(s, configEvents(before, s.record.configOptions));
  }
  saveRecord(s.record);
}

/** { checkpoint }: what the scripted agent writes to the history file, and the runtime's own usage checkpoint. */
function checkpoint(s, { ttlMs, model }, text) {
  if (!process.env.COPILOT_HOME) throw new Error("a checkpoint step needs $COPILOT_HOME");
  const at = Date.now();
  const cache = { modelId: model, cacheExpiresAt: new Date(at + ttlMs).toISOString(), cacheTtlSeconds: ttlMs / 1000 };
  appendHistory(s, [["user.message", { content: text }], ["session.usage_checkpoint", { modelCacheState: [cache] }]], at);
  emit(s, { type: "session.usage_checkpoint", data: { modelCacheState: [cache] } });
}

/** { relay: "prompt" }: as the scripted agent, with the server from the session options (mcp.servers.relay). */
async function relayTool(s, text) {
  const m = /(?:^|\n\n)(adopt_session|release_session|send_message|report_result|create_session_json|create_session) ([^\n]*)$/.exec(text);
  if (!m) return null;
  let tool = m[1];
  let args = { name: m[2] };
  if (m[1] === "report_result") args = { text: m[2] };
  if (m[1] === "create_session") {
    const [name, ...rest] = m[2].split(" ");
    args = { name, task: rest.join(" ") };
  }
  if (m[1] === "create_session_json") {
    tool = "create_session";
    try {
      args = JSON.parse(m[2]);
    } catch (e) {
      return `scripted runtime: create_session_json: ${e.message}`;
    }
  }
  if (m[1] === "send_message") {
    const [to, ...rest] = m[2].split(" ");
    args = { to, text: rest.join(" ") };
  }
  const server = s.mcpServers.relay;
  if (!server?.url) return "scripted runtime: no MCP server named relay was given";
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const mcp = new Client({ name: "scripted-runtime", version: "1" });
  try {
    await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } }));
    const r = await mcp.callTool({ name: tool, arguments: args });
    return r.content.filter((c) => c.type === "text").map((c) => c.text).join("");
  } catch (e) {
    return `scripted runtime: ${tool} failed: ${e.message}`;
  } finally {
    await mcp.close().catch(() => {});
  }
}

// ---- calls -----------------------------------------------------------------------------------------------------

const BUILTIN_COMMANDS = [
  { name: "compact", description: "Summarize the conversation history to free context", kind: "builtin", allowDuringAgentExecution: true },
  { name: "usage", description: "Show the session's usage", kind: "builtin", allowDuringAgentExecution: true },
];

function modelState(s) {
  const modelId = optionOf(s, "model")?.currentValue || s.record.model.modelId || undefined;
  const { contextTier, reasoningEffort } = s.record.model;
  return { ...(modelId ? { modelId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}), ...(contextTier ? { contextTier } : {}) };
}

function agentInfo(option, value) {
  if (!value) return null;
  const entry = option?.options?.find((o) => o.value === value);
  return { id: value, name: value, displayName: entry?.name ?? value, description: entry?.description ?? "", ...(agentTools[value] ? { tools: agentTools[value] } : {}) };
}

function compact(s) {
  emit(s, { type: "session.compaction_start", data: { trigger: "manual", currentTokens: s.usage?.used ?? 0, tokenLimit: s.usage?.size ?? 0 } });
  const done = { success: true, tokensRemoved: 0, messagesRemoved: 0, summaryContent: "Scripted summary." };
  emit(s, { type: "session.compaction_complete", data: { ...done, trigger: "manual", preCompactionTokens: s.usage?.used ?? 0, postCompactionTokens: s.usage?.used ?? 0 } });
  return done;
}

function sessionEntry(record) {
  return {
    sessionId: record.sessionId, startTime: record.startTime, modifiedTime: record.modifiedTime,
    ...(record.summary ? { summary: record.summary } : {}), ...(record.name ? { name: record.name } : {}),
    ...(record.clientName ? { clientName: record.clientName } : {}), isRemote: false, context: { cwd: record.cwd },
  };
}

/** The calls on one session, by the method name after "session.". */
const sessionCalls = {
  send(s, p) {
    const messageId = randomUUID();
    const n = s.record.prompts++;
    saveRecord(s.record);
    const text = p.prompt ?? "";
    const steps = (typeof prompts === "function" ? prompts(text, n) : prompts[n]) ?? [];
    // "immediate" in a turn without tool calls arrived as queued (fixture queue); steering is not played here
    const busy = Boolean(s.turn || s.queue.length);
    s.queue.push({
      messageId, queueId: randomUUID(), text, content: p.displayPrompt ?? text, steps, delivery: busy ? "queued" : "idle",
      source: p.source, attachments: p.attachments, agentMode: p.agentMode,
    });
    if (busy) emit(s, { type: "pending_messages.modified", data: {}, ephemeral: true });
    setImmediate(() => pump(s)); // after the answer: send() resolves before its user.message arrives
    return { messageId };
  },
  abort(s) {
    // Stop: the remaining steps are not played, including those after an end step
    const turn = s.turn;
    stopPlayers(s);
    if (turn) stopTurn(s);
    else settleIdle(s); // steps after an end step that were still waiting: nothing more to play (no event: a guess)
    return { success: true };
  },
  interruptMainTurn(s, p) {
    if (!s.turn) return { interrupted: false };
    // the answer first, then the events (fixture interrupt-queued: agent.interrupted, the turn's end, abort
    // { user_abort }, the cancellation info, then the queued prompt's turn)
    setImmediate(() => {
      if (!s.turn) return;
      stopPlayers(s, [s.turn.owner]);
      cancelPermissions(s);
      emitAll(s, s.converter.flush());
      emit(s, { type: "agent.interrupted", data: { activity: "model_call" }, ephemeral: true });
      emit(s, { type: "assistant.turn_end", data: { turnId: s.turn.turnId } });
      emit(s, { type: "abort", data: { reason: "user_abort" } });
      emit(s, { type: "session.info", data: { infoType: "cancellation", message: "Operation cancelled by user" }, ephemeral: true });
      if (p.flushQueued) afterTurn(s, { aborted: !s.queue.length });
      else {
        // without flushQueued the queue is kept for later: a guess, no run did this
        const kept = s.queue.splice(0);
        afterTurn(s, { aborted: true });
        s.queue.push(...kept);
      }
    });
    return { interrupted: true };
  },
  getMessages: (s) => ({ events: s.record.events }),
  detach(s, p, conn) {
    if (s.conn === conn) s.conn = null;
    return { success: true };
  },
  "model.getCurrent": (s) => modelState(s),
  "model.switchTo"(s, p) {
    const option = optionOf(s, "model");
    const values = option?.options?.map((o) => o.value) ?? [];
    if (p.requireAvailable && !values.includes(p.modelId)) throw fail(`Model "${p.modelId}" is not available.`); // wording of fixture error
    if (refuse.model?.includes(p.modelId)) {
      // design section 6, "Set results": a switch the context does not fit is not applied; the figures are made up
      const targetModelDisplayName = option?.options?.find((o) => o.value === p.modelId)?.name ?? p.modelId;
      return { status: "confirmation_required", modelId: p.modelId, confirmation: { targetModelDisplayName, currentTokens: s.usage?.used ?? 150000, targetLimit: 128000 } };
    }
    const previousModel = modelState(s).modelId ?? null;
    if (option) option.currentValue = p.modelId;
    else s.record.model.modelId = p.modelId;
    if (p.contextTier !== undefined) s.record.model.contextTier = p.contextTier;
    if (p.reasoningEffort !== undefined) s.record.model.reasoningEffort = p.reasoningEffort;
    saveRecord(s.record);
    emit(s, { type: "session.model_change", data: { source: "sdk", previousModel, newModel: p.modelId, contextTier: s.record.model.contextTier ?? null, reasoningEffort: s.record.model.reasoningEffort ?? null } });
    return { status: "applied", modelId: p.modelId, modelState: modelState(s) };
  },
  "mode.get": (s) => currentMode(s),
  "mode.set"(s, p) {
    if (refuse.mode?.includes(p.mode)) return { status: "confirmation_required", modelChanged: false, modeApplied: false }; // a guess (API notes F12)
    const previousMode = currentMode(s);
    if (previousMode !== p.mode) {
      const option = optionOf(s, "mode");
      if (option) option.currentValue = p.mode;
      else s.record.mode = p.mode;
      saveRecord(s.record);
      emit(s, { type: "session.mode_changed", data: { previousMode, newMode: p.mode } });
    }
    // "unchanged" with modeApplied: what the probe saw for a mode change (API notes 6, V8)
    return { status: "unchanged", modelChanged: false, modeApplied: true };
  },
  "agent.list": (s) => {
    const option = optionOf(s, "agent");
    return { agents: (option?.options ?? []).filter((o) => o.value).map((o) => agentInfo(option, o.value)) };
  },
  "agent.getCurrent": (s) => {
    const option = optionOf(s, "agent");
    return { agent: agentInfo(option, option?.currentValue) };
  },
  "agent.select"(s, p) {
    const option = optionOf(s, "agent");
    if (!option?.options?.some((o) => o.value === p.name && o.value)) throw fail(`Agent "${p.name}" not found`); // wording is a guess
    if (refuse.agent?.includes(p.name)) throw fail(`Agent "${p.name}" cannot be selected now`); // a guess: no run refused one
    setAgent(s, option, p.name);
    return { agent: agentInfo(option, p.name) };
  },
  "agent.deselect"(s) {
    const option = optionOf(s, "agent");
    if (option) setAgent(s, option, "");
    return null;
  },
  "permissions.getMode": (s) => ({ mode: permissionMode(s) }),
  "permissions.setMode"(s, p) {
    const option = optionOf(s, "allow_all");
    const value = Object.keys(PERMISSION_MODES).find((k) => PERMISSION_MODES[k] === p.mode);
    if (option && refuse.allow_all?.includes(value)) return { success: false, mode: permissionMode(s) }; // a guess
    const previousMode = permissionMode(s);
    if (option && value) option.currentValue = value;
    else s.record.permissionMode = p.mode;
    saveRecord(s.record);
    if (previousMode !== p.mode) emit(s, { type: "session.permissions_changed", data: { previousMode, mode: p.mode } });
    return { success: true, mode: p.mode };
  },
  "permissions.handlePendingPermissionRequest"(s, p) {
    const open = s.perms.get(p.requestId);
    if (!open) return { success: false }; // already settled (design section 5, [run])
    s.perms.delete(p.requestId);
    emit(s, { type: "permission.completed", data: { requestId: p.requestId, toolCallId: open.toolCallId, result: completedResult(p.result) }, ...(open.agentId ? { agentId: open.agentId } : {}) });
    open.resolve();
    return { success: true };
  },
  "permissions.pendingRequests": (s) => ({ items: [...s.perms].map(([requestId, p]) => ({ requestId, request: p.request })) }),
  "commands.list": (s, p) => ({
    commands: [...(p.includeBuiltins === false ? [] : BUILTIN_COMMANDS), ...(p.includeSkills === false ? [] : s.record.commands)],
  }),
  "commands.invoke"(s, p) {
    if (p.name === "compact") {
      compact(s);
      return { kind: "text", text: "Compacted conversation history." };
    }
    if (p.name === "usage") return { kind: "text", text: "Scripted runtime: no usage to show." };
    if (s.record.commands.some((c) => c.name === p.name)) {
      const typed = `/${p.name}${p.input ? ` ${p.input}` : ""}`;
      return { kind: "agent-prompt", prompt: typed, displayPrompt: typed };
    }
    throw fail(`Unknown slash command: /${p.name}`); // design 4.3, [run]
  },
  "queue.clear"(s) {
    s.queue.length = 0;
    emit(s, { type: "pending_messages.modified", data: {}, ephemeral: true });
    settleIdle(s);
    return null;
  },
  "queue.pendingItems": (s) => ({
    items: s.queue.map((j) => ({ id: j.queueId, messageId: j.messageId, kind: "message", displayText: j.content, agentMode: j.agentMode ?? "interactive" })),
    steeringMessages: [],
  }),
  "name.get": (s) => ({ name: s.record.name ?? null }),
  "name.set"(s, p) {
    const name = String(p.name ?? "");
    if (name.trim().length < 1 || name.length > 100) throw fail("Session name must be between 1 and 100 characters"); // wording is a guess
    s.record.name = name;
    saveRecord(s.record);
    emit(s, { type: "session.title_changed", data: { title: name }, ephemeral: true }); // [run]
    return null;
  },
  "history.compact": (s) => compact(s),
  "history.truncate"(s, p) {
    const i = s.record.events.findIndex((e) => e.id === p.eventId);
    if (i < 0) throw fail(`Event ${p.eventId} not found in session`); // as fork words it (API notes 6, V12)
    const eventsRemoved = s.record.events.length - i;
    s.record.events = s.record.events.slice(0, i);
    saveRecord(s.record);
    return { eventsRemoved };
  },
  "plan.readSqlTodos": (s) => ({ rows: s.record.todos }),
  "metadata.contextInfo": (s) => {
    // null until a usage figure exists, as on a resumed session before its first turn (design 3.6)
    if (!s.usage) return { contextInfo: null };
    const { used, size } = s.usage;
    return {
      contextInfo: {
        modelName: modelState(s).modelId ?? "", systemTokens: 0, conversationTokens: used, toolDefinitionsTokens: 0, mcpToolsTokens: 0,
        totalTokens: used, promptTokenLimit: size, compactionThreshold: Math.round(size * 0.8), limit: size, bufferTokens: 0,
      },
    };
  },
  "metadata.isProcessing": (s) => ({ processing: Boolean(s.turn) }),
  "options.update"(s, p) {
    if (p.mcp?.servers) s.mcpServers = p.mcp.servers;
    const { sessionId, ...patch } = p;
    recordStart(s, "update", patch);
    return { success: true };
  },
};

function permissionMode(s) {
  const value = optionOf(s, "allow_all")?.currentValue;
  return PERMISSION_MODES[value] ?? s.record.permissionMode ?? "manual";
}

/** Sets the agent option and writes what the scripted agent writes to the history file (see its header). */
function setAgent(s, option, value) {
  option.currentValue = value;
  saveRecord(s.record);
  const event = agentEvent(option, value, agentTools[value]);
  if (process.env.COPILOT_HOME) appendHistory(s, [[event.type, event.data]]);
  emit(s, event);
}

const QUOTA = {
  premium_interactions: {
    isUnlimitedEntitlement: false, entitlementRequests: 1500, usedRequests: 42, usageAllowedWithExhaustedQuota: false,
    remainingPercentage: 97.2, overage: 0, overageAllowedWithExhaustedQuota: false, resetDate: "2027-01-01T00:00:00.000Z",
  },
};

/** The calls of the server, by their full method name. */
const serverCalls = {
  ping: (p) => ({ message: `pong: ${p?.message ?? ""}`, timestamp: now(), protocolVersion: PROTOCOL_VERSION }),
  // pid and childPid are the double's own, for tests of the process handling
  "status.get": () => ({ version: "scripted-runtime", protocolVersion: PROTOCOL_VERSION, pid: process.pid, childPid }),
  "auth.getStatus": () =>
    flag("--signed-out") ? { isAuthenticated: false, statusMessage: "Not signed in (scripted)" } : { isAuthenticated: true, authType: "user", login: "scripted" },
  "account.getQuota": () => ({ quotaSnapshots: QUOTA }),
  "models.list": () => {
    // the account's list is the model select of the scenario (for options per folder: this process's folder)
    const option = optionsFor(process.cwd()).find((o) => o.id === "model");
    return {
      models: (option?.options ?? []).filter((o) => o.value).map((o) => ({
        id: o.value, name: o.name ?? o.value, capabilities: { supports: { vision: true, reasoningEffort: false }, limits: { max_context_window_tokens: 200000 } },
        policy: { state: "enabled", terms: "" },
      })),
    };
  },
  "session.create"(p, conn) {
    const options = p ?? {};
    const cwd = options.workingDirectory ?? process.cwd();
    let id = options.sessionId ?? sessionIdOf(cwd);
    if (uniqueIds && !process.env.SCRIPTED_SESSION_ID && !options.sessionId) {
      const used = Object.keys(readFolder(cwd).sessions).length;
      if (used > 0) id = `${id}-${used + 1}`;
    }
    const s = hold(newRecord(id, cwd, options), conn, options);
    recordStart(s, "create", options);
    emit(s, {
      type: "session.start",
      data: { sessionId: id, version: 1, producer: "scripted-runtime", startTime: s.record.startTime, ...(modelState(s).modelId ? { selectedModel: modelState(s).modelId } : {}), contextTier: s.record.model.contextTier ?? null, context: { cwd }, alreadyInUse: false },
    });
    return { sessionId: id };
  },
  async "session.resume"(p, conn) {
    const { sessionId: id, ...options } = p ?? {};
    const record = live.get(id)?.record ?? findRecord(id, options.workingDirectory);
    if (!record) throw notFound(id);
    if (load.delay) await sleep(load.delay);
    if (load.error) throw fail(String(load.error));
    if (options.inference?.contextTier !== undefined) record.model.contextTier = options.inference.contextTier;
    const s = hold(record, conn, options);
    recordStart(s, "resume", options);
    emit(s, {
      type: "session.resume",
      data: { eventCount: record.events.length, resumeTime: now(), ...(modelState(s).modelId ? { selectedModel: modelState(s).modelId } : {}), contextTier: record.model.contextTier ?? null, alreadyInUse: false, sessionWasActive: false, context: { cwd: record.cwd } },
    });
    return { sessionId: id };
  },
  "session.delete"(p) {
    const s = live.get(p.sessionId);
    const record = s?.record ?? findRecord(p.sessionId);
    if (!record) return { success: false, error: `Session not found: ${p.sessionId}` };
    if (s) {
      stopPlayers(s);
      live.delete(s.id);
    }
    dropRecord(record);
    return { success: true };
  },
  "sessions.list"(p) {
    const ids = new Set([...Object.keys(readIndex()), ...live.keys()]);
    const records = [...ids].map((id) => live.get(id)?.record ?? findRecord(id)).filter(Boolean);
    const cwd = p?.filter?.cwd;
    return {
      sessions: records.filter((r) => !cwd || r.cwd === cwd).sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime)).map(sessionEntry),
    };
  },
  "sessions.fork"(p) {
    const source = live.get(p.sessionId)?.record ?? findRecord(p.sessionId);
    if (!source) throw notFound(p.sessionId);
    let events = source.events;
    if (p.toEventId) {
      const i = events.findIndex((e) => e.id === p.toEventId);
      if (i < 0) throw fail(`Event ${p.toEventId} not found in session`); // API notes 6, V12
      events = events.slice(0, i); // before the named event; ids are kept (V12)
    }
    const id = randomUUID();
    const t = now();
    const record = {
      ...structuredClone(source), sessionId: id, name: p.name ?? null, startTime: t, modifiedTime: t, events: structuredClone(events), starts: [],
      prompts: events.filter((e) => e.type === "user.message" && !e.agentId).length,
    };
    saveRecord(record);
    writeIndex((index) => (index[id] = record.cwd));
    return { sessionId: id, ...(p.name ? { name: p.name } : {}) };
  },
  "sessions.readPersistedEvents"(p) {
    const record = live.get(p.sessionId)?.record ?? findRecord(p.sessionId);
    if (!record) throw notFound(p.sessionId);
    const max = Math.min(1000, Math.max(1, p.max ?? 200));
    const all = record.events;
    // the cursor is an index into the stored events (its format is the runtime's own; a guess); a backward read
    // goes from the end, each page in the file's order
    if (p.direction === "backward") {
      const end = p.cursor != null ? Number(p.cursor) : all.length;
      const start = Math.max(0, end - max);
      return { events: all.slice(start, end), cursor: String(start), hasMore: start > 0, cursorStatus: "ok" };
    }
    const start = p.cursor != null ? Number(p.cursor) : 0;
    const end = Math.min(all.length, start + max);
    return { events: all.slice(start, end), cursor: String(end), hasMore: end < all.length, cursorStatus: "ok" };
  },
  "sessions.checkInUse"(p, conn) {
    // only other connections' sessions count: the holder's own call returns none (API notes 6, V16)
    return { inUse: (p.sessionIds ?? []).filter((id) => live.get(id)?.conn && live.get(id).conn !== conn) };
  },
  "runtime.shutdown"() {
    setImmediate(() => {
      process.stderr.write("scripted runtime: shutdown\n");
      process.exit(0);
    });
    return null;
  },
};

async function call(method, params, conn) {
  if (method === "connect") {
    const token = process.env.COPILOT_CONNECTION_TOKEN;
    // the real runtime's refusal of a wrong token was never seen; the code and wording are a guess
    if (token && params?.token !== token) throw fail("Invalid connection token", -32001);
    conn.connected = true;
    return { protocolVersion: PROTOCOL_VERSION };
  }
  if (!conn.connected) throw fail("Not connected: send connect first", -32001); // a guess
  if (serverCalls[method]) return serverCalls[method](params, conn);
  if (method.startsWith("session.")) {
    const name = method.slice("session.".length);
    if (sessionCalls[name]) {
      const s = live.get(params?.sessionId);
      if (!s) throw notFound(params?.sessionId);
      return sessionCalls[name](s, params ?? {}, conn);
    }
  }
  throw fail(`Unhandled method ${method}`, -32601);
}

const server = net.createServer((socket) => {
  const conn = {
    connected: false,
    send: (msg) => {
      if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n");
    },
  };
  socket.on("error", () => {}); // a client that went away
  socket.on("close", () => {
    for (const s of live.values()) if (s.conn === conn) s.conn = null;
  });
  createInterface({ input: socket }).on("error", () => {}).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id == null || !msg.method) return;
    Promise.resolve()
      .then(() => call(msg.method, msg.params, conn))
      .then(
        (result) => conn.send({ id: msg.id, result: result ?? null }),
        (e) => conn.send({ id: msg.id, error: { code: e?.code ?? -32603, message: String(e?.message ?? e) } }),
      );
  });
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`CLI server listening on port ${server.address().port}\n`);
});
