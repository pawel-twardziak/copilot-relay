// Runs the UI checks against the real app (on the SDK double: the fake SDK module and the scripted runtime; on Linux
// under xvfb, on Windows off the screen of the user's desktop, see driver.mjs): node scripts/ui-check/run.mjs [name…]
// runs all checks or the named ones, each in every mode it lists, one line per check; exit code 1 if any failed.
// A check with `knownFailure: { item, match }` (the backlog item that explains it, and a RegExp of the failure it
// explains) prints `known` when it fails with a message `match` finds and does not fail the run; any other failure
// prints FAIL, and a pass prints `ok?`: both fail the run, so that the item is looked at again.
// --record writes the baseline files (electron/test/fixtures/ui-baseline) from the code as it is, in mode "off".
import { copyFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildEditor } from "../../electron/scripts/build-editor.mjs";
import { checks, PANEL_SCENARIO, setRecording } from "./checks.mjs";
import { launch } from "./driver.mjs";

const DEFAULT_MODES = ["off", "subagents", "all"];

// the app runs the relay only with its copy of the extension's relay client, which `npm start` makes (copy-relay in
// electron/package.json): without it every check with a broker fails, and an old copy would check old code
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
copyFileSync(path.join(ROOT, "extension", "copilot-relay", "relay-client.mjs"), path.join(ROOT, "electron", "relay-client.mjs"));
// the file editor's bundle, which `npm start` makes too
await buildEditor().catch((err) => {
  if (err.code !== "NOT_INSTALLED") throw err;
  console.error(err.message);
  process.exit(1);
});

const args = process.argv.slice(2);
const record = args.includes("--record");
const names = args.filter((a) => !a.startsWith("--"));
const unknown = names.filter((n) => !checks.some((c) => c.name === n));
if (unknown.length) {
  console.error(`unknown check(s): ${unknown.join(", ")}. Checks: ${checks.map((c) => c.name).join(", ")}`);
  process.exit(2);
}
setRecording(record);

const failures = [];
const counts = { ok: 0, FAIL: 0, known: 0, "ok?": 0 };
const runStarted = Date.now();
// recording runs in mode "off" only, so only the checks that run in "off"
const modesOf = (c) => c.modes ?? DEFAULT_MODES;
for (const check of checks.filter((c) => (!names.length || names.includes(c.name)) && (!record || modesOf(c).includes("off")))) {
  for (const mode of record ? ["off"] : modesOf(check)) {
    const label = `${check.name} [${mode}]`;
    const started = Date.now();
    let app = null;
    try {
      app = await launch({ scenario: check.scenario ?? PANEL_SCENARIO, settings: check.settings, sessionId: check.sessionId, broker: check.broker, env: check.env, inspect: check.inspect });
      await app.setMode(mode);
      await check.run(app);
      await app.close();
      if (check.knownFailure && !record) {
        counts["ok?"]++;
        failures.push([label, new Error(`passed, but is listed as a known failure: ${check.knownFailure.item}`)]);
        console.log(`ok?   ${label}: passed, but is listed as a known failure (${check.knownFailure.item}) ${Date.now() - started} ms`);
      } else {
        counts.ok++;
        console.log(`ok    ${label}${record ? " (recorded)" : ""} ${Date.now() - started} ms`);
      }
    } catch (e) {
      const message = String(e?.message ?? e);
      const first = message.split("\n")[0];
      const known = check.knownFailure;
      if (known && known.match.test(message)) {
        counts.known++;
        console.log(`known ${label}: ${first} (${known.item})`);
      } else {
        counts.FAIL++;
        failures.push([label, e]);
        console.log(`FAIL  ${label}: ${first}${known ? ` (listed as a known failure, ${known.item}, but not this one)` : ""}`);
      }
    } finally {
      await app?.close().catch(() => {}); // the check has failed already
    }
  }
}
for (const [label, e] of failures) console.error(`\n--- ${label}\n${e?.stack ?? e}`);
console.log(`\n${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ")}; ${Math.round((Date.now() - runStarted) / 1000)} s`);
process.exit(failures.length ? 1 : 0);
