// Tests for src/sdk-agent.mjs, the broker's own Copilot sessions, on the fake SDK (fixtures/sdk/scripted-sdk.mjs) and
// the scripted runtime (fixtures/sdk/scripted-runtime.mjs) as a real child process, started through the real
// createCopilotRuntime as server.mjs starts it. The orders the scripted runtime cannot be told to produce are in
// sdk-agent-orders.test.mjs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCopilotRuntime } from "../copilot-runtime.mjs";
import { CANCELLED_TEXT } from "../backend/sdk-events.mjs";
import { CLIENT_NAME, SdkAgent } from "../../src/sdk-agent.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures", "sdk");
const RUNTIME = path.join(FIXTURES, "scripted-runtime.mjs");
const SDK = path.join(FIXTURES, "scripted-sdk.mjs");
const sdk = () => import(pathToFileURL(SDK).href);
const command = (...flags) => [`"${process.execPath}"`, `"${RUNTIME}"`, ...flags].join(" ");

const tmp = mkdtempSync(path.join(os.tmpdir(), "sdk-agent-"));
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
let dirs = 0;
const fresh = (name = "work") => {
  const dir = path.join(tmp, `${name}-${++dirs}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function scenarioFile(source) {
  const file = path.join(tmp, `scenario-${++dirs}.mjs`);
  writeFileSync(file, `export default ${source};\n`);
  return file;
}

// The prompts by their text (the n-th send of a session plays prompts(text, n)):
//   "wait"       a chunk, a long pause, a chunk (for Stop and close during a turn)
//   "slow"       a chunk, a short pause, a chunk
//   "perm"       a shell tool that asks, then its completion and a reply
//   "perm wait"  a shell tool that asks, then a long pause
//   "relay"      a relay tool of the session's own server that asks, then a long pause
//   "sub"        a sub-agent's tool and text, then the root's text
//   anything else "Answer to <text>." in two chunks
const PROMPTS = `(text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
    const shell = { toolCallId: "t" + n, title: "rm x", kind: "execute", status: "pending" };
    if (text === "wait") return [chunk("Working"), { wait: 10000 }, chunk(" done."), { end: "end_turn" }];
    if (text === "slow") return [chunk("Slow"), { wait: 300 }, chunk(" answer."), { end: "end_turn" }];
    if (text === "perm") return [{ u: { sessionUpdate: "tool_call", ...shell } }, { perm: shell }, { u: { sessionUpdate: "tool_call_update", toolCallId: "t" + n, status: "completed" } }, chunk("Removed."), { end: "end_turn" }];
    if (text === "perm wait") return [{ u: { sessionUpdate: "tool_call", ...shell } }, { perm: shell }, { wait: 10000 }, chunk("Removed."), { end: "end_turn" }];
    if (text === "relay") {
      const call = { toolCallId: "r" + n, title: "relay-send_message", kind: "other", status: "pending", rawInput: { to: "alice", text: "hi" } };
      return [{ u: { sessionUpdate: "tool_call", ...call } }, { perm: call }, { wait: 10000 }, { end: "end_turn" }];
    }
    if (text === "sub") {
      return [
        { e: { type: "tool.execution_start", agentId: "sub-1", data: { toolCallId: "s" + n, toolName: "bash", arguments: { command: "ls" }, shellToolInfo: {} } } },
        { e: { type: "assistant.message_delta", agentId: "sub-1", data: { messageId: "sm" + n, deltaContent: "Sub-agent text." } } },
        { e: { type: "tool.execution_complete", agentId: "sub-1", data: { toolCallId: "s" + n, success: true, result: { content: "ok" } } } },
        chunk("Root text."),
        { end: "end_turn" },
      ];
    }
    return [chunk("Answer to "), chunk(text + "."), { end: "end_turn" }];
  }`;
const SCENARIO = scenarioFile(`{ prompts: ${PROMPTS} }`);

/** The client of a lease, with every event the SDK hands a session recorded in `raw` (before the agent sees it). */
function tap(client, raw) {
  return new Proxy(client, {
    get(target, key) {
      if (key === "createSession") return (options) => target.createSession({ ...options, events: { ...options.events, onEvent: (e) => (raw.push(e), options.events.onEvent(e)) } });
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * A runtime of its own (createCopilotRuntime on the fake SDK), a fresh COPILOT_HOME and the scenario in the runtime's
 * environment (it copies the environment when it spawns, so both are set until the test ends). Every lease is
 * recorded. The agents are stopped and the runtime with them when the test ends.
 */
async function setup(t, { scenario = SCENARIO, flags = [] } = {}) {
  const env = { SCRIPTED_SCENARIO: scenario, COPILOT_HOME: fresh("home") };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const rt = createCopilotRuntime({ loadSdk: sdk, killGraceMs: 500 });
  const raw = [];
  const leases = [];
  const runtime = {
    async acquire(c) {
      const l = await rt.acquire(c);
      const lease = { ...l, released: false, client: tap(l.client, raw) };
      lease.release = () => ((lease.released = true), l.release());
      leases.push(lease);
      return lease;
    },
  };
  const agents = [];
  t.after(async () => {
    for (const a of agents) a.stop();
    await rt.stopAll();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const make = (o = {}) => {
    const cwd = o.cwd ?? fresh();
    const agent = new SdkAgent({
      name: "bob-1a2b3c", role: "ROLE TEXT", cwd, relay: { url: "http://127.0.0.1:9/mcp?peer=broker%3Abob" }, runtime,
      command: command(...flags), cancelWaitMs: 500, settleWaitMs: 500, ...o,
    });
    agents.push(agent);
    return { agent, rec: record(agent), cwd };
  };
  return { rt, raw, leases, make, home: env.COPILOT_HOME };
}

/** What an agent emits, in order: [event, payload]. */
function record(agent) {
  const seen = [];
  for (const kind of ["status", "update", "queue", "turn_end", "permission", "permission_done", "notice", "error", "log"]) agent.on(kind, (p) => seen.push([kind, p]));
  const of = (kind) => seen.filter(([k]) => k === kind).map(([, p]) => p);
  return {
    seen,
    of,
    wait: (pred, what, ms) => until(() => seen.some(([k, p]) => pred(k, p)), what, ms),
    count: (kind) => of(kind).length,
    text: () => of("update").filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(""),
  };
}
const userMessages = (raw) => raw.filter((e) => e.type === "user.message" && !e.agentId);

test("start: the session's options, then idle with the session id", async (t) => {
  const s = await setup(t);
  const { agent, rec, cwd } = s.make({ model: "gpt-test" });
  const id = await agent.start();
  assert.equal(id, `scripted-${path.basename(cwd)}`);
  assert.equal(agent.sessionId, id);
  assert.deepEqual(rec.of("status"), [{ state: "idle", sessionId: id }]);
  const stored = JSON.parse(readFileSync(path.join(s.home, "session-state", id, "scripted-runtime.json"), "utf8"));
  const o = stored.starts[0].options; // as the fake SDK sends them: handlers as flags
  assert.equal(o.clientName, CLIENT_NAME);
  assert.equal(o.workingDirectory, cwd);
  assert.equal(o.enableConfigDiscovery, true);
  assert.equal(o.model, "gpt-test");
  assert.deepEqual(o.events, { streaming: true, includeSubAgentStreamingEvents: false });
  assert.equal(o.permissions.request, true);
  assert.deepEqual(o.mcp, { servers: { relay: { type: "http", url: "http://127.0.0.1:9/mcp?peer=broker%3Abob", headers: {}, tools: ["*"] } } });
  // the role text is an appended system message, not a prefix of the first prompt (design 5.2)
  assert.deepEqual(o.systemMessage, { mode: "append", content: "ROLE TEXT" });
  assert.equal(o.interaction, undefined);
});

test("start without a model leaves the model to the account", async (t) => {
  const s = await setup(t);
  const { agent } = s.make();
  const id = await agent.start();
  const stored = JSON.parse(readFileSync(path.join(s.home, "session-state", id, "scripted-runtime.json"), "utf8"));
  assert.equal("model" in stored.starts[0].options, false);
});

test("a streamed turn: working, the chunks, end_turn, idle; the prompt goes as it was typed", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  assert.equal(agent.enqueue("hello"), true);
  await rec.wait((k) => k === "turn_end", "the turn's end");
  assert.equal(rec.text(), "Answer to hello.");
  assert.deepEqual(rec.of("turn_end"), ["end_turn"]);
  assert.deepEqual(rec.of("status").map((x) => x.state), ["idle", "working", "idle"]);
  assert.deepEqual(rec.of("queue"), [1, 0]);
  const [m] = userMessages(s.raw);
  assert.equal(m.data.content, "hello"); // no role prefix
  assert.ok(m.data.clientTurnId, "the prompt was sent with a clientTurnId");
  assert.deepEqual(rec.of("error"), []);
});

test("the queue: one prompt with the runtime at a time, in order", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  agent.enqueue("slow");
  agent.enqueue("a");
  agent.enqueue("b");
  assert.deepEqual(rec.of("queue"), [1, 0, 1, 2]);
  await until(() => rec.count("turn_end") === 3, "three turns");
  assert.equal(rec.text(), "Slow answer.Answer to a.Answer to b.");
  assert.deepEqual(rec.of("turn_end"), ["end_turn", "end_turn", "end_turn"]);
  // each was sent after the turn before it ended: the runtime never queued one
  assert.deepEqual(userMessages(s.raw).map((e) => [e.data.content, e.data.delivery]), [["slow", "idle"], ["a", "idle"], ["b", "idle"]]);
  assert.equal(rec.of("status").at(-1).state, "idle");
});

test("a message that arrives during the start is sent once the session is there", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  const started = agent.start();
  assert.equal(agent.enqueue("early"), true);
  await started;
  await rec.wait((k) => k === "turn_end", "the turn's end");
  assert.equal(rec.text(), "Answer to early.");
});

test("a permission is shown with the card's options and answered each way", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  const answers = [["allow_once", "approved"], ["allow_session", "approved-for-session"], ["reject_once", "denied-interactively-by-user"], [null, "denied-interactively-by-user"]];
  for (const [i, [optionId, result]] of answers.entries()) {
    agent.enqueue("perm");
    await until(() => rec.count("permission") === i + 1, `permission ${i + 1}`);
    const p = rec.of("permission")[i];
    assert.match(p.reqId, /^bob-1a2b3c:/);
    assert.equal(p.toolCall.title, "rm x");
    assert.deepEqual(p.options.map((o) => [o.optionId, o.name]), [["allow_once", "Allow once"], ["allow_session", "Allow for this session"], ["reject_once", "Deny"]]);
    assert.equal(p.relay, false);
    assert.equal("tool" in p, false);
    assert.equal(agent.answerPermission(p.reqId, optionId), true);
    assert.equal(agent.answerPermission(p.reqId, "allow_once"), false, "answered already");
    await until(() => rec.count("turn_end") === i + 1, `turn ${i + 1}`);
    const completed = s.raw.filter((e) => e.type === "permission.completed");
    assert.equal(completed[i].data.result.kind, result);
  }
  // answered from the page: no permission_done from the agent (the route sends it)
  assert.deepEqual(rec.of("permission_done"), []);
});

test("an option the card lacks and an unknown request are refused; the card stays open", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  agent.enqueue("perm");
  await rec.wait((k) => k === "permission", "the card");
  const [p] = rec.of("permission");
  assert.equal(agent.answerPermission(p.reqId, "allow_always"), false);
  assert.equal(agent.answerPermission("bob-1a2b3c:nope", "allow_once"), false);
  await sleep(100);
  assert.equal(s.raw.filter((e) => e.type === "permission.completed").length, 0, "the request is still open");
  assert.equal(agent.answerPermission(p.reqId, "allow_once"), true);
  await rec.wait((k) => k === "turn_end", "the turn's end");
});

test("a request the runtime completes (Stop) ends its card with permission_done", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  agent.enqueue("perm wait");
  await rec.wait((k) => k === "permission", "the card");
  const [p] = rec.of("permission");
  await agent.cancel();
  await rec.wait((k) => k === "turn_end", "the turn's end");
  assert.deepEqual(rec.of("permission_done"), [{ reqId: p.reqId }]);
  assert.deepEqual(rec.of("turn_end"), ["cancelled"]);
  assert.equal(agent.answerPermission(p.reqId, "allow_once"), false);
});

test("a card of the session's own relay server is marked relay, with the tool's bare name", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  agent.enqueue("relay");
  await rec.wait((k) => k === "permission", "the card");
  const [p] = rec.of("permission");
  assert.equal(p.relay, true);
  assert.equal(p.tool, "send_message");
  assert.equal(p.toolCall.title, "relay-send_message");
  assert.equal(agent.answerPermission(p.reqId, "allow_once"), true);
  await until(() => s.raw.some((e) => e.type === "permission.completed"), "the answer");
  assert.equal(s.raw.find((e) => e.type === "permission.completed").data.result.kind, "approved");
});

test("a sub-agent's text is not forwarded, its tool card is", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  agent.enqueue("sub");
  await rec.wait((k) => k === "turn_end", "the turn's end");
  assert.ok(s.raw.some((e) => e.type === "assistant.message_delta" && e.agentId === "sub-1"), "the runtime sent the sub-agent's text");
  assert.equal(rec.text(), "Root text.");
  const card = rec.of("update").find((u) => u.sessionUpdate === "tool_call");
  assert.equal(card.toolCallId, "s0");
  assert.equal(card._meta["github.com/copilot"].agentId, "sub-1");
});

test("Stop during a turn: the turn ends cancelled, and the next queued prompt runs after the abort", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  agent.enqueue("wait");
  agent.enqueue("after");
  await until(() => rec.text().includes("Working"), "the first chunk");
  const stopped = agent.cancel();
  assert.equal(await agent.cancel(), undefined, "a second Stop does nothing");
  await stopped;
  await until(() => rec.count("turn_end") === 2, "both turns");
  assert.deepEqual(rec.of("turn_end"), ["cancelled", "end_turn"]);
  assert.ok(rec.text().includes(CANCELLED_TEXT), "the line a Stop shows");
  assert.ok(rec.text().endsWith("Answer to after."));
  const abort = s.raw.findIndex((e) => e.type === "abort");
  const next = s.raw.findIndex((e) => e.type === "user.message" && e.data.content === "after");
  assert.ok(abort >= 0 && abort < next, "the queued prompt went out after the abort");
  assert.equal(s.raw.filter((e) => e.type === "abort").length, 1);
  assert.equal(rec.of("status").at(-1).state, "idle");
});

test("Stop while a send() has not answered: the runtime cuts it off, the prompt ends cancelled, the queue goes on", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ sendDelay: 1500, prompts: ${PROMPTS} }`) });
  const { agent, rec } = s.make();
  await agent.start();
  agent.enqueue("first");
  agent.enqueue("second");
  await sleep(100); // the first send() is being admitted
  await agent.cancel();
  assert.deepEqual(rec.of("turn_end"), ["cancelled"]);
  await until(() => rec.count("turn_end") === 2, "the second turn", 8000);
  assert.deepEqual(rec.of("turn_end"), ["cancelled", "end_turn"]);
  assert.equal(rec.text(), "Answer to second.");
  assert.deepEqual(userMessages(s.raw).map((e) => e.data.content), ["second"], "the first message never ran");
  assert.deepEqual(rec.of("error"), []);
});

