// Tests for the history members of backend/sdk-backend.mjs (design section 7, tasks 3.22 to 3.25): countFrom, fork,
// the handle's truncate and delete, on the fake SDK and the scripted runtime through the real createCopilotRuntime
// (sdk-backend-helper.mjs). The cut itself is history-cut.mjs's (history-cut.test.mjs); these tests check that the
// backend reads the stored events whole, names the event the cut says to the runtime, and holds and gives back the
// right lease. Orders the double cannot be told to produce are in sdk-backend-orders.test.mjs.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { NOT_FOUND, cutAt } from "../backend/history-cut.mjs";
import { cutName, NAME_MAX } from "../backend/sdk-options.mjs";
import { command, created, record, scenarioFile, setup as setupWith, sleep, spyRpc, textOf, tmp, until } from "./sdk-backend-helper.mjs";

// "wait": a turn that runs 10 s; "busy": a short turn, then a turn nobody sent (the handle's `busy`) that runs 10 s;
// "plan <row>": the to-do list becomes that one row; anything else "Answer to <text>." The answer's message id has
// the text in it: the double counts the prompts again after a cut, and the runtime never gives an id twice
const PROMPTS = `(text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n + "-" + text, content: { type: "text", text: t } } });
    if (text === "wait") return [chunk("Working"), { wait: 10000 }, chunk(" done."), { end: "end_turn" }];
    if (text === "busy") return [chunk("Now."), { end: "end_turn" }, chunk("Later"), { wait: 10000 }, { end: "end_turn" }];
    if (text.startsWith("plan ")) return [{ u: { sessionUpdate: "plan", entries: [{ content: text.slice(5), status: "pending", priority: "medium" }] } }, chunk("Planned."), { end: "end_turn" }];
    return [chunk("Answer to " + text + "."), { end: "end_turn" }];
  }`;
const SCENARIO = scenarioFile(`{ early: [{ sessionUpdate: "session_info_update", title: "Early title" }], prompts: ${PROMPTS} }`);
// no title from Copilot: the list has neither a name nor a summary
const UNTITLED = scenarioFile(`{ prompts: ${PROMPTS} }`);

const setup = (t, o = {}) => setupWith(t, { scenario: SCENARIO, cutRetryMs: 50, ...o });
const say = (handle, text) => handle.prompt([{ type: "text", text }]);
const at = (ordinal, text, where = "beforeUser") => ({ ordinal, text, where });

