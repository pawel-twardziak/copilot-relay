// Tests for backend/sdk-backend.mjs: the SDK backend on the fake SDK (fixtures/sdk/scripted-sdk.mjs) and the scripted
// runtime (fixtures/sdk/scripted-runtime.mjs), started through the real createCopilotRuntime as the app starts it.
// Where a test needs the SDK to do what the double cannot be told to (a send() that never answers, a session in use
// elsewhere), the lease's client is wrapped; the wrapping is named in the test. The helpers are in
// sdk-backend-helper.mjs; the config options, the context tier, the session's setup and its state after a replay are
// tested in sdk-backend-config.test.mjs.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { IN_USE_TEXT, LOGIN_HINT, needsLogin } from "../backend/sdk-backend.mjs";
import { CANCELLED_TEXT, createTranslator } from "../backend/sdk-events.mjs";
import { SESSION_STATE, TURN_CONTENT } from "../session-updates.mjs";
import { alive, command, created, fresh, record, scenarioFile, settledState, setup as setupWith, sleep, spyRpc, textOf, tmp, until } from "./sdk-backend-helper.mjs";

// The prompts by their text (the n-th send of a session plays prompts(text, n)):
//   "wait"       a chunk, a long pause, a chunk (for Stop and close during a turn)
//   "perm"       a shell tool that asks, then its completion and a reply
//   "perm wait"  a shell tool that asks, then a long pause
//   "relay"      a relay tool of the app's own server that asks (no call is made: tests reject or stop it)
//   "sub"        a sub-agent's tool (its start event as a sub-agent's), whose request has no envelope owner
//   "error"      a prompt that cannot run (fixture error)
//   anything else "Answer to <text>." in two chunks
const SCENARIO_SOURCE = `{
  early: [{ sessionUpdate: "session_info_update", title: "Early title" }],
  prompts: (text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
    const shell = { toolCallId: "t" + n, title: "rm x", kind: "execute", status: "pending" };
    if (text === "wait") return [chunk("Working"), { wait: 10000 }, chunk(" done."), { end: "end_turn" }];
    if (text === "perm") return [{ u: { sessionUpdate: "tool_call", ...shell } }, { perm: shell }, { u: { sessionUpdate: "tool_call_update", toolCallId: "t" + n, status: "completed" } }, chunk("Removed."), { end: "end_turn" }];
    if (text === "perm wait") return [{ u: { sessionUpdate: "tool_call", ...shell } }, { perm: shell }, { wait: 10000 }, chunk("Removed."), { end: "end_turn" }];
    if (text === "relay") {
      const call = { toolCallId: "r" + n, title: "relay-send_message", kind: "other", status: "pending", rawInput: { to: "bob", text: "hi" } };
      return [{ u: { sessionUpdate: "tool_call", ...call } }, { perm: call }, { end: "end_turn" }];
    }
    if (text === "sub") {
      return [
        { e: { type: "tool.execution_start", agentId: "sub-1", data: { toolCallId: "s" + n, toolName: "bash", arguments: { command: "ls" }, shellToolInfo: {} } } },
        { perm: { toolCallId: "s" + n, title: "ls", kind: "execute", status: "pending" } },
        { end: "end_turn" },
      ];
    }
    if (text === "error") return [{ error: "The model is not available." }];
    return [chunk("Answer to "), chunk(text + "."), { end: "end_turn" }];
  },
}`;
const SCENARIO = scenarioFile(SCENARIO_SOURCE);

/** A backend on the double with this file's scenario (sdk-backend-helper.mjs, setup). */
const setup = (t, o = {}) => setupWith(t, { scenario: SCENARIO, ...o });

// ---- create and prompt -----------------------------------------------------------------------------------------

test("create: the options reach the runtime, early events wait for start(), a streamed turn gives the translator's updates", async (t) => {
  const s = await setup(t);
  const relay = () => ({ name: "relay", url: "http://127.0.0.1:1/mcp?peer=x", headers: { h: "1" } });
  const handle = await s.backend.createSession(s.params({ relay, promptText: "Be brief.", tier: "long_context" }));
  assert.match(handle.sessionId, /^scripted-work-/);
  const rec = record(handle);
  await sleep(50);
  assert.deepEqual(rec.seen, [], "nothing before start()");
  const started = await handle.start();
  // the options as read at start (sdk-backend-config.test.mjs tests them); the answer carries them, no update does
  assert.deepEqual(started, { configOptions: handle.configOptions });
  assert.deepEqual(started.configOptions.map((o) => o.id), ["mode", "model", "allow_all"]);
  assert.deepEqual(rec.updates()[0], { sessionUpdate: "session_info_update", title: "Early title" });

  // what the runtime got: the scripted runtime records the options of every create as the fake SDK sends them
  const { starts } = JSON.parse((await import("node:fs")).readFileSync(path.join(process.env.COPILOT_HOME, "session-state", handle.sessionId, "scripted-runtime.json"), "utf8"));
  const o = starts[0].options;
  assert.equal(o.clientName, "copilot-relay-desktop");
  assert.equal(o.enableConfigDiscovery, true);
  assert.deepEqual(o.permissions.request, true);
  assert.deepEqual(o.events, { streaming: true, includeSubAgentStreamingEvents: true });
  assert.deepEqual(o.mcp.servers.relay, { type: "http", url: "http://127.0.0.1:1/mcp?peer=x", headers: { h: "1" }, tools: ["*"] });
  assert.deepEqual(o.inference, { contextTier: "long_context" });
  assert.equal("model" in o, false);
  assert.deepEqual(starts[0].instructions, ["Be brief."]);
  assert.equal(readdirSync(path.join(s.promptRoot, "run")).length, 1, "one prompt folder for the handle");

  assert.equal(await handle.prompt([{ type: "text", text: "hi" }]), "end_turn");
  assert.equal(textOf(rec.updates()), "Answer to hi.");
  const translator = createTranslator();
  // the command list is read after the create (commands.list), not translated from an event
  const fromEvents = rec.updates().filter((u) => u.sessionUpdate !== "available_commands_update");
  assert.deepEqual(fromEvents, s.w.raw.flatMap((e) => translator.push(e).updates));
  assert.equal(handle.busy, false);
  await handle.close();
  assert.deepEqual(readdirSync(path.join(s.promptRoot, "run")), [], "close removes the prompt folder");
  assert.equal(s.leases.every((l) => l.released), true);
});

