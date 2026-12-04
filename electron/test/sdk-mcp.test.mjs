// Tests for the MCP servers of a session on the SDK path (electron/backend/sdk-mcp.mjs; design section 3.7): the
// fixtures' MCP events through the translator's `mcp` signals into the state, and the rules written by hand (snapshots,
// tool counts, reconnects, the relay's line once per failure).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTranslator } from "../backend/sdk-events.mjs";
import { createMcpServers, MCP_UPDATE, NOT_STARTED, relayNotice } from "../backend/sdk-mcp.mjs";
import { SESSION_STATE } from "../session-updates.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const load = (name) => fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

/** The fixture's events as the backend sees them: the translator's `mcp` signals into the state. */
function play(events, own = "relay") {
  const t = createTranslator();
  const mcp = createMcpServers({ own });
  const updates = [];
  for (const e of events) {
    for (const s of t.push(e).signals) if (s.type === "mcp" && mcp.event(s.event)) updates.push(mcp.update());
  }
  return { mcp, updates };
}
const status = (name, s, extra = {}) => ({ type: "session.mcp_server_status_changed", data: { serverName: name, status: s, ...extra }, ephemeral: true });
const tools = (name, n) => ({ type: "session.mcp_server_tools_loaded", data: { serverName: name, toolCount: n }, ephemeral: true });
const loaded = (servers) => ({ type: "session.mcp_servers_loaded", data: { servers }, ephemeral: true });

test("the update is session state of the contract", () => {
  assert.equal(MCP_UPDATE, "mcp_servers_update");
  assert.ok(SESSION_STATE.has(MCP_UPDATE));
});

test("fixture mcp: the relay of the session options and the built-in server, connected with their tools; the relay first, as the app's own", () => {
  const { mcp, updates } = play(load("mcp"));
  assert.deepEqual(mcp.update(), {
    sessionUpdate: MCP_UPDATE,
    servers: [
      { name: "relay", status: "connected", toolCount: 1, source: "user", own: true },
      { name: "github-mcp-server", status: "connected", toolCount: 5, source: "builtin", displayName: "GitHub MCP Server" },
    ],
  });
  // pending, connected, tools of the relay; the built-in's pending, the summary (connected, its source and name),
  // tools; its own connected after the summary changes nothing
  assert.equal(updates.length, 6);
  assert.deepEqual(updates[0].servers, [{ name: "relay", status: "pending", own: true }]);
  assert.equal(mcp.ownFailure(), null);
});

test("every fixture with a load ends with its servers connected, and the summary before a later prompt changes nothing", () => {
  for (const name of ["turn", "abort", "queue", "history", "subagents"]) {
    const events = load(name);
    const { mcp, updates } = play(events, null);
    assert.ok(mcp.update().servers.length > 0, name);
    assert.ok(mcp.update().servers.every((s) => s.status === "connected" && Number.isInteger(s.toolCount) && !s.own), name);
    // the summaries before the later prompts repeat what is known: no update after the first load's
    const firstPrompt = events.findIndex((e) => e.type === "user.message");
    const { updates: before } = play(events.slice(0, firstPrompt), null);
    assert.deepEqual(updates, before, name);
  }
});

test("a sub-agent's MCP event and a replayed one are not the session's", () => {
  const { updates } = play([{ ...status("relay", "failed", { error: "x" }), agentId: "a1" }]);
  assert.deepEqual(updates, []);
  const t = createTranslator().replaying(true);
  assert.deepEqual(t.push(status("relay", "failed")).signals, []);
});

