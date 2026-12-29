// The app's Copilot hook file: the events the section offers, the check of the form, and the way from the form's
// fields to Copilot's hook items and back. The app's own data is in `_relay`, on each item and at the top of the file
// (the switched-off hooks); the rest is read back from the item itself. Pure: no files, no Electron.

import path from "node:path";
import { PS_RELAY_HOME, promptPowershell } from "./hook-prompt.mjs";

const MAY_IGNORE = "Models may ignore instructions given here.";
const SUBAGENTS = "Runs in subagents too.";

/** `prompt` is how a prompt's text gets into the session on this event (null: it cannot), `matcher` whether the event
 *  filters on one, `skipInPing` whether a script here is skipped in the cache keeper's turns. */
export const EVENTS = [
  { event: "sessionStart", prompt: "start", matcher: false, note: "When a session starts or is resumed; a prompt is added once, at the start. No effect on sessions already started." },
  { event: "userPromptSubmitted", prompt: "context", matcher: false, skipInPing: true, note: `When a message is sent; a prompt is added to its context. ${SUBAGENTS}` },
  { event: "preToolUse", prompt: "context", matcher: true, note: `Before a tool runs; a script can deny the call. A script that fails or is missing blocks the tool call. ${MAY_IGNORE}` },
  { event: "postToolUse", prompt: "context", matcher: true, note: `After a tool succeeded; the output can add context. ${MAY_IGNORE}` },
  { event: "postToolUseFailure", prompt: "context", matcher: false, note: `After a tool failed; the output can add context. ${MAY_IGNORE}` },
  { event: "agentStop", prompt: "block", matcher: false, skipInPing: true, note: `When the agent finishes; a prompt makes it go on, once per stop. ${SUBAGENTS}` },
  { event: "subagentStart", prompt: "context", matcher: true, note: "When a subagent starts; the output can add context to it." },
  { event: "subagentStop", prompt: "block", matcher: false, note: "When a subagent finishes; a prompt makes it go on, once per stop." },
  { event: "notification", prompt: "context", matcher: true, skipInPing: true, note: "When Copilot sends a notification; the output can add context as a message of its own." },
  { event: "permissionRequest", prompt: null, matcher: true, note: "When a tool asks for permission; a script can allow or deny it." },
  { event: "userPromptTransformed", prompt: null, matcher: false, skipInPing: true, note: "After a message was prepared for the model; a script only, no text is added." },
  { event: "preCompact", prompt: null, matcher: true, note: "Before the history is compacted; a script only, for example to keep a copy." },
  { event: "errorOccurred", prompt: null, matcher: false, note: "When an error occurs; a script only, for example to log it." },
  { event: "sessionEnd", prompt: null, matcher: false, note: "When a session ends; a script only, its output is not used." },
];

const DEFAULT_TIMEOUT_SEC = 30;
const MAX_TIMEOUT_SEC = 600;
// an id names a file and stands inside a shell command, so a file edited by hand cannot put anything else there
const ID = /^[A-Za-z0-9_-]+$/;
const SKIP_END = "# --- the hook ---\n";
const SKIP_HEADER = "# Written by Copilot Sessions: this hook is skipped in the cache keeper's turns.\n";

export const SKIP_BASH = `${SKIP_HEADER}for ping in "\${COPILOT_HOME:-$HOME/.copilot}"/copilot-relay/pings/*; do
  [ -e "$ping" ] || continue
  [ -n "\${relay_input+x}" ] || relay_input=$(cat)
  case "$relay_input" in *'"sessionId":"'"\${ping##*/}"'"'*|*'"sessionId": "'"\${ping##*/}"'"'*) exit 0;; esac
done
[ -z "\${relay_input+x}" ] || exec 0<<<"$relay_input"
unset ping relay_input
${SKIP_END}`;

// Windows PowerShell 5.1. Without a marker stdin is not touched; after reading it, it is handed back as [Console]::In.
const skipPowershell = (isMarked) => `${SKIP_HEADER}${PS_RELAY_HOME}
$relayDir = Join-Path $relayHome 'copilot-relay/pings'
$relayPings = @(if (Test-Path -LiteralPath $relayDir) { Get-ChildItem -LiteralPath $relayDir })
if ($relayPings.Count) {
  $relayInput = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false)).ReadToEnd()
  foreach ($relayPing in $relayPings) {
    if (${isMarked}) { exit 0 }
  }
  [Console]::SetIn([IO.StringReader]::new($relayInput))
}
Remove-Variable relayHome, relayDir, relayPings, relayInput, relayPing -ErrorAction SilentlyContinue
${SKIP_END}`;
// no double quotes, which a command line can lose: without them the guard would never match
export const SKIP_POWERSHELL = skipPowershell(
  String.raw`$relayInput -cmatch ('\x22sessionId\x22\s*:\s*\x22' + [regex]::Escape($relayPing.Name) + '\x22')`);
