// The app's own consumers of a session on the SDK path, run on what the backend gives them (tasks 3.26 to 3.28): a
// delegated child made as main's createChild makes it (A18), the reply fallback's tool list read from events.jsonl as
// the runtime writes it and its chain fed by the handle's updates (B8), and the changes tracker fed by the translated
// tool calls and by the permission cards (B8). Main's own wiring is read from its text in main-sdk-backend.test.mjs;
// here the backend runs on the fake SDK and the scripted runtime (sdk-backend-helper.mjs).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { childPrompt, findModelOption, resolveConfig, withDeadline } from "../delegation.mjs";
import { createChainState, decideForward, relayToolsAfterSet, relayToolsFor } from "../fallback.mjs";
import { isSessionId, readEvents, sessionDir } from "../history.mjs";
import { createRepoTracker } from "../repo-track.mjs";
import { created, fresh, record, scenarioFile, setup as setupWith, spyRpc, textOf } from "./sdk-backend-helper.mjs";

const select = (id, currentValue, values) => ({ id, name: id, type: "select", currentValue, options: values.map((v) => ({ value: v, name: v ? v.toUpperCase() : "Default" })) });
// Copilot's options as the scripted runtime keeps them (the model list and the agents are made from them); the agent
// "limited" may only read, "open" has no tools list (all tools)
const SCENARIO = scenarioFile(`{
  configOptions: ${JSON.stringify([
    select("mode", "interactive", ["interactive", "plan", "autopilot"]),
    select("model", "m-a", ["m-a", "m-b", "small"]),
    select("agent", "", ["", "limited", "open"]),
    select("allow_all", "off", ["off", "auto", "on"]),
  ])},
  agentTools: { limited: ["read"] },
  prompts: (text, n) => {
    const chunk = (t) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: "a" + n, content: { type: "text", text: t } } });
    // "edit <file>": an edit that asks first; "delete <file>": a patch that deletes it, without asking
    if (text.startsWith("edit ")) {
      const file = text.slice(5);
      const call = { toolCallId: "e" + n, title: "Editing " + file, kind: "edit", status: "pending", locations: [{ path: file }], content: [{ type: "diff", path: file, oldText: "a", newText: "b" }] };
      return [{ u: { sessionUpdate: "tool_call", ...call } }, { perm: call }, { u: { sessionUpdate: "tool_call_update", toolCallId: "e" + n, status: "completed" } }, chunk("Edited."), { end: "end_turn" }];
    }
    if (text.startsWith("delete ")) {
      const call = { toolCallId: "d" + n, title: "apply_patch", kind: "delete", status: "pending", locations: [{ path: text.slice(7) }] };
      return [{ u: { sessionUpdate: "tool_call", ...call } }, { u: { sessionUpdate: "tool_call_update", toolCallId: "d" + n, status: "completed" } }, chunk("Deleted."), { end: "end_turn" }];
    }
    // the session reports itself (the relay's tool, approved without a card by main's rule)
    if (text === "report") {
      const call = { toolCallId: "r" + n, title: "relay-report_result", kind: "other", status: "pending", rawInput: { text: "Done." } };
      return [{ u: { sessionUpdate: "tool_call", ...call } }, { u: { sessionUpdate: "tool_call_update", toolCallId: "r" + n, status: "completed" } }, chunk("Reported."), { end: "end_turn" }];
    }
    return [chunk("Answer to "), chunk(text + "."), { end: "end_turn" }];
  },
}`);

const setup = (t, o = {}) => setupWith(t, { scenario: SCENARIO, ...o });
const text = (t) => [{ type: "text", text: t }];
const cur = (options) => Object.fromEntries(options.map((o) => [o.id, o.currentValue]));
const BOTH = { report_result: true, send_message: true };

// ---- 3.26 delegated children (A18) ---------------------------------------------------------------------------------

