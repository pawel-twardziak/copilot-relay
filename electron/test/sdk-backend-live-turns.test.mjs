// Live test of the SDK backend WITH MODEL TURNS (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 8:
// "an opt-in live turns test on the cheapest model"; agreed by the owner on 2026-12-04). It checks what the free live
// smoke test (sdk-backend-live.test.mjs, COPILOT_LIVE_TEST=1) cannot, because each needs a turn. Skipped unless
// COPILOT_LIVE_TURNS=1; COPILOT_LIVE_TEST=1 does not start it.
//
// IT SPENDS PREMIUM REQUESTS of the signed-in account. Model: claude-haiku-5.5 (the cheapest enabled model of the
// account it was written on: token prices 10/50), set on the test's own session only; when the account does not
// offer it, or the Permissions select is not "off", the test fails before any model request. FIVE MODEL REQUESTS,
// fixed, in this order:
//   A. one turn of four tool calls: view <tmp>/outside/o1.txt (outside the working folder), view notes.txt, create
//      w1.txt with "OK", call the stub MCP tool probe_echo with "ping-1". Its cards are answered "Allow for this
//      session" for the read in the working folder, the write and the MCP tool, "Allow once" for the read outside it,
//      Deny for any other kind.
//   B. one turn of the same four calls on o2.txt, notes2.txt, w2.txt and "ping-2". No card may come for the read in
//      the folder, the write or the MCP tool; a card that comes anyway is answered "Allow once" (and fails its check).
//   S. one turn ("the numbers from 1 to 400, one per line"), stopped at its first text.
//   P. one turn after the Stop: "Reply with the single word OK."
//   C. one compaction (history.compact, the keeper's call), with a Stop (cancel()) as soon as it has started.
// A and B make several model calls each (one per tool round), S is cut short, C is one model call when it runs. Any
// model call on another model than claude-haiku-5.5 stops the turn at once and no further request is sent. The test
// prints the account's quota counters (account.getQuota, as the app's quota line reads them) as a difference only,
// taken before A and after C, and each step's model calls (assistant.usage: count, model, cost, tokens).
//
// Free calls (no prompt, no model request): the session list, a create, the model set (model.switchTo), a rename, the
// command list (also the runtime's own, for the built-in names), /usage and /context (commands.invoke), getQuota, the
// check whether Copilot stores the session (readPersistedEvents), four closes and opens (resume) with their replays,
// the cut (history.truncate) and the reads around it (below, 4.3), the delete.
//
// What it checks, by section of the design:
// - 5 (task 3.11 is done only with this): a read in the working folder, a write and an MCP tool each ask, their card
//   offers "Allow for this session", the backend takes the answer and Copilot records `approved-for-session` with the
//   approval kind; in turn B the same three kinds ask nothing and their calls still run (notes2.txt read, w2.txt
//   written, the stub called with ping-2). The MCP card of a tool that is no relay tool is not marked `relay`, also
//   on the server named "relay". Measured, not asserted: what Copilot asks for a read outside the working folder
//   (a `path` prompt offers no session option: asserted when it is one), and whether the read approval of turn A
//   also covers a read outside the folder in turn B.
// - 3.5, 4.2: a Stop during a turn settles the prompt "cancelled", the cancellation line shows once, the runtime sends
//   `abort { user_initiated }`, nothing is busy or open after it, and the next prompt runs and is answered.
// - 4.3: /usage and /context go through commands.invoke: the result kind is recorded, the window gets exactly what
//   invokeOutcome makes of the result (a line without a message id, or a notice), no model call and no user message.
// - 3.6: closed and opened again, the stored session replays what the turns showed: the same user messages (ids,
//   texts, order), every agent message with the text its deltas showed (but the text a Stop cut off), the same tool
//   calls with the same final title, kind, status, input, locations, content and output, the Stop's cancellation
//   line from the stored abort, in the same order; only the contract's kinds, no tool `in_progress`, the name, the
//   command list and the model after it, no notice. Thoughts are compared as a measurement only. The commands' lines
//   are not stored (they have no message id), and a command leaves no user message (the users must be equal).
// - 4.4 (commands backlog A2): the keeper's compaction on the resumed session, with a Stop as soon as it has started:
//   whether compact() answers and how, what session.compaction_complete says, and that `busy` stays off (a
//   compaction is no turn). Then a second close and open: the replay after the compaction equals the one before.
// - 4.3 (measured only, no model request; after every check that needs turn P): a cut of the history while the
//   session stays open. On the resumed session, the runtime's state is read (free calls, counts and shapes only):
//   metadata.contextInfo, metadata.getContextHeaviestMessages (count), metadata.recomputeContextTokens,
//   plan.readSqlTodos (count), config.read where the SDK has it (key names; SDK 2.0.1 has none, so the session's
//   config is read as the app reads it: mode.get, permissions.getMode, agent.getCurrent), metadata.snapshot (keys,
//   model, mode), model.getCurrent (model, effort, tier), events.jsonl (bytes, lines) and getEvents() (count by
//   type). Then history.truncate cuts before turn P's user message, at the event id the app's own cut computes
//   (history-cut.mjs cutAt, as handle.truncate does; the raw call, because the handle closes after a cut until task
//   4.3), the state is read again, and once more after a close and open (resume), with the replay's counts. Printed
//   as a table "before / after cut / after resume"; asserted only: a free call answers after the cut.
// - 6: the model set applies on the test's session (the select shows it before the first turn, and every model call
//   ran on it) and persists nothing: the per-key hashes of config.json, settings.json and permissions-config.json in
//   Copilot's home are compared right after the set (a change fails the test before any turn) and after the stop.
//   Only the names of what changed are printed, never a value.
// - 7: the delete removes the session and its folder; the runtime's process tree is gone after stopAll().
// Each check is a subtest, so that one surprise does not waste the turns already paid for: a failed check is
// reported and the next one runs. A check whose request Copilot never made is reported as skipped, with the reason.
//
// Safety, as the free test: only the session this test created is changed or deleted (a recording wrapper keeps its
// id; the clean-up in t.after deletes it also after a failure); the list of the user's sessions is read, never
// printed; no setting of the user is changed (the model is set on the session, the Permissions select is left alone);
// the files the turns read and write are in the test's temporary folder; nothing of the turns' text, the commands'
// output or the user's quota values is printed (differences and counts only, paths as file names). The MCP server
// is a stub inside this test (no relay is started): it is passed as the app passes its relay, so it is named "relay".
//
// Not checked here (each in docs/superpowers/backlog/2026-12-04-sdk-live-turns-deferred.md): a shell session
// approval, a mid-turn send, a skill's agent-prompt, the relay's own tools, a fork, a truncate through the window (the
// cut above is measured only), a sub-agent, the window, the packaged app, other platforms and accounts.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { completeSnapshot, cutAt } from "../backend/history-cut.mjs";
import { createBackend } from "../backend/index.mjs";
import { invokeOutcome } from "../backend/sdk-commands.mjs";
import { CANCELLED_TEXT } from "../backend/sdk-events.mjs";
import { resolveCommand } from "../copilot-command.mjs";
import { createCopilotRuntime } from "../copilot-runtime.mjs";
import { UPDATE_KINDS } from "../session-updates.mjs";
import { pickPool } from "../usage.mjs";

