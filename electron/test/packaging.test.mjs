// The packaged app contains only the files listed in package.json's build.files: every module main.mjs loads,
// directly or through other modules, has to be listed, or the installed app fails at start (ERR_MODULE_NOT_FOUND).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).build.files;
const listed = (rel) => files.includes(rel) || files.some((f) => f.endsWith("/**") && rel.startsWith(f.slice(0, -2)));

/** Relative module paths a source file imports (static `from "./x"` and dynamic `import("./x")`). */
function localImports(rel) {
  const src = readFileSync(path.join(ROOT, rel), "utf8");
  const specs = [...src.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)].map((m) => m[1]);
  return specs.map((s) => path.posix.normalize(path.posix.join(path.posix.dirname(rel), s)));
}

test("every module main.mjs loads is in build.files", () => {
  const seen = new Set();
  const queue = ["main.mjs", "preload.cjs"];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    queue.push(...localImports(rel).filter((r) => !r.startsWith("renderer/") && r !== "relay-client.mjs"));
  }
  const missing = [...seen].filter((rel) => !listed(rel));
  assert.deepEqual(missing, [], `add to electron/package.json build.files: ${missing.join(", ")}`);
});

test("every file build.files names exists: a deleted module leaves the list too", () => {
  // relay-client.mjs is copied from the extension before a start or a build (npm run copy-relay); build-info.json is
  // written by a build (npm run dist → scripts/build-info.mjs)
  const generated = ["relay-client.mjs", "build-info.json"];
  const named = files.filter((f) => !f.startsWith("!") && !f.includes("*") && !generated.includes(f));
  const gone = named.filter((f) => !existsSync(path.join(ROOT, f)));
  assert.deepEqual(gone, [], `remove from electron/package.json build.files: ${gone.join(", ")}`);
});

test("a shipped module imports only Node's own modules, electron and packages in dependencies", () => {
  // a dev dependency is there in every run of the tests, and missing in the installed app
  const { dependencies } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const inFolder = (dir) => readdirSync(path.join(ROOT, dir), { recursive: true }).map((name) => path.join(dir, name));
  const modules = files.flatMap((f) => (f === "backend/**" ? inFolder("backend") : f)).filter((f) => /^[^!*]*\.[mc]js$/.test(f) && existsSync(path.join(ROOT, f)));
  const importOf = /(?:^(?:import|export)\b[^"';]*\bfrom\s*|^import\s*|\b(?:import|require)\s*\(\s*)["']([^."'][^"']*)["']/gm;
  const found = modules.flatMap((f) => [...readFileSync(path.join(ROOT, f), "utf8").matchAll(importOf)].map((m) => ({ f, name: /^(@[^/]+\/)?[^/]+/.exec(m[1])[0] })));
  for (const name of ["electron", "croner", "@microsoft/copilot-sdk"]) assert.ok(found.some((i) => i.name === name), `${name} is imported`);
  const wrong = found.filter(({ name }) => !isBuiltin(name) && name !== "electron" && !Object.hasOwn(dependencies, name));
  assert.deepEqual(wrong, []);
});

test("the SDK is pinned and its platform runtimes are excluded", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.dependencies["@microsoft/copilot-sdk"], "2.0.1");
  assert.ok(pkg.build.files.includes("!node_modules/@microsoft/copilot-sdk-*/**"));
});

test("the broker pins the same SDK version as the app", () => {
  const app = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const broker = JSON.parse(readFileSync(path.join(ROOT, "..", "package.json"), "utf8"));
  assert.equal(broker.dependencies["@microsoft/copilot-sdk"], app.dependencies["@microsoft/copilot-sdk"]);
});

test("the broker's install leaves out only the SDK's bundled runtime and koffi's binary", () => {
  // the broker installs with --omit=optional --ignore-scripts (broker-restart.mjs): a dependency that needs an install
  // script or an optional package would silently not work there
  const lock = JSON.parse(readFileSync(path.join(ROOT, "..", "package-lock.json"), "utf8"));
  const entries = Object.entries(lock.packages).filter(([where]) => where);
  const scripts = entries.filter(([, p]) => p.hasInstallScript).map(([where]) => where);
  const optional = entries.filter(([, p]) => p.optional).map(([where]) => where);
  assert.deepEqual(scripts, ["node_modules/koffi"]);
  const known = /^node_modules\/(@microsoft\/copilot-sdk-[a-z0-9]+-[a-z0-9]+|@koromix\/koffi-[a-z0-9_]+-[a-z0-9_]+)$/;
  assert.deepEqual(optional.filter((where) => !known.test(where)), []);
  assert.ok(optional.length > 0, "the SDK's platform packages are expected in the lock");
});

test("a build writes build-info.json before packaging it", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.scripts.predist, /node scripts\/build-info\.mjs/);
  assert.ok(files.includes("build-info.json") && files.includes("build-info.mjs"));
});

test("a start and a build make the file editor's bundle first", () => {
  const { scripts } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(scripts["build-editor"], "node scripts/build-editor.mjs");
  for (const name of ["prestart", "predist"]) assert.match(scripts[name], /npm run build-editor/, name);
});

test("the file editor's bundle, its licences and its main modules are in build.files", () => {
  // the page loads the bundle by a script tag, so no import leads the first test to it
  const needed = ["renderer/vendor/editor.js", "renderer/vendor/editor.LICENSES.txt", "edit-text.mjs", "line-diff.mjs", "merge-text.mjs", "file-write.mjs", "file-edit.mjs"];
  assert.deepEqual(needed.filter((rel) => !listed(rel) || files.includes(`!${rel}`)), []);
});
