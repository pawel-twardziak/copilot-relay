// Tests for the durable delegation service (src/delegation.mjs, src/delegation-store.mjs).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { Delegation } from "../../src/delegation.mjs";
import { DelegationStore } from "../../src/delegation-store.mjs";
import { Registry, nameSuffix, relayPrompt } from "../../src/registry.mjs";
import { createSessionInput } from "../../src/mcp.mjs";
import { onceDelivery } from "../../extension/copilot-relay/relay-client.mjs";

const dirs = [];
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const KID = `badacz-${nameSuffix("cli:child")}`; // the child's permanent registry name
const req = { name: "badacz", task: "do it", agent: "", model: "" };
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup({ registry = new Registry() } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deleg-"));
  dirs.push(dir);
  const file = path.join(dir, "delegations.json");
  const store = new DelegationStore(file);
  let n = 0;
  const d = new Delegation({ registry, store, newId: () => `id${++n}` });
  const parentPush = [];
  const parentControl = [];
  const childPush = [];
  const childControl = [];
  const parentPeer = {
    key: "cli:parent", name: "mama", kind: "cli", app: true,
    push: (m) => (parentPush.push(m), true),
    control: (...a) => parentControl.push(a),
  };
  registry.upsert(parentPeer);
  registry.upsert({
    key: "cli:child", name: "badacz", kind: "cli", app: true,
    push: (m) => (childPush.push(m), true),
    control: (...a) => childControl.push(a),
  });
  d.link("cli:child", "cli:parent");
  return { dir, file, store, registry, d, parentPush, parentControl, childPush, childControl, parentPeer };
}

/** Three unlinked desktop-app sessions that can show link cards. */
function linkSetup() {
  const base = setup({ registry: new Registry() });
  const { registry, store, d } = base;
  store.unlink("cli:child"); // setup() linked it
  registry.get("cli:child").parentKey = null;
  const pushes = { "cli:p": [], "cli:c": [], "cli:x": [] };
  const controls = { "cli:p": [], "cli:c": [], "cli:x": [] };
  for (const [key, name] of [["cli:p", "szef"], ["cli:c", "pomocnik"], ["cli:x", "trzeci"]])
    registry.upsert({ key, name, kind: "cli", cwd: `/work/${name}`, app: true, linkCards: true,
      push: (m) => (pushes[key].push(m), true), control: (...a) => controls[key].push(a) });
  const nm = (k) => registry.get(k).name;
  const cards = (k) => controls[k].filter((c) => c[0] === "link_request").map((c) => c[1]);
  const adopt = (parent, child) => d.requestLink(parent, "adopt", nm(child));
  return { ...base, pushes, controls, nm, cards, adopt };
}

test("create_session is refused when the app connection is down", () => {
  const { d, registry, parentControl } = setup();
  registry.disconnect("cli:parent");
  clearTimeout(registry.get("cli:parent").offlineTimer);
  assert.match(d.requestCreate("cli:parent", req), /not connected/i);
  assert.equal(parentControl.length, 0);
});

test("create_session returns a request id and emits session_request", () => {
  const { d, parentControl } = setup();
  assert.match(d.requestCreate("cli:parent", req), /Do not wait/);
  assert.equal(parentControl[0][0], "session_request");
  assert.equal(parentControl[0][1].name, "badacz");
  assert.equal(parentControl[0][1].task, "do it");
  assert.equal(typeof parentControl[0][1].requestId, "string");
});

test("create_session forwards the new fields in session_request", () => {
  const { d, parentControl } = setup();
  d.requestCreate("cli:parent", { ...req, folder: "/work/x", prompt: "be brief", context: "long_context", command: "copilot --foo bar" });
  const sent = parentControl[0][1];
  assert.equal(sent.folder, "/work/x");
  assert.equal(sent.prompt, "be brief");
  assert.equal(sent.context, "long_context");
  assert.equal(sent.command, "copilot --foo bar");
});

test("create_session forwards reasoning_effort", () => {
  const { d, parentControl } = setup();
  d.requestCreate("cli:parent", { ...req, reasoning_effort: "high" });
  assert.equal(parentControl[0][1].reasoning_effort, "high");
});

test("createSessionInput refuses an over-long reasoning_effort", () => {
  assert.deepEqual(createSessionInput({ name: "a", task: "b", reasoning_effort: "x".repeat(201) }), { refused: 'Not sent: "reasoning_effort" is longer than 200 characters.' });
  assert.equal(createSessionInput({ name: "a", task: "b", reasoning_effort: "high" }).request.reasoning_effort, "high");
});

test("createSessionInput refuses a bad command", () => {
  const r = createSessionInput({ name: "a", task: "b", command: "node x" });
  assert.deepEqual(r, { refused: 'Not sent: Only the copilot command is allowed, not "node".' });
});

test("createSessionInput refuses an over-long field", () => {
  const f = createSessionInput({ name: "a", task: "b", folder: "x".repeat(4097) });
  assert.match(f.refused, /"folder"/);
  assert.match(f.refused, /4096/);
  const p = createSessionInput({ name: "a", task: "b", prompt: "x".repeat(20001) });
  assert.match(p.refused, /"prompt"/);
  assert.match(p.refused, /20000/);
  for (const field of ["agent", "model"]) {
    assert.deepEqual(createSessionInput({ name: "a", task: "b", [field]: "x".repeat(201) }), { refused: `Not sent: "${field}" is longer than 200 characters.` });
    assert.equal(createSessionInput({ name: "a", task: "b", [field]: "x".repeat(200) }).request[field], "x".repeat(200));
  }
});

test("createSessionInput passes the fields", () => {
  const all = createSessionInput({ name: "a", task: "b", agent: "g", model: "m", folder: "/f", prompt: "p", context: "default", command: " copilot --foo " });
  assert.deepEqual(all.request, { name: "a", task: "b", agent: "g", model: "m", reasoning_effort: "", folder: "/f", prompt: "p", context: "default", command: "copilot --foo" });
  const none = createSessionInput({ name: "a", task: "b", command: "  " });
  assert.deepEqual(none.request, { name: "a", task: "b", agent: "", model: "", reasoning_effort: "", folder: "", prompt: "", context: "", command: "" });
});

test("a report reaches the parent and stays on disk until acked", () => {
  const { d, store, file, parentPush, childControl } = setup();
  d.report("cli:child", "wynik");
  assert.equal(parentPush[0].wake, true);
  assert.equal(parentPush[0].from, KID);
  assert.equal(parentPush[0].human, false);
  assert.match(parentPush[0].prompt, new RegExp(String.raw`^\[from ${KID}\]\nwynik`));
  assert.equal(store.pending("cli:parent").length, 1);
  assert.equal(new DelegationStore(file).pending("cli:parent").length, 1);
  assert.deepEqual(childControl.at(-1), ["reported", {}]);
  assert.ok(d.ack("cli:parent", parentPush[0].deliveryId));
  assert.equal(store.pending("cli:parent").length, 0);
  assert.equal(d.ack("cli:parent", parentPush[0].deliveryId), false);
});

test("report_result works once and is refused for a non-child", () => {
  const { d } = setup();
  d.report("cli:child", "a");
  assert.match(d.report("cli:child", "b"), /already/i);
  assert.match(d.report("cli:parent", "x"), /not a delegated/i);
});

test("a report made with the budget spent is still delivered", () => {
  const registry = new Registry({ maxAgentMessages: 0, maxPairMessages: 0 });
  const { d, parentPush } = setup({ registry });
  assert.match(registry.send("cli:child", registry.get("cli:parent").name, "hi"), /budget/);
  d.report("cli:child", "wynik");
  assert.equal(parentPush.length, 1);
  assert.equal(parentPush[0].wake, true);
});

test("a report for an offline parent is delivered on attach", () => {
  const { d, registry, store, parentPeer, parentPush } = setup();
  registry.disconnect("cli:parent");
  clearTimeout(registry.get("cli:parent").offlineTimer);
  d.report("cli:child", "wynik");
  assert.equal(parentPush.length, 0);
  assert.equal(store.pending("cli:parent").length, 1);
  registry.upsert(parentPeer);
  d.attached("cli:parent");
  assert.equal(parentPush.length, 1);
  assert.match(parentPush[0].prompt, /wynik/);
});

test("an unacknowledged report survives a new store and is redelivered", () => {
  const { d, file } = setup();
  d.report("cli:child", "wynik");
  const store2 = new DelegationStore(file);
  const push = [];
  const registry2 = new Registry();
  registry2.upsert({ key: "cli:parent", name: "mama", kind: "cli", push: (m) => (push.push(m), true) });
  const d2 = new Delegation({ registry: registry2, store: store2 });
  d2.attached("cli:parent");
  assert.equal(push.length, 1);
  assert.match(push[0].prompt, /wynik/);
});

test("attached restores parentKey from the store", () => {
  const { file } = setup();
  const registry2 = new Registry();
  registry2.upsert({ key: "cli:child", name: "badacz", kind: "cli", push: () => true });
  const d2 = new Delegation({ registry: registry2, store: new DelegationStore(file) });
  assert.equal(registry2.get("cli:child").parentKey, null);
  d2.attached("cli:child");
  assert.equal(registry2.get("cli:child").parentKey, "cli:parent");
});

test("the created notice does not wake and is not persisted", () => {
  const { d, store, parentPush } = setup();
  d.outcome("cli:parent", { requestId: "r", kind: "created", name: "badacz", text: "Session created: badacz" });
  assert.equal(parentPush[0].wake, false);
  assert.equal(parentPush[0].from, "relay");
  assert.match(parentPush[0].prompt, /^\[from relay\]\nSession created: badacz\n\nYour children \(1\)/);
  assert.equal(store.pending("cli:parent").length, 0);
});

