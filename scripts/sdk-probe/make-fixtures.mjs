#!/usr/bin/env node
// Turns the raw event files of a probe run (`node probe.mjs --raw-events`, results/<time>/events-raw/*.jsonl) into
// test fixtures for the app's SDK event translator: electron/test/fixtures/sdk/events/<name>.jsonl.
//
//   node make-fixtures.mjs <results dir>... [--out <dir>] [--only a,b] [--deny word,word] [--name raw=fixture]
//
// A fixture line is the event envelope as the SDK delivered it ({ id, timestamp, parentId, type, data, agentId?,
// ephemeral? }), with these changes:
//   - the data of events the app never reads (system prompt, instructions, tool, skill and agent definitions, policy
//     and model-routing details, the runtime's model.* and prompt-cache diagnostics) is replaced by
//     { _dropped: true }: Copilot's own texts do not belong in this repository
//   - telemetry, quota snapshots, the service's ids of one request and the model's opaque reasoning state are
//     removed; figures of one request's usage and cost stay (the usage code reads them)
//   - the home folder is written as ~; the folder, repository, branch and commit a session ran in are placeholders
//   - of the two progress events nobody reads (assistant.streaming_delta, assistant.tool_call_delta) only the first
//     three of a file are kept, so a parentId may name an event that is not in the file
// It refuses to write anything when one file still holds the user name, the machine or domain name, the Copilot or
// git identity, a token, a service request id or an e-mail address: all fixtures of a call are written, or none.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, only: { type: "string" }, deny: { type: "string" }, name: { type: "string", multiple: true } },
});
if (!positionals.length) {
  console.error("usage: node make-fixtures.mjs <results dir>... [--out <dir>] [--only a,b] [--deny word,word] [--name raw=fixture]");
  process.exit(2);
}
const outDir = path.resolve(opt.out ?? path.join(here, "..", "..", "electron", "test", "fixtures", "sdk", "events"));
const only = opt.only ? new Set(opt.only.split(",").map((x) => x.trim())) : null;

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
};
for (const pair of opt.name ?? []) {
  const [raw, fixture] = pair.split("=").map((x) => x.trim());
  if (!raw || !/^[a-z0-9][a-z0-9-]*$/.test(fixture ?? "")) {
    console.error(`--name ${pair}: expected <raw file name without .jsonl>=<fixture name in lower case>`);
    process.exit(2);
  }
  NAMES[raw] = fixture;
}

// events whose data the app never reads: Copilot's prompts and definitions, and the runtime's diagnostics
const DROP_TYPES = new Set([
  "system.message",
  "instruction.update",
  "session.skills_loaded",
  "session.tools_updated",
  "session.custom_agents_updated",
  "session.managed_settings_resolved",
  "session.auto_mode_resolved",
  "prompt_cache_break",
  "prompt_cache_prefix_change",
]);
const DROP_DATA = (type) => /^model\./.test(type) || DROP_TYPES.has(type);
const DROP_KEYS = new Set([
  "toolTelemetry",
  "telemetry",
  "restrictedProperties",
  // Copilot's wrapping of a user message (date, reminders) and an MCP server's own instructions
  "transformedContent",
  "serverMetadata",
  // the model's opaque state and the service's ids for one request
  "reasoningBlocks",
  "reasoningOpaque",
  "encrypted_content",
  "apiCallId",
  "usageId",
  "model_call_id",
  "serviceRequestId",
  "logicalRequestId",
  "clientRequestId",
  // the account's quota and the runtime's prompt-cache bookkeeping
  "quotaSnapshots",
  "promptCacheBreakState",
]);
/** A request id of the GitHub service, wherever it stands (a value, or inside an error text). The SDK's own request
 *  ids are UUIDs; the app uses those and they stay. */
const SERVICE_ID = /\b[0-9A-F]{4}(?::[0-9A-F]{4,8}){3,5}\b/g;
const SERVICE_ID_TEXT = "service-request-id";
/** Where a session ran: the app reads none of it from an event. */
const CONTEXT = { cwd: "~/repo", gitRoot: "~/repo", repository: "owner/repo", branch: "branch", headCommit: "0".repeat(40), repositoryHost: "github.com" };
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