test("an image block goes out as a blob attachment", async (t) => {
  const s = await setup(t);
  const sent = [];
  s.w.session.send = (target) => (o) => (sent.push(o), target.send(o));
  const { handle } = await created(t, s);
  assert.equal(await handle.prompt([{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "iVBO", uri: pathToFileURL(path.join(tmp, "p.png")).href }]), "end_turn");
  assert.equal(sent[0].prompt, "look");
  assert.deepEqual(sent[0].attachments, [{ type: "blob", data: "iVBO", mimeType: "image/png", displayName: "p.png" }]);
  assert.match(sent[0].clientTurnId, /^[0-9a-f-]{36}$/);
  await assert.rejects(handle.prompt([{ type: "audio" }]), /type audio/);
});

test("two prompts in a row, and two sent without waiting go out one send() at a time", async (t) => {
  const s = await setup(t);
  const log = [];
  s.w.session.send = (target) => async (o) => {
    log.push(`send ${o.prompt}`);
    const id = await target.send(o);
    log.push(`answer ${o.prompt}`);
    return id;
  };
  // "four" may go out while "three" still runs: its interrupt (a mid-turn send, sdk-backend-midturn.test.mjs) is not
  // this test's, so it answers as if the turn had ended in between
  s.w.session.rpc = (target) => ({ ...target.rpc, interruptMainTurn: async () => ({ interrupted: false }) });
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.prompt([{ type: "text", text: "one" }]), "end_turn");
  assert.equal(await handle.prompt([{ type: "text", text: "two" }]), "end_turn");
  log.length = 0;
  const both = [handle.prompt([{ type: "text", text: "three" }]), handle.prompt([{ type: "text", text: "four" }])];
  assert.deepEqual(await Promise.all(both), ["end_turn", "end_turn"]);
  assert.deepEqual(log, ["send three", "answer three", "send four", "answer four"]);
  assert.equal(textOf(rec.updates()), "Answer to one.Answer to two.Answer to three.Answer to four.");
  const ids = new Set(s.w.raw.filter((e) => e.type === "user.message").map((e) => e.data.clientTurnId));
  assert.equal(ids.size, 4, "a fresh clientTurnId per prompt");
});

test("a prompt that cannot run rejects with the runtime's error", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  await assert.rejects(handle.prompt([{ type: "text", text: "error" }]), /The model is not available/);
  assert.equal(await handle.prompt([{ type: "text", text: "after" }]), "end_turn");
});

test("a send() that fails rejects its prompt (sendFailed), and the chain goes on", async (t) => {
  const s = await setup(t);
  let fail = true;
  s.w.session.send = (target) => async (o) => {
    if (fail) {
      fail = false;
      throw new Error("Request session.send failed with message: refused");
    }
    return target.send(o);
  };
  const { handle } = await created(t, s);
  const first = handle.prompt([{ type: "text", text: "one" }]);
  const second = handle.prompt([{ type: "text", text: "two" }]);
  await assert.rejects(first, /refused/);
  assert.equal(await second, "end_turn");
  assert.equal(s.leases.some((l) => l.released), false, "an answer of the runtime is no lost connection");
});

// ---- Stop -------------------------------------------------------------------------------------------------------

test("Stop during a turn: cancelled, the cancellation line, the order clear then abort; the next prompt runs", async (t) => {
  const s = await setup(t);
  const calls = [];
  s.w.session.abort = (target) => () => (calls.push("abort"), target.abort());
  const { handle, rec } = await created(t, s);
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, u) => k === "update" && u.content?.text === "Working", 5000, "the first chunk");
  await handle.cancel();
  assert.equal(await p, "cancelled");
  assert.ok(rec.updates().some((u) => u.content?.text === CANCELLED_TEXT));
  assert.deepEqual(calls, ["abort"]);
  assert.equal(await handle.prompt([{ type: "text", text: "next" }]), "end_turn");
});

test("the cancel gate: queue.clear before abort, prompts queued in the chain settle cancelled at once", async (t) => {
  const s = await setup(t);
  const calls = [];
  s.w.session.abort = (target) => () => (calls.push("abort"), target.abort());
  // the second prompt stays in the runtime's queue: the interrupt of a mid-turn send (sdk-backend-midturn.test.mjs)
  // answers as if the turn had ended in between
  const interruptMainTurn = async () => ({ interrupted: false });
  s.w.session.rpc = (target) => ({ ...target.rpc, interruptMainTurn, queue: { ...target.rpc.queue, clear: () => (calls.push("clear"), target.rpc.queue.clear()) } });
  const { handle, rec } = await created(t, s);
  const running = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, u) => k === "update" && u.content?.text === "Working");
  const waiting = handle.prompt([{ type: "text", text: "queued by the runtime" }]);
  await until(() => s.w.raw.some((e) => e.type === "pending_messages.modified"), 5000, "the runtime's queue");
  const stopping = handle.cancel();
  assert.deepEqual(await Promise.all([running, waiting]), ["cancelled", "cancelled"]);
  await stopping;
  assert.deepEqual(calls, ["clear", "abort"]);
});

test("Stop with nothing running settles nothing and leaves the session usable", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  await handle.cancel();
  await handle.cancel();
  assert.equal(await handle.prompt([{ type: "text", text: "x" }]), "end_turn");
});

test("Stop while a send() answers late: the cancel waits for it, the prompt is cancelled", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), sendDelay: 400 }`) });
  const { handle } = await created(t, s);
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await sleep(50);
  const t0 = Date.now();
  await handle.cancel();
  assert.ok(Date.now() - t0 >= 250, "it waited for the send under way");
  assert.equal(await p, "cancelled");
  assert.equal(await handle.prompt([{ type: "text", text: "x" }]), "end_turn");
});

test("Stop while a send() takes longer than the wait: the clear cuts it off, the prompt is cancelled", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), sendDelay: 3000 }`), cancelWaitMs: 200 });
  const { handle } = await created(t, s);
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await sleep(50);
  const t0 = Date.now();
  await handle.cancel();
  assert.ok(Date.now() - t0 < 2000, "the wait is bounded");
  assert.equal(await p, "cancelled");
});

test("Stop while a send() never answers: the wait gives up on it, the prompt is cancelled, the next prompt goes out", async (t) => {
  const s = await setup(t, { cancelWaitMs: 200 });
  let calls = 0;
  s.w.session.send = (target) => (o) => (++calls === 1 ? new Promise(() => {}) : target.send(o));
  const { handle } = await created(t, s);
  const stuck = handle.prompt([{ type: "text", text: "one" }]);
  const behind = handle.prompt([{ type: "text", text: "two" }]);
  await sleep(50);
  await handle.cancel();
  assert.deepEqual(await Promise.all([stuck, behind]), ["cancelled", "cancelled"]);
  assert.equal(calls, 1, "nothing else was sent while the send was under way");
  assert.equal(await handle.prompt([{ type: "text", text: "three" }]), "end_turn");
  assert.equal(calls, 2);
});

