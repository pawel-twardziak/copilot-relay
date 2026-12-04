// The MCP servers of a session on the SDK path (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 3.7):
// what the runtime's MCP events and `session.rpc.mcp.list()` say of each server, as the `mcp_servers_update` the window
// shows, and the one line the conversation gets when the relay's own server fails. Pure: no SDK, no I/O.
//
// Measured on CLI 1.0.119 (design 3.7, [run]): a session loads its MCP servers lazily, at its first send or at the first
// `mcp.list()`, never at the create; the load's events arrive during that call, before its answer. Every MCP event is
// ephemeral (a replay has none). `mcp.list()` answers no tool counts; `session.mcp_server_tools_loaded` comes once per
// connection and may come after the answer (or before `connected`, from a cached snapshot). `mcp.listConfigured()`
// starts nothing: before the load each server's `live.status` is `not_configured`.

/** The update kind of the contract (session-updates.mjs). */
export const MCP_UPDATE = "mcp_servers_update";
/** The app's own status of a configured server the runtime has not started (an opened session before its first
 *  prompt: `mcp.listConfigured()`); not one of the runtime's (rpc.d.ts McpServerStatus). */
export const NOT_STARTED = "not_started";

/** The statuses that mean a server cannot be used until something is done (rpc.d.ts McpServerStatus). */
const FAILED = new Set(["failed", "needs-auth"]);
/** How much of the runtime's error text the conversation's line keeps (it names the URL and the transport's chain). */
const NOTICE_ERROR_MAX = 300;

const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The line the conversation gets when the relay's own server fails (`server` as the state holds it). */
export function relayNotice(server) {
  const why =
    server?.status === "needs-auth"
      ? "needs authentication"
      : `failed${server?.error ? `: ${server.error.replace(/\s+/g, " ").slice(0, NOTICE_ERROR_MAX)}` : ""}`;
  return `The relay's MCP server ${why}. The relay tools and delegation do not work in this session until it connects again (MCP in the header: Reload).`;
}

/**
 * One session's MCP servers. `own`: the name of the app's own server (the relay's, when the session has the relay),
 * marked `own` in the update and the only one whose failure becomes a line of the conversation.
 *
 * - `event(e)`: a root MCP event (the translator's `mcp` signal); `list(answer)`: what `mcp.list()` answered;
 *   `configured(answer)`: what `mcp.listConfigured()` answered, each server `not_started` unless the runtime has it
 *   running (`live`), `disabled` when its configuration is off. Each returns whether anything changed. A snapshot
 *   (`session.mcp_servers_loaded`, either answer) is the whole set: a server it does not name is gone, and one it
 *   names without a status is not made up. Events and answers come over one connection in order, so an answer is
 *   never older than an event that came before it.
 * - A server's tool count is the one of its current connection: it goes when the server leaves `connected` (or fails),
 *   and stays while a snapshot still says `connected`.
 * - `session.mcp_server_needs_reconnect` marks the server (`reconnect: true`) until its next status event.
 * - `update()`: `{ sessionUpdate: "mcp_servers_update", servers }`, the app's own server first, then by name; a field
 *   that is not known is left out.
 * - `ownFailure()`: the relay's line once per failure: when the own server is `failed` or `needs-auth` and its
 *   failure was not told since it last connected (a reload that fails again tells nothing new); else null.
 */
export function createMcpServers({ own = null } = {}) {
  const servers = new Map(); // name -> { name, status, error, source, displayName, toolCount, reconnect }
  let told = false;

  const entry = (name) => {
    let s = servers.get(name);
    if (!s) servers.set(name, (s = { name, status: "pending", error: null, source: null, displayName: null, toolCount: null, reconnect: false }));
    return s;
  };
  function setStatus(s, status, error) {
    if (typeof status !== "string" || !status) return;
    // the tools are those of a connection: gone when it ends, unknown for a server that is not up
    if ((s.status === "connected" && status !== "connected") || !(status === "connected" || status === "pending")) s.toolCount = null;
    s.status = status;
    s.error = FAILED.has(status) ? text(error) : null;
  }
  const key = () => JSON.stringify(update().servers);

  function snapshot(list) {
    if (!Array.isArray(list)) return false;
    const before = key();
    const named = new Set();
    for (const x of list) {
      const name = text(x?.name);
      if (!name || (!text(x.status) && !servers.has(name))) continue; // no status made up for a server never seen
      named.add(name);
      const s = entry(name);
      setStatus(s, x.status, x.error);
      if (text(x.source)) s.source = text(x.source);
      if (text(x.displayName)) s.displayName = text(x.displayName);
    }
    for (const name of [...servers.keys()]) if (!named.has(name)) servers.delete(name);
    return key() !== before;
  }

  function update() {
    const first = (s) => (s.name === own ? 0 : 1);
    const list = [...servers.values()].sort((a, b) => first(a) - first(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      sessionUpdate: MCP_UPDATE,
      servers: list.map((s) => ({
        name: s.name,
        status: s.status,
        ...(s.error ? { error: s.error } : {}),
        ...(s.toolCount != null ? { toolCount: s.toolCount } : {}),
        ...(s.source ? { source: s.source } : {}),
        ...(s.displayName ? { displayName: s.displayName } : {}),
        ...(s.reconnect ? { reconnect: true } : {}),
        ...(own && s.name === own ? { own: true } : {}),
      })),
    };
  }

  return {
    event(e) {
      const d = e?.data ?? {};
      if (e?.type === "session.mcp_servers_loaded") return snapshot(d.servers);
      const name = text(d.serverName);
      if (!name) return false;
      const before = key();
      if (e.type === "session.mcp_server_status_changed") {
        if (!text(d.status)) return false;
        const s = entry(name);
        setStatus(s, d.status, d.error);
        s.reconnect = false;
        if (text(d.configSource) && d.configSource !== "unknown") s.source = text(d.configSource);
      } else if (e.type === "session.mcp_server_tools_loaded") {
        if (Number.isInteger(d.toolCount) && d.toolCount >= 0) entry(name).toolCount = d.toolCount;
      } else if (e.type === "session.mcp_server_removed") servers.delete(name);
      else if (e.type === "session.mcp_server_needs_reconnect") {
        if (servers.has(name)) servers.get(name).reconnect = true; // a server never seen gets no status made up
      } else return false;
      return key() !== before;
    },
    list: (answer) => snapshot(answer?.servers),
    configured(answer) {
      const status = (x) => (x?.enabled === false ? "disabled" : text(x?.live?.status) && x.live.status !== "not_configured" ? x.live.status : NOT_STARTED);
      const list = Array.isArray(answer?.servers) ? answer.servers.map((x) => x && { name: x.name, status: status(x), error: x.live?.error, source: x.source, displayName: x.displayName }) : null;
      return snapshot(list);
    },
    update,
    ownFailure() {
      const s = own ? servers.get(own) : null;
      if (!s) return null;
      if (s.status === "connected") told = false;
      if (!FAILED.has(s.status) || told) return null;
      told = true;
      return relayNotice(s);
    },
  };
}
