// Permission requests of the SDK path (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 5). Pure: the
// backend feeds it a `permission.requested` event and what it knows about the tool call, and sends what comes back
// with `session.rpc.permissions.handlePendingPermissionRequest`. Nothing here throws on a request it does not know.
//
// What is decided without a card, in this order:
//   1. `resolvedByHook`: a hook of Copilot answered already, nothing to send (here).
//   2. A keeper turn is running: main refuses the request and stops the turn, as it does today. Only main knows
//      which prompt is the keeper's, so the backend emits the card and main answers it before the window sees it.
//   3. The relay's own tools run without asking (here): the backend answers approve-once.
// Everything else becomes the card the window shows today: { reqId, toolCall, options }.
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

const OWNER_KEY = "github.com/copilot";
const text = (v) => (typeof v === "string" ? v : "");
const firstLine = (s) => text(s).split(/\r?\n/)[0];

/**
 * What to do with a `permission.requested` event.
 * `context.relay`: the relay is on for this session. `context.start`: the `tool.execution_start` event of the
 * request's tool call (found by `toolCallId`; it always comes first), or nothing.
 * Returns `{ answer, why }` when no card is needed (`answer: null`: nothing to send), else `{ card, approval }`:
 * `card` is the window's payload, `approval` what "Allow for this session" approves (null when not offered).
 */
export function decide(event, context = {}) {
  const data = event?.data && typeof event.data === "object" ? event.data : {};
  const request = data.permissionRequest && typeof data.permissionRequest === "object" ? data.permissionRequest : {};
  const start = context?.start ?? null;
  if (data.resolvedByHook) return { answer: null, why: "hook" };
  if (context?.relay && isRelayRequest(request, start)) return { answer: { kind: "approve-once" }, why: "relay" };
  const approval = sessionApproval(request, start, data.promptRequest);
  const owner = start?.agentId ?? event?.agentId; // the tool call's owner; ownerAgentId is a remote agent, not this
  return {
    card: {
      reqId: data.requestId ?? null,
      toolCall: toolCallOf(request, owner),
      options: [OPTION[ALLOW_ONCE], ...(approval ? [OPTION[ALLOW_SESSION]] : []), OPTION[REJECT_ONCE]].map((o) => ({ ...o })),
    },
    approval,
  };
}

/** The relay's own tool, on the server the app passed: by kind, server name, tool name AND the server's config
 *  source. With config discovery a repository can declare a server named "relay" too; its source is not "user". */
export function isRelayRequest(request, start) {
  return (
    request?.kind === "mcp" &&
    request.serverName === RELAY_SERVER &&
    isRelayTool(request.toolName) &&
    !request.managedApprovalRequired &&
    start?.data?.mcpConfigSource === RELAY_CONFIG_SOURCE
  );
}

/** The decision for the option the user chose on a card: `decided` is what `decide` returned for it. `optionId`
 *  null (the card was dismissed: a mid-turn switch, a dead session) rejects. An option the card did not offer is
 *  not an answer: null, so the backend answers false and the request stays open. */
export function resultFor(decided, optionId) {
  if (optionId == null) return { kind: "reject" };
  if (optionId === ALLOW_ONCE) return { kind: "approve-once" };
  if (optionId === REJECT_ONCE) return { kind: "reject" };
  if (optionId === ALLOW_SESSION && decided?.approval) return { kind: "approve-for-session", approval: decided.approval };
  return null;
}

/** What "Allow for this session" approves, or null when the request does not offer it. */
export function sessionApproval(request, start, promptRequest) {
  if (!request || request.managedApprovalRequired) return null;
  switch (request.kind) {
    case "shell":
      if (!request.canOfferSessionApproval) return null;
      return { kind: "commands", commandIdentifiers: (Array.isArray(request.commands) ? request.commands : []).map((c) => c?.identifier).filter((id) => typeof id === "string") };
    case "write":
      return request.canOfferSessionApproval ? { kind: "write" } : null;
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
  const { toolCallId, requestId, ...rest } = r;
  try {
    return JSON.parse(JSON.stringify(rest)) ?? {};
  } catch {
    return {};
  }
}
