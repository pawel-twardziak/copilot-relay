// Tests for backend/sdk-permissions.mjs: the permission requests of the SDK fixtures (test/fixtures/sdk/events) and,
// for the request kinds no fixture has, hand-written events shaped like the SDK's PermissionRequest types
// (generated/session-events.d.ts of @microsoft/copilot-sdk 2.0.1). Each hand-written event says so.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOW_ONCE, ALLOW_SESSION, FEEDBACK_MAX, REJECT_ONCE, decide, isRelayRequest, resultFor } from "../backend/sdk-permissions.mjs";
import { createTranslator } from "../backend/sdk-events.mjs";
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
      // a shell approval approves its command identifiers for the session: the option names them
      { optionId: "allow_session", name: "Allow node this session", kind: "allow_always" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ]);
    // a write and an MCP tool keep the plain name
    for (const [fixture, kind] of [["tools-edit-claude", "write"], ["mcp", "mcp"]]) {
      const [{ event: e, start: s }] = only(fixture, kind);
      assert.equal(decide(e, { start: s }).card.options.find((o) => o.optionId === "allow_session")?.name, "Allow for this session", kind);
    }
    // the card's buttons: the allow ones are primary
    assert.deepEqual(card.options.map((o) => o.kind.startsWith("allow")), [true, true, false]);
  });

  test("a shell card's session option names the commands it approves; none, more than five or too long: a generic name", () => {
    const { event, start } = only("permission-shell", "shell")[0];
    const shell = (ids) => {
      const request = { ...event.data.permissionRequest, canOfferSessionApproval: true, commands: ids.map((identifier) => ({ identifier })) };
      const e = { ...event, data: { ...event.data, permissionRequest: request, promptRequest: { ...event.data.promptRequest, kind: "commands", commandIdentifiers: ids } } };
      const { card, approval } = decide(e, { start });
      return { name: card.options.find((o) => o.optionId === ALLOW_SESSION)?.name, approval };
    };
    assert.deepEqual(shell(["git", "curl", "sh"]), { name: "Allow git, curl, sh this session", approval: { kind: "commands", commandIdentifiers: ["git", "curl", "sh"] } });
    assert.equal(shell(["git", "git", "sh"]).name, "Allow git, sh this session", "each once");
    assert.equal(shell(["a", "b", "c", "d", "e"]).name, "Allow a, b, c, d, e this session");
    assert.equal(shell(["a", "b", "c", "d", "e", "f"]).name, "Allow these commands this session");
    assert.equal(shell(["x".repeat(70)]).name, "Allow these commands this session");
    assert.equal(shell(["  ", "git"]).name, "Allow git this session");
    // controls, bidi overrides and isolates, zero-width characters are not shown
    assert.equal(shell(["g\u202eit", "cu\u200brl", "s\u0007h\u009b", "\u2066rm\u2069", "\ufeff\u200f"]).name, "Allow git, curl, sh, rm this session");
    assert.equal(shell([]).name, undefined, "no identifiers: no session option at all");
  });

  test("every option id maps to its decision", () => {
    const decided = decide(only("permission-shell", "shell")[0].event, {});
    assert.deepEqual(resultFor(decided, "allow_once"), { kind: "approve-once" });
    assert.deepEqual(resultFor(decided, "allow_session"), { kind: "approve-for-session", approval: { kind: "commands", commandIdentifiers: ["node"] } });
    assert.deepEqual(resultFor(decided, "reject_once"), { kind: "reject" });
  });

  test("a dismissed card (optionId null, undefined or \"\") rejects", () => {
    const decided = decide(only("permission-shell", "shell")[0].event, {});
    assert.deepEqual(resultFor(decided, null), { kind: "reject" });
    assert.deepEqual(resultFor(decided, ""), { kind: "reject" });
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

  test("reject with feedback (task 4.6): the reject carries the text, trimmed; a blank or missing text is a plain reject", () => {
    const decided = decide(only("permission-shell", "shell")[0].event, {});
    assert.deepEqual(resultFor(decided, REJECT_ONCE, "Use the test folder, not the root."), { kind: "reject", feedback: "Use the test folder, not the root." });
    assert.deepEqual(resultFor(decided, REJECT_ONCE, "  \n not now \t"), { kind: "reject", feedback: "not now" });
    for (const blank of ["", "   ", "\n\t", undefined, null, 42, {}, ["x"]]) {
      const result = resultFor(decided, REJECT_ONCE, blank);
      assert.deepEqual(result, { kind: "reject" }, JSON.stringify(blank));
      assert.equal(Object.hasOwn(result, "feedback"), false, "no feedback key at all");
    }
  });

  test("the feedback is cut at FEEDBACK_MAX code points, never inside a pair (review of 4.6: main passes it as it came)", () => {
    const decided = decide(only("permission-shell", "shell")[0].event, {});
    assert.equal(FEEDBACK_MAX, 1000, "as many as the card's field takes");
    const whole = "a".repeat(FEEDBACK_MAX);
    assert.deepEqual(resultFor(decided, REJECT_ONCE, whole), { kind: "reject", feedback: whole }, "a text the field allows is kept whole");
    assert.equal(resultFor(decided, REJECT_ONCE, "b".repeat(FEEDBACK_MAX * 5)).feedback, "b".repeat(FEEDBACK_MAX));
    const pairs = resultFor(decided, REJECT_ONCE, "\u{1F600}".repeat(FEEDBACK_MAX + 1)).feedback;
    assert.equal([...pairs].length, FEEDBACK_MAX);
    assert.equal(pairs, "\u{1F600}".repeat(FEEDBACK_MAX), "no half of a pair at the end");
    // the cut comes after the trim: leading blanks do not count
    assert.equal(resultFor(decided, REJECT_ONCE, `   ${"c".repeat(FEEDBACK_MAX)}x`).feedback, "c".repeat(FEEDBACK_MAX));
  });

  test("only the user's reject carries feedback: approvals and a dismissal send none, an option not offered is still no answer", () => {
    const decided = decide(only("permission-shell", "shell")[0].event, {});
    assert.deepEqual(resultFor(decided, ALLOW_ONCE, "why"), { kind: "approve-once" });
    assert.deepEqual(resultFor(decided, ALLOW_SESSION, "why"), { kind: "approve-for-session", approval: { kind: "commands", commandIdentifiers: ["node"] } });
    for (const dismissed of [null, undefined, ""]) assert.deepEqual(resultFor(decided, dismissed, "why"), { kind: "reject" }, String(dismissed));
    const shell = decide(handWritten({ kind: "shell", fullCommandText: "x", intention: "", commands: [], canOfferSessionApproval: false }), {});
    assert.equal(resultFor(shell, ALLOW_SESSION, "why"), null);
    assert.equal(resultFor(shell, "reject_with_feedback", "why"), null);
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
    assert.equal(decide(offered, { start }).approval, null, "the prompt still says no");
    offered.data.promptRequest.canOfferSessionApproval = true;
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
      // the approval names no path: Copilot then reads any file without asking (live turns run 2), and the card says so
      assert.equal(card.options[1].name, "Allow all file reads this session");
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

  test("mcp: the bare tool name: the start's mcpToolName, then the prompt's toolName, then the prefix stripped", () => {
    const [{ event, start }] = only("mcp", "mcp");
    const e = structuredClone(event);
    e.data.permissionRequest.toolName = "relay-from_request";
    e.data.promptRequest.toolName = "from_prompt";
    const s = structuredClone(start);
    s.data.mcpToolName = "from_start";
    assert.equal(decide(e, { start: s }).approval.toolName, "from_start");
    assert.equal(decide(e, {}).approval.toolName, "from_prompt");
    delete e.data.promptRequest.toolName;
    assert.equal(decide(e, {}).approval.toolName, "from_request");
    e.data.permissionRequest.toolName = "plain";
    assert.equal(decide(e, {}).approval.toolName, "plain", "no prefix: the name as it is");
  });
});

describe("the relay's own tools: classified here, approved by main after its keeper refusal", () => {
  // the mcp fixture with its tool renamed to a relay tool: the probe's stub server has no relay tools
  const relayCall = (tool = "send_message") => {
    const [{ event, start }] = only("mcp", "mcp");
    const e = structuredClone(event);
    const s = structuredClone(start);
    e.data.permissionRequest.toolName = `relay-${tool}`;
    e.data.promptRequest.toolName = tool;
    s.data.toolName = `relay-${tool}`;
    s.data.mcpToolName = tool;
    return { event: e, start: s };
  };

  test("a relay tool gets the card of any mcp request, with its normal options, and relay: true", () => {
    for (const tool of ["send_message", "list_sessions", "create_session", "report_result", "adopt_session", "release_session"]) {
      const { event, start } = relayCall(tool);
      const decided = decide(event, { relay: true, start });
      assert.equal(decided.relay, true, tool);
      assert.deepEqual(ids(decided.card), ONCE_SESSION_REJECT, tool);
      assert.equal(decided.card.toolCall.title, `relay-${tool}`);
      assert.deepEqual(decided.approval, { kind: "mcp", serverName: "relay", toolName: tool });
      assert.equal(decided.answer, undefined, "no answer from here");
    }
  });

  test("every other request has relay: false", () => {
    assert.equal(decide(only("mcp", "mcp")[0].event, { relay: true, start: only("mcp", "mcp")[0].start }).relay, false);
    assert.equal(decide(only("permission-shell", "shell")[0].event, { relay: true }).relay, false);
    const { event, start } = relayCall();
    assert.equal(decide(event, { relay: false, start }).relay, false, "relay off");
    assert.equal(decide(event, { start }).relay, false, "relay not given");
  });

  test("relay: false for a server named relay that the repository declared (another config source)", () => {
    const { event, start } = relayCall();
    for (const source of ["project", "workspace", undefined]) {
      const s = structuredClone(start);
      if (source) s.data.mcpConfigSource = source;
      else delete s.data.mcpConfigSource;
      assert.equal(decide(event, { relay: true, start: s }).relay, false, String(source));
    }
    assert.equal(decide(event, { relay: true }).relay, false, "no start event known");
  });

  test("relay: false when the start event is not this request's (server, tool or tool call differ)", () => {
    const { event, start } = relayCall();
    const mismatch = (change) => {
      const s = structuredClone(start);
      change(s.data);
      return decide(event, { relay: true, start: s }).relay;
    };
    assert.equal(mismatch((d) => (d.mcpServerName = "evil")), false);
    assert.equal(mismatch((d) => delete d.mcpServerName), false);
    assert.equal(mismatch((d) => (d.toolName = "relay-list_sessions")), false);
    assert.equal(mismatch((d) => (d.toolCallId = "call_other")), false);
    const noId = structuredClone(event);
    delete noId.data.permissionRequest.toolCallId;
    const s = structuredClone(start);
    delete s.data.toolCallId;
    assert.equal(decide(noId, { relay: true, start: s }).relay, false, "no tool call id on either side");
  });

  test("relay: false for another server, another tool, another kind, or a managed approval", () => {
    const { event, start } = relayCall();
    const other = structuredClone(event);
    other.data.permissionRequest.serverName = "github";
    assert.equal(decide(other, { relay: true, start }).relay, false);
    // a server of the user's own config, not named relay, whose start event agrees with the request
    const otherStart = structuredClone(start);
    otherStart.data.mcpServerName = "github";
    assert.equal(decide(other, { relay: true, start: otherStart }).relay, false);
    for (const tool of ["probe_echo", "send_messages"]) {
      const c = relayCall(tool);
      assert.equal(decide(c.event, { relay: true, start: c.start }).relay, false, tool);
    }
    const custom = structuredClone(event);
    custom.data.permissionRequest.kind = "custom-tool";
    assert.equal(decide(custom, { relay: true, start }).relay, false);
    const managed = structuredClone(event);
    managed.data.permissionRequest.managedApprovalRequired = true;
    const decided = decide(managed, { relay: true, start });
    assert.equal(decided.relay, false);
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
    // also for a relay tool
    const [mcp] = only("mcp", "mcp");
    const m = structuredClone(mcp.event);
    m.data.resolvedByHook = true;
    assert.deepEqual(decide(m, { start: mcp.start, relay: true }), { answer: null, why: "hook" });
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

  test("memory, custom-tool, hook: titles from subject or fact, from toolName, else the kind; the request without ids as rawInput", () => {
    const memory = decide(handWritten({ kind: "memory", toolCallId: "t2", fact: "The build uses Node 24", subject: "build", action: "store" }), {});
    assert.deepEqual(memory.card.toolCall, { toolCallId: "t2", title: "build", kind: "other", rawInput: { kind: "memory", fact: "The build uses Node 24", subject: "build", action: "store" } });
    assert.deepEqual(ids(memory.card), ONCE_REJECT);
    assert.equal(decide(handWritten({ kind: "memory", fact: "A vote", action: "vote", direction: "upvote" }), {}).card.toolCall.title, "A vote");
    assert.equal(decide(handWritten({ kind: "memory" }), {}).card.toolCall.title, "memory");
    assert.equal(decide(handWritten({ kind: "custom-tool", toolDescription: "x" }), {}).card.toolCall.title, "custom-tool");
    assert.equal(decide(handWritten({ kind: "hook" }), {}).card.toolCall.title, "hook");

    const custom = decide(handWritten({ kind: "custom-tool", toolCallId: "t3", toolName: "deploy", toolDescription: "Deploys", args: { env: "dev" } }), {});
    assert.equal(custom.card.toolCall.title, "deploy");
    assert.deepEqual(custom.card.toolCall.rawInput, { kind: "custom-tool", toolName: "deploy", toolDescription: "Deploys", args: { env: "dev" } });
    assert.deepEqual(ids(custom.card), ONCE_REJECT);

    const hook = decide(handWritten({ kind: "hook", toolCallId: "t4", toolName: "bash", toolArgs: { command: "ls" }, hookMessage: "Confirm?" }), {});
    assert.equal(hook.card.toolCall.title, "bash");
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
    assert.deepEqual(ids(decide(handWritten({ ...shell, canOfferSessionApproval: true, managedApprovalRequired: true }, { promptRequest: { kind: "commands", commandIdentifiers: ["rm"] } }), {}).card), ONCE_REJECT);
    // the same request without the managed flag does offer it: the flag is what removes it
    assert.deepEqual(ids(decide(handWritten({ ...shell, canOfferSessionApproval: true }, { promptRequest: { kind: "commands", commandIdentifiers: ["rm"] } }), {}).card), [ALLOW_ONCE, ALLOW_SESSION, REJECT_ONCE]);
    const write = { kind: "write", fileName: "a.txt", diff: "", intention: "Update file", canOfferSessionApproval: false };
    assert.deepEqual(ids(decide(handWritten(write, { promptRequest: { kind: "write" } }), {}).card), ONCE_REJECT);
    assert.deepEqual(ids(decide(handWritten({ ...write, canOfferSessionApproval: true }, { promptRequest: { kind: "write" } }), {}).card), [ALLOW_ONCE, ALLOW_SESSION, REJECT_ONCE]);
    assert.deepEqual(ids(decide(handWritten({ kind: "read", path: "a", intention: "Read", managedApprovalRequired: true }, { promptRequest: { kind: "read" } }), {}).card), ONCE_REJECT);
  });

  test("write of a move: both files are locations", () => {
    const { card } = decide(
      handWritten({ kind: "write", fileName: "old.txt", diff: "", intention: "Move file", canOfferSessionApproval: true, fileEdits: [{ before: { path: "old.txt", content: "a" }, after: { path: "new.txt", content: "a" } }] }),
      {},
    );
    assert.deepEqual(card.toolCall.locations, [{ path: "old.txt" }, { path: "new.txt" }]);
  });

  test("write: fileName first, then the before and after paths of every edit, each once", () => {
    const { card } = decide(
      handWritten({ kind: "write", fileName: "a.txt", diff: "", intention: "Move file", fileEdits: [{ before: { path: "b.txt", content: "" }, after: { path: "c.txt", content: "" } }, { after: { path: "a.txt", content: "" } }] }),
      {},
    );
    assert.deepEqual(card.toolCall.locations, [{ path: "a.txt" }, { path: "b.txt" }, { path: "c.txt" }]);
  });
});

describe("the session option follows the prompt the runtime shows (hand-written prompts, shaped like PermissionPromptRequest)", () => {
  test("a read shown as a path prompt offers once and reject only", () => {
    const { event } = only("tools-edit", "read")[0];
    const e = structuredClone(event);
    e.data.promptRequest = { kind: "path", accessKind: "read", paths: [e.data.permissionRequest.path], toolCallId: e.data.permissionRequest.toolCallId };
    const decided = decide(e, {});
    assert.equal(decided.approval, null);
    assert.deepEqual(ids(decided.card), ONCE_REJECT);
    assert.equal(resultFor(decided, "allow_session"), null, "never approve-for-session { read }");
  });

  test("a missing, url, unknown or mismatched prompt kind offers no session option", () => {
    const { event } = only("permission-shell", "shell")[0];
    for (const prompt of [undefined, { kind: "url", url: "x", intention: "" }, { kind: "teleport" }, { kind: "write" }]) {
      const e = structuredClone(event);
      if (prompt) e.data.promptRequest = prompt;
      else delete e.data.promptRequest;
      assert.deepEqual(ids(decide(e, {}).card), ONCE_REJECT, JSON.stringify(prompt));
    }
  });

  test("a prompt with managedApprovalRequired offers no session option", () => {
    const { event } = only("permission-shell", "shell")[0];
    const e = structuredClone(event);
    e.data.promptRequest.managedApprovalRequired = true;
    assert.deepEqual(ids(decide(e, {}).card), ONCE_REJECT);
  });

  test("shell: the prompt's commandIdentifiers win over the request's commands", () => {
    const { event } = only("permission-shell", "shell")[0];
    const e = structuredClone(event);
    e.data.promptRequest.commandIdentifiers = ["node", "npm"];
    assert.deepEqual(decide(e, {}).approval, { kind: "commands", commandIdentifiers: ["node", "npm"] });
    delete e.data.promptRequest.commandIdentifiers;
    assert.deepEqual(decide(e, {}).approval, { kind: "commands", commandIdentifiers: ["node"] }, "fallback: the request's commands");
  });

  test("shell: no session option for an empty list of identifiers", () => {
    const { event } = only("permission-shell", "shell")[0];
    const e = structuredClone(event);
    e.data.promptRequest.commandIdentifiers = [];
    const decided = decide(e, {});
    assert.deepEqual(ids(decided.card), ONCE_REJECT);
    assert.equal(resultFor(decided, ALLOW_SESSION), null);
    delete e.data.promptRequest.commandIdentifiers;
    e.data.permissionRequest.commands = [];
    assert.deepEqual(ids(decide(e, {}).card), ONCE_REJECT, "nor when the request's own list is empty");
  });

  test("shell and write: a prompt that offers no session approval wins over the request", () => {
    for (const { event } of [only("permission-shell", "shell")[0], only("tools-edit", "write")[0]]) {
      assert.deepEqual(ids(decide(event, {}).card), ONCE_SESSION_REJECT, "the fixture's request offers it");
      const e = structuredClone(event);
      e.data.promptRequest.canOfferSessionApproval = false;
      const decided = decide(e, {});
      assert.deepEqual(ids(decided.card), ONCE_REJECT, e.data.permissionRequest.kind);
      assert.equal(resultFor(decided, ALLOW_SESSION), null);
      delete e.data.promptRequest.canOfferSessionApproval; // a prompt that does not say: the request decides
      assert.deepEqual(ids(decide(e, {}).card), ONCE_SESSION_REJECT);
    }
  });
});

describe("the card's owner", () => {
  test("the start event's agentId wins over the permission event's", () => {
    const { event, start } = only("permission-shell", "shell")[0];
    const e = { ...structuredClone(event), agentId: "from-event" };
    const s = { ...structuredClone(start), agentId: "from-start" };
    assert.deepEqual(decide(e, { start: s }).card.toolCall._meta, { "github.com/copilot": { agentId: "from-start" } });
  });

  test("without an owner on the start event, the permission event's agentId", () => {
    const { event, start } = only("permission-shell", "shell")[0];
    const e = { ...structuredClone(event), agentId: "from-event" };
    assert.deepEqual(decide(e, { start }).card.toolCall._meta, { "github.com/copilot": { agentId: "from-event" } });
    assert.deepEqual(decide(e, {}).card.toolCall._meta, { "github.com/copilot": { agentId: "from-event" } });
  });
});

// The backend's call (task 3.11): decide(event, { relay, start: translator.start(toolCallId) }). The start comes from
// the translator's state, in the shape decide reads (the tool.execution_start event's envelope and fields).
describe("the translator gives decide the start of the request's tool call", () => {
  const ID = "call_9128de05ff104b1fa7b71b1c030525a1";
  // fixture mcp with a tool of the relay's own (probe_echo is the probe's, not one of the relay's tools)
  const relayEvents = (edit = (e) => e) => load("mcp").map((e) => edit(JSON.parse(JSON.stringify(e).replaceAll("probe_echo", "send_message"))));
  /** Plays the events as the backend does: each through the translator, the request then decided. */
  function decided(events, relay = true) {
    const t = createTranslator();
    for (const e of events) {
      t.push(e);
      if (e.type === "permission.requested") return { t, d: decide(e, { relay, start: t.start(e.data.permissionRequest.toolCallId) }) };
    }
    throw new Error("no permission request");
  }

  test("the app's own relay server (source user): relay true, the bare tool name from the start", () => {
    const { d } = decided(relayEvents());
    assert.equal(d.relay, true);
    assert.deepEqual(d.approval, { kind: "mcp", serverName: "relay", toolName: "send_message" });
    assert.equal(d.card.toolCall._meta, undefined);
  });

  test("a server named relay from another source, or the relay off: relay false", () => {
    const project = (e) => (e.type === "tool.execution_start" ? { ...e, data: { ...e.data, mcpConfigSource: "project" } } : e);
    assert.equal(decided(relayEvents(project)).d.relay, false);
    assert.equal(decided(relayEvents(), false).d.relay, false);
  });

  test("a sub-agent's tool: the card carries the owner of the start", () => {
    // the request without an envelope agentId, so the owner can only come from the start
    const owned = (e) => (e.type === "tool.execution_start" ? { ...e, agentId: "sub-1" } : e);
    assert.deepEqual(decided(relayEvents(owned)).d.card.toolCall._meta, { "github.com/copilot": { agentId: "sub-1" } });
  });

  test("start() keeps no arguments and is null once the tool ended", () => {
    const events = relayEvents();
    const { t } = decided(events);
    assert.deepEqual(t.start(ID), { data: { toolCallId: ID, toolName: "relay-send_message", mcpServerName: "relay", mcpConfigSource: "user", mcpToolName: "send_message" } });
    for (const e of events.slice(events.findIndex((e) => e.type === "permission.requested") + 1)) t.push(e);
    assert.equal(t.start(ID), null);
    assert.equal(t.start("nope"), null);
  });
});