test("rejected, limit, invalid and failed outcomes wake and persist", () => {
  const { d, store, parentPush } = setup();
  for (const kind of ["rejected", "limit", "invalid", "failed"]) {
    d.outcome("cli:parent", { requestId: kind, kind, name: "x", text: `text ${kind}` });
  }
  assert.equal(parentPush.length, 4);
  assert.ok(parentPush.every((m) => m.wake === true && m.deliveryId));
  assert.equal(store.pending("cli:parent").length, 4);
});

test("report says delivered when pushed, stored when the parent is away", () => {
  const online = setup();
  assert.match(online.d.report("cli:child", "wynik"), /delivered/i);
  const away = setup();
  away.registry.disconnect("cli:parent");
  clearTimeout(away.registry.get("cli:parent").offlineTimer);
  const answer = away.d.report("cli:child", "wynik");
  assert.match(answer, /stored/i);
  assert.doesNotMatch(answer, /delivered/i);
});

test("extension delivery injects a durable item once and acks it after the injection", async () => {
  const sent = [];
  const acks = [];
  const deliver = onceDelivery({ send: async (m) => sent.push(m.prompt), ack: (id) => acks.push(id), onError: () => assert.fail("no error") });
  await deliver({ prompt: "p", deliveryId: "d1" });
  await deliver({ prompt: "p", deliveryId: "d1" });
  assert.deepEqual(sent, ["p"]);
  assert.deepEqual(acks, ["d1"]);
});

test("extension delivery leaves plain messages alone and lets a failed injection be redelivered", async () => {
  const sent = [];
  const acks = [];
  const errors = [];
  let fail = true;
  const deliver = onceDelivery({
    send: async (m) => {
      if (fail) throw new Error("busy");
      sent.push(m.prompt);
    },
    ack: (id) => acks.push(id),
    onError: (e) => errors.push(e.message),
  });
  await deliver({ prompt: "p", deliveryId: "d1" });
  assert.deepEqual(errors, ["busy"]);
  assert.deepEqual(acks, []);
  fail = false;
  await deliver({ prompt: "p", deliveryId: "d1" });
  await deliver({ prompt: "x" });
  await deliver({ prompt: "x" });
  assert.deepEqual(sent, ["p", "x", "x"]);
  assert.deepEqual(acks, ["d1"]);
});

test("a corrupt store file is preserved aside and not overwritten", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deleg-"));
  dirs.push(dir);
  const file = path.join(dir, "delegations.json");
  writeFileSync(file, "{ not json");
  const orig = console.error;
  console.error = () => {};
  let store;
  try {
    store = new DelegationStore(file);
  } finally {
    console.error = orig;
  }
  store.link("c", "p", "n");
  const aside = readdirSync(dir).filter((f) => f.startsWith("delegations.json.corrupt-"));
  assert.equal(aside.length, 1);
  assert.equal(readFileSync(path.join(dir, aside[0]), "utf8"), "{ not json");
  assert.equal(new DelegationStore(file).parentOf("c"), "p");
});

test("a non-ENOENT read error throws instead of starting empty", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deleg-"));
  dirs.push(dir);
  const sub = path.join(dir, "isdir");
  mkdirSync(sub);
  assert.throws(() => new DelegationStore(sub), /EISDIR/);
});

// ---------- MCP list and tool guard ----------
import { delegationToolsAllowed, formatList } from "../../src/mcp.mjs";

test("list_sessions marks parent and child with current names", () => {
  const registry = new Registry();
  registry.upsert({ key: "cli:parent", name: "parent-name", kind: "cli" });
  registry.upsert({ key: "cli:child", name: "child-name", kind: "cli", parentKey: "cli:parent" });
  registry.upsert({ key: "cli:other", name: "other-name", kind: "cli" });
  assert.match(formatList(registry, "cli:child"), /- parent-name\S* .*your parent/);
  assert.match(formatList(registry, "cli:parent"), /- child-name\S* .*your child/);
  assert.doesNotMatch(formatList(registry, "cli:child"), /other-name.*your (parent|child)/);
  assert.doesNotMatch(formatList(registry, "cli:other"), /your (parent|child)/);
  registry.rename("cli:parent", "renamed");
  assert.match(formatList(registry, "cli:child"), /- renamed\S* .*your parent/);
});

test("delegation tools exist only for desktop aliases", () => {
  assert.equal(delegationToolsAllowed("app:123"), true);
  assert.equal(delegationToolsAllowed("cli:abc"), false);
  assert.equal(delegationToolsAllowed(null), false);
});

test("a report from a child with a folder carries fromCwd and keeps it through the on-disk queue", () => {
  const { d, file, registry, parentPush } = setup();
  registry.upsert({ key: "cli:child", name: "badacz", kind: "cli", cwd: "/kid dir", push: () => true });
  d.report("cli:child", "wynik");
  assert.equal(parentPush[0].fromCwd, "/kid dir");
  assert.match(parentPush[0].prompt, new RegExp(String.raw`^\[from ${KID}\]\n\[folder "\/kid dir"\]\nwynik`));
  const push = [];
  const registry2 = new Registry();
  registry2.upsert({ key: "cli:parent", name: "mama", kind: "cli", push: (m) => (push.push(m), true) });
  new Delegation({ registry: registry2, store: new DelegationStore(file) }).attached("cli:parent");
  assert.equal(push[0].fromCwd, "/kid dir");
  assert.match(push[0].prompt, new RegExp(String.raw`^\[from ${KID}\]\n\[folder "\/kid dir"\]\nwynik`));
});

test("a report from a child without a folder has no fromCwd; relay notices never get one", () => {
  const { d, parentPush } = setup();
  d.report("cli:child", "wynik");
  assert.equal("fromCwd" in parentPush[0], false);
  assert.match(parentPush[0].prompt, new RegExp(String.raw`^\[from ${KID}\]\nwynik`));
  d.outcome("cli:parent", { requestId: "r", kind: "created", name: "badacz", text: "ok" });
  assert.equal("fromCwd" in parentPush[1], false);
});

// ---- store schema: tasks, recipient outbox, reopen requests, forget ----
function freshStore() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deleg-"));
  dirs.push(dir);
  const file = path.join(dir, "delegations.json");
  return { file, store: new DelegationStore(file) };
}

test("link records createdAt once and setTask works only once", async () => {
  const { store } = freshStore();
  store.link("cli:c", "cli:p", "c");
  const created = store.linkOf("cli:c").createdAt;
  assert.equal(typeof created, "number");
  await tick(5);
  store.link("cli:c", "cli:p", "c2");
  assert.equal(store.linkOf("cli:c").createdAt, created);
  assert.equal(store.setTask("cli:c", "do it"), true);
  assert.equal(store.setTask("cli:c", "other"), false);
  assert.equal(store.taskOf("cli:c"), "do it");
  store.link("cli:c", "cli:p", "c3");
  assert.equal(store.taskOf("cli:c"), "do it");
  assert.equal(store.setTask("cli:none", "x"), false);
  assert.equal(store.taskOf("cli:none"), "");
  assert.equal(store.linkOf("cli:none"), null);
  assert.deepEqual(store.allLinks().map(([k]) => k), ["cli:c"]);
});

test("an old file with parentKey outbox items and no reopens loads", () => {
  const { file } = freshStore();
  writeFileSync(file, JSON.stringify({
    links: { "cli:c": { parent: "cli:p", name: "c", reported: false, ended: false } },
    outbox: { a: { id: "a", parentKey: "cli:p", from: "c", text: "t", prompt: "t" } },
  }));
  const store = new DelegationStore(file);
  assert.equal(store.pending("cli:p").length, 1);
  assert.equal(store.pending("cli:p")[0].toKey, "cli:p");
  assert.deepEqual(store.reopensFrom("cli:p"), []);
  assert.equal(store.taskOf("cli:c"), "");
});

test("descendantsOf walks the subtree in createdAt order", async () => {
  const { store } = freshStore();
  store.link("cli:a", "cli:p", "a");
  await tick(5);
  store.link("cli:b", "cli:p", "b");
  await tick(5);
  store.link("cli:c", "cli:a", "c");
  assert.deepEqual(store.descendantsOf("cli:p"), ["cli:a", "cli:c", "cli:b"]);
  assert.deepEqual(store.descendantsOf("cli:c"), []);
});

test("descendantsOf terminates on a cycle and on a self-parent", () => {
  const { store } = freshStore();
  store.link("cli:a", "cli:b", "a");
  store.link("cli:b", "cli:a", "b");
  store.link("cli:c", "cli:c", "c");
  assert.deepEqual(store.descendantsOf("cli:a"), ["cli:b"]);
  assert.deepEqual(store.descendantsOf("cli:b"), ["cli:a"]);
  assert.deepEqual(store.descendantsOf("cli:c"), []);
});

test("awaiting items are not pending until released", () => {
  const { file, store } = freshStore();
  store.enqueue({ id: "i1", toKey: "cli:x", text: "t", awaiting: "r1" });
  assert.equal(store.pending("cli:x").length, 0);
  assert.equal(store.awaitingFor("r1").length, 1);
  store.release("r1");
  assert.equal(store.pending("cli:x").length, 1);
  assert.equal(store.awaitingFor("r1").length, 0);
  assert.equal(new DelegationStore(file).pending("cli:x").length, 1);
});

