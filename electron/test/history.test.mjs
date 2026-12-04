// Tests for electron/history.mjs on fixture session dirs in a temp COPILOT_HOME.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { dirLinkKinds, linkDirSync } from "./fixtures/links.mjs";
import {
  countUserMessages,
  messageTimes,
  readEvents,
  sessionCreatedAt,
  sessionDir,
  sessionStateDir,
} from "../history.mjs";
import { keepAliveText } from "../cache-keeper.mjs";

let home;
let prevHome;

beforeEach(() => {
  prevHome = process.env.COPILOT_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "history-test-"));
  process.env.COPILOT_HOME = home;
  fs.mkdirSync(path.join(home, "session-state"));
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.COPILOT_HOME;
  else process.env.COPILOT_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const ev = (type, data = {}) => ({ type, data, id: randomUUID(), timestamp: "2026-11-02T16:00:00.000Z", parentId: null });

/** Fixture events (the comments give their indexes). */
function fixtureEvents(id) {
  return [
    ev("session.start", { sessionId: id, context: { cwd: "/start/cwd" } }), // 0
    ev("user.message", { content: "Hello world, please list files" }), // 1  turn 1
    ev("assistant.turn_start"), // 2
    ev("assistant.message", { content: "Sure." }), // 3
    ev("tool.execution_start", { toolName: "bash" }), // 4
    ev("tool.execution_complete", { success: true }), // 5
    ev("assistant.turn_end"), // 6
    ev("session.shutdown"), // 7
    ev("session.resume"), // 8
    ev("user.message", { content: "[from tester]\nPlease review   the\n  patch" }), // 9  turn 2 (relay)
    ev("assistant.turn_start"), // 10
    ev("assistant.message", { content: "Reviewed." }), // 11
    ev("assistant.turn_end"), // 12
    ev("user.message", { content: "Last question about things" }), // 13 turn 3
    ev("assistant.turn_start"), // 14
    ev("assistant.message", { content: "Answer." }), // 15
    ev("assistant.turn_end"), // 16
  ];
}

const WORKSPACE = (id, name = "'Reply with just: ok'") =>
  [
    `id: ${id}`,
    "cwd: /some/dir",
    "git_root: /some",
    "repository: owner/repo",
    "branch: main",
    `name: ${name}`,
    "user_named: false",
    "summary_count: 0",
    "fork_count: 0",
    "created_at: 2026-11-02T16:01:01.652Z",
    "updated_at: 2026-11-02T18:02:59.487Z",
    "",
  ].join("\n");

/** Write a session dir; one line uses odd spacing so byte-preservation is observable. */
function makeSession({ id = randomUUID(), name, events } = {}) {
  const dir = path.join(home, "session-state", id);
  fs.mkdirSync(dir);
  const list = events ?? fixtureEvents(id);
  const lines = list.map((e, i) => (i === 3 ? `{ "type" : "assistant.message",  "data": {"content":"Sure."} }` : JSON.stringify(e)));
  fs.writeFileSync(path.join(dir, "events.jsonl"), lines.join("\n") + "\n", { mode: 0o600 });
  fs.writeFileSync(path.join(dir, "workspace.yaml"), WORKSPACE(id, name), { mode: 0o600 });
  for (const sub of ["checkpoints", "files", "research", "rewind-file-snapshots"]) {
    fs.mkdirSync(path.join(dir, sub));
    fs.writeFileSync(path.join(dir, sub, "note.txt"), `${sub} content`);
  }
  return { id, dir, lines };
}

describe("paths", () => {
  test("sessionStateDir follows COPILOT_HOME at call time", () => {
    assert.equal(sessionStateDir(), path.join(home, "session-state"));
  });

  test("sessionDir returns the real dir for a valid id", () => {
    const { id, dir } = makeSession();
    assert.equal(sessionDir(id), fs.realpathSync(dir));
  });

  test("sessionDir rejects an invalid id", () => {
    assert.throws(() => sessionDir("../etc"), /Invalid session id/);
    assert.throws(() => sessionDir("not-a-uuid"), /Invalid session id/);
  });

  test("sessionDir rejects a missing dir", () => {
    assert.throws(() => sessionDir(randomUUID()), /Session not found/);
  });

  // a folder link: a symbolic link, and on Windows a junction (anyone can make one), see fixtures/links.mjs
  for (const kind of dirLinkKinds()) test(`sessionDir rejects a linked session dir (${kind})`, () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "history-outside-"));
    try {
      const id = randomUUID();
      linkDirSync(outside, path.join(home, "session-state", id), kind);
      assert.throws(() => sessionDir(id), /not a directory/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("sessionDir rejects a plain file", () => {
    const id = randomUUID();
    fs.writeFileSync(path.join(home, "session-state", id), "x");
    assert.throws(() => sessionDir(id), /not a directory/);
  });
});

describe("readEvents", () => {
  test("parses events and keeps raw lines", () => {
    const { dir, lines } = makeSession();
    const r = readEvents(dir);
    assert.equal(r.events.length, 17);
    assert.deepEqual(r.lines, lines);
    assert.equal(r.events[3].type, "assistant.message");
  });

  test("rejects a non-JSON line", () => {
    const { dir } = makeSession();
    fs.appendFileSync(path.join(dir, "events.jsonl"), "not json\n");
    assert.throws(() => readEvents(dir), /Unrecognized session history format/);
  });

  test("rejects a line without a string type", () => {
    const { dir } = makeSession();
    fs.appendFileSync(path.join(dir, "events.jsonl"), '{"data":{}}\n');
    assert.throws(() => readEvents(dir), /Unrecognized session history format/);
  });

  test("rejects a file not starting with session.start", () => {
    const id = randomUUID();
    const { dir } = makeSession({ id, events: fixtureEvents(id).slice(1) });
    assert.throws(() => readEvents(dir), /Unrecognized session history format/);
  });
});

describe("countUserMessages", () => {
  test("counts user.message events", () => {
    const id = randomUUID();
    makeSession({
      id,
      events: [
        ev("session.start", { sessionId: id }),
        ev("user.message", { content: "one" }),
        ev("assistant.message", { content: "reply" }),
        ev("assistant.turn_end"), // index 3 is rewritten by makeSession, so it must not be a user message
        ev("user.message", { content: "two" }),
        ev("assistant.message", { content: "reply" }),
      ],
    });
    assert.equal(countUserMessages(id), 2);
  });

  test("is 0 without events.jsonl", () => {
    const id = randomUUID();
    const dir = path.join(home, "session-state", id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "workspace.yaml"), WORKSPACE(id), { mode: 0o600 });
    assert.equal(countUserMessages(id), 0);
  });
});

