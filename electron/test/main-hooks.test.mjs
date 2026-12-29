// The Hooks section's wiring in main.mjs and the cache keeper's marker, on the double: main cannot be loaded without
// Electron, so its functions are taken from its text (as main-credit-limit.test.mjs does) and run with a real SDK
// handle on the scripted runtime, real hook files in temporary folders and real git. COPILOT_HOME is a temporary
// folder (setup), never the user's.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isLimitNotice } from "../backend/sdk-limits.mjs";
import { commandNames } from "../backend/sdk-commands.mjs";
import { autopilotOn, createReplayFilter } from "../cache-keeper.mjs";
import { createKeeperRunner } from "../cache-keeper-runner.mjs";
import { createLimitState, KEEPER_LIMIT_ERROR } from "../credit-limit.mjs";
import { findModelOption } from "../delegation.mjs";
import { createChainState, decideForward, originOf } from "../fallback.mjs";
import { heldKind } from "../held-replies.mjs";
import { copilotHome } from "../history.mjs";
import { EVENTS } from "../hook-file.mjs";
import { createHookReloader } from "../hook-reload.mjs";
import { createHookStore, otherHooks } from "../hook-store.mjs";
import { createKeeperMarker } from "../keeper-marker.mjs";
import { beginPrompt, endPrompt } from "../prompt-count.mjs";
import { createGit } from "../repo-git.mjs";
import { runProgram } from "../run-program.mjs";
import { TURN_CONTENT } from "../session-updates.mjs";
import { fresh, scenarioFile, setup, sleep, spyRpc, until } from "./sdk-backend-helper.mjs";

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

/** The whole text of main's section on hooks. */
function hooksSection() {
  const at = main.indexOf("\n// ---------- Copilot hooks ----------\n");
  assert.notEqual(at, -1, "main has no section on hooks");
  return main.slice(at, main.indexOf("\n// ---------- ", at + 1));
}

// "slow" is a turn of 300 ms, "fail" one that fails; anything else answers at once
const SCENARIO = scenarioFile(`{ prompts: (text, n) => {
  const answer = { u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: "." } } };
  return text === "slow" ? [{ wait: 300 }, answer, { end: "end_turn" }] : [answer, { end: "end_turn" }];
} }`);

