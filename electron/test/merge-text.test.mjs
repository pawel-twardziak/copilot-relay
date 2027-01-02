// Tests for the three-way merge of an edited file, with the real `git merge-file`.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMerger, plainText } from "../merge-text.mjs";
import { isolatedRun } from "./git-helper.mjs";

// A merger over its own temporary root, removed after the test.
function merger(t, { run = isolatedRun, ...opts } = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "merge-test-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return { tmpRoot, merge: createMerger({ run, tmpRoot, ...opts }) };
}
const merged = (text, endNewline = true) => ({ pieces: text === "" ? [] : [{ text }], endNewline });

test("one side only, and both in different places", async (t) => {
  const { merge } = merger(t);
  const base = "a\nb\nc\nd\ne\n";
  assert.deepEqual(await merge(base, "A\nb\nc\nd\ne\n", base), merged("A\nb\nc\nd\ne\n"));
  assert.deepEqual(await merge(base, base, "a\nb\nc\nd\nE\n"), merged("a\nb\nc\nd\nE\n"));
  const both = await merge(base, "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n");
  assert.deepEqual(both, merged("A\nb\nc\nd\nE\n"));
  assert.equal(plainText(both), "A\nb\nc\nd\nE\n");
});
test("no common change is a conflict with both sides", async (t) => {
  const { merge } = merger(t);
  const r = await merge("a\nb\nc\n", "a\nX\nc\n", "a\nY\nc\n");
  assert.deepEqual(r, { pieces: [{ text: "a\n" }, { mine: "X\n", disk: "Y\n" }, { text: "c\n" }], endNewline: true });
  assert.equal(plainText(r), null);
});
test("lines equal at a conflict's start and end are not part of it", async (t) => {
  const { merge } = merger(t);
  const r = await merge("a\nb\nc\n", "a\ns\nX\ne\nc\n", "a\ns\nY\ne\nc\n");
  assert.deepEqual(r.pieces, [{ text: "a\ns\n" }, { mine: "X\n", disk: "Y\n" }, { text: "e\nc\n" }]);
});
test("one side deleted the lines", async (t) => {
  const { merge } = merger(t);
  const r = await merge("a\nb\nc\n", "a\nc\n", "a\nY\nc\n");
  assert.deepEqual(r.pieces, [{ text: "a\n" }, { mine: "", disk: "Y\n" }, { text: "c\n" }]);
});
test("the same change on both sides is no conflict", async (t) => {
  const { merge } = merger(t);
  assert.deepEqual(await merge("a\nb\nc\n", "a\nX\nc\n", "a\nX\nc\n"), merged("a\nX\nc\n"));
});
test("the final newline is merged apart", async (t) => {
  const { merge } = merger(t);
  const text = async (base, mine, disk) => plainText(await merge(base, mine, disk));
  assert.equal(await text("a\nb", "a\nb\n", "a\nb"), "a\nb\n");
  assert.equal(await text("a\nb", "a\nX", "a\nb"), "a\nX");
  assert.equal(await text("a\nb", "A\nb", "a\nb\n"), "A\nb\n");
  assert.equal(await text("a\nb\n", "a\nb\n", "a\nb"), "a\nb");
  assert.deepEqual(await merge("a\n", "", "a\n"), merged(""), "an empty text counts as the base's");
  assert.equal(await text("a", "a", ""), "");
  assert.deepEqual(await merge("a\nb", "a\nX", "a\nY"), { pieces: [{ text: "a\n" }, { mine: "X\n", disk: "Y\n" }], endNewline: false });
});
test("marker lines in the texts stay text", async (t) => {
  const { merge } = merger(t);
  const markers = ["<<<<<<< mine", "||||||| base", "=======", ">>>>>>> disk", "<".repeat(9) + " mine", "|".repeat(9) + " base",
    "=".repeat(9), ">".repeat(9) + " disk"].join("\n") + "\n";
  const base = `${markers}a\nb\nc\n`;
  assert.deepEqual(await merge(base, `${markers}A\nb\nc\n`, `${markers}a\nb\nC\n`), merged(`${markers}A\nb\nC\n`));
  const r = await merge(base, `${markers}X\n${markers}b\nc\n`, `${markers}Y\nb\nc\n`);
  assert.deepEqual(r.pieces, [{ text: markers }, { mine: `X\n${markers}`, disk: "Y\n" }, { text: "b\nc\n" }]);
});
test("a line that ends in \\r, and non-ASCII text", async (t) => {
  const { merge } = merger(t);
  const r = await merge("zażółć\r\nb\r\nc 🎉\r\n", "zażółć\r\nX ę\r\nc 🎉\r\n", "zażółć\r\nY\r\nc 🎉\r\n");
  assert.deepEqual(r.pieces, [{ text: "zażółć\r\n" }, { mine: "X ę\r\n", disk: "Y\r\n" }, { text: "c 🎉\r\n" }]);
});
test("an empty base", async (t) => {
  const { merge } = merger(t);
  assert.deepEqual(await merge("", "x\n", "y\n"), { pieces: [{ mine: "x\n", disk: "y\n" }], endNewline: true });
  assert.deepEqual(await merge("", "", "y"), merged("y\n", false));
});
test("200 separate conflicts", async (t) => {
  const { merge } = merger(t);
  const text = (side) => Array.from({ length: 200 }, (_, i) => `${side}${i}\np${i}\nq${i}\nr${i}\ns${i}\n`).join("");
  const { pieces } = await merge(text("base"), text("mine"), text("disk"));
  const conflicts = pieces.filter((p) => p.mine !== undefined);
  assert.equal(conflicts.length, 200);
  assert.deepEqual(conflicts[199], { mine: "mine199\n", disk: "disk199\n" });
});
test("the temporary files are private and gone, also after a failure", async (t) => {
  const seen = [];
  let behaviour = "merge";
  const run = (program, args, opts) => {
    for (const name of readdirSync(opts.cwd)) seen.push({ name, mode: statSync(path.join(opts.cwd, name)).mode & 0o777 });
    if (behaviour === "fail") return Promise.reject(new Error("boom"));
    if (behaviour === "hang") return isolatedRun(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { ...opts, timeoutMs: 500 });
    return isolatedRun(program, args, opts);
  };
  const { tmpRoot, merge } = merger(t, { run });
  await merge("a\n", "b\n", "c\n");
  assert.deepEqual(seen.map((f) => f.name).sort(), ["base", "disk", "mine"]);
  if (process.platform !== "win32") assert.deepEqual(seen.map((f) => f.mode), [0o600, 0o600, 0o600]);
  assert.deepEqual(readdirSync(tmpRoot), []);
  behaviour = "fail";
  await assert.rejects(merge("a\n", "b\n", "c\n"), /boom/);
  assert.deepEqual(readdirSync(tmpRoot), []);
  behaviour = "hang";
  await assert.rejects(merge("a\n", "b\n", "c\n"), { code: "TIMEOUT" });
  assert.deepEqual(readdirSync(tmpRoot), []);
});
test("no git, a timeout and exit 255 throw", async (t) => {
  const missing = merger(t, { run: (_, args, opts) => isolatedRun("no-such-git-xyz", args, opts) });
  await assert.rejects(missing.merge("a\n", "b\n", "c\n"), { code: "ENOENT" });
  const slow = merger(t, { run: (_, args, opts) => isolatedRun(process.execPath, ["-e", "setTimeout(()=>{},60000)"], opts), timeoutMs: 300 });
  await assert.rejects(slow.merge("a\n", "b\n", "c\n"), { code: "TIMEOUT" });
  // git refuses a binary file with exit 255.
  await assert.rejects(merger(t).merge("a\0\n", "b\0\n", "c\0\n"), { code: "EXIT", exitCode: 255 });
});
test("an output that was cut, or an exit 1 without a conflict, throws", async (t) => {
  const cut = merger(t, { run: async (...call) => ({ ...await isolatedRun(...call), truncated: true }) });
  await assert.rejects(cut.merge("a\n", "b\n", "a\n"), /merge/);
  const silent = merger(t, { run: (_, args, opts) => isolatedRun(process.execPath, ["-e", "process.exit(1)"], opts) });
  await assert.rejects(silent.merge("a\n", "b\n", "c\n"), { code: "EXIT", exitCode: 1 });
});
test("an output that is not the whole merge throws", async (t) => {
  const answers = (run) => merger(t, { run }).merge("a\nb\nc\n", "a\nb\nc\n", "a\nb\nc\n");
  // Ended without its last newline: the rest of the output is missing.
  await assert.rejects(answers(async () => ({ stdout: "a\nb", truncated: false })), /merge-file/);
  // Taken while a descendant still held the pipes.
  await assert.rejects(answers(async () => ({ stdout: "a\n", truncated: false, incomplete: true })), /merge-file/);
});
test("an exit status that disagrees with the conflicts in the output throws", async (t) => {
  const block = (size) => ["<".repeat(size) + " mine", "X", "|".repeat(size) + " base", "=".repeat(size), "Y", ">".repeat(size) + " disk", ""].join("\n");
  const exits = (exitCode, stdout) => merger(t, {
    run: async () => {
      if (exitCode === 0) return { stdout, truncated: false };
      throw Object.assign(new Error("exit"), { code: "EXIT", exitCode, stdout, truncated: false });
    },
  }).merge("a\n", "b\n", "c\n");
  await assert.rejects(exits(0, block(7)), /merge-file/);
  await assert.rejects(exits(2, block(7)), { exitCode: 2 });
  await assert.rejects(exits(1, block(7) + block(7)), { exitCode: 1 });
  assert.equal((await exits(1, block(7))).pieces.length, 1);
  assert.equal((await exits(127, block(7).repeat(130))).pieces.length, 130);
});
test("a run of marker characters too long for a marker throws", async (t) => {
  const { merge } = merger(t);
  await assert.rejects(merge("a\n", `${"=".repeat(1000)}\n`, "c\n"), /marker/);
  assert.deepEqual(await merge("a\n", `${"=".repeat(999)}\n`, "a\n"), merged(`${"=".repeat(999)}\n`));
});
