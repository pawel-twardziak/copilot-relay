// The channels main uses to tell the window about a session are named session:* (they were acp:* while ACP was the
// only way to reach Copilot). A leftover old name would be a message nobody listens to.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHANNELS = ["update", "permission", "exit", "replayed", "notice"];
const sources = () => {
  const out = [];
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.name === "node_modules" || d.name === "test" || d.name === "dist") continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) walk(full);
      else if (/\.(mjs|cjs|js)$/.test(d.name)) out.push(full);
    }
  };
  walk(ROOT);
  return out;
};

test("no source file names an acp: channel", () => {
  const old = new RegExp(`acp:(${CHANNELS.join("|")})\b`);
  const hits = sources().filter((file) => old.test(readFileSync(file, "utf8"))).map((file) => path.relative(ROOT, file));
  assert.deepEqual(hits, []);
});

test("the preload listens on every channel main sends on", () => {
  const preload = readFileSync(path.join(ROOT, "preload.cjs"), "utf8");
  const sent = new Set();
  for (const file of ["main.mjs", "cache-keeper-runner.mjs"]) {
    for (const m of readFileSync(path.join(ROOT, file), "utf8").matchAll(/["'](session:[a-z]+)["']/g)) sent.add(m[1]);
  }
  for (const name of CHANNELS) assert.ok(sent.has(`session:${name}`), `nothing sends session:${name}`);
  for (const channel of sent) assert.ok(preload.includes(`on("${channel}")`), `preload.cjs has no listener for ${channel}`);
});
