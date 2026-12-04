// The broker's own Copilot sessions over HTTP (server.mjs, src/sdk-agent.mjs): a real broker as a child process whose
// copilotCommand is the scripted runtime (electron/test/fixtures/sdk/scripted-runtime.mjs) and whose SDK is the fake
// one (COPILOT_RELAY_SDK_MODULE). The page's routes, the events it reads from /events, the auto-approval of relay
// tools, the end of a session whose runtime died, and the runtime's end with the broker's (W6).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startBroker, until } from "./broker-helper.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = path.join(HERE, "fixtures", "sdk", "scripted-runtime.mjs");
const SDK = path.join(HERE, "fixtures", "sdk", "scripted-sdk.mjs");
const isWin = process.platform === "win32";

const tmp = mkdtempSync(path.join(os.tmpdir(), "broker-sessions-"));
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
let files = 0;
const file = (name) => path.join(tmp, `${++files}-${name}`);

// "perm": a shell tool that asks; "wait": a long turn; "<relay tool> <name>": that relay tool, called on the broker's
// MCP endpoint once approved; anything else "Answer to <text>."
const SCENARIO = file("scenario.mjs");
writeFileSync(
  SCENARIO,
  `export default { prompts: (text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
    const shell = { toolCallId: "t" + n, title: "rm x", kind: "execute", status: "pending" };
    if (/^(adopt_session|release_session|send_message) /.test(text)) return [{ relay: true }, { end: "end_turn" }];
    if (text === "perm") return [{ u: { sessionUpdate: "tool_call", ...shell } }, { perm: shell }, { u: { sessionUpdate: "tool_call_update", toolCallId: "t" + n, status: "completed" } }, chunk("Removed."), { end: "end_turn" }];
    if (text === "wait") return [chunk("Working"), { wait: 20000 }, { end: "end_turn" }];
    return [chunk("Answer to "), chunk(text + "."), { end: "end_turn" }];
  } };\n`,
);

const quoted = `"${process.execPath}" "${RUNTIME}"`;

