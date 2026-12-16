// Which sessions' current agent has no relay tools: stored per session, only noRelay true.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFallbackState } from "../fallback-state.mjs";

const dirOf = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fallback-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const stateFile = (t) => path.join(dirOf(t), "fallback-state.json");

test("set stores noRelay with agent and time, readable from a new store", (t) => {
  const file = stateFile(t);
  const s = createFallbackState(file, { now: () => 5 });
  assert.equal(s.set("a", { noRelay: true, agent: "Poeta" }), true);
  assert.deepEqual(s.get("a"), { noRelay: true, agent: "Poeta", at: 5 });
  assert.deepEqual(createFallbackState(file).get("a"), { noRelay: true, agent: "Poeta", at: 5 });
  assert.equal(s.get("zz"), null);
});

test("set returns false and does not write when nothing changed", (t) => {
  const file = stateFile(t);
  let clock = 1;
  const s = createFallbackState(file, { now: () => clock++ });
  s.set("a", { noRelay: true, agent: "Poeta" });
  const before = readFileSync(file, "utf8");
  assert.equal(s.set("a", { noRelay: true, agent: "Poeta" }), false);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(s.set("a", { noRelay: true, agent: "Inny" }), true);
  assert.equal(s.get("a").agent, "Inny");
});

test("set with noRelay false removes the entry", (t) => {
  const s = createFallbackState(stateFile(t));
  assert.equal(s.set("a", { noRelay: false, agent: "X" }), false, "nothing to remove");
  s.set("a", { noRelay: true, agent: "Poeta" });
  assert.equal(s.set("a", { noRelay: false, agent: "Poeta" }), true);
  assert.equal(s.get("a"), null);
  assert.deepEqual(s.all(), {});
});

test("copy gives the fork the source's entry; an absent source removes the target's; delete removes", (t) => {
  const s = createFallbackState(stateFile(t), { now: () => 7 });
  s.set("a", { noRelay: true, agent: "Poeta" });
  s.copy("a", "b");
  assert.deepEqual(s.get("b"), { noRelay: true, agent: "Poeta", at: 7 });
  s.copy("zz", "b");
  assert.equal(s.get("b"), null);
  s.delete("a");
  assert.equal(s.get("a"), null);
  assert.deepEqual(s.all(), {});
});

test("all returns only well-formed entries", (t) => {
  const file = stateFile(t);
  writeFileSync(
    file,
    JSON.stringify({ a: { noRelay: true, agent: "P", at: 1 }, b: { noRelay: false, agent: "P", at: 1 }, c: 3, d: { noRelay: true } }),
  );
  assert.deepEqual(createFallbackState(file).all(), { a: { noRelay: true, agent: "P", at: 1 } });
});

test("an unwritable file logs once and never throws", (t) => {
  const dir = dirOf(t);
  const blocker = path.join(dir, "file");
  writeFileSync(blocker, "x");
  const warn = t.mock.method(console, "warn", () => {});
  const s = createFallbackState(path.join(blocker, "x.json"));
  assert.doesNotThrow(() => {
    s.set("a", { noRelay: true, agent: "P" });
    s.set("b", { noRelay: true, agent: "P" });
  });
  assert.equal(warn.mock.callCount(), 1);
});

test("set returns false when the write failed, and the state stays as it was", (t) => {
  const dir = dirOf(t);
  const blocker = path.join(dir, "blocker");
  writeFileSync(blocker, "x"); // a file where the folder should be: every write fails
  const s = createFallbackState(path.join(blocker, "fallback-state.json"));
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(s.set("a", { noRelay: true, agent: "Poeta" }), false);
  } finally {
    console.warn = warn;
  }
  assert.equal(s.get("a"), null);
});
