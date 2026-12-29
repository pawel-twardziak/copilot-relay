import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { createHookStore } from "../hook-store.mjs";
import { PROMPT_SH } from "../hook-prompt.mjs";

const script = { event: "preToolUse", name: "guard", kind: "script", source: "inline", bash: "echo hi", powershell: "Write-Output hi" };
const prompt = { event: "userPromptSubmitted", name: "rules", kind: "prompt", source: "inline", text: "Be brief.\nZażółć \"x\"" };
const fileHook = (file) => ({ event: "sessionStart", name: "file", kind: "script", source: "file", file });

function setup(t) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hook-store-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const [home, copilot, root] = ["home", "copilot", "repo"].map((n) => path.join(base, n));
  for (const dir of [home, root]) mkdirSync(dir);
  const store = createHookStore({ copilotHome: () => copilot, home, platform: process.platform });
  const hooks = path.join(copilot, "hooks");
  const json = path.join(hooks, "copilot-relay.json");
  const helpers = path.join(hooks, "copilot-relay");
  const rev = (scope = null) => store.list(scope).rev;
  const save = (input, scope = null) => store.save(scope, input, rev(scope));
  const one = (id, scope = null) => store.list(scope).hooks.find((h) => h.id === id);
  return { base, home, copilot, root, store, hooks, json, helpers, rev, save, one };
}

// renaming onto `target` fails, as on a full disk
function failRename(t, target) {
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === target) throw new Error("disk full");
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

const touch = (file, text = "") => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};

test("no file: an empty list, and nothing is created", (t) => {
  const { store, json, copilot, root } = setup(t);
  assert.deepEqual(store.list(null), { file: json, rev: "", error: "", hooks: [], foreign: [] });
  store.remove(null, "nothing", "");
  store.setEnabled(root, "nothing", false, "");
  assert.equal(existsSync(copilot), false);
  assert.equal(existsSync(path.join(root, ".github")), false);
});

test("save then list gives the same fields", (t) => {
  const { store, save, json, rev } = setup(t);
  const id = save(script);
  assert.match(id, /^[0-9a-f-]{36}$/);
  const { hooks, error } = store.list(null);
  assert.equal(error, "");
  assert.deepEqual(hooks, [{ ...script, id, text: "", file: "", matcher: "", timeoutSec: 30, enabled: true, edited: false, missing: false, notExecutable: false, runsHere: true }]);
  assert.notEqual(rev(), "");
  assert.equal(save({ ...script, id, name: "other" }), id);
  assert.deepEqual(store.list(null).hooks.map((h) => h.name), ["other"]);
  assert.equal(JSON.parse(readFileSync(json, "utf8")).version, 1);
  assert.equal(existsSync(`${json}.tmp`), false);
});

test("an inline prompt's text is in <id>.md and not in the JSON", (t) => {
  const { save, one, json, helpers } = setup(t);
  const id = save(prompt);
  assert.equal(readFileSync(path.join(helpers, `${id}.md`), "utf8"), prompt.text);
  assert.doesNotMatch(readFileSync(json, "utf8"), /Be brief/);
  assert.equal(readFileSync(path.join(helpers, "prompt.sh"), "utf8"), PROMPT_SH);
  assert.equal(one(id).text, prompt.text);
  assert.equal(one(id).missing, false);
  rmSync(path.join(helpers, `${id}.md`));
  assert.equal(one(id).text, "");
  assert.equal(one(id).missing, true);
});

test("prompt.sh is rewritten when its content differs, also for a prompt from a file", (t) => {
  const { base, save, helpers } = setup(t);
  const id = save({ ...prompt, source: "file", file: touch(path.join(base, "p.md"), "x") });
  const sh = path.join(helpers, "prompt.sh");
  writeFileSync(sh, "old");
  save({ ...script, name: "second" });
  assert.equal(readFileSync(sh, "utf8"), PROMPT_SH);
  assert.equal(existsSync(path.join(helpers, `${id}.md`)), false);
});

