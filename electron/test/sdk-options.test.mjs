// Tests for backend/sdk-options.mjs: the options of a session (design section 4.1), a prompt's send() options
// (section 4.2) and the session list's entries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ConnectionError, ConnectionErrors, ErrorCodes, ResponseError } from "vscode-jsonrpc";
import { CLIENT_NAME, cutName, isLostConnection, isUnknownMethod, NAME_MAX, sendOptions, sessionEntries, sessionOptions } from "../backend/sdk-options.mjs";

const onEvent = () => {};

test("every session: client name, folder, config discovery, streaming with sub-agents, the no-result handler", async () => {
  const o = sessionOptions({ cwd: "/work", onEvent });
  assert.deepEqual(Object.keys(o).sort(), ["clientName", "enableConfigDiscovery", "events", "permissions", "workingDirectory"]);
  assert.equal(o.clientName, CLIENT_NAME);
  assert.equal(CLIENT_NAME, "copilot-relay-desktop");
  assert.equal(o.workingDirectory, "/work");
  assert.equal(o.enableConfigDiscovery, true);
  assert.deepEqual(o.events, { streaming: true, includeSubAgentStreamingEvents: true, onEvent });
  assert.deepEqual(Object.keys(o.permissions), ["onRequest"]);
  assert.deepEqual(await o.permissions.onRequest({ kind: "shell" }), { kind: "no-result" });
  assert.equal("model" in o, false);
  assert.equal("interaction" in o, false);
});

test("the user-input handler (design 5.1): the interaction option only when the handle gives one, on create and resume", () => {
  const onUserInput = () => ({ answer: "", wasFreeform: false });
  for (const create of [true, false]) {
    const o = sessionOptions({ cwd: "/w", onEvent, onUserInput, create });
    assert.deepEqual(o.interaction, { onUserInputRequest: onUserInput });
  }
  assert.equal("interaction" in sessionOptions({ cwd: "/w", onEvent, onUserInput: "no function" }), false);
});

test("the plan-mode exit handler (design 5.2): in the interaction option with the user-input handler, on create and resume", () => {
  const onUserInput = () => ({ answer: "", wasFreeform: false });
  const onExitPlanMode = () => ({ approved: false });
  for (const create of [true, false]) {
    assert.deepEqual(sessionOptions({ cwd: "/w", onEvent, onUserInput, onExitPlanMode, create }).interaction, { onUserInputRequest: onUserInput, onExitPlanModeRequest: onExitPlanMode });
    assert.deepEqual(sessionOptions({ cwd: "/w", onEvent, onExitPlanMode, create }).interaction, { onExitPlanModeRequest: onExitPlanMode });
  }
  assert.deepEqual(sessionOptions({ cwd: "/w", onEvent, onUserInput, onExitPlanMode: {} }).interaction, { onUserInputRequest: onUserInput });
  assert.equal("interaction" in sessionOptions({ cwd: "/w", onEvent, onExitPlanMode: "no function" }), false);
});

test("the relay server only when the relay is on, always named relay, all its tools", () => {
  assert.equal("mcp" in sessionOptions({ cwd: "/w", relay: null, onEvent }), false);
  const relay = { name: "something-else", url: "http://127.0.0.1:7777/mcp?peer=app%3A1", headers: { a: "b" } };
  const o = sessionOptions({ cwd: "/w", relay, onEvent });
  assert.deepEqual(o.mcp, { servers: { relay: { type: "http", url: relay.url, headers: { a: "b" }, tools: ["*"] } } });
  assert.notEqual(o.mcp.servers.relay.headers, relay.headers, "a copy");
  assert.deepEqual(sessionOptions({ cwd: "/w", relay: { url: "u" }, onEvent }).mcp.servers.relay.headers, {});
});

test("the prompt folder, the tier, and the name on create only", () => {
  const o = sessionOptions({ cwd: "/w", promptDir: "/p/run/p-1", tier: "long_context", name: "child", onEvent, create: true });
  assert.deepEqual(o.instructions, { directories: ["/p/run/p-1"] });
  assert.deepEqual(o.inference, { contextTier: "long_context" });
  assert.equal(o.name, "child");
  const resumed = sessionOptions({ cwd: "/w", promptDir: "/p/run/p-1", tier: "default", name: "child", onEvent });
  assert.equal("name" in resumed, false);
  assert.deepEqual(resumed.inference, { contextTier: "default" });
  const bare = sessionOptions({ cwd: "/w", onEvent, create: true, name: "" });
  for (const k of ["instructions", "inference", "name"]) assert.equal(k in bare, false, k);
  assert.equal(sessionOptions({ cwd: "/w", onEvent, create: true, name: "n".repeat(150) }).name, "n".repeat(100), "cut as rename cuts it");
});

