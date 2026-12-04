// Tests for the header's MCP chip and list (electron/renderer/mcp-status.js): the chip's text, look and tooltip, and the
// rows, from the servers of an mcp_servers_update (session-updates.mjs).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const McpStatus = createRequire(import.meta.url)("../renderer/mcp-status.js");

const relay = { name: "relay", status: "connected", toolCount: 9, source: "user", own: true };
const github = { name: "github-mcp-server", status: "connected", toolCount: 6, source: "builtin", displayName: "GitHub MCP Server" };

test("no server, nothing shown: an empty or broken list gives no chip (ACP sends no list at all)", () => {
  for (const v of [undefined, null, [], "x", [null, {}, { name: "a" }, { status: "connected" }]]) assert.equal(McpStatus.summary(v), null);
  assert.deepEqual(McpStatus.rows(undefined), []);
});

test("all connected: MCP n/n, the ok look; the tooltip says so", () => {
  assert.deepEqual(McpStatus.summary([relay, github]), { label: "MCP 2/2", level: "ok", title: "MCP servers: 2 of 2 connected\nClick for the list." });
});

test("a failure or a needed sign-in or reconnect warns, and the tooltip names it (the relay as such); one connecting is busy", () => {
  const failed = { name: "relay", status: "failed", error: "connection refused", own: true };
  assert.deepEqual(McpStatus.summary([failed, github]), {
    label: "MCP 1/2",
    level: "warn",
    title: "MCP servers: 1 of 2 connected\nrelay (the relay): failed\nClick for the list.",
  });
  assert.equal(McpStatus.summary([relay, { name: "x", status: "needs-auth" }]).level, "warn");
  const reconnect = McpStatus.summary([relay, { ...github, reconnect: true }]);
  assert.equal(reconnect.level, "warn");
  assert.equal(reconnect.label, "MCP 2/2");
  assert.match(reconnect.title, /\nGitHub MCP Server: connected, needs a reconnect\n/);
  assert.deepEqual(McpStatus.summary([relay, { name: "x", status: "pending" }]), { label: "MCP 1/2", level: "busy", title: "MCP servers: 1 of 2 connected\nx: connecting\nClick for the list." });
  // a failure wins over one still connecting
  assert.equal(McpStatus.summary([{ name: "x", status: "pending" }, { name: "y", status: "failed" }]).level, "warn");
});

test("a disabled or unconfigured server is listed, not counted", () => {
  const sum = McpStatus.summary([relay, { name: "off", status: "disabled" }, { name: "nc", status: "not_configured" }, { name: "st", status: "stopped" }]);
  assert.equal(sum.label, "MCP 1/2");
  assert.equal(sum.level, "ok");
  assert.match(sum.title, /\noff: disabled\nnc: not configured\nst: stopped\n/);
});

test("not started (an opened session before its first prompt): the idle look, one line for them, the list's note; a failure still warns", () => {
  const waiting = [
    { name: "relay", status: "not_started", own: true },
    { name: "github-mcp-server", status: "not_started", source: "builtin", displayName: "GitHub MCP Server" },
  ];
  assert.deepEqual(McpStatus.summary(waiting), {
    label: "MCP 0/2",
    level: "idle",
    title: "MCP servers: 0 of 2 connected\n2 not started yet: they start at the first prompt, or with Reload.\nClick for the list.",
  });
  assert.equal(McpStatus.note(waiting), "2 servers are not started yet: they start at the first prompt, or with Reload.");
  assert.equal(McpStatus.note(waiting.slice(0, 1)), "One server is not started yet: they start at the first prompt, or with Reload.");
  assert.equal(McpStatus.note([relay, github]), null);
  assert.equal(McpStatus.note(undefined), null);
  assert.deepEqual(McpStatus.rows(waiting.slice(0, 1)), [{ name: "relay", status: "not_started", statusText: "not started", tools: null, error: null, own: true, warn: false }]);
  assert.equal(McpStatus.summary([...waiting, { name: "x", status: "failed" }]).level, "warn");
  assert.equal(McpStatus.summary([...waiting, { name: "x", status: "pending" }]).level, "busy");
  assert.equal(McpStatus.summary([waiting[0], github]).level, "idle");
});

test("LEVELS (the chip's classes app.js toggles) holds every level summary gives", () => {
  const lists = [[relay], [{ name: "x", status: "failed" }], [{ name: "x", status: "pending" }], [{ name: "x", status: "not_started" }], [{ name: "x", status: "disabled" }]];
  const levels = new Set(lists.map((l) => McpStatus.summary(l).level));
  assert.deepEqual([...levels].sort(), ["busy", "idle", "ok", "warn"]);
  for (const level of levels) assert.ok(McpStatus.LEVELS.includes(level), level);
});

test("canReload: not during a turn, in a dead or deleting view, or while a reload runs", () => {
  assert.equal(McpStatus.canReload({ busy: false, dead: false, deleting: false, reloading: false }), true);
  assert.equal(McpStatus.canReload({}), true);
  for (const k of ["busy", "dead", "deleting", "reloading"]) assert.equal(McpStatus.canReload({ [k]: true }), false, k);
});

test("shiftInto: the list moves left only when it runs past the right edge, never past the left one", () => {
  assert.equal(McpStatus.shiftInto({ left: 100, right: 400 }, 1000), 0);
  assert.equal(McpStatus.shiftInto({ left: 700, right: 1100 }, 1000), -108); // its right edge 8 px inside the window
  assert.equal(McpStatus.shiftInto({ left: 50, right: 1100 }, 1000), -42); // wider than the room: its left edge 8 px in
  assert.equal(McpStatus.shiftInto({ left: 0, right: 300 }, 1000), 8);
});

test("rows: the display name, the status in words, the tools of a connected server, the error, the app's own, the warning", () => {
  const rows = McpStatus.rows([
    relay,
    { name: "files", status: "failed", error: "spawn files ENOENT", source: "workspace" },
    github,
    { name: "one", status: "connected", toolCount: 1 },
    { name: "late", status: "connected" },
    { name: "auth", status: "needs-auth", toolCount: 3 },
    { name: "odd", status: "brand-new" },
  ]);
  assert.deepEqual(rows, [
    { name: "relay", status: "connected", statusText: "connected", tools: "9 tools", error: null, own: true, warn: false },
    { name: "files", status: "failed", statusText: "failed", tools: null, error: "spawn files ENOENT", own: false, warn: true },
    { name: "GitHub MCP Server", status: "connected", statusText: "connected", tools: "6 tools", error: null, own: false, warn: false },
    { name: "one", status: "connected", statusText: "connected", tools: "1 tool", error: null, own: false, warn: false },
    { name: "late", status: "connected", statusText: "connected", tools: null, error: null, own: false, warn: false },
    { name: "auth", status: "needs-auth", statusText: "needs sign-in", tools: null, error: null, own: false, warn: true },
    { name: "odd", status: "brand-new", statusText: "brand-new", tools: null, error: null, own: false, warn: false },
  ]);
});
