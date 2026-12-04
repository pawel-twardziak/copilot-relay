// Tests for electron/copilot-command.mjs: the Copilot command of a session as a line for the system shell.
import assert from "node:assert/strict";
import { test } from "node:test";
import { copilotEnv, isNotFoundExit, normalizeCommand, resolveCommand, RUNTIME_ARGS, shellLine, startFailureText } from "../copilot-command.mjs";

test("normalizeCommand trims and takes an empty command", () => {
  assert.deepEqual(normalizeCommand("  copilot --x  "), { command: "copilot --x" });
  assert.deepEqual(normalizeCommand(""), { command: "" });
});
test("normalizeCommand refuses what is not one line of text", () => {
  assert.deepEqual(normalizeCommand("a\nb"), { refused: "The command must be one line." });
  assert.deepEqual(normalizeCommand("a\rb"), { refused: "The command must be one line." });
  assert.deepEqual(normalizeCommand("a\0b"), { refused: "The command must be one line." });
  assert.deepEqual(normalizeCommand("x".repeat(4001)), { refused: "The command is longer than 4000 characters." });
  assert.deepEqual(normalizeCommand(7), { refused: "The command must be text." });
});
test("resolveCommand: own, then Settings, then $COPILOT_PATH, then copilot", () => {
  assert.deepEqual(resolveCommand({ own: "a", settings: "b", envPath: "c" }), { command: "a", source: "session" });
  assert.deepEqual(resolveCommand({ own: "a", ownSource: "card" }), { command: "a", source: "card" });
  assert.deepEqual(resolveCommand({ own: "", settings: "b", envPath: "c" }), { command: "b", source: "settings" });
  assert.deepEqual(resolveCommand({ envPath: "c" }), { command: "c", source: "settings" });
  assert.deepEqual(resolveCommand({}), { command: "copilot", source: "settings" });
});
test("resolveCommand skips a stored value that is not a valid command", () => {
  assert.deepEqual(resolveCommand({ own: "a\nb", settings: 7, envPath: "x".repeat(5000) }), { command: "copilot", source: "settings" });
});
const posix = { platform: "linux", isFile: (p) => p === "/opt/my tools/copilot" || p === "/opt/it's/copilot" };
test("shellLine (POSIX)", () => {
  assert.equal(shellLine("copilot", ["--headless", "--no-auto-update"], posix), "copilot --headless --no-auto-update");
  assert.equal(shellLine("FOO=1 copilot --x", ["--headless", "--no-auto-update"], posix), "FOO=1 copilot --x --headless --no-auto-update");
  assert.equal(shellLine("/opt/my tools/copilot", ["--headless", "--no-auto-update"], posix), "'/opt/my tools/copilot' --headless --no-auto-update");
  assert.equal(shellLine("/opt/it's/copilot", ["--headless"], posix), `'/opt/it'\\''s/copilot' --headless`);
  assert.equal(shellLine("/opt/my tools/copilot --x", ["--headless"], posix), "/opt/my tools/copilot --x --headless"); // not a file: as written
  assert.equal(shellLine("my tools/copilot", ["--headless"], { ...posix, isFile: () => true }), "my tools/copilot --headless"); // relative: never checked
});
const win = { platform: "win32", pathext: ".COM;.EXE;.CMD", isFile: (p) => p === "C:\\Program Files\\GH\\copilot.EXE" || p === "C:\\Users\\me\\npm\\copilot.cmd" };
test("shellLine (Windows)", () => {
  assert.equal(shellLine("C:\\Users\\me\\npm\\copilot.cmd", ["--headless"], win), '"C:\\Users\\me\\npm\\copilot.cmd" --headless');
  assert.equal(shellLine("C:\\Program Files\\GH\\copilot", ["--headless"], win), '"C:\\Program Files\\GH\\copilot" --headless'); // PATHEXT
  assert.equal(shellLine('"C:\\Program Files\\GH\\copilot.exe" --x', ["--headless"], win), '"C:\\Program Files\\GH\\copilot.exe" --x --headless');
  assert.equal(shellLine("copilot --x", ["--headless"], win), "copilot --x --headless");
});
test("shellLine refuses an argument of the app that is not a plain word", () => {
  assert.throws(() => shellLine("copilot", ["--context", "a b"], posix));
});
test("startFailureText names the command and where it is set", () => {
  const base = { command: "cop --x", detail: "copilot exited (127)", loginHint: "LOGIN", generalHint: "GENERAL" };
  assert.equal(startFailureText({ ...base, source: "session", notFound: true, login: false }),
    'Could not start "cop --x": copilot exited (127)\n\nThe program was not found, or cannot be run. This is this session\'s own command. Change it in the session\'s Setup.');
  // a child's start fails on its approval card, which stays open for another answer
  assert.equal(startFailureText({ ...base, source: "card", notFound: false, login: false }),
    'Could not start "cop --x": copilot exited (127)\n\nGENERAL This is the command from the child\'s approval card. Change it on the card and approve again, or reject the request.');
  assert.equal(startFailureText({ ...base, source: "settings", notFound: false, login: true }), 'Could not start "cop --x": copilot exited (127)\n\nLOGIN');
});
test("startFailureText for a Copilot that speaks another protocol version says to update, and where the command is set", () => {
  const text = startFailureText({ command: "copilot", source: "settings", detail: "this Copilot speaks protocol version 3; version 4 is needed", notFound: false, login: false, loginHint: "LOGIN", generalHint: "GENERAL", protocol: true });
  assert.equal(text, 'Could not start "copilot": this Copilot speaks protocol version 3; version 4 is needed\n\n' +
    "This version of GitHub Copilot CLI and this version of the app do not work together. Update Copilot CLI (`copilot update`), or the app. " +
    "This is the command from Settings. Change it there, or give the session its own Copilot command.");
  // the side that is behind names the remedy
  const side = (protocol) => startFailureText({ command: "c", source: "settings", detail: "d", protocol, generalHint: "GENERAL" });
  assert.match(side("cli-older"), /^Could not start "c": d\n\nThis GitHub Copilot CLI is too old for this version of the app\. Update it \(`copilot update`\)\. This is the command from Settings\./);
  assert.match(side("cli-newer"), /is newer than this version of the app supports\. Update the app\. This is the command from Settings\./);
  // it started, so the hint of a command that stopped by itself does not apply
  assert.doesNotMatch(startFailureText({ command: "c", source: "settings", detail: "d", protocol: true, stopped: true, generalHint: "GENERAL" }), /The command stopped/);
  // a program that is not there, and a login, come first
  assert.match(startFailureText({ command: "c", source: "settings", detail: "d", notFound: true, protocol: true }), /was not found/);
  assert.match(startFailureText({ command: "c", source: "settings", detail: "d", login: true, loginHint: "LOGIN", protocol: true }), /LOGIN$/);
});
// Copilot (or the shell) ran the command and it ended with a message of its own, e.g. an argument it does not take:
// the remedy is the command, not installing Copilot
test("startFailureText: a command that stopped by itself is told to check its arguments", () => {
  const base = { command: "cop --bad", source: "session", detail: "copilot exited (1): Invalid rule", notFound: false, login: false, loginHint: "LOGIN", generalHint: "GENERAL", stopped: true };
  assert.equal(startFailureText({ ...base, platform: "linux" }),
    'Could not start "cop --bad": copilot exited (1): Invalid rule\n\nThe command stopped (see above). Check the program and its arguments; if they are right, check that you are signed in (`copilot login` in a terminal). This is this session\'s own command. Change it in the session\'s Setup.');
  assert.equal(startFailureText({ ...base, platform: "win32" }),
    'Could not start "cop --bad": copilot exited (1): Invalid rule\n\nThe command stopped (see above). Check that the program is installed, and its arguments (on Windows only double quotes "…" group an argument); if they are right, check that you are signed in (`copilot login` in a terminal). This is this session\'s own command. Change it in the session\'s Setup.');
  // the login and not-found remedies still come first
  assert.equal(startFailureText({ ...base, login: true }), 'Could not start "cop --bad": copilot exited (1): Invalid rule\n\nLOGIN');
  assert.match(startFailureText({ ...base, notFound: true }), /The program was not found, or cannot be run\. This is this session's own command\./);
  // not stopped by itself (a timeout, a signal): the general remedy
  assert.match(startFailureText({ ...base, stopped: false }), /\n\nGENERAL This is this session's own command\./);
});
test("isNotFoundExit", () => {
  assert.equal(isNotFoundExit({ exitCode: 127 }, "linux"), true);
  assert.equal(isNotFoundExit({ exitCode: 126 }, "darwin"), true);
  assert.equal(isNotFoundExit({ exitCode: 1 }, "linux"), false);
  assert.equal(isNotFoundExit({ exitCode: 127 }, "win32"), false);
});

test("a Copilot the app starts gets COPILOT_RELAY_MANAGED, so the copilot-relay extension does not register its session a second time", () => {
  const base = { PATH: "/bin", COPILOT_HOME: "/h" };
  const env = copilotEnv(base);
  assert.equal(env.COPILOT_RELAY_MANAGED, "1");
  assert.equal(env.PATH, "/bin");
  assert.equal(env.COPILOT_HOME, "/h");
  assert.equal(base.COPILOT_RELAY_MANAGED, undefined); // the app's own environment is left alone
});

test("the runtime's arguments: headless on a port of the system's choosing", () => {
  assert.deepEqual(RUNTIME_ARGS, ["--headless", "--no-auto-update", "--port", "0"]);
  assert.ok(Object.isFrozen(RUNTIME_ARGS));
  assert.equal(shellLine("FOO=1 copilot --x", RUNTIME_ARGS, posix), "FOO=1 copilot --x --headless --no-auto-update --port 0");
  assert.equal(shellLine("C:\\Program Files\\GH\\copilot", RUNTIME_ARGS, win), '"C:\\Program Files\\GH\\copilot" --headless --no-auto-update --port 0');
});
