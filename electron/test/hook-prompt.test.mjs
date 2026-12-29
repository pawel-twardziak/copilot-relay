import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROMPT_SH, promptPowershell } from "../hook-prompt.mjs";
import { SKIP_POWERSHELL, toItem } from "../hook-file.mjs";

const TEXT = 'Zażółć "gęślą" \\ %s $HOME `x`\r\n\ttab 🙂';

// on Windows `bash` may be WSL's, which sees neither the environment nor the paths
const noBash = spawnSync("bash", ["-c", 'test -d "$COPILOT_HOME"'], { env: { ...process.env, COPILOT_HOME: os.tmpdir() } }).status !== 0;
const powershell = ["powershell", "pwsh"].find((s) => spawnSync(s, ["-NoProfile", "-Command", "exit 0"]).status === 0);

/** A temporary folder that is COPILOT_HOME, with the helper and a prompt file in it. */
function setup(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), "hook-prompt-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, "copilot-relay", "pings"), { recursive: true });
  const helper = path.join(home, "copilot-relay", "prompt.sh");
  writeFileSync(helper, PROMPT_SH);
  const file = path.join(home, "it's a prompt.md");
  writeFileSync(file, "Be brief.");
  const env = { ...process.env, COPILOT_HOME: home, COPILOT_HOOK_DIR: home };
  const exec = (command, args, input, options) => spawnSync(command, args, { input, encoding: "utf8", env, ...options });
  return { home, helper, file, exec };
}

const SHELLS = {
  bash: {
    skip: noBash,
    run: ({ helper, exec }, mode, stdin, file) => exec("bash", [helper, mode, file], stdin),
  },
  PowerShell: {
    skip: !powershell,
    run: ({ exec }, mode, stdin, file) => exec(powershell,
      ["-NoProfile", "-NonInteractive", "-Command", promptPowershell(mode, `'${file.replaceAll("'", "''")}'`)], stdin),
  },
};

for (const [shell, { skip, run }] of Object.entries(SHELLS)) {
  const check = (name, body) => test(`${shell}: ${name}`, { skip }, (t) => {
    const s = setup(t);
    body({ ...s, run: (mode, stdin, file = s.file) => run(s, mode, stdin, file) });
  });

  check("context: BOM dropped, the rest unchanged", ({ file, run }) => {
    writeFileSync(file, "\ufeff" + TEXT + "\n");
    // Git Bash's awk on Windows reads CRLF as LF, which changes nothing for the model
    const expected = shell === "bash" && process.platform === "win32" ? TEXT.replace("\r\n", "\n") : TEXT;
    assert.deepEqual(JSON.parse(run("context", "{}").stdout), { additionalContext: expected });
  });

  check("start: silent on resume, not fooled by the prompt's text", ({ run }) => {
    assert.equal(run("start", '{"source":"resume"}').stdout, "");
    assert.notEqual(run("start", JSON.stringify({ initialPrompt: '"source":"resume"', source: "new" })).stdout, "");
  });

  check("block: once per stop", ({ run }) => {
    assert.deepEqual(JSON.parse(run("block", '{"stop_hook_active":false}').stdout), { decision: "block", reason: "Be brief." });
    for (const k of ["stopHookActive", "stop_hook_active"]) assert.equal(run("block", `{"${k}":true}`).stdout, "");
  });

  check("silent in a keeper turn of this session only", ({ home, run }) => {
    writeFileSync(path.join(home, "copilot-relay", "pings", "s1"), "");
    for (const mode of ["context", "start", "block"]) assert.equal(run(mode, '{"sessionId":"s1"}').stdout, "");
    assert.notEqual(run("context", '{"sessionId":"s2"}').stdout, "");
  });

  check("the same words inside a message's text do not count", ({ home, run }) => {
    writeFileSync(path.join(home, "copilot-relay", "pings", "s1"), "");
    const prompt = '"sessionId":"s1" "source":"resume" "stopHookActive":true "stop_hook_active": true';
    for (const mode of ["context", "start", "block"]) assert.notEqual(run(mode, JSON.stringify({ prompt })).stdout, "");
  });

  check("input that does not parse gets the same checks", ({ home, run }) => {
    writeFileSync(path.join(home, "copilot-relay", "pings", "s1"), "");
    assert.equal(run("context", '{"sessionId":"s1",').stdout, "");
    assert.equal(run("start", '{"source": "resume",').stdout, "");
    assert.equal(run("block", '{"stopHookActive":true,').stdout, "");
    assert.notEqual(run("block", '{"stopHookActive":false,').stdout, "");
  });

  check("a file of only blank space counts as empty, inner lines stay", ({ file, run }) => {
    for (const blank of ["\n\n\n", " \t\r\n  \r\n", "\ufeff\r\n\n"]) {
      writeFileSync(file, blank);
      for (const mode of ["context", "start", "block"]) {
        const r = run(mode, "{}");
        assert.deepEqual([r.status, r.stdout], [0, ""], JSON.stringify(blank));
      }
    }
    writeFileSync(file, "\n  a\n\n \nb");
    assert.equal(JSON.parse(run("context", "{}").stdout).additionalContext, "\n  a\n\n \nb");
  });

  check("a missing or empty file: no output, exit 0", ({ home, file, run }) => {
    const missing = run("context", "{}", path.join(home, "nope"));
    assert.deepEqual([missing.status, missing.stdout], [0, ""]);
    assert.match(missing.stderr, /prompt file not readable/);
    writeFileSync(file, "");
    const none = run("context", "{}");
    assert.deepEqual([none.status, none.stdout], [0, ""]);
  });
}