/** A git repository in a folder of its own; native: git answers without Windows' short names (RUNNER~1). */
function repo() {
  const dir = realpathSync.native(fresh("repo"));
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

const script = (extra = {}) => ({ event: "preToolUse", name: "guard", kind: "script", source: "inline", bash: "exit 0", ...extra });
const stopPrompt = { event: "agentStop", name: "tests", kind: "prompt", source: "inline", text: "Run the tests." };

/** Main's hooks section, prompts and keeper turns around sessions of the double. `reload` is each session's
 *  plugins.reload, `discover` the runtime's hooks.discover. */
async function mainWith(t, { reload = async () => ({}), discover = async () => ({ hooks: [], warnings: [], errors: [] }), git } = {}) {
  const calls = [];
  const s = await setup(t, { scenario: SCENARIO, wrap: { session: { rpc: spyRpc(calls, { "plugins.reload": reload }) } } });
  const sent = [];
  const asked = []; // what discover was called with
  const dialogs = [];
  const handlers = {};
  const open = new Map();
  const quiet = () => {};
  const none = new Map();
  const deps = {
    open, copilotHome, createHookStore, createHookReloader, otherHooks, EVENTS, runProgram,
    createGit: git ?? createGit,
    os: { homedir: () => s.home },
    knownFolders: new Set(),
    handle: (channel, fn) => (handlers[channel] = fn),
    send: (channel, payload) => sent.push([channel, payload]),
    runtimeStopping: Promise.resolve(), runtimeStopPending: false,
    runtime: { stopAll: async () => {}, withClient: async (opts, fn) => fn({ rpc: { hooks: { discover: async (p) => (asked.push([opts, p]), discover(p)) } } }) },
    settingsCommand: () => ({ command: "copilot" }),
    friendly: (e) => e.message,
    dialog: { showOpenDialog: async (_win, options) => (dialogs.push(options), { canceled: dialogs.length > 1, filePaths: ["/picked"] }) },
    win: null, existsSync,
    keeperMarker: createKeeperMarker({ copilotHome }),
    keeper: { replan: quiet, whenIdle: async () => {}, activity: quiet, turnStarted: quiet, turnEnded: quiet, closed: quiet },
    keeperOn: () => false,
    // what attach, the prompt and the keeper's turn need besides
    relayStart: () => null, createChainState, createLimitState, commandNames, isLimitNotice, TURN_CONTENT, beginPrompt, endPrompt,
    usage: { context: quiet, refresh: quiet, forget: quiet },
    checkAgent: quiet, viewConfig: (_id, o) => o, followNativeTier: quiet, watchLimit: quiet,
    tracker: { update: quiet, closed: quiet, permission: quiet }, pins: none,
    dropReopenCards: quiet, dropLinkCards: quiet, pendingRequests: { dropForParent: quiet, hasParent: () => false },
    heldCache: { drop: quiet, list: () => [] }, heldKind,
    commandCall: () => null, promptBlocks: async (text) => ({ blocks: [{ type: "text", text }], notes: [] }), originOf,
    // what a create and an open need besides
    requireDir: quiet, normalizeCommand: () => ({ command: "" }), promptFor: () => "", commandFor: () => s.settings, resolveCommand: () => s.settings,
    loadSettings: () => ({}), effectiveTier: () => "default", sessionTier: () => "default", relayPrepare: () => ({ server: null }),
    prompts: { set: quiet }, commands: { set: quiet }, closedWhileOpening: new Map(), createReplayFilter, STATE_ONLY: { pass: () => false }, stopHandle: (h) => h.close(),
    backend: { createSession: (o) => s.backend.createSession(o), openSession: (o) => s.backend.openSession(o), stopAll: async () => {} },
    KEEPER_LIMIT_ERROR, findModelOption, autopilotOn, historyBusy: new Set(), reopenCards: none, linkCards: none, actionCards: none,
  };
  const code = [
    "function attach(", "function getOpen(", "function reportActivity(", "function stopKeeperTurn(", "function keeperFacts(",
    "async function keeperRun(", "async function closeEntry(", "function chainPrompt(", "function cancelTurn(",
    "async function createSession(", "function dropFailedStart(", "function killAll(", "async function openSession(", 'handle("sessions:cancel"', 'handle("sessions:prompt"', 'handle("dialog:pickFile"',
  ].map(source).join("\n");
  const lines = ["const turnRunning = ", "const waitsForUser ="].map((l) => main.slice(main.indexOf(`\n${l}`)).split(";\n")[0] + ";").join("");
  const fns = new Function(...Object.keys(deps), `${lines}\n${hooksSection()}\n${code}\nreturn { attach, keeperRun, keeperFacts, closeEntry, createSession, openSession, killAll };`)(...Object.values(deps));
  /** A session open in `cwd`, its repository looked up. */
  const session = async (cwd) => {
    const session = await s.backend.createSession(s.params({ cwd }));
    const entry = fns.attach(session.sessionId, session, cwd, null);
    await session.start();
    if (!git) await until(() => entry.gitRoot !== undefined, 5000, "the session's repository");
    return { id: session.sessionId, session, entry };
  };
  const call = (channel, ...args) => handlers[channel](...args);
  const reloads = () => calls.filter(([p]) => p === "plugins.reload").length;
  const save = async (root, input) => call("hooks:save", root, input, (await call("hooks:list", root)).rev);
  return { ...fns, s, home: s.home, open, deps, sent, asked, dialogs, call, session, reloads, save };
}

const markers = (home) => {
  const dir = path.join(home, "copilot-relay", "pings");
  return existsSync(dir) ? readdirSync(dir) : [];
};
/** The console's warnings, kept out of the output: their texts. */
const warnings = (t) => {
  const warned = [];
  t.mock.method(console, "warn", (...a) => warned.push(a.join(" ")));
  return warned;
};
const deferred = () => {
  const d = {};
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }));
  return d;
};

