// Tests for backend/sdk-commands.mjs: which typed text main runs as Copilot's command, and what the backend shows of a
// command's result (design section 4.3).
import assert from "node:assert/strict";
import { test } from "node:test";
import { commandCall, commandNames, compactedText, invokeOutcome, offeredCommands, refusedText, stripAnsi } from "../backend/sdk-commands.mjs";

const LIST = [
  { name: "compact", description: "Summarize" },
  { name: "usage", description: "Usage", aliases: ["cost", "/Quota"] },
  { name: "probe-greet", description: "Greets", input: { hint: "name" } },
  { name: "Mixed", description: "" },
  { description: "no name" },
  { name: "", description: "empty name" },
  null,
];

test("commandNames: every name and alias, lower-cased, to the command's own name; entries without a name are skipped", () => {
  const names = commandNames(LIST);
  assert.deepEqual([...names], [
    ["compact", "compact"],
    ["usage", "usage"],
    ["cost", "usage"],
    ["quota", "usage"],
    ["probe-greet", "probe-greet"],
    ["mixed", "Mixed"],
  ]);
  assert.equal(commandNames(undefined).size, 0);
  // the first command that names a key keeps it
  assert.equal(commandNames([{ name: "a" }, { name: "b", aliases: ["a"] }]).get("a"), "a");
});

test("commandCall: `/<name>` or `/<name> <input>` of the list, from the owner only", () => {
  const names = commandNames(LIST);
  assert.deepEqual(commandCall({ source: "app", text: "/compact", names }), { name: "compact", input: "" });
  assert.deepEqual(commandCall({ source: "human", text: "/probe-greet hello there", names }), { name: "probe-greet", input: "hello there" });
  assert.deepEqual(commandCall({ source: "app", text: "  /COST  \n", names }), { name: "usage", input: "" }, "an alias, any case, around spaces");
  assert.deepEqual(commandCall({ source: "app", text: "/probe-greet line one\nline two", names }), { name: "probe-greet", input: "line one\nline two" });
  assert.deepEqual(commandCall({ source: "app", text: "/mixed x", names }), { name: "Mixed", input: "x" });
  // a relay message, the keeper and an unknown source never run one (O3)
  for (const source of ["relay", "keeper", undefined]) assert.equal(commandCall({ source, text: "/compact", names }), null, String(source));
  // not a command of the list, or not a command at all: a prompt
  for (const text of ["/nope", "/ compact", "compact", "say /compact", "/compact/x", "//compact", "", "[from bob]\n/compact"]) {
    assert.equal(commandCall({ source: "app", text, names }), null, JSON.stringify(text));
  }
  // no list known (the read failed): every text is a prompt
  assert.equal(commandCall({ source: "app", text: "/compact", names: new Map() }), null);
  assert.equal(commandCall({ source: "app", text: "/compact", names: undefined }), null);
});

test("stripAnsi: colours, cursor moves, titles and two-byte escapes go, the text stays", () => {
  assert.equal(stripAnsi("\x1b[1;32mgreen\x1b[0m and \x1b[2Kplain"), "green and plain");
  assert.equal(stripAnsi("\x1b]0;title\x07a\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\b"), "alinkb");
  assert.equal(stripAnsi("\x1bMup"), "up");
  assert.equal(stripAnsi(undefined), "");
});

test("invokeOutcome: an agent-prompt is sent with the typed text as its displayPrompt and its mode; its notice is shown", () => {
  assert.deepEqual(invokeOutcome("probe-greet", { kind: "agent-prompt", prompt: "Greet hello warmly.", displayPrompt: "/probe-greet hello" }, "hello"), {
    send: { prompt: "Greet hello warmly.", displayPrompt: "/probe-greet hello" },
  });
  assert.deepEqual(invokeOutcome("plan-it", { kind: "agent-prompt", prompt: "P", displayPrompt: "/plan-it", mode: "plan", notice: "Switching to plan mode." }), {
    send: { prompt: "P", displayPrompt: "/plan-it", agentMode: "plan" },
    notice: "Switching to plan mode.",
    refresh: true,
  });
  // without a displayPrompt the typed text is stored, so the bubble, the replay and a cut see the same text
  assert.deepEqual(invokeOutcome("x", { kind: "agent-prompt", prompt: "P" }, "a b"), { send: { prompt: "P", displayPrompt: "/x a b" } });
  assert.deepEqual(invokeOutcome("x", { kind: "agent-prompt", prompt: "P", displayPrompt: " " }), { send: { prompt: "P", displayPrompt: "/x" } });
  assert.deepEqual(invokeOutcome("x", { kind: "agent-prompt", prompt: "" }), { notice: "/x: Copilot gave no prompt to send." });
});