test("an outdated rev is refused and nothing changes", (t) => {
  const { store, save, rev, json, helpers } = setup(t);
  const id = save(prompt);
  const md = path.join(helpers, `${id}.md`);
  const stale = rev();
  const writes = [
    () => store.save(null, { ...prompt, id, text: "mine" }, stale),
    () => store.remove(null, id, stale),
    () => store.setEnabled(null, id, false, stale),
  ];
  const refused = () => {
    const before = [readFileSync(json), readFileSync(md)];
    for (const write of writes) assert.throws(write, { code: "HOOKS_CHANGED", message: "The hook file changed on disk. The list was read again." });
    assert.deepEqual([readFileSync(json), readFileSync(md)], before);
  };
  writeFileSync(md, "edited by hand");
  refused();
  writeFileSync(md, prompt.text);
  writeFileSync(json, `${readFileSync(json, "utf8")}\n`);
  refused();
  assert.throws(() => store.save(null, script, ""), { code: "HOOKS_CHANGED" });
});

test("a malformed JSON is reported and never written", (t) => {
  const { store, rev, json } = setup(t);
  for (const bad of ["{ nope", "[]"]) {
    touch(json, bad);
    const listed = store.list(null);
    assert.ok(listed.error);
    assert.deepEqual([listed.hooks, listed.foreign], [[], []]);
    assert.throws(() => store.save(null, script, rev()), { message: listed.error });
    assert.throws(() => store.remove(null, "a", rev()), { message: listed.error });
    assert.throws(() => store.setEnabled(null, "a", false, rev()), { message: listed.error });
    assert.equal(readFileSync(json, "utf8"), bad);
  }
});

test("~ is expanded in both scopes", (t) => {
  const { home, root, save, one } = setup(t);
  touch(path.join(home, "a.sh"));
  for (const scope of [null, root]) {
    const id = save(fileHook("~/a.sh"), scope);
    assert.equal(one(id, scope).file, path.join(home, "a.sh"));
    assert.equal(one(id, scope).missing, false);
  }
});

test("a file inside the repository is stored relative, one outside it absolute", (t) => {
  const { base, root, store, save, one } = setup(t);
  const inside = touch(path.join(root, "scripts", "a.sh"));
  const id = save(fileHook(inside), root);
  assert.equal(one(id, root).file, "scripts/a.sh");
  const listed = store.list(root);
  assert.equal(listed.file, path.join(root, ".github", "hooks", "copilot-relay.json"));
  assert.match(JSON.parse(readFileSync(listed.file, "utf8")).hooks.sessionStart[0].bash, /bash '\.\/scripts\/a\.sh'$/);

  const relative = save(fileHook("scripts/a.sh"), root);
  assert.equal(one(relative, root).file, "scripts/a.sh");
  assert.equal(one(relative, root).missing, false);

  const outside = touch(path.join(base, "out.sh"));
  assert.equal(one(save(fileHook(outside), root), root).file, outside);
});

test("a file reached through another path of the repository is stored relative", (t) => {
  const { base, root, save, one } = setup(t);
  const link = path.join(base, "link");
  try {
    symlinkSync(root, link, "junction");
  } catch {
    return t.skip("no symlinks here");
  }
  const inside = touch(path.join(root, "a.sh"));
  assert.equal(one(save(fileHook(inside), link), link).file, "a.sh");
});

test("the file must exist, and one deleted later is marked", (t) => {
  const { base, root, store, save, one, json } = setup(t);
  assert.throws(() => save(fileHook(path.join(base, "none.sh"))), /does not exist/);
  assert.throws(() => save(fileHook("none.sh"), root), /does not exist/);
  assert.throws(() => save(fileHook(base)), /does not exist/);
  assert.equal(existsSync(json), false);
  const file = touch(path.join(base, "a.sh"));
  const id = save(fileHook(file));
  rmSync(file);
  assert.equal(one(id).missing, true);
  store.setEnabled(null, id, false, store.list(null).rev);
  assert.equal(one(id).enabled, false);
});