test("scopes are the git roots of the known folders, once each and sorted; a folder without one is left out", async (t) => {
  const m = await mainWith(t);
  const [a, b] = [repo(), repo()];
  mkdirSync(path.join(a, "sub"));
  for (const dir of [b, a, path.join(a, "sub"), fresh("plain"), path.join(a, "gone")]) m.deps.knownFolders.add(dir);
  assert.deepEqual(await m.call("hooks:scopes"), [a, b].sort());
});

test("a folder git fails on does not fail the scopes, and git's time is bounded", async (t) => {
  const warned = warnings(t);
  const limits = [];
  const git = (_run, options) => {
    limits.push(options.timeoutMs);
    return { where: async (dir) => { if (dir === "/bad") throw new Error("no answer"); return { root: dir, prefix: "" }; } };
  };
  const m = await mainWith(t, { git });
  for (const dir of ["/bad", "/good"]) m.deps.knownFolders.add(dir);
  assert.deepEqual(await m.call("hooks:scopes"), ["/good"]);
  assert.deepEqual(limits, [5000]);
  assert.deepEqual(warned, ["[hooks] no git root for /bad: no answer"]);
});

test("the scopes run at most 8 gits at a time, over every folder", async (t) => {
  let running = 0;
  let most = 0;
  const where = async (dir) => {
    most = Math.max(most, ++running);
    await sleep(2);
    running--;
    return { root: dir, prefix: "" };
  };
  const m = await mainWith(t, { git: () => ({ where }) });
  const dirs = Array.from({ length: 30 }, (_, i) => `/r${i}`);
  for (const dir of dirs) m.deps.knownFolders.add(dir);
  assert.deepEqual(await m.call("hooks:scopes"), dirs.sort());
  assert.equal(most, 8);
});

test("a root that is not in the last scopes is refused by every call", async (t) => {
  const m = await mainWith(t);
  const root = repo();
  const all = [["hooks:list", root], ["hooks:others", root], ["hooks:save", root, script(), ""], ["hooks:delete", root, "x", ""], ["hooks:setEnabled", root, "x", true, ""]];
  for (const [channel, ...args] of all) await assert.rejects(m.call(channel, ...args), /^Error: Unknown repository\.$/, channel);
  await assert.rejects(m.call("hooks:list", undefined), /Unknown repository/);
  assert.ok(!existsSync(path.join(root, ".github")));
  m.deps.knownFolders.add(root);
  await m.call("hooks:scopes");
  assert.equal((await m.call("hooks:list", root)).file, path.join(root, ".github", "hooks", "copilot-relay.json"));
});

test("save, switch and delete answer an id or {}, and { changed, message } for a file changed on disk", async (t) => {
  const m = await mainWith(t);
  const empty = await m.call("hooks:list", null);
  assert.deepEqual(empty, { file: path.join(m.home, "hooks", "copilot-relay.json"), rev: "", error: "", hooks: [], foreign: [], events: EVENTS });
  const { id } = await m.call("hooks:save", null, script(), empty.rev);
  const { rev, hooks } = await m.call("hooks:list", null);
  assert.deepEqual(hooks.map((h) => [h.id, h.enabled]), [[id, true]]);
  const changed = { changed: true, message: "The hook file changed on disk. The list was read again." };
  assert.deepEqual(await m.call("hooks:save", null, script(), empty.rev), changed);
  assert.deepEqual(await m.call("hooks:delete", null, id, empty.rev), changed);
  assert.deepEqual(await m.call("hooks:setEnabled", null, id, false, empty.rev), changed);
  assert.deepEqual(await m.call("hooks:setEnabled", null, id, false, rev), {});
  const off = await m.call("hooks:list", null);
  assert.equal(off.hooks[0].enabled, false);
  assert.deepEqual(await m.call("hooks:delete", null, id, off.rev), {});
  assert.deepEqual((await m.call("hooks:list", null)).hooks, []);
  await assert.rejects(m.call("hooks:save", null, script({ name: "" }), ""), /Give the hook a name/);
});

