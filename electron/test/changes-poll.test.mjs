// Tests for the checks of the changes list against the disk (electron/renderer/changes-poll.js): a clock and timers
// moved by hand, checks answered by hand.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const ChangesPoll = createRequire(import.meta.url)("../renderer/changes-poll.js");
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A poll whose checks wait in `asks` for ok(signature) or fail(); `differences` counts onDifference. */
function setup() {
  const s = { asks: [], differences: 0, allowed: true, time: 0 };
  const timers = new Map(); // id -> { at, fn }
  let ids = 0;
  s.poll = ChangesPoll.create({
    ask: () => new Promise((resolve, reject) => s.asks.push({
      ok: (v) => (resolve(v), tick()),
      fail: () => (reject(new Error("no git")), tick()),
    })),
    onDifference: () => s.differences++,
    canAsk: () => s.allowed,
    now: () => s.time,
    setTimer: (fn, ms) => (timers.set(++ids, { at: s.time + ms, fn }), ids),
    clearTimer: (id) => timers.delete(id),
  });
  /** Moves the clock, running the timers that fall due, in their order. */
  s.pass = async (ms) => {
    const end = s.time + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      s.time = due[1].at;
      due[1].fn();
      await tick();
    }
    s.time = end;
  };
  /** The next check's signature, after the pause before it. */
  s.check = async (signature) => {
    await s.pass(3000);
    await s.asks.at(-1).ok(signature);
  };
  s.timers = timers;
  return s;
}

test("the first check is 3 s after start, the next 3 s after the answer", async () => {
  const s = setup();
  s.poll.start();
  await s.pass(2999);
  assert.equal(s.poll.asked, 0);
  await s.pass(1);
  assert.equal(s.poll.asked, 1);
  await s.asks[0].ok("a");
  await s.pass(2999);
  assert.equal(s.poll.asked, 1);
  await s.pass(1);
  assert.equal(s.poll.asked, 2);
});

test("a slow check stretches the pause to 10 times its duration", async () => {
  const s = setup();
  s.poll.start();
  await s.pass(3000);
  await s.pass(1000);
  await s.asks[0].ok("a");
  await s.pass(9999);
  assert.equal(s.poll.asked, 1);
  await s.pass(1);
  assert.equal(s.poll.asked, 2);
});

test("the pause is 60 s at most, also after a check of 8 hours (a suspend)", async () => {
  const s = setup();
  s.poll.start();
  await s.pass(3000);
  await s.pass(8 * 3600_000);
  await s.asks[0].ok("a");
  await s.pass(59_999);
  assert.equal(s.poll.asked, 1);
  await s.pass(1);
  assert.equal(s.poll.asked, 2);
});

test("the signature seen is no difference; another one is one, once", async () => {
  const s = setup();
  s.poll.start();
  s.poll.seen("a");
  await s.check("a");
  assert.equal(s.differences, 0);
  await s.check("b");
  await s.check("b");
  assert.equal(s.differences, 1);
});

test("with nothing seen, the first answer is a difference", async () => {
  const s = setup();
  s.poll.start();
  await s.check("a");
  assert.equal(s.differences, 1);
});

test("after forget, the same answer is a difference again", async () => {
  const s = setup();
  s.poll.start();
  await s.check("a");
  s.poll.forget();
  await s.check("a");
  assert.equal(s.differences, 2);
});

test("an answer after stop, after a new start or after a list seen meanwhile is void", async () => {
  for (const act of [(p) => p.stop(), (p) => (p.stop(), p.start()), (p) => p.seen("new")]) {
    const s = setup();
    s.poll.start();
    await s.pass(3000);
    act(s.poll);
    await s.asks[0].ok("old");
    assert.equal(s.differences, 0);
  }
});

test("stop ends the checks", async () => {
  const s = setup();
  s.poll.start();
  s.poll.stop();
  s.poll.kick();
  await s.pass(60_000);
  assert.equal(s.poll.asked, 0);
  assert.equal(s.timers.size, 0);
});

test("start forgets the signature", async () => {
  const s = setup();
  s.poll.start();
  s.poll.seen("a");
  s.poll.start();
  await s.check("a");
  assert.equal(s.differences, 1);
});

test("nothing is asked while it may not, and the timer goes on", async () => {
  const s = setup();
  s.allowed = false;
  s.poll.start();
  await s.pass(9000);
  s.poll.kick();
  assert.equal(s.poll.asked, 0);
  s.allowed = true;
  await s.pass(3000);
  assert.equal(s.poll.asked, 1);
});

test("kick asks at once", async () => {
  const s = setup();
  s.poll.start();
  s.poll.kick();
  assert.equal(s.poll.asked, 1);
  await s.asks[0].ok("a");
  await s.pass(3000);
  assert.equal(s.poll.asked, 2, "one timer, not two");
  assert.equal(s.timers.size, 0);
});

test("kick during a check: one more at once after it, never two at a time", async () => {
  const s = setup();
  s.poll.start();
  await s.pass(3000);
  s.poll.kick();
  s.poll.kick();
  assert.equal(s.poll.asked, 1);
  await s.asks[0].ok("a");
  assert.equal(s.poll.asked, 2);
  await s.pass(30_000);
  assert.equal(s.poll.asked, 2);
});

test("a check that falls due while one from before a new start runs comes right after it", async () => {
  const s = setup();
  s.poll.start();
  await s.pass(3000);
  s.poll.stop();
  s.poll.start();
  await s.pass(5000);
  assert.equal(s.poll.asked, 1);
  await s.asks[0].ok("old");
  assert.equal(s.poll.asked, 2);
});

test("a failed check is no difference, and the next one comes", async () => {
  const s = setup();
  s.poll.start();
  await s.pass(3000);
  await s.asks[0].fail();
  assert.equal(s.differences, 0);
  await s.pass(3000);
  assert.equal(s.poll.asked, 2);
});