test("close while a send() never answers: the prompt rejects, the link ends", async (t) => {
  const s = await setup(t);
  s.w.session.send = () => () => new Promise(() => {});
  const { handle } = await created(t, s);
  const stuck = handle.prompt([{ type: "text", text: "one" }]);
  await sleep(50);
  assert.equal(await settledState(stuck), "pending");
  await handle.close();
  await assert.rejects(stuck, /closed/);
});

test("a listener that throws cuts nothing short: the turn rules and the signals of that event still run", async (t) => {
  const s = await setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const handle = await s.backend.createSession(s.params());
  const rec = record(handle);
  // main's listener throws on the early title (held until start()) and on the echo of the user's message
  handle.on("update", (u) => {
    if (u.sessionUpdate === "session_info_update" || u.sessionUpdate === "user_message_chunk") throw new Error("listener");
  });
  handle.on("permission", () => {
    throw new Error("listener");
  });
  await handle.start();
  assert.equal(await handle.prompt([{ type: "text", text: "hi" }]), "end_turn", "the user.message reached the turn rules");
  assert.equal(textOf(rec.updates()), "Answer to hi.");
  const { p, card } = await asking(handle, rec);
  assert.equal(handle.pendingPermissions, 1, "the card's entry was kept although its listener threw");
  handle.answerPermission(card.reqId, "allow_once");
  assert.equal(await p, "end_turn");
  assert.ok(warn.mock.calls.some((c) => /a listener of "update" threw/.test(c.arguments[0])));
});

test("a listener that throws on a live event held during an open: no uncaught error, later events still come", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  t.mock.method(console, "warn", () => {});
  s.w.session.getEvents = (target) => async () => {
    await target.rpc.name.set({ name: "Live title" });
    await sleep(100);
    return target.getEvents();
  };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  const rec = record(handle);
  handle.on("update", (u) => {
    if (u.sessionUpdate === "session_info_update") throw new Error("listener");
  });
  await handle.start();
  await rec.wait((k, u) => k === "update" && u.sessionUpdate === "session_info_update", 5000, "the live title");
  assert.equal(await handle.prompt([{ type: "text", text: "third" }]), "end_turn", "the handle holds no more");
  assert.match(textOf(rec.updates()), /Answer to third\.$/);
});

test("a request a hook of Copilot answered gives no card and no entry", async (t) => {
  const s = await setup(t, {
    scenario: scenarioFile(`{ prompts: [[
      { e: { type: "permission.requested", data: { requestId: "h1", resolvedByHook: true, permissionRequest: { kind: "shell", toolCallId: "t1", fullCommandText: "ls", commands: [{ identifier: "ls" }] } } } },
      { u: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Done." } } },
      { end: "end_turn" },
    ]] }`),
  });
  const warn = t.mock.method(console, "warn", () => {});
  const { handle, rec } = await created(t, s);
  assert.equal(await handle.prompt([{ type: "text", text: "x" }]), "end_turn");
  assert.ok(s.w.raw.some((e) => e.type === "permission.requested" && e.data.resolvedByHook));
  assert.deepEqual(rec.of("permission"), []);
  assert.equal(handle.pendingPermissions, 0);
  assert.deepEqual(warn.mock.calls.map((c) => c.arguments[0]), []);
});

test("a getEvents() that fails with a lost connection tells the lease: every handle ends", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  const other = await created(t, s);
  s.w.session.getEvents = () => async () => {
    throw new Error("Connection is disposed.");
  };
  // the connection is gone: the runtime's confirming ping fails too (the property lands on the shared raw client)
  s.leases[0].client.ping = async () => {
    throw new Error("Connection is disposed.");
  };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  await assert.rejects(handle.start(), /disposed/);
  await other.rec.wait((k) => k === "exit", 5000, "the other handle's exit");
});

// ---- permissions --------------------------------------------------------------------------------------------------

/** Starts a prompt that asks, and gives the prompt and its card. */
async function asking(handle, rec, text = "perm") {
  const n = rec.of("permission").length;
  const p = handle.prompt([{ type: "text", text }]);
  await rec.wait(() => rec.of("permission").length > n, 5000, "a card");
  return { p, card: rec.of("permission").at(-1) };
}
const completed = (s, requestId) => s.w.raw.find((e) => e.type === "permission.completed" && e.data.requestId === requestId);

test("a card, answered each way: once, for the session, deny, dismissed", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  for (const [optionId, kind] of [["allow_once", "approved"], ["allow_session", "approved-for-session"], ["reject_once", "denied-interactively-by-user"], [null, "denied-interactively-by-user"]]) {
    const { p, card } = await asking(handle, rec);
    assert.equal(card.toolCall.kind, "execute");
    assert.equal(card.relay, false);
    assert.deepEqual(card.options.map((o) => o.optionId), ["allow_once", "allow_session", "reject_once"]);
    assert.equal(handle.pendingPermissions, 1);
    assert.equal(handle.answerPermission(card.reqId, optionId), true, String(optionId));
    assert.equal(handle.pendingPermissions, 0);
    assert.equal(await p, "end_turn");
    assert.equal(completed(s, card.reqId).data.result.kind, kind, String(optionId));
  }
  const session = s.w.raw.find((e) => e.type === "permission.completed" && e.data.result.kind === "approved-for-session");
  assert.deepEqual(session.data.result.approval, { kind: "commands", commandIdentifiers: ["rm"] });
});

test("reject with feedback (task 4.6): the runtime gets the text with the reject; a blank one is a plain reject", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const why = await asking(handle, rec);
  assert.equal(handle.answerPermission(why.card.reqId, "reject_once", " Do not delete x; move it to old/. "), true);
  assert.equal(await why.p, "end_turn");
  const blank = await asking(handle, rec);
  assert.equal(handle.answerPermission(blank.card.reqId, "reject_once", "  "), true);
  assert.equal(await blank.p, "end_turn");
  // what the double got, as it records every answer (scripted-runtime.json `answers`)
  const file = path.join(process.env.COPILOT_HOME, "session-state", handle.sessionId, "scripted-runtime.json");
  const { answers } = JSON.parse((await import("node:fs")).readFileSync(file, "utf8"));
  assert.deepEqual(answers, [
    { requestId: why.card.reqId, result: { kind: "reject", feedback: "Do not delete x; move it to old/." }, settled: true },
    { requestId: blank.card.reqId, result: { kind: "reject" }, settled: true },
  ]);
  assert.deepEqual(completed(s, why.card.reqId).data.result, { kind: "denied-interactively-by-user", feedback: "Do not delete x; move it to old/." });
  assert.deepEqual(completed(s, blank.card.reqId).data.result, { kind: "denied-interactively-by-user" });
});