test("a save reaches an idle session of its scope as one reload; a session of another repository gets none", async (t) => {
  const m = await mainWith(t);
  const [a, b] = [repo(), repo()];
  mkdirSync(path.join(a, "sub"));
  const one = await m.session(path.join(a, "sub"));
  const two = await m.session(b);
  const plain = await m.session(fresh("plain"));
  assert.deepEqual([one, two, plain].map((x) => x.entry.gitRoot), [a, b, null]);
  const seen = [];
  for (const x of [one, two, plain]) {
    const reload = x.session.reloadHooks.bind(x.session);
    x.session.reloadHooks = () => (seen.push(x.id), reload());
  }
  await m.call("hooks:scopes");
  await m.save(a, script());
  await until(() => m.reloads() === 1);
  assert.deepEqual(seen, [one.id]);
  await m.save(null, script());
  await until(() => m.reloads() === 4);
  assert.deepEqual(seen.slice(1).sort(), [one.id, two.id, plain.id].sort());
  // a refused write reloads nothing
  await m.call("hooks:save", null, script(), "old");
  await sleep(20);
  assert.equal(m.reloads(), 4);
});

test("the open does not wait for the repository; until it is known a session takes every change", async (t) => {
  const answer = deferred();
  const root = fresh("slow");
  const m = await mainWith(t, { git: () => ({ where: () => answer.promise }) });
  const { entry } = await m.session(root);
  assert.equal(entry.gitRoot, undefined);
  m.deps.knownFolders.clear();
  await m.save(null, script());
  await until(() => m.reloads() === 1);
  answer.resolve({ root, prefix: "" });
  await until(() => entry.gitRoot === root);
});

test("during a turn there is no reload until it ends, then one for several changes", async (t) => {
  const m = await mainWith(t);
  const { id } = await m.session(fresh());
  const turn = m.call("sessions:prompt", id, "slow", "app");
  await until(() => m.open.get(id).prompting);
  await m.save(null, script());
  await m.save(null, script({ name: "second" }));
  await sleep(30);
  assert.equal(m.reloads(), 0);
  assert.equal(await turn, "end_turn");
  await until(() => m.reloads() === 1);
  await sleep(30);
  assert.equal(m.reloads(), 1);
});

test("a prompt waits for the running reload, also of a save made while its files were read", async (t) => {
  const running = deferred();
  const m = await mainWith(t, { reload: () => running.promise });
  const { id, session } = await m.session(fresh());
  const reading = deferred();
  const order = [];
  const prompt = session.prompt.bind(session);
  session.prompt = (...a) => (order.push("prompt"), prompt(...a));
  m.deps.keeper.whenIdle = () => reading.promise; // the prompt's first wait
  const turn = m.call("sessions:prompt", id, "hello", "app");
  await m.save(null, script());
  await until(() => m.reloads() === 1);
  reading.resolve();
  await sleep(30);
  assert.deepEqual(order, []);
  order.push("reloaded");
  running.resolve({});
  assert.equal(await turn, "end_turn");
  assert.deepEqual(order, ["reloaded", "prompt"]);
  // the wait stands after the other ones
  const text = source('handle("sessions:prompt"');
  const at = (what) => (assert.notEqual(text.indexOf(what), -1, what), text.indexOf(what));
  assert.ok(at("await promptBlocks(") < at("hookReloader.settled(") && at("await keeper.turnStarted(") < at("hookReloader.settled("));
  assert.doesNotMatch(text.slice(at("hookReloader.settled("), at("beginPrompt(")), /await/);
});

test("a message steered into a turn is not held by a reload; one whose turn has ended is", async (t) => {
  const running = deferred();
  const m = await mainWith(t, { reload: () => running.promise });
  const { id, entry, session } = await m.session(fresh());
  const taken = [];
  session.prompt = async (blocks) => (taken.push(blocks[0].text), "end_turn");
  await m.save(null, script());
  await until(() => m.reloads() === 1);
  entry.prompting = 1; // a turn is running
  await m.call("sessions:prompt", id, "steered", "app", null, { steer: true });
  assert.deepEqual(taken, ["steered"]);
  entry.prompting = 0;
  const late = m.call("sessions:prompt", id, "late", "app", null, { steer: true });
  await sleep(20);
  assert.deepEqual(taken, ["steered"]);
  running.resolve({});
  await late;
  assert.deepEqual(taken, ["steered", "late"]);
});