test("a failure keeps its error; a tool count is the connection's: gone when it leaves connected, kept by a summary that says connected", () => {
  const mcp = createMcpServers();
  assert.equal(mcp.event(status("files", "pending")), true);
  assert.equal(mcp.event(tools("files", 3)), true, "tools may come before connected (a cached snapshot)");
  mcp.event(status("files", "connected", { configSource: "workspace" }));
  assert.deepEqual(mcp.update().servers, [{ name: "files", status: "connected", toolCount: 3, source: "workspace" }]);
  assert.equal(mcp.event(loaded([{ name: "files", status: "connected" }])), false, "nothing new");
  assert.equal(mcp.list({ servers: [{ name: "files", status: "connected", source: "workspace" }] }), false);
  mcp.event(status("files", "failed", { error: " spawn files ENOENT ", errorClassification: "unclassified", configSource: "unknown" }));
  assert.deepEqual(mcp.update().servers, [{ name: "files", status: "failed", error: "spawn files ENOENT", source: "workspace" }]);
  mcp.event(status("files", "pending"));
  assert.deepEqual(mcp.update().servers, [{ name: "files", status: "pending", source: "workspace" }], "the error goes with the failure");
  mcp.event(status("files", "connected"));
  assert.deepEqual(mcp.update().servers, [{ name: "files", status: "connected", source: "workspace" }], "no count until its tools load again");
  // a reload: connected, then pending; the count goes with the connection, the next one's tools come again
  mcp.event(tools("files", 4));
  assert.equal(mcp.event(status("files", "pending")), true);
  assert.deepEqual(mcp.update().servers, [{ name: "files", status: "pending", source: "workspace" }]);
});

test("a snapshot is the whole set: a server it does not name is gone; removed and needs-reconnect events", () => {
  const mcp = createMcpServers();
  mcp.event(status("a", "connected"));
  mcp.event(status("b", "connected"));
  assert.equal(mcp.list({ servers: [{ name: "b", status: "connected", displayName: "Bee" }, { name: "", status: "x" }, null] }), true);
  assert.deepEqual(mcp.update().servers, [{ name: "b", status: "connected", displayName: "Bee" }]);
  assert.equal(mcp.event({ type: "session.mcp_server_needs_reconnect", data: { serverName: "b" } }), true);
  assert.deepEqual(mcp.update().servers, [{ name: "b", status: "connected", displayName: "Bee", reconnect: true }]);
  assert.equal(mcp.event(loaded([{ name: "b", status: "connected" }])), false, "a summary does not end the reconnect");
  mcp.event(status("b", "pending"));
  assert.equal(mcp.update().servers[0].reconnect, undefined, "a status event does");
  assert.equal(mcp.event({ type: "session.mcp_server_removed", data: { serverName: "b" } }), true);
  assert.deepEqual(mcp.update().servers, []);
  // what is not an MCP server change
  const unknown = [null, {}, { type: "session.mcp_server_removed", data: {} }, { type: "session.mcp_server_status_changed", data: { serverName: "c" } }, { type: "session.mcp_server_needs_reconnect", data: { serverName: "never-seen" } }];
  for (const e of unknown) assert.equal(mcp.event(e), false);
  assert.deepEqual(mcp.update().servers, []);
  assert.equal(mcp.list(null), false);
  assert.equal(mcp.list({ servers: "x" }), false);
});

test("an error is kept only for a failure or a needed sign-in: not from a status event, a list or a configured list that says otherwise", () => {
  const mcp = createMcpServers();
  mcp.event(status("a", "connected", { error: "stale" }));
  mcp.event(status("b", "needs-auth", { error: "sign in at the browser" }));
  assert.deepEqual(mcp.update().servers.map((s) => [s.name, s.error ?? null]), [["a", null], ["b", "sign in at the browser"]]);
  mcp.list({ servers: [{ name: "a", status: "pending", error: "x" }, { name: "b", status: "failed", error: "gone" }] });
  assert.deepEqual(mcp.update().servers.map((s) => [s.name, s.error ?? null]), [["a", null], ["b", "gone"]]);
  mcp.configured({ servers: [{ name: "a", enabled: true, live: { status: "not_configured", error: "x" } }, { name: "b", enabled: true, live: { status: "connected", error: "y" } }] });
  assert.deepEqual(mcp.update().servers.map((s) => [s.name, s.status, s.error ?? null]), [["a", "not_started", null], ["b", "connected", null]]);
});