test("invokeOutcome: text, a timeline entry and a completed message are shown as a chunk; nothing to show is a notice", () => {
  assert.deepEqual(invokeOutcome("usage", { kind: "text", text: "\x1b[1mTokens\x1b[0m: 12" }), { text: "Tokens: 12" });
  assert.deepEqual(invokeOutcome("usage", { kind: "text", text: "\x1b[0m" }), { notice: "/usage: done." });
  assert.deepEqual(invokeOutcome("e", { kind: "add-timeline-entry", entry: { type: "info", text: "Saved." }, prefillInput: "x" }), { text: "Saved." });
  assert.deepEqual(invokeOutcome("e", { kind: "add-timeline-entry", entry: {} }), { notice: "/e: done." });
  assert.deepEqual(invokeOutcome("model", { kind: "completed" }), { notice: "/model: done." });
  assert.deepEqual(invokeOutcome("plan", { kind: "completed", message: "Plan mode on.", mode: "plan" }), { text: "Plan mode on.", refresh: true });
  assert.deepEqual(invokeOutcome("login", { kind: "text", text: "ok", runtimeSettingsChanged: true }), { text: "ok", refresh: true });
});

test("invokeOutcome: a kind the window cannot show needs Copilot's terminal", () => {
  for (const kind of ["select-subcommand", "show-dialog", "set-model", "set-plan-model", "something-new"]) {
    assert.deepEqual(invokeOutcome("model", { kind }), { notice: "/model needs Copilot's own terminal interface." }, kind);
  }
  assert.deepEqual(invokeOutcome("x", null), { notice: "/x needs Copilot's own terminal interface." });
});

test("compactedText: Copilot's words for the /compact reply, with the messages removed when there were any", () => {
  assert.equal(compactedText({ success: true, tokensRemoved: 900, messagesRemoved: 4 }), "Compacted conversation history and removed 4 messages.");
  // removed nothing, or does not say: a success all the same
  for (const r of [{ success: true, tokensRemoved: 0, messagesRemoved: 0 }, { success: true }, { messagesRemoved: 1.5 }, null]) {
    assert.equal(compactedText(r), "Compacted conversation history.", JSON.stringify(r));
  }
  // the keeper's notice reads the count with the runner's pattern
  assert.equal(/removed (\d+) messages/.exec(compactedText({ messagesRemoved: 12 }))?.[1], "12");
});

test("the built-ins the app refuses: left out of the list, a command for the owner by name or alias (whatever the list says), refused with their reason", () => {
  const list = ["add-dir", "allow-all", "permissions", "autopilot", "compact", "every", "after", "mcp", "plugin", "reset-allowed-tools", "usage"].map((name) => ({ name, description: name, kind: "builtin" }));
  assert.deepEqual(offeredCommands(list).map((c) => c.name), ["add-dir", "compact", "usage"]);
  // only built-ins (a row without a kind counts as one): a skill or a client's command of such a name stays
  assert.deepEqual(offeredCommands([{ name: "mcp" }, { name: "mcp", kind: "skill" }, { name: "every", kind: "client" }, { name: "goal", kind: "skill" }]).map((c) => [c.name, c.kind]), [["mcp", "skill"], ["every", "client"], ["goal", "skill"]]);
  // typed: a skill of the list wins over a refused built-in's alias
  const withSkill = commandNames([{ name: "goal", kind: "skill" }, { name: "loop", kind: "skill" }]);
  assert.deepEqual(commandCall({ source: "app", text: "/goal x", names: withSkill }), { name: "goal", input: "x" });
  assert.deepEqual(commandCall({ source: "app", text: "/loop", names: withSkill }), { name: "loop", input: "" });
  assert.deepEqual(commandCall({ source: "app", text: "/reset-allowed-tools", names: withSkill }), { name: "reset-allowed-tools", input: "" });
  const names = commandNames(offeredCommands(list));
  for (const source of ["app", "human"]) {
    assert.deepEqual(commandCall({ source, text: "/every 5m check the build", names }), { name: "every", input: "5m check the build" }, source);
    assert.deepEqual(commandCall({ source, text: "/YOLO", names }), { name: "allow-all", input: "" }, "an alias, any case");
    assert.deepEqual(commandCall({ source, text: "/loop 1h x", names: new Map() }), { name: "every", input: "1h x" }, "also before the list came");
    assert.deepEqual(commandCall({ source, text: "/goal", names }), { name: "autopilot", input: "" });
  }
  // never a command from a relay message or the keeper (O3)
  for (const source of ["relay", "keeper"]) assert.equal(commandCall({ source, text: "/every 5m x", names }), null);
  assert.equal(refusedText("mcp"), "/mcp is not available in the app: it changes the whole Copilot process, which other sessions share.");
  assert.equal(refusedText("/after"), "/after is not available in the app: it sends prompts on a schedule, which the app cannot show or stop.");
  assert.equal(refusedText("loop"), "/every is not available in the app: it sends prompts on a schedule, which the app cannot show or stop.");
  assert.equal(refusedText("compact"), null);
  assert.equal(refusedText(undefined), null);
});