function clean(value, key) {
  if (typeof value === "string") {
    if (key === "providerCallId") return SERVICE_ID_TEXT;
    // an id that is the model's opaque state: shortened, and still equal wherever it stood
    if (key === "reasoningId" && value.length > 64) return `opaque-${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
    return value.replace(SERVICE_ID, SERVICE_ID_TEXT).replace(HOME, "~");
  }
  if (Array.isArray(value)) return value.map((v) => clean(v));
  if (value && typeof value === "object") {
    const out = {};
    const place = key === "context" && ("cwd" in value || "gitRoot" in value || "repository" in value);
    for (const [k, v] of Object.entries(value)) {
      if (DROP_KEYS.has(k)) continue;
      out[k] = place && k in CONTEXT && typeof v === "string" ? CONTEXT[k] : clean(v, k);
    }
    return out;
  }
  return value;
}

/** The logins of the Copilot CLI's config file (JSON with // comment lines), or null when it cannot be read. */
function copilotLogins() {
  const file = path.join(process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), "config.json");
  if (!fs.existsSync(file)) return [];
  try {
    const text = fs.readFileSync(file, "utf8").split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join("\n");
    const found = new Set();
    const walk = (v) => {
      if (!v || typeof v !== "object") return;
      for (const [k, x] of Object.entries(v)) {
        if (/^(login|user|username)$/i.test(k) && typeof x === "string") found.add(x);
        else walk(x);
      }
    };
    walk(JSON.parse(text));
    return found.size ? [...found] : null;
  } catch {
    return null;
  }
}

function git(...args) {
  try {
    return execFileSync("git", args, { cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}

/** Words that must not be in a fixture. Matched as substrings, without case: a word that is part of a longer name
 *  (a login that contains the user name) is found too. A very common word here refuses every file; that is loud,
 *  and safe. */
function denyWords() {
  const logins = copilotLogins();
  if (logins === null && !opt.deny) {
    console.error("The Copilot config file was found but no login could be read from it, so a login in a fixture would not be noticed.\nPass the login yourself: --deny <login>");
    process.exit(2);
  }
  const email = git("config", "user.email");
  const origin = /[:/]([^/:]+)\/[^/]+?(?:\.git)?$/.exec(git("remote", "get-url", "origin"))?.[1] ?? "";
  const words = [
    os.userInfo().username,
    path.basename(os.homedir()),
    os.hostname(),
    process.env.USERDOMAIN,
    process.env.USERDNSDOMAIN,
    ...(logins ?? []),
    ...git("config", "user.name").split(/\s+/),
    email,
    email.split("@")[0],
    origin,
    ...(opt.deny ? opt.deny.split(",") : []),
  ];
  return [...new Set(words.map((x) => String(x ?? "").trim().toLowerCase()).filter((x) => x.length > 2))];
}
const deny = denyWords();
const SECRETS = [/gh[opsur]_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /Bearer\s+[A-Za-z0-9._-]{20,}/, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/, new RegExp(SERVICE_ID.source)];

/** What must not be in a fixture and still is. The finding is described, never printed. */
function problems(text) {
  const out = [];
  const lower = text.toLowerCase();
  for (const word of deny) if (lower.includes(word)) out.push(`contains a denied word (${word.length} characters, starts with "${word.slice(0, 2)}")`);
  for (const re of SECRETS) {
    const m = re.exec(text);
    if (m) out.push(`matches ${re} (${m[0].length} characters, starts with "${m[0].slice(0, 6)}")`);
  }
  return out;
}

const made = []; // { name, text, note }
const refused = [];
const skipped = [];
for (const dir of positionals) {
  const rawDir = path.join(path.resolve(dir), "events-raw");
  if (!fs.existsSync(rawDir)) {
    console.error(`${dir}: no events-raw folder (run the probe with --raw-events)`);
    process.exit(2);
  }
  for (const file of fs.readdirSync(rawDir).filter((f) => f.endsWith(".jsonl")).sort()) {
    const base = file.replace(/\.jsonl$/, "");
    const name = NAMES[base];
    if (!name) {
      skipped.push(file);
      continue;
    }
    if (only && !only.has(name)) continue;
    const lines = [];
    const types = {};
    fs.readFileSync(path.join(rawDir, file), "utf8").split(/\r?\n/).forEach((line, index) => {
      if (!line.trim()) return;
      let e;
      try {
        e = JSON.parse(line);
      } catch (err) {
        console.error(`${path.join(rawDir, file)}:${index + 1}: not JSON (${err.message}). Nothing was written.`);
        process.exit(1);
      }
      if (!e || typeof e !== "object") return;
      types[e.type] = (types[e.type] ?? 0) + 1;
      if (THINNED.has(e.type) && types[e.type] > KEEP_THINNED) return;
      lines.push(JSON.stringify(DROP_DATA(e.type ?? "") ? { ...e, data: { _dropped: true } } : clean(e)));
    });
    const text = `${lines.join("\n")}\n`;
    const found = [...new Set(problems(text))];
    if (found.length) refused.push(`${name}: ${found.join("; ")}`);
    else made.push({ name, text, note: `${name.padEnd(20)} ${String(lines.length).padStart(5)} events, ${(text.length / 1024).toFixed(0).padStart(5)} KB, ${Object.keys(types).length} types  (${path.basename(path.resolve(dir))}/${file})` });
  }
}

if (skipped.length) console.log(`Raw files without a fixture name (add one with --name <raw>=<fixture>): ${skipped.join(", ")}\n`);
if (refused.length) {
  console.error(`Nothing was written: ${refused.length} of ${refused.length + made.length} fixtures still hold something personal.\n${refused.join("\n")}`);
  process.exit(1);
}
if (!made.length) {
  console.error("Nothing was written: no raw file matched a fixture name.");
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });
for (const f of made) {
  fs.writeFileSync(path.join(outDir, `${f.name}.jsonl`), f.text);
  console.log(f.note);
}
console.log(`\n${made.length} fixtures written to ${outDir}\nRead the diff of that folder before you commit it.`);