test("dropAwaiting removes and returns the items of one request", () => {
  const { file, store } = freshStore();
  store.enqueue({ id: "i1", toKey: "cli:x", awaiting: "r1" });
  store.enqueue({ id: "i2", toKey: "cli:x", awaiting: "r2" });
  store.enqueue({ id: "i3", toKey: "cli:x" });
  assert.deepEqual(store.dropAwaiting("r1").map((i) => i.id), ["i1"]);
  assert.equal(store.awaitingFor("r2").length, 1);
  assert.equal(store.pending("cli:x").length, 1);
  assert.deepEqual(store.dropAwaiting("r1"), []);
  const again = new DelegationStore(file);
  assert.equal(again.awaitingFor("r1").length, 0);
  assert.equal(again.awaitingFor("r2").length, 1);
});

test("forget removes link, its outbox and reopens, and orphans its children", () => {
  const { store } = freshStore();
  store.link("cli:k", "cli:p", "k");
  store.link("cli:child", "cli:k", "child");
  store.enqueue({ id: "o1", toKey: "cli:k" });
  store.enqueue({ id: "o2", toKey: "cli:other" });
  store.addReopen({ requestId: "r1", fromKey: "cli:k", targetKey: "cli:t" });
  store.addReopen({ requestId: "r2", fromKey: "cli:s", targetKey: "cli:k" });
  store.addReopen({ requestId: "r3", fromKey: "cli:s", targetKey: "cli:t" });
  store.forget("cli:k");
  assert.equal(store.linkOf("cli:k"), null);
  assert.equal(store.pending("cli:k").length, 0);
  assert.equal(store.pending("cli:other").length, 1);
  assert.deepEqual(store.reopensFrom("cli:k"), []);
  assert.equal(store.reopenFor("cli:s", "cli:k"), null);
  assert.equal(store.reopenFor("cli:s", "cli:t").requestId, "r3");
  assert.equal(store.linkOf("cli:child").parentDeleted, true);
  assert.equal(store.linkOf("cli:child").parent, "cli:k");
  assert.equal(store.linkOf("cli:k"), null);
});

test("reopens survive a new store instance", () => {
  const { file, store } = freshStore();
  store.addReopen({ requestId: "r1", fromKey: "cli:a", targetKey: "cli:b" });
  const again = new DelegationStore(file);
  assert.equal(again.reopensFrom("cli:a").length, 1);
  assert.equal(again.reopenFor("cli:a", "cli:b").requestId, "r1");
  again.removeReopen("r1");
  assert.equal(new DelegationStore(file).reopenFor("cli:a", "cli:b"), null);
});

test("adopt writes a fresh link and drops an orphan's old task and date", async () => {
  const { store, file } = setup(); // cli:child is linked to cli:parent
  store.setTask("cli:child", "old task");
  const before = store.linkOf("cli:child").createdAt;
  store.forget("cli:parent"); // cli:child is an orphan now
  await tick();
  store.adopt("cli:child", "cli:other", "badacz");
  const l = new DelegationStore(file).linkOf("cli:child"); // on disk
  assert.deepEqual({ ...l, createdAt: 0 }, { parent: "cli:other", name: "badacz", reported: false, ended: false, createdAt: 0, adopted: true });
  assert.ok(l.createdAt > before);
  assert.equal(store.isAdopted("cli:child"), true);
});

test("link keeps adopted for the same parent (a rename) and unlink removes the link only", () => {
  const { store, file } = setup();
  store.link("cli:grand", "cli:child", "wnuk");
  store.adopt("cli:child", "cli:parent", "badacz");
  store.link("cli:child", "cli:parent", "nowa-nazwa");
  assert.equal(store.isAdopted("cli:child"), true);
  store.enqueue({ id: "r1", toKey: "cli:parent", from: "badacz", text: "report", prompt: "report" });
  assert.equal(store.unlink("cli:child"), true);
  assert.equal(store.unlink("cli:child"), false);
  const fresh = new DelegationStore(file);
  assert.equal(fresh.linkOf("cli:child"), null);
  assert.equal(fresh.isAdopted("cli:child"), false);
  assert.deepEqual(fresh.childrenOf("cli:child"), ["cli:grand"]); // its own children stay
  assert.equal(fresh.linkOf("cli:grand").parentDeleted, undefined); // and are not orphaned
  assert.equal(fresh.pending("cli:parent").length, 1); // a report already sent stays
});

test("a child can request its own child", () => {
  const { d, childControl } = setup();
  assert.match(d.requestCreate("cli:child", req), /Do not wait/);
  assert.equal(childControl[0][0], "session_request");
});

test("died sends the ended notice once, only for an unreported child", () => {
  const { d, store, parentPush } = setup();
  d.died("cli:child");
  d.died("cli:child");
  assert.equal(store.pending("cli:parent").length, 1);
  assert.equal(parentPush.length, 1);
  assert.equal(parentPush[0].wake, true);
  assert.match(parentPush[0].text, new RegExp(String.raw`Session "${KID}" ended without reporting a result\. You can ask the user to reopen it\.`));
  const rep = setup();
  rep.d.report("cli:child", "done");
  rep.d.died("cli:child");
  assert.equal(rep.parentPush.length, 1);
  assert.doesNotMatch(rep.parentPush[0].text, /ended without/);
});

test("removing a peer from the registry produces no notice", () => {
  const { registry, parentPush, store } = setup();
  registry.remove("cli:child");
  assert.equal(parentPush.length, 0);
  assert.equal(store.pending("cli:parent").length, 0);
});

function family() {
  const s = setup();
  s.registry.upsert({ key: "cli:kid2", name: "docs", kind: "cli", push: () => true });
  s.registry.upsert({ key: "cli:grand", name: "wnuk", kind: "cli", push: () => true });
  s.d.link("cli:kid2", "cli:parent");
  s.d.link("cli:grand", "cli:child");
  s.d.setTask("cli:child", "Write e2e tests for /orders\nsecond line");
  s.d.setBusy("cli:child", true);
  s.d.report("cli:kid2", "ok");
  s.registry.disconnect("cli:kid2");
  clearTimeout(s.registry.get("cli:kid2").offlineTimer);
  return s;
}
const nm = (r, k) => r.get(k).name;

test("familyBlock lists direct children with state, task and grandchild badge", () => {
  const { d, registry } = family();
  assert.equal(
    d.familyBlock("cli:parent"),
    [
      "Your children (2) — names are current; a closed child can still be messaged (the user is asked to reopen it):",
      `- "${nm(registry, "cli:child")}" — open, working — task: Write e2e tests for /orders [has 1 children]`,
      `- "${nm(registry, "cli:kid2")}" — closed, reported — task: (task not recorded)`,
    ].join("\n"),
  );
  assert.equal(d.familyBlock("cli:grand"), `Your parent: "${nm(registry, "cli:child")}" — open`);
  d.setBusy("cli:child", false);
  assert.match(d.familyBlock("cli:parent"), /— open, idle —/);
  d.setTask("cli:grand", "x".repeat(130));
  assert.match(d.familyBlock("cli:child"), new RegExp(`task: ${"x".repeat(120)}…$`, "m"));
});

test("familyBlock parent line shows closed and deleted", () => {
  const { d, store, registry } = setup();
  registry.disconnect("cli:parent");
  clearTimeout(registry.get("cli:parent").offlineTimer);
  assert.match(d.familyBlock("cli:child"), /— closed$/);
  store.forget("cli:parent");
  assert.match(d.familyBlock("cli:child"), /— deleted$/);
});

test("familyBlock is empty for a session without relatives", () => {
  const { d, registry } = setup();
  registry.upsert({ key: "cli:solo", name: "solo", kind: "cli" });
  assert.equal(d.familyBlock("cli:solo"), "");
  assert.equal(d.decorate("cli:solo", "hi"), "hi");
});

test("isRelative is true for parent and child only", () => {
  const { d } = family();
  assert.ok(d.isRelative("cli:parent", "cli:child") && d.isRelative("cli:child", "cli:parent"));
  assert.ok(!d.isRelative("cli:parent", "cli:grand"));
});

test("a report delivered to a parent carries the children block; the stored prompt stays raw", () => {
  const { d, parentPush, store } = setup();
  d.setTask("cli:child", "do it");
  d.report("cli:child", "wynik");
  assert.match(parentPush[0].prompt, /wynik[\s\S]*Your children \(1\)[\s\S]*task: do it/);
  assert.doesNotMatch(store.pending("cli:parent")[0].prompt, /Your children/);
});

test("list_sessions shows the family block even when nobody else is online", () => {
  const { d, registry } = setup();
  registry.remove("cli:child");
  const out = formatList(registry, "cli:parent", d);
  assert.match(out, /\(no other sessions online\)/);
  assert.match(out, /Your children \(1\)/);
  const lone = new Registry();
  lone.upsert({ key: "cli:x", name: "x", kind: "cli" });
  assert.equal(formatList(lone, "cli:x", null), "(no other sessions online)");
});

test("snapshot reports online and busy from the registry", () => {
  const { d, registry } = family();
  const snap = Object.fromEntries(d.snapshot().map((e) => [e.key, e]));
  assert.equal(snap["cli:child"].busy, true);
  assert.equal(snap["cli:child"].online, true);
  assert.equal(snap["cli:child"].parent, "cli:parent");
  assert.equal(snap["cli:child"].name, nm(registry, "cli:child"));
  assert.equal(snap["cli:kid2"].online, false);
  assert.equal(snap["cli:kid2"].reported, true);
  assert.equal(typeof snap["cli:child"].createdAt, "number");
  d.setBusy("nope", true); // unknown key: no-op
});

