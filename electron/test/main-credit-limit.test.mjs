// The credit limit in main.mjs, on the double: main cannot be loaded without Electron, so its functions are taken from
// its text (as main-sdk-backend.test.mjs reads it) and run with a real SDK handle on the scripted runtime; the window
// (send), the keeper and the notifications are recorders.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createLimitState, KEEPER_LIMIT_ERROR } from "../credit-limit.mjs";
import { createChainState, originOf } from "../fallback.mjs";
import { beginPrompt, endPrompt } from "../prompt-count.mjs";
import { created, scenarioFile, setup, sleep, until } from "./sdk-backend-helper.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(path.join(ROOT, "main.mjs"), "utf8").replace(/\r\n/g, "\n");

/** The whole text of a top-level function or IPC handler. */
function source(start) {
  const at = main.indexOf(`\n${start}`);
  assert.notEqual(at, -1, `not found: ${start}`);
  const rest = main.slice(at);
  const end = /\n\}(\);)?\n/.exec(rest);
  return rest.slice(0, end.index + end[0].length);
}

// "big" answers and uses 47.26 credits; anything else answers
const SCENARIO = scenarioFile(`{ prompts: (text, n) => {
  const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
  if (text === "big") return [chunk("Done."), { credits: 47.26 }, { end: "end_turn" }];
  return [chunk("Answer."), { end: "end_turn" }];
} }`);

/** A view without its revision. */
const noRev = ({ rev, ...view }) => (assert.equal(typeof rev, "number"), view);

const RELAY = { human() {} }; // a relay client, for what the chains need of it

/** Main's credit limit code around one open session of the double. */
async function mainWith(t, { relay = null } = {}) {
  const s = await setup(t, { scenario: SCENARIO });
  const { handle: session } = await created(t, s);
  const { sessionId } = session;
  const log = []; // what main does, in order: [what, payload]
  const handlers = {};
  const none = new Map();
  const open = new Map();
  const quiet = () => {};
  const deps = {
    open, createLimitState, KEEPER_LIMIT_ERROR, originOf, beginPrompt, endPrompt,
    handle: (channel, fn) => (handlers[channel] = fn),
    send: (channel, payload) => log.push([channel, payload]),
    keeper: { replan: (id) => log.push(["replan", id]), whenIdle: async () => {}, activity: quiet, turnStarted: quiet, turnEnded: quiet },
    keeperOn: () => false,
    keeperMarker: { set: quiet, clear: quiet },
    hookReloader: { settled: async () => {} },
    turnRunning: (entry) => Boolean(entry.prompting),
    notifyIfUnfocused: (title, body) => log.push(["notify", { title, body }]),
    reportActivity: quiet,
    usage: { refresh: quiet },
    commandCall: () => null,
    promptBlocks: async (text) => ({ blocks: [{ type: "text", text }], notes: [] }),
    friendly: (e) => e.message,
    viewConfig: (_id, options) => options,
    reopenCards: none, linkCards: none, actionCards: none,
    heldCache: { list: () => [] },
  };
  const code = [
    "function getOpen(", "function changeLimit(", "function watchLimit(", "function recipientName(", "function chainPrompt(", "async function keeperRun(",
    "async function resumeSession(", 'handle("limit:get"', 'handle("limit:set"', 'handle("limit:answer"',
    'handle("sessions:prompt"',
  ].map(source).join("\n");
  const fns = new Function(...Object.keys(deps), `${code}\nreturn { watchLimit, keeperRun, resumeSession };`)(...Object.values(deps));
  const entry = { handle: session, cwd: "/w", relay, chain: createChainState(), limit: createLimitState(), get configOptions() { return session.configOptions; } };
  open.set(sessionId, entry);
  fns.watchLimit(sessionId, entry);
  const views = () => log.filter(([what]) => what === "session:limit").map(([, p]) => p);
  const limits = () => views().map(noRev);
  const count = (what) => log.filter(([w]) => w === what).length;
  const call = (channel, ...args) => handlers[channel](sessionId, ...args);
  /** A crossing of the limit of 30, with its figure read. */
  const cross = async () => {
    await call("limit:set", 30);
    await call("sessions:prompt", "big", "app");
    await until(() => limits().at(-1).card?.used === 47.26, 5000, "the credits used");
  };
  return { session, sessionId, entry, open, log, views, limits, count, call, cross, ...fns };
}

const card = (extra = {}) => ({ status: "open", kind: "cut", limit: 30, used: null, raised: false, from: null, chain: null, ...extra });

