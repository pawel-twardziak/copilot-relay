// Tests for electron/scripts/build-editor.mjs: what the build of the editor writes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { buildEditor, licenceTexts } from "../scripts/build-editor.mjs";

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "build-editor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the build gives one global and the licences", async (t) => {
  const outDir = path.join(tempDir(t), "vendor");
  await buildEditor({ outDir });
  assert.deepEqual(readdirSync(outDir).sort(), ["editor.LICENSES.txt", "editor.js"]);

  const script = readFileSync(path.join(outDir, "editor.js"), "utf8");
  assert.ok(script.length < 1.5 * 1024 * 1024, `${script.length} characters`);
  assert.doesNotMatch(script, /new Worker/);
  const page = vm.createContext({});
  const before = Object.keys(page);
  vm.runInContext(script, page);
  assert.deepEqual(Object.keys(page).filter((key) => !before.includes(key)), ["FileEditor"]);
  assert.deepEqual(Object.keys(page.FileEditor).sort(), ["create", "diffText"]);
  assert.equal(page.FileEditor.diffText("a\nb\n", "a\nc\n"), "@@ -1,3 +1,3 @@\n a\n-b\n+c\n \n");

  const licences = readFileSync(path.join(outDir, "editor.LICENSES.txt"), "utf8");
  for (const name of ["@codemirror/state", "@codemirror/legacy-modes", "@lezer/common", "style-mod"]) assert.match(licences, new RegExp(`^${name} \\d`, "m"));
  assert.match(licences, /Permission is hereby granted/);
});

test("a build that changes nothing leaves the files alone: a parallel run may be reading them", async (t) => {
  const outDir = tempDir(t);
  await buildEditor({ outDir });
  const file = path.join(outDir, "editor.js");
  const { ino, mtimeMs } = statSync(file);
  await buildEditor({ outDir });
  assert.deepEqual([statSync(file).ino, statSync(file).mtimeMs], [ino, mtimeMs]);
  writeFileSync(file, "old");
  await buildEditor({ outDir });
  assert.ok(statSync(file).size > 1000);
  assert.equal(readdirSync(outDir).length, 2);
});

test("a package without a licence file fails the build", (t) => {
  const root = tempDir(t);
  const add = (name, files) => {
    const dir = path.join(root, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries({ "package.json": JSON.stringify({ name, version: "1.0.0" }), ...files })) writeFileSync(path.join(dir, file), text);
  };
  add("@a/with", { LICENSE: "Free.\n" });
  add("without", {});
  const inputs = ["editor/index.mjs", "node_modules/@a/with/dist/a.js", "node_modules/@a/with/dist/b.js"];
  assert.equal(licenceTexts(root, inputs), "@a/with 1.0.0\n\nFree.\n");
  assert.throws(() => licenceTexts(root, [...inputs, "node_modules/without/index.js"]), /without.*licence/);
});

test("without esbuild or CodeMirror the build says in one line what to run", (t) => {
  const electron = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const root = tempDir(t);
  for (const part of ["editor", "scripts", "line-diff.mjs"]) cpSync(path.join(electron, part), path.join(root, part), { recursive: true });
  const build = () => spawnSync(process.execPath, [path.join(root, "scripts", "build-editor.mjs")], { encoding: "utf8" });
  const check = ({ status, stdout, stderr }, missing) => {
    assert.deepEqual([status, stdout], [1, ""], stderr);
    assert.match(stderr, new RegExp(`^[^\\n]*${missing}[^\\n]*npm run app:install[^\\n]*npm install[^\\n]*\\n$`));
  };
  check(build(), "esbuild");
  mkdirSync(path.join(root, "node_modules"));
  symlinkSync(path.join(electron, "node_modules", "esbuild"), path.join(root, "node_modules", "esbuild"), "junction");
  check(build(), "@codemirror/");
});