test("a session closed while its prompt waits for the reload: the prompt fails as one of a closed session", async (t) => {
  const m = await mainWith(t, { reload: () => new Promise(() => {}) });
  const { id } = await m.session(fresh());
  await m.save(null, script());
  await until(() => m.reloads() === 1);
  const turn = m.call("sessions:prompt", id, "hello", "app");
  turn.catch(() => {});
  await sleep(20);
  await m.closeEntry(id);
  await assert.rejects(turn, /The session was closed\./);
});

for (const how of ["create", "open"]) {
  test(`a save while a session starts (${how}) reloads that session once it is attached; a start without one reloads nothing`, async (t) => {
    const m = await mainWith(t);
    const cwd = fresh();
    const { id, session } = await m.session(cwd);
    await session.prompt([{ type: "text", text: "hello" }]); // a session without a turn is not kept
    const start = (id) => (how === "create" ? m.createSession(cwd) : m.openSession(id, cwd));
    const name = how === "create" ? "createSession" : "openSession";
    // a restart in place is this close and this open
    await m.closeEntry(id);
    const { sessionId } = await start(id);
    await sleep(30);
    assert.equal(m.reloads(), 0);
    await m.closeEntry(sessionId);
    const other = await m.session(fresh());
    const real = m.deps.backend[name];
    m.deps.backend[name] = async (o) => {
      const handle = await real(o); // Copilot has read the files
      await m.save(null, script());
      return handle;
    };
    const again = await start(id);
    await until(() => m.reloads() === 2, 5000, "the reloads of the open session and the started one");
    await sleep(30);
    assert.equal(m.reloads(), 2);
    assert.ok(m.open.has(again.sessionId) && m.open.has(other.id));
  });
}

test("Stop while a prompt waits, for the keeper or a reload: it never goes out and answers \"unread\"", async (t) => {
  const running = deferred();
  const m = await mainWith(t, { reload: () => running.promise });
  const { id, entry, session } = await m.session(fresh());
  const taken = [];
  session.prompt = async (blocks) => (taken.push(blocks[0].text), "end_turn");
  session.cancel = async () => {}; // no turn runs
  const idle = deferred();
  m.deps.keeper.whenIdle = () => idle.promise;
  const first = m.call("sessions:prompt", id, "one", "app");
  await m.call("sessions:cancel", id);
  idle.resolve();
  assert.equal(await first, "unread");
  await m.save(null, script());
  await until(() => m.reloads() === 1);
  const second = m.call("sessions:prompt", id, "two", "app");
  await sleep(20);
  await m.call("sessions:cancel", id);
  running.resolve({});
  assert.equal(await second, "unread");
  assert.deepEqual(taken, []);
  assert.ok(!entry.prompting);
  assert.equal(await m.call("sessions:prompt", id, "three", "app"), "end_turn", "an earlier Stop does not hold it");
  assert.deepEqual(taken, ["three"]);
});

test("Stop while a prompt of a reply chain waits: the chain hears of it, and its end forwards nothing", async (t) => {
  const m = await mainWith(t);
  const { id, entry, session } = await m.session(fresh());
  session.cancel = async () => {}; // no turn runs
  entry.relay = { human() {}, state() {}, stop() {} };
  const origin = { kind: "relay", fromKey: "cli:x", fromName: "Bob" };
  const forward = () => decideForward({ snapshot: entry.chain.snapshot(), tools: { send_message: false }, parentKey: null, reported: false });
  const ask = async (meta) => {
    const idle = deferred();
    m.deps.keeper.whenIdle = () => idle.promise;
    const turn = m.call("sessions:prompt", id, "x", "relay", meta);
    await m.call("sessions:cancel", id);
    idle.resolve();
    return turn;
  };
  assert.equal(await m.call("sessions:prompt", id, "x", "relay", { seq: "c1", first: true, origin }), "end_turn");
  assert.ok(forward(), "a chain that ended by itself is forwarded");
  // a later prompt of the same chain, then the first one of a new chain
  assert.equal(await ask({ seq: "c1", first: false, origin }), "unread");
  assert.equal(entry.chain.snapshot().lastStop, "cancelled");
  assert.equal(forward(), null);
  assert.equal(await ask({ seq: "c2", first: true, origin }), "unread");
  // the seq the window's fallback:chainEnded names, so main ends this chain
  assert.deepEqual([entry.chain.snapshot().seq, entry.chain.snapshot().lastStop], ["c2", "cancelled"]);
  assert.equal(forward(), null);
});