/** The events the runtime stored for a session (events.jsonl). */
const storedEvents = (s, id) =>
  readFileSync(path.join(s.home, "session-state", id, "events.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const userTexts = (events) => events.filter((e) => e.type === "user.message").map((e) => e.data.content);
const idsBefore = (events, id) => events.slice(0, events.findIndex((e) => e.id === id)).map((e) => e.id);
const userChunks = (updates) => updates.filter((u) => u.sessionUpdate === "user_message_chunk").map((u) => u.content.text);

/** An open session with the turns "first", "second" and "third". */
async function talked(t, s, extra) {
  const { handle, rec } = await created(t, s, extra);
  for (const text of ["first", "second", "third"]) await say(handle, text);
  return { handle, rec, sessionId: handle.sessionId, cwd: handle.cwd };
}

/** client.rpc.sessions.readPersistedEvents replaced by `fn(params, original)`. */
const readsWith = (s, fn) => (s.w.rpc = (rpc) => ({ ...rpc, sessions: { ...rpc.sessions, readPersistedEvents: (p) => fn(p, (q) => rpc.sessions.readPersistedEvents(q)) } }));

// ---- countFrom (3.22) ----------------------------------------------------------------------------------------------

test("countFrom: what the cut would remove, from the stored events, for an open session and for a closed one; nothing changes", async (t) => {
  const s = await setup(t);
  const { handle, sessionId } = await talked(t, s);
  const targets = [at(2, "second"), at(2, "second", "beforeReply"), at(1, "first", "afterReply"), at(3, "third", "afterReply")];
  const events = storedEvents(s, sessionId);
  for (const target of targets) {
    const { removedUserMessages, removedEvents } = cutAt(events, target);
    assert.deepEqual(await s.backend.countFrom(sessionId, target), { removedUserMessages, removedEvents }, JSON.stringify(target));
  }
  assert.equal((await s.backend.countFrom(sessionId, at(2, "second"))).removedUserMessages, 2);
  assert.equal((await s.backend.countFrom(sessionId, at(3, "third", "afterReply"))).removedUserMessages, 0);
  assert.deepEqual(storedEvents(s, sessionId), events, "read-only");

  await handle.close();
  const closed = storedEvents(s, sessionId); // the close stored session.shutdown
  const { removedUserMessages, removedEvents } = cutAt(closed, at(1, "first"));
  assert.deepEqual(await s.backend.countFrom(sessionId, at(1, "first")), { removedUserMessages, removedEvents });
  assert.equal(removedUserMessages, 3);
  assert.ok(s.leases.every((l) => l.released), "every lease given back");
});

test("a target that is not in the history is looked for once more after cutRetryMs, then refused with today's words", async (t) => {
  const s = await setup(t, { cutRetryMs: 300 });
  const { sessionId } = await talked(t, s);
  const reads = [];
  readsWith(s, (p, original) => (reads.push(Date.now()), original(p)));
  await assert.rejects(s.backend.countFrom(sessionId, at(2, "never said")), (e) => e.message === NOT_FOUND && e.code === "ECUTNOTFOUND");
  assert.equal(reads.length, 2, "one more read");
  assert.ok(reads[1] - reads[0] >= 280, `${reads[1] - reads[0]} ms between the reads`);
});

test("a message the first read did not have yet is found by the second", async (t) => {
  const s = await setup(t);
  const { sessionId } = await talked(t, s);
  let reads = 0;
  // the first read ends before the third message was stored
  readsWith(s, async (p, original) => {
    const page = await original(p);
    if (++reads > 1) return page;
    const third = page.events.findIndex((e) => e.type === "user.message" && e.data.content === "third");
    return { ...page, events: page.events.slice(0, third) };
  });
  const events = storedEvents(s, sessionId);
  const { removedUserMessages, removedEvents } = cutAt(events, at(3, "third"));
  assert.deepEqual(await s.backend.countFrom(sessionId, at(3, "third")), { removedUserMessages, removedEvents });
  assert.equal(reads, 2);
});

test("the stored events are read page by page to the end; a read that is not whole is refused and nothing is forked", async (t) => {
  const s = await setup(t);
  const { sessionId, cwd } = await talked(t, s);
  const events = storedEvents(s, sessionId);
  const pages = [];
  readsWith(s, (p, original) => (pages.push(p), original({ ...p, max: 3 })));
  const { removedUserMessages, removedEvents } = cutAt(events, at(2, "second"));
  assert.deepEqual(await s.backend.countFrom(sessionId, at(2, "second")), { removedUserMessages, removedEvents });
  assert.equal(pages.length, Math.ceil(events.length / 3));
  assert.deepEqual(pages[0], { sessionId, max: 1000 }, "forward from the start, the largest pages");
  assert.deepEqual(pages.slice(1).map((p) => p.cursor), pages.slice(1).map((_, i) => String(3 * (i + 1))), "each page from the last one's cursor");

  // an expired cursor on the second page: refused, as a cut on a short list would find "nothing to remove"
  const listed = async () => (await s.backend.listSessions()).sessions.length;
  const before = await listed();
  pages.length = 0;
  readsWith(s, async (p, original) => {
    const page = await original({ ...p, max: 3 });
    return p.cursor ? { events: [], hasMore: false, cursorStatus: "expired" } : page;
  });
  await assert.rejects(s.backend.fork(sessionId, at(2, "second"), { cwd }), /could not be read completely \(cursor expired\)/);
  // a page that says there is more without a new cursor ends the read: not whole either
  readsWith(s, async (p, original) => ({ ...(await original({ sessionId: p.sessionId, max: 3 })), cursor: "same", hasMore: true }));
  await assert.rejects(s.backend.countFrom(sessionId, at(2, "second")), /not read to its end/);
  assert.equal(await listed(), before, "no fork");
});

// ---- fork (3.23) ---------------------------------------------------------------------------------------------------

test("fork of an open session: the history before the cut under a new id, named after main's title; the source goes on", async (t) => {
  const s = await setup(t);
  const { handle, rec, sessionId, cwd } = await talked(t, s);
  const before = storedEvents(s, sessionId);
  const { eventId } = cutAt(before, at(2, "second"));

  const res = await s.backend.fork(sessionId, at(2, "second"), { cwd, name: "My work" });
  assert.deepEqual(Object.keys(res).sort(), ["cwd", "name", "prefill", "sessionId"]);
  assert.notEqual(res.sessionId, sessionId);
  assert.equal(res.name, "Fork of My work");
  assert.equal(res.cwd, cwd);
  assert.equal(res.prefill, "second", "the message cut at goes into the fork's message box");
  // the runtime copied the events before the cut, ids kept; the source keeps its messages
  assert.deepEqual(storedEvents(s, res.sessionId).map((e) => e.id), idsBefore(before, eventId));
  assert.deepEqual(userTexts(storedEvents(s, sessionId)), ["first", "second", "third"]);
  assert.equal(s.stored(res.sessionId).name, "Fork of My work");
  const listed = (await s.backend.listSessions()).sessions.find((e) => e.sessionId === res.sessionId);
  assert.deepEqual([listed?.title, listed?.cwd], ["Fork of My work", cwd]);

  await say(handle, "fourth");
  assert.match(textOf(rec.updates()), /Answer to fourth\.$/, "the source session goes on");
  const fork = await s.backend.openSession(s.params({ cwd: res.cwd, sessionId: res.sessionId }));
  const frec = record(fork);
  await fork.start();
  assert.deepEqual(userChunks(frec.updates()), ["first"], "the fork replays its own history");
  await say(fork, "again");
  assert.match(textOf(frec.updates()), /Answer to again\.$/);
});

test("fork after the last reply copies everything (no event id); a cut before the reply keeps the message", async (t) => {
  const s = await setup(t);
  const calls = [];
  s.w.rpc = (rpc) => ({ ...rpc, sessions: { ...rpc.sessions, fork: (p) => (calls.push(p), rpc.sessions.fork(p)) } });
  const { sessionId, cwd } = await talked(t, s);
  const all = await s.backend.fork(sessionId, at(3, "third", "afterReply"), { cwd, name: "x" });
  assert.equal("toEventId" in calls[0], false, "no cut point: the whole history");
  assert.equal(all.prefill, "");
  assert.deepEqual(userTexts(storedEvents(s, all.sessionId)), ["first", "second", "third"]);

  const reply = await s.backend.fork(sessionId, at(2, "second", "beforeReply"), { cwd, name: "x" });
  assert.equal(calls[1].toEventId, cutAt(storedEvents(s, sessionId), at(2, "second", "beforeReply")).eventId);
  assert.equal(reply.prefill, "");
  assert.deepEqual(userTexts(storedEvents(s, reply.sessionId)), ["first", "second"]);
});

test("fork without main's title or folder: the title of Copilot's list and the folder of the stored session.start; a long name is cut", async (t) => {
  const s = await setup(t);
  const { handle, sessionId, cwd } = await talked(t, s);
  await handle.close();
  // Copilot's summary (the session has no name)
  const res = await s.backend.fork(sessionId, at(2, "second"));
  assert.deepEqual([res.name, res.cwd], ["Fork of Early title", cwd]);
  // the name the user set wins over the summary, as in the sidebar
  const named = await s.backend.openSession(s.params({ cwd, sessionId }));
  await named.start();
  const long = "N".repeat(NAME_MAX);
  await named.rename(long);
  const fork = await s.backend.fork(sessionId, at(2, "second"), { cwd: null, name: "" });
  assert.equal(fork.name, cutName(`Fork of ${long}`));
  assert.equal(fork.name.length, NAME_MAX, "a name the SDK takes");
  assert.equal(s.stored(fork.sessionId).name, fork.name);
});

test("fork of a session Copilot has no title for is named as the ACP path named it", async (t) => {
  const s = await setup(t, { scenario: UNTITLED });
  const { sessionId } = await talked(t, s);
  assert.equal((await s.backend.fork(sessionId, at(1, "first", "afterReply"))).name, "Fork of session");
});

// ---- leases (design 4.1) -------------------------------------------------------------------------------------------

test("a history call holds the open session's own runtime, else the Settings command's; each lease is given back", async (t) => {
  const argvFile = path.join(tmp, `argv-${Date.now()}.jsonl`);
  const before = process.env.SCRIPTED_ARGV_FILE;
  process.env.SCRIPTED_ARGV_FILE = argvFile;
  t.after(() => (before === undefined ? delete process.env.SCRIPTED_ARGV_FILE : (process.env.SCRIPTED_ARGV_FILE = before)));
  let asked = 0;
  const s = await setup(t, { settingsCommand: () => (asked++, { command: command(), source: "settings" }) });
  const own = { command: command("--own"), source: "folder" };
  const started = () => readFileSync(argvFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).includes("--own"));
  const { handle, sessionId, cwd } = await talked(t, s, { command: own });
  assert.deepEqual(started(), [true]);

  await s.backend.countFrom(sessionId, at(2, "second"));
  const fork = await s.backend.fork(sessionId, at(2, "second"), { cwd, name: "x" });
  assert.equal(asked, 0, "the open session's command");
  assert.deepEqual(started(), [true], "no other runtime");
  assert.equal(s.leases.filter((l) => !l.released).length, 1, "only the session's own lease is held");

  await handle.close();
  await s.backend.countFrom(sessionId, at(2, "second"));
  await s.backend.delete(fork.sessionId);
  assert.equal(asked, 2, "not open, no command from main: the Settings command");
  assert.deepEqual(started(), [true, false]);

  // not open, with the session's own command from main (commandFor): that command's runtime
  const again = await s.backend.fork(sessionId, at(2, "second"), { cwd, name: "y", command: own });
  await s.backend.delete(again.sessionId, { command: own });
  await s.backend.delete(sessionId, { command: own });
  assert.equal(asked, 2, "the Settings command was not asked");
  assert.deepEqual(started().slice(0, 2), [true, false]);
  assert.ok(started().slice(2).every(Boolean), `started again with --own only: ${started()}`);
  assert.equal((await s.backend.listSessions()).sessions.some((e) => [sessionId, again.sessionId].includes(e.sessionId)), false, "both deleted");
  assert.ok(s.leases.every((l) => l.released));
});

// ---- truncate (3.24, 4.3) ------------------------------------------------------------------------------------------

test("truncate: the open session cuts its stored history where history-cut says and stays open; the next prompt continues it", async (t) => {
  const s = await setup(t);
  const calls = [];
  s.w.session.rpc = spyRpc(calls);
  const { handle, rec, sessionId, cwd } = await talked(t, s);
  const before = storedEvents(s, sessionId);
  const { eventId } = cutAt(before, at(2, "second"));

  assert.deepEqual(await handle.truncate(at(2, "second")), { removedUserMessages: 2, plan: [] });
  assert.deepEqual(calls.filter(([p]) => p === "history.truncate"), [["history.truncate", { eventId }]]);
  assert.equal(handle.exited, false, "the session stays open (task 4.3)");
  assert.deepEqual(rec.of("exit"), []);
  assert.deepEqual(s.leases.map((l) => l.released), [false], "the handle keeps its lease; the cut took no other");
  const after = storedEvents(s, sessionId);
  assert.deepEqual(userTexts(after), ["first"]);
  assert.deepEqual(after.slice(0, idsBefore(before, eventId).length).map((e) => e.id), idsBefore(before, eventId), "the events before the cut, as they were");
  assert.equal(rec.updates().some((u) => u.sessionUpdate === "plan"), false, "the rows after the cut come with the answer, not as an update");

  // the next prompt runs on the same session, after the messages kept
  const from = rec.updates().length;
  assert.equal(await say(handle, "edited"), "end_turn");
  assert.equal(textOf(rec.updates().slice(from)), "Answer to edited.");
  assert.deepEqual(userTexts(storedEvents(s, sessionId)), ["first", "edited"]);

  await handle.close();
  const reopened = await s.backend.openSession(s.params({ cwd, sessionId }));
  const again = record(reopened);
  await reopened.start();
  assert.deepEqual(userChunks(again.updates()), ["first", "edited"], "an open replays the cut history and what came after it");
});

test("truncate answers the to-do rows the runtime has after the cut; they are the last list shown, so the same list is not shown again", async (t) => {
  const s = await setup(t);
  // the rows a read answers after the cut (the double does not cut its rows): null, the double's own
  let rows = null;
  const calls = [];
  s.w.session.rpc = spyRpc(calls, { "plan.readSqlTodos": async (p, original) => (rows ? { rows } : original(p)) });
  const { handle, rec } = await created(t, s);
  const plans = () => rec.updates().filter((u) => u.sessionUpdate === "plan").map((u) => u.entries);
  const reads = () => calls.filter(([p]) => p === "plan.readSqlTodos").length;
  /** A prompt whose plan update makes the runtime signal its rows; resolves once the handle has read them. */
  const signal = async (text) => {
    const n = reads();
    await say(handle, text);
    await until(() => reads() > n, 5000, "the read of the rows");
    await sleep(50);
  };
  await signal("plan Step one");
  await say(handle, "second");
  assert.deepEqual(plans(), [[{ content: "Step one", status: "pending" }]]);

  rows = [{ id: "todo-1", title: "Step two", status: "done" }];
  assert.deepEqual(await handle.truncate(at(2, "second")), { removedUserMessages: 1, plan: [{ content: "Step two", status: "completed" }] });
  assert.equal(plans().length, 1, "the rows come with the answer, not as an update");
  await signal("plan anything"); // the runtime still has the rows the answer carried
  assert.equal(plans().length, 1, "the same list is not shown again");
  rows = null;
  await signal("plan Step three");
  assert.deepEqual(plans().at(-1), [{ content: "Step three", status: "pending" }], "a changed list is shown");
});

test("truncate is refused while a prompt runs and while Copilot runs a turn the app did not start; the session stays open", async (t) => {
  const s = await setup(t);
  const { handle, sessionId } = await talked(t, s);
  const running = say(handle, "wait");
  await until(() => storedEvents(s, sessionId).filter((e) => e.type === "user.message").length === 4, 5000, "the prompt to start");
  await assert.rejects(handle.truncate(at(2, "second")), /Wait until Copilot finishes this turn\./);
  assert.equal(handle.exited, false);
  await handle.cancel();
  assert.equal(await running, "cancelled");

  await say(handle, "busy");
  await until(() => handle.busy, 5000, "the turn nobody sent");
  await assert.rejects(handle.truncate(at(2, "second")), /Wait until Copilot finishes this turn\./);
  assert.equal(handle.exited, false);
  assert.deepEqual(userTexts(storedEvents(s, sessionId)), ["first", "second", "third", "wait", "busy"]);
});

test("truncate of a target that is not found throws with the session still open; at the end of the history nothing is removed", async (t) => {
  const s = await setup(t);
  const calls = [];
  s.w.session.rpc = spyRpc(calls);
  const { handle, rec, sessionId } = await talked(t, s);
  await assert.rejects(handle.truncate(at(2, "never said")), (e) => e.message === NOT_FOUND);
  assert.equal(handle.exited, false);
  await say(handle, "fourth");
  assert.match(textOf(rec.updates()), /Answer to fourth\.$/);

  const before = userTexts(storedEvents(s, sessionId));
  assert.deepEqual(await handle.truncate(at(4, "fourth", "afterReply")), { removedUserMessages: 0, plan: null });
  assert.equal(calls.some(([p]) => p === "history.truncate"), false, "no cut point: no call");
  assert.equal(calls.some(([p]) => p === "plan.readSqlTodos"), false, "nothing cut: the rows are not read again");
  assert.equal(handle.exited, false, "nothing to remove: the session stays as it is");
  assert.deepEqual(userTexts(storedEvents(s, sessionId)), before);
});

test("a truncate the runtime refuses closes the session and throws; a checkpoint clean-up that failed is only logged", async (t) => {
  const s = await setup(t);
  const warned = t.mock.method(console, "warn", () => {});
  s.w.session.rpc = spyRpc([], { "history.truncate": () => Promise.reject(new Error("Request session.history.truncate failed with message: no")) });
  const { handle, rec } = await talked(t, s);
  await assert.rejects(handle.truncate(at(2, "second")), /failed with message: no/);
  assert.equal(handle.exited, true, "the history may be cut or not: the reload shows what is stored");
  assert.deepEqual(rec.of("exit"), []);

  s.w.session.rpc = spyRpc([], {
    "history.truncate": async (p, original) => ({ ...(await original(p)), checkpointCleanupFailed: true, checkpointCleanupError: "locked" }),
  });
  const other = await talked(t, s);
  assert.deepEqual(await other.handle.truncate(at(3, "third")), { removedUserMessages: 1, plan: [] });
  assert.equal(other.handle.exited, false, "the history is cut: the session stays open");
  assert.deepEqual(userTexts(storedEvents(s, other.sessionId)), ["first", "second"]);
  assert.ok(warned.mock.calls.some((c) => /checkpoint clean-up failed: locked/.test(c.arguments[0])));
});

test("truncate of a closed handle is refused", async (t) => {
  const s = await setup(t);
  const { handle } = await talked(t, s);
  await handle.close();
  await assert.rejects(handle.truncate(at(2, "second")), /The session was closed\./);
});

// ---- delete (3.25) -------------------------------------------------------------------------------------------------

test("delete: Copilot removes the session; a session it no longer has counts as deleted; a refusal for a listed one throws", async (t) => {
  const s = await setup(t);
  const { handle, sessionId } = await talked(t, s);
  await handle.close(); // main closes an open handle first
  const dir = path.join(s.home, "session-state", sessionId);
  assert.ok(existsSync(dir));
  assert.deepEqual(await s.backend.delete(sessionId), { leftover: null, store: {} });
  assert.equal(existsSync(dir), false);
  assert.equal((await s.backend.listSessions()).sessions.some((e) => e.sessionId === sessionId), false);
  assert.deepEqual(await s.backend.delete(sessionId), { leftover: null, store: {} }, "already gone");

  const other = await talked(t, s);
  await other.handle.close();
  s.w.client = { deleteSession: () => async (id) => Promise.reject(new Error(`Failed to delete session ${id}: busy`)) };
  await assert.rejects(s.backend.delete(other.sessionId), /Failed to delete session .*: busy/);
  assert.ok(existsSync(path.join(s.home, "session-state", other.sessionId)));
  assert.ok(s.leases.every((l) => l.released));
});

test("a fork of a session that was deleted is refused by the runtime; nothing new is listed", async (t) => {
  const s = await setup(t);
  const { handle, sessionId, cwd } = await talked(t, s);
  await handle.close();
  await s.backend.delete(sessionId);
  await assert.rejects(s.backend.fork(sessionId, at(2, "second"), { cwd, name: "x" }));
  assert.deepEqual((await s.backend.listSessions()).sessions, []);
});
