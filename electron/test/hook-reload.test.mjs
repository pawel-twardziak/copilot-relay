import assert from "node:assert/strict";
import { test } from "node:test";
import { createHookReloader } from "../hook-reload.mjs";

const tick = () => new Promise((r) => setImmediate(r));

/** A reloader over fake sessions a, b (root /r) and c (root /s): every reload waits until the test ends it. */
function setup({ waitMs = 5000, reload, onFailed } = {}) {
  const sessions = [{ id: "a", root: "/r" }, { id: "b", root: "/r" }, { id: "c", root: "/s" }];
  const busy = new Set();
  const calls = [];
  const open = [];
  const failed = [];
  /** The timers set and neither fired nor cleared, oldest first. */
  const timers = [];
  const clearTimer = (t) => {
    const i = timers.indexOf(t);
    if (i >= 0) timers.splice(i, 1);
  };
  const reloader = createHookReloader({
    sessions: () => sessions,
    idle: (id) => !busy.has(id),
    reload: (id) => {
      calls.push(id);
      return reload ? reload(id) : new Promise((resolve, reject) => open.push({ id, resolve, reject }));
    },
    onFailed: (id, error) => {
      failed.push([id, error.message]);
      onFailed?.(id, error);
    },
    waitMs,
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return t;
    },
    clearTimer,
  });
  /** The oldest timer runs out. */
  const fire = async () => {
    const t = timers.shift();
    t.fn();
    await tick();
  };
  /** Ends the oldest running reload of the session. */
  const end = async (id, error) => {
    const [r] = open.splice(open.findIndex((o) => o.id === id), 1);
    if (error) r.reject(error);
    else r.resolve();
    await tick();
  };
  return { reloader, busy, calls, failed, end, open, timers, fire };
}

const state = (p) => Promise.race([p.then(() => "settled"), tick().then(() => "pending")]);

test("changed(null) reloads every idle session", () => {
  const s = setup();
  s.busy.add("b");
  s.reloader.changed(null);
  assert.deepEqual(s.calls, ["a", "c"]);
});

test("changed(root) reloads only the sessions of that root", () => {
  const s = setup();
  s.reloader.changed("/r");
  assert.deepEqual(s.calls, ["a", "b"]);
});

test("a busy session is reloaded once by sessionIdle after three changes", async () => {
  const s = setup();
  s.busy.add("c");
  s.reloader.changed("/s");
  s.reloader.changed("/s");
  s.reloader.changed(null);
  assert.equal(s.calls.includes("c"), false);
  s.reloader.sessionIdle("c"); // still busy: nothing yet
  assert.equal(s.calls.includes("c"), false);
  s.busy.delete("c");
  s.reloader.sessionIdle("c");
  assert.deepEqual(s.calls.filter((id) => id === "c"), ["c"]);
  await s.end("c");
  s.reloader.sessionIdle("c");
  assert.deepEqual(s.calls.filter((id) => id === "c"), ["c"], "nothing is due any more");
});

test("changes during a running reload make one more, right after it", async () => {
  const s = setup();
  s.reloader.changed("/s");
  s.reloader.changed("/s");
  s.reloader.changed("/s");
  s.reloader.sessionIdle("c");
  assert.deepEqual(s.calls, ["c"]);
  await s.end("c");
  assert.deepEqual(s.calls, ["c", "c"]);
  await s.end("c");
  assert.deepEqual(s.calls, ["c", "c"]);
});

test("the one more reload waits for sessionIdle when the session is busy by then", async () => {
  const s = setup();
  s.reloader.changed("/s");
  s.reloader.changed("/s");
  s.busy.add("c");
  await s.end("c");
  assert.deepEqual(s.calls, ["c"]);
  assert.equal(await state(s.reloader.settled("c")), "settled", "nothing runs, and the session is busy");
  s.busy.delete("c");
  s.reloader.sessionIdle("c");
  assert.deepEqual(s.calls, ["c", "c"]);
});

test("settled resolves at once without a reload, and waits for a running one and the one after it", async () => {
  const s = setup();
  assert.equal(await state(s.reloader.settled("c")), "settled");
  s.reloader.changed("/s");
  s.reloader.changed("/s");
  const settled = s.reloader.settled("c");
  assert.equal(await state(settled), "pending");
  await s.end("c");
  assert.equal(await state(settled), "pending");
  await s.end("c");
  assert.equal(await state(settled), "settled");
});

test("settled starts a reload that is due for a session that is idle again", async () => {
  const s = setup();
  s.busy.add("c");
  s.reloader.changed("/s");
  s.busy.delete("c");
  const settled = s.reloader.settled("c");
  assert.deepEqual(s.calls, ["c"]);
  assert.equal(await state(settled), "pending");
  await s.end("c");
  assert.equal(await state(settled), "settled");
});