test("onChange fires on link, setTask, report, setBusy and online/offline", () => {
  const { d, registry } = setup();
  let n = 0;
  d.onChange(() => n++);
  d.onChange(() => {
    throw new Error("boom");
  });
  const bumped = (fn) => {
    const before = n;
    fn();
    assert.ok(n > before);
  };
  bumped(() => d.link("cli:child", "cli:parent"));
  bumped(() => d.setTask("cli:child", "t"));
  bumped(() => d.setBusy("cli:child", true));
  bumped(() => d.report("cli:child", "r"));
  bumped(() => registry.disconnect("cli:child"));
  clearTimeout(registry.get("cli:child").offlineTimer);
});

// ---- messages to a closed relative: reopen approval ----
const CLOSED = (n) => `Session "${n}" is closed. The user was asked to reopen it; your message is queued and will be delivered if they approve. Do not wait for it.`;
const NO_APP = (n) => `Session "${n}" is closed and you have no app connection to ask the user to reopen it.`;
const REJECTED = (n) => `The user did not reopen "${n}"; your message was not delivered.`;

/** setup() wired like server.mjs, with the child closed (gone from the registry). */
function closedChild(opts) {
  const s = setup(opts);
  s.registry.offlineRelative = (f, n, t) => s.d.messageClosed(f, n, t);
  s.registry.decorate = (k, p) => s.d.decorate(k, p);
  s.registry.remove("cli:child");
  s.reopens = () => s.parentControl.filter(([ev]) => ev === "reopen_request").map(([, p]) => p);
  s.reopenChild = () =>
    s.registry.upsert({ key: "cli:child", name: "badacz", kind: "cli", app: true, push: (m) => (s.childPush.push(m), true), control: (...a) => s.childControl.push(a) });
  return s;
}

test("a message to a closed child is queued awaiting approval and a card is requested", () => {
  const { registry, store, file, reopens } = closedChild();
  assert.equal(registry.send("cli:parent", KID.toUpperCase(), "hello"), CLOSED(KID));
  const [card] = reopens();
  assert.deepEqual(card, {
    requestId: card.requestId,
    targetKey: "cli:child",
    targetName: KID,
    fromName: nm(registry, "cli:parent"),
    previews: ["hello"],
  });
  assert.equal(store.pending("cli:child").length, 0);
  const [item] = new DelegationStore(file).awaitingFor(card.requestId); // on disk
  assert.equal(item.toKey, "cli:child");
  assert.equal(item.text, "hello");
  assert.match(item.prompt, new RegExp(String.raw`^\[from ${nm(registry, "cli:parent")}\]\nhello`));
});

test("two messages to the same closed child share one requestId", () => {
  const { registry, store, reopens } = closedChild();
  registry.send("cli:parent", KID, "one");
  registry.send("cli:parent", KID, "x".repeat(250));
  const [a, b] = reopens();
  assert.equal(a.requestId, b.requestId);
  assert.deepEqual(b.previews, ["one", `${"x".repeat(200)}…`]);
  assert.equal(store.reopensFrom("cli:parent").length, 1);
  assert.equal(store.awaitingFor(a.requestId).length, 2);
});

