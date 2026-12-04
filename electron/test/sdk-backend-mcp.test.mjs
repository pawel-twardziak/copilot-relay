// The session's MCP servers on the SDK backend (design section 3.7, task 4.7): read with mcp.list() once start() has
// played what it held, followed through the runtime's MCP events as `mcp_servers_update`, the relay's failure told
// once as a notice, and the reload. On the scripted runtime's `mcp` option (fixtures/sdk/scripted-runtime.mjs), through
// the backend's helper (sdk-backend-helper.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { created, record, scenarioFile, setup as setupWith, sleep, spyRpc, until } from "./sdk-backend-helper.mjs";

const SCENARIO = scenarioFile(`{
  mcp: { servers: [
    { name: "github-mcp-server", source: "builtin", displayName: "GitHub MCP Server", tools: 6 },
    { name: "files", status: "failed", error: "spawn files ENOENT", source: "workspace", reload: { status: "connected" } },
  ] },
  prompts: (text, n) => {
    const chunk = { u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: "Answer to " + text + "." } } };
    if (text === "relay fails") return [{ mcp: { name: "relay", status: "failed", error: "connection refused" } }, chunk, { end: "end_turn" }];
    if (text === "relay back") return [{ mcp: { name: "relay", status: "connected", tools: 3 } }, chunk, { end: "end_turn" }];
    return [chunk, { end: "end_turn" }];
  },
}`);
const PLAIN = scenarioFile(`{ prompts: [[{ u: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Hi." } } }, { end: "end_turn" }]] }`);

const setup = (t, o = {}) => setupWith(t, { scenario: SCENARIO, ...o });
const RELAY = () => ({ name: "relay", url: "http://127.0.0.1:1/mcp", headers: {} });
const text = (t) => [{ type: "text", text: t }];
const mcpUpdates = (rec) => rec.updates().filter((u) => u.sessionUpdate === "mcp_servers_update");
const lastServers = (rec) => mcpUpdates(rec).at(-1)?.servers;
const notices = (rec) => rec.of("notice").map((n) => n.text);
const RELAY_LINE = /^The relay's MCP server failed: connection refused\. The relay tools and delegation do not work in this session until it connects again/;

const LOADED = [
  { name: "relay", status: "connected", toolCount: 1, source: "user", own: true },
  { name: "files", status: "failed", error: "spawn files ENOENT", source: "workspace" },
  { name: "github-mcp-server", status: "connected", toolCount: 6, source: "builtin", displayName: "GitHub MCP Server" },
];

test("a new session reads its MCP servers once start() played what it held: the relay first as the app's own, a failure's error, the tool counts", async (t) => {
  const calls = [];
  const s = await setup(t, { wrap: { session: { rpc: spyRpc(calls) } } });
  const { handle, rec } = await created(t, s, { relay: RELAY });
  await until(() => JSON.stringify(lastServers(rec)) === JSON.stringify(LOADED), 5000, "the loaded servers");
  assert.deepEqual(calls.filter(([p]) => p === "mcp.list"), [["mcp.list", undefined]], "read once");
  // the load's events and the answer: each change once, the last one is the whole list
  assert.ok(mcpUpdates(rec).length >= 2);
  const keys = mcpUpdates(rec).map((u) => JSON.stringify(u.servers));
  assert.equal(new Set(keys).size, keys.length, "an unchanged list is not sent again");
  assert.deepEqual(notices(rec), [], "the relay is connected: no line");
  // a prompt's summary repeats what is known: no update
  const n = mcpUpdates(rec).length;
  assert.equal(await handle.prompt(text("hello")), "end_turn");
  await sleep(50);
  assert.equal(mcpUpdates(rec).length, n);
  assert.ok(s.w.raw.some((e) => e.type === "session.mcp_servers_loaded"), "the runtime did send its summary");
  // a reload reads the list again once it answered (what an event may have missed)
  await handle.reloadMcp();
  assert.deepEqual(calls.filter(([p]) => p.startsWith("mcp.")).map(([p]) => p), ["mcp.list", "mcp.reload", "mcp.list"]);
});

test("the relay's failure is a notice once: not again for the next prompt's summary or a reload that fails again; again after it connected", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s, { relay: RELAY });
  await until(() => lastServers(rec)?.length === 3, 5000, "the loaded servers");
  assert.equal(await handle.prompt(text("relay fails")), "end_turn");
  await until(() => notices(rec).length === 1, 5000, "the relay's line");
  assert.match(notices(rec)[0], RELAY_LINE);
  assert.deepEqual(lastServers(rec)[0], { name: "relay", status: "failed", error: "connection refused", source: "user", own: true });
  assert.equal(await handle.prompt(text("hello")), "end_turn"); // its summary says failed again
  await handle.reloadMcp(); // pending, then failed again; files connects
  assert.deepEqual(lastServers(rec), [
    { name: "relay", status: "failed", error: "connection refused", source: "user", own: true },
    { name: "files", status: "connected", toolCount: 1, source: "workspace" },
    { name: "github-mcp-server", status: "connected", toolCount: 6, source: "builtin", displayName: "GitHub MCP Server" },
  ]);
  assert.equal(notices(rec).length, 1, "told once");
  assert.equal(await handle.prompt(text("relay back")), "end_turn");
  assert.deepEqual(lastServers(rec)[0], { name: "relay", status: "connected", toolCount: 3, source: "user", own: true });
  assert.equal(await handle.prompt(text("relay fails")), "end_turn");
  await until(() => notices(rec).length === 2, 5000, "the second failure's line");
  // the notice comes after the update that shows the failure
  const at = (pred) => rec.seen.findLastIndex(([k, p]) => pred(k, p));
  assert.ok(at((k) => k === "notice") > at((k, p) => k === "update" && p.sessionUpdate === "mcp_servers_update" && p.servers[0].status === "failed"));
});

