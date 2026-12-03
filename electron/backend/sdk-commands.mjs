// Copilot's slash commands on the SDK path (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 4.3):
// which typed text main runs as a command, and what the backend shows of a command's result; and the line of the
// keeper's compaction (4.4), which ACP got as the reply to /compact. Pure: no SDK, no I/O.
//
// Main keeps the names of the session's last available_commands_update (commandNames) and asks commandCall whether a
// prompt is a command; the backend calls commands.invoke and maps its result with invokeOutcome.

/** The sources whose text may run a command: what the owner typed in this app ("app") or in the relay's page
 *  ("human"). A relay message or the keeper never runs one (O3). */
const OWNER_SOURCES = new Set(["app", "human"]);

/**
 * The names a typed command is matched against, from an available_commands_update's list: every name and alias,
 * lower-cased (the runtime matches a name case-insensitively), to the command's own name. Leading slashes are dropped.
 */
export function commandNames(availableCommands) {
  const names = new Map();
  const key = (n) => (typeof n === "string" ? n.replace(/^\/+/, "").trim().toLowerCase() : "");
  for (const c of Array.isArray(availableCommands) ? availableCommands : []) {
    const name = typeof c?.name === "string" ? c.name.replace(/^\/+/, "").trim() : "";
    if (!name) continue;
    for (const k of [name, ...(Array.isArray(c.aliases) ? c.aliases : [])].map(key)) if (k && !names.has(k)) names.set(k, name);
  }
  return names;
}

/**
 * What main runs as Copilot's command (design 4.3): only text the owner typed (sources "app" and "human"), only
 * `/<name>` or `/<name> <input>`, and only a name or alias of the session's list (`names`, from commandNames).
 * Returns { name, input } (`name` the list's own name, `input` the text after it, "" for none) or null: the text then
 * goes to the model as a prompt.
 */
export function commandCall({ source, text, names }) {
  if (!OWNER_SOURCES.has(source) || !(names instanceof Map) || names.size === 0) return null;
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const name = names.get(m[1].toLowerCase());
  return name ? { name, input: m[2] ?? "" } : null;
}

// terminal control sequences: CSI (colours, cursor), OSC (titles, links) and the two-byte escapes
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** A command's text without the terminal's colour and control codes: the window shows plain text. */
export const stripAnsi = (text) => String(text ?? "").replace(ANSI, "");

/**
 * What the backend does with a `commands.invoke` result (design 4.3, the table). `typed` is the input the user gave.
 * Returns an object with any of:
 * - `send`: the options of a session.send() (an `agent-prompt`, a skill): its `prompt`, its `displayPrompt` (the
 *   text the user typed when the result has none: the bubble, the replay and a cut must see the same text) and its
 *   `mode` as `agentMode`; the turn's result is the command's;
 * - `text`: one agent_message_chunk to show (`text`, `add-timeline-entry`, a `completed` with a message);
 * - `notice`: a line for the session's log (a `completed` without a message, a kind the window cannot show, the
 *   notice of an `agent-prompt`);
 * - `refresh`: the command changed Copilot's settings or the session's mode: the config options are read again.
 */
export function invokeOutcome(name, result, typed = "") {
  const done = `/${name}: done.`;
  const refresh = result?.runtimeSettingsChanged === true || (typeof result?.mode === "string" && result.mode !== "") ? { refresh: true } : {};
  const nonEmpty = (t) => typeof t === "string" && t.trim() !== "";
  switch (result?.kind) {
    case "agent-prompt": {
      const notice = nonEmpty(result.notice) ? { notice: result.notice } : {};
      if (!nonEmpty(result.prompt)) return { notice: `/${name}: Copilot gave no prompt to send.`, ...refresh };
      const displayPrompt = nonEmpty(result.displayPrompt) ? result.displayPrompt : `/${name}${typed ? ` ${typed}` : ""}`;
      const agentMode = nonEmpty(result.mode) ? { agentMode: result.mode } : {};
      return { send: { prompt: result.prompt, displayPrompt, ...agentMode }, ...notice, ...refresh };
    }
    case "add-timeline-entry": {
      const text = stripAnsi(result.entry?.text);
      return { ...(nonEmpty(text) ? { text } : { notice: done }), ...refresh };
    }
    case "text": {
      const text = stripAnsi(result.text);
      return { ...(nonEmpty(text) ? { text } : { notice: done }), ...refresh };
    }
    case "completed":
      return { ...(nonEmpty(result.message) ? { text: stripAnsi(result.message) } : { notice: done }), ...refresh };
    default:
      // select-subcommand, show-dialog, set-model, …: a dialog of Copilot's terminal
      return { notice: `/${name} needs Copilot's own terminal interface.`, ...refresh };
  }
}

/** The line of a successful history.compact (design 4.4), in the words of ACP's reply to /compact ("Compacted
 *  conversation history and removed 4 messages ..."): the keeper's notice reads the count from it
 *  (cache-keeper-runner.mjs). A compaction that removed nothing, or does not say, succeeded too [run]. */
export function compactedText(result) {
  const n = Number(result?.messagesRemoved);
  return Number.isInteger(n) && n > 0 ? `Compacted conversation history and removed ${n} messages.` : "Compacted conversation history.";
}