test("approve releases the queue; the child gets it on attach, decorated", () => {
  const { registry, store, d, reopens, reopenChild, childPush } = closedChild();
  registry.send("cli:parent", KID, "hello");
  const [{ requestId }] = reopens();
  assert.equal(d.answerReopen("cli:parent", requestId, true), true);
  assert.equal(store.pending("cli:child").length, 1);
  assert.equal(store.reopensFrom("cli:parent").length, 0);
  assert.equal(childPush.length, 0);
  reopenChild();
  d.attached("cli:child");
  assert.equal(childPush.length, 1);
  assert.equal(childPush[0].wake, true);
  assert.match(childPush[0].prompt, /hello[\s\S]*Your parent: "mama-/);
  assert.ok(d.ack("cli:child", childPush[0].deliveryId));
});

test("approve delivers at once when the target was opened meanwhile; attach alone delivers nothing", () => {
  const { registry, store, d, reopens, reopenChild, childPush } = closedChild();
  registry.send("cli:parent", KID, "hello");
  const [{ requestId }] = reopens();
  reopenChild();
  d.attached("cli:child");
  assert.equal(childPush.length, 0); // still awaiting the user's answer
  d.answerReopen("cli:parent", requestId, true);
  assert.equal(childPush.length, 1);
  assert.match(childPush[0].prompt, /hello/);
  assert.equal(store.pending("cli:child").length, 1); // until acked
});

test("reject drops the queue and wakes the sender with the not-delivered notice", () => {
  const { registry, store, d, reopens, parentPush } = closedChild();
  registry.send("cli:parent", KID, "hello");
  const [{ requestId }] = reopens();
  assert.equal(d.answerReopen("cli:parent", requestId, false), true);
  assert.equal(store.awaitingFor(requestId).length, 0);
  assert.equal(store.reopensFrom("cli:parent").length, 0);
  assert.ok(store.linkOf("cli:child"));
  const notice = parentPush.at(-1);
  assert.equal(notice.from, "relay");
  assert.equal(notice.wake, true);
  assert.equal(notice.text, REJECTED(KID));
  assert.match(notice.prompt, new RegExp(String.raw`^\[from relay\]\n`));
  assert.equal(store.pending("cli:parent").length, 1);
  assert.equal(d.answerReopen("cli:parent", requestId, false), false); // already answered
});

test("a missing target on approve is forgotten", () => {
  const { registry, store, d, reopens, parentPush } = closedChild();
  registry.send("cli:parent", KID, "hello");
  const [{ requestId }] = reopens();
  d.answerReopen("cli:parent", requestId, false, "missing");
  assert.equal(store.linkOf("cli:child"), null);
  assert.equal(store.awaitingFor(requestId).length, 0);
  assert.equal(store.reopensFrom("cli:parent").length, 0);
  assert.equal(parentPush.at(-1).text, REJECTED(KID));
});

test("only the sender can answer its reopen request", () => {
  const { registry, store, d, reopens } = closedChild();
  registry.send("cli:parent", KID, "hello");
  const [{ requestId }] = reopens();
  assert.equal(d.answerReopen("cli:other", requestId, false), false);
  assert.equal(store.awaitingFor(requestId).length, 1);
});

test("the sender's re-registration re-emits the same reopen_request", () => {
  const { registry, d, file, reopens, parentPeer } = closedChild();
  registry.send("cli:parent", KID, "hello");
  const [first] = reopens();
  registry.disconnect("cli:parent");
  clearTimeout(registry.get("cli:parent").offlineTimer);
  registry.upsert(parentPeer);
  d.attached("cli:parent");
  assert.equal(reopens().length, 2);
  assert.deepEqual(reopens()[1], first);
  d.attached("cli:parent");
  assert.equal(reopens().length, 3); // once per attach
  // after a broker restart too
  const control = [];
  const registry2 = new Registry();
  registry2.upsert({ ...parentPeer, control: (...a) => control.push(a) });
  new Delegation({ registry: registry2, store: new DelegationStore(file) }).attached("cli:parent");
  assert.deepEqual(control, [["reopen_request", { ...first, fromName: nm(registry2, "cli:parent") }]]);
});

test("a child messaging its offline parent asks for a reopen on its own control stream", () => {
  const s = setup();
  s.registry.offlineRelative = (f, n, t) => s.d.messageClosed(f, n, t);
  s.registry.disconnect("cli:parent");
  clearTimeout(s.registry.get("cli:parent").offlineTimer);
  const name = nm(s.registry, "cli:parent");
  assert.equal(s.registry.send("cli:child", name, "hi"), CLOSED(name));
  assert.equal(s.childControl.at(-1)[0], "reopen_request");
  assert.equal(s.childControl.at(-1)[1].targetKey, "cli:parent");
});

test("a closed unrelated session still gets No session", () => {
  const { registry, store } = closedChild();
  registry.upsert({ key: "cli:solo", name: "solo", kind: "cli", push: () => true });
  const solo = nm(registry, "cli:solo");
  registry.remove("cli:solo");
  assert.match(registry.send("cli:parent", solo, "hi"), /^No session/);
  assert.match(registry.send("cli:parent", "nobody", "hi"), /^No session "nobody"/);
  assert.equal(store.reopensFrom("cli:parent").length, 0);
});

test("a sender without app control gets the no-app-connection copy and nothing is queued", () => {
  const { registry, store } = closedChild();
  registry.get("cli:parent").control = null;
  assert.equal(registry.send("cli:parent", KID, "hello"), NO_APP(KID));
  registry.get("cli:parent").control = () => {
    throw new Error("stream closed");
  };
  assert.equal(registry.send("cli:parent", KID, "hello"), NO_APP(KID));
  assert.equal(store.reopensFrom("cli:parent").length, 0);
  assert.equal(Object.keys(store.data.outbox).length, 0);
});

test("the pair budget is charged for a message to a closed relative", () => {
  const registry = new Registry({ maxAgentMessages: 5, maxPairMessages: 2 });
  const s = setup({ registry });
  s.registry.offlineRelative = (f, n, t) => s.d.messageClosed(f, n, t);
  assert.match(registry.send("cli:parent", KID, "live"), /delivered/); // charged to the same pair
  registry.remove("cli:child");
  assert.equal(registry.send("cli:parent", KID, "one"), CLOSED(KID));
  assert.match(registry.send("cli:parent", KID, "two"), /budget is exhausted/);
  assert.equal(registry.budget, 5); // the global budget is untouched
  const [r] = s.store.reopensFrom("cli:parent");
  assert.equal(s.store.awaitingFor(r.requestId).length, 1);
});

test("a linked send to an online relative carries the family block", () => {
  const { registry, d, childPush } = setup();
  registry.decorate = (k, p) => d.decorate(k, p);
  registry.send("cli:parent", KID, "hi");
  assert.match(childPush[0].prompt, /hi[\s\S]*Your parent: "mama-/);
});

test("onChange fires on a new reopen request and on its answer", () => {
  const { registry, d, reopens } = closedChild();
  let n = 0;
  d.onChange(() => n++);
  registry.send("cli:parent", KID, "hello");
  assert.equal(n, 1);
  d.answerReopen("cli:parent", reopens()[0].requestId, true);
  assert.equal(n, 2);
});

test("a child messaging its closed root parent gets the card via the nameOf fallback", () => {
  const s = setup();
  const name = nm(s.registry, "cli:parent");
  s.registry.remove("cli:parent"); // a root parent has no stored link name
  assert.equal(s.store.nameOf("cli:parent"), "");
  assert.match(s.registry.send("cli:child", name, "hi"), /^No session/); // no hook wired yet
  const d2 = new Delegation({ registry: s.registry, store: s.store, newId: () => "rq", nameOf: (k) => (k === "cli:parent" ? name : undefined) });
  s.registry.offlineRelative = (f, n, t) => d2.messageClosed(f, n, t);
  assert.equal(s.registry.send("cli:child", name.toUpperCase(), "hi"), CLOSED(name));
  const [ev, card] = s.childControl.at(-1);
  assert.equal(ev, "reopen_request");
  assert.equal(card.requestId, "rq");
  assert.equal(card.targetKey, "cli:parent");
  assert.equal(card.targetName, name);
  assert.equal(d2.familyBlock("cli:child"), `Your parent: "${name}" — closed`);
});

test("a deleted parent is not offered for reopen: No session", () => {
  const s = setup();
  const name = nm(s.registry, "cli:parent");
  s.registry.remove("cli:parent");
  s.store.forget("cli:parent");
  const d2 = new Delegation({ registry: s.registry, store: s.store, nameOf: (k) => (k === "cli:parent" ? name : undefined) });
  s.registry.offlineRelative = (f, n, t) => d2.messageClosed(f, n, t);
  assert.match(d2.familyBlock("cli:child"), /— deleted$/);
  assert.match(s.registry.send("cli:child", name, "hi"), /^No session/);
  assert.equal(s.childControl.filter(([ev]) => ev === "reopen_request").length, 0);
  assert.equal(s.store.reopensFrom("cli:child").length, 0);
});

// ---- final-review fixes ----

test("a sender whose stream is not the app's gets the no-app-connection copy and nothing is queued", () => {
  const { registry, store, parentControl } = closedChild();
  registry.get("cli:parent").app = false; // a Terminal (extension) peer: it has a control stream but no app
  assert.equal(registry.send("cli:parent", KID, "hello"), NO_APP(KID));
  assert.equal(parentControl.filter(([ev]) => ev === "reopen_request").length, 0);
  assert.equal(store.reopensFrom("cli:parent").length, 0);
  assert.equal(Object.keys(store.data.outbox).length, 0);
});

test("a pending reopen is not re-asked on a re-registration without the app mark", () => {
  const { registry, d, reopens, parentPeer } = closedChild();
  registry.send("cli:parent", KID, "hello");
  registry.disconnect("cli:parent");
  clearTimeout(registry.get("cli:parent").offlineTimer);
  registry.upsert({ ...parentPeer, app: false });
  d.attached("cli:parent");
  assert.equal(reopens().length, 1);
});

test("a rename updates the stored link name, so a closed child is shown under its new name", () => {
  const { registry, store, d } = setup();
  const renamed = registry.rename("cli:child", "nowy");
  assert.equal(store.nameOf("cli:child"), renamed);
  registry.remove("cli:child");
  assert.equal(d.snapshot().find((l) => l.key === "cli:child").name, renamed);
  assert.match(d.familyBlock("cli:parent"), new RegExp(`"${renamed}" — closed`));
});

test("a child whose parent was deleted cannot report, and its death enqueues nothing", () => {
  const { d, store } = setup();
  d.forget("cli:parent");
  assert.match(d.report("cli:child", "wynik"), /parent session was deleted/);
  assert.equal(store.isReported("cli:child"), false);
  d.died("cli:child");
  assert.equal(Object.keys(store.data.outbox).length, 0);
});

test("forgetting a target tells every other sender waiting on a reopen of it", () => {
  const s = closedChild();
  const gkPush = [];
  s.registry.upsert({ key: "cli:gk", name: "wnuk", kind: "cli", app: true, push: (m) => (gkPush.push(m), true), control: () => {} });
  s.d.link("cli:gk", "cli:child");
  assert.equal(s.registry.send("cli:gk", KID, "from below"), CLOSED(KID));
  s.d.forget("cli:child");
  assert.equal(gkPush.at(-1).text, REJECTED(KID));
  assert.equal(s.store.pending("cli:gk").length, 1);
  assert.equal(s.store.reopensFrom("cli:gk").length, 0);
});

test("a missing answer tells the asker once and the other senders of the same target", () => {
  const s = closedChild();
  const gkPush = [];
  s.registry.upsert({ key: "cli:gk", name: "wnuk", kind: "cli", app: true, push: (m) => (gkPush.push(m), true), control: () => {} });
  s.d.link("cli:gk", "cli:child");
  s.registry.send("cli:parent", KID, "from above");
  s.registry.send("cli:gk", KID, "from below");
  const [{ requestId }] = s.reopens();
  const before = s.parentPush.length;
  assert.equal(s.d.answerReopen("cli:parent", requestId, false, "missing"), true);
  assert.deepEqual(s.parentPush.slice(before).map((m) => m.text), [REJECTED(KID)]);
  assert.deepEqual(gkPush.map((m) => m.text), [REJECTED(KID)]);
  assert.equal(Object.values(s.store.data.outbox).filter((i) => i.awaiting).length, 0);
});

test("a task that starts with a newline shows its first non-empty line", () => {
  const { d } = setup();
  d.setTask("cli:child", "\r\nWrite the docs\r\nthen stop");
  assert.match(d.familyBlock("cli:parent"), /task: Write the docs$/m);
});

// ---- adopt_session / release_session: link requests the user approves ----

test("adopt_session asks the parent's app and changes nothing until answered", () => {
  const s = linkSetup();
  const reply = s.d.requestLink("cli:p", "adopt", s.nm("cli:c").toUpperCase());
  assert.match(reply, /^The user was asked to approve it\./);
  const [card] = s.cards("cli:p");
  assert.doesNotMatch(reply, new RegExp(card.requestId));
  assert.deepEqual(card, { requestId: card.requestId, kind: "adopt", childKey: "cli:c", childName: s.nm("cli:c"),
    childCwd: "/work/pomocnik", parentName: s.nm("cli:p"), task: "" });
  assert.equal(s.store.linkOf("cli:c"), null);
  assert.equal(s.registry.get("cli:c").parentKey ?? null, null);
});

test("an adopted child is listed as adopted without a task; a linked one without a task as not recorded", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, true);
  s.d.link("cli:x", "cli:p");
  const block = s.d.familyBlock("cli:p");
  assert.match(block, new RegExp(`"${s.nm("cli:c")}" — .* — adopted, no task`));
  assert.match(block, new RegExp(`"${s.nm("cli:x")}" — .* — task: \\(task not recorded\\)`));
  assert.doesNotMatch(block.split("\n").find((l) => l.includes(s.nm("cli:c"))), /task not recorded/);
  const notice = s.pushes["cli:p"].at(-1);
  assert.match(notice.prompt, /adopted, no task/);
  assert.doesNotMatch(notice.prompt.split("\n").find((l) => l.includes(`"${s.nm("cli:c")}" —`)), /task not recorded/);
});

test("an approved adopt links the pair, wakes the parent and only informs the child", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  const { requestId } = s.cards("cli:p")[0];
  const out = s.d.answerLink("cli:p", requestId, true);
  assert.equal(out.result, "linked");
  const l = s.store.linkOf("cli:c");
  assert.equal(l.parent, "cli:p");
  assert.equal(l.adopted, true);
  assert.equal(l.task, undefined);
  assert.equal(s.registry.get("cli:c").parentKey, "cli:p");
  assert.deepEqual(s.controls["cli:c"].at(-1), ["parent_changed", { parentKey: "cli:p", adopted: true }]);
  const toParent = s.pushes["cli:p"].at(-1);
  assert.match(toParent.text, new RegExp(`^Session "${s.nm("cli:c")}" is now your child\\.`));
  assert.equal(toParent.wake, true);
  assert.ok(toParent.deliveryId);
  assert.equal(s.store.pending("cli:p").length, 1); // durable until acked
  const toChild = s.pushes["cli:c"].at(-1);
  assert.match(toChild.text, new RegExp(`^The user made this session a child of "${s.nm("cli:p")}"\\.`));
  assert.match(toChild.text, /waits for your report/);
  assert.match(toParent.text, /will send you its result/);
  assert.equal(toChild.wake, false);
  assert.equal(toChild.deliveryId, undefined);
  assert.equal(s.store.pending("cli:c").length, 0);
  assert.equal(s.d.answerLink("cli:p", requestId, true), null); // answered once
  assert.equal(s.d.snapshot().find((x) => x.key === "cli:c").adopted, true);
});

test("a rejected adopt changes nothing and tells the parent", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  const out = s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, false);
  assert.equal(out.result, "rejected");
  assert.equal(s.store.linkOf("cli:c"), null);
  assert.match(s.pushes["cli:p"].at(-1).text, /rejected the request to link/);
  assert.equal(s.pushes["cli:c"].length, 0);
});

