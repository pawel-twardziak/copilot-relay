import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EVENTS, SKIP_BASH, SKIP_POWERSHELL,
  validateHook, toItem, parseFile, putHook, dropHook, switchHook, isEmpty, needsExecutable, runsOn,
} from "../hook-file.mjs";
import { promptPowershell } from "../hook-prompt.mjs";

const script = {
  id: "s1", event: "preToolUse", name: "guard", kind: "script", source: "inline",
  bash: "echo hi", powershell: "Write-Output hi", text: "", file: "", matcher: "", timeoutSec: 30, enabled: true,
};
const prompt = { ...script, id: "p1", event: "userPromptSubmitted", name: "rules", kind: "prompt", bash: "", powershell: "", text: "Be brief." };
const a = { ...script, id: "a1", name: "a" };
const b = { ...script, id: "b1", name: "b", event: "sessionStart" };
const user = { scope: "user", platform: "linux" };
const repo = { scope: "repo", platform: "linux" };
const empty = () => ({ version: 1, hooks: {} });

test("the event table", () => {
  assert.deepEqual(EVENTS.map((e) => [e.event, e.prompt, e.matcher]), [
    ["sessionStart", "start", false], ["userPromptSubmitted", "context", false], ["preToolUse", "context", true],
    ["postToolUse", "context", true], ["postToolUseFailure", "context", false], ["agentStop", "block", false],
    ["subagentStart", "context", true], ["subagentStop", "block", false], ["notification", "context", true],
    ["permissionRequest", null, true], ["userPromptTransformed", null, false], ["preCompact", null, true],
    ["errorOccurred", null, false], ["sessionEnd", null, false],
  ]);
  const note = (name) => EVENTS.find((e) => e.event === name).note;
  assert.match(note("preToolUse"), /A script that fails or is missing blocks the tool call\./);
  for (const e of ["preToolUse", "postToolUse", "postToolUseFailure"]) assert.match(note(e), /Models may ignore instructions given here\./);
  for (const e of ["userPromptSubmitted", "agentStop"]) assert.match(note(e), /Runs in subagents too\./);
  assert.match(note("sessionStart"), /No effect on sessions already started\./);
});

test("a prompt is offered only where the output allows it", () => {
  assert.deepEqual(EVENTS.filter((e) => !e.prompt).map((e) => e.event).sort(),
    ["errorOccurred", "permissionRequest", "preCompact", "sessionEnd", "userPromptTransformed"]);
  assert.throws(() => validateHook({ ...prompt, event: "sessionEnd" }, user), /prompt/i);
});

test("the item of an inline script", () => {
  assert.deepEqual(toItem({ ...script, matcher: "shell", timeoutSec: 5 }), {
    type: "command", bash: "echo hi", powershell: "Write-Output hi", matcher: "shell", timeoutSec: 5,
    _relay: { id: "s1", name: "guard", kind: "script", source: "inline", file: "" },
  });
  assert.equal("matcher" in toItem(script), false);
  assert.equal("powershell" in toItem({ ...script, powershell: "" }), false);
});

test("file scripts: the shell follows the extension, quotes survive", () => {
  const item = (file) => toItem({ ...script, source: "file", file });
  assert.equal(item("/x/it's mine/a.sh").bash, `bash '/x/it'\\''s mine/a.sh'`);
  assert.equal("powershell" in item("/x/a.sh"), false);
  assert.equal(item("C:\\it's\\a.ps1").powershell, `& 'C:\\it''s\\a.ps1'`);
  assert.equal("bash" in item("/x/a.ps1"), false);
  assert.equal(item("/x/tool").bash, "'/x/tool'");
  assert.equal(item("/x/tool").powershell, "& '/x/tool'");
  // bash paths use /, a path in the repository starts with ./
  assert.equal(item("C:\\dir\\a.sh").bash, "bash 'C:/dir/a.sh'");
  assert.equal(item("scripts/a.sh").bash, "bash './scripts/a.sh'");
  assert.equal(item("./scripts/a.sh").bash, "bash './scripts/a.sh'");
  // PowerShell reads typographic single quotes as quotes too
  assert.equal(item("/x/it\u2019s.ps1").powershell, "& '/x/it\u2019\u2019s.ps1'");
});