describe("messageTimes", () => {
  const writeEvents = (id, lines) => {
    const dir = path.join(home, "session-state", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "events.jsonl"), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  };
  const T = (s) => Date.parse(s);

  test("messageTimes: user times in order, agent times by messageId", async () => {
    const id = randomUUID();
    writeEvents(id, [
      { type: "session.start", data: {}, timestamp: "2026-11-21T19:00:00.000Z" },
      { type: "user.message", data: { content: "a" }, timestamp: "2026-11-21T19:22:58.000Z" },
      { type: "assistant.message", data: { messageId: "m1", content: "x" }, timestamp: "2026-11-21T19:23:05.000Z" },
      { type: "tool.execution_start", data: { note: 'mentions "user.message"' }, timestamp: "2026-11-21T19:23:06.000Z" },
      { type: "user.message", data: { content: "b" }, timestamp: "not a date" },
      { type: "assistant.message", data: { content: "no id" }, timestamp: "2026-11-21T19:24:00.000Z" },
      { type: "assistant.message", data: { messageId: "m1", content: "again" }, timestamp: "2026-11-21T19:30:00.000Z" },
      { type: "assistant.message", data: { messageId: "m2", content: "y" }, timestamp: "2026-11-22T08:05:00.000Z" },
    ]);
    assert.deepEqual(await messageTimes(id), {
      users: [T("2026-11-21T19:22:58.000Z"), null],
      agents: { m1: T("2026-11-21T19:23:05.000Z"), m2: T("2026-11-22T08:05:00.000Z") },
    });
  });

  test("messageTimes: no history, a broken line, an invalid id: fewer or no times, never a throw", async () => {
    const empty = { users: [], agents: {} };
    assert.deepEqual(await messageTimes(randomUUID()), empty);
    assert.deepEqual(await messageTimes("../outside"), empty);
    const id = randomUUID();
    writeEvents(id, [
      { type: "session.start", data: {}, timestamp: "2026-11-21T19:00:00.000Z" },
      '{"type":"user.message","data":{"content":"cut off',
      { type: "user.message", data: { content: "b" }, timestamp: "2026-11-21T19:22:58.000Z" },
    ]);
    assert.deepEqual(await messageTimes(id), { users: [T("2026-11-21T19:22:58.000Z")], agents: {} });
  });
});

describe("sessionCreatedAt", () => {
  const withYaml = (text) => {
    const id = randomUUID();
    const dir = path.join(home, "session-state", id);
    fs.mkdirSync(dir);
    if (text !== null) fs.writeFileSync(path.join(dir, "workspace.yaml"), text);
    return id;
  };

  test("reads created_at as an ISO string", () => {
    const id = withYaml("id: x\ncreated_at: 2026-11-02T19:39:49.716Z\nupdated_at: 2026-11-03T00:00:00.000Z\n");
    assert.equal(sessionCreatedAt(id), "2026-11-02T19:39:49.716Z");
  });

  test("null for a missing key, a value that is no date, a missing file and an unknown or invalid id", () => {
    assert.equal(sessionCreatedAt(withYaml("id: x\nname: n\n")), null);
    assert.equal(sessionCreatedAt(withYaml("created_at: yesterday-ish\n")), null);
    assert.equal(sessionCreatedAt(withYaml(null)), null);
    assert.equal(sessionCreatedAt(randomUUID()), null);
    assert.equal(sessionCreatedAt("../x"), null);
  });
});

describe("keep-alive pings", () => {
  const pingEvents = (id) => [
    ev("session.start", { sessionId: id, context: { cwd: "/start/cwd" } }), // 0
    { ...ev("user.message", { content: "a" }), timestamp: "2026-11-02T16:00:01.000Z" }, // 1
    ev("assistant.message", { content: "A." }), // 2
    { ...ev("user.message", { content: keepAliveText() }), timestamp: "2026-11-02T16:00:02.000Z" }, // 3
    ev("assistant.message", { content: "." }), // 4
    { ...ev("user.message", { content: "b" }), timestamp: "2026-11-02T16:00:03.000Z" }, // 5
    ev("assistant.message", { content: "B." }), // 6
  ];

  test("pings are not user messages", async () => {
    const { id } = makeSession({ events: pingEvents(randomUUID()) });
    assert.equal(countUserMessages(id), 2);
    const times = await messageTimes(id);
    assert.equal(times.users.length, 2);
    assert.deepEqual(times.users, [Date.parse("2026-11-02T16:00:01.000Z"), Date.parse("2026-11-02T16:00:03.000Z")]);
  });
});
