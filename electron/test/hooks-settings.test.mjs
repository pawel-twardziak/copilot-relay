// Tests for the pure helpers in electron/renderer/hooks-settings.js: the form's state from a hook and back to the
// hooksSave input, the list's groups and marks, the form's warnings.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { EVENTS, validateHook } from "../hook-file.mjs";

const H = createRequire(import.meta.url)("../renderer/hooks-settings.js");

// a hook as hooksList gives it
const hook = (over = {}) => ({
  id: "h1", event: "preToolUse", name: "guard", kind: "script", source: "inline", bash: "", powershell: "", text: "", file: "",
  matcher: "bash", timeoutSec: 45, enabled: true, edited: false, missing: false, notExecutable: false, runsHere: true, ...over,
});
const saved = ({ edited, missing, notExecutable, runsHere, ...fields }) => fields;

test("form and back: every kind and source saves as it was, also a switched-off hook", () => {
  for (const over of [
    { bash: "echo 1\n", powershell: "Write-Output 1" },
    { source: "file", file: "scripts/a b.sh" },
    { kind: "prompt", text: "  Run the tests.\n" },
    { kind: "prompt", source: "file", file: "/p/rules.md", enabled: false },
  ]) {
    const h = hook(over);
    const payload = H.payloadFromForm(H.formFromHook(h, "linux"));
    assert.deepEqual(payload, saved(h));
    assert.deepEqual(validateHook(payload, { scope: "repo", platform: "linux" }), saved(h), "main takes it");
  }
});

test("a new hook: no id, on, the default timeout; the current system's script field first", () => {
  const form = H.formFromHook(null, "linux");
  Object.assign(form, { name: " n ", bash: "true", file: " /x " });
  const payload = H.payloadFromForm(form);
  assert.equal("id" in payload, false);
  assert.deepEqual([payload.name, payload.file, payload.enabled, payload.timeoutSec, payload.kind, payload.source], ["n", "/x", true, 30, "script", "inline"]);
  assert.ok(EVENTS.some((e) => e.event === payload.event));
  assert.deepEqual(form.shells, ["bash", "powershell"]);
  assert.deepEqual(H.formFromHook(null, "win32").shells, ["powershell", "bash"]);
});

test("rebase: the next save is based on the list read again, and takes the hook's state from it", () => {
  const form = { ...H.formFromHook(hook({ enabled: true }), "linux"), rev: "r1", name: "typed" };
  H.rebase(form, { rev: "r2", hooks: [hook({ id: "other" }), hook({ enabled: false, name: "on disk" })] });
  assert.deepEqual([form.rev, form.enabled, form.name], ["r2", false, "typed"]);
  H.rebase(form, { rev: "r3", hooks: [hook({ id: "other" })] });
  assert.deepEqual([form.rev, form.enabled], ["r3", false], "the hook is gone: as it was");
  const fresh = { ...H.formFromHook(null, "linux"), rev: "" };
  H.rebase(fresh, { rev: "r4", hooks: [hook({ id: undefined, enabled: false })] });
  assert.deepEqual([fresh.rev, fresh.enabled], ["r4", true]);
});

test("a prompt is offered only where the event takes one, and choosing another event switches to a script", () => {
  const form = H.formFromHook(hook({ event: "agentStop", kind: "prompt", text: "T" }), "linux");
  assert.deepEqual(H.kindsFor("agentStop", EVENTS), ["script", "prompt"]);
  for (const { event } of EVENTS.filter((e) => !e.prompt)) assert.deepEqual(H.kindsFor(event, EVENTS), ["script"], event);
  H.setEvent(form, "sessionStart", EVENTS);
  assert.equal(form.kind, "prompt");
  H.setEvent(form, "sessionEnd", EVENTS);
  assert.deepEqual([form.event, form.kind, form.text], ["sessionEnd", "script", "T"], "the typed text is kept");
});

test("groups: in the events' order, only events with hooks, one the app does not know last", () => {
  const hooks = [hook({ id: "a", event: "agentStop" }), hook({ id: "x", event: "fromElsewhere" }), hook({ id: "b" }), hook({ id: "c", event: "agentStop" })];
  assert.deepEqual(H.groupByEvent(hooks, EVENTS).map((g) => [g.event, g.hooks.map((h) => h.id)]), [["preToolUse", ["b"]], ["agentStop", ["a", "c"]], ["fromElsewhere", ["x"]]]);
  assert.deepEqual(H.groupByEvent([], EVENTS), []);
});

