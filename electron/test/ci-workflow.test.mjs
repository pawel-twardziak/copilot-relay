// The Test workflow (.github/workflows/test.yml): `npm test` has no overall bound of its own, so every job sets one;
// a hang would otherwise run until GitHub's limit of 6 hours.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const yml = readFileSync(path.join(ROOT, ".github", "workflows", "test.yml"), "utf8").replace(/\r\n/g, "\n");

/** The jobs of a workflow text: { name: the job's lines }, read by indentation (two spaces under `jobs:`). */
function jobs(text) {
  const lines = text.split("\n");
  const start = lines.indexOf("jobs:");
  assert.notEqual(start, -1, "no jobs: line");
  const out = {};
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // the next top-level key
    const job = /^ {2}([\w-]+):\s*$/.exec(line);
    if (job) out[(current = job[1])] = [];
    else if (current) out[current].push(line);
  }
  return out;
}

test("every job of the Test workflow has a timeout of at most an hour", () => {
  const all = jobs(yml);
  assert.ok(Object.keys(all).length > 0, "no jobs found");
  for (const [name, lines] of Object.entries(all)) {
    const t = lines.map((l) => /^ {4}timeout-minutes: (\d+)\s*$/.exec(l)).find(Boolean);
    assert.ok(t, `job ${name} has no timeout-minutes`);
    assert.ok(Number(t[1]) >= 1 && Number(t[1]) <= 60, `job ${name}: timeout-minutes ${t[1]}`);
  }
});

const desktop = readFileSync(path.join(ROOT, ".github", "workflows", "desktop.yml"), "utf8").replace(/\r\n/g, "\n");

test("a release waits for the tests: the Desktop app workflow calls the Test workflow and release needs it", () => {
  assert.match(yml, /^on:\n(?: {2}.*\n)*? {2}workflow_call:/m, "test.yml can be called");
  const all = jobs(desktop);
  assert.ok(all.test, "desktop.yml has a test job");
  assert.ok(all.test.some((l) => l.trim() === "uses: ./.github/workflows/test.yml"), "the test job is the Test workflow");
  const needs = all.release.map((l) => /^ {4}needs: (.+)$/.exec(l)).find(Boolean);
  assert.ok(needs && /\btest\b/.test(needs[1]) && /\bbuild\b/.test(needs[1]), `release needs: ${needs?.[1]}`);
});

test("the check finds a job without a timeout", () => {
  const two = "jobs:\n  a:\n    runs-on: x\n    timeout-minutes: 20\n  b:\n    runs-on: y\n    steps:\n      - run: z\n";
  assert.deepEqual(Object.keys(jobs(two)), ["a", "b"]);
  assert.equal(jobs(two).b.some((l) => /timeout-minutes/.test(l)), false);
});
