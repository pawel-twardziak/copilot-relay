#!/usr/bin/env node
// Turns the raw event files of a probe run (`node probe.mjs --raw-events`, results/<time>/events-raw/*.jsonl) into
// test fixtures for the app's SDK event translator: electron/test/fixtures/sdk/events/<name>.jsonl.
//
//   node make-fixtures.mjs <results dir>... [--out <dir>] [--only a,b] [--name raw=fixture]
//                                           [--login <copilot login>] [--repo <owner>/<name>,...|none] [--deny word,word]
//
// A fixture line is the event envelope as the SDK delivered it ({ id, timestamp, parentId, type, data, agentId?,
// ephemeral? }), with these changes (the lists are in fixture-rules.mjs):
//   - the data of events the app never reads (system prompt, instructions, tool, skill and agent definitions, policy
//     and model-routing details, the runtime's model.* and prompt-cache diagnostics) is replaced by
//     { _dropped: true }: Copilot's own texts do not belong in this repository
//   - telemetry, quota snapshots and the model's opaque reasoning state are removed; an opaque reasoning id becomes
//     opaque-<hash>; figures of one request's usage and cost stay (the usage code reads them)
//   - the service's ids of one request are removed, and where such an id stands in another text of the same event
//     (an error message) it is replaced by "service-request-id"
//   - the home folder is written as ~, also where it is cut between two pieces of a streamed text; the folder,
//     repository, branch and commit a session ran in are placeholders
//   - of the two progress events nobody reads (assistant.streaming_delta, assistant.tool_call_delta) only the first
//     three of a file are kept, so a parentId may name an event that is not in the file
// It writes all fixtures of a call or none. It refuses when one file still holds the user name, the machine or
// domain name, the Copilot login, the git identity, the owner of a repository involved, a token, a service request
// id or an e-mail address. It stops when it cannot learn the Copilot login (give it with --login), and when it
// cannot find the folder a probe run used, so that folder's repository is unknown (name it with --repo).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CONTEXT, CONTEXT_KEPT, CONTEXT_OTHER, DROP_KEYS, REQUEST_ID_IN_TEXT, SECRETS, SERVICE_ID, SERVICE_ID_KEYS, SERVICE_ID_TEXT, STREAMS, dropsData, joinedStreams, streamOf } from "./fixture-rules.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, only: { type: "string" }, deny: { type: "string" }, login: { type: "string" }, repo: { type: "string" }, name: { type: "string", multiple: true } },
});
const stop = (message, code = 2) => {
  console.error(message);
  process.exit(code);
};
if (!positionals.length) stop("usage: node make-fixtures.mjs <results dir>... [--out <dir>] [--only a,b] [--name raw=fixture] [--login <copilot login>] [--repo <owner>/<name>,...|none] [--deny word,word]");
const outDir = path.resolve(opt.out ?? path.join(here, "..", "..", "electron", "test", "fixtures", "sdk", "events"));
const only = opt.only ? new Set(opt.only.split(",").map((x) => x.trim()).filter(Boolean)) : null;

// raw file name (scenario id + label) -> fixture name; --name raw=fixture adds or replaces an entry, for a second
// fixture of the same scenario (another model's edit tools: --name tool-shapes-tool-shapes=tools-edit-<model>)
const NAMES = {
  "turn-turn": "turn",
  "permissions-permission-shell": "permission-shell",
  "permissions-permission-pending": "permission-pending",
  "mcp-mcp": "mcp",
  "abort-abort": "abort",
  "queue-queue": "queue",
  "history-history": "history",
  "subagents-subagents": "subagents",
  "agents-agent-discovered": "agent-discovered",
  "models-models": "models",
  "model-overflow-model-overflow": "model-overflow",
  "tool-shapes-tool-shapes": "tools-edit",
  "permission-abort-permission-abort-handler": "permission-abort",
  "steering-tools-steering-immediate": "steering-immediate",
  "steering-tools-steering-interrupt": "interrupt-queued",
  "compact-compact": "compact",
  "plan-mode-plan-mode": "plan-mode",
  "cut-positions-cut-positions": "compaction-history",
  "turn-error-turn-error": "error",
  "subagent-background-subagent-background": "subagents-background",
};
for (const pair of opt.name ?? []) {
  const [raw, fixture] = pair.split("=").map((x) => x.trim());
  if (!raw || !/^[a-z0-9][a-z0-9.-]*$/.test(fixture ?? "")) stop(`--name ${pair}: expected <raw file name without .jsonl>=<fixture name in lower case>`);
  NAMES[raw] = fixture;
}