test("a keeper turn stopped by main, while a prompt waits for it, does not stop the prompt", async (t) => {
  const m = await mainWith(t);
  const { id, entry, session } = await m.session(fresh());
  const ping = deferred();
  const { prompt, cancel } = session;
  session.prompt = () => ping.promise;
  session.cancel = async () => ping.resolve("cancelled");
  const turn = m.keeperRun(id, "x", "ping");
  m.deps.keeper.whenIdle = () => turn;
  const waiting = m.call("sessions:prompt", id, "hello", "app");
  entry.update({ sessionUpdate: "tool_call", toolCallId: "1" });
  await turn;
  Object.assign(session, { prompt, cancel });
  assert.equal(await waiting, "end_turn");
});

test("a failed reload is told to the window and logged; the save is done", async (t) => {
  const warned = warnings(t);
  const m = await mainWith(t, { reload: async () => { throw new Error("no reload here"); } });
  const { id } = await m.session(fresh());
  assert.ok((await m.save(null, script())).id);
  await until(() => m.sent.some(([c]) => c === "hooks:reloadFailed"));
  assert.deepEqual(m.sent.filter(([c]) => c === "hooks:reloadFailed").map(([, p]) => p.sessionId), [id]);
  assert.match(m.sent.find(([c]) => c === "hooks:reloadFailed")[1].message, /no reload here/);
  assert.deepEqual(warned, [`[hooks] session ${id} did not read the changed hooks: no reload here`]);
});

test("every place that ends the keeper's state of a session ends its reloads", () => {
  const count = (what) => main.split(what).length - 1;
  assert.ok(count("  keeper.closed(sessionId);") >= 4);
  assert.equal(count("hookReloader.closed(sessionId);"), count("keeper.closed(sessionId);"));
});

test("hooks:others: the runtime's hooks without the app's own file of the scope", async (t) => {
  let hooks = [];
  const m = await mainWith(t, { discover: async () => ({ hooks, warnings: ["w"], errors: ["e"] }) });
  const root = repo();
  m.deps.knownFolders.add(root);
  await m.call("hooks:scopes");
  await m.save(root, script());
  await m.save(null, script());
  const row = (file, extra) => ({ id: "1", hookType: "preToolUse", origin: "repository", source: "a", enabled: true, definitionFileUri: file && pathToFileURL(file).href, ...extra });
  const own = path.join(root, ".github", "hooks", "copilot-relay.json");
  const users = path.join(m.home, "hooks", "copilot-relay.json");
  hooks = [row(own), row(users, { origin: "user", source: "u" }), row(undefined, { source: undefined, enabled: false }), row(path.join(root, "x.json")), row(null, { definitionFileUri: "not a uri" })];
  const view = { event: "preToolUse", origin: "repository", source: "a", enabled: true };
  assert.deepEqual(await m.call("hooks:others", root), {
    hooks: [{ ...view, origin: "user", source: "u" }, { ...view, source: "", enabled: false }, view, view],
    warnings: ["w"], errors: ["e"], failed: null,
  });
  assert.equal((await m.call("hooks:others", null)).hooks.length, 4, "the user's file is the scope's own now");
  assert.deepEqual(m.asked, [[{ command: "copilot", deadlineMs: 10_000 }, { projectPaths: [root] }], [{ command: "copilot", deadlineMs: 10_000 }, {}]]);
});

test("hooks:others: the scope's own file under a linked folder is the app's too", { skip: process.platform === "win32" }, () => {
  const dir = realpathSync(fresh("real"));
  const link = path.join(fresh("links"), "link");
  symlinkSync(dir, link);
  writeFileSync(path.join(dir, "copilot-relay.json"), "{}");
  const answer = { hooks: [{ hookType: "agentStop", origin: "user", enabled: true, definitionFileUri: pathToFileURL(path.join(dir, "copilot-relay.json")).href }] };
  assert.deepEqual(otherHooks(answer, path.join(link, "copilot-relay.json"), process.platform), { hooks: [], warnings: [], errors: [] });
});