test("settled gives up after waitMs while the reloads go on", async () => {
  const s = setup({ waitMs: 20 });
  s.reloader.changed("/s");
  s.reloader.changed("/s");
  const settled = s.reloader.settled("c");
  await s.end("c"); // the one more runs now, with a limit of its own set after the waiter's
  assert.deepEqual(s.timers.map((t) => t.ms), [20, 20]);
  await s.fire(); // the waiter's
  assert.equal(await state(settled), "settled");
  assert.deepEqual(s.failed, []);
});

test("a reload that hangs for waitMs has failed: the queue goes on and its late result is dropped", async () => {
  for (const late of [undefined, new Error("late")]) {
    const s = setup({ waitMs: 20 });
    s.reloader.changed("/s");
    const waiting = s.reloader.settled("c");
    assert.equal(s.timers[0].ms, 20);
    await s.fire(); // the reload's limit
    assert.equal(await state(waiting), "settled");
    assert.equal(await state(s.reloader.settled("c")), "settled");
    assert.deepEqual(s.failed, [["c", "The reload of the hooks timed out."]]);
    s.reloader.changed("/s");
    assert.deepEqual(s.calls, ["c", "c"]);
    const next = s.reloader.settled("c");
    await s.end("c", late); // the first one
    assert.equal(await state(next), "pending");
    assert.equal(s.failed.length, 1);
    await s.end("c");
    assert.equal(await state(next), "settled");
    assert.deepEqual(s.timers, []);
  }
});

test("an onFailed that throws does not stop the queue", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const s = setup({
    onFailed: () => {
      throw new Error("boom");
    },
  });
  s.reloader.changed("/s");
  s.reloader.changed("/s");
  await s.end("c", new Error("no"));
  assert.deepEqual(s.calls, ["c", "c"], "the one more runs");
  await s.end("c", new Error("no"));
  assert.equal(await state(s.reloader.settled("c")), "settled");
  s.reloader.changed("/s");
  assert.deepEqual(s.calls, ["c", "c", "c"]);
  assert.equal(warn.mock.callCount(), 2);
});

test("an id closed and opened again: the old reload's error is dropped, the new one is still waited for", async () => {
  const s = setup();
  s.reloader.changed("/s");
  s.reloader.closed("c");
  assert.deepEqual(s.timers, [], "closed leaves no timer");
  s.reloader.changed("/s");
  const settled = s.reloader.settled("c");
  await s.end("c", new Error("old"));
  assert.deepEqual(s.failed, []);
  assert.equal(await state(settled), "pending");
  await s.end("c");
  assert.equal(await state(settled), "settled");
  assert.deepEqual(s.timers, [], "a normal end leaves no timer");
});

test("closed forgets the session: nothing is due, a waiter is let go, a running reload's failure is dropped", async () => {
  const s = setup();
  s.busy.add("a");
  s.reloader.changed("/r");
  s.reloader.closed("a");
  s.busy.delete("a");
  s.reloader.sessionIdle("a");
  assert.deepEqual(s.calls, ["b"]);

  s.reloader.changed("/r"); // b runs, one more is due
  const settled = s.reloader.settled("b");
  s.reloader.closed("b");
  assert.equal(await state(settled), "settled");
  const n = s.calls.length;
  await s.end("b", new Error("gone"));
  assert.deepEqual(s.failed, []);
  assert.equal(s.calls.length, n);
});

test("a rejected reload calls onFailed once and is not retried until the next change", async () => {
  const s = setup();
  s.reloader.changed("/s");
  const settled = s.reloader.settled("c");
  await s.end("c", new Error("no"));
  await settled;
  s.reloader.sessionIdle("c");
  assert.deepEqual(s.failed, [["c", "no"]]);
  assert.deepEqual(s.calls, ["c"]);
  s.reloader.changed("/s");
  assert.deepEqual(s.calls, ["c", "c"]);
});

test("a reload that throws counts as a rejection", async () => {
  const s = setup({
    reload: () => {
      throw new Error("sync");
    },
  });
  s.reloader.changed("/s");
  await s.reloader.settled("c");
  assert.deepEqual(s.failed, [["c", "sync"]]);
});

test("a session whose root is not known yet (undefined) takes the changes of every scope; one without a repository does not", () => {
  const calls = [];
  const sessions = () => [{ id: "a", root: undefined }, { id: "b", root: null }];
  const reloader = createHookReloader({ sessions, idle: () => true, reload: async (id) => void calls.push(id), onFailed: () => {} });
  reloader.changed("/r");
  assert.deepEqual(calls, ["a"]);
});

test("due(id) marks one session: at once when idle, else when its turn ends", () => {
  const s = setup();
  s.reloader.due("a");
  assert.deepEqual(s.calls, ["a"]);
  s.busy.add("b");
  s.reloader.due("b");
  assert.deepEqual(s.calls, ["a"]);
  s.busy.delete("b");
  s.reloader.sessionIdle("b");
  assert.deepEqual(s.calls, ["a", "b"]);
});
