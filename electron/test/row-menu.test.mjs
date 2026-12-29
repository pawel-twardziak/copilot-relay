// Tests for the item model of the sidebar's context menu (electron/renderer/row-menu.js).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const { rowMenuItems, place } = createRequire(import.meta.url)("../renderer/row-menu.js");

const base = { cwd: "/x/web-app", main: true, pinned: false, open: true, dead: false, busy: false, deleting: false, relayOn: true };
const by = (o) => Object.fromEntries(rowMenuItems({ ...base, ...o }).map((i) => [i.id, i]));

test("a main session's items in order", () => {
  assert.deepEqual(rowMenuItems(base).map((i) => [i.id, i.label, i.disabled]), [["folder", "web-app", false], ["pin", "Pin", false], ["rename", "Rename…", false], ["child", "New sub-session…", false], ["delete", "Delete…", false]]);
  assert.equal(by({}).folder.title, "/x/web-app");
});

test("a child has no pin; a pinned one unpins", () => {
  assert.equal(by({ main: false }).pin, undefined);
  assert.equal(by({ pinned: true }).pin.label, "Unpin");
});

test("rename needs an open, idle session", () => {
  assert.deepEqual([by({ open: false }).rename.disabled, by({ open: false }).rename.title], [true, "Open the session to rename it"]);
  assert.deepEqual([by({ dead: true }).rename.disabled, by({ dead: true }).rename.title], [true, "Open the session to rename it"]);
  assert.deepEqual([by({ busy: true }).rename.disabled, by({ busy: true }).rename.title], [true, "Wait until Copilot finishes this turn"]);
});

test("no relay, no sub-session", () => {
  assert.deepEqual([by({ relayOn: false }).child.disabled, by({ relayOn: false }).child.title], [true, "Sub-sessions need the relay (Settings → Relay)"]);
});

test("a session being deleted takes nothing but its folder", () => {
  assert.deepEqual(rowMenuItems({ ...base, deleting: true }).filter((i) => !i.disabled).map((i) => i.id), ["folder"]);
});

test("no folder, no folder line", () => {
  assert.equal(by({ cwd: undefined }).folder, undefined);
});

test("place keeps the menu inside the window", () => {
  const win = { width: 800, height: 600 };
  assert.deepEqual(place({ x: 100, y: 100 }, { width: 200, height: 150 }, win), { left: 100, top: 100 });
  assert.deepEqual(place({ x: 700, y: 590 }, { width: 200, height: 150 }, win), { left: 596, top: 446 });
  assert.deepEqual(place({ x: 10, y: 10 }, { width: 900, height: 700 }, win), { left: 4, top: 4 });
});
