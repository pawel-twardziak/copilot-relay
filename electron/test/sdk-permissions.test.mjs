// Tests for backend/sdk-permissions.mjs: the permission requests of the SDK fixtures (test/fixtures/sdk/events) and,
// for the request kinds no fixture has, hand-written events shaped like the SDK's PermissionRequest types
// (generated/session-events.d.ts of @microsoft/copilot-sdk 2.0.1). Each hand-written event says so.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOW_ONCE, ALLOW_SESSION, REJECT_ONCE, decide, isRelayRequest, resultFor } from "../backend/sdk-permissions.mjs";
import { editPaths } from "../repo-track.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const load = (name) =>
  fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

/** Every permission request of a fixture with the context the backend would give it: its tool call's start event. */
function requests(name) {
  const events = load(name);
  const starts = new Map(events.filter((e) => e.type === "tool.execution_start").map((e) => [e.data.toolCallId, e]));
  return events.filter((e) => e.type === "permission.requested").map((event) => ({ event, start: starts.get(event.data.permissionRequest.toolCallId) }));
}
const only = (name, kind) => requests(name).filter((r) => r.event.data.permissionRequest.kind === kind);
const ids = (card) => card.options.map((o) => o.optionId);
const ONCE_SESSION_REJECT = [ALLOW_ONCE, ALLOW_SESSION, REJECT_ONCE];
const ONCE_REJECT = [ALLOW_ONCE, REJECT_ONCE];

/** A hand-written permission.requested envelope (no fixture has this kind). */
const handWritten = (permissionRequest, extra = {}) => ({
  type: "permission.requested",
  id: "00000000-0000-4000-8000-000000000001",
  timestamp: "2026-12-03T00:00:00.000Z",
  parentId: null,
  data: { requestId: "req-hand", permissionRequest, ...extra },
});