test("bash: control characters survive", { skip: noBash }, (t) => {
  const s = setup(t);
  const text = String.fromCharCode(...Array.from({ length: 31 }, (_, i) => i + 1), 127) + "end";
  writeFileSync(s.file, text);
  assert.equal(JSON.parse(SHELLS.bash.run(s, "context", "{}", s.file).stdout).additionalContext, text);
});

test("the item of an inline prompt runs as it is", { skip: noBash }, (t) => {
  const s = setup(t);
  writeFileSync(path.join(s.home, "copilot-relay", "p1.md"), "From the item.");
  const item = toItem({ id: "p1", event: "agentStop", name: "n", kind: "prompt", source: "inline", file: "", matcher: "", timeoutSec: 30 });
  assert.deepEqual(JSON.parse(s.exec("bash", ["-c", item.bash], "{}").stdout), { decision: "block", reason: "From the item." });
});

test("the PowerShell form is one line without double quotes", () => {
  for (const mode of ["context", "start", "block"]) assert.doesNotMatch(promptPowershell(mode, "'x'"), /[\r\n"]/);
});

const inlinePrompt = { id: "p1", event: "agentStop", name: "n", kind: "prompt", source: "inline", file: "", matcher: "", timeoutSec: 30 };
const runItem = ({ exec }, item, options) =>
  exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", item.powershell], "{}", options);

test("PowerShell: the item of an inline prompt runs as it is", { skip: !powershell }, (t) => {
  const s = setup(t);
  writeFileSync(path.join(s.home, "copilot-relay", "p1.md"), "From the item.");
  assert.deepEqual(JSON.parse(runItem(s, toItem(inlinePrompt)).stdout), { decision: "block", reason: "From the item." });
});

test("PowerShell: the item of a relative prompt file reads it from the current folder", { skip: !powershell }, (t) => {
  const s = setup(t);
  mkdirSync(path.join(s.home, "rules"));
  writeFileSync(path.join(s.home, "rules", "it's.md"), "From the folder.");
  const item = toItem({ ...inlinePrompt, event: "userPromptSubmitted", source: "file", file: "rules/it's.md" });
  assert.deepEqual(JSON.parse(runItem(s, item, { cwd: s.home }).stdout), { additionalContext: "From the folder." });
});

// Windows PowerShell 5.1 may take $HOME from a network drive; the app uses the profile folder
test("PowerShell: without COPILOT_HOME the markers are under USERPROFILE", { skip: !powershell }, (t) => {
  const s = setup(t);
  mkdirSync(path.join(s.home, ".copilot", "copilot-relay", "pings"), { recursive: true });
  writeFileSync(path.join(s.home, ".copilot", "copilot-relay", "pings", "s1"), "");
  const env = { ...process.env, USERPROFILE: s.home };
  delete env.COPILOT_HOME;
  const r = s.exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", promptPowershell("context", `'${s.file.replaceAll("'", "''")}'`)],
    '{"sessionId":"s1"}', { env });
  assert.deepEqual([r.status, r.stdout], [0, ""]);
});

test("both PowerShell guards find the home folder the same way", () => {
  for (const script of [promptPowershell("context", "'x'"), SKIP_POWERSHELL]) {
    assert.match(script, /elseif \(\$env:USERPROFILE\) \{ Join-Path \$env:USERPROFILE '\.copilot' \} else \{ Join-Path \$HOME '\.copilot' \}/);
  }
});

test("bash: the item's command is silent when the helper is gone", { skip: noBash }, (t) => {
  const s = setup(t);
  const { bash } = toItem({ id: "p1", event: "preToolUse", name: "p", kind: "prompt", source: "file", file: s.file, matcher: "", timeoutSec: 30 });
  const run = () => s.exec("bash", ["-c", bash], "{}");
  assert.deepEqual(JSON.parse(run().stdout), { additionalContext: "Be brief." });
  rmSync(s.helper);
  const gone = run();
  assert.deepEqual([gone.status, gone.stdout, gone.stderr], [0, "", ""]);
});