test("cutName: at most 100 characters, cut rather than refused, no half surrogate pair, no spaces at the cut", () => {
  assert.equal(NAME_MAX, 100);
  assert.equal(cutName("  Plain name  "), "Plain name");
  assert.equal(cutName("x".repeat(100)), "x".repeat(100));
  assert.equal(cutName("x".repeat(101)), "x".repeat(100));
  // an emoji across the cut (two UTF-16 units at 99 and 100): its first half goes too
  assert.equal(cutName("x".repeat(99) + "\u{1F600}tail"), "x".repeat(99));
  assert.equal(cutName("x".repeat(98) + "\u{1F600}tail"), "x".repeat(98) + "\u{1F600}");
  assert.equal(cutName("x".repeat(95) + "     after"), "x".repeat(95));
  for (const v of ["", "   ", null, undefined, 7]) assert.equal(cutName(v), "", String(v));
});

test("send options: text blocks joined, image blocks as blobs with their file name", () => {
  const uri = pathToFileURL(process.platform === "win32" ? "C:\\tmp\\paste-1.png" : "/tmp/paste-1.png").href;
  assert.deepEqual(sendOptions([{ type: "text", text: "look @x" }]), { prompt: "look @x" });
  assert.deepEqual(sendOptions([{ type: "text", text: "a" }, { type: "image", mimeType: "image/png", data: "QUJD", uri }, { type: "text", text: "b" }]), {
    prompt: "a\n\nb",
    attachments: [{ type: "blob", data: "QUJD", mimeType: "image/png", displayName: "paste-1.png" }],
  });
  assert.deepEqual(sendOptions([{ type: "image", mimeType: "image/gif", data: "R0" }]), { prompt: "", attachments: [{ type: "blob", data: "R0", mimeType: "image/gif" }] });
  assert.throws(() => sendOptions([{ type: "resource", resource: {} }]), /type resource/);
  assert.throws(() => sendOptions([{ type: "image", data: "x" }]), /type image/);
});

test("session entries: name, else summary, else empty; folder required; times as text", () => {
  const when = new Date("2026-12-03T10:00:00.000Z");
  assert.deepEqual(
    sessionEntries([
      { sessionId: "a", name: "Named", summary: "S", modifiedTime: "2026-12-03T09:00:00.000Z", context: { cwd: "/a" } },
      { sessionId: "b", summary: "Summary", modifiedTime: when, context: { cwd: "/b" } },
      { sessionId: "c", modifiedTime: "t", context: { cwd: "/c" } },
      { sessionId: "d", name: "no folder", modifiedTime: "t" },
      { sessionId: "e", context: {} },
      null,
    ]),
    [
      { sessionId: "a", cwd: "/a", title: "Named", updatedAt: "2026-12-03T09:00:00.000Z" },
      { sessionId: "b", cwd: "/b", title: "Summary", updatedAt: "2026-12-03T10:00:00.000Z" },
      { sessionId: "c", cwd: "/c", title: "", updatedAt: "t" },
    ],
  );
  assert.deepEqual(sessionEntries(undefined), []);
});

test("a lost connection is told from an answer of the runtime", () => {
  assert.equal(isLostConnection(new Error("Connection is disposed.")), true);
  assert.equal(isLostConnection(new Error("Client not connected")), true);
  assert.equal(isLostConnection(Object.assign(new Error("read"), { code: "ECONNRESET" })), true);
  assert.equal(isLostConnection(new Error("Request session.send failed with message: Session not found: x")), false);
  assert.equal(isLostConnection(new Error("Plugin admission was canceled")), false);
  assert.equal(isLostConnection(undefined), false);
});

test("an RPC answer is never a lost connection, whatever its words; vscode-jsonrpc's own losses are", () => {
  // an answer of the runtime: a proxy's reset behind it, MCP's own words (final review, 2026-12-04)
  assert.equal(isLostConnection(new ResponseError(-32603, "Request session.model.list failed with message: socket hang up")), false);
  assert.equal(isLostConnection(new ResponseError(-32603, "Request session.mcp.reload failed with message: Connection closed")), false);
  assert.equal(isLostConnection(Object.assign(new Error("read ECONNRESET"), { code: -32603 })), false); // the fake SDK's shape
  // the connection itself is gone
  assert.equal(isLostConnection(new ResponseError(ErrorCodes.PendingResponseRejected, "Pending response rejected since connection got disposed")), true);
  assert.equal(isLostConnection(new ResponseError(ErrorCodes.MessageWriteError, "write")), true);
  assert.equal(isLostConnection(new ConnectionError(ConnectionErrors.Closed, "Connection is closed.")), true);
  assert.equal(isLostConnection(new ConnectionError(ConnectionErrors.Disposed, "Connection is disposed.")), true);
  assert.equal(isLostConnection(new ConnectionError(ConnectionErrors.AlreadyListening, "Connection is already listening")), false);
});

test("a call the runtime does not have is told from one that failed", () => {
  assert.equal(isUnknownMethod(Object.assign(new Error("x"), { code: -32601 })), true);
  assert.equal(isUnknownMethod(new Error("Unhandled method session.model.list")), true);
  assert.equal(isUnknownMethod(new Error("Request session.model.list failed with message: offline")), false);
  assert.equal(isUnknownMethod(undefined), false);
});