test("a card answered twice, an option it did not offer, and one the runtime completed first", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const { p, card } = await asking(handle, rec);
  assert.equal(handle.answerPermission(card.reqId, "allow_forever"), false, "not offered: the request stays open");
  assert.equal(handle.pendingPermissions, 1);
  assert.equal(handle.answerPermission(card.reqId, "allow_once"), true);
  assert.equal(handle.answerPermission(card.reqId, "reject_once"), false);
  assert.equal(handle.answerPermission("nope", "allow_once"), false);
  await p;
  assert.equal(s.w.raw.filter((e) => e.type === "permission.completed" && e.data.requestId === card.reqId).length, 1);

  // Stop during a request: the runtime cancels it (V6), its entry goes with permission.completed
  const second = await asking(handle, rec, "perm wait");
  await handle.cancel();
  assert.equal(await second.p, "cancelled");
  await until(() => handle.pendingPermissions === 0, 5000, "the entry to go");
  assert.equal(completed(s, second.card.reqId).data.result.kind, "cancelled");
  assert.equal(handle.answerPermission(second.card.reqId, "allow_once"), false);
});

test("the relay's own tool is marked relay: true only when the session has the relay", async (t) => {
  const s = await setup(t);
  const on = await created(t, s, { relay: () => ({ name: "relay", url: "http://127.0.0.1:1/mcp", headers: {} }) });
  const a = await asking(on.handle, on.rec, "relay");
  assert.equal(a.card.relay, true);
  assert.equal(a.card.toolCall.title, "relay-send_message");
  assert.deepEqual(a.card.options.map((o) => o.optionId), ["allow_once", "allow_session", "reject_once"]);
  on.handle.answerPermission(a.card.reqId, "reject_once");
  assert.equal(await a.p, "end_turn");

  const off = await created(t, s, { relay: () => null });
  const b = await asking(off.handle, off.rec, "relay");
  assert.equal(b.card.relay, false);
  off.handle.answerPermission(b.card.reqId, "reject_once");
  await b.p;
});

test("a sub-agent's card carries the owner of its tool's start", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const { p, card } = await asking(handle, rec, "sub");
  const request = s.w.raw.find((e) => e.type === "permission.requested" && e.data.requestId === card.reqId);
  assert.equal(request.agentId, undefined, "the request itself names no owner");
  assert.deepEqual(card.toolCall._meta, { "github.com/copilot": { agentId: "sub-1" } });
  handle.answerPermission(card.reqId, "allow_once");
  await p;
});

// ---- open ---------------------------------------------------------------------------------------------------------

/** A session with a history of two turns, closed again: { sessionId, cwd }. */
async function history(t, s) {
  const cwd = fresh();
  const handle = await s.backend.createSession(s.params({ cwd }));
  await handle.start();
  await handle.prompt([{ type: "text", text: "first" }]);
  await handle.prompt([{ type: "text", text: "second" }]);
  await handle.close();
  return { sessionId: handle.sessionId, cwd };
}

test("open: the history replayed in order, no signals and no turn rules from it; start() resolves after it", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  const rec = record(handle);
  await sleep(50);
  assert.deepEqual(rec.seen, [], "nothing before start()");
  const res = await handle.start();
  assert.deepEqual(res, { configOptions: handle.configOptions });
  assert.deepEqual(res.configOptions.map((o) => o.id), ["mode", "model", "allow_all"]);
  const kinds = rec.updates().map((u) => (u.sessionUpdate === "user_message_chunk" ? `user:${u.content.text}` : u.sessionUpdate === "agent_message_chunk" ? `agent:${u.content.text}` : u.sessionUpdate));
  // the title once after the replay (Copilot's summary: the session has no name); no to-do rows, no plan; the commands
  assert.deepEqual(kinds, ["user:first", "agent:Answer to first.", "user:second", "agent:Answer to second.", "session_info_update", "available_commands_update"]);
  assert.equal(rec.updates().at(-2).title, "Early title");
  // the stored turns have no idle events: fed to the turn rules they would leave busy on
  assert.equal(handle.busy, false);
  assert.equal(await handle.prompt([{ type: "text", text: "third" }]), "end_turn");
  assert.equal(textOf(rec.updates()), "Answer to first.Answer to second.Answer to third.");
});

test("open: live events during the open are held and come after the replay, after start() resolved", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  let resolvedAt = -1;
  // getEvents() answers late; meanwhile the runtime sends a live event (a title change of another client)
  s.w.session.getEvents = (target) => async () => {
    await target.rpc.name.set({ name: "Live title" });
    await sleep(100);
    return target.getEvents();
  };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  const rec = record(handle);
  await handle.start().then(() => (resolvedAt = rec.seen.length));
  await until(() => rec.seen.length > resolvedAt, 5000, "the live title");
  const titles = rec.seen.flatMap(([k, u], i) => (k === "update" && u.sessionUpdate === "session_info_update" ? [[i, u.title]] : []));
  // the state after the replay read the name as it was by then; the live event of the change comes after the start
  assert.deepEqual(titles.at(-1), [resolvedAt, "Live title"], "the live event follows the whole replay and the start");
  assert.ok(titles.slice(0, -1).every(([i]) => i < resolvedAt));
  assert.equal(rec.updates().filter((u) => u.sessionUpdate === "user_message_chunk").length, 2);
});

// Setup's restart for a new command (design 4.5): main closes the handle and opens the session again on the new
// command, for the view the window keeps; of that open's replay main passes only the session's state (STATE_ONLY)
test("a session with turns opened again on another command: that runtime, its history replayed as turn content and session state only, its options; a prompt runs there", async (t) => {
  const s = await setup(t);
  const cwd = fresh();
  const first = await created(t, s, { cwd });
  const sessionId = first.handle.sessionId;
  await first.handle.prompt([{ type: "text", text: "first" }]);
  const firstPid = (await s.leases.at(-1).client.getStatus()).pid;
  await first.handle.close();

  const handle = await s.backend.openSession(s.params({ cwd, sessionId, command: { command: command("--own"), source: "session" } }));
  const rec = record(handle);
  const res = await handle.start();
  assert.notEqual((await s.leases.at(-1).client.getStatus()).pid, firstPid, "on the runtime of the new command");
  assert.deepEqual(res.configOptions.map((o) => o.id), ["mode", "model", "allow_all"], "the header's options come from the new handle");
  const kinds = rec.updates().map((u) => u.sessionUpdate);
  assert.ok(kinds.every((k) => TURN_CONTENT.has(k) || SESSION_STATE.has(k)), `only the contract's kinds: ${kinds}`);
  assert.equal(textOf(rec.updates()), "Answer to first.", "the history is replayed (main keeps it out of the kept view)");
  assert.deepEqual(kinds.filter((k) => SESSION_STATE.has(k)), ["session_info_update", "available_commands_update"], "what reaches the kept view");
  assert.equal(await handle.prompt([{ type: "text", text: "second" }]), "end_turn");
  assert.match(textOf(rec.updates()), /Answer to second\.$/);
  assert.equal(handle.sessionId, sessionId);
});

