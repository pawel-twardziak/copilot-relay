// The shapes of the SDK backend's calls (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, sections 4.1 and
// 4.2): the options of a session's create and resume, a prompt's send() options from main's prompt blocks, and
// the session list's entries. Pure: no SDK, no I/O.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELAY_SERVER } from "./sdk-permissions.mjs";

export const CLIENT_NAME = "copilot-relay-desktop";

/** Every permission request is decided from its permission.requested event and answered by RPC (section 5): the
 *  handler only keeps the runtime from failing the tool at once, which it does when no handler is registered. The
 *  handle's own handler (`onPermission`) refuses what comes before the open answers
 *  (docs/superpowers/specs/2026-12-07-early-permission-requests-design.md) and answers this otherwise. */
const noResult = () => ({ kind: "no-result" });

/**
 * The options of `client.createSession` (`create: true`) or `client.resumeSession`. `relay` is the relay's MCP
 * server ({ url, headers }) or null when the relay is off; `promptDir` the session's prompt folder or null; `tier`
 * the session's stored context tier; `name` is passed on create only; `onPermission` the handle's permission
 * handler (no-result without it); `onUserInput` the handle's answer to a
 * question of the agent (section 5.1): with it the model is offered the question-and-answer form of `ask_user`;
 * `onExitPlanMode` the handle's answer to a plan-mode exit request (section 5.2): with it the model is offered
 * `exit_plan_mode` (without it the model never called the tool [run]). No `model` (a new session runs on the
 * account's default), and no other `interaction` handler (the automatic model switch is not
 * built, section 4.1).
 */
export function sessionOptions({ cwd, relay = null, promptDir = null, tier = null, name, onEvent, onPermission = null, onUserInput = null, onExitPlanMode = null, create = false }) {
  const options = {
    clientName: CLIENT_NAME,
    workingDirectory: cwd,
    enableConfigDiscovery: true,
    events: { streaming: true, includeSubAgentStreamingEvents: true, onEvent },
    permissions: { onRequest: typeof onPermission === "function" ? onPermission : noResult },
  };
  const interaction = {
    ...(typeof onUserInput === "function" ? { onUserInputRequest: onUserInput } : {}),
    ...(typeof onExitPlanMode === "function" ? { onExitPlanModeRequest: onExitPlanMode } : {}),
  };
  if (Object.keys(interaction).length) options.interaction = interaction;
  // the server is always named "relay": the permission rules know the app's own server by that name (section 5)
  if (relay) options.mcp = { servers: { [RELAY_SERVER]: { type: "http", url: relay.url, headers: { ...(relay.headers ?? {}) }, tools: ["*"] } } };
  if (promptDir) options.instructions = { directories: [promptDir] };
  if (tier) options.inference = { contextTier: tier };
  const named = cutName(name);
  if (create && named) options.name = named;
  return options;
}

/** The longest name the SDK takes (name.set and the create option refuse more: [run]). */
export const NAME_MAX = 100;

/** A session name as the SDK takes it (design 4.4): at most NAME_MAX characters, cut rather than refused, without a
 *  half of a surrogate pair at the cut and without the spaces the cut leaves at the end; "" for what is no text. */
export function cutName(name) {
  if (typeof name !== "string") return "";
  let cut = name.trim().slice(0, NAME_MAX);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

/** The file name of an image block's uri, for the attachment's displayName; undefined when it has none. */
function displayNameOf(uri) {
  if (typeof uri !== "string" || !uri) return undefined;
  try {
    return path.basename(uri.startsWith("file:") ? fileURLToPath(uri) : uri) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * `session.send` options from main's prompt blocks (promptBlocks: text and image blocks): the text blocks joined into
 * `prompt`, each image block a blob attachment. A block of another type throws: nothing of a prompt is dropped
 * without a word.
 */
export function sendOptions(blocks) {
  const texts = [];
  const attachments = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b?.type === "text" && typeof b.text === "string") texts.push(b.text);
    else if (b?.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
      const displayName = displayNameOf(b.uri);
      attachments.push({ type: "blob", data: b.data, mimeType: b.mimeType, ...(displayName ? { displayName } : {}) });
    } else throw new Error(`A prompt block of type ${b?.type ?? typeof b} cannot be sent to Copilot.`);
  }
  return { prompt: texts.join("\n\n"), ...(attachments.length ? { attachments } : {}) };
}

/** `rpc.sessions.list` entries as the sidebar reads them; entries without a folder are left out, as today. */
export function sessionEntries(sessions) {
  const out = [];
  for (const s of Array.isArray(sessions) ? sessions : []) {
    const cwd = s?.context?.cwd;
    if (typeof s?.sessionId !== "string" || typeof cwd !== "string" || !cwd) continue;
    const updated = s.modifiedTime instanceof Date ? s.modifiedTime.toISOString() : s.modifiedTime;
    out.push({ sessionId: s.sessionId, cwd, title: s.name || s.summary || "", updatedAt: updated ?? null });
  }
  return out;
}

/** A failed call whose connection to the runtime is gone (the fake SDK's and vscode-jsonrpc's words): the lease is
 *  told with lost(). An answer of the runtime (a refusal, "Session not found") is not one, whatever its words: an
 *  error with a numeric JSON-RPC `code` (vscode-jsonrpc's ResponseError) is an answer that came over the connection
 *  ("Request model.list failed with message: socket hang up" is a proxy's reset behind the runtime, or MCP's
 *  "Connection closed"), except vscode-jsonrpc's own codes for a connection it lost (-32099 write, -32098 read,
 *  -32097 pending response rejected at dispose, -32096 inactive) and its ConnectionError (closed, disposed). */
export function isLostConnection(error) {
  if (error?.code === "ECONNRESET" || error?.code === "EPIPE") return true;
  if (error?.constructor?.name === "ConnectionError") return error.code === 1 || error.code === 2;
  if (typeof error?.code === "number") return error.code >= -32099 && error.code <= -32096;
  return /connection is disposed|client not connected|connection (?:got )?(?:closed|lost)|socket hang up|ECONNRESET|EPIPE/i.test(String(error?.message ?? ""));
}

/** A call the runtime does not have (JSON-RPC "method not found": an older runtime, not a broken one), as
 *  copilot-runtime.mjs reads it. */
export const isUnknownMethod = (error) => error?.code === -32601 || /unhandled method|method not found/i.test(String(error?.message ?? ""));