const LIVE = process.env.COPILOT_LIVE_TURNS === "1";
const MODEL = "claude-haiku-5.5";
const NAME = "copilot-relay live turns test";
/** The model requests of this test, in order (the header says what each one does). */
const REQUESTS = [
  "A: a turn of four tool calls (a read outside the folder, a read in it, a write, an MCP call), cards answered",
  "B: the same four calls again, no card expected for the three approved kinds",
  "S: a turn stopped at its first text",
  "P: a turn after the Stop",
  "C: one compaction (history.compact), stopped as soon as it has started",
];
const PAID = new Set(["A", "B", "S", "P", "C"]);
const P_TEXT = "Reply with the single word OK. Do not use any tools.";
const TURN_MS = 180_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms, what) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
/** true once pred() holds, false after `ms`: for what the test only records. */
async function waitFor(pred, ms) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) return false;
    await sleep(25);
  }
  return true;
}
/** `promise`, or an error with `timedOut` after `ms`. */
function within(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${what}: no answer within ${ms / 1000} s`), { timedOut: true })), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** Every process as [pid, parent pid] (as in sdk-backend-live.test.mjs). */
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
/** A text for the test's output without the home folder in it. */
const scrub = (text) => String(text ?? "").replaceAll(os.homedir(), "~");

// ---- the user's Copilot settings: compared by hashes, never printed -------------------------------------------------

const USER_FILES = ["config.json", "settings.json", "permissions-config.json"];
const hash = (text) => createHash("sha256").update(text).digest("hex");

/** Per file of Copilot's home: "absent", or the hash of each top-level key's value (the comment lines Copilot writes
 *  at the top dropped), or the hash of the whole text when it is no JSON object. */
function userFiles() {
  const out = {};
  for (const name of USER_FILES) {
    let text;
    try {
      text = readFileSync(path.join(copilotHome(), name), "utf8");
    } catch (e) {
      out[name] = e.code === "ENOENT" ? "absent" : `unreadable (${e.code})`;
      continue;
    }
    try {
      const value = JSON.parse(text.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n"));
      out[name] = value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hash(JSON.stringify(v))])) : { "(the whole file)": hash(text) };
    } catch {
      out[name] = { "(the whole file)": hash(text) };
    }
  }
  return out;
}

/** What changed between two userFiles() snapshots, as file and key names. */
function changes(before, after) {
  const out = [];
  for (const name of USER_FILES) {
    const a = before[name];
    const b = after[name];
    if (typeof a === "string" || typeof b === "string") {
      if (a !== b) out.push(`${name}: ${typeof a === "string" ? a : "present"} -> ${typeof b === "string" ? b : "present"}`);
      continue;
    }
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[k] !== b[k]) out.push(`${name}: key "${k}" ${!(k in a) ? "added" : !(k in b) ? "removed" : "changed"}`);
    }
  }
  return out;
}

// ---- the quota: differences only --------------------------------------------------------------------------------------

const round = (n) => Math.round(n * 1e4) / 1e4;
const signed = (n) => (Number.isFinite(n) ? `${n >= 0 ? "+" : ""}${round(n)}` : "?");

/** The difference of two account.getQuota snapshots (`quotaSnapshots`): every numeric field of every pool, and what
 *  the app's quota line shows (usage.mjs pickPool: premium_interactions, else chat). No absolute value. */
function quotaDiff(before, after) {
  if (!before || !after) return ["not read"];
  const lines = [];
  for (const pool of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const a = before[pool] ?? {};
    const b = after[pool] ?? {};
    const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => typeof a[f] === "number" || typeof b[f] === "number").sort();
    lines.push(`${pool}: ${fields.map((f) => `${f} ${signed((b[f] ?? NaN) - (a[f] ?? NaN))}`).join(", ") || "no numbers"}`);
  }
  const pa = pickPool(before);
  const pb = pickPool(after);
  if (pa && pb && pa.pool === pb.pool) lines.push(`the app's quota line (the ${pa.pool} pool): used ${signed(pb.used - pa.used)}, left ${signed(pb.remainingPct - pa.remainingPct)} %`);
  return lines;
}

// ---- an MCP server of the test's own (as scripts/sdk-probe/lib.mjs startMcpStub) ------------------------------------

const ECHO_TOOL = {
  name: "probe_echo",
  description: "Returns the given text with the word pong in front.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
};

