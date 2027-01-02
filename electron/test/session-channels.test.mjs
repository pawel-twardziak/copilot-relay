// The channels main uses to tell the window about a session are named session:* (they were acp:* while ACP was the
// only way to reach Copilot). A leftover old name would be a message nobody listens to.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ELECTRON = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.join(ELECTRON, "..");
const CHANNELS = ["update", "permission", "exit", "replayed", "notice"];
// folders that hold no source of the app: packages, the editor's bundle (vendor), tests, documents, results of runs,
// the user's own workspace, other branches checked out (.claude/worktrees)
const SKIPPED = new Set(["node_modules", "test", "dist", "vendor", "docs", "research_notes", "reports", "results", "workspace", ".git", "worktrees"]);

/** Every script under dir, as absolute paths. */
function sources(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (SKIPPED.has(entry.name)) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(mjs|cjs|js)$/.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** The old name of a channel, as a whole word (acp:x, a relay key, is not one). */
export const OLD_CHANNEL = new RegExp(String.raw`\bacp:(${CHANNELS.join("|")})\b`);

test("the pattern of an old channel name finds one, and only one of the five", () => {
  assert.ok(OLD_CHANNEL.test('send("acp:update", { sessionId })'));
  assert.ok(OLD_CHANNEL.test('onExit: on("acp:exit"),'));
  assert.ok(!OLD_CHANNEL.test('send("session:update", { sessionId })'));
  assert.ok(!OLD_CHANNEL.test('"acp:updates"'));
  assert.ok(!OLD_CHANNEL.test("key: `acp:${id}`"));
});

test("no source file of the repository names an acp: channel", () => {
  const files = sources(REPO);
  assert.ok(files.some((f) => f.endsWith("main.mjs")) && files.some((f) => f.endsWith("server.mjs")), "the walk did not reach the sources");
  const hits = files.filter((file) => OLD_CHANNEL.test(readFileSync(file, "utf8"))).map((file) => path.relative(REPO, file));
  assert.deepEqual(hits, []);
});

test("the preload listens on every channel the main process sends on", () => {
  const preload = readFileSync(path.join(ELECTRON, "preload.cjs"), "utf8");
  // a send is send("session:x", …) in main, emit("session:x", …) in a module that gets the sender handed in
  const sent = new Set();
  for (const file of sources(ELECTRON).filter((f) => !f.includes(`${path.sep}renderer${path.sep}`))) {
    for (const m of readFileSync(file, "utf8").matchAll(/\b(?:send|emit)\(\s*["'`](session:[A-Za-z]+)["'`]/g)) sent.add(m[1]);
  }
  for (const name of CHANNELS) assert.ok(sent.has(`session:${name}`), `nothing sends session:${name}`);
  for (const channel of sent) assert.ok(preload.includes(`on("${channel}")`), `preload.cjs has no listener for ${channel}`);
});