/** A broker whose own sessions run on the scripted runtime; `log` is the runtime's SCRIPTED_LOG_FILE (its pid). */
async function broker(t, { config = {}, command = quoted, env = {} } = {}) {
  const log = file("runtime.log");
  const envFile = file("runtime-env.log");
  const b = await startBroker(t, {
    config: { copilotCommand: command, ...config },
    env: { SCRIPTED_SCENARIO: SCENARIO, COPILOT_HOME: file("home"), COPILOT_RELAY_SDK_MODULE: SDK, SCRIPTED_LOG_FILE: log, SCRIPTED_ENV_FILE: envFile, ...env },
  });
  const events = listen(t, b.url);
  const call = async (method, route, body) => {
    const r = await fetch(`${b.url}${route}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const health = async () => (await fetch(`${b.url}/health`)).json();
  /** The pid of the runtime process (not the shell that started it), once it has read a message. */
  const runtimePid = async () => {
    await until(() => existsSync(log) && readFileSync(log, "utf8").trim(), "the runtime's log");
    return JSON.parse(readFileSync(log, "utf8").split("\n")[0]).pid;
  };
  const runtimeEnv = () => readFileSync(envFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { ...b, events, call, health, runtimePid, runtimeEnv };
}

/** Every event of the broker's /events stream (the history it sends first, then the live ones), until the test ends. */
function listen(t, url) {
  const seen = [];
  const ac = new AbortController();
  t.after(() => ac.abort());
  (async () => {
    const res = await fetch(`${url}/events`, { signal: ac.signal });
    const decoder = new TextDecoder();
    let buf = "";
    for await (const bytes of res.body) {
      buf += decoder.decode(bytes, { stream: true });
      let end;
      while ((end = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, end).split("\n").find((l) => l.startsWith("data: "));
        buf = buf.slice(end + 2);
        if (!line) continue;
        const ev = JSON.parse(line.slice("data: ".length));
        if (ev.type === "hello") seen.push(...ev.history);
        else seen.push(ev);
      }
    }
  })().catch(() => {});
  const of = (type, agent) => seen.filter((e) => e.type === type && (!agent || e.agent === agent));
  return { seen, of, wait: (pred, what, ms) => until(() => seen.some(pred), what, ms) };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
/** Kills the runtime if a test left it alive (it must not outlive the test run). */
const reap = (t, pid) => t.after(() => alive(pid) && process.kill(pid, "SIGKILL"));

test("a session made on the page runs a prompt on the runtime: chunks and turn_end on /events, the count in /health", async (t) => {
  const b = await broker(t, { config: { autoApproveTools: ["release_session", "relay-list_sessions", "bash"] } });
  assert.match(b.stderr(), /autoApproveTools: "bash" is not a relay tool/);
  assert.doesNotMatch(b.stderr(), /autoApproveTools: "(release_session|relay-list_sessions)"/);

  const made = await b.call("POST", "/api/sessions", { name: "bob", role: "a tester", model: " gpt-test " });
  assert.equal(made.status, 201);
  const { name, key, kind } = made.body;
  assert.equal(kind, "broker");
  assert.match(key, /^broker:bob:/);
  reap(t, await b.runtimePid());
  assert.equal((await b.health()).brokerSessions, 1);
  assert.equal((await b.health()).acpSessions, 1);
  assert.deepEqual(b.runtimeEnv().at(-1), { COPILOT_RELAY_MANAGED: "1" });

  assert.equal((await b.call("POST", "/api/send", { to: name, text: "hello" })).status, 204);
  await b.events.wait((e) => e.type === "turn_end" && e.agent === name, "the turn's end");
  assert.equal(b.events.of("chunk", name).map((e) => e.text).join(""), "Answer to hello.");
  assert.deepEqual(b.events.of("turn_end", name).map((e) => e.stopReason), ["end_turn"]);
  assert.deepEqual(b.events.of("status", name).map((e) => e.state), ["idle", "working", "idle"]);
  assert.equal(b.events.of("status", name)[0].sessionId.length > 0, true);

  // closed on the page: its column goes, the count with it
  assert.equal((await b.call("DELETE", `/api/sessions?name=${encodeURIComponent(name)}`)).status, 204);
  await b.events.wait((e) => e.type === "peer_removed", "the removal");
  assert.deepEqual(b.events.of("peer_removed").map((e) => [e.key, e.kind, e.reason]), [[key, "broker", "user"]]);
  assert.equal((await b.health()).brokerSessions, 0);
});

test("permissions: the card and its answer on the page, a relay tool approved by the config, another relay tool asked", async (t) => {
  const b = await broker(t, { config: { autoApproveTools: ["release_session"] } });
  const { name } = (await b.call("POST", "/api/sessions", { name: "ann" })).body;
  reap(t, await b.runtimePid());

  // a shell tool: the card, an option it lacks (refused, the card stays), then Allow for this session
  await b.call("POST", "/api/send", { to: name, text: "perm" });
  await b.events.wait((e) => e.type === "permission" && e.agent === name, "the card");
  const [card] = b.events.of("permission", name);
  assert.equal(card.relay, false);
  assert.deepEqual(card.options.map((o) => o.optionId), ["allow_once", "allow_session", "reject_once"]);
  assert.equal((await b.call("POST", "/api/permission", { agent: name, reqId: card.reqId, optionId: "allow_always" })).status, 404);
  assert.deepEqual(b.events.of("permission_done"), []);
  assert.equal((await b.call("POST", "/api/permission", { agent: name, reqId: card.reqId, optionId: "allow_session" })).status, 204);
  await b.events.wait((e) => e.type === "turn_end", "the turn's end");
  assert.deepEqual(b.events.of("permission_done").map((e) => e.reqId), [card.reqId]);
  assert.equal(b.events.of("chunk", name).map((e) => e.text).join(""), "Removed.");
  assert.equal((await b.call("POST", "/api/permission", { agent: name, reqId: card.reqId, optionId: "allow_once" })).status, 404, "answered already");

  // a relay tool the config names: no card, the tool ran on the broker's MCP endpoint
  await b.call("POST", "/api/send", { to: name, text: "release_session nobody" });
  await until(() => b.events.of("turn_end", name).length === 2, "the second turn");
  assert.equal(b.events.of("permission", name).length, 1, "no card for release_session");
  const reply = b.events.of("chunk", name).slice(1).map((e) => e.text).join("");
  assert.ok(reply.length > 0 && !reply.includes("scripted runtime"), `the relay tool answered: ${reply}`);

  // a relay tool it does not name: the card, marked relay; denied on the page
  await b.call("POST", "/api/send", { to: name, text: "adopt_session nobody" });
  await until(() => b.events.of("permission", name).length === 2, "the second card");
  const relayCard = b.events.of("permission", name)[1];
  assert.equal(relayCard.relay, true);
  assert.equal(relayCard.tool, "adopt_session");
  assert.equal((await b.call("POST", "/api/permission", { agent: name, reqId: relayCard.reqId, optionId: "reject_once" })).status, 204);
  await until(() => b.events.of("turn_end", name).length === 3, "the third turn");
  assert.deepEqual(b.events.of("permission_done").map((e) => e.reqId), [card.reqId, relayCard.reqId]);
});

test("Stop on the page: the turn ends cancelled", async (t) => {
  const b = await broker(t);
  const { name } = (await b.call("POST", "/api/sessions", { name: "cy" })).body;
  reap(t, await b.runtimePid());
  await b.call("POST", "/api/send", { to: name, text: "wait" });
  await b.events.wait((e) => e.type === "chunk" && e.agent === name, "the first chunk");
  assert.equal((await b.call("POST", "/api/cancel", { agent: name })).status, 204);
  await b.events.wait((e) => e.type === "turn_end" && e.agent === name, "the turn's end");
  assert.deepEqual(b.events.of("turn_end", name).map((e) => e.stopReason), ["cancelled"]);
  await b.events.wait((e) => e.type === "status" && e.agent === name && e.state === "idle" && b.events.of("status", name).length > 2, "idle again");
});

test("the runtime dying ends the session: the reason as a line, then removed with the reason exited", async (t) => {
  const b = await broker(t);
  const { name, key } = (await b.call("POST", "/api/sessions", { name: "dee" })).body;
  const pid = await b.runtimePid();
  reap(t, pid);
  process.kill(pid, "SIGKILL");
  await b.events.wait((e) => e.type === "peer_removed" && e.key === key, "the removal");
  assert.deepEqual(b.events.of("peer_removed").map((e) => [e.key, e.reason]), [[key, "exited"]]);
  assert.deepEqual(b.events.of("status", name).map((e) => e.state), ["idle", "exited"]);
  const lines = b.events.of("system").filter((e) => e.key === key).map((e) => e.text);
  assert.equal(lines.filter((l) => l.startsWith(`${name}: Copilot stopped`)).length, 1, lines.join("\n"));
  assert.equal((await b.health()).brokerSessions, 0);
  // a new session starts a new runtime
  const again = await b.call("POST", "/api/sessions", { name: "dee" });
  assert.equal(again.status, 201);
});

test("a runtime that cannot start: the page gets 502 with the reason, and no session is left", async (t) => {
  const b = await broker(t, { command: `${quoted} --signed-out` });
  const made = await b.call("POST", "/api/sessions", { name: "eve" });
  assert.equal(made.status, 502);
  assert.match(made.body.error, /^Failed to start eve.*not signed in/s);
  assert.equal((await b.health()).brokerSessions, 0);
  // the event comes over the /events stream, which may be behind the answer (it was on Linux CI)
  await b.events.wait((e) => e.type === "peer_removed", "the peer_removed event");
  assert.deepEqual(b.events.of("peer_removed").map((e) => e.reason), ["user"]);
});

// the test double's path stands for the package: a checkout pulled without `npm ci` has none, or a broken one (a
// package without its files, a missing dependency: the module fails to load)
const BROKEN_SDKS = {
  "a missing file": () => file("no-sdk.mjs"),
  "a folder": () => {
    const dir = file("sdk-folder");
    mkdirSync(dir);
    return dir;
  },
  "a module that fails to load": () => {
    const f = file("broken-sdk.mjs");
    writeFileSync(f, 'import "./no-such-dependency.mjs";\nexport const CopilotClient = null;\n');
    return f;
  },
};
for (const [what, make] of Object.entries(BROKEN_SDKS)) {
  test(`a broker with ${what} for the Copilot SDK refuses sessions with the install command, starts no runtime, and holds no command failure`, async (t) => {
    const b = await broker(t, { env: { COPILOT_RELAY_SDK_MODULE: make() } });
    for (const name of ["gus", "gus"]) {
      const made = await b.call("POST", "/api/sessions", { name });
      assert.equal(made.status, 503);
      assert.match(made.body.error, /^The Copilot SDK is not installed: run `npm ci --omit=optional --ignore-scripts` in .+, then restart the broker\.$/);
      assert.doesNotMatch(made.body.error, /Could not start|Failed to start|runtime/);
    }
    assert.equal((await b.health()).brokerSessions, 0);
    assert.deepEqual(b.events.of("peer_removed"), [], "no session was made");
    assert.throws(() => b.runtimeEnv(), /ENOENT/, "the Copilot command was never started");
    // the warning at the start names the reason and the restart
    assert.match(b.stderr(), /\[broker\] The Copilot SDK is not installed: .*, then restart the broker\. \(.+\) The broker's own sessions are refused until then\./);
  });
}

test("the broker approves by itself only a card of its own relay server (relay: true), never by the tool's name alone", () => {
  // a repository's own MCP server called "relay" gives the same tool names: its card must wait for the page
  const server = readFileSync(path.join(HERE, "..", "..", "server.mjs"), "utf8").replace(/\r\n/g, "\n");
  const wire = server.slice(server.indexOf("function wireAgent("), server.indexOf("\n}\n", server.indexOf("function wireAgent(")));
  const approvals = [...wire.matchAll(/answerPermission\(/g)];
  assert.equal(approvals.length, 1, "one approval path");
  assert.match(wire, /\n    if \(p\.relay && AUTO_APPROVE\.names\.has\(p\.tool\)\) \{\n\s+const opt = p\.options\?\.find\(\(o\) => o\.kind === "allow_once"\);\n\s+if \(opt && agent\.answerPermission\(p\.reqId, opt\.optionId\)\) return;/);
});

// W6: a runtime that does not watch its stdin (as the real CLI is assumed to) is started through the shell; on
// Windows only the shell dies with the broker, so the broker must kill the runtime before it exits.
for (const [label, env] of [
  ["after the runtime stopped", {}],
  ["with no time to wait (killed synchronously)", { COPILOT_RELAY_SHUTDOWN_WAIT_MS: "0" }],
]) {
  test(`W6: the runtime ends with the broker, ${label}`, async (t) => {
    const b = await broker(t, { command: `${quoted} ${isWin ? "< NUL" : "< /dev/null"}`, env });
    const made = await b.call("POST", "/api/sessions", { name: "fay" });
    assert.equal(made.status, 201);
    const pid = await b.runtimePid();
    reap(t, pid);
    assert.equal(alive(pid), true);
    const r = await fetch(`${b.url}/api/shutdown`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 200);
    await r.text();
    await b.exited;
    await until(() => !alive(pid), "the runtime's end", 2000);
  });
}

