// Copilot session history files (session-state/<id>/events.jsonl + workspace.yaml), read only: counts, message times,
// the content search, the creation date. Pure Node built-ins, no Electron. Fork, truncate and delete are calls of the
// SDK backend (backend/sdk-backend.mjs); the writers that edited these files for the ACP backend went in task 3.33.
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { isCompactReply, isKeepAlive } from "./cache-keeper.mjs";

const require = createRequire(import.meta.url);
const MessageText = require("./renderer/message-text.js");
const FindText = require("./renderer/find-text.js");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORMAT_ERROR = "Unrecognized session history format";

/** $COPILOT_HOME or ~/.copilot, resolved at call time (same default as relayConfig in main.mjs). */
export function copilotHome() {
  return process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
}

/** True if `id` looks like a Copilot session id (UUID). */
export function isSessionId(id) {
  return typeof id === "string" && UUID.test(id);
}

/** $COPILOT_HOME/session-state, resolved at call time. */
export function sessionStateDir() {
  return path.join(copilotHome(), "session-state");
}

/** Real path of a session's dir; throws unless `id` is a UUID naming a real directory directly in session-state. */
export function sessionDir(id) {
  if (!isSessionId(id)) throw new Error(`Invalid session id: ${id}`);
  let root;
  let st;
  try {
    root = fs.realpathSync(sessionStateDir());
    st = fs.lstatSync(path.join(root, id));
  } catch {
    throw Object.assign(new Error(`Session not found: ${id}`), { code: "ENOSESSION" });
  }
  if (!st.isDirectory()) throw new Error(`Session ${id} is not a directory`);
  const dir = fs.realpathSync(path.join(root, id));
  if (path.dirname(dir) !== root) throw new Error(`Session ${id} is outside ${root}`);
  return dir;
}

/** Parsed events plus their raw lines. Throws for a file that is not Copilot's history format. */
export function readEvents(dir) {
  const lines = fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").split("\n").filter((l) => l.trim());
  const events = lines.map((line, i) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      throw new Error(`${FORMAT_ERROR} (line ${i + 1} is not JSON)`);
    }
    if (typeof e?.type !== "string") throw new Error(`${FORMAT_ERROR} (line ${i + 1} has no type)`);
    return e;
  });
  if (events[0]?.type !== "session.start") throw new Error(`${FORMAT_ERROR} (no session.start)`);
  return { events, lines };
}

/** A message the user wrote: the cache keeper's own keep-alive prompts are user.message events too, but not messages. */
const isUser = (e) => e.type === "user.message" && !isKeepAlive(e.data?.content ?? "");

/** Number of user.message events recorded for session `id`; 0 when it has no events.jsonl yet. */
export function countUserMessages(id) {
  const dir = sessionDir(id);
  try {
    return readEvents(dir).events.filter(isUser).length;
  } catch (err) {
    if (err.code === "ENOENT") return 0;
    throw err;
  }
}

/** Times (ms since epoch) of the messages recorded for session `id`: the user messages in order (null where the
 *  timestamp can't be read), the assistant messages by messageId. Times are decoration: no history, an unreadable
 *  file, a broken line or an invalid id give fewer or no times, never an error. */
export async function messageTimes(id) {
  const users = [];
  const agents = {};
  let text;
  try {
    text = await fs.promises.readFile(path.join(sessionDir(id), "events.jsonl"), "utf8");
  } catch {
    return { users, agents };
  }
  for (const line of text.split("\n")) {
    if (!line.includes('"user.message"') && !line.includes('"assistant.message"')) continue; // most lines are neither
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const t = Date.parse(e?.timestamp);
    if (e?.type === "user.message") {
      if (!isKeepAlive(e.data?.content ?? "")) users.push(Number.isFinite(t) ? t : null);
    } else if (e?.type === "assistant.message") {
      const mid = e.data?.messageId;
      if (typeof mid === "string" && Number.isFinite(t) && !Object.hasOwn(agents, mid)) agents[mid] = t;
    }
  }
  return { users, agents };
}