test("open of a session in use elsewhere: a notice first, and the open goes on", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  s.w.rpc = (rpc) => ({ ...rpc, sessions: { ...rpc.sessions, checkInUse: async ({ sessionIds }) => ({ inUse: sessionIds }) } });
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  const rec = record(handle);
  await handle.start();
  assert.deepEqual(rec.seen[0], ["notice", { text: IN_USE_TEXT }]);
  assert.ok(rec.updates().length >= 4);
});

test("an open that fails rejects and gives everything back; a slow one waits", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), load: { error: "the history is broken" } }`) });
  const { sessionId, cwd } = await history(t, s);
  const before = s.leases.length;
  await assert.rejects(s.backend.openSession(s.params({ cwd, sessionId, promptText: "p" })), /the history is broken/);
  assert.equal(s.leases.length, before + 1);
  assert.equal(s.leases.at(-1).released, true, "the lease is given back");
  assert.deepEqual(readdirSync(path.join(s.promptRoot, "run")), [], "and the prompt folder removed");
  await assert.rejects(s.backend.openSession(s.params({ cwd: fresh(), sessionId: "no-such-session" })), /not found/i);

  const slow = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), load: { delay: 600 } }`) });
  const old = await history(t, slow);
  const t0 = Date.now();
  const handle = await slow.backend.openSession(slow.params(old));
  await handle.start();
  assert.ok(Date.now() - t0 >= 550);
});

test("a getEvents() that fails makes start() reject", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await history(t, s);
  s.w.session.getEvents = () => async () => {
    throw new Error("cannot read the history");
  };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId }));
  await assert.rejects(handle.start(), /cannot read the history/);
  await handle.close();
});

// ---- close, exit, quit ---------------------------------------------------------------------------------------------

test("close during a turn: the prompt rejects, nothing is emitted after, the lease is given back", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s);
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, u) => k === "update" && u.content?.text === "Working");
  const n = rec.seen.length;
  await handle.close();
  await assert.rejects(p, /The session was closed/);
  await assert.rejects(handle.prompt([{ type: "text", text: "late" }]), /closed/);
  await sleep(200);
  assert.equal(rec.seen.length, n);
  assert.equal(handle.exited, true);
  assert.equal(s.leases[0].released, true);
  assert.equal(handle.answerPermission("x", "allow_once"), false);
  await handle.close();
});

test("the runtime killed during a turn: every handle gets exit, prompts reject, a new create works", async (t) => {
  const s = await setup(t);
  const a = await created(t, s);
  const b = await created(t, s);
  const { pid } = await s.leases[0].client.getStatus();
  const p = a.handle.prompt([{ type: "text", text: "wait" }]);
  await a.rec.wait((k, u) => k === "update" && u.content?.text === "Working");
  process.kill(pid);
  await assert.rejects(p, /Copilot stopped/);
  await a.rec.wait((k) => k === "exit", 5000, "a's exit");
  await b.rec.wait((k) => k === "exit", 5000, "b's exit");
  assert.equal(a.rec.of("exit").length, 1);
  assert.deepEqual(Object.keys(a.rec.of("exit")[0]).sort(), ["code", "signal", "stderr"]);
  assert.equal(a.handle.exited, true);
  const c = await created(t, s);
  assert.equal(await c.handle.prompt([{ type: "text", text: "again" }]), "end_turn");
  assert.notEqual((await s.leases.at(-1).client.getStatus()).pid, pid);
});

test("a call that fails with a lost connection tells the lease, and every handle ends", async (t) => {
  const s = await setup(t);
  s.w.session.send = () => async () => {
    throw new Error("Connection is disposed.");
  };
  const a = await created(t, s);
  const b = await created(t, s);
  const { pid } = await s.leases[0].client.getStatus();
  // the connection is gone: the runtime's confirming ping fails too (the property lands on the shared raw client)
  s.leases[0].client.ping = async () => {
    throw new Error("Connection is disposed.");
  };
  await assert.rejects(a.handle.prompt([{ type: "text", text: "x" }]), /disposed/);
  await b.rec.wait((k) => k === "exit", 5000, "b's exit");
  await until(() => !alive(pid), 5000, "the runtime to stop");
});

test("a session.shutdown of type error ends that handle with exit, the stderr its reason", async (t) => {
  const s = await setup(t, { scenario: scenarioFile(`{ prompts: [[{ e: { type: "session.shutdown", data: { shutdownType: "error", errorReason: "disk full" } } }, { wait: 5000 }]] }`) });
  const { handle, rec } = await created(t, s);
  const other = await created(t, s);
  await assert.rejects(handle.prompt([{ type: "text", text: "x" }]), /disk full/);
  assert.deepEqual(rec.of("exit"), [{ code: null, signal: null, stderr: "disk full" }]);
  assert.equal(other.rec.of("exit").length, 0, "the runtime lives on");
  assert.equal(s.leases[0].released, true);
});

test("stopAll: prompts reject, prompt folders go, the runtime stops, no exit is emitted", async (t) => {
  const s = await setup(t);
  const { handle, rec } = await created(t, s, { promptText: "p" });
  const { pid } = await s.leases[0].client.getStatus();
  const p = handle.prompt([{ type: "text", text: "wait" }]);
  await rec.wait((k, u) => k === "update" && u.content?.text === "Working");
  await s.backend.stopAll();
  await assert.rejects(p, /closed/);
  assert.deepEqual(readdirSync(path.join(s.promptRoot, "run")), []);
  await until(() => !alive(pid), 5000, "the runtime to stop");
  await sleep(100);
  assert.equal(rec.of("exit").length, 0);
});

// ---- a session before its first turn (design 4.6) ---------------------------------------------------------------

const folderOf = (s, id) => path.join(s.home, "session-state", id);

/** A session of this file's scenario with one turn (stored), closed: what the tests of two opens resume. */
async function storedSession(t, s) {
  const { handle } = await created(t, s);
  await handle.prompt([{ type: "text", text: "x" }]);
  await handle.close();
  return handle.sessionId;
}