test("a delegated child as createChild makes it: named at its create, the card's choices on Copilot's options, the relay's name, the task", async (t) => {
  const calls = [];
  const s = await setup(t, { wrap: { session: { rpc: spyRpc(calls) } } });
  const { handle: parent } = await created(t, s);
  await parent.setConfigOption("model", "m-b"); // the child inherits the parent's model when the card names none

  const deadline = Date.now() + 60_000;
  const child = await s.backend.createSession(s.params({ cwd: fresh("child"), name: "docs-9f8e7d", deadline, tier: "long_context", promptText: "You are a child." }));
  const rec = record(child);
  await child.start();
  const started = s.stored(child.sessionId).starts[0];
  assert.equal(started.options.name, "docs-9f8e7d", "named at its create");
  assert.deepEqual(started.options.inference, { contextTier: "long_context" });
  assert.deepEqual(started.instructions, ["You are a child."]);

  // the card's choices are checked against the SDK's options as main checks them
  assert.match(resolveConfig(child.configOptions, { agent: "nobody" }).error, /Unknown agent "nobody"\. Valid agents: "" \(default\), limited, open\./);
  assert.match(resolveConfig(child.configOptions, { model: "gpt-x" }).error, /Unknown model "gpt-x"\. Valid models: m-a, m-b, small\./);
  const config = resolveConfig(child.configOptions, { agent: "limited", inheritedModel: findModelOption(parent.configOptions)?.currentValue });
  assert.deepEqual(config, { sets: [{ configId: "model", value: "m-b" }, { configId: "agent", value: "limited" }] });
  for (const { configId, value } of config.sets) await withDeadline(child.setConfigOption(configId, value), deadline, "too slow");
  assert.deepEqual([cur(child.configOptions).model, cur(child.configOptions).agent], ["m-b", "limited"]);
  assert.deepEqual(calls.filter(([p]) => p === "agent.select").map(([, p]) => p), [{ name: "limited" }]);

  // the relay's final name (a suffix when the name was taken), then the task as the first prompt
  assert.equal(await child.rename("docs-9f8e7d-2"), "docs-9f8e7d-2");
  assert.equal(s.stored(child.sessionId).name, "docs-9f8e7d-2");
  assert.equal(await child.prompt(text(childPrompt({ parentName: "backend-a1b2c3", task: "Update the API reference", folder: parent.cwd }))), "end_turn");
  assert.match(textOf(rec.updates()), /Update the API reference\.$/);
  assert.deepEqual(rec.updates().filter((u) => u.sessionUpdate === "session_info_update").map((u) => u.title), ["docs-9f8e7d-2"]);
  // the parent is untouched
  assert.deepEqual([cur(parent.configOptions).model, cur(parent.configOptions).agent], ["m-b", ""]);
});

test("a child name longer than the SDK takes is cut at the create, as rename cuts it", async (t) => {
  const s = await setup(t);
  const long = `child-${"x".repeat(120)}`;
  const { handle } = await created(t, s, { name: long });
  assert.equal(s.stored(handle.sessionId).starts[0].options.name, long.slice(0, 100));
});

// ---- 3.27 the reply fallback (B8) ----------------------------------------------------------------------------------

