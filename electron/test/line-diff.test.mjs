// Tests for the line diff in electron/line-diff.mjs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { lineDiff, unified } from "../line-diff.mjs";

const DiffView = createRequire(import.meta.url)("../renderer/diff-view.js");

/** Puts b's lines into the changed ranges of a; also checks that the ranges are in order and none is empty. */
function apply(a, b, ranges) {
  const out = [];
  let done = 0;
  for (const r of ranges) {
    assert.ok(r.fromA >= done && r.toA >= r.fromA && r.toB >= r.fromB && r.toA - r.fromA + r.toB - r.fromB > 0, JSON.stringify(ranges));
    out.push(...a.slice(done, r.fromA), ...b.slice(r.fromB, r.toB));
    done = r.toA;
  }
  return [...out, ...a.slice(done)];
}

test("lineDiff rebuilds b from a", () => {
  let seed = 1;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const lines = () => Array.from({ length: random(31) }, () => "abcde"[random(5)]);
  for (let i = 0; i < 200; i++) {
    const a = lines();
    const b = lines();
    assert.deepEqual(apply(a, b, lineDiff(a, b)), b, `${a.join("")} -> ${b.join("")}`);
  }
});

test("lineDiff: an insertion between equal blocks is one range", () => {
  assert.deepEqual(lineDiff(["a", "b", "c"], ["a", "b", "x", "c"]), [{ fromA: 2, toA: 2, fromB: 2, toB: 3 }]);
});

test("lineDiff: lines that occur once in both keep what is around them apart", () => {
  assert.deepEqual(lineDiff(["1", "k", "2"], ["3", "k", "4"]), [
    { fromA: 0, toA: 1, fromB: 0, toB: 1 },
    { fromA: 2, toA: 3, fromB: 2, toB: 3 },
  ]);
});

// no line of these occurs once, so nothing is an anchor
const repeated = (n) => Array.from({ length: n }, (_, i) => (i % 2 ? "" : "}"));

test("lineDiff: only repeated lines, two edits: only the added and the removed line are in ranges", () => {
  const a = repeated(40);
  const b = a.toSpliced(35, 1).toSpliced(3, 0, "x");
  assert.deepEqual(lineDiff(a, b), [
    { fromA: 3, toA: 3, fromB: 3, toB: 4 },
    { fromA: 35, toA: 36, fromB: 36, toB: 36 },
  ]);
});

test("lineDiff: 50000 repeated lines, edited at two places, under 2 s", () => {
  const a = repeated(50000);
  const b = a.toSpliced(49000, 1).toSpliced(1000, 0, "x");
  const start = performance.now();
  const ranges = lineDiff(a, b);
  assert.ok(performance.now() - start < 2000);
  assert.deepEqual(apply(a, b, ranges), b);
});

test("lineDiff: a range too large for a table is split at the lines that occur once", () => {
  const a = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
  // from the end, so that an edit does not move the place of the next one
  const b = a
    .with(4990, "last")
    .toSpliced(3000, 0, "in 1", "in 2", "in 3")
    .toSpliced(2000, 4)
    .with(10, "first");
  const ranges = lineDiff(a, b);
  assert.deepEqual(ranges, [
    { fromA: 10, toA: 11, fromB: 10, toB: 11 },
    { fromA: 2000, toA: 2004, fromB: 2000, toB: 2000 },
    { fromA: 3000, toA: 3000, fromB: 2996, toB: 2999 },
    { fromA: 4990, toA: 4991, fromB: 4989, toB: 4990 },
  ]);
  assert.deepEqual(apply(a, b, ranges), b);
});

test("lineDiff: 50000 lines, all changed, under 2 s", () => {
  const a = Array.from({ length: 50000 }, (_, i) => `a${i}`);
  const b = Array.from({ length: 50000 }, (_, i) => `b${i}`);
  const start = performance.now();
  assert.deepEqual(lineDiff(a, b), [{ fromA: 0, toA: 50000, fromB: 0, toB: 50000 }]);
  assert.ok(performance.now() - start < 2000);
});

test("unified is read by DiffView.parse", () => {
  const a = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const b = a.with(9, "changed");
  const { lines } = DiffView.parse(unified(a, b));
  assert.deepEqual(
    lines.map((l) => [l.type, l.old, l.new, l.text]),
    [
      ["hunk", null, null, "@@ -7,7 +7,7 @@"],
      ["ctx", 7, 7, "line 7"],
      ["ctx", 8, 8, "line 8"],
      ["ctx", 9, 9, "line 9"],
      ["del", 10, null, "line 10"],
      ["add", null, 10, "changed"],
      ["ctx", 11, 11, "line 11"],
      ["ctx", 12, 12, "line 12"],
      ["ctx", 13, 13, "line 13"],
    ],
  );
});

test("unified: changes with touching context share a hunk, distant ones do not", () => {
  const a = Array.from({ length: 30 }, (_, i) => `${i + 1}`);
  const hunks = (b) => unified(a, b).split("\n").filter((l) => l.startsWith("@@"));
  assert.deepEqual(hunks(a.with(4, "x").with(11, "y")), ["@@ -2,14 +2,14 @@"]);
  assert.deepEqual(hunks(a.with(4, "x").with(12, "y")), ["@@ -2,7 +2,7 @@", "@@ -10,7 +10,7 @@"]);
});

test("unified: no lines on one side, and no change at all", () => {
  assert.equal(unified([], ["a"]), "@@ -0,0 +1,1 @@\n+a\n");
  assert.equal(unified(["a"], []), "@@ -1,1 +0,0 @@\n-a\n");
  assert.equal(unified(["a"], ["a"]), "");
});