describe("the card's options and their decisions", () => {
  test("ids, names and kinds the window's card reads (optionId, name, kind)", () => {
    const { event, start } = only("permission-shell", "shell")[0];
    const { card } = decide(event, { start });
    assert.deepEqual(card.options, [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_session", name: "Allow for this session", kind: "allow_always" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ]);
    // the card's buttons: the allow ones are primary
    assert.deepEqual(card.options.map((o) => o.kind.startsWith("allow")), [true, true, false]);
  });

  test("every option id maps to its decision", () => {
    const decided = decide(only("permission-shell", "shell")[0].event, {});
    assert.deepEqual(resultFor(decided, "allow_once"), { kind: "approve-once" });
    assert.deepEqual(resultFor(decided, "allow_session"), { kind: "approve-for-session", approval: { kind: "commands", commandIdentifiers: ["node"] } });
    assert.deepEqual(resultFor(decided, "reject_once"), { kind: "reject" });
  });

  test("a dismissed card (optionId null or undefined) rejects", () => {
    const decided = decide(only("permission-shell", "shell")[0].event, {});
    assert.deepEqual(resultFor(decided, null), { kind: "reject" });
    assert.deepEqual(resultFor(decided, undefined), { kind: "reject" });
    assert.deepEqual(resultFor(undefined, null), { kind: "reject" });
  });

  test("an option the card did not offer, or an unknown id, is no answer (null), never a throw", () => {
    const shell = decide(handWritten({ kind: "shell", fullCommandText: "x", intention: "", commands: [], canOfferSessionApproval: false }), {});
    assert.deepEqual(ids(shell.card), ONCE_REJECT);
    assert.equal(resultFor(shell, "allow_session"), null);
    assert.equal(resultFor(shell, "allow_always"), null);
    assert.equal(resultFor(shell, "cancelled"), null);
    assert.equal(resultFor(null, "allow_session"), null);
    assert.equal(resultFor({}, 42), null);
  });
});

describe("request kinds from the fixtures", () => {
  test("shell (permission-shell, permission-pending, permission-abort, steering-immediate, compaction-history)", () => {
    const all = ["permission-shell", "permission-pending", "permission-abort", "steering-immediate", "compaction-history"].flatMap((n) => only(n, "shell"));
    assert.equal(all.length, 7);
    for (const { event, start } of all) {
      const r = event.data.permissionRequest;
      const { card, approval } = decide(event, { start, relay: true });
      assert.equal(card.reqId, event.data.requestId);
      assert.deepEqual(card.toolCall, {
        toolCallId: r.toolCallId,
        title: r.fullCommandText.split("\n")[0],
        kind: "execute",
        rawInput: { command: r.fullCommandText, intention: r.intention },
      });
      assert.deepEqual(ids(card), ONCE_SESSION_REJECT);
      assert.deepEqual(approval, { kind: "commands", commandIdentifiers: ["node"] });
    }
    const { card } = decide(only("permission-shell", "shell")[0].event, {});
    assert.equal(card.toolCall.title, "node --version");
    assert.equal(card.toolCall.rawInput.intention, "Run node --version and return its output");
  });

  test("shell: the session option follows canOfferSessionApproval; it approves every command of the line", () => {
    // subagents: a pipeline of two commands that Copilot does not offer for the session
    const { event, start } = only("subagents", "shell")[0];
    assert.equal(event.data.permissionRequest.canOfferSessionApproval, false);
    const decided = decide(event, { start });
    assert.equal(decided.approval, null);
    assert.deepEqual(ids(decided.card), ONCE_REJECT);
    const offered = structuredClone(event);
    offered.data.permissionRequest.canOfferSessionApproval = true;
    assert.deepEqual(decide(offered, { start }).approval, { kind: "commands", commandIdentifiers: ["Get-ChildItem", "Measure-Object"] });
    const del = only("tools-edit-claude", "shell").find((r) => r.event.data.permissionRequest.intention === "Delete new.txt");
    // tools-edit-claude: Copilot offers no session approval for deleting a file with Remove-Item
    assert.equal(del.event.data.permissionRequest.canOfferSessionApproval, false);
    assert.deepEqual(ids(decide(del.event, { start: del.start }).card), ONCE_REJECT);
  });

  test("a sub-agent's request: the card's owner is its tool call's owner (subagents)", () => {
    const { event, start } = only("subagents", "shell")[0];
    assert.ok(start.agentId, "the fixture's tool call belongs to a sub-agent");
    const { card } = decide(event, { start });
    assert.deepEqual(card.toolCall._meta, { "github.com/copilot": { agentId: start.agentId } });
    // a root tool call has no owner
    assert.equal(decide(only("permission-shell", "shell")[0].event, {}).card.toolCall._meta, undefined);
  });

  test("write: create, update and delete (tools-edit), the diff without Copilot's marker lines", () => {
    const writes = only("tools-edit", "write");
    assert.deepEqual(writes.map((w) => w.event.data.permissionRequest.intention), ["Create file", "Update file", "Delete file"]);
    for (const { event, start } of writes) {
      const r = event.data.permissionRequest;
      const { card, approval } = decide(event, { start });
      assert.equal(card.toolCall.title, r.intention);
      assert.equal(card.toolCall.kind, "edit");
      assert.deepEqual(card.toolCall.locations, [{ path: r.fileName }]);
      assert.equal(card.toolCall.rawInput.fileName, r.fileName);
      assert.doesNotMatch(card.toolCall.rawInput.diff, /^copilot:/m);
      assert.deepEqual(Object.keys(card.toolCall.rawInput), ["fileName", "diff"]);
      assert.deepEqual(ids(card), ONCE_SESSION_REJECT);
      assert.deepEqual(approval, { kind: "write" });
      // the changes tracker takes its starting point from the card's kind and locations
      assert.deepEqual(editPaths(card.toolCall), [r.fileName]);
    }
    const created = decide(writes[0].event, {}).card.toolCall.rawInput.diff;
    assert.match(created, /^\+hello$/m);
    assert.match(writes[0].event.data.permissionRequest.diff, /^copilot:whole-file-v1$/m, "the fixture has the marker");
    const updated = decide(writes[1].event, {}).card.toolCall.rawInput.diff;
    assert.match(updated, /^-the old value$/m);
    assert.match(updated, /^\+the new value$/m);
  });

  test("write by a Claude model (tools-edit-claude): Create file, Edit file", () => {
    const writes = only("tools-edit-claude", "write");
    assert.deepEqual(writes.map((w) => decide(w.event, {}).card.toolCall.title), ["Create file", "Edit file"]);
  });

  test("read: a file and a folder (tools-edit, tools-edit-claude)", () => {
    const reads = [...only("tools-edit", "read"), ...only("tools-edit-claude", "read")];
    assert.equal(reads.length, 4);
    for (const { event, start } of reads) {
      const r = event.data.permissionRequest;
      const { card, approval } = decide(event, { start });
      assert.deepEqual(card.toolCall, { toolCallId: r.toolCallId, title: r.intention, kind: "read", locations: [{ path: r.path }], rawInput: { path: r.path } });
      assert.deepEqual(ids(card), ONCE_SESSION_REJECT);
      assert.deepEqual(approval, { kind: "read" });
    }
  });

  test("mcp (mcp): a tool of a server named relay that is not a relay tool gets a card", () => {
    const [{ event, start }] = only("mcp", "mcp");
    const { card, approval } = decide(event, { start, relay: true });
    assert.deepEqual(card.toolCall, { toolCallId: event.data.permissionRequest.toolCallId, title: "relay-probe_echo", kind: "other", rawInput: { text: "ping-123" } });
    assert.deepEqual(ids(card), ONCE_SESSION_REJECT);
    // the approval names the tool's bare name, not the <server>-<tool> of the request
    assert.deepEqual(approval, { kind: "mcp", serverName: "relay", toolName: "probe_echo" });
    assert.deepEqual(resultFor({ approval }, "allow_session"), { kind: "approve-for-session", approval });
  });

  test("mcp: the bare tool name without a start event comes from the prompt request, else from the prefix", () => {
    const [{ event }] = only("mcp", "mcp");
    assert.equal(decide(event, {}).approval.toolName, "probe_echo");
    const bare = structuredClone(event);
    delete bare.data.promptRequest;
    assert.equal(decide(bare, {}).approval.toolName, "probe_echo");
  });
});

describe("the relay's own tools", () => {
  // the mcp fixture with its tool renamed to a relay tool: the probe's stub server has no relay tools
  const relayCall = (tool = "send_message") => {
    const [{ event, start }] = only("mcp", "mcp");
    const e = structuredClone(event);
    const s = structuredClone(start);
    e.data.permissionRequest.toolName = `relay-${tool}`;
    s.data.toolName = `relay-${tool}`;
    s.data.mcpToolName = tool;
    return { event: e, start: s };
  };

  test("approved once without a card: relay on, kind mcp, server relay, a relay tool, source user", () => {
    for (const tool of ["send_message", "list_sessions", "create_session", "report_result", "adopt_session", "release_session"]) {
      const { event, start } = relayCall(tool);
      assert.deepEqual(decide(event, { relay: true, start }), { answer: { kind: "approve-once" }, why: "relay" }, tool);
    }
  });

  test("a card when the relay is off", () => {
    const { event, start } = relayCall();
    assert.ok(decide(event, { relay: false, start }).card);
    assert.ok(decide(event, { start }).card);
  });

  test("a card for a server named relay that the repository declared (another config source)", () => {
    const { event, start } = relayCall();
    for (const source of ["project", "workspace", undefined]) {
      const s = structuredClone(start);
      if (source) s.data.mcpConfigSource = source;
      else delete s.data.mcpConfigSource;
      assert.ok(decide(event, { relay: true, start: s }).card, String(source));
    }
    // and when the backend does not know the tool call at all
    assert.ok(decide(event, { relay: true }).card);
  });

  test("a card for another server, another tool, another kind, or a managed approval", () => {
    const { event, start } = relayCall();
    const other = structuredClone(event);
    other.data.permissionRequest.serverName = "github";
    assert.ok(decide(other, { relay: true, start }).card);
    assert.ok(decide(relayCall("probe_echo").event, { relay: true, start }).card);
    assert.ok(decide(relayCall("send_messages").event, { relay: true, start }).card);
    const custom = structuredClone(event);
    custom.data.permissionRequest.kind = "custom-tool";
    assert.ok(decide(custom, { relay: true, start }).card);
    const managed = structuredClone(event);
    managed.data.permissionRequest.managedApprovalRequired = true;
    const decided = decide(managed, { relay: true, start });
    assert.ok(decided.card);
    assert.deepEqual(ids(decided.card), ONCE_REJECT, "a managed approval offers no session option");
  });

  test("isRelayRequest needs every part", () => {
    const { event, start } = relayCall();
    assert.equal(isRelayRequest(event.data.permissionRequest, start), true);
    assert.equal(isRelayRequest(undefined, start), false);
    assert.equal(isRelayRequest(event.data.permissionRequest, undefined), false);
  });
});

describe("resolvedByHook", () => {
  test("nothing to send and no card, before the relay rule", () => {
    const { event, start } = only("permission-shell", "shell")[0];
    const e = structuredClone(event);
    e.data.resolvedByHook = true;
    assert.deepEqual(decide(e, { start, relay: true }), { answer: null, why: "hook" });
  });
});

describe("request kinds no fixture has (hand-written, shaped like the SDK's types)", () => {
  test("url: title from the intention, else the URL; kind fetch; no session option", () => {
    const { card, approval } = decide(handWritten({ kind: "url", toolCallId: "t1", intention: "Fetch the docs", url: "https://example.com/a" }), {});
    assert.deepEqual(card.toolCall, { toolCallId: "t1", title: "Fetch the docs", kind: "fetch", rawInput: { url: "https://example.com/a" } });
    assert.deepEqual(ids(card), ONCE_REJECT);
    assert.equal(approval, null);
    assert.equal(decide(handWritten({ kind: "url", url: "https://example.com/b" }), {}).card.toolCall.title, "https://example.com/b");
  });

  test("memory, custom-tool, hook: title from the intention, else the kind; the request without ids as rawInput", () => {
    const memory = decide(handWritten({ kind: "memory", toolCallId: "t2", fact: "The build uses Node 24", subject: "build", action: "store" }), {});
    assert.deepEqual(memory.card.toolCall, { toolCallId: "t2", title: "memory", kind: "other", rawInput: { kind: "memory", fact: "The build uses Node 24", subject: "build", action: "store" } });
    assert.deepEqual(ids(memory.card), ONCE_REJECT);

    const custom = decide(handWritten({ kind: "custom-tool", toolCallId: "t3", toolName: "deploy", toolDescription: "Deploys", args: { env: "dev" } }), {});
    assert.equal(custom.card.toolCall.title, "custom-tool");
    assert.deepEqual(custom.card.toolCall.rawInput, { kind: "custom-tool", toolName: "deploy", toolDescription: "Deploys", args: { env: "dev" } });
    assert.deepEqual(ids(custom.card), ONCE_REJECT);

    const hook = decide(handWritten({ kind: "hook", toolCallId: "t4", toolName: "bash", toolArgs: { command: "ls" }, hookMessage: "Confirm?" }), {});
    assert.equal(hook.card.toolCall.title, "hook");
    assert.equal(hook.card.toolCall.kind, "other");
    assert.deepEqual(hook.card.toolCall.rawInput, { kind: "hook", toolName: "bash", toolArgs: { command: "ls" }, hookMessage: "Confirm?" });
    assert.deepEqual(ids(hook.card), ONCE_REJECT);
  });

  test("extension-management, workflow, extension-permission-access, extension-env-access", () => {
    const kinds = [
      { kind: "extension-management", operation: "reload", extensionName: "x" },
      { kind: "workflow", approvalKey: "k", canPersistApproval: false, description: "d", name: "w", operation: "run", phases: [] },
      { kind: "extension-permission-access", capabilities: ["fs"], extensionName: "x" },
      { kind: "extension-env-access", environmentVariables: ["TOKEN"], extensionName: "x" },
    ];
    for (const r of kinds) {
      const { card, approval } = decide(handWritten({ ...r, toolCallId: "t5" }), {});
      assert.equal(card.toolCall.title, r.kind);
      assert.equal(card.toolCall.kind, "other");
      assert.deepEqual(card.toolCall.rawInput, r);
      assert.deepEqual(ids(card), ONCE_REJECT);
      assert.equal(approval, null);
    }
  });

  test("a kind the types do not have, and broken events, still get a card", () => {
    const odd = decide(handWritten({ kind: "teleport", intention: "Beam up", toolCallId: "t6", big: true }), {});
    assert.equal(odd.card.toolCall.title, "Beam up");
    assert.deepEqual(odd.card.toolCall.rawInput, { kind: "teleport", intention: "Beam up", big: true });
    const unserializable = decide(handWritten({ kind: "teleport", n: 1n }), {});
    assert.deepEqual(unserializable.card.toolCall.rawInput, {});
    for (const e of [null, undefined, {}, { data: null }, { data: { requestId: "r" } }, handWritten(null)]) {
      const { card } = decide(e);
      assert.equal(card.toolCall.title, "Permission request");
      assert.deepEqual(ids(card), ONCE_REJECT);
    }
  });

  test("shell and write without a session approval, and a managed approval", () => {
    const shell = { kind: "shell", toolCallId: "t7", fullCommandText: "rm -rf x\necho done", intention: "Clean", commands: [{ identifier: "rm", readOnly: false }], canOfferSessionApproval: false, warning: "Deletes files" };
    const s = decide(handWritten(shell), {});
    assert.equal(s.card.toolCall.title, "rm -rf x");
    assert.deepEqual(s.card.toolCall.rawInput, { command: "rm -rf x\necho done", intention: "Clean", warning: "Deletes files" });
    assert.deepEqual(ids(s.card), ONCE_REJECT);
    assert.deepEqual(ids(decide(handWritten({ ...shell, canOfferSessionApproval: true, managedApprovalRequired: true }), {}).card), ONCE_REJECT);
    const write = { kind: "write", fileName: "a.txt", diff: "", intention: "Update file", canOfferSessionApproval: false };
    assert.deepEqual(ids(decide(handWritten(write), {}).card), ONCE_REJECT);
    assert.deepEqual(ids(decide(handWritten({ kind: "read", path: "a", intention: "Read", managedApprovalRequired: true }), {}).card), ONCE_REJECT);
  });

  test("write of a move: both files are locations", () => {
    const { card } = decide(
      handWritten({ kind: "write", fileName: "old.txt", diff: "", intention: "Move file", canOfferSessionApproval: true, fileEdits: [{ before: { path: "old.txt", content: "a" }, after: { path: "new.txt", content: "a" } }] }),
      {},
    );
    assert.deepEqual(card.toolCall.locations, [{ path: "old.txt" }, { path: "new.txt" }]);
  });
});