test("two opens of one session on one runtime (main drops an open the window closed while it resumed): the dropped handle's close gives its lease back without a disconnect, the other one goes on, and its close disconnects", async (t) => {
  // a disconnect detaches the id on the connection, not the SDK session object [run]: the double ends the other
  // resume's session with it (Session not found for sessionId)
  const s = await setup(t);
  const id = await storedSession(t, s);
  const detaches = [];
  s.w.session.disconnect = (target) => () => (detaches.push(target.sessionId), target.disconnect());
  const first = s.leases.length;
  const dropped = await s.backend.openSession(s.params({ sessionId: id }));
  const kept = await s.backend.openSession(s.params({ sessionId: id }));
  assert.equal(s.leases.length, first + 2);
  const [droppedLease, keptLease] = s.leases.slice(first);
  await dropped.close();
  assert.deepEqual(detaches, [], "no disconnect: it would end the other one's session");
  assert.equal(droppedLease.released, true, "the dropped handle's lease is given back");
  assert.equal(keptLease.released, false);
  const rec = record(kept);
  await kept.start();
  assert.equal(await kept.prompt([{ type: "text", text: "y" }]), "end_turn");
  assert.match(textOf(rec.updates()), /Answer to y\.$/);
  await kept.close();
  assert.deepEqual(detaches, [id], "the last holder's close disconnects");
  assert.equal(keptLease.released, true);
});

test("an open whose resume is under way holds the session on its runtime: a close of another handle of it does not disconnect; an open asks only once a disconnect of its id there has ended", async (t) => {
  // the double cancels a resume of the id under way on the connection when a detach of it comes (-32800) [run]
  const s = await setup(t, { scenario: scenarioFile(`{ ...(${SCENARIO_SOURCE}), load: { delay: 1000 } }`) });
  const id = await storedSession(t, s);
  const detaches = [];
  s.w.session.disconnect = (target) => async () => {
    detaches.push(target.sessionId);
    await sleep(300); // the detach reaches the runtime while a resume that did not wait for it is still under way
    return target.disconnect();
  };
  const dropped = await s.backend.openSession(s.params({ sessionId: id }));
  const next = s.backend.openSession(s.params({ sessionId: id }));
  await sleep(200); // its resume waits in the runtime
  await dropped.close();
  assert.deepEqual(detaches, [], "the open under way holds the session");
  const kept = await next;
  await kept.start();
  assert.equal(await kept.prompt([{ type: "text", text: "y" }]), "end_turn");
  // closed with nobody else holding it: the disconnect goes out, and an open started meanwhile asks after its end
  const closing = kept.close();
  const again = s.backend.openSession(s.params({ sessionId: id }));
  await closing;
  const reopened = await again;
  const rec = record(reopened);
  await reopened.start();
  assert.equal(await reopened.prompt([{ type: "text", text: "z" }]), "end_turn");
  assert.match(textOf(rec.updates()), /Answer to z\.$/);
  assert.deepEqual(detaches, [id]);
  await reopened.close();
});

test("an open waits for a disconnect of its id still on its way after the close stopped waiting, within the open's own bound", async (t) => {
  // a resume sent while the detach of its id is on its way loses its session to it [run]: the close's own wait
  // (closeWaitMs) does not bound the open's (re-review of the UI checks' fix round, finding 2)
  const s = await setup(t, { closeWaitMs: 100, startTimeoutMs: 1500 });
  const id = await storedSession(t, s);
  let hold = 600;
  const detaches = [];
  const ended = [];
  s.w.session.disconnect = (target) => async () => {
    detaches.push(target.sessionId);
    await (hold === Infinity ? new Promise(() => {}) : sleep(hold));
    const r = await target.disconnect();
    ended.push(target.sessionId);
    return r;
  };
  const first = await s.backend.openSession(s.params({ sessionId: id }));
  await first.start();
  const closing = first.close(); // resolves after closeWaitMs, the detach still on its way
  const again = s.backend.openSession(s.params({ sessionId: id }));
  await closing;
  const reopened = await again;
  await until(() => ended.length === 1, 5000, "the detach to end"); // had the open not waited, it lands only now
  const rec = record(reopened);
  await reopened.start();
  assert.equal(await reopened.prompt([{ type: "text", text: "z" }]), "end_turn");
  assert.match(textOf(rec.updates()), /Answer to z\.$/);
  assert.deepEqual(detaches, [id]);
  // a disconnect that never ends: the open fails at its own bound, and asks nothing
  hold = Infinity;
  await reopened.close();
  await assert.rejects(s.backend.openSession(s.params({ sessionId: id })), /Copilot did not answer within 1\.5 seconds\./);
});

/** Delays the create and the resume calls of every runtime client from now on, by `delay.create` / `delay.resume` ms
 *  (read at each call), and a resume's answer after the runtime gave it by `delay.resumeAnswer` ms. One proxy per
 *  runtime client, so the leases of one runtime still share their client. */
function delayCalls(s) {
  const delay = { create: 0, resume: 0, resumeAnswer: 0 };
  const acquire = s.rt.acquire.bind(s.rt);
  const proxies = new WeakMap();
  s.rt.acquire = async (c, o) => {
    const l = await acquire(c, o);
    if (!proxies.has(l.client))
      proxies.set(
        l.client,
        new Proxy(l.client, {
          get(target, key) {
            if (key === "createSession") return async (options) => (await sleep(delay.create), target.createSession(options));
            if (key === "resumeSession")
              return async (id, options) => {
                const wait = delay.resumeAnswer;
                await sleep(delay.resume);
                const session = await target.resumeSession(id, options);
                await sleep(wait);
                return session;
              };
            const v = target[key];
            return typeof v === "function" ? v.bind(target) : v;
          },
        }),
      );
    return { ...l, client: proxies.get(l.client) };
  };
  return delay;
}

test("a session before its first turn whose recreate main drops while another open of it resumes: still remembered, so a later open creates it again", async (t) => {
  // the recreate claims the id, so the second open is a resume (it fails: Copilot resumes no session without a turn);
  // the dropped recreate's close sees that open under way and leaves the session alone, but remembers it (re-review
  // of the UI checks' fix round, finding 1: without that every later open was a failing resume)
  const s = await setup(t);
  const { handle: first } = await created(t, s);
  const id = first.sessionId;
  await first.close(); // deleted and remembered
  const delay = delayCalls(s);
  Object.assign(delay, { create: 300, resume: 1000 });
  const recreating = s.backend.openSession(s.params({ sessionId: id }));
  const resuming = s.backend.openSession(s.params({ sessionId: id }));
  const dropped = await recreating;
  await dropped.close(); // main drops it (closed while opening)
  await assert.rejects(resuming, /Failed to load session events/);
  Object.assign(delay, { create: 0, resume: 0 });
  const again = await s.backend.openSession(s.params({ sessionId: id }));
  const rec = record(again);
  await again.start();
  assert.equal(again.sessionId, id);
  assert.equal(await again.prompt([{ type: "text", text: "y" }]), "end_turn");
  assert.match(textOf(rec.updates()), /Answer to y\.$/);
  await again.close();
});