test("hooks:others: a runtime without the call answers with `failed`", async (t) => {
  const m = await mainWith(t, { discover: async () => { throw new Error("Unhandled method hooks.discover: method not found"); } });
  assert.deepEqual(await m.call("hooks:others", null), { hooks: [], warnings: [], errors: [], failed: "Unhandled method hooks.discover: method not found" });
});

test("the marker is there while a keeper turn runs and gone before the session is free, however the turn ends", async (t) => {
  const m = await mainWith(t);
  const { id, session, entry } = await m.session(fresh());
  const during = [];
  const look = (then) => async () => (during.push(markers(m.home)), then());
  const atEnd = [];
  let prompting = 0; // 0: the session counts as free again
  Object.defineProperty(entry, "prompting", { get: () => prompting, set: (n) => { if (n === 0) atEnd.push(markers(m.home)); prompting = n; }, configurable: true });

  session.prompt = look(() => "end_turn");
  assert.equal((await m.keeperRun(id, "x", "ping")).error, null);
  session.prompt = look(() => { throw new Error("no answer"); });
  assert.equal((await m.keeperRun(id, "x", "ping")).error, "no answer");
  session.compact = look(() => ({ success: true, text: "" }));
  assert.equal((await m.keeperRun(id, "x", "compact")).error, null);
  // stopped by a tool call
  const stopped = deferred();
  session.cancel = async () => stopped.resolve("cancelled");
  session.prompt = look(() => (entry.update({ sessionUpdate: "tool_call", toolCallId: "1" }), stopped.promise));
  assert.equal((await m.keeperRun(id, "x", "ping")).toolCalled, true);

  assert.deepEqual(during, [[id], [id], [id], [id]]);
  assert.deepEqual(atEnd, [[], [], [], []]);
  assert.deepEqual(markers(m.home), []);
});

test("a quit during a ping takes the session's marker away at once, and leaves another app's", async (t) => {
  const warned = warnings(t);
  const m = await mainWith(t);
  const { id, session } = await m.session(fresh());
  const ping = deferred();
  session.prompt = () => ping.promise;
  const turn = m.keeperRun(id, "x", "ping");
  writeFileSync(path.join(m.home, "copilot-relay", "pings", "other"), "");
  assert.deepEqual(markers(m.home).sort(), [id, "other"].sort());
  m.killAll();
  assert.deepEqual(markers(m.home), ["other"]);
  ping.resolve("cancelled");
  await turn;
  assert.deepEqual(warned, []);
});

test("a marker that cannot be removed does not fail the quit", async (t) => {
  const warned = warnings(t);
  const m = await mainWith(t);
  const { id } = await m.session(fresh());
  mkdirSync(path.join(m.home, "copilot-relay", "pings", id), { recursive: true }); // rmSync refuses a folder
  m.killAll();
  assert.equal(m.open.size, 0);
  assert.match(warned[0], /^\[cache-keeper\] the marker could not be removed: /);
});

test("a marker that cannot be written is logged; the ping is sent all the same", async (t) => {
  const warned = warnings(t);
  const m = await mainWith(t);
  const { id } = await m.session(fresh());
  writeFileSync(path.join(m.home, "copilot-relay"), "a file where the folder should be");
  assert.deepEqual(await m.keeperRun(id, "x", "ping"), { text: ".", toolCalled: false, error: null });
  assert.match(warned[0], /^\[cache-keeper\] the marker could not be written, hooks run in this turn: /);
});