test("close with a full queue: nothing more is sent, nothing more is emitted, the lease is given back", async (t) => {
  const s = await setup(t);
  const { agent, rec } = s.make();
  await agent.start();
  agent.enqueue("wait");
  agent.enqueue("a");
  agent.enqueue("b");
  await until(() => rec.text().includes("Working"), "the first chunk");
  const seen = rec.seen.length;
  agent.stop();
  assert.equal(agent.enqueue("late"), false);
  await sleep(300);
  assert.deepEqual(rec.seen.slice(seen).filter(([k]) => k !== "log"), [["queue", 0]]);
  assert.deepEqual(userMessages(s.raw).map((e) => e.data.content), ["wait"]);
  assert.equal(s.leases[0].released, true);
  agent.stop(); // twice: nothing
});

test("the runtime dying ends every session on it: the reason once, then exited", async (t) => {
  const s = await setup(t);
  const one = s.make();
  const two = s.make();
  await one.agent.start();
  await two.agent.start();
  one.agent.enqueue("wait"); // a prompt runs in one of them only
  await until(() => one.rec.text().includes("Working"), "the first chunk");
  const { pid } = await s.leases[0].client.getStatus();
  process.kill(pid);
  for (const { agent, rec } of [one, two]) {
    await rec.wait((k, p) => k === "status" && p.state === "exited", "the exit");
    assert.equal(rec.count("error"), 1);
    assert.match(rec.of("error")[0].message, /^Copilot stopped/);
    assert.deepEqual(rec.of("turn_end"), []);
    assert.equal(agent.enqueue("after"), false);
    agent.stop(); // on an agent that exited: nothing
  }
  await sleep(100);
  assert.equal(one.rec.count("error") + two.rec.count("error"), 2);
  assert.ok(s.leases.every((l) => l.released));
});

test("a start that fails rejects and holds nothing: not signed in", async (t) => {
  const s = await setup(t, { flags: ["--signed-out"] });
  const { agent, rec } = s.make();
  await assert.rejects(agent.start(), /not signed in/);
  assert.deepEqual(rec.of("status"), []);
  assert.equal(s.leases.length, 0);
  assert.equal(agent.enqueue("x"), true, "a failed start does not close the agent; the broker stops it");
  agent.stop();
  assert.equal(agent.enqueue("x"), false);
});

test("a start that fails on the protocol version names both versions and no reader", async (t) => {
  const s = await setup(t, { flags: ["--protocol-version", "3"] });
  const { agent } = s.make();
  await assert.rejects(agent.start(), /this Copilot speaks protocol version 3; version 4 is needed/);
});
