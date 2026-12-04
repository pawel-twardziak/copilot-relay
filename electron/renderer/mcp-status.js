// The session's MCP servers in the header (no DOM): the chip's text, look and tooltip, and the rows of its list, from
// the servers of the last mcp_servers_update (session-updates.mjs; the SDK backend sends it, ACP never does).
// Loaded as a classic <script> (sets globalThis.McpStatus) and via require() in tests.
"use strict";
// One function scope: the window's classic scripts share their top-level names (fallback-renderer.test.mjs).
(() => {
  /** The runtime's statuses in words, and the app's own `not_started` (sdk-mcp.mjs NOT_STARTED). */
  const STATUS_TEXT = {
    connected: "connected",
    failed: "failed",
    "needs-auth": "needs sign-in",
    pending: "connecting",
    disabled: "disabled",
    stopped: "stopped",
    not_configured: "not configured",
    not_started: "not started",
  };
  /** The line for the servers an opened session has not started yet (they start with its first prompt). */
  const NOT_STARTED_TEXT = "not started yet: they start at the first prompt, or with Reload";
  /** Not counted in "MCP n/m": a server the user or a policy turned off is not missing. */
  const NOT_COUNTED = new Set(["disabled", "not_configured"]);

  const valid = (s) => s && typeof s === "object" && typeof s.name === "string" && s.name && typeof s.status === "string";
  const listOf = (servers) => (Array.isArray(servers) ? servers.filter(valid) : []);
  /** A server that cannot be used until something is done: failed, waiting for a sign-in, or told to reconnect. */
  const troubled = (s) => s.status === "failed" || s.status === "needs-auth" || s.reconnect === true;
  const nameOf = (s) => s.displayName || s.name;
  const toolsText = (n) => (Number.isInteger(n) && n >= 0 ? `${n} tool${n === 1 ? "" : "s"}` : null);
  /** A server's status in words, with the reconnect the runtime asked for. */
  const statusText = (s) => (STATUS_TEXT[s.status] ?? s.status) + (s.reconnect ? ", needs a reconnect" : "");

  /**
   * The chip: null when there is no server (nothing is shown). `label` "MCP 4/5" (connected of those counted), `level`
   * "warn" when one is troubled, "busy" while one connects, "idle" while one is not started (an opened session before
   * its first prompt), else "ok"; `title` a line per server that is not connected (the app's own first), the ones not
   * started in one line.
   */
  function summary(servers) {
    const list = listOf(servers);
    if (!list.length) return null;
    const counted = list.filter((s) => !NOT_COUNTED.has(s.status));
    const connected = counted.filter((s) => s.status === "connected").length;
    const waiting = list.filter((s) => s.status === "not_started").length;
    const level = list.some(troubled) ? "warn" : list.some((s) => s.status === "pending") ? "busy" : waiting ? "idle" : "ok";
    const others = list.filter((s) => (s.status !== "connected" && s.status !== "not_started") || s.reconnect).map((s) => `${nameOf(s)}${s.own ? " (the relay)" : ""}: ${statusText(s)}`);
    const title = [`MCP servers: ${connected} of ${counted.length} connected`, ...others, ...(waiting ? [`${waiting} ${NOT_STARTED_TEXT}.`] : []), "Click for the list."].join("\n");
    return { label: `MCP ${connected}/${counted.length}`, level, title };
  }

  /** Whether Reload can be used now: not during a turn (a reload drops the connections its tools use), nor in a dead
   *  or deleting view, nor while one runs. */
  const canReload = ({ busy, dead, deleting, reloading } = {}) => !(busy || dead || deleting || reloading);

  /** The rows of the list, in the order given (the backend's: the app's own first): `{ name, status, statusText, tools,
   *  error, own, warn }`, `name` the display name when the runtime has one, `tools` "6 tools" when known, else null. */
  function rows(servers) {
    return listOf(servers).map((s) => ({
      name: nameOf(s),
      status: s.status,
      statusText: statusText(s),
      tools: s.status === "connected" ? toolsText(s.toolCount) : null,
      error: typeof s.error === "string" && s.error ? s.error : null,
      own: s.own === true,
      warn: troubled(s),
    }));
  }

  /** How far to move the list sideways (px) so that `{ left, right }` (its box at left 0) stays `margin` inside a
   *  window `width` wide: left when it runs past the right edge, but never past the left one. */
  const shiftInto = ({ left, right }, width, margin = 8) => Math.max(right > width - margin ? width - margin - right : 0, margin - left);

  /** The list's line above the rows: why some servers are not started (null when none is). */
  function note(servers) {
    const waiting = listOf(servers).filter((s) => s.status === "not_started").length;
    return waiting ? `${waiting === 1 ? "One server is" : `${waiting} servers are`} ${NOT_STARTED_TEXT}.` : null;
  }

  /** Every `level` summary() gives: the chip's classes (app.js toggles each). */
  const LEVELS = ["ok", "warn", "busy", "idle"];

  const McpStatus = { summary, rows, note, canReload, shiftInto, LEVELS };
  globalThis.McpStatus = McpStatus;
  if (typeof module !== "undefined") module.exports = McpStatus;
})();