/** Probe results (docs/superpowers/specs/2026-11-27-content-search-design.md): commentary is replayed, and so is
 *  the history from before a compaction. */
export const SEARCH_COMMENTARY = true;
export const REPLAY_HAS_PRE_COMPACTION = true;

/** The searchable messages of an events.jsonl text, in file order: { kind, text, at, beforeCompaction }.
 *  Sub-agent events, keep-alive prompts, empty texts and unparsable lines (a half-written last one) are skipped. */
export function extractMessages(text) {
  const messages = [];
  let lastCompaction = 0; // messages.length at the last compaction
  let keepAliveTurn = false; // inside a keep-alive turn: its replies are not shown either (createReplayFilter)
  for (const line of text.split("\n")) {
    const isMsg = line.includes('"user.message"') || line.includes('"assistant.message"');
    if (!isMsg && !line.includes('"session.compaction_complete"')) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.agentId) continue;
    if (e?.type === "session.compaction_complete") {
      lastCompaction = messages.length;
      continue;
    }
    const raw = e?.data?.content;
    if (typeof raw !== "string") continue;
    let kind, body;
    if (e.type === "user.message") {
      keepAliveTurn = isKeepAlive(raw);
      if (keepAliveTurn) continue;
      kind = "user";
      body = MessageText.searchableUserText(raw);
    } else if (e.type === "assistant.message") {
      if (e.data.phase === "commentary" && !SEARCH_COMMENTARY) continue;
      if (keepAliveTurn || isCompactReply(raw)) continue;
      kind = "agent";
      body = raw;
    } else continue;
    if (!body.trim()) continue;
    const t = Date.parse(e.timestamp);
    messages.push({ kind, text: body, at: Number.isFinite(t) ? t : null, beforeCompaction: false });
  }
  for (let i = 0; i < lastCompaction; i++) messages[i].beforeCompaction = true;
  return messages;
}

/** Search `query` in `messages`: the total number of occurrences, the newest time of a hit, and the first `shown`
 *  hits. A message with a cached `folded` (FindText.foldText of its text) that lacks the query is skipped unfolded.
 *  `k` numbers the occurrences in file order, so it matches the n-th match in the view's replay (which includes the
 *  history from before a compaction while REPLAY_HAS_PRE_COMPACTION is true). Were that not so, the occurrences
 *  before the last compaction would get -1 and the numbering would start after it. */
export function searchMessages(messages, query, { shown = 3 } = {}) {
  const hits = [];
  let count = 0;
  let latest = null;
  let k = 0;
  const folded = FindText.foldText(String(query ?? "").trim());
  for (const m of messages) {
    if (typeof m.folded === "string" && !m.folded.includes(folded)) continue; // cached fold: no match, no k used
    for (const { start, end } of FindText.findMatches(m.text, query)) {
      count++;
      if (m.at !== null && (latest === null || m.at > latest)) latest = m.at;
      const hitK = !REPLAY_HAS_PRE_COMPACTION && m.beforeCompaction ? -1 : k++;
      if (hits.length < shown) {
        hits.push({ k: hitK, kind: m.kind, snippet: FindText.makeSnippet(m.text, start, end), at: m.at, beforeCompaction: m.beforeCompaction });
      }
    }
  }
  return { count, latest, hits };
}

/** A workspace.yaml scalar value with YAML quotes removed. */
function yamlUnquote(v) {
  v = v.trim();
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
}

/** Value of a top-level `key: value` line in workspace.yaml, or undefined. */
export function yamlGet(text, key) {
  const m = text.match(new RegExp(`^${key}:(.*)$`, "m"));
  return m ? yamlUnquote(m[1]) : undefined;
}

/** When a session was created (`created_at` of its workspace.yaml) as an ISO string; null when unknown or no date. */
export function sessionCreatedAt(id) {
  try {
    const value = yamlGet(fs.readFileSync(path.join(sessionDir(id), "workspace.yaml"), "utf8"), "created_at");
    const t = value ? new Date(value).getTime() : NaN;
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  } catch {
    return null;
  }
}