test("with an agentStop prompt on, the keeper still pings", async (t) => {
  const m = await mainWith(t);
  const { id, entry } = await m.session(fresh());
  await m.save(null, stopPrompt);
  assert.equal((await m.call("hooks:list", null)).hooks[0].enabled, true);
  await until(() => m.reloads() === 1);
  entry.contextUsed = 100;
  const runs = [];
  let n = 0;
  const keeper = createKeeperRunner({
    settings: () => ({ enabled: true, pings: 1, minContext: 0 }), optedOut: () => false, facts: m.keeperFacts,
    readExpiry: async () => ({ expiresAt: Date.now() + 600_000, checkpointId: `c${++n}` }),
    run: async (...a) => (runs.push(a[2]), m.keeperRun(...a)),
    emit: () => {}, now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout, leads: { ping: 599_950 },
  });
  t.after(() => keeper.closed(id));
  await keeper.turnEnded(id);
  await until(() => runs.length === 1, 5000, "the ping");
  await keeper.whenIdle(id);
  assert.deepEqual(runs, ["ping"]);
});

test("the markers: an unsafe id gets none; clearAll takes what a crash left, only inside pings/", (t) => {
  const warned = warnings(t);
  const home = fresh("home");
  const marker = createKeeperMarker({ copilotHome: () => home });
  marker.clearAll(); // nothing there
  marker.clear("a");
  for (const id of ["../x", "a/b", "a.b", "", undefined, "a\n"]) {
    marker.set(id);
    marker.clear(id);
  }
  assert.ok(!existsSync(path.join(home, "copilot-relay")));
  assert.equal(warned.length, 6, "one line per turn");
  assert.match(warned[0], /not a file name: "..\/x"/);
  marker.set("a-1");
  marker.set("b_2");
  assert.equal(readFileSync(path.join(home, "copilot-relay", "pings", "a-1"), "utf8"), "");
  writeFileSync(path.join(home, "copilot-relay", "keep"), "");
  marker.clear("a-1");
  assert.deepEqual(markers(home), ["b_2"]);
  marker.clearAll();
  assert.deepEqual(markers(home), []);
  assert.ok(existsSync(path.join(home, "copilot-relay", "keep")));
});

test("clearAll does not follow a linked pings folder", { skip: process.platform === "win32" }, () => {
  const home = fresh("home");
  const other = fresh("other");
  writeFileSync(path.join(other, "mine"), "");
  mkdirSync(path.join(home, "copilot-relay"));
  symlinkSync(other, path.join(home, "copilot-relay", "pings"));
  createKeeperMarker({ copilotHome: () => home }).clearAll();
  assert.ok(existsSync(path.join(other, "mine")));
});

test("the markers go at the start of the one instance that runs, before a window can open", () => {
  const start = main.slice(main.indexOf("if (!app.requestSingleInstanceLock()) {"));
  const [quits, runs] = start.split("\n} else {\n");
  assert.ok(!quits.includes("keeperMarker"));
  assert.ok(runs.indexOf("keeperMarker.clearAll();") !== -1 && runs.indexOf("keeperMarker.clearAll();") < runs.indexOf("app.whenReady()"));
  assert.equal(main.split("keeperMarker.clearAll();").length, 2);
});

test("pickFile opens a file dialog at an existing path only; null when cancelled", async (t) => {
  const m = await mainWith(t);
  assert.equal(await m.call("dialog:pickFile", "Script", m.home), "/picked");
  assert.equal(await m.call("dialog:pickFile", "", path.join(m.home, "gone")), null);
  assert.deepEqual(m.dialogs, [{ title: "Script", defaultPath: m.home, properties: ["openFile"] }, { title: "Choose a file", properties: ["openFile"] }]);
});

test("the preload passes the hooks' calls and the event", () => {
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8").replace(/\r\n/g, "\n");
  for (const line of [
    'hooksScopes: () => call("hooks:scopes"),',
    'hooksList: (root) => call("hooks:list", root),',
    'hooksOthers: (root) => call("hooks:others", root),',
    'hooksSave: (root, input, rev) => call("hooks:save", root, input, rev),',
    'hooksDelete: (root, id, rev) => call("hooks:delete", root, id, rev),',
    'hooksSetEnabled: (root, id, on, rev) => call("hooks:setEnabled", root, id, on, rev),',
    'pickFile: (title, defaultPath) => call("dialog:pickFile", title, defaultPath),',
    'onHooksReloadFailed: on("hooks:reloadFailed"),',
  ]) assert.ok(preload.includes(`  ${line}\n`), line);
});
