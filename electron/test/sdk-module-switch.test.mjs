// COPILOT_RELAY_SDK_MODULE swaps the Copilot SDK for the test double (task 2.6). main.mjs cannot be loaded in a test,
// so these checks read its text: the variable is read only behind !app.isPackaged, and only that guarded value can
// give the runtime another SDK. The last test feeds the check main.mjs texts that go around the guard.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(path.join(ROOT, "main.mjs"), "utf8");

/** The code without its comments (whole comment lines and a trailing " // …"). */
const codeOf = (src) =>
  src
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\s\/\/\s.*$/, ""))
    .join("\n");

/** What is wrong with a main.mjs text, as a list of reasons (empty: it keeps the rule). */
function problems(src) {
  const code = codeOf(src);
  const out = [];
  const reads = [...code.matchAll(/^.*COPILOT_RELAY_SDK_MODULE.*$/gm)].map((m) => m[0]);
  if (reads.length !== 1) out.push(`the variable is read ${reads.length} times, not once`);
  const guard = /^const (\w+) = !app\.isPackaged && process\.env\.COPILOT_RELAY_SDK_MODULE;$/m.exec(code);
  if (!guard) out.push("the variable is not read as `const <name> = !app.isPackaged && process.env.COPILOT_RELAY_SDK_MODULE;`");
  const name = guard?.[1];
  if (/\bloadCopilotSdk\(\s*[^)\s]/.test(code)) out.push("loadCopilotSdk gets an environment of its own");
  const calls = [...code.matchAll(/createCopilotRuntime\(([^;]*)\);/g)].map((m) => m[1].trim());
  for (const args of calls) {
    if (!/\bloadSdk\b|\bloadCopilotSdk\b/.test(args)) continue;
    if (!name || !new RegExp(`^${name} \\? \\{ loadSdk: \\(\\) => loadCopilotSdk\\(\\) \\} : \\{\\}$`).test(args)) out.push(`createCopilotRuntime(${args}) passes an SDK loader that is not behind the guard`);
  }
  const uses = [...code.matchAll(/\bloadCopilotSdk\b/g)].length;
  const imported = /import \{[^}]*\bloadCopilotSdk\b[^}]*\} from "\.\/copilot-runtime\.mjs";/.test(code) ? 1 : 0;
  if (uses - imported > calls.filter((a) => /\bloadCopilotSdk\b/.test(a)).length) out.push("loadCopilotSdk is used outside the guarded runtime call");
  if (name && !new RegExp(`^if \\(${name}\\) console\\.(log|warn)\\(.*test SDK module`, "m").test(code)) out.push("no log line says that a test SDK module is in use");
  return out;
}

test("main.mjs reads COPILOT_RELAY_SDK_MODULE only in an unpackaged app, and says so in the log", () => {
  assert.deepEqual(problems(main), []);
});

test("the check finds a main.mjs that goes around the guard", () => {
  const good = [
    'import { createCopilotRuntime, loadCopilotSdk } from "./copilot-runtime.mjs";',
    "const testSdk = !app.isPackaged && process.env.COPILOT_RELAY_SDK_MODULE;",
    "if (testSdk) console.log(`[runtime] a test SDK module is in use: ${testSdk}`);",
    "const runtime = createCopilotRuntime(testSdk ? { loadSdk: () => loadCopilotSdk() } : {});",
  ].join("\n");
  assert.deepEqual(problems(good), []);
  const bad = {
    "no guard": good.replace("!app.isPackaged && ", ""),
    "read twice": good + "\nconst other = process.env.COPILOT_RELAY_SDK_MODULE;",
    "an unguarded loader": good.replace("testSdk ? { loadSdk: () => loadCopilotSdk() } : {}", "{ loadSdk: () => loadCopilotSdk() }"),
    "a loader with its own environment": good.replace("loadCopilotSdk() }", "loadCopilotSdk(process.env) }"),
    "a second runtime with the loader": good + "\nconst other = createCopilotRuntime({ loadSdk: loadCopilotSdk });",
    "no log line": good.replace(/^if \(testSdk\).*$/m, ""),
  };
  for (const [what, src] of Object.entries(bad)) assert.notDeepEqual(problems(src), [], what);
});
