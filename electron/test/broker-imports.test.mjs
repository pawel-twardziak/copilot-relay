// The broker (server.mjs, src/) loads some modules of electron/. It runs from the repository's top folder with only
// the root package.json installed, so everything it reaches there may import only Node's built-ins and other such
// files (docs/superpowers/specs/2026-12-03-broker-sdk-agent-design.md, section 2). Static imports are walked;
// a dynamic import inside an electron/ module may only be the SDK's, which the broker replaces by its own loader.
import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ELECTRON = path.join(ROOT, "electron");
// modules of electron/ the broker will load once its sessions run on the SDK (tasks 6.2, 6.3)
const PLANNED = ["copilot-runtime.mjs"];
// the one package a dynamic import in a reached electron/ module may name
const DYNAMIC_ALLOWED = new Set(["@microsoft/copilot-sdk"]);

const STATIC_RE = /^\s*(?:import|export)\s[^;]*?\sfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gm;
const DYNAMIC_RE = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
const isBuiltin = (s) => s.startsWith("node:") || builtinModules.includes(s);

/** The specifiers a file imports: static and dynamic (string literals only). Comments are skipped. */
export function importsOf(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const found = { static: [], dynamic: [] };
  for (const m of code.matchAll(STATIC_RE)) found.static.push(m[1] ?? m[2]);
  for (const m of code.matchAll(DYNAMIC_RE)) found.dynamic.push(m[1]);
  return found;
}

/** The electron/ files the broker's own files import, statically or dynamically. */
function brokerEntries() {
  const own = [path.join(ROOT, "server.mjs"), ...readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".mjs")).map((f) => path.join(ROOT, "src", f))];
  const entries = new Set(PLANNED.map((f) => path.join(ELECTRON, f)));
  for (const file of own) {
    const { static: s, dynamic: d } = importsOf(readFileSync(file, "utf8"));
    for (const spec of [...s, ...d]) {
      if (!spec.startsWith(".")) continue;
      const target = path.resolve(path.dirname(file), spec);
      if (target.startsWith(ELECTRON + path.sep)) entries.add(target);
    }
  }
  return [...entries];
}

/** Every file reached from `entries` by static relative imports, and what each imports that is not allowed. */
function walk(entries) {
  const seen = new Set();
  const bad = [];
  const todo = [...entries];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!existsSync(file)) {
      bad.push(`${path.relative(ROOT, file)}: does not exist`);
      continue;
    }
    const { static: s, dynamic: d } = importsOf(readFileSync(file, "utf8"));
    for (const spec of s) {
      if (isBuiltin(spec)) continue;
      if (spec.startsWith(".")) todo.push(path.resolve(path.dirname(file), spec));
      else bad.push(`${path.relative(ROOT, file)}: imports "${spec}"`);
    }
    for (const spec of d) {
      if (isBuiltin(spec) || DYNAMIC_ALLOWED.has(spec)) continue;
      if (spec.startsWith(".")) todo.push(path.resolve(path.dirname(file), spec));
      else bad.push(`${path.relative(ROOT, file)}: imports "${spec}" dynamically`);
    }
  }
  return { seen, bad };
}

test("the electron/ modules the broker loads import only Node's built-ins and each other", () => {
  const entries = brokerEntries();
  assert.ok(entries.some((f) => f.endsWith("main-log.mjs")), "server.mjs's dynamic import of main-log.mjs was not found");
  const { seen, bad } = walk(entries);
  assert.ok(seen.has(path.join(ELECTRON, "kill-tree.mjs")), "the walk did not reach kill-tree.mjs through copilot-runtime.mjs");
  assert.deepEqual(bad, []);
});

test("the walk finds a package import, and a dynamic import of one other than the SDK", () => {
  assert.deepEqual(importsOf('import { Cron } from "croner";\nimport x from "./a.mjs";\nexport { y } from "./b.mjs";\nimport "./c.mjs";'), {
    static: ["croner", "./a.mjs", "./b.mjs", "./c.mjs"],
    dynamic: [],
  });
  assert.deepEqual(importsOf('const a = () => import("@microsoft/copilot-sdk");\nawait import("./x.mjs");\n// import("y")'), {
    static: [],
    dynamic: ["@microsoft/copilot-sdk", "./x.mjs"],
  });
  // the reason for kill-tree.mjs: the scheduler's runner reaches croner
  const { bad } = walk([path.join(ELECTRON, "job-runner.mjs")]);
  assert.ok(bad.some((b) => b.includes('"croner"')), bad.join("\n"));
});
