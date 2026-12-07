// Permission requests of the SDK path (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 5). Pure: the
// backend feeds it a `permission.requested` event and what it knows about the tool call, and sends what comes back
// with `session.rpc.permissions.handlePendingPermissionRequest`. Nothing here throws on a request it does not know.
//
// This module only classifies. What is decided without showing a card, in this order:
//   1. `resolvedByHook`: a hook of Copilot answered already, nothing to send (here).
//   2. A keeper turn is running: main refuses the request and stops the turn, as it does today. Only main knows
//      which prompt is the keeper's.
//   3. The relay's own tools run without asking: main answers the card's allow_once without showing it. The card
//      says `relay: true` for them. It is main's step and comes after 2, so a relay tool called in a keeper ping
//      is refused like any other while the user is away.
// Everything else is the card the window shows today: { reqId, toolCall, options }.
import { isRelayTool } from "../delegation.mjs";

/** The server name and config source the app's own relay server gets: it is passed in the session options as
 *  `mcp.servers.relay`, and the runtime reports a server of the options with the source "user". */
export const RELAY_SERVER = "relay";
export const RELAY_CONFIG_SOURCE = "user";

export const ALLOW_ONCE = "allow_once";
export const ALLOW_SESSION = "allow_session";
export const REJECT_ONCE = "reject_once";

const OPTION = {
  [ALLOW_ONCE]: { optionId: ALLOW_ONCE, name: "Allow once", kind: "allow_once" },
  [ALLOW_SESSION]: { optionId: ALLOW_SESSION, name: "Allow for this session", kind: "allow_always" },
  [REJECT_ONCE]: { optionId: REJECT_ONCE, name: "Deny", kind: "reject_once" },
};

// The session option's name where the approval is wider than the card: a read approval names no path, and Copilot
// then reads any file without asking, outside the working folder too (measured 2026-12-04, live turns run 2: the
// read outside the folder comes as a `read` prompt, not a `path` prompt). The owner chose to keep the option and
// say so (2026-12-04).
const SESSION_NAME = { read: "Allow all file reads this session" };
const OWNER_KEY = "github.com/copilot";
const text = (v) => (typeof v === "string" ? v : "");
const firstLine = (s) => text(s).split(/\r?\n/)[0];

/**
 * What to do with a `permission.requested` event.
 * `context.relay`: the relay is on for this session. `context.start`: the `tool.execution_start` event of the
 * request's tool call (found by `toolCallId`; it always comes first), or nothing.
 * Returns `{ answer: null, why: "hook" }` when there is nothing to send, else `{ card, approval, relay }`: `card` is
 * the window's payload, `approval` what "Allow for this session" approves (null when not offered), `relay` true when
 * the request is the relay's own tool and the relay is on (main approves it, after the keeper refusal).
 */
export function decide(event, context = {}) {
  const data = event?.data && typeof event.data === "object" ? event.data : {};
  const request = data.permissionRequest && typeof data.permissionRequest === "object" ? data.permissionRequest : {};
  const start = context?.start ?? null;
  if (data.resolvedByHook) return { answer: null, why: "hook" };
  const approval = sessionApproval(request, start, data.promptRequest);
  const owner = start?.agentId ?? event?.agentId; // the tool call's owner; ownerAgentId is a remote agent, not this
  return {
    card: {
      reqId: data.requestId ?? null,
      toolCall: toolCallOf(request, owner),
      options: [OPTION[ALLOW_ONCE], ...(approval ? [sessionOption(approval)] : []), OPTION[REJECT_ONCE]].map((o) => ({ ...o })),
    },
    approval,
    relay: Boolean(context?.relay) && isRelayRequest(request, start),
  };
}

// A shell approval approves its command identifiers for the session, not this one command line: the option names
// them (final review 2026-12-04), up to this many; more, or names too long to read on a button, get the generic name
const NAMED_COMMANDS_MAX = 5;
const NAMED_COMMANDS_CHARS = 60;

/** "Allow for this session", named for what the approval covers. */
function sessionOption(approval) {
  const name = approval.kind === "commands" ? commandsName(approval.commandIdentifiers) : SESSION_NAME[approval.kind];
  return name ? { ...OPTION[ALLOW_SESSION], name } : OPTION[ALLOW_SESSION];
}

/** "Allow git, curl, sh this session" for a shell approval's identifiers (each once, in order); "Allow these commands
 *  this session" when there are none to name, too many, or they are too long together. */