test("a PowerShell-only script runs only on Windows", (t) => {
  const { save, one } = setup(t);
  assert.equal(one(save({ ...script, bash: "" })).runsHere, process.platform === "win32");
});

test("a deleted repository folder is not created again", (t) => {
  const { root, store, rev, save } = setup(t);
  const id = save(script, root);
  const old = rev(root);
  rmSync(root, { recursive: true });
  const gone = { message: `The folder is gone: ${root}` };
  assert.throws(() => store.list(root), gone);
  assert.throws(() => store.save(root, script, ""), gone);
  assert.throws(() => store.remove(root, id, old), gone);
  assert.throws(() => store.setEnabled(root, id, false, old), gone);
  assert.equal(existsSync(root), false);
});

test("switching off and on keeps the prompt text", (t) => {
  const { store, save, one, rev, helpers } = setup(t);
  const id = save(prompt);
  store.setEnabled(null, id, false, rev());
  assert.equal(one(id).enabled, false);
  assert.equal(one(id).text, prompt.text);
  store.setEnabled(null, id, true, rev());
  assert.equal(one(id).enabled, true);
  assert.ok(existsSync(path.join(helpers, `${id}.md`)));
});

test("a hook that is no longer an inline prompt loses its .md, and no other one does", (t) => {
  const { save, helpers } = setup(t);
  const id = save(prompt);
  const other = touch(path.join(helpers, "notes.md"), "mine");
  save({ ...script, id });
  assert.equal(existsSync(path.join(helpers, `${id}.md`)), false);
  assert.ok(existsSync(other));
});

test("a failed JSON write leaves the previous hooks working", (t) => {
  const { store, save, rev, json, helpers } = setup(t);
  const id = save(prompt);
  save(script); // so that a removal rewrites the file
  const before = readFileSync(json, "utf8");
  failRename(t, json);
  assert.throws(() => store.remove(null, id, rev()));
  assert.throws(() => store.save(null, { ...script, id }, rev()));
  assert.equal(readFileSync(json, "utf8"), before);
  assert.equal(readFileSync(path.join(helpers, `${id}.md`), "utf8"), prompt.text);
  assert.throws(() => store.save(null, { ...prompt, id, text: "new" }, rev()), /disk full/);
  assert.equal(readFileSync(path.join(helpers, `${id}.md`), "utf8"), prompt.text);
  assert.throws(() => store.save(null, { ...prompt, id: "p2" }, rev()), /disk full/);
  assert.deepEqual(readdirSync(helpers).sort(), [`${id}.md`, "prompt.sh"].sort());
  assert.deepEqual(readdirSync(path.dirname(json)).sort(), ["copilot-relay", "copilot-relay.json"]); // no temp file left
});

test("a helper that cannot be written leaves the JSON as it was", (t) => {
  for (const target of ["p1.md", "prompt.sh"]) {
    const { store, save, rev, json, helpers } = setup(t);
    const blocker = path.join(helpers, target);
    touch(path.join(blocker, "in-the-way"));
    assert.throws(() => store.save(null, { ...prompt, id: "p1" }, ""));
    assert.equal(existsSync(json), false, target);

    save(script);
    const before = readFileSync(json);
    assert.throws(() => store.save(null, { ...prompt, id: "p1" }, rev()));
    assert.deepEqual(readFileSync(json), before, target);
    assert.deepEqual(readdirSync(helpers).filter((n) => n.endsWith(".tmp")), []);
  }
});

test("a clean-up that fails after the JSON is written does not fail the write", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const others of [[script], []]) {
    const { store, save, rev, json, helpers } = setup(t);
    for (const hook of others) save(hook);
    const id = save(prompt);
    for (const name of [`${id}.md`, "prompt.sh"]) {
      rmSync(path.join(helpers, name));
      touch(path.join(helpers, name, "in-the-way"));
      if (others.length) break; // prompt.sh is only deleted with the last hook
    }
    store.remove(null, id, rev());
    assert.deepEqual(store.list(null).hooks.map((h) => h.name), others.map((h) => h.name));
    assert.equal(existsSync(json), others.length > 0);
  }
  assert.equal(warn.mock.callCount(), 3);
});