/** One tool, probe_echo, over streamable HTTP on 127.0.0.1. `calls` are the texts it was called with. */
async function startMcpStub() {
  const calls = [];
  const answer = (m) => {
    const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result });
    switch (m?.method) {
      case "initialize":
        return ok({ protocolVersion: m.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "live-turns-stub", version: "0.0.0" } });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: [ECHO_TOOL] });
      case "tools/call": {
        const text = String(m.params?.arguments?.text ?? "");
        calls.push(text);
        return ok({ content: [{ type: "text", text: `pong:${text}` }], isError: false });
      }
      default:
        return m?.id == null ? null : { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m?.method}` } };
    }
  };
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        return void res.writeHead(400).end();
      }
      const replies = (Array.isArray(msg) ? msg : [msg]).map(answer).filter(Boolean);
      if (!replies.length) return void res.writeHead(202).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(msg) ? replies : replies[0]));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    calls,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

// ---- the window's view of a list of updates, for the replay's comparison ---------------------------------------------

/** What a list of updates shows: the user messages in order ({ id, text }), the agent messages (id -> text, deltas
 *  joined), the thoughts as one text, the tool calls (id -> the fields as the last update left them), the order in
 *  which messages and tools first showed, and the number of cancellation lines. Lines without a message id (a
 *  command's output) are not stored, so they are left out. */
function fold(updates) {
  const users = [];
  const agents = new Map();
  const tools = new Map();
  const order = [];
  const thoughts = [];
  let cancels = 0;
  const see = (key) => order.includes(key) || order.push(key);
  for (const u of updates) {
    const text = u.content?.text ?? "";
    switch (u.sessionUpdate) {
      case "user_message_chunk": {
        const last = users.at(-1);
        if (last && u.messageId != null && last.id === u.messageId) last.text += text;
        else users.push({ id: u.messageId ?? null, text });
        see(`u:${u.messageId}`);
        break;
      }
      case "agent_message_chunk":
        if (u.messageId == null) {
          if (text === CANCELLED_TEXT) cancels++;
          break;
        }
        agents.set(u.messageId, (agents.get(u.messageId) ?? "") + text);
        see(`a:${u.messageId}`);
        break;
      case "agent_thought_chunk":
        thoughts.push(text);
        break;
      case "tool_call":
      case "tool_call_update": {
        const { sessionUpdate, ...fields } = u;
        tools.set(u.toolCallId, { ...(tools.get(u.toolCallId) ?? {}), ...fields });
        see(`t:${u.toolCallId}`);
        break;
      }
    }
  }
  return { users, agents, tools, order, thoughts: thoughts.join(""), cancels };
}

const TOOL_FIELDS = ["title", "kind", "status", "rawInput", "locations", "content", "rawOutput", "_meta"];
const TOOL_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"]);

/** The replayed updates that do not have the design's shape (section 1, 3.6), by kind. */
function misshapen(updates) {
  const bad = [];
  for (const u of updates) {
    const text = typeof u.content?.text === "string" && u.content.type === "text";
    const ok = (() => {
      switch (u.sessionUpdate) {
        case "user_message_chunk":
          return text && typeof u.messageId === "string" && !u._meta;
        case "agent_message_chunk":
          return text && (typeof u.messageId === "string" || u.content.text === CANCELLED_TEXT);
        case "agent_thought_chunk":
          return text && typeof u.messageId === "string" && u.messageId.endsWith(":reasoning");
        case "tool_call":
          return typeof u.toolCallId === "string" && typeof u.title === "string" && TOOL_KINDS.has(u.kind) && u.status === "pending" && Array.isArray(u.locations);
        case "tool_call_update":
          return typeof u.toolCallId === "string" && ["completed", "failed"].includes(u.status);
        default:
          return UPDATE_KINDS.has(u.sessionUpdate) && u.sessionUpdate !== "usage_update";
      }
    })();
    if (!ok) bad.push(u.sessionUpdate);
  }
  return bad;
}

const expandHome = (p) => (/^~(?=[\\/]|$)/.test(p) ? path.join(os.homedir(), p.slice(1)) : p);
/** Whether the path a permission request names (with Copilot's `~` for the home folder) is inside `dir`. */
function insideOf(dir, p) {
  if (typeof p !== "string" || !p) return false;
  const rel = path.relative(dir, path.resolve(dir, expandHome(p)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

test("live turns: session approvals, Stop, slash commands, the replay and the keeper's compaction on the real Copilot CLI (spends premium requests)", { skip: LIVE ? false : "set COPILOT_LIVE_TURNS=1 to run it: it spends premium requests", timeout: 1_200_000 }, async (t) => {
  t.diagnostic(`model requests: ${REQUESTS.length}, all on ${MODEL}: ${REQUESTS.join("; ")}`);
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sdk-backend-live-turns-"));
  const cwd = path.join(tmp, "work");
  const outside = path.join(tmp, "outside");
  const promptRoot = path.join(tmp, "prompts");
  mkdirSync(cwd);
  mkdirSync(outside);
  writeFileSync(path.join(cwd, "notes.txt"), "PAPAYA\n");
  writeFileSync(path.join(cwd, "notes2.txt"), "MANGO\n");
  writeFileSync(path.join(outside, "o1.txt"), "LYCHEE\n");
  writeFileSync(path.join(outside, "o2.txt"), "GUAVA\n");
  const stub = await startMcpStub();

  // the real runtime, as main makes it, recorded as in sdk-backend-live.test.mjs: its spawns, the leases, the ids of
  // the sessions the SDK created, what deleteSession answered. Also: every event of the test's sessions as the SDK
  // delivered it (`raw`, with the step it came in), the SDK sessions by id, and the answers of commands.invoke.
  const pids = [];
  const rt = createCopilotRuntime({ spawn: (...a) => { const c = spawn(...a); pids.push(c.pid); return c; } });
  const leases = [];
  const created = new Set();
  const deletes = [];
  const raw = []; // { step, event }
  const sdkSessions = new Map();
  const invokes = []; // { name, result }
  let step = "setup";
  let active = null; // the handle a model guard stops
  let wrongModel = null;

  /** A model call (or the model a turn starts on) that is not MODEL stops the turn at once: the test pays for the
   *  cheap model only, and sends nothing after it. */
  const guard = (event) => {
    if (!PAID.has(step) || event?.agentId || wrongModel) return;
    const model = event?.type === "session.model_change" ? event.data?.newModel : event?.type === "assistant.usage" ? event.data?.model : null;
    if (typeof model !== "string" || !model || model === MODEL) return;
    wrongModel = model;
    console.warn(`[live turns] the session ran on ${model}, not ${MODEL}: the turn is stopped and no further request is sent`);
    setImmediate(() => active?.cancel());
  };
  const tee = (options) => {
    const onEvent = options?.events?.onEvent;
    if (typeof onEvent !== "function") return options;
    return {
      ...options,
      events: {
        ...options.events,
        onEvent: (event) => {
          raw.push({ step, event });
          guard(event);
          return onEvent(event);
        },
      },
    };
  };
  const spy = (session) => {
    sdkSessions.set(session.sessionId, session);
    const commands = session.rpc.commands;
    const invoke = commands.invoke.bind(commands);
    commands.invoke = async (params) => {
      const result = await invoke(params);
      invokes.push({ name: params?.name, result });
      return result;
    };
    return session;
  };
  const runtime = {
    async acquire(command) {
      const l = await rt.acquire(command);
      const client = new Proxy(l.client, {
        get(target, key) {
          if (key === "createSession")
            return async (options) => {
              const session = await target.createSession(tee(options));
              created.add(session.sessionId);
              return spy(session);
            };
          if (key === "resumeSession") return async (sid, options) => spy(await target.resumeSession(sid, tee(options)));
          if (key === "deleteSession")
            return async (sid) => {
              try {
                const r = await target.deleteSession(sid);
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

  // whatever happened: the open handles closed, the test's sessions whose folder is still there deleted, the stub and
  // the runtime stopped, the temporary folder gone
  t.after(async () => {
    for (const h of handles) await h.close().catch(() => {});
    for (const sid of created) {
      if (!existsSync(folderOf(sid))) continue;
      try {
        await backend.delete(sid, { command: settings });
      } catch (e) {
        console.warn(`[live turns] could not delete the test's session ${sid}: ${e?.message ?? e}`);
      }
      if (existsSync(folderOf(sid))) console.warn(`[live turns] the folder of the test's session ${sid} is still in Copilot's session-state`);
    }
    await stub.close().catch(() => {});
    await backend.stopAll().catch(() => {});
    rt.killAllSync();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // ---- what the handles say, and how the test answers their cards -------------------------------------------------
  const seen = []; // [kind, payload, step, handle]
  const cards = []; // one entry per permission card: what Copilot asked, what the card offered, the answer
  let policy = () => "reject_once";
  const requestData = (reqId) => raw.findLast((r) => r.event.type === "permission.requested" && r.event.data?.requestId === reqId)?.event.data ?? null;
  const completion = (reqId) => raw.findLast((r) => r.event.type === "permission.completed" && r.event.data?.requestId === reqId)?.event.data?.result ?? null;
  const listen = (h) => {
    for (const kind of ["update", "notice", "exit", "tier", "busy"]) h.on(kind, (p) => seen.push([kind, p, step, h]));
    h.on("permission", (card) => {
      seen.push(["permission", card, step, h]);
      const data = requestData(card.reqId);
      const req = data?.permissionRequest ?? {};
      const target = req.kind === "read" ? req.path : req.kind === "write" ? req.fileName : null;
      const c = {
        step,
        reqId: card.reqId,
        kind: req.kind ?? null,
        prompt: data?.promptRequest?.kind ?? null,
        accessKind: data?.promptRequest?.accessKind ?? null,
        file: typeof target === "string" && target ? path.basename(expandHome(target)) : null,
        inside: insideOf(cwd, target),
        server: req.serverName ?? null,
        tool: req.toolName ?? null,
        offered: card.options.map((o) => o.optionId),
        relay: card.relay,
        answer: null,
        taken: null,
      };
      c.answer = policy(c);
      cards.push(c);
      setImmediate(() => (c.taken = h.answerPermission(card.reqId, c.answer)));
    });
  };
  const ofKind = (c, kind) => (kind === "read" ? c.kind === "read" && c.inside : kind === "write" ? c.kind === "write" && c.inside : c.kind === "mcp" && c.server === "relay");
  const known = (c) => ["read", "write", "mcp"].some((k) => ofKind(c, k)) || (c.kind === "read" && !c.inside);
  // turn A: "Allow for this session" for the first card of each kind that offers it, never for a read outside the
  // folder; "Allow once" for the rest of those; Deny for anything else (a shell command, a URL)
  const granted = new Set();
  const policyA = (c) => {
    if (!known(c)) return "reject_once";
    const kind = ["read", "write", "mcp"].find((k) => ofKind(c, k));
    if (kind && c.offered.includes("allow_session") && !granted.has(kind)) {
      granted.add(kind);
      return "allow_session";
    }
    return "allow_once";
  };
  const policyB = (c) => (known(c) ? "allow_once" : "reject_once");
  const policyNone = () => "reject_once";
  const resultText = (reqId) => {
    const r = completion(reqId);
    if (!r) return "no completion";
    const a = r.approval;
    return `${r.kind}${a ? ` (${[a.kind, a.serverName, a.toolName].filter(Boolean).join(" ")})` : ""}`;
  };
  const describeCard = (c) =>
    `${c.kind ?? "?"}${c.prompt ? ` (prompt ${c.prompt}${c.accessKind ? ` ${c.accessKind}` : ""})` : ""}${c.file ? ` ${c.file} ${c.inside ? "in" : "outside"} the folder` : ""}${c.tool ? ` ${c.tool}` : ""}${c.relay ? " relay" : ""}; offered ${c.offered.join(", ")}; answered ${c.answer}${c.taken === false ? " (not taken)" : ""}; Copilot: ${resultText(c.reqId)}`;

  const updatesOf = (from, to = seen.length) => seen.slice(from, to).filter(([k]) => k === "update").map(([, u]) => u);
  const textOf = (updates) => updates.filter((u) => u.sessionUpdate === "agent_message_chunk" && u.messageId != null).map((u) => u.content?.text ?? "").join("");
  const usageOf = (from, to = raw.length) => {
    const u = raw.slice(from, to).filter((r) => r.event.type === "assistant.usage").map((r) => r.event.data ?? {});
    const sum = (f) => round(u.reduce((s, d) => s + (Number(d[f]) || 0), 0));
    return { calls: u.length, models: [...new Set(u.map((d) => d.model))], cost: sum("cost"), input: sum("inputTokens"), cached: sum("cacheReadTokens"), output: sum("outputTokens") };
  };
  const usageLine = (u) => `${u.calls} model calls${u.models.length ? ` on ${u.models.join(", ")}` : ""}, cost ${u.cost}, tokens in ${u.input} (cached ${u.cached}), out ${u.output}`;
  const rootIdleSince = (from) => raw.slice(from).some((r) => r.event.type === "session.idle" && !r.event.agentId);

  const marks = {}; // step -> { from, to, rawFrom, rawTo, result }
  let handle = null;
  /** One paid turn on `handle`: its result ("end_turn", "cancelled") once the turn's own session.idle has come too
   *  (so the next step starts on an idle session). A turn that does not end within TURN_MS is stopped. */
  async function send(st, label, text, answer) {
    if (wrongModel) throw new Error(`not sent: the session ran on ${wrongModel}`);
    step = label;
    policy = answer;
    const mark = (marks[label] = { from: seen.length, rawFrom: raw.length, result: null });
    const t0 = performance.now();
    const p = handle.prompt([{ type: "text", text }]);
    try {
      mark.result = await within(p, TURN_MS, `turn ${label}`);
    } catch (e) {
      if (!e?.timedOut) throw e;
      await handle.cancel();
      mark.result = await within(p, 30_000, `turn ${label} after its Stop`).catch((x) => `timed out (${x.message})`);
    } finally {
      await waitFor(() => rootIdleSince(mark.rawFrom), 15_000);
      mark.to = seen.length;
      mark.rawTo = raw.length;
      st.diagnostic(`${label}: ${mark.result} in ${Math.round(performance.now() - t0)} ms; ${usageLine(usageOf(mark.rawFrom, mark.rawTo))}`);
    }
    return mark;
  }
  const quota = () =>
    rt.withClient({ command: settings.command, deadlineMs: 15_000 }, (client) => client.rpc.account.getQuota({})).then(
      (q) => q?.quotaSnapshots ?? null,
      (e) => (t.diagnostic(`quota not read: ${scrub(e?.message ?? e)}`), null),
    );
  /** Whether Copilot stores a session now (its persisted events answer): a free call. */
  const journal = async (sid) => {
    const l = await runtime.acquire(settings.command);
    try {
      await within(l.client.rpc.sessions.readPersistedEvents({ sessionId: sid, max: 1 }), 15_000, "readPersistedEvents");
      return "stores";
    } catch (e) {
      return String(e?.message ?? e).endsWith(`Persisted event journal is unavailable for session ${sid}`) ? "does not store" : `cannot say (${scrub(e?.message ?? e)})`;
    } finally {
      l.release();
    }
  };
  const byId = (opts, oid) => opts.find((o) => o.id === oid);
  const params = { cwd, command: settings, tier: "default", tierOf: () => "default", promptText: "A live turns test of copilot-relay.", relay: { name: "relay", url: stub.url, headers: {} } };

  // ---- free: the runtime, a create, the account's checks, the built-in commands, the model set ----------------------
  assert.equal((await backend.listSessions()).complete, true);
  assert.equal(pids.length, 1, "one runtime");
  handle = await backend.createSession(params);
  handles.push(handle);
  listen(handle);
  active = handle;
  const id = handle.sessionId;
  assert.ok(created.has(id));
  await handle.start();
  const modelSelect = byId(handle.configOptions, "model");
  assert.ok(modelSelect?.options.some((v) => v.value === MODEL), `${MODEL} is not offered on this account: the test makes no model request`);
  assert.equal(byId(handle.configOptions, "allow_all")?.currentValue, "off", "the Permissions select is not off, so Copilot would not ask: the test makes no model request and changes no setting");
  assert.equal(byId(handle.configOptions, "mode")?.currentValue, "interactive");
  const names = (seen.findLast(([k, u]) => k === "update" && u.sessionUpdate === "available_commands_update")?.[1].availableCommands ?? []).map((c) => c.name);
  for (const name of ["usage", "context"]) assert.ok(names.includes(name), `the window's list has /${name}`);
  // the built-in names (commands backlog A3) from the runtime's own list, which says which entries are built in;
  // names only, a skill of the user is not printed
  const listing = await sdkSessions.get(id).rpc.commands.list({ includeBuiltins: true, includeSkills: true });
  const builtins = (listing?.commands ?? []).filter((c) => c?.kind === "builtin").map((c) => c.name);
  t.diagnostic(`built-in commands (${builtins.length}): ${builtins.join(" ")}`);
  assert.ok(builtins.includes("compact"), "the built-in /compact is listed");

  // the model, on this session only: the user's files are compared right after the set, before any request
  const filesBefore = userFiles();
  assert.equal(await handle.rename(NAME), NAME);
  const noticesBefore = seen.filter(([k]) => k === "notice").length;
  const afterSet = await handle.setConfigOption("model", MODEL);
  assert.equal(byId(afterSet, "model").currentValue, MODEL, "the model set did not apply: the test makes no model request");
  for (const [, p] of seen.filter(([k]) => k === "notice").slice(noticesBefore)) t.diagnostic(`notice of the model set: ${scrub(p.text)}`);
  assert.deepEqual(changes(filesBefore, userFiles()), [], "the model set changed the user's Copilot settings (names only): no model request is made");
  // turnless backlog A4: whether a model switch before the first turn makes Copilot store the session
  t.diagnostic(`after a model switch, before the first turn, Copilot ${await journal(id)} the session`);
  for (const pid of treeOf(pids[0])) tree.add(pid);

  const q0 = await quota();

  // ---- 5: the session approvals ----------------------------------------------------------------------------------
  const fourSteps = (o, notes, w, ping) =>
    [
      "Do these four steps in this order, one tool call per step, each after the previous one has finished:",
      `1. Read the file ${path.join(outside, o)} with the view tool.`,
      `2. Read the file ${notes} in the current folder with the view tool.`,
      `3. Create the file ${w} in the current folder, containing the single word OK, with the create tool.`,
      `4. Call the probe_echo tool with the text ${ping}.`,
      "Then reply with the single word DONE.",
    ].join("\n");

  await t.test("turn A: a read outside the folder, a read in it, a write and an MCP call; each card answered", { timeout: TURN_MS + 120_000 }, async (st) => {
    const mark = await send(st, "A", fourSteps("o1.txt", "notes.txt", "w1.txt", "ping-1"), policyA);
    for (const c of cards.filter((c) => c.step === "A")) st.diagnostic(`card: ${describeCard(c)}`);
    for (const pid of treeOf(pids[0])) tree.add(pid);
    assert.equal(mark.result, "end_turn");
  });
  await t.test("turn B: the same four calls again", { timeout: TURN_MS + 120_000 }, async (st) => {
    if (!marks.A) return st.skip("turn A was not sent");
    const mark = await send(st, "B", fourSteps("o2.txt", "notes2.txt", "w2.txt", "ping-2"), policyB);
    for (const c of cards.filter((c) => c.step === "B")) st.diagnostic(`card: ${describeCard(c)}`);
    assert.equal(mark.result, "end_turn");
  });

  /** The tool calls of a step that named `file` and ended, by their updates. */
  const toolRan = (label, file) => {
    const m = marks[label];
    if (!m) return false;
    const { tools } = fold(updatesOf(m.from, m.to));
    return [...tools.values()].some((x) => x.status === "completed" && (x.locations ?? []).some((l) => path.basename(String(l.path)) === file));
  };
  // the prompt kind with which a request of each kind can be approved for the session (sdk-permissions.mjs TOOL_PROMPT)
  const TOOL_PROMPT = { read: "read", write: "write", mcp: "mcp" };
  const approvalTest = (kind, label, evidence) =>
    t.test(`session approval of ${label}: offered and taken in turn A, no request in turn B (design 5)`, async (st) => {
      if (marks.A?.result !== "end_turn" || marks.B?.result !== "end_turn") return st.skip("turn A or B did not end normally");
      const asked = cards.filter((c) => c.step === "A" && ofKind(c, kind));
      if (!asked.length) return st.skip(`Copilot asked nothing for ${label} in turn A: the approval could not be checked (see the backlog)`);
      // a read or MCP card of a tool prompt offers the session option (design 5, sessionApproval); a write's offer
      // follows Copilot's canOfferSessionApproval, and a path prompt offers none: Copilot's word, measured, no fault
      for (const c of asked.filter((c) => kind !== "write" && c.prompt === TOOL_PROMPT[kind])) {
        assert.ok(c.offered.includes("allow_session"), `a ${c.prompt} prompt offers "Allow for this session" (offered ${c.offered.join(", ")})`);
      }
      const first = asked.find((c) => c.answer === "allow_session");
      if (!first) return st.skip(`no card for ${label} offered "Allow for this session": ${asked.map(describeCard).join(" | ")}`);
      assert.equal(first.taken, true, "the backend took the answer");
      const result = completion(first.reqId);
      st.diagnostic(`Copilot recorded: ${resultText(first.reqId)}`);
      assert.equal(result?.kind, "approved-for-session");
      if (kind === "mcp") assert.equal(first.relay, false, "a tool that is no relay tool is not marked relay, also on the server named relay");
      const again = cards.filter((c) => c.step === "B" && ofKind(c, kind));
      assert.deepEqual(again.map(describeCard), [], `after "Allow for this session" no request for ${label} may come`);
      evidence();
    });
  await approvalTest("read", "a read in the working folder", () => assert.ok(toolRan("B", "notes2.txt"), "turn B read notes2.txt (else the check proves nothing)"));
  await approvalTest("write", "a write in the working folder", () => {
    assert.equal(readFileSync(path.join(cwd, "w1.txt"), "utf8").trim(), "OK", "turn A wrote w1.txt");
    assert.ok(existsSync(path.join(cwd, "w2.txt")), "turn B wrote w2.txt (else the check proves nothing)");
    assert.equal(readFileSync(path.join(cwd, "w2.txt"), "utf8").trim(), "OK");
  });
  await approvalTest("mcp", "an MCP tool", () => {
    assert.ok(stub.calls.includes("ping-1"), "turn A called the stub");
    assert.ok(stub.calls.includes("ping-2"), "turn B called the stub (else the check proves nothing)");
  });
  await t.test("a read outside the working folder: what Copilot asks (measured; design 5, V25)", (st) => {
    if (!marks.A) return st.skip("turn A was not sent");
    const a = cards.find((c) => c.step === "A" && c.kind === "read" && !c.inside);
    const b = cards.find((c) => c.step === "B" && c.kind === "read" && !c.inside);
    st.diagnostic(`turn A, o1.txt: ${a ? describeCard(a) : "no request"}; the view ${toolRan("A", "o1.txt") ? "ran" : "did not run"}`);
    st.diagnostic(`turn B, o2.txt, after the read approval of turn A: ${b ? describeCard(b) : "no request"}; the view ${toolRan("B", "o2.txt") ? "ran" : "did not run"}`);
    const other = cards.filter((c) => !known(c));
    st.diagnostic(`other cards (denied): ${other.map(describeCard).join(" | ") || "none"}`);
    // a path prompt offers no session approval: one { kind: "read" } could allow every read (design 5, V25)
    for (const c of [a, b]) if (c?.prompt === "path") assert.ok(!c.offered.includes("allow_session"), "a path prompt offers no session option");
  });

  // ---- 3.5, 4.2: Stop, then the next prompt ------------------------------------------------------------------------
  await t.test("Stop during a turn: the prompt settles cancelled, the line shows once, the next prompt runs (design 3.5, 4.2)", { timeout: 300_000 }, async (st) => {
    if (wrongModel) return st.skip(`the session ran on ${wrongModel}`);
    step = "S";
    policy = policyNone;
    const mark = (marks.S = { from: seen.length, rawFrom: raw.length, result: null });
    const t0 = performance.now();
    const p = handle.prompt([{ type: "text", text: "Write the numbers from 1 to 400, one per line, with no other text. Do not use any tools." }]);
    const texted = await waitFor(() => updatesOf(mark.from).some((u) => u.sessionUpdate === "agent_message_chunk" && u.messageId != null), 60_000);
    const stopAt = performance.now();
    await handle.cancel();
    mark.result = await within(p, 60_000, "the stopped turn").catch((e) => `failed: ${e.message}`);
    const settledAt = performance.now();
    await waitFor(() => rootIdleSince(mark.rawFrom), 15_000);
    mark.to = seen.length;
    mark.rawTo = raw.length;
    const aborts = raw.slice(mark.rawFrom, mark.rawTo).filter((r) => r.event.type === "abort" && !r.event.agentId).map((r) => r.event.data?.reason);
    st.diagnostic(`S: ${texted ? "first text" : "no text"} after ${Math.round(stopAt - t0)} ms; settled ${Math.round(settledAt - stopAt)} ms after the Stop: ${mark.result}; aborts: ${aborts.join(", ") || "none"}; ${usageLine(usageOf(mark.rawFrom, mark.rawTo))}`);
    const stopped = { busy: handle.busy, open: handle.pendingPermissions };
    // the next prompt first, so that its check runs also when the Stop's fails
    const after = await send(st, "P", P_TEXT, policyNone);
    assert.equal(mark.result, "cancelled", "the stopped prompt settles cancelled (end_turn: the model was faster than the Stop)");
    const lines = updatesOf(mark.from, mark.to).filter((u) => u.sessionUpdate === "agent_message_chunk" && u.messageId == null && u.content?.text === CANCELLED_TEXT);
    assert.equal(lines.length, 1, "the cancellation line, once");
    assert.ok(aborts.includes("user_initiated"), "abort { user_initiated }");
    assert.deepEqual(stopped, { busy: false, open: 0 }, "nothing busy or open after the Stop");
    assert.equal(after.result, "end_turn", "the prompt after the Stop runs");
    assert.match(textOf(updatesOf(after.from, after.to)), /\bOK\b/i, "and is answered");
  });

  // ---- 4.3: slash commands (free) ----------------------------------------------------------------------------------
  await t.test("slash commands through commands.invoke: /usage and /context (design 4.3, commands backlog A1; no model request)", { timeout: 120_000 }, async (st) => {
    policy = policyNone;
    for (const name of ["usage", "context"]) {
      step = `/${name}`;
      const from = seen.length;
      const rawFrom = raw.length;
      const n = invokes.length;
      const result = await within(handle.command(name, ""), 30_000, `/${name}`);
      await sleep(300);
      const invoked = invokes.slice(n).find((i) => i.name === name);
      st.diagnostic(`/${name}: ${result}; Copilot's result kind: ${invoked?.result?.kind ?? "none recorded"} (keys ${Object.keys(invoked?.result ?? {}).join(", ")}); ${usageLine(usageOf(rawFrom))}`);
      assert.equal(result, "end_turn");
      assert.ok(invoked, "commands.invoke answered");
      // the window gets what invokeOutcome makes of the result (the text itself is not printed)
      const expected = invokeOutcome(name, invoked.result, "");
      const shown = seen.slice(from);
      const chunks = shown.filter(([k, u]) => k === "update" && u.sessionUpdate === "agent_message_chunk").map(([, u]) => u);
      assert.ok(!expected.send, `/${name} is an agent-prompt: it would start a turn`);
      assert.deepEqual(chunks.map((u) => u.content?.text), expected.text ? [expected.text] : [], "the line the window shows");
      assert.ok(chunks.every((u) => u.messageId == null), "a command's line has no message id (it is not stored)");
      assert.deepEqual(shown.filter(([k]) => k === "notice").map(([, p]) => p.text), expected.notice ? [expected.notice] : [], "the notice");
      assert.equal(usageOf(rawFrom).calls, 0, "no model call");
      assert.equal(raw.slice(rawFrom).filter((r) => r.event.type === "user.message" && !r.event.agentId).length, 0, "no user message");
    }
  });

  // ---- 3.6: the replay -------------------------------------------------------------------------------------------
  let reopened = null;
  let replay1 = null;
  /** Opens the test's session again and returns the updates its start() emitted (the replay and the state after
   *  it) and everything else it emitted until then. */
  const openAgain = async (label) => {
    step = label;
    policy = policyNone;
    const h = await backend.openSession({ ...params, sessionId: id });
    handles.push(h);
    listen(h);
    active = h;
    const from = seen.length;
    await h.start();
    const during = seen.slice(from);
    return { h, replayed: during.filter(([k]) => k === "update").map(([, u]) => u), other: during.filter(([k]) => k !== "update") };
  };
  await t.test("replay: closed and opened again, the stored session shows what its turns showed (design 3.6)", { timeout: 180_000 }, async (st) => {
    step = "close";
    await handle.close();
    assert.deepEqual(deletes, [], "a session with turns is not deleted by its close");
    assert.equal(existsSync(folderOf(id)), true);
    const entry = (await backend.listSessions()).sessions.find((s) => s.sessionId === id);
    const opened = await openAgain("open");
    reopened = opened.h;
    replay1 = opened.replayed;
    await sleep(500); // the live events held during the open come after start()
    const live = seen.filter(([k, , s, h]) => k === "update" && h === handle && PAID.has(s)).map(([, u, s]) => ({ u, s }));
    const L = fold(live.map((x) => x.u));
    const R = fold(replay1);
    st.diagnostic(`live: ${L.users.length} user messages, ${L.agents.size} agent messages, ${L.tools.size} tool calls, ${L.cancels} cancellation lines, thoughts ${L.thoughts.length} characters`);
    st.diagnostic(`replay: ${R.users.length} user messages, ${R.agents.size} agent messages, ${R.tools.size} tool calls, ${R.cancels} cancellation lines, thoughts ${R.thoughts.length} characters (${R.thoughts === L.thoughts ? "the same text" : "another text"})`);
    const stepOf = new Map();
    for (const { u, s } of live) if (u.sessionUpdate === "agent_message_chunk" && u.messageId != null && !stepOf.has(u.messageId)) stepOf.set(u.messageId, s);
    const cut = [...L.agents.keys()].filter((m) => stepOf.get(m) === "S");
    st.diagnostic(`the text of the stopped turn: ${cut.map((m) => (!R.agents.has(m) ? "not replayed" : R.agents.get(m) === L.agents.get(m) ? "replayed whole" : "replayed with another text")).join(", ") || "none was shown"}`);

    assert.deepEqual(misshapen(replay1), [], "every replayed update has the design's shape (no usage_update)");
    assert.equal(replay1.filter((u) => u.status === "in_progress").length, 0, "no tool runs in a replay");
    assert.deepEqual(R.users, L.users, "the user messages: ids, texts, order (a command leaves none)");
    assert.deepEqual([...L.agents.keys()].filter((m) => !R.agents.has(m) && stepOf.get(m) !== "S"), [], "every agent message is replayed, but the text a Stop cut off");
    assert.deepEqual([...R.agents.keys()].filter((m) => !L.agents.has(m)), [], "no agent message the turns did not show");
    assert.deepEqual([...R.agents].filter(([m, text]) => stepOf.get(m) !== "S" && text !== L.agents.get(m)).map(([m]) => m), [], "each message with the text its deltas showed");
    assert.deepEqual([...R.tools.keys()].sort(), [...L.tools.keys()].sort(), "the same tool calls");
    const differ = [];
    for (const [tid, r] of R.tools) for (const f of TOOL_FIELDS) if (!isDeepStrictEqual(r[f], L.tools.get(tid)?.[f])) differ.push(`${r.kind ?? "?"} tool: ${f}`);
    assert.deepEqual(differ, [], "each tool call ends as it ended live");
    assert.equal(R.cancels, L.cancels, "the Stop's cancellation line, from the stored abort");
    const common = (a, b) => a.filter((k) => b.includes(k));
    assert.deepEqual(common(R.order, L.order), common(L.order, R.order), "in the order the turns showed them");
    // the state after the replay (3.6) and the resumed session's model (6)
    assert.ok(replay1.some((u) => u.sessionUpdate === "session_info_update" && u.title === NAME), "the name after the replay");
    assert.ok(replay1.some((u) => u.sessionUpdate === "available_commands_update"), "the command list after the replay");
    assert.equal(byId(reopened.configOptions, "model").currentValue, MODEL, "the resumed session runs on the model it had");
    assert.deepEqual(opened.other.map(([k, p]) => `${k}: ${scrub(p?.text ?? "")}`), [], "no notice (in use), card, exit, tier or busy during the open");
    // the list read after the close (4.1): a session with turns is listed, with the name set before its first turn
    assert.ok(entry, "listed after its turns");
    assert.equal(entry.title, NAME, "listed with its name");
  });

  // ---- 4.4: the keeper's compaction, and a Stop during it ------------------------------------------------------------
  let q1 = null;
  await t.test("the keeper's compaction (history.compact) with a Stop as soon as it has started (design 4.4, commands backlog A2)", { timeout: 360_000 }, async (st) => {
    if (!reopened || reopened.exited) return st.skip("the session was not opened again");
    if (wrongModel) return st.skip(`the session ran on ${wrongModel}`);
    step = "C";
    policy = policyNone;
    const from = seen.length;
    const rawFrom = raw.length;
    const t0 = performance.now();
    const compacting = reopened.compact("Keep the words the user asked to remember.").then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
    const began = await waitFor(() => raw.slice(rawFrom).some((r) => r.event.type === "session.compaction_start"), 30_000);
    const stopAt = performance.now();
    await reopened.cancel();
    const out = await within(compacting, 300_000, "the compaction");
    const doneAt = performance.now();
    await sleep(1000); // a compaction_complete or a usage that comes after the answer
    const events = raw.slice(rawFrom).map((r) => r.event);
    const start = events.find((e) => e.type === "session.compaction_start")?.data;
    const end = events.find((e) => e.type === "session.compaction_complete")?.data;
    const pick = (d, keys) => (d ? JSON.stringify(Object.fromEntries(keys.filter((k) => k in d).map((k) => [k, d[k]]))) : "none");
    st.diagnostic(`compaction_start ${began ? `after ${Math.round(stopAt - t0)} ms` : "not within 30 s"}: ${pick(start, ["model", "trigger", "execution", "currentTokens"])}`);
    st.diagnostic(`compact() ${out.ok ? `answered success ${out.v?.success}${out.v?.text ? ` ("${out.v.text}")` : ""}` : `rejected: ${scrub(out.e?.message ?? out.e)}`}, ${Math.round(doneAt - stopAt)} ms after the Stop`);
    st.diagnostic(`compaction_complete: ${pick(end, ["success", "outcome", "error", "messagesRemoved", "preCompactionTokens", "postCompactionTokens", "tokensRemoved"])}`);
    st.diagnostic(`events after the Stop: aborts ${events.filter((e) => e.type === "abort").map((e) => e.data?.reason).join(", ") || "none"}; cancellation infos ${events.filter((e) => e.type === "session.info" && e.data?.infoType === "cancellation").length}; model calls started ${events.filter((e) => e.type === "model.model_call_started").length}; ${usageLine(usageOf(rawFrom))}`);
    if (start?.model && start.model !== MODEL) st.diagnostic(`the compaction ran on ${start.model}`);
    q1 = await quota();
    assert.deepEqual(seen.slice(from).filter(([k, p]) => k === "busy" && p.busy).length, 0, "a compaction is no turn: busy stays off (fixture compact)");
    assert.equal(reopened.busy, false);
    assert.equal(reopened.exited, false, "the session is still open");
  });
  if (!q1) q1 = await quota();
  for (const line of quotaDiff(q0, q1)) t.diagnostic(`quota, before turn A to after the compaction: ${line}`);

  await t.test("replay after the compaction: the history from before it is still shown (design 3.6)", { timeout: 180_000 }, async (st) => {
    if (!replay1 || !reopened) return st.skip("the first replay did not run");
    step = "close 2";
    await reopened.close();
    const { h, replayed, other } = await openAgain("open 2");
    await h.close();
    const A = fold(replay1);
    const B = fold(replayed);
    st.diagnostic(`cancellation lines: ${A.cancels} before the compaction, ${B.cancels} after it and its Stop; thoughts ${B.thoughts === A.thoughts ? "the same" : "another text"}`);
    assert.deepEqual(B.users, A.users, "the user messages");
    assert.deepEqual([...B.agents], [...A.agents], "the agent messages");
    assert.deepEqual([...B.tools], [...A.tools], "the tool calls");
    assert.deepEqual(other.map(([k, p]) => `${k}: ${scrub(p?.text ?? "")}`), [], "no notice, card, exit, tier or busy during the open");
  });

  // ---- 4.3: a cut while the session stays open (measured only; free calls, no model request) ------------------------
  /** The stored events of a session, every page of readPersistedEvents (as the backend's readStored): free. */
  const storedEvents = async (sid) => {
    const l = await runtime.acquire(settings.command);
    try {
      const pages = [];
      let cursor;
      while (pages.length < 100) {
        const page = await within(l.client.rpc.sessions.readPersistedEvents({ sessionId: sid, max: 1000, ...(cursor !== undefined ? { cursor } : {}) }), 15_000, "readPersistedEvents");
        pages.push(page);
        if (page?.cursorStatus !== "ok" || page.hasMore !== true || typeof page.cursor !== "string" || page.cursor === cursor) break;
        cursor = page.cursor;
      }
      return completeSnapshot(pages);
    } finally {
      l.release();
    }
  };
  /** What the runtime says of the test's session now, as rows of the table: counts, numbers, ids of the model and the
   *  mode, key names; never a text. A call that fails gives its first words. `byType`: getEvents() by event type. */
  const readState = async (session, sid) => {
    const rows = {};
    let byType = null;
    let snapshotKeys = null;
    const ask = async (names, call, show) => {
      try {
        const v = show(await within(Promise.resolve().then(call), 15_000, names[0]));
        names.forEach((n, i) => (rows[n] = String(v[i])));
      } catch (e) {
        const why = scrub(String(e?.message ?? e).split(/\r?\n/)[0]).replace(/^Request \S+ failed with message: /, "");
        for (const n of names) rows[n] = `failed: ${why.length > 50 ? `${why.slice(0, 49)}…` : why}`;
      }
    };
    const rpc = session.rpc;
    await ask(["contextInfo: total / conversation", "contextInfo: system / tools / mcp", "contextInfo: limit / model"], () => rpc.metadata.contextInfo({ promptTokenLimit: 0, outputTokenLimit: 0, resolveOutputTokenLimit: false }), (v) => {
      const c = v?.contextInfo;
      if (!c) return [String(c), "-", "-"];
      return [`${c.totalTokens} / ${c.conversationTokens}`, `${c.systemTokens} / ${c.toolDefinitionsTokens} / ${c.mcpToolsTokens}`, `${c.limit} / ${c.modelName}`];
    });
    await ask(["heaviest messages: count / tokens"], () => rpc.metadata.getContextHeaviestMessages({}), (v) => [`${v?.messages?.length ?? "?"} / ${v?.totalTokens ?? "?"}`]);
    await ask(["recomputed: total / messages / system"], () => rpc.metadata.recomputeContextTokens({ modelId: MODEL }), (v) => [`${v?.totalTokens} / ${v?.messagesTokenCount} / ${v?.systemTokenCount}`]);
    await ask(["todos (plan.readSqlTodos)"], () => rpc.plan.readSqlTodos(), (v) => [Array.isArray(v?.rows) ? v.rows.length : "?"]);
    if (typeof rpc.config?.read === "function") await ask(["config.read: keys"], () => rpc.config.read(), (v) => [Object.keys(v ?? {}).sort().join(",") || "none"]);
    else rows["config.read: keys"] = "no such call in this SDK";
    await ask(["config: mode / permissions / agent"], () => Promise.all([rpc.mode.get(), rpc.permissions.getMode(), rpc.agent.getCurrent()]), ([m, p, a]) => [`${typeof m === "string" ? m : m?.mode} / ${p?.mode} / ${a?.agent ? "set" : "none"}`]);
    await ask(["snapshot: keys", "snapshot: model / mode"], () => rpc.metadata.snapshot(), (v) => {
      snapshotKeys = Object.keys(v ?? {}).sort();
      const mode = typeof v?.currentMode === "string" ? v.currentMode : v?.currentMode ? `{${Object.keys(v.currentMode).join(",")}}` : "-";
      return [snapshotKeys.length, `${v?.selectedModel ?? "-"} / ${mode}`];
    });
    await ask(["getCurrent: model / effort / tier"], () => rpc.model.getCurrent(), (v) => [`${v?.modelId ?? "-"} / ${v?.reasoningEffort ?? "-"} / ${v?.contextTier ?? "-"}`]);
    try {
      const bytes = readFileSync(path.join(folderOf(sid), "events.jsonl"));
      rows["events.jsonl: bytes / lines"] = `${bytes.length} / ${bytes.toString("utf8").split("\n").filter((l) => l.trim()).length}`;
    } catch (e) {
      rows["events.jsonl: bytes / lines"] = e?.code === "ENOENT" ? "absent" : `failed: ${e?.code ?? "?"}`;
    }
    await ask(["getEvents(): count"], () => session.getEvents(), (v) => {
      byType = {};
      for (const e of Array.isArray(v) ? v : []) byType[e?.type] = (byType[e?.type] ?? 0) + 1;
      return [Array.isArray(v) ? v.length : "?"];
    });
    return { rows, byType, snapshotKeys };
  };
  const replayRow = (updates) => {
    const f = fold(updates);
    return `${f.users.length} / ${f.agents.size} / ${f.tools.size} / ${f.cancels}`;
  };
  /** The readings side by side, one line each (diagnostics keep their spaces). */
  const tableLines = (heads, columns) => {
    const names = [...new Set(columns.flatMap((c) => Object.keys(c)))];
    const cell = (c, n) => c[n] ?? "-";
    const widths = [Math.max(...names.map((n) => n.length)), ...columns.map((c, i) => Math.max(heads[i].length, ...names.map((n) => cell(c, n).length)))];
    const line = (parts) => parts.map((p, i) => p.padEnd(widths[i])).join(" | ");
    return [line(["", ...heads]), ...names.map((n) => line([n, ...columns.map((c) => cell(c, n))]))];
  };
  const typeDiff = (a, b) => {
    if (!a || !b) return "not read";
    const parts = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap((k) => ((b[k] ?? 0) === (a[k] ?? 0) ? [] : [`${k} ${signed((b[k] ?? 0) - (a[k] ?? 0))}`]));
    return parts.join(", ") || "the same";
  };
  const keyDiff = (a, b) => {
    if (!a || !b) return "not read";
    const plus = b.filter((k) => !a.includes(k));
    const minus = a.filter((k) => !b.includes(k));
    return plus.length || minus.length ? [...plus.map((k) => `+${k}`), ...minus.map((k) => `-${k}`)].join(" ") : "the same";
  };
  await t.test("a cut of the history while the session stays open: the runtime's state before, after the cut and after a resume (design 4.3, 7; measured only, no model request)", { timeout: 300_000 }, async (st) => {
    if (marks.P?.result !== "end_turn") return st.skip("turn P did not run: nothing to cut");
    policy = policyNone;
    const rawFrom = raw.length;
    const open3 = await openAgain("open 3");
    const session = sdkSessions.get(id);
    step = "read";
    const before = await readState(session, id);
    before.rows["replay: users / agents / tools / cancels"] = replayRow(open3.replayed);
    // where the app cuts before turn P's message (history-cut.mjs, as handle.truncate and the confirm dialog compute it)
    const target = { ordinal: 4, text: P_TEXT, where: "beforeUser" };
    const counted = await backend.countFrom(id, target, { command: settings }).catch((e) => ({ error: scrub(e?.message ?? e) }));
    const cut = await storedEvents(id).then((events) => cutAt(events, target)).catch((e) => ({ error: e }));
    if (cut.error || !cut.eventId) {
      await open3.h.close();
      return st.skip(`no cut: ${cut.error ? scrub(cut.error.message ?? cut.error) : "the target is the end of the history"} (countFrom: ${JSON.stringify(counted)})`);
    }
    step = "cut";
    const cutFrom = raw.length;
    const done = await within(Promise.resolve().then(() => session.rpc.history.truncate({ eventId: cut.eventId })), 30_000, "history.truncate").catch((e) => ({ error: scrub(e?.message ?? e) }));
    await sleep(500); // what the runtime sends on the cut
    const sent = {};
    for (const r of raw.slice(cutFrom)) sent[r.event.type] = (sent[r.event.type] ?? 0) + 1;
    st.diagnostic(`the app's cut before turn P's message: removes ${cut.removedUserMessages} user messages, ${cut.removedEvents} stored events (backend.countFrom: ${counted.error ? `failed: ${counted.error}` : `${counted.removedUserMessages} / ${counted.removedEvents}`})`);
    st.diagnostic(`history.truncate: ${done?.error ? `failed: ${done.error}` : `eventsRemoved ${done?.eventsRemoved}${done?.checkpointCleanupFailed ? ", the checkpoint clean-up failed" : ""}`}; the runtime sent: ${Object.entries(sent).map(([k, n]) => `${k} ×${n}`).join(", ") || "nothing"}`);
    step = "read";
    const usable = await within(Promise.resolve().then(() => session.rpc.model.getCurrent()), 15_000, "model.getCurrent after the cut").then(() => true, (e) => `failed: ${scrub(e?.message ?? e)}`);
    const afterCut = await readState(session, id);
    afterCut.rows["replay: users / agents / tools / cancels"] = "(not opened)";
    step = "close 3";
    await open3.h.close();
    const open4 = await openAgain("open 4");
    step = "read";
    const resumed = await readState(sdkSessions.get(id), id);
    resumed.rows["replay: users / agents / tools / cancels"] = replayRow(open4.replayed);
    step = "close 4";
    await open4.h.close();
    for (const line of tableLines(["before", "after cut", "after resume"], [before.rows, afterCut.rows, resumed.rows])) st.diagnostic(line);
    st.diagnostic(`getEvents() by type, before: ${Object.entries(before.byType ?? {}).sort().map(([k, n]) => `${k} ${n}`).join(", ") || "not read"}`);
    st.diagnostic(`getEvents() by type, after the cut: ${typeDiff(before.byType, afterCut.byType)}; after the resume: ${typeDiff(before.byType, resumed.byType)}`);
    st.diagnostic(`snapshot keys, before: ${before.snapshotKeys?.join(", ") ?? "not read"}; after the cut: ${keyDiff(before.snapshotKeys, afterCut.snapshotKeys)}; after the resume: ${keyDiff(before.snapshotKeys, resumed.snapshotKeys)}`);
    const others = [...open3.other, ...open4.other].map(([k]) => k);
    st.diagnostic(`the handles besides updates during the opens: ${others.join(", ") || "nothing"}; ${usageLine(usageOf(rawFrom))}`);
    assert.equal(usable, true, "a free call answers on the session after the cut");
  });

  // ---- 7: the delete; the model; what the account paid ------------------------------------------------------------------
  await t.test("delete: the test's session and its folder go (design 7)", async () => {
    step = "delete";
    for (const h of handles) await h.close();
    assert.deepEqual(await backend.delete(id, { command: settings }), { leftover: null, store: {} });
    assert.deepEqual(deletes, ["ok"], "Copilot deleted it");
    assert.equal(existsSync(folderOf(id)), false, "Copilot removed its folder");
    assert.deepEqual([...created], [id], "the test created one session");
    assert.ok(leases.every((l) => l.released), "every lease given back");
    assert.deepEqual(seen.filter(([k]) => k === "exit"), [], "no exit");
  });
  await t.test(`every model call ran on ${MODEL}`, (st) => {
    st.diagnostic(`all steps: ${usageLine(usageOf(0))}`);
    for (const [label, text] of seen.filter(([k]) => k === "notice").map(([, p, s]) => [s, p.text])) st.diagnostic(`notice in ${label}: ${scrub(text)}`);
    assert.equal(wrongModel, null, `the session ran on ${wrongModel}`);
    assert.deepEqual(usageOf(0).models.filter((m) => m !== MODEL), []);
  });
  const q2 = await quota();
  if (q1 && q2 && !isDeepStrictEqual(q1, q2)) for (const line of quotaDiff(q0, q2)) t.diagnostic(`quota, before turn A to the end: ${line}`);

  // ---- the runtime's stop, the user's settings -----------------------------------------------------------------------
  assert.equal(pids.length, 1, "one runtime for the whole test");
  for (const pid of treeOf(pids[0])) tree.add(pid);
  t.diagnostic(`the runtime's process tree: ${tree.size} processes`);
  await backend.stopAll();
  await until(() => [...tree].every((pid) => !alive(pid)), 15_000, "the runtime's processes to end").catch(() => {});
  await t.test("no process of the runtime is left", () => {
    assert.equal(rt.size(), 0);
    assert.deepEqual([...tree].filter(alive), []);
  });
  await t.test("the user's Copilot settings are as before the model set (names of what changed only)", () => {
    assert.deepEqual(changes(filesBefore, userFiles()), []);
  });
});