const DROPPED = new Set(DROP_KEYS);
const ID_KEYS = new Set([...SERVICE_ID_KEYS, "apiCallId", "usageId", "model_call_id", "serviceRequestId", "logicalRequestId", "clientRequestId"]);
const SERVICE_ID_ALL = new RegExp(SERVICE_ID.source, "g");
const REQUEST_ID_IN_TEXT_ALL = new RegExp(REQUEST_ID_IN_TEXT.source, "gi");
/** Progress events the app ignores; a turn has hundreds. */
const THINNED = new Set(["assistant.streaming_delta", "assistant.tool_call_delta"]);
const KEEP_THINNED = 3;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The home folder in any spelling a JSON string may hold it: \ or / separators, escaped any number of times. */
const homePattern = () => {
  const parts = os.homedir().split(/[\\/]+/).filter(Boolean);
  const sep = "(?:\\\\+|/)";
  return new RegExp(`${parts.map(esc).join(sep)}(?![A-Za-z0-9_.-])`, "gi");
};
const HOME = homePattern();

/** A path may be cut between two pieces of a stream, where no pattern sees it in either piece. So the home folder
 *  is found in the joined text of a stream and replaced there: the piece where it starts gets the ~, and the
 *  characters of it are taken out of every piece they are in. The pieces joined are then the cleaned whole text. */
function cleanStreams(events) {
  const groups = new Map();
  for (const e of events) {
    const id = streamOf(e);
    if (id === null) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(e);
  }
  for (const list of groups.values()) {
    const key = STREAMS[list[0].type][1];
    const pieces = list.map((e) => e.data[key]);
    const joined = pieces.join("");
    const ranges = [...joined.matchAll(HOME)].map((m) => [m.index, m.index + m[0].length]);
    if (!ranges.length) continue;
    let offset = 0;
    list.forEach((e, i) => {
      const start = offset;
      const end = start + pieces[i].length;
      offset = end;
      let out = "";
      let pos = start;
      for (const [a, b] of ranges) {
        if (b <= start || a >= end) continue;
        if (a >= pos) out += joined.slice(pos, a);
        if (a >= start) out += "~";
        pos = Math.min(b, end);
      }
      e.data = { ...e.data, [key]: out + joined.slice(pos, end) };
    });
  }
}

/** The service's ids an event carries, as values: where one of them stands in another text of the event (an error
 *  message quotes the request id) it is replaced too, whatever its shape. */
function serviceIds(value, found = new Set()) {
  if (Array.isArray(value)) for (const v of value) serviceIds(v, found);
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      if (ID_KEYS.has(k) && typeof v === "string" && v.length >= 8) found.add(v);
      else serviceIds(v, found);
    }
  return found;
}