test("an attached session tells its limit once, and every change of it", async (t) => {
  const m = await mainWith(t);
  assert.deepEqual(m.limits(), [{ sessionId: m.sessionId, limit: null, card: null }]);
  assert.deepEqual(noRev(await m.call("limit:set", 50)), { limit: 50, card: null });
  assert.deepEqual(m.limits().slice(1), [{ sessionId: m.sessionId, limit: 50, card: null }]);
  assert.deepEqual(noRev(await m.call("limit:set", null)), { limit: null, card: null });
  assert.deepEqual(m.limits().at(-1), { sessionId: m.sessionId, limit: null, card: null });
  assert.equal(m.count("replan"), 0, "no card came or went");
  assert.match(source("function attach("), /\n    limit: createLimitState\(\),\n[^]*\n  open\.set\(sessionId, entry\);[^]*\n  watchLimit\(sessionId, entry\);\n/);
});

test("limit:set takes null or a finite positive number, and refuses the rest before the handle is asked", async (t) => {
  const m = await mainWith(t);
  const asked = [];
  m.session.setCreditLimit = async (v) => (asked.push(v), { limit: v });
  for (const bad of [0, -5, NaN, Infinity, "50", undefined, {}, true]) await assert.rejects(m.call("limit:set", bad), /credit limit/, String(bad));
  assert.deepEqual(asked, []);
  await m.call("limit:set", 50.5);
  await m.call("limit:set", null);
  assert.deepEqual(asked, [50.5, null]);
});

test("a blocked prompt sends its open card before sessions:prompt answers; one notification per reached limit", async (t) => {
  const m = await mainWith(t);
  await m.cross();
  assert.deepEqual(m.limits().at(-1).card, card({ kind: "finished", used: 47.26 }));
  assert.equal(m.count("notify"), 1, "not again for the figure");
  assert.deepEqual(m.log.find(([w]) => w === "notify")[1], { title: "A session reached its credit limit", body: "Open Copilot Sessions to raise it or stop." });
  assert.equal(m.count("replan"), 1, "the keeper hears of the block once");
  const before = m.limits().length;
  const atAnswer = await m.call("sessions:prompt", "more", "app").then(() => m.limits().slice(before));
  assert.deepEqual(atAnswer[0], { sessionId: m.sessionId, limit: 30, card: card({ used: 47.26 }) });
  assert.equal(m.count("notify"), 2);
});

test("the open of a session already open sends the card again", async (t) => {
  const m = await mainWith(t);
  await m.cross();
  const last = m.limits().at(-1);
  const before = m.limits().length;
  assert.equal((await m.resumeSession(m.sessionId, "/w")).alreadyOpen, true);
  assert.deepEqual(m.limits().slice(before), [last]);
});

test("Stop here keeps a stopped card and ends a cut chain without a forward", async (t) => {
  const m = await mainWith(t, { relay: RELAY });
  await m.cross();
  const origin = { kind: "relay", fromKey: "cli:x", fromName: "Bob" };
  await m.call("sessions:prompt", "more", "relay", { seq: "c1", first: true, origin });
  assert.deepEqual(m.limits().at(-1).card, card({ used: 47.26, from: "Bob", chain: { id: "c1", origin: m.entry.chain.snapshot().origin } }));
  assert.equal(m.entry.chain.snapshot().seq, "c1", "the blocked turn left the chain open");
  assert.equal(await m.call("limit:answer", "continue"), false, "not raised");
  assert.ok(await m.call("limit:answer", "stop"));
  assert.equal(m.entry.chain.snapshot().seq, null);
  await m.resumeSession(m.sessionId, "/w");
  assert.equal(m.limits().at(-1).card.status, "stopped");
  await assert.rejects(m.call("limit:answer", "maybe"));
});

test("Stop here sends the card as it is after it: stopped, or none when the limit was raised already", async (t) => {
  const m = await mainWith(t);
  await m.cross();
  await m.call("sessions:prompt", "more", "app");
  let before = m.log.length;
  assert.ok(await m.call("limit:answer", "stop"));
  assert.deepEqual(m.log.slice(before).map(([w, p]) => [w, noRev(p)]), [["session:limit", { sessionId: m.sessionId, limit: 30, card: card({ used: 47.26, status: "stopped" }) }]]);
  before = m.log.length;
  assert.equal(await m.call("limit:answer", "stop"), false);
  assert.deepEqual(m.log.slice(before), [], "a refused answer sends nothing");
  await m.call("sessions:prompt", "more", "app"); // opens the card again
  await m.call("limit:set", 80);
  before = m.log.length;
  assert.ok(await m.call("limit:answer", "stop"));
  assert.deepEqual(m.log.slice(before).map(([w]) => w), ["replan", "session:limit"]);
  assert.deepEqual(m.limits().at(-1), { sessionId: m.sessionId, limit: 80, card: null });
});