test("adopt_session refuses what cannot be linked", () => {
  const s = linkSetup();
  const ask = (name, from = "cli:p") => s.d.requestLink(from, "adopt", name);
  assert.match(ask("nikt"), /^No open session "nikt"\./);
  assert.match(ask(s.nm("cli:p")), /cannot adopt yourself/);
  s.registry.get("cli:x").online = false;
  assert.match(ask(s.nm("cli:x")), /^No open session/);
  s.registry.get("cli:x").online = true;
  s.registry.get("cli:x").app = false;
  assert.match(ask(s.nm("cli:x")), /not a desktop-app session/);
  s.registry.get("cli:x").app = true;
  s.d.link("cli:c", "cli:p");
  assert.match(ask(s.nm("cli:c")), /is already your child/);
  assert.match(ask(s.nm("cli:c"), "cli:x"), new RegExp(`already has a parent \\("${s.nm("cli:p")}"\\)`));
  assert.match(ask(s.nm("cli:p"), "cli:c"), /one of your ancestors/); // a cycle
  s.registry.get("cli:p").linkCards = false;
  assert.match(ask(s.nm("cli:x")), /older than the relay broker/);
  s.registry.get("cli:p").linkCards = true;
  s.registry.get("cli:p").control = null;
  assert.match(ask(s.nm("cli:x")), /app connection is not connected/);
  assert.equal(s.cards("cli:p").length + s.cards("cli:c").length + s.cards("cli:x").length, 0);
});

test("two approved requests for one child: the first links, the second is refused", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  s.adopt("cli:x", "cli:c");
  assert.equal(s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, true).result, "linked");
  const second = s.d.answerLink("cli:x", s.cards("cli:x")[0].requestId, true);
  assert.equal(second.result, "refused");
  assert.match(second.text, /already has a parent/);
  assert.equal(s.store.parentOf("cli:c"), "cli:p");
  assert.match(s.pushes["cli:x"].at(-1).text, /already has a parent/);
});

test("a child that closed before the approval is refused; a renamed one is linked under its new name", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  s.registry.get("cli:c").online = false;
  const out = s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, true);
  assert.equal(out.result, "refused");
  assert.match(out.text, /is closed now/);
  assert.equal(s.store.linkOf("cli:c"), null);
  s.registry.get("cli:c").online = true;
  s.adopt("cli:p", "cli:c");
  const renamed = s.registry.rename("cli:c", "inna");
  assert.equal(s.d.answerLink("cli:p", s.cards("cli:p").at(-1).requestId, true).result, "linked");
  assert.match(s.pushes["cli:p"].at(-1).text, new RegExp(`"${renamed}" is now your child`));
  assert.equal(s.store.nameOf("cli:c"), renamed);
});

test("the same request twice shares one id; attached asks again; a removed peer drops adopt requests", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  s.adopt("cli:p", "cli:c");
  const [a, b] = s.cards("cli:p");
  assert.equal(a.requestId, b.requestId);
  s.d.attached("cli:p");
  assert.equal(s.cards("cli:p").length, 3);
  s.registry.remove("cli:c");
  assert.equal(s.d.answerLink("cli:p", a.requestId, true), null);
});

test("an answer from another session than the parent finds nothing", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  const { requestId } = s.cards("cli:p")[0];
  assert.equal(s.d.answerLink("cli:c", requestId, true), null);
  assert.equal(s.d.answerLink("cli:p", requestId, true).result, "linked");
});

test("an orphan can be adopted again after its parent was deleted", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, true);
  s.d.forget("cli:p");
  assert.equal(s.store.linkOf("cli:c").parentDeleted, true);
  s.adopt("cli:x", "cli:c");
  assert.equal(s.d.answerLink("cli:x", s.cards("cli:x")[0].requestId, true).result, "linked");
  assert.equal(s.store.linkOf("cli:c").parent, "cli:x");
  assert.equal(s.store.linkOf("cli:c").parentDeleted, undefined);
});

test("an approved release unlinks, keeps the child's children and report, and drops the pair's reopen requests and budget", () => {
  const s = linkSetup();
  s.d.link("cli:c", "cli:p");
  s.d.setTask("cli:c", "zadanie");
  s.d.link("cli:x", "cli:c"); // a grandchild
  s.d.report("cli:c", "wynik");
  s.registry.send("cli:p", s.nm("cli:c"), "hej"); // charges the pair budget
  assert.equal(s.registry.pairBudgets.has("cli:p|cli:c"), true);
  s.registry.get("cli:c").online = false;
  s.d.messageClosed("cli:p", s.nm("cli:c"), "queued"); // a reopen request with one awaiting message
  const reopenId = s.store.reopensFrom("cli:p")[0].requestId;
  assert.match(s.d.requestLink("cli:p", "release", s.nm("cli:c").toUpperCase()), /^The user was asked/); // a closed child
  const card = s.cards("cli:p").at(-1);
  assert.deepEqual({ kind: card.kind, childKey: card.childKey, task: card.task }, { kind: "release", childKey: "cli:c", task: "zadanie" });
  const out = s.d.answerLink("cli:p", card.requestId, true);
  assert.equal(out.result, "released");
  assert.equal(s.store.linkOf("cli:c"), null);
  assert.equal(s.registry.get("cli:c").parentKey ?? null, null);
  assert.deepEqual(s.store.childrenOf("cli:c"), ["cli:x"]);
  assert.ok(s.store.pending("cli:p").some((i) => i.text === "wynik"));
  assert.equal(s.store.reopensFrom("cli:p").length, 0);
  assert.equal(s.store.awaitingFor(reopenId).length, 0);
  assert.equal(s.d.answerReopen("cli:p", reopenId, true), false); // its card finds nothing
  assert.ok(s.pushes["cli:p"].some((m) => /was ended; your queued message was not delivered/.test(m.text)));
  assert.ok(s.pushes["cli:p"].some((m) => /is no longer your child/.test(m.text)));
  assert.equal(s.registry.pairBudgets.has("cli:p|cli:c"), false);
  assert.match(s.d.report("cli:c", "x"), /not a delegated session/);
});

test("an open released child is told and its stream gets parent_changed", () => {
  const s = linkSetup();
  s.d.link("cli:c", "cli:p");
  s.d.requestLink("cli:p", "release", s.nm("cli:c"));
  s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, true);
  assert.deepEqual(s.controls["cli:c"].at(-1), ["parent_changed", { parentKey: null, adopted: false }]);
  const m = s.pushes["cli:c"].at(-1);
  assert.match(m.text, /^The user ended the link to/);
  assert.equal(m.wake, false);
});

test("release_session refuses a session that is not a direct child", () => {
  const s = linkSetup();
  s.d.link("cli:c", "cli:p");
  s.d.link("cli:x", "cli:c");
  assert.match(s.d.requestLink("cli:p", "release", s.nm("cli:x")), /is not one of your children/); // a grandchild
  assert.match(s.d.requestLink("cli:c", "release", s.nm("cli:p")), /is not one of your children/); // its parent
  assert.match(s.d.requestLink("cli:p", "release", "nikt"), /is not one of your children/);
});

test("a release request outlives its child leaving the registry and is refused once the link is gone", () => {
  const s = linkSetup();
  s.d.link("cli:c", "cli:p");
  s.d.requestLink("cli:p", "release", s.nm("cli:c"));
  const { requestId } = s.cards("cli:p")[0];
  s.registry.remove("cli:c");
  s.store.unlink("cli:c");
  assert.equal(s.d.answerLink("cli:p", requestId, true).result, "refused");
});

test("an adopted child that ends without reporting gets its parent the notice", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, true);
  const before = s.pushes["cli:p"].length;
  s.d.died("cli:c");
  assert.equal(s.pushes["cli:p"].length, before + 1);
  assert.match(s.pushes["cli:p"].at(-1).text, new RegExp(String.raw`Session "${s.nm("cli:c")}" ended without reporting a result\.`));
});

test("an adopted child that reported gets its parent no notice and cannot report twice", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, true);
  assert.match(s.d.report("cli:c", "gotowe"), /^Report delivered/);
  const before = s.pushes["cli:p"].length;
  s.d.died("cli:c");
  assert.equal(s.pushes["cli:p"].length, before);
  assert.match(s.d.report("cli:c", "znowu"), /already reported/);
});

// ---- held child replies: the broker marks what a child sends its parent ----

test("a report is marked fromChild on the push and on the stored item", () => {
  const { d, store, parentPush } = setup();
  d.report("cli:child", "wynik");
  assert.equal(parentPush[0].fromChild, true);
  assert.equal(store.pending("cli:parent")[0].fromChild, true);
  assert.equal(store.pending("cli:parent")[0].fromKey, "cli:child");
});

test("send_message from a child to an app parent is stored, marked and redelivered until acked", () => {
  const s = setup();
  s.registry.appMessage = (f, t, x) => s.d.appMessage(f, t, x);
  const reply = s.registry.send("cli:child", s.registry.get("cli:parent").name, "pytanie");
  assert.match(reply, /^Message to .* delivered/);
  assert.equal(s.parentPush.length, 1);
  assert.equal(s.parentPush[0].fromChild, true);
  assert.ok(s.parentPush[0].deliveryId);
  assert.equal(s.parentPush[0].wake, true);
  assert.equal(s.store.pending("cli:parent").length, 1);
  s.d.attached("cli:parent");
  assert.equal(s.parentPush.length, 2);
  assert.equal(s.parentPush[1].deliveryId, s.parentPush[0].deliveryId);
  assert.ok(s.d.ack("cli:parent", s.parentPush[0].deliveryId));
  assert.equal(s.store.pending("cli:parent").length, 0);
});