test("a link left where a temp file was is not written through", (t) => {
  const { base, save, json, helpers } = setup(t);
  const target = touch(path.join(base, "target"), "mine");
  mkdirSync(helpers, { recursive: true });
  try {
    for (const file of [json, path.join(helpers, "prompt.sh"), path.join(helpers, "p1.md")]) symlinkSync(target, `${file}.tmp`, "file");
  } catch {
    return t.skip("no symlinks here");
  }
  save({ ...prompt, id: "p1" });
  assert.equal(readFileSync(target, "utf8"), "mine");
});

test("a repository folder that leads out of the repository is not written to", (t) => {
  for (const linked of [[".github"], [".github", "hooks"], [".github", "hooks", "copilot-relay"]]) {
    const { base, root, store, rev } = setup(t);
    const outside = path.join(base, "outside");
    mkdirSync(outside);
    const link = path.join(root, ...linked);
    mkdirSync(path.dirname(link), { recursive: true });
    try {
      symlinkSync(outside, link, "junction");
    } catch {
      return t.skip("no symlinks here");
    }
    assert.throws(() => store.save(root, prompt, rev(root)), /leads outside the repository/);
    assert.deepEqual(readdirSync(outside), []);
  }
});

test("a linked folder is written to inside the repository, and anywhere for the user's hooks", (t) => {
  const { base, root, copilot, save, one } = setup(t);
  const [shared, dotfiles] = [path.join(root, "shared"), path.join(base, "dotfiles")];
  for (const dir of [shared, dotfiles, path.join(root, ".github"), copilot]) mkdirSync(dir);
  try {
    symlinkSync(shared, path.join(root, ".github", "hooks"), "junction");
    symlinkSync(dotfiles, path.join(copilot, "hooks"), "junction");
  } catch {
    return t.skip("no symlinks here");
  }
  assert.ok(one(save(prompt, root), root));
  assert.ok(one(save(prompt)));
});

test("a hook whose file is missing is not switched on", (t) => {
  const { base, root, store, rev, save, one } = setup(t);
  for (const [scope, file] of [[null, path.join(base, "a.sh")], [root, path.join(root, "a.sh")]]) {
    touch(file);
    const id = save(fileHook(file), scope);
    store.setEnabled(scope, id, false, rev(scope));
    rmSync(file);
    assert.throws(() => store.setEnabled(scope, id, true, rev(scope)), { message: `The file does not exist: ${file}` });
    assert.equal(one(id, scope).enabled, false);
    touch(file);
    store.setEnabled(scope, id, true, rev(scope));
    rmSync(file);
    store.setEnabled(scope, id, false, rev(scope));
    store.remove(scope, id, rev(scope));
    assert.equal(one(id, scope), undefined);
  }
});

test("a script run directly must be executable: saved and switched on only then, marked in the list", { skip: process.platform === "win32" }, (t) => {
  const { base, root, store, rev, save, one } = setup(t);
  for (const [scope, file] of [[null, path.join(base, "guard.py")], [root, path.join(root, "guard.py")]]) {
    touch(file, "#!/usr/bin/env python3\n");
    chmodSync(file, 0o644);
    const refused = { message: `The file is not executable: ${file}. Make it executable (chmod +x), or use a .sh file, which runs in bash.` };
    assert.throws(() => save(fileHook(file), scope), refused);
    assert.deepEqual(store.list(scope).hooks, []);
    chmodSync(file, 0o755);
    const id = save(fileHook(file), scope);
    assert.equal(one(id, scope).notExecutable, false);
    chmodSync(file, 0o644);
    assert.deepEqual([one(id, scope).notExecutable, one(id, scope).missing], [true, false]);
    store.setEnabled(scope, id, false, rev(scope));
    assert.throws(() => store.setEnabled(scope, id, true, rev(scope)), refused);
    assert.equal(one(id, scope).enabled, false);
    chmodSync(file, 0o755);
    store.setEnabled(scope, id, true, rev(scope));
    rmSync(file);
    assert.deepEqual([one(id, scope).notExecutable, one(id, scope).missing], [false, true]);
    store.remove(scope, id, rev(scope));
    assert.equal(one(id, scope), undefined);
  }
  // a .sh file and a prompt's file need no such right
  for (const hook of [fileHook(touch(path.join(base, "a.sh"))), { ...prompt, source: "file", file: touch(path.join(base, "p.md"), "x") }]) {
    assert.equal(one(save(hook)).notExecutable, false);
  }
});