test("warning: only PowerShell on preToolUse in a repository", () => {
  const text = "This script has only PowerShell. In a repository it blocks the tools of people on Linux and macOS.";
  const warns = (over, root = "/r") => H.formWarnings(H.formFromHook(hook(over), "linux"), { root, events: EVENTS, platform: "linux" }).includes(text);
  assert.equal(warns({ powershell: "exit 0" }), true);
  assert.equal(warns({ powershell: "exit 0", bash: "  \n" }), true, "blank bash is none");
  assert.equal(warns({ source: "file", file: "a.PS1" }), true);
  assert.equal(warns({ powershell: "exit 0", bash: "true" }), false);
  assert.equal(warns({}), false, "nothing written yet");
  assert.equal(warns({ source: "file", file: "a.sh" }), false);
  assert.equal(warns({ powershell: "exit 0" }, null), false, "all repositories: the user's own system");
  assert.equal(warns({ powershell: "exit 0", event: "postToolUse" }), false);
  assert.equal(warns({ powershell: "exit 0", kind: "prompt", text: "T" }), false);
});

test("warning: a file outside the repository", () => {
  const text = "This file is outside the repository. Others will not have it.";
  const warnings = (file, root, platform, over) => H.formWarnings(H.formFromHook(hook({ source: "file", file, ...over }), platform), { root, events: EVENTS, platform });
  const warns = (file, root = "/home/me/r", platform = "linux", over = {}) => warnings(file, root, platform, { event: "agentStop", ...over }).includes(text);
  // a preToolUse script that others lack denies their tools; a prompt does not
  assert.deepEqual(warnings("/x/a.sh", "/home/me/r", "linux", {}), ["This file is outside the repository. Others will not have it, and the hook would block their tool calls."]);
  assert.deepEqual(warnings("/x/a.md", "/home/me/r", "linux", { kind: "prompt" }), [text]);
  for (const file of ["/x/a.sh", "/home/me/r2/a.sh", "../a.sh", "a/../../a.sh", "~/a.sh", "/home/me/r/../a.sh"]) assert.equal(warns(file), true, file);
  for (const file of ["", "a.sh", "./a/b.sh", "a/../b.sh", "/home/me/r/a.sh", "~/r/a.sh", "..a.sh"]) assert.equal(warns(file), false, file);
  assert.equal(warns("/x/a.sh", null), false);
  assert.equal(warns("/x/a.sh", "/home/me/r", "linux", { source: "inline", bash: "true" }), false, "a file not used");
  assert.equal(warns("/x/a.md", "/home/me/r", "linux", { kind: "prompt" }), true, "a prompt's file too");
  assert.equal(warns("c:\\Repo\\a.ps1", "C:\\repo", "win32"), false);
  assert.equal(warns("scripts\\a.ps1", "C:\\repo", "win32"), false);
  assert.equal(warns("D:\\a.ps1", "C:\\repo", "win32"), true);
  assert.equal(warns("C:/repo/a.ps1", "C:\\repo", "win32"), false);
});

test("marks: a missing file, a script that does not run here, and what preToolUse makes of them", () => {
  assert.deepEqual(H.hookMarks(hook()), []);
  const missing = (over) => H.hookMarks(hook({ source: "file", file: "a.sh", missing: true, matcher: "", ...over })).join("|");
  assert.match(missing(), /script file is missing.*blocks every tool call/);
  assert.match(missing({ matcher: "bash" }), /blocks every tool call the matcher fits/);
  assert.doesNotMatch(missing({ enabled: false }), /block/);
  assert.doesNotMatch(missing({ event: "agentStop" }), /block/);
  assert.match(missing({ kind: "prompt" }), /prompt.*missing/);
  assert.doesNotMatch(missing({ kind: "prompt" }), /block/);
  assert.match(H.hookMarks(hook({ powershell: "x", runsHere: false, matcher: "" })).join("|"), /only PowerShell.*blocks every tool call/i);
  const direct = (over) => H.hookMarks(hook({ source: "file", file: "guard.py", notExecutable: true, matcher: "", ...over })).join("|");
  assert.match(direct(), /not executable.*blocks every tool call/);
  assert.match(direct({ event: "agentStop" }), /not executable/);
  assert.doesNotMatch(direct({ event: "agentStop" }), /block/);
  assert.match(H.hookMarks(hook({ edited: true })).join("|"), /^Edited outside the app/);
  assert.equal(H.hookMarks(hook({ source: "file", file: "a.ps1", missing: true, runsHere: false })).length, 2);
});
