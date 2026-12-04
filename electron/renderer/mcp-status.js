// The session's MCP servers in the header (no DOM): the chip's text, look and tooltip, and the rows of its list, from
// the servers of the last mcp_servers_update (session-updates.mjs; the SDK backend sends it, ACP never does).
// Loaded as a classic <script> (sets globalThis.McpStatus) and via require() in tests.
"use strict";
// One function scope: the window's classic scripts share their top-level names (fallback-renderer.test.mjs).
(() => {
  /** The runtime's statuses in words. */
  const STATUS_TEXT = {
    connected: "connected",
    failed: "failed",
    "needs-auth": "needs sign-in",
    pending: "connecting",
    disabled: "disabled",
    stopped: "stopped",
    not_configured: "not configured",
  };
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
   * "warn" when one is troubled, "busy" while one connects, else "ok"; `title` a line per server that is not connected
   * (the app's own first).
   */
  function summary(servers) {
    const list = listOf(servers);
    if (!list.length) return null;
    const counted = list.filter((s) => !NOT_COUNTED.has(s.status));
    const connected = counted.filter((s) => s.status === "connected").length;
    const level = list.some(troubled) ? "warn" : list.some((s) => s.status === "pending") ? "busy" : "ok";
    const others = list.filter((s) => s.status !== "connected" || s.reconnect).map((s) => `${nameOf(s)}${s.own ? " (the relay)" : ""}: ${statusText(s)}`);
    const title = [`MCP servers: ${connected} of ${counted.length} connected`, ...others, "Click for the list."].join("\n");
    return { label: `MCP ${connected}/${counted.length}`, level, title };
  }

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

  const McpStatus = { summary, rows };
  globalThis.McpStatus = McpStatus;
  if (typeof module !== "undefined") module.exports = McpStatus;
})();