test("a resume that answers after its bound while another handle holds the session on the runtime is not disconnected: that handle goes on", async (t) => {
  // lateFor: a disconnect detaches the id on the connection [run], so it would end the other handle's session (the
  // fake SDK, like the real one, hands the id's events to the session object registered last: the other one here)
  const s = await setup(t, { startTimeoutMs: 800 });
  const id = await storedSession(t, s);
  const delay = delayCalls(s);
  const detaches = [];
  s.w.session.disconnect = (target) => () => (detaches.push(target.sessionId), target.disconnect());
  delay.resumeAnswer = 1500;
  const late = s.backend.openSession(s.params({ sessionId: id }));
  await sleep(100);
  delay.resumeAnswer = 0;
  const kept = await s.backend.openSession(s.params({ sessionId: id }));
  const rec = record(kept);
  await kept.start();
  await assert.rejects(late, /Copilot did not answer within 0\.8 seconds\./);
  await sleep(1000); // its resume answers now
  assert.deepEqual(detaches, [], "no disconnect: it would end the kept handle's session");
  assert.equal(await kept.prompt([{ type: "text", text: "y" }]), "end_turn");
  assert.match(textOf(rec.updates()), /Answer to y\.$/);
  await kept.close();
  assert.deepEqual(detaches, [id], "the last holder's close disconnects");
});

test("a handle of the session on another runtime does not hold it on this one: the close disconnects there, and the other handle goes on", async (t) => {
  // heldElsewhere compares the runtime's client: a disconnect ends the id on its own connection only
  const s = await setup(t);
  const id = await storedSession(t, s);
  const detaches = [];
  s.w.session.disconnect = (target) => () => (detaches.push(target.sessionId), target.disconnect());
  const here = await s.backend.openSession(s.params({ sessionId: id }));
  const own = { command: command("--own"), source: "session" };
  const there = await s.backend.openSession(s.params({ sessionId: id, command: own }));
  assert.notEqual(s.leases.at(-1).client, s.leases.at(-2).client, "two runtimes");
  const rec = record(there);
  await there.start();
  await here.close();
  assert.deepEqual(detaches, [id], "nobody else holds it on this runtime: its close disconnects");
  assert.equal(await there.prompt([{ type: "text", text: "y" }]), "end_turn");
  assert.match(textOf(rec.updates()), /Answer to y\.$/);
  await there.close();
  assert.deepEqual(detaches, [id, id]);
});

test("a close before the first turn deletes the session, folder included; one with a turn, or named at its create, is kept and listed", async (t) => {
  const s = await setup(t);
  const turnless = await created(t, s);
  const id = turnless.handle.sessionId;
  assert.equal(existsSync(folderOf(s, id)), true, "Copilot makes the folder at the create");
  await turnless.handle.close();
  assert.equal(existsSync(folderOf(s, id)), false, "deleted, folder included");
  const turned = await created(t, s);
  await turned.handle.prompt([{ type: "text", text: "x" }]);
  await turned.handle.close();
  const named = await created(t, s, { name: "Named child" });
  await named.handle.close();
  const kept = [turned.handle.sessionId, named.handle.sessionId];
  for (const k of kept) assert.equal(existsSync(folderOf(s, k)), true);
  assert.deepEqual((await s.backend.listSessions()).sessions.map((x) => x.sessionId).sort(), kept.sort());
});

test("an open of a session closed before its first turn creates it again: the same id, the open's command, the mode and the name it had, nothing replayed; still not stored, its close deletes it again", async (t) => {
  const s = await setup(t);
  const cwd = fresh();
  const first = await created(t, s, { cwd });
  const id = first.handle.sessionId;
  const firstPid = (await s.leases[0].client.getStatus()).pid;
  await first.handle.setConfigOption("mode", "plan");
  assert.equal(await first.handle.rename("Carried"), "Carried");
  await first.handle.close();
  assert.equal(existsSync(folderOf(s, id)), false);

  const own = { command: command("--own"), source: "session" };
  const handle = await s.backend.openSession(s.params({ cwd, sessionId: id, command: own }));
  const rec = record(handle);
  await handle.start();
  assert.equal(handle.sessionId, id);
  assert.notEqual((await s.leases.at(-1).client.getStatus()).pid, firstPid, "on the runtime of the open's command");
  assert.equal(handle.configOptions.find((o) => o.id === "mode").currentValue, "plan");
  assert.equal(s.stored(id).name, "Carried");
  assert.deepEqual(rec.updates().filter((u) => /_chunk$/.test(u.sessionUpdate)), [], "nothing replayed");
  assert.deepEqual(rec.of("notice"), []);
  assert.equal((await s.backend.listSessions()).sessions.some((x) => x.sessionId === id), false, "not stored: no turn yet");
  await handle.close();
  assert.equal(existsSync(folderOf(s, id)), false, "deleted again");
});

test("an id never closed here before its first turn is resumed: Copilot's refusal of a session without a turn stays a failure", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  // a session the backend never saw (one of another run), without a turn, on the runtime the handle holds
  const raw = await s.leases.at(-1).client.createSession({ workingDirectory: fresh(), permissions: { onRequest: () => ({ kind: "no-result" }) }, events: { onEvent: () => {} } });
  await raw.disconnect();
  assert.equal(existsSync(folderOf(s, raw.sessionId)), true);
  await assert.rejects(s.backend.openSession(s.params({ sessionId: raw.sessionId })), new RegExp(`Request session\\.resume failed with message: Failed to load session events: Session not found: ${raw.sessionId}`));
  assert.equal(s.leases.at(-1).released, true);
  assert.equal(s.backend._openCount(), 1);
  await handle.close();
});

test("a session closed before its first turn that Copilot stores meanwhile is resumed at its open, not created again: its history stays", async (t) => {
  const s = await setup(t);
  t.mock.method(console, "warn", () => {});
  const keep = await created(t, s); // holds the runtime for the client below
  const client = s.leases.at(-1).client;
  const cwd = fresh();
  const first = await created(t, s, { cwd });
  const id = first.handle.sessionId;
  await first.handle.close();
  assert.equal(existsSync(folderOf(s, id)), false, "deleted at its close");
  // another client makes a session with that id and has a turn on it: Copilot stores it (a create with an id is not
  // refused [run]); a create by the backend now would replace that history [run]
  let idle;
  const idled = new Promise((r) => (idle = r));
  const other = await client.createSession({ sessionId: id, workingDirectory: cwd, permissions: { onRequest: () => ({ kind: "no-result" }) }, events: { onEvent: (e) => e.type === "session.idle" && idle() } });
  await other.send({ prompt: "stored meanwhile" });
  await idled;
  await other.disconnect();

  const handle = await s.backend.openSession(s.params({ cwd, sessionId: id }));
  const rec = record(handle);
  await handle.start();
  assert.equal(textOf(rec.updates()), "Answer to stored meanwhile.", "the stored turn is replayed: resumed, not created");
  await handle.close();
  assert.equal(existsSync(folderOf(s, id)), true, "a stored session is not deleted by its close");
  assert.equal((await s.backend.listSessions()).sessions.some((x) => x.sessionId === id), true);
  await keep.handle.close();
});

