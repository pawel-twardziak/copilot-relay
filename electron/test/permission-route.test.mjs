// Tests for permission-route.mjs: main's handling of a permission request before the window sees it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routePermission } from "../permission-route.mjs";

const OPTIONS = [
  { optionId: "allow_once", kind: "allow_once" },
  { optionId: "reject_once", kind: "reject_once" },
];
const acp = { options: OPTIONS }; // no `relay` field
const sdk = (relay) => ({ options: OPTIONS, relay });

test("a keeper turn refuses first, also the relay's own tool", () => {
  assert.deepEqual(routePermission({ keeping: true, relayOn: true, card: sdk(true), title: "relay-send_message" }), { action: "refuse" });
  assert.deepEqual(routePermission({ keeping: true, relayOn: true, card: acp, title: "relay-send_message" }), { action: "refuse" });
});

test("an SDK card: approved by its relay mark only, never by its title", () => {
  assert.deepEqual(routePermission({ relayOn: true, card: sdk(true), title: "relay-send_message" }), { action: "approve", optionId: "allow_once" });
  assert.deepEqual(routePermission({ relayOn: true, card: sdk(false), title: "relay-send_message" }), { action: "show" });
  assert.deepEqual(routePermission({ relayOn: false, card: sdk(true), title: "relay-send_message" }), { action: "show" });
  assert.deepEqual(routePermission({ relayOn: true, card: { ...sdk(true), options: [OPTIONS[1]] } }), { action: "show" }, "no allow_once offered");
});

test("an ACP card keeps the title rule", () => {
  assert.deepEqual(routePermission({ relayOn: true, card: acp, title: "relay-send_message" }), { action: "approve", optionId: "allow_once" });
  assert.deepEqual(routePermission({ relayOn: true, card: acp, title: "relay-probe_echo" }), { action: "show" });
  assert.deepEqual(routePermission({ relayOn: false, card: acp, title: "relay-send_message" }), { action: "show" });
  assert.deepEqual(routePermission({ relayOn: true, card: acp, title: "rm x" }), { action: "show" });
});