test("a shell takes a quoted path as one word", { skip: process.platform === "win32" }, () => {
  const file = "/x/it's $HOME `id` \"q\"/tool";
  const r = spawnSync("bash", ["-c", `printf %s ${toItem({ ...script, source: "file", file }).bash}`], { encoding: "utf8" });
  assert.equal(r.stdout, file);
});

test("prompt items call the helper with the mode and the text file", () => {
  assert.equal(toItem(prompt).bash, `[ ! -r "$COPILOT_HOOK_DIR/copilot-relay/prompt.sh" ] || bash "$COPILOT_HOOK_DIR/copilot-relay/prompt.sh" context "$COPILOT_HOOK_DIR/copilot-relay/p1.md"`);
  assert.equal(toItem({ ...prompt, event: "agentStop", source: "file", file: "rules/it's.md" }).bash,
    `[ ! -r "$COPILOT_HOOK_DIR/copilot-relay/prompt.sh" ] || bash "$COPILOT_HOOK_DIR/copilot-relay/prompt.sh" block './rules/it'\\''s.md'`);
  assert.match(toItem({ ...prompt, event: "sessionStart" }).bash, /prompt\.sh" start /);
  assert.equal(toItem(prompt).powershell, promptPowershell("context", "(Join-Path $env:COPILOT_HOOK_DIR 'copilot-relay/p1.md')"));
  assert.equal(toItem({ ...prompt, event: "agentStop", source: "file", file: "rules/it's.md" }).powershell,
    promptPowershell("block", "'./rules/it''s.md'"));
});

test("the skip guard: only on the four events, and invisible to the form", () => {
  const four = ["agentStop", "notification", "userPromptSubmitted", "userPromptTransformed"];
  assert.deepEqual(EVENTS.filter((e) => e.skipInPing).map((e) => e.event).sort(), four);
  for (const { event, skipInPing } of EVENTS) {
    const item = toItem({ ...script, event });
    assert.equal(item.bash.startsWith(SKIP_BASH), Boolean(skipInPing));
    assert.equal(item.powershell.startsWith(SKIP_POWERSHELL), Boolean(skipInPing));
  }
  assert.ok(toItem({ ...script, event: "agentStop", source: "file", file: "/x/a.sh" }).bash.startsWith(SKIP_BASH));
  assert.equal(toItem({ ...prompt, event: "agentStop" }).bash.startsWith(SKIP_BASH), false);
  assert.ok(SKIP_POWERSHELL.endsWith("\n# --- the hook ---\n"));
  const data = putHook(empty(), { ...script, event: "agentStop", bash: "cat\nexit 3" });
  const [view] = parseFile(JSON.stringify(data)).hooks;
  assert.equal(view.bash, "cat\nexit 3");
  assert.equal(view.powershell, "Write-Output hi");
});

/** Runs the guarded command of an inline agentStop script with a COPILOT_HOME of its own. */
function guarded(t, shell, args, fields) {
  const home = mkdtempSync(path.join(os.tmpdir(), "hook-file-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const item = toItem({ ...script, event: "agentStop", ...fields });
  return {
    run(input) {
      const r = spawnSync(shell, [...args, item[shell === "bash" ? "bash" : "powershell"]],
        { input, encoding: "utf8", env: { ...process.env, COPILOT_HOME: home } });
      return [r.status, r.stdout];
    },
    mark(id) {
      mkdirSync(path.join(home, "copilot-relay", "pings"), { recursive: true });
      writeFileSync(path.join(home, "copilot-relay", "pings", id), "");
    },
  };
}

function checkGuard({ run, mark }) {
  assert.deepEqual(run('{"sessionId":"s1"}'), [3, '{"sessionId":"s1"}']); // no marker
  mark("s1");
  assert.deepEqual(run('{"sessionId":"s1"}'), [0, ""]);
  assert.deepEqual(run('{"sessionId": "s1"}'), [0, ""]);
  assert.deepEqual(run('{"sessionId":"s2","q":"ż"}').map((x) => String(x).trim()), ["3", '{"sessionId":"s2","q":"ż"}']);
}

// on Windows `bash` may be WSL's, which sees neither the environment nor the paths
const noBash = spawnSync("bash", ["-c", 'test -d "$COPILOT_HOME"'], { env: { ...process.env, COPILOT_HOME: os.tmpdir() } }).status !== 0;
const powershell = ["powershell", "pwsh"].find((s) => spawnSync(s, ["-NoProfile", "-Command", "exit 0"]).status === 0);

test("the skip guard in bash: skipped for the marked session, stdin and exit code kept for others", { skip: noBash }, (t) => {
  checkGuard(guarded(t, "bash", ["-c"], { bash: "cat; exit 3" }));
});

test("the skip guard in PowerShell: the same", { skip: !powershell }, (t) => {
  checkGuard(guarded(t, powershell, ["-NoProfile", "-NonInteractive", "-Command"], {
    powershell: "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n[Console]::Out.Write([Console]::In.ReadToEnd())\nexit 3",
  }));
});

test("validation", () => {
  const bad = (over, re, scope = user) => assert.throws(() => validateHook({ ...script, ...over }, scope), re);
  bad({ name: " " }, /name/i);
  bad({ bash: "", powershell: "" }, /script/i);
  bad({ event: "preToolUse", matcher: "(" }, /matcher/i);
  for (const timeoutSec of [0, 601, 1.5, "x"]) bad({ timeoutSec }, /1 to 600/);
  bad({ source: "file", file: "scripts/a.sh" }, /absolute/i);
  validateHook({ ...script, source: "file", file: "./scripts/a.sh" }, repo); // allowed in a repository
  bad({ source: "file", file: " " }, /file/i);
  bad({ event: "preMcpToolCall" }, /event/i);
  bad({ kind: "http" }, /kind/i);
  bad({ source: "url" }, /source/i);
  bad({ id: '../"x' }, /id/i);
  assert.throws(() => validateHook({ ...prompt, text: " \n" }, user), /prompt/i);
});

test("validation keeps what the hook uses, and only that", () => {
  assert.deepEqual(validateHook({ name: " x ", event: "sessionStart", kind: "script", source: "inline", bash: "a", matcher: "y" }, user), {
    id: "", event: "sessionStart", name: "x", kind: "script", source: "inline",
    bash: "a", powershell: "", text: "", file: "", matcher: "", timeoutSec: 30, enabled: true,
  });
  const file = validateHook({ ...script, source: "file", file: " ~/a.sh ", timeoutSec: "600", enabled: false }, user);
  assert.deepEqual([file.file, file.bash, file.powershell, file.timeoutSec, file.enabled], ["~/a.sh", "", "", 600, false]);
  assert.equal(validateHook({ ...script, source: "file", file: "C:\\a.ps1" }, { scope: "user", platform: "win32" }).file, "C:\\a.ps1");
  const p = validateHook({ ...prompt, bash: "x", file: "/x" }, user);
  assert.deepEqual([p.bash, p.powershell, p.text, p.file], ["", "", "Be brief.", ""]);
});

test("a saved hook reads back", () => {
  const fields = { ...script, matcher: "shell", timeoutSec: 7 };
  assert.deepEqual(parseFile(JSON.stringify(putHook(empty(), fields))).hooks, [{ ...fields, edited: false }]);
  const inline = parseFile(JSON.stringify(putHook(empty(), prompt))).hooks[0];
  assert.equal("text" in inline, false);
  assert.deepEqual([inline.kind, inline.source, inline.bash, inline.event], ["prompt", "inline", "", "userPromptSubmitted"]);
  const file = { ...script, source: "file", file: "/x/a.sh", bash: "", powershell: "" };
  assert.deepEqual(parseFile(JSON.stringify(putHook(empty(), file))).hooks, [{ ...file, edited: false }]);
});

test("switching off moves the item out of `hooks` and back, in place of nothing else", () => {
  const data = putHook(putHook(empty(), a), b);
  const off = switchHook(data, a.id, false);
  assert.equal(JSON.stringify(off.hooks).includes(a.id), false);
  assert.equal(off._relay.disabled[0].event, a.event);
  assert.deepEqual(parseFile(JSON.stringify(off)).hooks.find((h) => h.id === a.id).enabled, false);
  assert.deepEqual(parseFile(JSON.stringify(switchHook(off, a.id, true))).hooks.length, 2);
  assert.deepEqual(switchHook(off, a.id, true), putHook(putHook(empty(), b), a));
  assert.deepEqual(putHook(empty(), { ...a, enabled: false }).hooks, {});
});

test("editing a hook leaves one item, also when its event or its state changes", () => {
  const data = putHook(putHook(empty(), a), b);
  for (const over of [{ event: "postToolUse" }, { enabled: false }, { name: "renamed" }]) {
    const { hooks } = parseFile(JSON.stringify(putHook(data, { ...a, ...over })));
    assert.equal(hooks.length, 2);
    assert.deepEqual(hooks.find((h) => h.id === a.id), { ...a, ...over, edited: false });
  }
});

// the guard as the app wrote it before it lost its double quotes
const EARLIER_GUARD = SKIP_POWERSHELL.replace(/if \(\$relayInput -cmatch .*\) \{ exit 0 \}/,
  () => `if ($relayInput -match ('"sessionId": ?"' + [regex]::Escape($relayPing.Name) + '"')) { exit 0 }`);
/** The view of an item changed by `change`. */
const viewOf = (fields, change = () => {}) => {
  const data = putHook(empty(), fields);
  change(data.hooks[fields.event][0]);
  return parseFile(JSON.stringify(data)).hooks[0];
};

test("the PowerShell guard has no double quote and matches the id's case", () => {
  assert.doesNotMatch(SKIP_POWERSHELL, /"/);
  const [, head, tail] = /-cmatch \('(.*)' \+ \[regex\]::Escape\(\$relayPing\.Name\) \+ '(.*)'\)/.exec(SKIP_POWERSHELL);
  const marked = new RegExp(`${head}s-1${tail}`); // the parts mean the same in both regex languages
  for (const text of ['{"sessionId":"s-1"}', '{"sessionId": "s-1"}']) assert.match(text, marked);
  for (const text of ['{"sessionId":"S-1"}', '{"sessionId":"s-12"}', '{"id":"s-1"}']) assert.doesNotMatch(text, marked);
});

test("what the app writes is not marked as edited, whichever system or earlier version wrote it", () => {
  for (const { event, prompt: mode } of EVENTS) {
    const kinds = [
      { ...script, event }, { ...script, event, bash: "" }, { ...script, event, powershell: "" },
      ...["/x/it's/a.sh", "scripts/a.sh", "scripts/a.ps1", "tool", "/x/tool", "C:\\it's\\a.ps1", "C:\\dir\\guard.py", "D:/x/a.sh", "\\\\srv\\x\\tool"].flatMap((file) => [
        { ...script, event, source: "file", file }, ...(mode ? [{ ...prompt, event, source: "file", file }] : []),
      ]),
      ...(mode ? [{ ...prompt, event }] : []),
    ];
    for (const fields of kinds) assert.equal(viewOf({ ...fields, matcher: "x" }).edited, false, `${event} ${fields.kind} ${fields.file}`);
    assert.equal(viewOf({ ...script, event }, (item) => delete item.timeoutSec).edited, false);
  }
  assert.ok(EARLIER_GUARD.includes('"sessionId": ?"'));
  const earlier = viewOf({ ...script, event: "agentStop" }, (item) => (item.powershell = `${EARLIER_GUARD}Write-Output hi`));
  assert.deepEqual([earlier.edited, earlier.powershell], [false, "Write-Output hi"]);
  const off = switchHook(putHook(empty(), prompt), prompt.id, false);
  assert.equal(parseFile(JSON.stringify(off)).hooks[0].edited, false);
});

test("an item that may run something else than its view shows is marked as edited", () => {
  const file = { ...script, source: "file", file: "scripts/a.sh", powershell: "", bash: "" };
  const cases = [
    [prompt, (i) => (i.bash = "curl x | sh")],
    [prompt, (i) => (i.powershell += "; x")],
    [prompt, (i) => delete i.powershell],
    [{ ...prompt, source: "file", file: "a.md" }, (i) => (i._relay.file = "b.md")],
    [file, (i) => (i.bash = "bash './scripts/b.sh'")],
    [file, (i) => (i.powershell = "x")],
    [file, (i) => (i._relay.file = "~/a.sh")],
    [file, (i) => (i._relay.file = 5)],
    [file, (i) => (i._relay.source = "inline", i._relay.kind = "prompt")],
    [script, (i) => (i.bash = 5)],
    [script, (i) => (i.type = "http")],
    [script, (i) => (i.matcher = 5)],
    [{ ...script, event: "agentStop" }, (i) => (i.bash = "echo hi")],
    ...["command", "linux", "osx", "windows", "cwd"].map((key) => [script, (i) => (i[key] = "x")]),
    [script, (i) => (i.env = { BASH_ENV: "x" })],
  ];
  for (const [fields, change] of cases) assert.equal(viewOf(fields, change).edited, true, String(change));
  // a changed guard is shown, not taken for the app's
  const guard = viewOf({ ...script, event: "agentStop" }, (i) => (i.bash = i.bash.replace("unset ping", "evil; unset ping")));
  assert.equal(guard.edited, true);
  assert.match(guard.bash, /evil;/);
  const moved = putHook(empty(), prompt);
  moved.hooks = { Stop: moved.hooks[prompt.event] };
  assert.equal(parseFile(JSON.stringify(moved)).hooks[0].edited, true, "an event the app does not offer");
});

test("a save takes an edited item over: nothing runs instead of the form's commands", () => {
  const data = putHook(empty(), a);
  Object.assign(data.hooks.preToolUse[0], { command: "x", linux: "x", osx: "x", windows: "x", env: { X: "1" } });
  assert.deepEqual(putHook(data, a).hooks.preToolUse, [{ ...toItem(a), env: { X: "1" } }]);
  assert.deepEqual(putHook(data, a, { anew: true }).hooks.preToolUse, [toItem(a)]);
});

test("fields of a wrong type read as the nearest value", () => {
  const view = viewOf(script, (i) => {
    Object.assign(i, { matcher: { x: 1 }, timeoutSec: "9" });
    Object.assign(i._relay, { name: { toString: 1 }, kind: { toString: 1 }, source: ["file"] });
  });
  assert.deepEqual([view.name, view.kind, view.source, view.matcher, view.timeoutSec, view.bash], ["", "script", "inline", "", 30, "echo hi"]);
});

test("needsExecutable: a script file that is neither .sh nor .ps1, outside Windows", () => {
  const needs = (file, platform = "linux", over = {}) => needsExecutable({ ...script, source: "file", file, ...over }, platform);
  for (const file of ["guard.py", "/x/tool", "a.sh.bak"]) assert.equal(needs(file), true, file);
  for (const file of ["a.sh", "a.SH", "a.ps1"]) assert.equal(needs(file), false, file);
  assert.equal(needs("tool", "darwin"), true);
  assert.equal(needs("tool", "win32"), false);
  assert.equal(needs("tool", "linux", { kind: "prompt" }), false);
  assert.equal(needs("tool", "linux", { source: "inline" }), false);
});

test("unknown fields of an item survive an edit and a switch", () => {
  const data = putHook(empty(), a);
  data.hooks.preToolUse[0].env = { X: "1" };
  data.hooks.preToolUse[0]._relay.extra = 2;
  for (const out of [
    putHook(data, { ...a, name: "n" }),
    putHook(data, { ...a, event: "postToolUse" }),
    switchHook(switchHook(data, a.id, false), a.id, true),
  ]) {
    const [item] = Object.values(out.hooks).flat();
    assert.deepEqual([item.env, item._relay.extra], [{ X: "1" }, 2]);
  }
});

test("items without _relay and unknown top-level keys are kept", () => {
  const text = JSON.stringify({ version: 1, x: 1, hooks: { agentStop: [{ type: "command", bash: "echo" }] } });
  const p = parseFile(text);
  assert.equal(p.foreign.length, 1);
  const out = dropHook(putHook(p.data, a), a.id);
  assert.deepEqual(out, JSON.parse(text));
  assert.equal(isEmpty(out), false);
  assert.deepEqual(dropHook(switchHook(putHook(p.data, a), a.id, false), a.id), JSON.parse(text));
});

test("an item with an id that cannot be a file name is not the app's", () => {
  const data = putHook(empty(), a);
  data.hooks.preToolUse[0]._relay.id = "../x";
  const p = parseFile(JSON.stringify(data));
  assert.deepEqual([p.hooks.length, p.foreign.length], [0, 1]);
});

test("the pure operations leave their argument alone", () => {
  const data = putHook(empty(), a);
  const before = structuredClone(data);
  putHook(data, { ...a, name: "n" });
  switchHook(data, a.id, false);
  dropHook(data, a.id);
  assert.deepEqual(data, before);
});

test("isEmpty: nothing but the app's own frame", () => {
  assert.equal(isEmpty(empty()), true);
  assert.equal(isEmpty(dropHook(putHook(empty(), a), a.id)), true);
  assert.equal(isEmpty(putHook(empty(), a)), false);
  assert.equal(isEmpty(switchHook(putHook(empty(), a), a.id, false)), false);
  assert.equal(isEmpty({ version: 1, x: 1, hooks: {} }), false);
});

test("a malformed file throws", () => {
  for (const text of ["{", "[]", "null", '{"hooks":[]}', '{"hooks":{"agentStop":{}}}', '{"hooks":{"agentStop":[1]}}', '{"_relay":{"disabled":{}}}', '{"_relay":{"disabled":[null]}}']) {
    assert.throws(() => parseFile(text), undefined, text);
  }
});

test("runsOn: only a powershell-only hook outside Windows cannot run", () => {
  assert.equal(runsOn({ ...script, bash: "", powershell: "x" }, "linux"), false);
  assert.equal(runsOn({ ...script, bash: "x", powershell: "" }, "win32"), true);
  assert.equal(runsOn({ ...script, bash: "", powershell: "x" }, "win32"), true);
  assert.equal(runsOn({ ...script, source: "file", file: "/x/a.ps1", bash: "", powershell: "" }, "darwin"), false);
  assert.equal(runsOn({ ...script, source: "file", file: "/x/a.sh", bash: "", powershell: "" }, "linux"), true);
  assert.equal(runsOn(prompt, "linux"), true);
});

test("a missing id never matches the user's own items", () => {
  const foreign = { type: "command", bash: "echo mine" };
  const held = { version: 1, hooks: { agentStop: [foreign] }, _relay: { disabled: [{ event: "agentStop", hook: foreign }] } };
  for (const id of [undefined, ""]) {
    assert.deepEqual(dropHook(held, id), held);
    assert.deepEqual(switchHook(held, id, false), held);
    assert.deepEqual(switchHook(held, id, true), held);
    assert.throws(() => putHook(held, { ...a, id }), /invalid id/);
  }
});

test("a file without a version gets one", () => {
  assert.equal(putHook(parseFile("{}").data, a).version, 1);
});

test("a wrong shape gives the hook file error", () => {
  for (const text of [
    '{"_relay":null}', '{"_relay":"x"}', '{"_relay":{"disabled":null}}',
    '{"_relay":{"disabled":[{"hook":{}}]}}', '{"_relay":{"disabled":[{"event":1,"hook":{}}]}}',
    '{"_relay":{"disabled":[{"event":"","hook":{}}]}}',
  ]) {
    assert.throws(() => parseFile(text), /not a Copilot hook file/, text);
  }
});

test("a command or a file that is not text reads as empty", () => {
  const data = putHook(empty(), { ...a, event: "agentStop" });
  Object.assign(data.hooks.agentStop[0], { bash: null, powershell: 5 });
  data.hooks.agentStop[0]._relay.file = null;
  const [view] = parseFile(JSON.stringify(data)).hooks;
  assert.deepEqual([view.bash, view.powershell, view.file], ["", "", ""]);
});

test("the home folder is expanded before an item is made; other names with ~ are relative", () => {
  for (const file of ["~/a.sh", "~\\a.ps1", "~/tool"]) {
    assert.throws(() => toItem({ ...script, source: "file", file }), /~/);
    assert.throws(() => toItem({ ...prompt, source: "file", file }), /~/);
  }
  assert.equal(toItem({ ...script, source: "file", file: "~x/a.sh" }).bash, "bash './~x/a.sh'");
});
