// Tests for backend/history-cut.mjs on the SDK fixtures (test/fixtures/sdk/events). A fixture is a live event
// stream; the stored list readPersistedEvents returns is derived from it as section 8 of the design says: without
// the ephemeral events, without the system.message that is live-only (one is stored only while the history holds
// none), and without what a truncate (session.snapshot_rewind) removed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { NOT_FOUND, completeSnapshot, countFrom, cutAt, cutIndex, isUserMessage } from "../backend/history-cut.mjs";
import { keepAliveText } from "../cache-keeper.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "sdk", "events");
const load = (name) =>
  fs.readFileSync(path.join(dir, `${name}.jsonl`), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

/** The stored events of a live fixture (see the header). */
function stored(events) {
  const out = [];
  for (const e of events) {
    if (e.type === "session.snapshot_rewind") {
      const at = out.findIndex((x) => x.id === e.data.upToEventId);
      if (at >= 0) out.length = at;
      continue;
    }
    if (e.ephemeral) continue;
    if (e.type === "system.message" && out.some((x) => x.type === "system.message")) continue;
    out.push(e);
  }
  return out;
}
/** The ids a probe cut at, from the "Forked … before event <id>." lines the runtime stored. */
const forkCuts = (events) => events.flatMap((e) => (e.type === "session.info" && e.data.infoType === "fork" ? [/before event ([0-9a-f-]{36})/.exec(e.data.message)?.[1] ?? null] : []));
const typeOf = (events, id) => events.find((e) => e.id === id)?.type;
const ev = (type, data = {}, extra = {}) => ({ type, data, id: randomUUID(), timestamp: "2026-12-03T00:00:00.000Z", parentId: null, ...extra });

describe("compaction-history: the cuts the probe made, with tools and a compaction", () => {
  const live = load("compaction-history");
  const events = stored(live);
  const cuts = forkCuts(live);

  test("the probe's cuts: before BRAVO, before its reply, after its reply; then before BRAVO and DELTA after the compaction", () => {
    // forks without a cut position (full copies) are null
    assert.deepEqual(cuts.filter(Boolean).length, 5);
    const [, beforeUser, , beforeReply, , afterReply, , afterCompaction, beforeDelta] = cuts;
    assert.equal(cutAt(events, { ordinal: 2, text: "BRAVO-2", where: "beforeUser" }).eventId, beforeUser);
    assert.equal(cutAt(events, { ordinal: 2, text: "BRAVO-2", where: "beforeReply" }).eventId, beforeReply);
    assert.equal(cutAt(events, { ordinal: 2, text: "BRAVO-2", where: "afterReply" }).eventId, afterReply);
    assert.equal(cutAt(events, { ordinal: 2, text: "BRAVO-2", where: "beforeUser" }).eventId, afterCompaction);
    assert.equal(cutAt(events, { ordinal: 4, text: "DELTA-4", where: "beforeUser" }).eventId, beforeDelta);
  });

  test("before the reply names the stored system.message after the first message, the turn start after a later one", () => {
    assert.equal(typeOf(events, cutAt(events, { ordinal: 1, text: "ALPHA-1", where: "beforeReply" }).eventId), "system.message");
    assert.equal(typeOf(events, cutAt(events, { ordinal: 2, text: "BRAVO-2", where: "beforeReply" }).eventId), "assistant.turn_start");
  });

  test("counts and prefill: a cut before BRAVO removes three messages, the tools and the compaction", () => {
    const cut = cutAt(events, { ordinal: 2, text: "BRAVO-2", where: "beforeUser" });
    assert.equal(cut.removedUserMessages, 3);
    const idx = events.findIndex((e) => e.id === cut.eventId);
    assert.equal(cut.removedEvents, events.length - idx);
    const removed = events.slice(idx).map((e) => e.type);
    for (const type of ["tool.execution_start", "tool.execution_complete", "session.compaction_complete"]) assert.ok(removed.includes(type), type);
    assert.match(cut.prefill, /^Run this exact shell command: node --version\./);
    // after the reply keeps BRAVO's tool call and removes from CHARLIE on
    const after = cutAt(events, { ordinal: 2, text: "BRAVO-2", where: "afterReply" });
    assert.equal(after.removedUserMessages, 2);
    assert.equal(after.prefill, "");
    assert.ok(!events.slice(events.findIndex((e) => e.id === after.eventId)).some((e) => e.type === "tool.execution_start"));
  });

  test("a cut after the compaction keeps it", () => {
    const cut = cutAt(events, { ordinal: 4, text: "DELTA-4", where: "beforeUser" });
    assert.equal(cut.removedUserMessages, 1);
    assert.ok(!events.slice(events.findIndex((e) => e.id === cut.eventId)).some((e) => e.type === "session.compaction_complete"));
  });

  test("the end of the list: after the last reply there is nothing to cut (eventId null)", () => {
    assert.deepEqual(cutAt(events, { ordinal: 4, text: "DELTA-4", where: "afterReply" }), { eventId: null, removedUserMessages: 0, removedEvents: 0, prefill: "" });
    // the last message without a reply yet: before its reply is the end too
    const unanswered = [...events, ev("user.message", { content: "one more" })];
    assert.deepEqual(cutAt(unanswered, { ordinal: 5, text: "one more", where: "beforeReply" }), { eventId: null, removedUserMessages: 0, removedEvents: 0, prefill: "" });
    assert.equal(cutAt(unanswered, { ordinal: 5, text: "one more", where: "afterReply" }).eventId, null);
  });

  test("the cut indexes and counts of the ACP path (no sub-agent and no injected message in this session)", () => {
    // [index, removed user messages] per target, as history.mjs's cutIndex and countFrom gave them until task 3.33
    const expected = {
      beforeUser: [[5, 4], [11, 3], [23, 2], [37, 1], [11, 3]],
      beforeReply: [[6, 3], [12, 2], [24, 1], [38, 0], [12, 2]],
      afterReply: [[11, 3], [23, 2], [37, 1], [45, 0], [23, 2]],
    };
    for (const [where, rows] of Object.entries(expected)) {
      for (const [i, [ordinal, text]] of [[1, "ALPHA-1"], [2, "BRAVO-2"], [3, "CHARLIE-3"], [4, "DELTA-4"], [2, ""]].entries()) {
        const idx = cutIndex(events, { ordinal, text, where });
        assert.deepEqual([idx, countFrom(events, idx)], rows[i], `${where} ${ordinal}`);
      }
    }
  });
});

describe("history: three turns, a fork and a truncate", () => {
  const live = load("history");

  test("the fork's cut position, on the list as it was then", () => {
    const forkAt = live.findIndex((e) => e.type === "session.info" && e.data.infoType === "fork");
    const before = stored(live.slice(0, forkAt));
    assert.equal(cutAt(before, { ordinal: 2, text: "BRAVO-2", where: "beforeUser" }).eventId, forkCuts(live)[0]);
  });

  test("after the truncate the second message is the third turn's", () => {
    const events = stored(live);
    assert.equal(events.filter(isUserMessage).length, 2);
    assert.throws(() => cutAt(events, { ordinal: 2, text: "BRAVO-2", where: "beforeUser" }), (e) => e.message === NOT_FOUND && e.code === "ECUTNOTFOUND");
    const cut = cutAt(events, { ordinal: 2, text: "List every code word", where: "beforeUser" });
    assert.equal(typeOf(events, cut.eventId), "user.message");
    assert.equal(cut.removedUserMessages, 1);
    assert.equal(cut.prefill, "List every code word I asked you to remember so far, comma separated, nothing else. Do not use any tools.");
    // the indexes of the ACP path (history.mjs's cutIndex until task 3.33)
    const expected = { beforeUser: [5, 11], beforeReply: [6, 12], afterReply: [11, 16] };
    for (const [where, indexes] of Object.entries(expected)) {
      for (const [i, ordinal] of [1, 2].entries()) {
        assert.equal(cutIndex(events, { ordinal, text: "", where }), indexes[i], `${where} ${ordinal}`);
      }
    }
  });
});

describe("sub-agent events are skipped (a fix of the ACP path's rule, section 7)", () => {
  test("subagents: the task's prompt is no user message, and the reply ends at the end of the turn", () => {
    const events = stored(load("subagents"));
    const sub = events.filter((e) => e.type === "user.message" && e.agentId);
    assert.equal(sub.length, 1, "the fixture stores the sub-agent's prompt");
    assert.equal(events.filter(isUserMessage).length, 1);
    const target = { ordinal: 1, text: "Delegate this", where: "afterReply" };
    // the ACP path cut inside the turn, at the sub-agent's prompt, and counted two messages
    assert.equal(cutAt(events, target).eventId, null);
    assert.equal(countFrom(events, 0), 1);
  });

  test("subagents-failed: two sub-agent prompts do not shift the ordinals", () => {
    const events = stored(load("subagents-failed"));
    assert.equal(events.filter((e) => e.type === "user.message").length, 3);
    assert.equal(events.filter(isUserMessage).length, 1);
    // the bubble's ordinal 2 does not exist; the ACP path took the first sub-agent's prompt for it
    assert.throws(() => cutIndex(events, { ordinal: 2, text: "", where: "beforeUser" }), new RegExp(NOT_FOUND));
  });
});

describe("slash commands, injected messages, keep-alives, bookkeeping (hand-written events: no fixture has a skill)", () => {
  // a slash command's skill.invoked is stored right before its user.message (design section 4.3)
  const session = () => [
    ev("session.start", { sessionId: "s" }), // 0
    ev("user.message", { content: "first question" }), // 1
    ev("assistant.message", { content: "Answer one." }), // 2
    ev("skill.invoked", { name: "probe-greet", path: "skills/probe-greet/SKILL.md", content: "Greet.", trigger: "user-invoked" }), // 3
    ev("user.message", { content: "/probe-greet hello there" }), // 4
    ev("user.message", { content: "hidden skill text", source: "skill-probe-greet" }), // 5 injected
    ev("assistant.turn_start"), // 6
    ev("skill.invoked", { name: "other", path: "p", content: "c", trigger: "agent-invoked" }), // 7 inside the turn
    ev("assistant.message", { content: "Hello!" }), // 8
    ev("user.message", { content: "keep going", isAutopilotContinuation: true }), // 9 injected
    ev("assistant.message", { content: "Done." }), // 10
    ev("session.tool_baseline", {}), // 11 bookkeeping, stored
    ev("user.message", { content: keepAliveText() }), // 12 keep-alive
    ev("assistant.message", { content: "." }), // 13
    ev("session.usage_record", {}), // 14
    ev("user.message", { content: '[from tester]\n[folder "C:/a b"]\nPlease review' }), // 15
    ev("assistant.message", { content: "Reviewed." }), // 16
  ];

  test("only the user's own messages count", () => {
    const events = session();
    assert.deepEqual(events.flatMap((e, i) => (isUserMessage(e) ? [i] : [])), [1, 4, 15]);
    assert.equal(countFrom(events, 0), 3);
  });

  test("a cut before a command's message removes its skill.invoked too; the prefill is the message", () => {
    const events = session();
    const cut = cutAt(events, { ordinal: 2, text: "probe-greet", where: "beforeUser" });
    assert.equal(cut.eventId, events[3].id);
    assert.equal(cut.prefill, "/probe-greet hello there");
    assert.equal(cut.removedUserMessages, 2);
    // the reply before it ends before the skill as well: the kept history does not end with an orphan skill.invoked
    assert.equal(cutAt(events, { ordinal: 1, text: "first", where: "afterReply" }).eventId, events[3].id);
  });

  test("a skill the agent invoked is not a command's: it stays with its turn", () => {
    const events = [ev("session.start"), ev("user.message", { content: "a" }), ev("skill.invoked", { name: "x", path: "p", content: "c", trigger: "agent-invoked" }), ev("user.message", { content: "b" })];
    assert.equal(cutIndex(events, { ordinal: 2, text: "b", where: "beforeUser" }), 3);
    const loaded = [ev("session.start"), ev("user.message", { content: "a" }), ev("skill.invoked", { name: "x", path: "p", content: "c", trigger: "context-load" }), ev("user.message", { content: "b" })];
    assert.equal(cutIndex(loaded, { ordinal: 2, text: "b", where: "beforeUser" }), 3);
    // two skills in front of one message both go
    const two = [ev("session.start"), ev("user.message", { content: "a" }), ev("skill.invoked", { name: "x", path: "p", content: "c", trigger: "user-invoked" }), ev("skill.invoked", { name: "y", path: "p", content: "c", trigger: "user-invoked" }), ev("user.message", { content: "/x" })];
    assert.equal(cutIndex(two, { ordinal: 2, text: "/x", where: "beforeUser" }), 2);
    // a skill without a trigger is taken for a command's
    const bare = [ev("session.start"), ev("user.message", { content: "a" }), ev("skill.invoked", { name: "x", path: "p", content: "c" }), ev("user.message", { content: "/x" })];
    assert.equal(cutIndex(bare, { ordinal: 2, text: "/x", where: "beforeUser" }), 2);
    // a sub-agent's skill is part of its task, whatever its trigger
    const owned = [ev("session.start"), ev("user.message", { content: "a" }), ev("skill.invoked", { name: "x", path: "p", content: "c" }, { agentId: "sub" }), ev("user.message", { content: "b" })];
    assert.equal(cutIndex(owned, { ordinal: 2, text: "b", where: "beforeUser" }), 3);
  });

  test("an injected message neither counts nor ends the reply; a keep-alive ends it, as on the ACP path", () => {
    const events = session();
    assert.equal(cutIndex(events, { ordinal: 2, text: "probe-greet", where: "afterReply" }), 12);
    const cut = cutAt(events, { ordinal: 2, text: "probe-greet", where: "afterReply" });
    assert.equal(cut.eventId, events[12].id);
    assert.equal(cut.removedUserMessages, 1);
    assert.equal(cut.removedEvents, 5, "bookkeeping events count as events");
    // the ACP path counted the injected messages as the user's, and stopped at the first of them (5 for both)
    assert.equal(cutIndex(events, { ordinal: 3, text: "", where: "beforeUser" }), 15);
  });

  test("the prefill drops the relay's folder line and keeps [from …]", () => {
    assert.equal(cutAt(session(), { ordinal: 3, text: "Please review", where: "beforeUser" }).prefill, "[from tester]\nPlease review");
  });

  test("a sub-agent's prompt without a source is skipped by its agentId alone", () => {
    const events = [ev("session.start"), ev("user.message", { content: "root ask" }), ev("user.message", { content: "sub ask" }, { agentId: "a1" }), ev("assistant.message", { content: "x" })];
    assert.equal(countFrom(events, 0), 1);
    assert.throws(() => cutIndex(events, { ordinal: 2, text: "", where: "beforeUser" }), new RegExp(NOT_FOUND));
    assert.equal(cutAt(events, { ordinal: 1, text: "root", where: "afterReply" }).eventId, null);
  });

  test("a text target matches with its whitespace folded", () => {
    const events = [ev("session.start"), ev("user.message", { content: "one  two\nthree" }), ev("user.message", { content: "other" })];
    assert.equal(cutIndex(events, { ordinal: 2, text: "one two   three", where: "beforeUser" }), 1);
    assert.equal(cutIndex(events, { ordinal: 1, text: "  two\n\tthree ", where: "beforeUser" }), 1);
  });

  test("the bubble's text matches a message with the relay's [from …] and folder lines, also at a wrong ordinal", () => {
    // the window's bubble shows the message without the relay's lines; when the message at the ordinal does not
    // match, the only message that does is taken (the case history.test had for the ACP path's cutIndex)
    const relayed = '[from tester]\n[folder "/a b"]\nhello';
    const events = [ev("session.start"), ev("user.message", { content: "first" }), ev("assistant.message", { content: "a" }), ev("user.message", { content: relayed }), ev("assistant.message", { content: "b" })];
    assert.equal(cutIndex(events, { ordinal: 2, text: "hello", where: "beforeUser" }), 3);
    assert.equal(cutIndex(events, { ordinal: 7, text: "hello", where: "beforeUser" }), 3, "an ordinal past the end");
    assert.equal(cutIndex(events, { ordinal: 1, text: "hello", where: "beforeUser" }), 3, "the ordinal's message does not match");
    const twice = [...events, ev("user.message", { content: relayed })];
    assert.throws(() => cutIndex(twice, { ordinal: 7, text: "hello", where: "beforeUser" }), new RegExp(NOT_FOUND), "two matches: none is guessed");
  });
});

describe("the ACP path's guards", () => {
  test("a list that does not start with session.start is refused", () => {
    const events = [ev("user.message", { content: "hi" }), ev("assistant.message", { content: "x" })];
    assert.throws(() => cutAt(events, { ordinal: 1, text: "hi", where: "beforeUser" }), /^Error: Unrecognized session history format \(no session\.start\)$/);
    assert.throws(() => cutAt([ev("session.resume"), ...events], { ordinal: 1, text: "hi", where: "afterReply" }), /no session\.start/);
  });

  test("a cut never names the session's start", () => {
    // with session.start first, the first message (and a command's skill before it) is at index 1 or later; the
    // start-of-session guard of the ACP path's truncate stays in cutAt as the last line, unreachable after the check
    // above
    const events = [ev("session.start"), ev("user.message", { content: "hi" })];
    assert.equal(cutAt(events, { ordinal: 1, text: "hi", where: "beforeUser" }).eventId, events[1].id);
    const skillFirst = [ev("session.start"), ev("skill.invoked", { name: "x", path: "p", content: "c", trigger: "user-invoked" }), ev("user.message", { content: "/x" })];
    assert.equal(cutAt(skillFirst, { ordinal: 1, text: "/x", where: "beforeUser" }).eventId, skillFirst[1].id);
  });
});

describe("completeSnapshot: the pages of readPersistedEvents (EventsReadResult, hand-written)", () => {
  const page = (events, over = {}) => ({ events, cursor: "c", hasMore: false, cursorStatus: "ok", ...over });

  test("joins the pages in order", () => {
    const a = [ev("session.start"), ev("user.message", { content: "hi" })];
    const b = [ev("assistant.message", { content: "x" })];
    assert.deepEqual(completeSnapshot([page(a, { hasMore: true }), page(b)]), [...a, ...b]);
    assert.deepEqual(completeSnapshot([page([])]), []);
  });

  test("a snapshot that is not complete cannot be cut", () => {
    const a = [ev("session.start"), ev("user.message", { content: "hi" })];
    assert.throws(() => completeSnapshot([page(a, { hasMore: true })]), /not read to its end/);
    assert.throws(() => completeSnapshot([page(a, { hasMore: undefined })]), /not read to its end/);
    assert.throws(() => completeSnapshot([page(a, { hasMore: true }), page([], { cursorStatus: "expired" })]), /cursor expired/);
    assert.throws(() => completeSnapshot([page(a, { cursorStatus: undefined })]), /cursor missing/);
    assert.throws(() => completeSnapshot([page(undefined)]), /a page without events/);
    assert.throws(() => completeSnapshot([page(a), page([])]), /a page after the last one/);
    assert.throws(() => completeSnapshot([]), /no page/);
    assert.throws(() => completeSnapshot(undefined), /no page/);
  });
});

describe("targets that do not fit", () => {
  const events = stored(load("compaction-history"));

  test("a message that is not there, an ambiguous text, an ordinal out of range: today's error", () => {
    for (const target of [
      { ordinal: 1, text: "never said this", where: "beforeUser" },
      { ordinal: 9, text: "Remember the code word", where: "beforeUser" },
      { ordinal: 9, text: "", where: "afterReply" },
      { ordinal: undefined, text: undefined, where: "beforeUser" },
    ]) {
      assert.throws(() => cutAt(events, target), (e) => e.message === NOT_FOUND, JSON.stringify(target));
    }
  });

  test("the ordinal wins when its text matches; else the one message with the text", () => {
    assert.equal(cutIndex(events, { ordinal: 1, text: "CHARLIE-3", where: "beforeUser" }), cutIndex(events, { ordinal: 3, text: "", where: "beforeUser" }));
  });

  test("an unknown position, no list, an event without an id", () => {
    assert.throws(() => cutAt(events, { ordinal: 1, text: "", where: "sideways" }), /Unknown cut position/);
    assert.throws(() => cutAt(events, undefined), /Unknown cut position/);
    assert.throws(() => cutAt(undefined, { ordinal: 1, text: "", where: "beforeUser" }), new RegExp(NOT_FOUND));
    const noId = [ev("session.start"), ev("user.message", { content: "hi" }), { type: "assistant.message", data: {} }];
    assert.throws(() => cutAt(noId, { ordinal: 1, text: "hi", where: "beforeReply" }), /without an id/);
  });
});