// The guard as the app wrote it before; files with it are still the app's. A guard that changes again goes here too:
// its old text must not read as edited by hand.
const EARLIER_SKIP_POWERSHELL = skipPowershell(
  `$relayInput -match ('"sessionId": ?"' + [regex]::Escape($relayPing.Name) + '"')`);

const eventOf = (name) => EVENTS.find((e) => e.event === name);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isPs1 = (file) => /\.ps1$/i.test(file);

/** The form's input as HookFields; throws an Error with the text for the form. Fields the hook does not use are
 *  emptied. That the file exists is for the caller to check. */
export function validateHook(input, { scope, platform }) {
  const fail = (message) => { throw new Error(message); };
  const id = String(input.id ?? "");
  if (id && !ID.test(id)) fail("The hook has an invalid id.");
  const event = eventOf(input.event) ?? fail("Choose an event.");
  const name = String(input.name ?? "").trim() || fail("Give the hook a name.");
  const { kind, source } = input;
  if (kind !== "script" && kind !== "prompt") fail("Choose the kind: script or prompt.");
  if (source !== "inline" && source !== "file") fail("Choose the source: inline or file.");
  if (kind === "prompt" && !event.prompt) fail(`A prompt is not possible on ${event.event}: its output cannot add text.`);

  const fields = { id, event: event.event, name, kind, source, bash: "", powershell: "", text: "", file: "", matcher: "" };
  if (source === "file") {
    fields.file = String(input.file ?? "").trim() || fail("Choose a file.");
    const rules = platform === "win32" ? path.win32 : path.posix;
    const fromHome = /^~[\\/]/.test(fields.file);
    if (scope === "user" && !fromHome && !rules.isAbsolute(fields.file)) fail("Use an absolute path (or ~/...) for all repositories.");
  } else if (kind === "script") {
    for (const key of ["bash", "powershell"]) fields[key] = String(input[key] ?? "").trim() ? String(input[key]) : "";
    if (!fields.bash && !fields.powershell) fail("Write a script in bash or PowerShell.");
  } else {
    fields.text = String(input.text ?? "");
    if (!fields.text.trim()) fail("Write the prompt text.");
  }

  if (event.matcher) fields.matcher = String(input.matcher ?? "").trim();
  try {
    new RegExp(fields.matcher);
  } catch {
    fail("The matcher is not a valid regular expression.");
  }
  const given = input.timeoutSec;
  fields.timeoutSec = given === undefined || given === null || given === "" ? DEFAULT_TIMEOUT_SEC : Number(given);
  if (!Number.isInteger(fields.timeoutSec) || fields.timeoutSec < 1 || fields.timeoutSec > MAX_TIMEOUT_SEC) {
    fail(`The timeout is a whole number of seconds from 1 to ${MAX_TIMEOUT_SEC}.`);
  }
  fields.enabled = input.enabled !== false;
  return fields;
}

// A relative path is one inside the repository, where the commands run.
function fromRoot(file) {
  // no shell expands a quoted ~, and a command that cannot run blocks the tool on preToolUse
  if (/^~[\\/]/.test(file)) throw new Error(`The home folder (~) is not expanded in the path: ${file}`);
  return path.win32.isAbsolute(file) || /^\.[\\/]/.test(file) ? file : `./${file}`;
}
const bashQuote = (file) => `'${fromRoot(file).replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
// PowerShell takes the typographic single quotes for quotes too
const psQuote = (file) => `'${fromRoot(file).replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;

function scriptCommands({ source, file, bash, powershell }) {
  if (source === "inline") return { bash, powershell };
  if (/\.sh$/i.test(file)) return { bash: `bash ${bashQuote(file)}` };
  if (isPs1(file)) return { powershell: `& ${psQuote(file)}` };
  return { bash: bashQuote(file), powershell: `& ${psQuote(file)}` };
}

