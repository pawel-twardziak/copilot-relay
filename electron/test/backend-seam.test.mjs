// The backend seam (task 1.6 of docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md): main.mjs reaches Copilot
// only through electron/backend/. These checks read main.mjs's text, so a later change that goes around the backend
// fails here rather than in the SDK migration.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(path.join(ROOT, "main.mjs"), "utf8");
/** The names main.mjs imports from a module (`import { a, b as c } from "./x"`). */
const importsFrom = (spec) =>
  [...main.matchAll(/^import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/gm)]
    .filter((m) => m[2] === spec)
    .flatMap((m) => m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]))
    .filter(Boolean);

test("main.mjs does not import acp.mjs and makes no AcpConnection", () => {
  assert.doesNotMatch(main, /["']\.\/acp\.mjs["']/);
  assert.doesNotMatch(main, /\bAcpConnection\b/);
});

test("main.mjs holds no ACP method string", () => {
  assert.deepEqual(main.match(/["'`]session\/[a-z_]+/g) ?? [], []);
  assert.doesNotMatch(main, /["'`](initialize|session\/)/);
});

test("main.mjs sends no /rename or /compact text", () => {
  assert.doesNotMatch(main, /["'`]\/rename /);
  assert.doesNotMatch(main, /["'`]\/compact/);
});

test("main.mjs imports no function of history.mjs that writes Copilot's files", () => {
  const writers = ["forkSession", "truncateSession", "deleteSession", "purgeDeleted", "forgetInStore"];
  const imported = importsFrom("./history.mjs");
  assert.ok(imported.length > 0, "the import of history.mjs was not found");
  assert.deepEqual(imported.filter((n) => writers.includes(n)), []);
});

test("main.mjs reads no ACP-only facts: no conn.init, no tier flag, no reading of Copilot's own context option", () => {
  assert.doesNotMatch(main, /\.init\?*\.agentCapabilities/);
  assert.doesNotMatch(main, /ACP_AUTH_REQUIRED/);
  const tierImports = importsFrom("./context-tier.mjs");
  for (const name of ["tierArgs", "nativeContextOption", "nativeValueFor", "followedTier"]) assert.ok(!tierImports.includes(name), `main.mjs imports ${name}`);
});