test("configured: each server not started until the runtime runs it, disabled when its configuration is off; the whole set; no relay line for it", () => {
  const mcp = createMcpServers({ own: "relay" });
  const answer = {
    servers: [
      { name: "relay", enabled: true, live: { status: "not_configured" } },
      { name: "github-mcp-server", enabled: true, source: "builtin", displayName: "GitHub MCP Server", live: { status: "not_configured" } },
      { name: "off", enabled: false, source: "user", live: { status: "not_configured" } },
      { name: "nolive", enabled: true, source: "workspace" },
      { name: "up", enabled: true, source: "user", live: { status: "connected", toolsLoaded: true } },
      { name: "down", enabled: true, live: { status: "failed", toolsLoaded: false, error: "spawn down ENOENT" } },
      { enabled: true },
      null,
    ],
  };
  assert.equal(mcp.configured(answer), true);
  assert.deepEqual(mcp.update().servers, [
    { name: "relay", status: NOT_STARTED, own: true },
    { name: "down", status: "failed", error: "spawn down ENOENT" },
    { name: "github-mcp-server", status: NOT_STARTED, source: "builtin", displayName: "GitHub MCP Server" },
    { name: "nolive", status: NOT_STARTED, source: "workspace" },
    { name: "off", status: "disabled", source: "user" },
    { name: "up", status: "connected", source: "user" },
  ]);
  assert.equal(mcp.ownFailure(), null, "not started is no failure");
  assert.equal(mcp.configured(answer), false, "the same answer changes nothing");
  // the first prompt's load: pending, then the real status
  mcp.event(status("relay", "pending"));
  mcp.event(status("relay", "failed", { error: "connection refused" }));
  assert.match(mcp.ownFailure(), /^The relay's MCP server failed: connection refused\./);
  assert.equal(mcp.configured(null), false);
  assert.equal(mcp.configured({ servers: "x" }), false);
});

test("a snapshot makes up no status: a server it names without one is skipped when unknown, kept as it is when known", () => {
  const mcp = createMcpServers();
  assert.equal(mcp.list({ servers: [{ name: "x" }] }), false);
  assert.deepEqual(mcp.update().servers, []);
  mcp.event(status("y", "connected"));
  mcp.event(tools("y", 2));
  assert.equal(mcp.list({ servers: [{ name: "y", source: "user" }] }), true);
  assert.deepEqual(mcp.update().servers, [{ name: "y", status: "connected", toolCount: 2, source: "user" }]);
});

test("the app's own server comes first and is marked only when the session has the relay", () => {
  const events = [status("zeta", "connected"), status("relay", "connected"), status("alpha", "failed")];
  const on = createMcpServers({ own: "relay" });
  const off = createMcpServers();
  for (const e of events) on.event(e), off.event(e);
  assert.deepEqual(on.update().servers.map((s) => [s.name, s.own ?? false]), [["relay", true], ["alpha", false], ["zeta", false]]);
  assert.deepEqual(off.update().servers.map((s) => [s.name, s.own ?? false]), [["alpha", false], ["relay", false], ["zeta", false]]);
});

test("the relay's failure is told once: not again for a summary, a list or a reload that fails again; again after it connected", () => {
  const mcp = createMcpServers({ own: "relay" });
  mcp.event(status("relay", "pending"));
  assert.equal(mcp.ownFailure(), null);
  mcp.event(status("relay", "failed", { error: "failed to initialize MCP client:\n  connection refused" }));
  assert.equal(mcp.ownFailure(), "The relay's MCP server failed: failed to initialize MCP client: connection refused. The relay tools and delegation do not work in this session until it connects again (MCP in the header: Reload).");
  assert.equal(mcp.ownFailure(), null, "told");
  mcp.event(loaded([{ name: "relay", status: "failed", error: "again" }]));
  mcp.list({ servers: [{ name: "relay", status: "failed", error: "again" }] });
  mcp.event(status("relay", "pending"));
  mcp.event(status("relay", "failed", { error: "again" }));
  assert.equal(mcp.ownFailure(), null, "a reload that fails again");
  mcp.event(status("relay", "connected"));
  assert.equal(mcp.ownFailure(), null);
  mcp.event(status("relay", "needs-auth"));
  assert.match(mcp.ownFailure(), /^The relay's MCP server needs authentication\. /);
  // another server's failure, or one without an own server, is no line
  const other = createMcpServers({ own: "relay" });
  other.event(status("files", "failed", { error: "x" }));
  assert.equal(other.ownFailure(), null);
  const none = createMcpServers();
  none.event(status("relay", "failed", { error: "x" }));
  assert.equal(none.ownFailure(), null);
});

test("the relay's line keeps at most 300 characters of the error, on one line", () => {
  const line = relayNotice({ status: "failed", error: `a\n${"x".repeat(400)}` });
  assert.ok(line.includes(`a ${"x".repeat(298)}.`));
  assert.ok(!line.includes("\n"));
  assert.equal(relayNotice({ status: "failed" }).startsWith("The relay's MCP server failed. "), true);
});
