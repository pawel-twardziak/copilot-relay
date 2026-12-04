// The backend seam (task 1.6 of docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md): main.mjs reaches Copilot
// only through electron/backend/. These checks read main.mjs's text, so a later change that goes around the backend
// fails here rather than in the SDK migration. The last tests feed the guard code that goes around it in each way it
// knows, so a pattern that could no longer fail is seen.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(path.join(ROOT, "main.mjs"), "utf8");

// the writers of Copilot's files and the ACP tier helpers that history.mjs and context-tier.mjs had until task 3.33
// deleted them with the ACP backend: the guard keeps their names out of main.mjs, should one come back
const HISTORY_WRITERS = ["forkSession", "truncateSession", "deleteSession", "purgeDeleted", "forgetInStore"];
const TIER_ACP_ONLY = ["tierArgs", "nativeContextOption", "nativeValueFor", "nativeTierOf", "followedTier"];

/** The code without its comments: whole comment lines (//, /**, *) and a trailing " // …" (a comment may name --acp). */
const codeOf = (src) =>
  src
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\s\/\/\s.*$/, ""))
    .join("\n");

/** A module specifier as a path from main.mjs's folder: "./backend/../acp.mjs" and "./acp.mjs" are both "acp.mjs". */
const normalized = (spec) => path.posix.normalize(spec.replace(/\\/g, "/"));

/** Every module reference of the code: { kind: "named" | "other" | "dynamic", spec, names }. A dynamic import whose
 *  argument is not one string literal has spec null. */