test("a parent's message is marked parent, a non-relative's other, a relay notice has no mark", () => {
  const s = setup();
  s.registry.appMessage = (f, t, x) => s.d.appMessage(f, t, x);
  s.registry.send("cli:parent", s.registry.get("cli:child").name, "zadanie");
  assert.equal(s.childPush[0].fromChild, undefined);
  assert.equal(s.childPush[0].heldAs, "parent");
  s.d.outcome("cli:parent", { kind: "rejected", text: "no" });
  assert.equal(s.parentPush.at(-1).fromChild, undefined);
  assert.equal(s.parentPush.at(-1).heldAs, undefined);
  s.registry.upsert({ key: "cli:x", name: "obcy", kind: "cli", app: true, push: () => true });
  s.registry.send("cli:x", s.registry.get("cli:parent").name, "hej");
  assert.equal(s.parentPush.at(-1).fromChild, undefined);
  assert.equal(s.parentPush.at(-1).heldAs, "other");
});

test("a child message to a terminal (non-app) parent keeps today's path", () => {
  const s = setup();
  s.registry.get("cli:parent").app = false;
  s.registry.appMessage = (f, t, x) => s.d.appMessage(f, t, x);
  s.registry.send("cli:child", s.registry.get("cli:parent").name, "pytanie");
  assert.equal(s.parentPush[0].fromChild, undefined);
  assert.equal(s.store.pending("cli:parent").length, 0);
});

test("a child's message to a closed parent is marked when the reopen is approved", () => {
  const s = setup();
  s.registry.offlineRelative = (f, n, t) => s.d.messageClosed(f, n, t);
  const parentName = s.registry.get("cli:parent").name;
  s.d.nameOf = (k) => (k === "cli:parent" ? parentName : null); // a closed parent's name comes from the app's session list
  s.registry.remove("cli:parent");
  s.registry.send("cli:child", parentName, "pytanie");
  const requestId = s.store.reopensFrom("cli:child")[0].requestId;
  const held = s.store.awaitingFor(requestId)[0];
  assert.equal(held.fromChild, true);
  assert.equal(held.fromKey, "cli:child");
  assert.equal(s.d.answerReopen("cli:child", requestId, true), true);
  s.registry.upsert({ key: "cli:parent", name: "mama", kind: "cli", app: true, push: (m) => (s.parentPush.push(m), true), control: () => {} });
  s.d.attached("cli:parent");
  assert.equal(s.parentPush.at(-1).fromChild, true);
});

test("heldCounts counts marked, unacked, non-awaiting items per parent and changes fire", () => {
  const s = setup();
  let changes = 0;
  s.d.onChange(() => changes++);
  s.d.report("cli:child", "wynik");
  assert.deepEqual(s.d.heldCounts(), { "cli:parent": 1 });
  const before = changes;
  s.d.ack("cli:parent", s.parentPush[0].deliveryId);
  assert.deepEqual(s.d.heldCounts(), {});
  assert.ok(changes > before, "an ack of a marked item is a change");
});

test("a marked item is counted for its parent after the child is renamed and released", () => {
  const s = linkSetup();
  s.adopt("cli:p", "cli:c");
  s.d.answerLink("cli:p", s.cards("cli:p")[0].requestId, true);
  s.d.report("cli:c", "wynik");
  s.registry.rename("cli:c", "inna");
  s.d.requestLink("cli:p", "release", s.nm("cli:c"));
  assert.equal(s.d.answerLink("cli:p", s.cards("cli:p").at(-1).requestId, true).result, "released");
  assert.equal(s.d.heldCounts()["cli:p"], 1);
  assert.equal(s.store.pending("cli:p").find((i) => i.text === "wynik").fromChild, true);
});

// ---- held incoming messages: every message to an app session is marked, stored and redelivered ----

/** setup() wired like server.mjs, plus an unrelated app peer `cli:x` named obcy. */
function heldSetup() {
  const s = setup();
  s.registry.appMessage = (f, t, x) => s.d.appMessage(f, t, x);
  s.registry.userMessage = (t, x) => s.d.userMessage(t, x);
  s.registry.decorate = (k, p) => s.d.decorate(k, p);
  s.registry.upsert({ key: "cli:x", name: "obcy", kind: "cli", app: true, push: () => true, control: () => {} });
  return s;
}

test("a parent's message to its app child is stored, marked parent and decorated", () => {
  const { registry, store, childPush } = heldSetup();
  registry.send("cli:parent", KID, "also update the changelog");
  const m = childPush.at(-1);
  assert.equal(m.heldAs, "parent");
  assert.equal(m.fromChild, undefined);
  assert.equal(m.human, false);
  assert.equal(typeof m.deliveryId, "string");
  assert.equal(m.redelivered, undefined);
  assert.match(m.prompt, /Your parent/);
  assert.equal(store.pending("cli:child").length, 1);
});

test("a message between sessions that are not linked is stored, marked other and not decorated", () => {
  const { registry, store, childPush } = heldSetup();
  const budget = registry.budget;
  registry.send("cli:x", KID, "hej");
  const m = childPush.at(-1);
  assert.equal(m.heldAs, "other");
  assert.equal(m.fromChild, undefined);
  assert.equal(m.prompt, relayPrompt(registry.get("cli:x").name, undefined, "hej"));
  assert.equal(registry.budget, budget - 1);
  assert.equal(store.pending("cli:child").length, 1);
});

test("a child's message to its parent keeps fromChild and gets no heldAs", () => {
  const { registry, parentPush } = heldSetup();
  registry.send("cli:child", registry.get("cli:parent").name, "pytanie");
  assert.equal(parentPush.at(-1).fromChild, true);
  assert.equal(parentPush.at(-1).heldAs, undefined);
});

test("a relay-GUI message to an app session is stored as user and stays human on redelivery", () => {
  const { registry, file, childPush } = heldSetup();
  assert.equal(registry.sendFromUser(KID, "hi"), true);
  const m = childPush.at(-1);
  assert.equal(m.heldAs, "user");
  assert.equal(m.human, true);
  assert.equal(m.from, "user");
  assert.equal(m.prompt, "hi");
  assert.equal(m.redelivered, undefined);
  const push = [];
  const registry2 = new Registry();
  registry2.upsert({ key: "cli:child", name: "badacz", kind: "cli", app: true, push: (x) => (push.push(x), true) });
  new Delegation({ registry: registry2, store: new DelegationStore(file) }).attached("cli:child");
  assert.equal(push.length, 1);
  assert.equal(push[0].deliveryId, m.deliveryId);
  assert.equal(push[0].human, true);
  assert.equal(push[0].heldAs, "user");
  assert.equal(push[0].redelivered, true);
});

test("a recipient that is not an app session keeps the old path", () => {
  const { registry, store, childPush } = heldSetup();
  registry.get("cli:child").app = false;
  registry.send("cli:parent", KID, "zadanie");
  registry.sendFromUser(KID, "hi");
  assert.equal(childPush.length, 2);
  assert.equal(childPush[0].deliveryId, undefined);
  assert.equal(childPush[1].deliveryId, undefined);
  assert.equal(store.pending("cli:child").length, 0);
});

test("a parent's message to a closed child is marked parent when the reopen is approved", () => {
  const s = closedChild();
  s.registry.send("cli:parent", KID, "hello");
  const [{ requestId }] = s.reopens();
  assert.equal(s.store.awaitingFor(requestId)[0].heldAs, "parent");
  s.d.answerReopen("cli:parent", requestId, true);
  s.reopenChild();
  s.d.attached("cli:child");
  assert.equal(s.childPush.at(-1).heldAs, "parent");
});

test("the mark is set when the message is sent: a release afterwards does not change it", () => {
  const { d, registry, store, childPush } = heldSetup();
  registry.send("cli:parent", KID, "zadanie");
  store.unlink("cli:child");
  registry.get("cli:child").parentKey = null;
  d.attached("cli:child");
  assert.equal(childPush.at(-1).heldAs, "parent");
  assert.equal(childPush.at(-1).redelivered, true);
});

test("heldByKind counts unacknowledged marked items per recipient and kind, without user and awaiting", () => {
  const { d, registry, childPush } = heldSetup();
  let changes = 0;
  d.onChange(() => changes++);
  d.report("cli:child", "wynik");
  registry.send("cli:parent", KID, "rozkaz");
  registry.send("cli:x", KID, "hej");
  registry.sendFromUser(KID, "hi");
  assert.deepEqual(d.heldByKind(), { "cli:parent": { child: 1, parent: 0, other: 0 }, "cli:child": { child: 0, parent: 1, other: 1 } });
  const order = childPush.find((m) => m.heldAs === "parent");
  const before = changes;
  assert.ok(d.ack("cli:child", order.deliveryId));
  assert.ok(changes > before);
  assert.deepEqual(d.heldByKind()["cli:child"], { child: 0, parent: 0, other: 1 });
});

/** setup() with the registry hooks wired as in server.mjs and a third app session "obcy". */
function fallbackSetup() {
  const base = setup();
  const { registry, d } = base;
  registry.appMessage = (f, t, x) => d.appMessage(f, t, x);
  const otherPush = [];
  registry.upsert({ key: "cli:other", name: "obcy", kind: "cli", app: true, push: (m) => (otherPush.push(m), true), control() {} });
  return { ...base, otherPush };
}

test("fallback to the parent reports", () => {
  const { d, store, parentPush } = fallbackSetup();
  assert.match(d.fallback("cli:child", "cli:parent", "done"), /Report delivered/);
  assert.equal(store.isReported("cli:child"), true);
  assert.equal(parentPush.length, 1);
  assert.equal(parentPush[0].fromChild, true);
  assert.equal(parentPush[0].text, "done");
});

