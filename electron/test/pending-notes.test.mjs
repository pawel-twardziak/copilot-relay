// The notices a prompt takes along (pendingNotes in renderer/app.js) when the prompt never goes out: runPrompt and
// returnNotes are taken from app.js's text (the window does not load without Electron) and run on a bare view with the
// real chain. The Stop while the reply fallback's note is asked has a UI check (fallback-stop-notes).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "renderer");
const appJs = readFileSync(path.join(RENDERER, "app.js"), "utf8").replace(/\r\n/g, "\n");
const MessageQueue = createRequire(import.meta.url)("../renderer/message-queue.js");

/** A method of SessionView, from its name to the next line that is a lone "  }". */
function method(start) {
  const at = appJs.indexOf(`\n  ${start}`);
  assert.notEqual(at, -1, `not found: ${start}`);
  return appJs.slice(at + 1, appJs.indexOf("\n  }\n", at) + 4);
}

/** A view with those methods. `answer(n, outcome)` answers its n-th prompt; `sent` is what went to main. */
function view(pendingNotes) {
  const answers = [];
  const sent = [];
  const api = { prompt: (_id, text) => (sent.push(text), new Promise((resolve, reject) => answers.push({ resolve, reject }))), userMessages: async () => 0 };
  const SlashCommands = { isCommandPrompt: (text) => text.startsWith("/") };
  const methods = new Function("api", "MessageQueue", "SlashCommands", `return { ${method("returnNotes(")},\n${method("async runPrompt(")} };`)(api, MessageQueue, SlashCommands);
  const quiet = () => {};
  const v = {
    ...methods, sessionId: "s", pendingNotes, notesTaken: 0, notesBack: [], chain: MessageQueue.createChain(), errors: [],
    flush: quiet, append: quiet, toBottom: quiet, panelToBottom: quiet, setBusy: quiet, system: quiet, steerNote: quiet, dropTurn: quiet,
    chainEnded: async () => {}, fallbackPrompt: () => ({ asksNote: false, meta: null }), error: (text) => v.errors.push(text),
  };
  const run = (text, options) => v.runPrompt(text, { _matchText: () => text }, "app", null, options);
  return { v, sent, run, answer: (n, outcome) => answers[n].resolve(outcome), fail: (n) => answers[n].reject(new Error("no")) };
}

test("a prompt that ends unread gives its notes back, in front of those that came meanwhile, and the next one takes them once", async () => {
  const { v, sent, run, answer } = view(["n1", "n2"]);
  const first = run("one");
  assert.deepEqual([sent, v.pendingNotes], [["n1\n\nn2\n\none"], []]);
  v.pendingNotes.push("n3");
  answer(0, "unread");
  await first;
  assert.deepEqual(v.pendingNotes, ["n1", "n2", "n3"]);
  const second = run("two");
  answer(1, "end_turn");
  await second;
  assert.equal(sent[1], "n1\n\nn2\n\nn3\n\ntwo");
  assert.deepEqual([v.pendingNotes, v.errors], [[], []]);
});

test("a prompt Copilot took keeps its notes, also a stopped one", async () => {
  for (const outcome of ["end_turn", "cancelled"]) {
    const { v, run, answer } = view(["n1"]);
    const turn = run("one");
    answer(0, outcome);
    await turn;
    assert.deepEqual(v.pendingNotes, [], outcome);
  }
});

test("a command that ends unread took no notes and returns none", async () => {
  const { v, sent, run, answer } = view(["n1"]);
  const turn = run("/context");
  await new Promise((r) => setImmediate(r)); // it reads the count of messages first
  answer(0, "unread");
  await turn;
  assert.deepEqual([sent, v.pendingNotes], [["/context"], ["n1"]]);
});

test("two prompts that end unread give their notes back in the order they came", async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { v, run, answer } = view(["n1"]);
    const turns = [run("one")];
    v.pendingNotes.push("n2", "n3");
    turns.push(run("two", { steer: true }));
    v.pendingNotes.push("n4");
    for (const n of order) {
      answer(n, "unread");
      await turns[n];
    }
    assert.deepEqual(v.pendingNotes, ["n1", "n2", "n3", "n4"], String(order));
  }
});