test("the reply fallback reads the agent's relay tools from events.jsonl as the runtime writes it; a chain end then forwards", async (t) => {
  const s = await setup(t);
  // a folder named as a UUID: the double gives the session that id, as the real runtime gives every session a UUID
  const cwd = path.join(fresh(), randomUUID());
  mkdirSync(cwd);
  const { handle, rec } = await created(t, s, { cwd });
  assert.ok(isSessionId(handle.sessionId), handle.sessionId);
  const read = () => readEvents(sessionDir(handle.sessionId));
  const agentOf = () => handle.configOptions.find((o) => o.id === "agent")?.currentValue;
  assert.deepEqual(relayToolsFor({ agent: agentOf(), readEvents: read }), BOTH, "the default agent");
  // Copilot writes events.jsonl from the session's first turn on (design 4.6): an agent set before it is not in the
  // file until then (backlog 2026-12-04-sdk-turnless-deferred.md A1); here the session has had its turn
  await handle.prompt(text("hello"));

  // main's setConfigFollowing: the set, then agentSetAt for fallback:note's wait
  await handle.setConfigOption("agent", "limited");
  const agentSetAt = { value: "limited", at: Date.now() };
  assert.equal(agentOf(), "limited", "the option's value is the name subagent.selected carries");
  assert.deepEqual(await relayToolsAfterSet({ agent: agentOf(), readEvents: read, agentSetAt }), { report_result: false, send_message: false });

  // an owner turn of an unreported child: its reply stands in for report_result
  const chain = createChainState();
  handle.on("update", (u) => chain.update(u)); // main: entry.chain.update for every live update
  const parentKey = "cli:parent";
  const turn = async (prompt) => {
    chain.start({ seq: prompt, origin: { kind: "owner" }, reported: false });
    const n = chain.prompt();
    chain.stopped(await handle.prompt(text(prompt)), n);
    return decideForward({ snapshot: chain.snapshot(), tools: relayToolsFor({ agent: agentOf(), readEvents: read }), parentKey, reported: false });
  };
  assert.deepEqual(await turn("work"), { toKey: parentKey, kind: "report" });
  assert.equal(chain.snapshot().text, "Answer to work.");
  // a session that called the tool after all: no forward
  assert.equal(await turn("report"), null);
  assert.deepEqual(chain.snapshot().titles, ["relay-report_result"]);

  // an agent without a tools list has every tool; the default agent too
  await handle.setConfigOption("agent", "open");
  assert.deepEqual(await relayToolsAfterSet({ agent: "open", readEvents: read, agentSetAt: { value: "open", at: Date.now() } }), BOTH);
  assert.equal(await turn("more"), null);
  await handle.setConfigOption("agent", "");
  assert.deepEqual(relayToolsFor({ agent: agentOf(), readEvents: read }), BOTH);
  assert.equal(rec.of("exit").length, 0);
});

// ---- 3.28 the changes browser (B8) ---------------------------------------------------------------------------------

/** A changes tracker over a record store in memory and a repository at `root`, as sdk-events.test.mjs builds it. */
function tracker(root) {
  const touched = [];
  const records = new Map();
  const store = {
    repo: (s, r) => records.get(r) ?? null,
    addRepo: (s, record) => records.set(record.root, record),
    touch: (s, r, rel) => touched.push(rel),
    addLoose: (s, abs) => touched.push(`loose:${abs}`),
  };
  // where(dir): the repository and the folder's path in it, with a trailing "/" (repo-git.mjs)
  const prefixOf = (dir) => path.relative(root, dir).split(path.sep).filter(Boolean).map((p) => `${p}/`).join("");
  const git = { where: async (dir) => ({ root, prefix: prefixOf(dir) }), head: async () => "h1", status: async () => [] };
  return { touched, records, t: createRepoTracker({ store, git, allow: async () => true, nearestDir: async (abs) => path.dirname(abs) }) };
}

test("the changes tracker gets an edit's file from the translated tool call and from its permission card; a delete's from the patch", async (t) => {
  const s = await setup(t);
  const cwd = fresh("repo");
  const { handle } = await created(t, s, { cwd });
  const fromUpdates = tracker(cwd);
  const fromCards = tracker(cwd);
  const pending = [];
  // main: tracker.update for every live update, tracker.permission for every card it does not refuse
  handle.on("update", (u) => pending.push(fromUpdates.t.update(handle.sessionId, cwd, u)));
  handle.on("permission", (card) => {
    pending.push(fromCards.t.permission(handle.sessionId, cwd, card.toolCall));
    const allow = card.options.find((o) => o.kind === "allow_once");
    assert.ok(handle.answerPermission(card.reqId, allow.optionId));
  });

  const a = path.join(cwd, "src", "a.txt");
  assert.equal(await handle.prompt(text(`edit ${a}`)), "end_turn");
  const gone = path.join(cwd, "old.txt");
  assert.equal(await handle.prompt(text(`delete ${gone}`)), "end_turn");
  await Promise.all(pending);

  assert.deepEqual(fromCards.touched, ["src/a.txt"], "the card names the file before the edit runs");
  assert.deepEqual([...new Set(fromUpdates.touched)].sort(), ["old.txt", "src/a.txt"]);
  assert.deepEqual([...fromUpdates.records.keys()], [cwd], "one record: the session's repository");
  assert.equal(fromUpdates.records.get(cwd).base, "h1");
});