// what a button must not show of an identifier: C0 and C1 controls, the bidi embeddings, overrides and isolates
// (U+202A-202E, U+2066-2069; they could make a name read as another), and the zero-width characters
const UNSHOWN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200b-\u200f\u2060\ufeff]/g;

function commandsName(ids) {
  const named = [...new Set((Array.isArray(ids) ? ids : []).map((id) => text(id).replace(UNSHOWN, "").trim()).filter(Boolean))];
  const list = named.join(", ");
  if (!named.length || named.length > NAMED_COMMANDS_MAX || list.length > NAMED_COMMANDS_CHARS) return "Allow these commands this session";
  return `Allow ${list} this session`;
}

/** The relay's own tool, on the server the app passed: by kind, server name, tool name AND the server's config
 *  source. With config discovery a repository can declare a server named "relay" too; its source is not "user".
 *  The source is read from the tool call's start event, so that event must be this request's: the same tool call,
 *  server and tool (the fixture `mcp` names the server `mcpServerName` and the tool `toolName` on both). */
export function isRelayRequest(request, start) {
  const s = start?.data;
  return (
    request?.kind === "mcp" &&
    request.serverName === RELAY_SERVER &&
    isRelayTool(request.toolName) &&
    !request.managedApprovalRequired &&
    typeof request.toolCallId === "string" &&
    s?.toolCallId === request.toolCallId &&
    s.mcpServerName === request.serverName &&
    s.toolName === request.toolName &&
    s.mcpConfigSource === RELAY_CONFIG_SOURCE
  );
}

/** The longest reason a reject carries (task 4.6): the card's field takes as much. */
export const FEEDBACK_MAX = 1000;

/** The reason a user typed, as it goes to Copilot's model: trimmed, at most FEEDBACK_MAX characters (code points: a
 *  pair is never split; the card's field takes no more, and a longer text from another caller would go into the
 *  model's context whole). "" for a blank text or one that is not a string. Also the feedback of a plan kept in plan
 *  mode (design 5.2). */
export function feedbackText(feedback) {
  return typeof feedback === "string" ? [...feedback.trim()].slice(0, FEEDBACK_MAX).join("").trim() : "";
}

/** The decision for the option the user chose on a card: `decided` is what `decide` returned for it. `optionId`
 *  null or "" (the card was dismissed: a mid-turn switch, a dead session) rejects. An option the card did not offer is
 *  not an answer: null, so the backend answers false and the request stays open.
 *  `feedback`: the card's "Reject with feedback" (task 4.6). With the reject option, a text that is not blank goes
 *  with the rejection, trimmed, and Copilot's model reads it; a blank one is a plain reject. Every other answer,
 *  a dismissal included, carries none: only the user's reject says why. */
export function resultFor(decided, optionId, feedback) {
  if (optionId == null || optionId === "") return { kind: "reject" };
  if (optionId === ALLOW_ONCE) return { kind: "approve-once" };
  if (optionId === REJECT_ONCE) {
    const why = feedbackText(feedback);
    return why ? { kind: "reject", feedback: why } : { kind: "reject" };
  }
  if (optionId === ALLOW_SESSION && decided?.approval) return { kind: "approve-for-session", approval: decided.approval };
  return null;
}

// The prompt the runtime shows for a request kind that can be approved for the session. The SDK takes a session
// approval for tool prompts only ("omitted for path/url prompts", rpc.d.ts): a read may come as a `path` prompt.
const TOOL_PROMPT = { shell: "commands", write: "write", read: "read", mcp: "mcp" };

/** What "Allow for this session" approves, or null when the request does not offer it: only for a tool prompt of
 *  the request's kind (a missing, `path`, `url` or unknown prompt offers once and reject only). */
export function sessionApproval(request, start, promptRequest) {
  if (!request || request.managedApprovalRequired || promptRequest?.managedApprovalRequired) return null;
  if (!TOOL_PROMPT[request.kind] || promptRequest?.kind !== TOOL_PROMPT[request.kind]) return null;
  // the prompt is the runtime's word on what it will ask: when it says no session approval, there is none
  const offered = request.canOfferSessionApproval && promptRequest.canOfferSessionApproval !== false;
  switch (request.kind) {
    case "shell": {
      if (!offered) return null;
      // the prompt's identifiers are what the runtime asks about; the request's own list is the fallback
      const fromPrompt = Array.isArray(promptRequest.commandIdentifiers) ? promptRequest.commandIdentifiers : null;
      const ids = fromPrompt ?? (Array.isArray(request.commands) ? request.commands : []).map((c) => c?.identifier);
      const commandIdentifiers = ids.filter((id) => typeof id === "string");
      // an approval of no command would approve nothing, or something nobody named
      return commandIdentifiers.length ? { kind: "commands", commandIdentifiers } : null;
    }
    case "write":
      return offered ? { kind: "write" } : null;
    case "read":
      return { kind: "read" };
    case "mcp":
      return { kind: "mcp", serverName: text(request.serverName), toolName: bareToolName(request, start, promptRequest) };
    default:
      return null;
  }
}

