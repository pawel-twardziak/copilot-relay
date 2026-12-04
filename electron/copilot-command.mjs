// The Copilot command of a session: what the user typed, which command a start gets, the line handed to the system
// shell, and the wording of a failed start. Pure: nothing here starts a process.
import { statSync } from "node:fs";
import path from "node:path";

export const COMMAND_MAX = 4000;

const REFUSED_BREAK = "The command must be one line.";
const REFUSED_LONG = `The command is longer than ${COMMAND_MAX} characters.`;
const REFUSED_TYPE = "The command must be text.";
const NOT_FOUND = "The program was not found, or cannot be run.";
// the runtime's start check found another protocol version; which side is behind, when the check could tell
const PROTOCOL = {
  "cli-older": "This GitHub Copilot CLI is too old for this version of the app. Update it (`copilot update`).",
  "cli-newer": "This GitHub Copilot CLI is newer than this version of the app supports. Update the app.",
  unknown: "This version of GitHub Copilot CLI and this version of the app do not work together. Update Copilot CLI (`copilot update`), or the app.",
};
const WHERE = {
  session: "This is this session's own command. Change it in the session's Setup.",
  settings: "This is the command from Settings. Change it there, or give the session its own Copilot command.",
  // shown on the card itself, which stays open after a failed start (the field starts as the parent's command)
  card: "This is the command from the child's approval card. Change it on the card and approve again, or reject the request.",
};
// the command ran and ended with a message of its own (an argument it does not take, a shell error): the remedy is
// the command. cmd.exe does not treat ' as a quote, so a line written for a POSIX shell fails this way on Windows.
// On Windows a program that is not there ends cmd with an ordinary exit code too, so the hint names that as well.
const stoppedHint = (platform) =>
  "The command stopped (see above). " +
  (platform === "win32" ? 'Check that the program is installed, and its arguments (on Windows only double quotes "…" group an argument)' : "Check the program and its arguments") +
  "; if they are right, check that you are signed in (`copilot login` in a terminal).";

/** The trimmed command (an empty one means "none"), or why it is refused. */
export function normalizeCommand(value) {
  if (typeof value !== "string") return { refused: REFUSED_TYPE };
  if (/[\r\n\0]/.test(value)) return { refused: REFUSED_BREAK };
  const command = value.trim();
  if (command.length > COMMAND_MAX) return { refused: REFUSED_LONG };
  return { command };
}

// A valid, non-empty command, or "" (a refused value counts as none).
function usable(value) {
  return normalizeCommand(value).command || "";
}

/** The first valid non-empty of own, settings and $COPILOT_PATH, else `copilot`. */
export function resolveCommand({ own, settings, envPath, ownSource = "session" } = {}) {
  const o = usable(own);
  if (o) return { command: o, source: ownSource };
  return { command: usable(settings) || usable(envPath) || "copilot", source: "settings" };
}

function defaultIsFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The line for the system shell: the command, then the app's own arguments. A command that is the path of an
 *  existing file (so it may hold spaces) is quoted; anything else is the user's own shell text, as written. */
export function shellLine(command, args, { platform = process.platform, isFile = defaultIsFile, pathext = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD" } = {}) {
  for (const a of args) if (!/^[\w-]+$/.test(a)) throw new Error(`Not a plain argument: ${a}`);
  const win = platform === "win32";
  let head = command;
  if (win ? path.win32.isAbsolute(command) : path.posix.isAbsolute(command)) {
    const candidates = win ? [command, ...pathext.split(";").filter(Boolean).map((e) => command + e)] : [command];
    if (candidates.some((c) => isFile(c))) head = win ? `"${command}"` : `'${command.replaceAll("'", "'\\''")}'`;
  }
  return [head, ...args].join(" ");
}

/** The text of a failed start: the command, the detail, then what to do about it. `stopped`: the process ended by
 *  itself with an exit code (it said why in `detail`); without it (a deadline, a signal) the general hint is given.
 *  `protocol`: the command started, and speaks another protocol version than the app (the runtime's start check):
 *  true, or the side that is behind ("cli-older", "cli-newer": the error's `protocolSide`). */
export function startFailureText({ command, source, detail, notFound, login, loginHint, generalHint, stopped = false, protocol = false, platform = process.platform }) {
  const hint = notFound ? NOT_FOUND : protocol ? (PROTOCOL[protocol] ?? PROTOCOL.unknown) : stopped ? stoppedHint(platform) : generalHint;
  const tail = login ? loginHint : `${hint} ${WHERE[source]}`;
  return `Could not start "${command}": ${detail}\n\n${tail}`;
}

/** The shell's "not found" (127) or "cannot execute" (126) exit; POSIX only. */
export function isNotFoundExit(error, platform = process.platform) {
  return platform !== "win32" && (error?.exitCode === 127 || error?.exitCode === 126);
}

/** What the app adds to a Copilot command to run it as the headless runtime its sessions live in (copilot-runtime.mjs):
 *  a port of the system's choosing, printed on stdout. child-command.mjs refuses these in a child's command. */
export const RUNTIME_ARGS = Object.freeze(["--headless", "--no-auto-update", "--port", "0"]);

/** The environment of a Copilot process the app starts (the session runtimes, the quota CLI). COPILOT_RELAY_MANAGED
 *  tells the copilot-relay extension that the relay is someone else's job: the app registers each session with the
 *  broker itself and gives Copilot the relay tools over MCP. Without it a Copilot that loads its extensions (seen on
 *  Windows while the app still ran Copilot over ACP: a second stream of the session's key, without the app's alias) registers the session again,
 *  the broker gives that stream the session, and approval cards and messages go to the extension, not to the app. */
export function copilotEnv(env = process.env) {
  return { ...env, COPILOT_RELAY_MANAGED: "1" };
}