// The helpers check the keeper's marker themselves. The bash one is skipped when it is gone: sessions keep the hooks
// they loaded after the last one is removed, and a failing preToolUse command denies every tool.
function promptCommands({ id, event, source, file }) {
  const mode = eventOf(event).prompt;
  const inline = `copilot-relay/${id}.md`;
  const [bashText, psText] = source === "file"
    ? [bashQuote(file), psQuote(file)]
    : [`"$COPILOT_HOOK_DIR/${inline}"`, `(Join-Path $env:COPILOT_HOOK_DIR '${inline}')`];
  const helper = '"$COPILOT_HOOK_DIR/copilot-relay/prompt.sh"';
  return {
    bash: `[ ! -r ${helper} ] || bash ${helper} ${mode} ${bashText}`,
    powershell: promptPowershell(mode, psText),
  };
}

/** The Copilot hook item of validated fields; where it goes (event, switched off) is up to `putHook`. */
export function toItem(fields) {
  const { id, event, name, kind, source, file, matcher, timeoutSec } = fields;
  const commands = kind === "prompt" ? promptCommands(fields) : scriptCommands(fields);
  const skip = kind === "script" && eventOf(event).skipInPing;
  const item = { type: "command" };
  if (commands.bash) item.bash = skip ? SKIP_BASH + commands.bash : commands.bash;
  if (commands.powershell) item.powershell = skip ? SKIP_POWERSHELL + commands.powershell : commands.powershell;
  if (matcher) item.matcher = matcher;
  item.timeoutSec = timeoutSec;
  item._relay = { id, name, kind, source, file: source === "file" ? file : "" };
  return item;
}

const GUARDS = [SKIP_BASH, SKIP_POWERSHELL, EARLIER_SKIP_POWERSHELL];

const isOurs = (item) => typeof item._relay?.id === "string" && ID.test(item._relay.id);

const textOf = (value) => (typeof value === "string" ? value : "");

// Only a guard the app wrote: in one changed by hand, the form shows everything.
function withoutSkip(value) {
  const command = textOf(value);
  return command.slice(GUARDS.find((guard) => command.startsWith(guard))?.length ?? 0);
}

/** Whether the item is not what the app writes for its view, so it may run something else than the section shows. Any
 *  field the app does not write counts (`linux` replaces `bash`, `env` and `cwd` change what a command does), except
 *  Copilot's `_` ones. `toItem` gives the same on every system, so a file from another one compares well. */
function isEdited(item, view) {
  let own;
  try {
    own = toItem(view);
  } catch {
    return true; // an unknown event, or a path the app would not write
  }
  const { type = "command", timeoutSec = own.timeoutSec, _relay, ...rest } = item;
  const { bash } = rest;
  let { powershell } = rest;
  if (textOf(powershell).startsWith(EARLIER_SKIP_POWERSHELL)) powershell = SKIP_POWERSHELL + powershell.slice(EARLIER_SKIP_POWERSHELL.length);
  const given = { ...rest, type, timeoutSec, bash, powershell };
  return Object.keys(given).some((key) => !key.startsWith("_") && (given[key] ?? "") !== (own[key] ?? ""));
}

// Wrong types (a file edited by hand) become the nearest value, so they cannot break the window.
function toView(event, item, enabled) {
  const { id, name, file } = item._relay;
  const kind = item._relay.kind === "prompt" ? "prompt" : "script";
  const source = item._relay.source === "file" ? "file" : "inline";
  const view = { id, event, name: textOf(name), kind, source, bash: "", powershell: "", text: "", file: textOf(file),
    matcher: textOf(item.matcher), timeoutSec: Number.isFinite(item.timeoutSec) ? item.timeoutSec : DEFAULT_TIMEOUT_SEC, enabled };
  if (kind === "script" && source === "inline") {
    view.bash = withoutSkip(item.bash);
    view.powershell = withoutSkip(item.powershell);
  }
  view.edited = isEdited(item, view);
  // the text of an inline prompt is in its own file: the store adds it
  if (kind === "prompt" && source === "inline") delete view.text;
  return view;
}