/** The MCP tool's own name: the request names it `<server>-<tool>`, the approval wants `<tool>`. */
function bareToolName(request, start, promptRequest) {
  if (typeof start?.data?.mcpToolName === "string") return start.data.mcpToolName;
  if (promptRequest?.kind === "mcp" && typeof promptRequest.toolName === "string") return promptRequest.toolName;
  const name = text(request.toolName);
  const prefix = `${text(request.serverName)}-`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

// The launch Copilot asks for, before the open, in a folder without a stored approval: the relay's own extension does
// nothing in the app's sessions (COPILOT_RELAY_MANAGED, extension/copilot-relay/extension.mjs)
const RELAY_EXTENSION = "user:copilot-relay";

/** The notice for a request that came before the session was open, which the handle refused
 *  (docs/superpowers/specs/2026-12-07-early-permission-requests-design.md); null for the relay extension's launch. */
export function earlyRefusalText(request) {
  const r = request ?? {};
  if (r.kind === "extension-launch" && r.extensionName === RELAY_EXTENSION) return null;
  const asked = r.kind === "extension-launch" ? `to start the extension ${text(r.extensionName)}` : `for permission (${describe(r).title})`;
  return `Copilot asked ${asked} before the session was open. The app refused, because it cannot ask you until the session is open.`;
}

/** The card's tool call: the fields the window's card and the changes tracker read today. */
export function toolCallOf(request, owner) {
  const r = request ?? {};
  const call = { toolCallId: r.toolCallId ?? null, ...describe(r) };
  if (owner) call._meta = { [OWNER_KEY]: { agentId: owner } };
  return call;
}

function describe(r) {
  switch (r.kind) {
    case "shell":
      return {
        title: firstLine(r.fullCommandText),
        kind: "execute",
        rawInput: { command: text(r.fullCommandText), intention: text(r.intention), ...(r.warning ? { warning: r.warning } : {}) },
      };
    case "write":
      return { title: text(r.intention) || "Write file", kind: "edit", locations: writeLocations(r), rawInput: { fileName: text(r.fileName), diff: withoutMarkers(r.diff) } };
    case "read":
      return { title: text(r.intention) || "Read", kind: "read", locations: r.path ? [{ path: r.path }] : [], rawInput: { path: text(r.path) } };
    case "mcp":
      return { title: text(r.toolName), kind: "other", rawInput: r.args ?? null };
    case "url":
      return { title: text(r.intention) || text(r.url), kind: "fetch", rawInput: { url: text(r.url) } };
    case "custom-tool":
    case "hook":
      return { title: text(r.toolName) || r.kind, kind: "other", rawInput: withoutIds(r) };
    case "memory":
      return { title: text(r.subject) || text(r.fact) || r.kind, kind: "other", rawInput: withoutIds(r) };
    default:
      return { title: text(r.intention) || text(r.kind) || "Permission request", kind: "other", rawInput: withoutIds(r) };
  }
}

/** The file of a write first, then every other file its edits name (a move names two). */
function writeLocations(r) {
  const paths = [r.fileName];
  for (const edit of Array.isArray(r.fileEdits) ? r.fileEdits : []) paths.push(edit?.before?.path, edit?.after?.path);
  return [...new Set(paths.filter((p) => typeof p === "string" && p))].map((path) => ({ path }));
}

/** A write's diff without Copilot's own marker lines (`copilot:whole-file-v1`); the card drops the other headers. */
function withoutMarkers(diff) {
  return text(diff)
    .split("\n")
    .filter((line) => !/^copilot:/.test(line))
    .join("\n");
}

/** A request of a kind the card has no row for, without its ids, as plain JSON (nothing that cannot cross IPC). */
function withoutIds(r) {
  const { toolCallId, ...rest } = r;
  try {
    return JSON.parse(JSON.stringify(rest)) ?? {};
  } catch {
    return {};
  }
}
