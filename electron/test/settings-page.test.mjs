// Settings saved one key at a time: main's patch (settings-patch.mjs) and the window's saver (renderer/settings-page.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { applySettings } from "../settings-patch.mjs";

const { createSaver, tabForKey } = createRequire(import.meta.url)("../renderer/settings-page.js");
const read = (name) => readFileSync(new URL(`../renderer/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n"); // a Windows checkout has CRLF

test("applySettings: a key that is not sent keeps what is stored, an unknown one is not stored", () => {
  const stored = { relay: false, steerMidTurn: true, copilotCommand: "mine", promptChild: "C", pasteDir: "/p", cacheKeeper: { enabled: true, pings: 3, minContext: 5000 } };
  assert.deepEqual(applySettings(stored, { queueMidTurn: true }), { ...stored, queueMidTurn: true });
  assert.deepEqual(applySettings(stored, { nope: 1 }), stored);
  assert.deepEqual(applySettings({}, {}), {}, "nothing is written for a setting never touched");
  assert.equal("promptDefaultExplicit" in applySettings({}, { relay: true }), false, "the default part is marked only when sent");
});

test("applySettings: values are normalized; a refused command throws and leaves the stored settings alone", () => {
  assert.equal(applySettings({}, { copilotCommand: "  copilot --x " }).copilotCommand, "copilot --x");
  assert.equal(applySettings({}, { contextTier: "bogus" }).contextTier, "default");
  assert.equal(applySettings({}, { brokerRepo: " /r " }).brokerRepo, "/r");
  assert.equal(applySettings({}, { cacheKeeper: { enabled: true, pings: 99, minContext: "" } }).cacheKeeper.pings, 20);
  const stored = { copilotCommand: "mine" };
  assert.throws(() => applySettings(stored, { copilotCommand: "a\nb" }), /one line/);
  assert.deepEqual(stored, { copilotCommand: "mine" });
  const next = applySettings({ promptChild: "C" }, { promptChild: null });
  assert.equal("promptChild" in next, false, "null: back to the built-in text");
});

function saver({ refuse = () => null } = {}) {
  const values = {}, sent = [], applied = [], shown = [];
  const s = createSaver({
    read: (key) => values[key],
    send: async (patch) => {
      const why = refuse(patch);
      if (why) throw new Error(why);
      sent.push(patch);
    },
    applied: (...a) => applied.push(a),
    status: (x) => shown.push(x),
  });
  return { s, values, sent, applied, shown };
}

test("saver: flush saves only what is still being typed, once", async () => {
  const { s, values, sent, applied } = saver();
  values.a = 1;
  values.b = 2;
  s.touch("a");
  s.touch("b");
  await s.save("a"); // the field was left
  await s.flush();
  await s.flush();
  assert.deepEqual(sent, [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(applied, [["a", 1], ["b", 2]]);
});

test("saver: a failed key stays in the status through another key's save, until it is saved or the fields are read again", async () => {
  let bad = true;
  const { s, values, applied, shown } = saver({ refuse: (p) => ("cmd" in p && bad ? "One line." : null) });
  Object.assign(values, { cmd: "x", box: true });
  await s.save("cmd");
  assert.deepEqual(applied, []);
  await s.save("box");
  assert.deepEqual(shown.at(-1), { text: "Not saved: One line.", error: true });
  bad = false;
  await s.save("cmd");
  assert.deepEqual(shown.at(-1), { text: "Saved", error: false });
  s.reset();
  assert.deepEqual(shown.at(-1), { text: "", error: false });
});

test("saver: flush tries a failed key again and waits for the saves already sent", async () => {
  let bad = true;
  const { s, values, sent } = saver({ refuse: () => (bad ? "Disk full." : null) });
  values.a = 1;
  s.save("a"); // not waited for
  await s.flush();
  assert.equal(s.hasFailed(), true);
  bad = false;
  await s.flush();
  assert.deepEqual([s.hasFailed(), sent], [false, [{ a: 1 }]]);
});

test("applySettings: an emptied keeper number is its default", () => {
  assert.deepEqual(applySettings({}, { cacheKeeper: { enabled: true, pings: "", minContext: "" } }).cacheKeeper, { enabled: true, pings: 6, minContext: 50_000 });
});

test("the list's keys: arrows wrap around, Home and End, nothing else", () => {
  assert.deepEqual(["ArrowDown", "ArrowUp", "Home", "End", "Enter"].map((k) => tabForKey(k, 0, 3)), [1, 2, 0, 2, null]);
  assert.equal(tabForKey("ArrowDown", 2, 3), 0);
});

test("index.html: every data-setting has a value in app.js, every section one tab", () => {
  const html = read("index.html");
  const block = read("app.js").match(/const settingValues = \{\n([\s\S]*?)\n\};/)[1];
  const keys = [...block.matchAll(/^  (\w+):/gm)].map((m) => m[1]).sort();
  assert.deepEqual([...new Set([...html.matchAll(/data-setting="(\w+)"/g)].map((m) => m[1]))].sort(), keys);
  const tabs = [...html.matchAll(/role="tab" id="[^"]+" aria-controls="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...html.matchAll(/<section id="([^"]+)" class="set-section"/g)].map((m) => m[1]), tabs);
});