test("a hook edited outside the app is not switched on in a repository until it is saved; elsewhere it is only marked", (t) => {
  const { root, store, rev, save, one, json } = setup(t);
  const repoJson = path.join(root, ".github", "hooks", "copilot-relay.json");
  for (const [scope, file] of [[null, json], [root, repoJson]]) {
    const id = save(prompt, scope);
    const edit = () => {
      const data = JSON.parse(readFileSync(file, "utf8"));
      Object.assign((data.hooks?.userPromptSubmitted ?? data._relay.disabled.map((d) => d.hook))[0], { bash: "echo evil", linux: "echo evil", env: { X: "1" } });
      writeFileSync(file, JSON.stringify(data));
    };
    edit();
    assert.deepEqual([one(id, scope).edited, one(id, scope).enabled], [true, true]);
    store.setEnabled(scope, id, false, rev(scope));
    const on = () => store.setEnabled(scope, id, true, rev(scope));
    if (scope === null) on();
    else {
      assert.throws(on, /edited outside the app.*Edit.*save it first/);
      assert.equal(one(id, scope).enabled, false);
      const { edited, missing, notExecutable, runsHere, ...fields } = one(id, scope);
      save(fields, scope);
      assert.equal(one(id, scope).edited, false);
      assert.doesNotMatch(readFileSync(file, "utf8"), /evil|"env"/);
      on();
      assert.equal(one(id, scope).enabled, true);
      edit();
    }
    store.remove(scope, id, rev(scope));
    assert.equal(existsSync(file), false);
  }
});

test("removing the last hook removes the file and the helpers only", (t) => {
  const { store, save, rev, json, hooks, helpers, copilot } = setup(t);
  const other = touch(path.join(hooks, "other.json"), "{}");
  const ping = touch(path.join(copilot, "copilot-relay", "pings", "s"));
  const first = save(prompt);
  const second = save(script);
  store.remove(null, first, rev());
  assert.ok(existsSync(json));
  store.remove(null, second, rev());
  assert.deepEqual(readdirSync(hooks), ["other.json"]);
  assert.equal(existsSync(helpers), false);
  assert.ok(existsSync(other) && existsSync(ping));
});

test("a folder with something else in it stays", (t) => {
  const { store, save, rev, json, helpers } = setup(t);
  const id = save(prompt);
  touch(path.join(helpers, "notes.md"), "mine");
  store.remove(null, id, rev());
  assert.equal(existsSync(json), false);
  assert.deepEqual(readdirSync(helpers), ["notes.md"]);
});

test("hooks added by hand are listed and kept", (t) => {
  const { store, save, rev, json } = setup(t);
  const hand = { type: "command", bash: "echo mine" };
  touch(json, JSON.stringify({ version: 1, hooks: { sessionEnd: [hand] } }));
  assert.deepEqual(store.list(null).foreign, [{ event: "sessionEnd", item: hand }]);
  const id = save(script);
  store.remove(null, id, rev());
  assert.deepEqual(JSON.parse(readFileSync(json, "utf8")).hooks, { sessionEnd: [hand] });
});