test("fallback after the report is a message, not 'already reported'", () => {
  const { d, parentPush } = fallbackSetup();
  d.fallback("cli:child", "cli:parent", "done");
  const out = d.fallback("cli:child", "cli:parent", "more");
  assert.doesNotMatch(out, /already/i);
  assert.match(out, /Message to mama-/);
  assert.equal(parentPush.length, 2);
  assert.equal(parentPush[1].fromChild, true);
  assert.equal(parentPush[1].text, "more");
});

test("fallback to another session is a message charged to the budget", () => {
  const { d, registry, otherPush } = fallbackSetup();
  const before = registry.budget;
  assert.match(d.fallback("cli:child", "cli:other", "hej"), /Message to obcy-/);
  assert.equal(otherPush.length, 1);
  assert.equal(otherPush[0].heldAs, "other");
  assert.equal(registry.budget, before - 1);
});

test("fallback to an unknown peer is the unknown-peer answer", () => {
  const { d } = fallbackSetup();
  assert.match(d.fallback("cli:child", "cli:nobody", "x"), /^No session/);
});

test("fallback log items carry fallback: true, the tool paths do not", () => {
  const items = [];
  const base = fallbackSetup();
  base.d.comms = { append: (i) => items.push(i), status() {} };
  base.d.fallback("cli:child", "cli:parent", "done");
  base.d.fallback("cli:child", "cli:other", "hej");
  base.registry.send("cli:child", base.registry.get("cli:parent").name, "tool");
  assert.deepEqual(items.map((i) => [i.kind, i.fallback]), [["report", true], ["message", true], ["message", undefined]]);
});

test("fallback to a parent that left the registry still stores the report", () => {
  const { d, registry, store } = fallbackSetup();
  registry.remove("cli:parent");
  assert.match(d.fallback("cli:child", "cli:parent", "done"), /Report stored/);
  assert.equal(store.isReported("cli:child"), true);
  assert.equal(store.pending("cli:parent").length, 1);
});

// ---- insert_input / close_session / set_pinned / delete_session: action requests the user approves ----

/** linkSetup() with "cli:c" a child of "cli:p", "cli:p" a child of "cli:x" and the actions cap on. */
function actionSetup() {
  const s = linkSetup();
  for (const k of ["cli:p", "cli:c", "cli:x"]) s.registry.get(k).actionCards = true;
  s.d.link("cli:c", "cli:p");
  s.d.link("cli:p", "cli:x");
  s.asks = (k) => s.controls[k].filter((c) => c[0] === "action_request").map((c) => c[1]);
  return s;
}

test("an action targets the caller without a name", () => {
  const s = actionSetup();
  const reply = s.d.requestAction("cli:p", "pin", "");
  assert.equal(reply, `The user was asked to approve: pin "${s.nm("cli:p")}". The outcome arrives later as a message from relay. Do not wait for it.`);
  const [ask] = s.asks("cli:p");
  assert.deepEqual(ask, { requestId: ask.requestId, op: "pin", targetKey: "cli:p", targetName: s.nm("cli:p"), self: true, callerName: s.nm("cli:p") });
});

test("an action targets a direct child", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "close", s.nm("cli:c").toUpperCase());
  const [ask] = s.asks("cli:p");
  assert.equal(ask.targetKey, "cli:c");
  assert.equal(ask.self, false);
});

test("a grandchild is refused", () => {
  const s = actionSetup();
  assert.match(s.d.requestAction("cli:x", "close", s.nm("cli:c")), /^No session named ".*" is your direct child\.$/);
  assert.equal(s.asks("cli:x").length, 0);
});

test("close of a closed child is refused, pin and delete of it are asked", () => {
  const s = actionSetup();
  const name = s.nm("cli:c");
  s.registry.remove("cli:c");
  assert.equal(s.d.requestAction("cli:p", "close", name), `"${name}" is not open.`);
  assert.match(s.d.requestAction("cli:p", "pin", name), /^The user was asked to approve: pin/);
  assert.match(s.d.requestAction("cli:p", "delete", name), /^The user was asked to approve: delete/);
  assert.deepEqual(s.asks("cli:p").map((a) => [a.op, a.targetName]), [["pin", name], ["delete", name]]);
});

test("insert_input needs the target open and emits insert_input", () => {
  const s = actionSetup();
  const name = s.nm("cli:c");
  assert.equal(s.d.insertInput("cli:p", name, "hello"), `Sent to the app for the input of "${name}".`);
  assert.deepEqual(s.controls["cli:p"].at(-1), ["insert_input", { targetKey: "cli:c", text: "hello" }]);
  s.registry.remove("cli:c");
  assert.equal(s.d.insertInput("cli:p", name, "hello"), `"${name}" is not open.`);
});

test("a repeated request reuses its id", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "delete", s.nm("cli:c"));
  s.d.requestAction("cli:p", "delete", s.nm("cli:c"));
  const [a, b] = s.asks("cli:p");
  assert.equal(a.requestId, b.requestId);
});

test("a request is asked again on reattach, also after the peer was removed", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "pin", "");
  s.d.attached("cli:p");
  assert.equal(s.asks("cli:p").length, 2);
  s.registry.remove("cli:p");
  s.registry.upsert({ key: "cli:p", name: "szef", kind: "cli", app: true, actionCards: true, push: () => true, control: (...a) => s.controls["cli:p"].push(a) });
  s.d.attached("cli:p");
  assert.equal(s.asks("cli:p").length, 3);
});

test("approve re-validates: a released child is refused", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "pin", s.nm("cli:c"));
  s.d.requestLink("cli:p", "release", s.nm("cli:c"));
  s.d.answerLink("cli:p", s.controls["cli:p"].find((c) => c[0] === "link_request")[1].requestId, true);
  const out = s.d.answerAction("cli:p", s.asks("cli:p")[0].requestId, true);
  assert.equal(out.result, "refused");
  assert.match(out.text, /is your direct child/);
  assert.equal(s.pushes["cli:p"].at(-1).wake, false);
  assert.equal(s.d.answerAction("cli:p", s.asks("cli:p")[0].requestId, true), null);
});

test("approve goes and the request stays until actionDone informs without waking", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "pin", s.nm("cli:c"));
  const { requestId } = s.asks("cli:p")[0];
  assert.deepEqual(s.d.answerAction("cli:p", requestId, true), { result: "go", text: "" });
  assert.equal(s.d.actionDone("cli:p", requestId, { ok: true, text: "Pinned." }), true);
  assert.equal(s.pushes["cli:p"].at(-1).wake, false);
  assert.match(s.pushes["cli:p"].at(-1).text, /Pinned\./);
  assert.equal(s.d.actionDone("cli:p", requestId, { ok: true, text: "x" }), false);
});

test("reject informs without waking and stores nothing", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "close", s.nm("cli:c"));
  const out = s.d.answerAction("cli:p", s.asks("cli:p")[0].requestId, false);
  assert.equal(out.result, "rejected");
  const item = s.pushes["cli:p"].at(-1);
  assert.equal(item.wake, false);
  assert.match(item.text, /rejected the request to close/);
  assert.deepEqual(s.store.pending("cli:p"), []);
});

test("a self delete sends no outcome, on reject, refusal or done", () => {
  const s = actionSetup();
  const before = s.pushes["cli:p"].length;
  s.d.requestAction("cli:p", "delete", "");
  assert.equal(s.d.answerAction("cli:p", s.asks("cli:p")[0].requestId, false).result, "rejected");
  s.d.requestAction("cli:p", "close", "");
  const closeId = s.asks("cli:p")[1].requestId;
  s.registry.get("cli:p").actionCards = false;
  assert.equal(s.d.answerAction("cli:p", closeId, true).result, "refused");
  s.registry.get("cli:p").actionCards = true;
  s.d.requestAction("cli:p", "delete", "");
  const id = s.asks("cli:p")[2].requestId;
  s.d.answerAction("cli:p", id, true);
  assert.equal(s.d.actionDone("cli:p", id, { ok: true, text: "Deleted." }), true);
  assert.equal(s.pushes["cli:p"].length, before);
});

test("actionDone on a pending request informs and drops it", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "pin", "");
  const { requestId } = s.asks("cli:p")[0];
  assert.equal(s.d.actionDone("cli:p", requestId, { ok: true, text: "Already pinned." }), true);
  assert.match(s.pushes["cli:p"].at(-1).text, /Already pinned/);
  assert.equal(s.d.answerAction("cli:p", requestId, true), null);
});

test("an app without the actions cap is refused, an unregistered caller too", () => {
  const s = actionSetup();
  s.registry.get("cli:p").actionCards = false;
  assert.equal(s.d.requestAction("cli:p", "pin", ""), "This app version cannot do that.");
  assert.equal(s.d.insertInput("cli:p", "", "x"), "This app version cannot do that.");
  assert.equal(s.d.requestAction("cli:nobody", "pin", ""), "You are not registered with the relay broker.");
  assert.equal(s.asks("cli:p").length, 0);
});

test("a repeat after approval gets a new card", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "pin", "");
  s.d.answerAction("cli:p", s.asks("cli:p")[0].requestId, true);
  s.d.requestAction("cli:p", "pin", "");
  const [a, b] = s.asks("cli:p");
  assert.equal(s.asks("cli:p").length, 2);
  assert.notEqual(a.requestId, b.requestId);
});

test("a re-attach drops approved requests", () => {
  const s = actionSetup();
  s.d.requestAction("cli:p", "pin", "");
  const { requestId } = s.asks("cli:p")[0];
  s.d.answerAction("cli:p", requestId, true);
  s.d.attached("cli:p");
  assert.equal(s.asks("cli:p").length, 1);
  assert.equal(s.d.actionDone("cli:p", requestId, { ok: true, text: "x" }), false);
});