test("the calls answer with the view the window was last sent; a continue, of which nothing is sent, with a newer one", async (t) => {
  const m = await mainWith(t);
  const sent = () => {
    const { sessionId, ...view } = m.views().at(-1);
    return view;
  };
  assert.deepEqual(await m.call("limit:set", 50), sent());
  await m.cross();
  await m.call("sessions:prompt", "more", "app"); // a cut turn's card
  assert.deepEqual(await m.call("limit:get"), sent());
  assert.equal(sent().card.status, "open");
  assert.deepEqual(await m.call("limit:set", 80), sent());
  assert.equal(sent().card.raised, true);
  const continued = await m.call("limit:answer", "continue");
  assert.ok(continued.rev > sent().rev && continued.card === null, JSON.stringify(continued));
  assert.deepEqual(await m.call("limit:get"), continued);
  await m.call("sessions:prompt", "big", "app");
  assert.deepEqual(await m.call("limit:answer", "stop"), sent());
  assert.equal(sent().card.status, "stopped");
  const revs = m.views().map((v) => v.rev);
  for (let i = 1; i < revs.length; i++) assert.ok(revs[i] > revs[i - 1], revs.join(", "));
  // attached again (a restart in place): newer than all before it
  m.entry.limit = createLimitState();
  m.watchLimit(m.sessionId, m.entry);
  assert.ok(m.views().at(-1).rev > revs.at(-1));
});

test("a chain of the owner has no sender waiting", async (t) => {
  const m = await mainWith(t, { relay: RELAY });
  await m.cross();
  await m.call("sessions:prompt", "more", "app", { seq: "c1", first: true, origin: { kind: "owner" } });
  const { from, chain } = m.limits().at(-1).card;
  assert.equal(from, null);
  assert.equal(chain.id, "c1");
});

test("a raise and Continue: the chain goes on; no session:limit and no keeper plan before the window's Continue.", async (t) => {
  const m = await mainWith(t, { relay: RELAY });
  await m.cross();
  await m.call("sessions:prompt", "more", "relay", { seq: "c1", first: true, origin: { kind: "relay", fromKey: "cli:x", fromName: "Bob" } });
  await m.call("limit:set", 80);
  assert.equal(m.limits().at(-1).card.raised, true);
  assert.equal(m.count("replan"), 1, "still blocked");
  const before = m.log.length;
  assert.deepEqual(noRev(await m.call("limit:answer", "continue")), { limit: 80, card: null });
  assert.deepEqual(m.log.slice(before), [], "nothing sent, and no paid ping or compaction can start");
  assert.equal(m.entry.limit.blocked(), false);
  assert.equal(m.entry.chain.snapshot().seq, "c1");
});

test("the figure that comes after the turn keeps what its word said of the chain", async (t) => {
  const m = await mainWith(t, { relay: RELAY });
  await m.call("limit:set", 30);
  await m.call("sessions:prompt", "big", "relay", { seq: "c1", first: true, origin: { kind: "relay", fromKey: "cli:x", fromName: "Bob" } });
  m.entry.chain.start(); // the window ended the finished chain before the figure was read
  await until(() => m.limits().at(-1).card.used === 47.26, 5000, "the credits used");
  assert.equal(m.limits().at(-1).card.from, "Bob");
});

for (const kind of ["ping", "compact"]) {
  test(`a keeper's ${kind} over the limit gives up: a finished card, the keeper's error and one notice`, async (t) => {
    const m = await mainWith(t, { relay: RELAY });
    await m.cross();
    m.entry.chain.start({ seq: "old", origin: { kind: "relay", fromKey: "cli:x", fromName: "Bob" } });
    const before = m.limits().length;
    const res = await m.keeperRun(m.sessionId, "x", kind);
    assert.equal(res.error, "credit limit reached");
    await until(() => m.limits().length >= before + 2, 5000, "the word and the figure");
    await sleep(20);
    for (const p of m.limits().slice(before)) assert.deepEqual(p.card, card({ kind: "finished", used: 47.26 }));
    assert.deepEqual(m.log.filter(([w]) => w === "session:notice").map(([, p]) => p), [{ sessionId: m.sessionId, text: "Keep cache: credit limit reached" }]);
  });
}

test("a keeper's ping under the limit has no error and no notice", async (t) => {
  const m = await mainWith(t);
  assert.deepEqual(await m.keeperRun(m.sessionId, "x", "ping"), { text: "", toolCalled: false, error: null });
  assert.equal(m.count("session:notice"), 0);
});

test("what a handle that is no longer the session's says is not told", async (t) => {
  const m = await mainWith(t);
  m.open.delete(m.sessionId);
  const before = m.log.length;
  await m.session.setCreditLimit(30);
  await m.session.prompt([{ type: "text", text: "big" }]);
  assert.equal(m.log.length, before);
});

test("the preload passes the limit's calls and its event", () => {
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8");
  assert.match(preload, /setCreditLimit: \(sessionId, value\) => call\("limit:set", sessionId, value\),/);
  assert.match(preload, /getCreditLimit: \(sessionId\) => call\("limit:get", sessionId\),/);
  assert.match(preload, /limitAnswer: \(sessionId, answer\) => call\("limit:answer", sessionId, answer\),/);
  assert.match(preload, /onLimit: on\("session:limit"\),/);
});