function importsOf(src) {
  const out = [];
  for (const m of src.matchAll(/\b(import|export)\s*([^;"'`()]*?)\s*from\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']/g)) {
    if (m[4]) {
      out.push({ kind: "other", spec: normalized(m[4]), names: [] });
      continue;
    }
    const named = m[1] === "import" && /^\{[^}]*\}$/.test(m[2].trim());
    const names = named ? m[2].trim().slice(1, -1).split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean) : [];
    out.push({ kind: named ? "named" : "other", spec: normalized(m[3]), names });
  }
  for (const m of src.matchAll(/\bimport\s*\(\s*([^)]*?)\s*\)/g)) {
    const literal = /^(["'])([^"'`]+)\1$/.exec(m[1]);
    out.push({ kind: "dynamic", spec: literal ? normalized(literal[2]) : null, names: [] });
  }
  return out;
}

/** What in `src` goes around the backend, as short texts; [] when nothing does. */
function seamViolations(src) {
  const code = codeOf(src);
  const found = [];
  const check = (re, text) => re.test(code) && found.push(text);
  const imports = importsOf(code);
  for (const i of imports) {
    if (i.spec === "acp.mjs") found.push("imports acp.mjs");
    if (i.kind === "dynamic" && i.spec === null) found.push("a dynamic import of a computed module");
    if (i.spec === "history.mjs" && i.kind !== "named") found.push("history.mjs other than by a named import");
    for (const n of i.spec === "history.mjs" ? i.names : []) if (HISTORY_WRITERS.includes(n)) found.push(`imports ${n} of history.mjs`);
    if (i.spec === "context-tier.mjs" && i.kind !== "named") found.push("context-tier.mjs other than by a named import");
    for (const n of i.spec === "context-tier.mjs" ? i.names : []) if (TIER_ACP_ONLY.includes(n)) found.push(`imports ${n} of context-tier.mjs`);
  }
  check(/\bAcpConnection\b/, "AcpConnection");
  check(/["'`]session\/[a-z_]+/, "an ACP method string");
  check(/["'`](initialize|session\/)/, "an ACP method string");
  check(/["'`]\/rename /, "a /rename text");
  check(/["'`]\/compact/, "a /compact text");
  check(/\.init\?*\.agentCapabilities/, "conn.init");
  check(/ACP_AUTH_REQUIRED/, "ACP_AUTH_REQUIRED");
  check(/\.conn\b/, "a handle's connection (.conn)");
  check(/--acp\b/, "a --acp start");
  return found;
}

test("main.mjs goes around the backend nowhere", () => {
  assert.deepEqual(seamViolations(main), []);
});

test("the guard reads main.mjs's imports: history.mjs by name, context-tier.mjs and the backend", () => {
  const specs = importsOf(codeOf(main));
  assert.ok(specs.some((i) => i.spec === "history.mjs" && i.kind === "named" && i.names.length > 0), "the import of history.mjs was not found");
  assert.ok(specs.some((i) => i.spec === "context-tier.mjs" && i.names.length > 0), "the import of context-tier.mjs was not found");
  assert.ok(specs.some((i) => i.spec === "backend/index.mjs"), "the import of the backend was not found");
  assert.ok(specs.some((i) => i.kind === "dynamic" && i.spec === "relay-client.mjs"), "the dynamic import of relay-client.mjs was not found");
});

test("the guard catches each way around the backend it knows", () => {
  const caught = {
    'import { AcpConnection } from "./acp.mjs";': "imports acp.mjs",
    'import * as acp from "./acp.mjs";': "imports acp.mjs",
    'import "./acp.mjs";': "imports acp.mjs",
    'import { AcpConnection } from "./backend/../acp.mjs";': "imports acp.mjs",
    'const { AcpConnection: A } = await import("./acp.mjs");': "imports acp.mjs",
    'const m = await import("./" + "acp.mjs");': "a dynamic import of a computed module",
    "const m = await import(`./acp.mjs`);": "a dynamic import of a computed module",
    "new AcpConnection({ command });": "AcpConnection",
    'conn.request("session/prompt", {});': "an ACP method string",
    'conn.request("initialize", {});': "an ACP method string",
    'entry.handle.conn.request("session" + "/prompt", {});': "a handle's connection (.conn)",
    "const c = entry.handle?.conn;": "a handle's connection (.conn)",
    'const text = "/rename " + name;': "a /rename text",
    'const text = "/compact keep it";': "a /compact text",
    "const images = conn.init?.agentCapabilities?.promptCapabilities;": "conn.init",
    "if (e.code === ACP_AUTH_REQUIRED) {}": "ACP_AUTH_REQUIRED",
    'spawn(shellLine(command, ["--acp", "--stdio"]));': "a --acp start",
    'import { forkSession } from "./history.mjs";': "imports forkSession of history.mjs",
    'import { readEvents, deleteSession as del } from "./history.mjs";': "imports deleteSession of history.mjs",
    'import { purgeDeleted } from "./backend/../history.mjs";': "imports purgeDeleted of history.mjs",
    'import * as history from "./history.mjs";': "history.mjs other than by a named import",
    'import history from "./history.mjs";': "history.mjs other than by a named import",
    'export { truncateSession } from "./history.mjs";': "history.mjs other than by a named import",
    'const h = await import("./history.mjs");': "history.mjs other than by a named import",
    'const h = await import("./backend/../history.mjs");': "history.mjs other than by a named import",
    'import { tierArgs } from "./context-tier.mjs";': "imports tierArgs of context-tier.mjs",
    'import { nativeTierOf } from "./context-tier.mjs";': "imports nativeTierOf of context-tier.mjs",
    'import * as tiers from "./context-tier.mjs";': "context-tier.mjs other than by a named import",
    'import ct, { effectiveTier } from "./context-tier.mjs";': "context-tier.mjs other than by a named import",
    'const { nativeTierOf } = await import("./context-tier.mjs");': "context-tier.mjs other than by a named import",
    'import { nativeContextOption, nativeValueFor } from "./context-tier.mjs";': "imports nativeContextOption of context-tier.mjs",
    'import { followedTier } from "./context-tier.mjs";': "imports followedTier of context-tier.mjs",
  };
  for (const [line, text] of Object.entries(caught)) assert.ok(seamViolations(line).includes(text), `not caught: ${line}`);
});

test("the guard leaves alone what main.mjs may do", () => {
  const allowed = [
    'import { readEvents, sessionDir } from "./history.mjs";',
    'import { createTierStore, effectiveTier } from "./context-tier.mjs";',
    'import { createBackend } from "./backend/index.mjs";',
    'const { RelayClient } = await import("./relay-client.mjs");',
    "// Electron main process: owns the `copilot --acp` processes",
    "/** handle.conn was public once; \"session/prompt\" */",
    'send("session:update", { sessionId, update: u }); // not "session/update"',
    "const live = client.connected;",
  ];
  for (const line of allowed) assert.deepEqual(seamViolations(line), [], line);
});

// Task 1.7: what main refuses during a prompt it also refuses while the handle is busy with a turn the app did not
// start. main.mjs cannot be loaded in a test, so this reads its text: every refusal with that message asks turnRunning.
test("every 'wait until Copilot finishes' refusal of main.mjs also reads the handle's busy", () => {
  assert.match(main, /const turnRunning = \(entry\) => Boolean\(entry\?\.prompting \|\| entry\?\.handle\?\.busy\);/);
  // the words come from busyText (a compaction for a model switch has its own, task 4.1), and only from there
  const lines = main.split(/\r?\n/);
  assert.deepEqual(lines.filter((l) => l.includes('"Wait until Copilot finishes this turn."')).map((l) => l.trim().slice(0, 22)), ["const busyText = (entr"]);
  const refusals = lines.filter((l) => l.includes("busyText(entry)") && !l.startsWith("const busyText"));
  assert.equal(refusals.length, 4);
  for (const l of refusals) assert.match(l, /if \(turnRunning\(entry\)\) (return busyText\(entry\);|throw new Error\(busyText\(entry\)\);)/, l.trim());
});