function cleaner(event) {
  const ids = [...serviceIds(event.data)].sort((a, b) => b.length - a.length);
  // the piece of a stream: cleanStreams has replaced the home folder in the joined text. Here a piece that ends with
  // the folder's name would be replaced although the next piece goes on with the name of another folder.
  const piece = STREAMS[event.type]?.[1];
  const text = (value, home = true) => {
    let out = value;
    for (const id of ids) out = out.split(id).join(SERVICE_ID_TEXT);
    out = out.replace(SERVICE_ID_ALL, SERVICE_ID_TEXT).replace(REQUEST_ID_IN_TEXT_ALL, `$1${SERVICE_ID_TEXT}`);
    return home ? out.replace(HOME, "~") : out;
  };
  // top: value is a field of the event's data itself
  const clean = (value, key, top = false) => {
    if (typeof value === "string") {
      if (SERVICE_ID_KEYS.includes(key)) return SERVICE_ID_TEXT;
      // the service's id of a compaction request (the SDK's own request ids, of permissions and questions, stay)
      if (key === "requestId" && event.type === "session.compaction_complete") return SERVICE_ID_TEXT;
      // an id that is the model's opaque state: shortened, and still equal wherever it stood
      if (key === "reasoningId" && value.length > 64) return `opaque-${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
      return text(value, !(top && key === piece));
    }
    if (Array.isArray(value)) return value.map((v) => clean(v));
    if (value && typeof value === "object") {
      const out = {};
      const place = key === "context" && ("cwd" in value || "gitRoot" in value || "repository" in value);
      for (const [k, v] of Object.entries(value)) {
        if (DROPPED.has(k)) continue;
        if (place && typeof v === "string" && !CONTEXT_KEPT.includes(k)) out[k] = CONTEXT[k] ?? CONTEXT_OTHER;
        else out[k] = clean(v, k, key === "data" && value === event.data);
      }
      return out;
    }
    return value;
  };
  return clean(event);
}

/** JSON with // comment lines, as the Copilot CLI writes its config file. */
const jsonc = (file) => JSON.parse(fs.readFileSync(file, "utf8").split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join("\n"));

/** The logins and the hosts of the Copilot CLI's config file; logins is null when none can be read. */
function copilotAccount() {
  const file = path.join(process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), "config.json");
  const logins = new Set();
  const hosts = new Set();
  try {
    const walk = (v) => {
      if (!v || typeof v !== "object") return;
      for (const [k, x] of Object.entries(v)) {
        if (/^(login|user|username)$/i.test(k) && typeof x === "string") logins.add(x);
        else if (/^host$/i.test(k) && typeof x === "string") hosts.add(x);
        else walk(x);
      }
    };
    walk(jsonc(file));
  } catch {
    // no file, or not readable: the caller decides
  }
  return { logins: logins.size ? [...logins] : null, hosts: [...hosts] };
}

function git(cwd, ...args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}
/** { owner, name } of a folder's `origin`, or null. */
function origin(cwd) {
  const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(git(cwd, "remote", "get-url", "origin"));
  return m ? { owner: m[1], name: m[2] } : null;
}
/** The folder a probe run used (report.json, meta.cwd: the home folder is written as ~ there), or null when the
 *  report does not name it, the text was cut, or the folder is not on this machine. */
function probeCwd(dir) {
  let cwd;
  try {
    cwd = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8")).meta?.cwd;
  } catch {
    return null;
  }
  if (typeof cwd !== "string" || !cwd || /… \(\+\d+ chars\)$/.test(cwd)) return null;
  const full = cwd === "~" || /^~[\\/]/.test(cwd) ? path.join(os.homedir(), cwd.slice(1)) : cwd;
  return fs.existsSync(full) ? full : null;
}
const fold = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/ł/g, "l").replace(/Ł/g, "L");

/** Words that must not be in a fixture. Matched as substrings, without case: a word that is part of a longer name
 *  (a login that contains the user name) is found too. A very common word here refuses every file; that is loud,
 *  and safe. */
function denyWords(resultDirs) {
  const account = copilotAccount();
  if (!account.logins && !opt.login)
    stop("No login could be read from the Copilot CLI's config file, so a login in a fixture would not be noticed.\nGive it yourself: --login <the Copilot login of the account the probe ran with>");
  const logins = [...(account.logins ?? []), ...(opt.login ? opt.login.split(",") : [])];
  const email = git(here, "config", "user.email");
  const name = git(here, "config", "user.name").split(/\s+/);
  const own = origin(here);
  const words = [
    os.userInfo().username,
    path.basename(os.homedir()),
    os.hostname(),
    process.env.USERDOMAIN,
    process.env.USERDNSDOMAIN,
    // the organisation's label of a domain (corp.example.com -> corp, example)
    ...String(process.env.USERDNSDOMAIN ?? "").split(".").slice(0, -1),
    ...logins,
    // a managed account's login is <name>_<organisation>
    ...logins.flatMap((l) => l.split("_")),
    // an enterprise host names the organisation
    ...account.hosts.map((h) => h.replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter((h) => h !== "github.com").flatMap((h) => [h, h.split(".")[0]]),
    ...name,
    ...name.map(fold),
    email,
    email.split("@")[0],
    own?.owner,
    ...(opt.deny ? opt.deny.split(",") : []),
  ];
  // the repository the probe ran in (--cwd), when it is another one than this: its owner and its name
  const other = (repo) => {
    if (repo && (repo.owner !== own?.owner || repo.name !== own?.name)) words.push(repo.owner, repo.name);
  };
  // --repo adds to what the folders themselves tell; it never replaces a folder that can be read
  if (opt.repo && opt.repo.trim() !== "none") {
    for (const one of opt.repo.split(",")) {
      const m = /^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(one.trim());
      if (!m) stop(`--repo ${opt.repo}: expected <owner>/<name> (several with commas), or none`);
      other({ owner: m[1], name: m[2] });
    }
  }
  for (const dir of resultDirs) {
    const cwd = probeCwd(dir);
    if (cwd) other(origin(cwd));
    else if (!opt.repo)
      stop(`${dir}: the folder the probe ran in cannot be found from report.json (another machine, or the folder was removed), so the owner and the name of its repository would not be noticed in a fixture.\nName the repository yourself: --repo <owner>/<name>, or --repo none when that folder had no origin.`);
  }
  return [...new Set(words.map((x) => String(x ?? "").trim().toLowerCase()).filter((x) => x.length > 2))];
}
const resultDirs = positionals.map((d) => path.resolve(d));
const deny = denyWords(resultDirs);
const SHAPES = [...SECRETS, SERVICE_ID];

/** What must not be in a fixture and still is: in the file's text, and in the joined text of every stream of its
 *  events (a word or a token cut between two pieces is in no line). The finding is described, never printed. */
function problems(text, events) {
  const out = [];
  for (const [where, one] of [["", text], ...joinedStreams(events).map((joined) => [" (in a streamed text)", joined])]) {
    const lower = one.toLowerCase();
    for (const word of deny) if (lower.includes(word)) out.push(`contains a denied word${where} (${word.length} characters, starts with "${word.slice(0, 2)}")`);
    for (const re of SHAPES) {
      const m = re.exec(one);
      if (m) out.push(`matches ${re}${where} (${m[0].length} characters, starts with "${m[0].slice(0, 6)}")`);
    }
  }
  return out;
}

const made = new Map(); // fixture name -> { text, note, source }
const refused = [];
const skipped = [];
const seen = new Set();
for (const dir of resultDirs) {
  const rawDir = path.join(dir, "events-raw");
  if (!fs.existsSync(rawDir)) stop(`${dir}: no events-raw folder (run the probe with --raw-events)`);
  for (const file of fs.readdirSync(rawDir).filter((f) => f.endsWith(".jsonl")).sort()) {
    const base = file.replace(/\.jsonl$/, "");
    const name = NAMES[base];
    const source = `${path.basename(dir)}/${file}`;
    if (!name) {
      skipped.push(source);
      continue;
    }
    seen.add(name);
    if (only && !only.has(name)) continue;
    if (made.has(name)) stop(`Nothing was written: two raw files give the fixture "${name}" (${made.get(name).source} and ${source}).\nName one results folder, or choose with --only.`, 1);
    const events = [];
    fs.readFileSync(path.join(rawDir, file), "utf8").split(/\r?\n/).forEach((line, index) => {
      if (!line.trim()) return;
      let e;
      try {
        e = JSON.parse(line);
      } catch (err) {
        stop(`${path.join(rawDir, file)}:${index + 1}: not JSON (${err.message}). Nothing was written.`, 1);
      }
      if (e && typeof e === "object") events.push(e);
    });
    cleanStreams(events);
    const kept = [];
    const types = {};
    for (const e of events) {
      const type = String(e.type ?? "");
      types[type] = (types[type] ?? 0) + 1;
      if (THINNED.has(type) && types[type] > KEEP_THINNED) continue;
      kept.push(dropsData(type) ? { ...e, data: { _dropped: true } } : cleaner(e));
    }
    const lines = kept.map((e) => JSON.stringify(e));
    const text = `${lines.join("\n")}\n`;
    const found = [...new Set(problems(text, kept))];
    if (found.length) refused.push(`${name}: ${found.join("; ")}`);
    made.set(name, { source, text, note: `${name.padEnd(22)} ${String(lines.length).padStart(5)} events, ${(text.length / 1024).toFixed(0).padStart(5)} KB, ${Object.keys(types).length} types  (${source})` });
  }
}

if (skipped.length) console.log(`Raw files without a fixture name (add one with --name <raw>=<fixture>): ${skipped.join(", ")}\n`);
const unknown = only ? [...only].filter((n) => !seen.has(n)) : [];
if (unknown.length) stop(`Nothing was written: --only names no raw file of these folders gives: ${unknown.join(", ")}`, 1);
if (refused.length) stop(`Nothing was written: ${refused.length} of ${made.size} fixtures still hold something that must not be in them.\n${refused.join("\n")}`, 1);
if (!made.size) stop("Nothing was written: no raw file matched a fixture name.", 1);
fs.mkdirSync(outDir, { recursive: true });
for (const [name, f] of made) {
  fs.writeFileSync(path.join(outDir, `${name}.jsonl`), f.text);
  console.log(f.note);
}
console.log(`\n${made.size} fixtures written to ${outDir}\nRead the diff of that folder before you commit it.`);
