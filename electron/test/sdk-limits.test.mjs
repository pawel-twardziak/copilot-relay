// Tests for the credit limit's rules (electron/backend/sdk-limits.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { isLimitError, isLimitNotice, isLimitReached, limitLine, limitNotice, limitPatch, observeLimit } from "../backend/sdk-limits.mjs";

const start = (d) => ({ type: "session.start", data: d });

test("observeLimit: a start or resume is a snapshot, a change says the new value", () => {
  assert.equal(observeLimit(null, start({ sessionLimits: { maxAiCredits: 50 } })), 50);
  assert.equal(observeLimit(50, { type: "session.resume", data: {} }), null);
  assert.equal(observeLimit(50, { type: "session.resume", data: { sessionLimits: null } }), null);
  assert.equal(observeLimit(50, { type: "session.session_limits_changed", data: { sessionLimits: { maxAiCredits: 80 } } }), 80);
  assert.equal(observeLimit(50, { type: "session.session_limits_changed", data: { sessionLimits: null } }), null);
});

test("observeLimit skips sub-agents, replay checkpoints and other events", () => {
  assert.equal(observeLimit(50, { ...start({}), agentId: "a" }), 50);
  assert.equal(observeLimit(50, { ...start({}), checkpoint: true }), 50);
  assert.equal(observeLimit(50, { type: "session.idle", data: {} }), 50);
});

test("isLimitReached: only the info of a reached limit, not the reports of what is used", () => {
  assert.equal(isLimitReached("Session limit reached. Increase or unset the session limit to continue."), true);
  assert.equal(isLimitReached("Session limits: 15/30 AI credits used."), false);
  assert.equal(isLimitReached("Session limits: 28/30 AI credits used. If this session continues, the next model call is final; tools will be disabled."), false);
  assert.equal(isLimitReached(undefined), false);
});

test("limitNotice is known again by isLimitNotice", () => {
  const line = limitNotice("Session limits: 15/30 AI credits used.");
  assert.equal(line, "Info: Session limits: 15/30 AI credits used.");
  assert.equal(isLimitNotice(line), true);
  assert.equal(isLimitNotice("Session limits are set in the header."), false);
  assert.equal(isLimitNotice(undefined), false);
});

test("limitPatch, isLimitError, limitLine", () => {
  assert.deepEqual(limitPatch(50), { execution: { limits: { maxAiCredits: 50 } } });
  assert.deepEqual(limitPatch(null), { execution: { limits: null } });
  assert.equal(isLimitError(new Error("Request session.history.compact failed with message: Session limit reached. Increase or unset the session limit to continue.")), true);
  assert.equal(isLimitError(new Error("Nothing to compact")), false);
  assert.equal(limitLine(30), "Credit limit reached (30 AI credits).");
  assert.equal(limitLine(null), "Credit limit reached.");
});