test("quit: a session before its first turn is deleted before the runtime stops; one with a turn is kept", async (t) => {
  const s = await setup(t);
  const turnless = await created(t, s);
  const turned = await created(t, s);
  await turned.handle.prompt([{ type: "text", text: "x" }]);
  await s.backend.stopAll();
  assert.equal(existsSync(folderOf(s, turnless.handle.sessionId)), false);
  assert.equal(existsSync(folderOf(s, turned.handle.sessionId)), true);
});

test("a delete at the close that fails: the close resolves and logs it, the folder stays, an open creates the session again over it", async (t) => {
  const refuse = () => async () => {
    throw new Error("Request session.delete failed with message: locked");
  };
  const s = await setup(t, { wrap: { client: { deleteSession: refuse } } });
  const warn = t.mock.method(console, "warn", () => {});
  const cwd = fresh();
  const { handle } = await created(t, s, { cwd });
  const id = handle.sessionId;
  await handle.close();
  assert.equal(existsSync(folderOf(s, id)), true);
  assert.match(String(warn.mock.calls.at(-1).arguments[0]), new RegExp(`could not delete the session ${id}, closed before its first turn: .*locked`));
  const again = await s.backend.openSession(s.params({ cwd, sessionId: id }));
  await again.start();
  assert.equal(again.sessionId, id);
  assert.equal(s.leases.at(-1).released, false);
});

// ---- list, login, placeholders ---------------------------------------------------------------------------------

test("listSessions: entries by rpc.sessions.list, title from the name, else the summary, the lease given back", async (t) => {
  const s = await setup(t);
  const listed = [];
  s.w.rpc = (rpc) => ({ ...rpc, sessions: { ...rpc.sessions, list: (p) => (listed.push(p), rpc.sessions.list(p)) } });
  const named = await created(t, s, { name: "Named child" });
  const plain = await created(t, s);
  await plain.handle.prompt([{ type: "text", text: "hi" }]);
  // Copilot lists a session from its first turn on, one named at its create from its disconnect on [run]: the close of
  // a named one keeps it (design 4.6)
  await named.handle.close();
  const before = s.leases.length;
  const { sessions, complete } = await s.backend.listSessions();
  assert.equal(complete, true);
  assert.deepEqual(listed, [{ source: "local" }]);
  assert.equal(sessions.length, 2);
  assert.equal(s.leases.length, before + 1);
  assert.equal(s.leases.at(-1).released, true);
  const byId = new Map(sessions.map((x) => [x.sessionId, x]));
  assert.equal(byId.get(named.handle.sessionId).title, "Named child");
  assert.equal(byId.get(plain.handle.sessionId).title, "Early title");
  for (const x of sessions) {
    assert.deepEqual(Object.keys(x).sort(), ["cwd", "sessionId", "title", "updatedAt"]);
    assert.ok(existsSync(x.cwd));
    assert.equal(typeof x.updatedAt, "string");
  }
});

test("a start that fails is worded for the user; a signed-out Copilot needs the login hint", async (t) => {
  const s = await setup(t);
  const signedOut = { command: command("--signed-out"), source: "settings" };
  const e = await s.backend.createSession(s.params({ command: signedOut })).catch((x) => x);
  assert.equal(e.startFailure, true);
  assert.equal(s.backend.needsLogin(e), true);
  assert.ok(e.message.includes(LOGIN_HINT));
  const missing = await s.backend.createSession(s.params({ command: { command: `"${path.join(tmp, "no-such-copilot.exe")}"`, source: "session" } })).catch((x) => x);
  assert.equal(missing.startFailure, true);
  assert.match(missing.message, /^Could not start/);
  assert.match(missing.message, /session's own command/);
  assert.equal(needsLogin(new Error("Run copilot login first")), true);
  assert.equal(needsLogin(new Error("other")), false);
});

test("a caller's deadline bounds the create", async (t) => {
  const s = await setup(t, { setupTimeoutText: "too slow" });
  await assert.rejects(s.backend.createSession(s.params({ deadline: Date.now() - 1 })), /too slow/);
  // the lease that came after the deadline is given back
  await until(() => s.leases.length === 1 && s.leases[0].released, 10000, "the late lease to be given back");
});

test("every member is built: the capabilities left and main's delete is not refused", async (t) => {
  const s = await setup(t);
  const { handle } = await created(t, s);
  // commands, history and Copilot's own queue are always built and have no flag. The capabilities left: images, the
  // tier switched live also while the model is not known (no model option here: before the first turn), through the
  // session's options (task 4.2, sdk-backend-config.test.mjs), and the model switch dialog (task 4.1)
  assert.deepEqual(handle.capabilities, { images: true, liveContextTier: true, modelConfirmation: true });
  assert.equal(s.backend.steering, true, "the backend says so too: settings:get tells the window");
  assert.deepEqual(await handle.setContextTier("long_context"), { configOptions: handle.configOptions });
  assert.equal(handle.liveTier, "long_context");
  assert.equal(s.backend.unbuilt, undefined, "no refusal of main's delete");
});

// ---- hooks -----------------------------------------------------------------------------------------------------

test("reloadHooks: plugins.reload with the hooks only; its error rejects; a closed handle refuses", async (t) => {
  const calls = [];
  let fail = false;
  const reload = async () => {
    if (fail) throw new Error("no reload");
  };
  const s = await setup(t, { wrap: { session: { rpc: spyRpc(calls, { "plugins.reload": reload }) } } });
  const { handle } = await created(t, s);
  await handle.reloadHooks();
  assert.deepEqual(calls.filter(([p]) => p.startsWith("plugins.")), [["plugins.reload", { reloadHooks: true, reloadMcp: false, reloadCustomAgents: false, reloadExtensions: false }]]);
  fail = true;
  await assert.rejects(handle.reloadHooks(), /no reload/);
  await handle.close();
  await assert.rejects(handle.reloadHooks(), /The session was closed\./);
});