/** The app's hooks and the other items of a hook file; throws when it is not JSON or not of a hook file's shape. */
export function parseFile(text) {
  const data = JSON.parse(text);
  const check = (ok) => { if (!ok) throw new Error("This is not a Copilot hook file."); };
  check(isObject(data));
  check(data.hooks === undefined || isObject(data.hooks));
  check(data._relay === undefined || isObject(data._relay));
  const { disabled = [] } = data._relay ?? {};
  check(Array.isArray(disabled) && disabled.every((d) => isObject(d) && isObject(d.hook) && textOf(d.event)));

  const hooks = [];
  const foreign = [];
  for (const [event, items] of Object.entries(data.hooks ?? {})) {
    check(Array.isArray(items) && items.every(isObject));
    for (const item of items) {
      if (isOurs(item)) hooks.push(toView(event, item, true));
      else foreign.push({ event, item });
    }
  }
  for (const { event, hook } of disabled) if (isOurs(hook)) hooks.push(toView(event, hook, false));
  return { hooks, foreign, data };
}

/** Where the app's hook `id` is: its event, its item, and the list that holds it. Items added by hand never match. */
function find(data, id) {
  for (const [event, list] of Object.entries(data.hooks ?? {})) {
    const index = list.findIndex((item) => isOurs(item) && item._relay.id === id);
    if (index >= 0) return { event, item: list[index], list, index, enabled: true };
  }
  const list = data._relay?.disabled ?? [];
  const index = list.findIndex((d) => isOurs(d.hook) && d.hook._relay.id === id);
  return index < 0 ? null : { event: list[index].event, item: list[index].hook, list, index, enabled: false };
}

// Takes the found item out of `data`; a list this empties goes too.
function take(data, { event, list, index, enabled }) {
  list.splice(index, 1);
  if (list.length) return;
  if (enabled) delete data.hooks[event];
  else {
    delete data._relay.disabled;
    if (!Object.keys(data._relay).length) delete data._relay;
  }
}

function add(data, event, item, enabled) {
  if (enabled) ((data.hooks ??= {})[event] ??= []).push(item);
  else ((data._relay ??= {}).disabled ??= []).push({ event, hook: item });
}

// The edited item keeps what the app does not write itself, e.g. an `env` added by hand; not the fields that would run
// instead of the form's commands.
function merge(old, item) {
  const { type, bash, powershell, command, windows, linux, osx, matcher, timeoutSec, _relay, ...rest } = old;
  return { ...rest, ...item, _relay: { ..._relay, ...item._relay } };
}

/** `data` with the hook added or replaced; the same place when its event and state stay. `anew`: nothing of the item it
 *  replaces is kept, so what is written is only what the form shows. */
export function putHook(data, fields, { anew = false } = {}) {
  // without a valid id the item would read back as one added by hand
  if (typeof fields.id !== "string" || !ID.test(fields.id)) throw new Error("The hook has an invalid id.");
  const next = structuredClone(data);
  next.version ??= 1;
  const found = find(next, fields.id);
  const item = found && !anew ? merge(found.item, toItem(fields)) : toItem(fields);
  if (found && found.event === fields.event && found.enabled === fields.enabled) {
    if (found.enabled) found.list[found.index] = item;
    else found.list[found.index].hook = item;
    return next;
  }
  if (found) take(next, found);
  add(next, fields.event, item, fields.enabled);
  return next;
}

export function dropHook(data, id) {
  const next = structuredClone(data);
  const found = find(next, id);
  if (found) take(next, found);
  return next;
}

/** `data` with the hook's item moved, as it is, into or out of the switched-off ones. */
export function switchHook(data, id, on) {
  const next = structuredClone(data);
  const found = find(next, id);
  if (!found || found.enabled === on) return next;
  take(next, found);
  add(next, found.event, found.item, on);
  return next;
}

/** True when nothing but the app's frame is left, so the file can go. */
export function isEmpty(data) {
  const { version, hooks = {}, _relay = {}, ...other } = data;
  const { disabled = [], ...more } = _relay;
  return !Object.keys(other).length && !Object.keys(more).length && !disabled.length
    && Object.values(hooks).every((items) => !items.length);
}

/** False for a script that has only PowerShell on a system other than Windows. */
export function runsOn({ kind, source, file, bash, powershell }, platform) {
  if (platform === "win32" || kind !== "script") return true;
  return source === "file" ? !isPs1(file) : Boolean(bash) || !powershell;
}

/** True for a script file the shell starts by itself (neither `.sh` nor `.ps1`): outside Windows it must be executable. */
export function needsExecutable({ kind, source, file }, platform) {
  return platform !== "win32" && kind === "script" && source === "file" && !/\.sh$/i.test(file) && !isPs1(file);
}