test("without the relay no server is the app's own: a failing server named relay is no notice", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s, { relay: () => null });
  await until(() => lastServers(rec)?.length === 2, 5000, "the loaded servers");
  assert.equal(await handle.prompt(text("relay fails")), "end_turn");
  await until(() => lastServers(rec)?.length === 3, 5000, "the server named relay");
  assert.ok(lastServers(rec).every((x) => !x.own));
  await sleep(50);
  assert.deepEqual(notices(rec), []);
});

const NOT_STARTED = [
  { name: "relay", status: "not_started", own: true },
  { name: "files", status: "not_started", source: "workspace" },
  { name: "github-mcp-server", status: "not_started", source: "builtin", displayName: "GitHub MCP Server" },
];

/** A stored session of the scenario, closed again: its id and folder. */
async function storedSession(t, s) {
  const { handle } = await created(t, s, { relay: RELAY });
  assert.equal(await handle.prompt(text("hello")), "end_turn");
  await handle.close();
  return { sessionId: handle.sessionId, cwd: handle.cwd };
}

test("an opened session starts no server: after the replay its configured servers, not started, and no MCP event; its first prompt starts them and reads the list", async (t) => {
  const calls = [];
  const s = await setup(t, { wrap: { session: { rpc: spyRpc(calls) } } });
  const { sessionId, cwd } = await storedSession(t, s);
  calls.length = 0;
  const from = s.w.raw.length;
  const opened = await s.backend.openSession(s.params({ sessionId, cwd, relay: RELAY }));
  const rec = record(opened);
  await opened.start();
  const replayed = rec.seen.length;
  assert.ok(replayed > 0, "the history was replayed");
  assert.deepEqual(mcpUpdates(rec), [], "nothing of MCP in the replay: its events are not stored");
  await until(() => lastServers(rec)?.length === 3, 5000, "the configured servers");
  assert.deepEqual(lastServers(rec), NOT_STARTED);
  await sleep(100);
  assert.deepEqual(calls.filter(([p]) => p.startsWith("mcp.")).map(([p]) => p), ["mcp.listConfigured"]);
  assert.deepEqual(s.w.raw.slice(from).filter((e) => e.type.startsWith("session.mcp_")), [], "the runtime started nothing");
  assert.deepEqual(notices(rec), []);
  // the first prompt: the runtime loads the servers, the list follows
  assert.equal(await opened.prompt(text("hello")), "end_turn");
  await until(() => JSON.stringify(lastServers(rec)) === JSON.stringify(LOADED), 5000, "the loaded servers");
  assert.deepEqual(calls.filter(([p]) => p.startsWith("mcp.")).map(([p]) => p), ["mcp.listConfigured", "mcp.list"]);
});

test("an MCP read that never answers holds up no create, open or prompt (mcp.list() takes 14 s when the relay's port refuses)", async (t) => {
  const never = () => new Promise(() => {});
  const s = await setup(t, { wrap: { session: { rpc: spyRpc([], { "mcp.list": never, "mcp.listConfigured": never }) } } });
  const bounded = (p, what) => Promise.race([p, sleep(5000).then(() => assert.fail(`${what} waited for the MCP read`))]);
  const { handle } = await bounded(created(t, s, { relay: RELAY }), "the create");
  assert.equal(await bounded(handle.prompt(text("hello")), "the prompt"), "end_turn");
  const { sessionId, cwd } = { sessionId: handle.sessionId, cwd: handle.cwd };
  await handle.close();
  const opened = await s.backend.openSession(s.params({ sessionId, cwd, relay: RELAY }));
  record(opened);
  await bounded(opened.start(), "the open");
  assert.equal(await bounded(opened.prompt(text("again")), "the opened session's prompt"), "end_turn");
});

test("a session without MCP servers gets no update", async (t) => {
  const plain = await setupWith(t, { scenario: PLAIN });
  const { handle: other, rec: otherRec } = await created(t, plain, { relay: RELAY });
  assert.equal(await other.prompt(text("hi")), "end_turn");
  await sleep(50);
  assert.deepEqual(mcpUpdates(otherRec), []);
});

test("a list that fails is logged and changes nothing; a reload that fails rejects with Copilot's words; after close a reload is refused", async (t) => {
  const calls = [];
  const s = await setup(t, {
    wrap: {
      session: {
        rpc: spyRpc(calls, {
          "mcp.list": () => Promise.reject(new Error("list broke")),
          "mcp.reload": () => Promise.reject(new Error("Request session.mcp.reload failed with message: busy")),
        }),
      },
    },
  });
  const warn = t.mock.method(console, "warn", () => {});
  const { handle, rec } = await created(t, s, { relay: RELAY });
  const listWarned = () => warn.mock.calls.some((c) => /list broke/.test(String(c.arguments[0])));
  await until(listWarned, 5000, "the warning");
  assert.deepEqual(mcpUpdates(rec), []);
  assert.equal(await handle.prompt(text("hello")), "end_turn", "the session works on");
  await assert.rejects(handle.reloadMcp(), /busy/);
  assert.equal(calls.filter(([p]) => p === "mcp.list").length, 1, "no list after a reload that failed");
  await handle.close();
  await assert.rejects(handle.reloadMcp(), /The session was closed\./);
});
