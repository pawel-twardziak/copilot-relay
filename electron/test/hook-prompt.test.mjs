import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROMPT_SH, promptPowershell } from "../hook-prompt.mjs";
import { toItem } from "../hook-file.mjs";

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
  const exec = (command, args, input) => spawnSync(command, args, { input, encoding: "utf8", env });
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
    assert.deepEqual(JSON.parse(run("context", "{}").stdout), { additionalContext: TEXT });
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
