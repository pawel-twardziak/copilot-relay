// The UI checks run by scripts/ui-check/run.mjs: { name, scenario?, modes?, settings?, sessionId?, broker?, env?,
// run(app) }, each throwing on failure. app is a driver (driver.mjs) launched with the check's scenario (default
// panel-scenario.mjs), settings, sessionId, broker and env, its mode already set.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LATE_TEXT } from "../../electron/test/fixtures/scenarios/late-group-scenario.mjs";
import { PARTS } from "../../electron/test/fixtures/scenarios/panel-scroll-scenario.mjs";
import { RUNNING_TITLE } from "../../electron/test/fixtures/scenarios/tool-split-scenario.mjs";
import { SLOW } from "../../electron/test/fixtures/scenarios/comms-scenario.mjs";
import { ANSWER_MARKDOWN } from "../../electron/test/fixtures/scenarios/markdown-scenario.mjs";
import { CHOICES as QUESTION_CHOICES, DONE as QUESTION_DONE, QUESTION as QUESTION_TEXT } from "../../electron/test/fixtures/scenarios/question-scenario.mjs";
import { DONE as PLAN_DONE, SUMMARY as PLAN_SUMMARY } from "../../electron/test/fixtures/scenarios/plan-exit-scenario.mjs";
import { CHILD_PART, DEFAULT_PART } from "../../electron/session-prompts.mjs";
import { REMINDER } from "../../electron/delegation.mjs";
import { KEEPALIVE_MARKER } from "../../electron/cache-keeper.mjs";
import { NOTE_MARK, fallbackNote } from "../../electron/relay-tools.mjs";
import * as FB from "../../electron/test/fixtures/scenarios/fallback-scenario.mjs";
import * as LC from "../../electron/test/fixtures/scenarios/limit-card-scenario.mjs";
import { gitIn } from "../../electron/test/git-helper.mjs";
import { createConverter } from "../../electron/test/fixtures/sdk/from-update.mjs";
import { MARKUP as HOOKS_MARKUP } from "../../electron/test/fixtures/scenarios/hooks-scenario.mjs";
import { RUNTIME_COMMAND, RUNTIME_PATH, launch, until } from "./driver.mjs";

/** copilot-env-managed: the relay variables of every start of the scripted runtime ($SCRIPTED_ENV_FILE). */
const ENV_FILE = path.join(os.tmpdir(), `ui-check-env-${process.pid}.jsonl`);

// the notes of the prompt editor in a running session and of Settings (PromptEditor.SETUP_NOTE, app.js SETTINGS_NOTE)
const SETUP_NOTE = "A new prompt applies at once. A new command restarts this session's Copilot; the conversation stays.";
const SETUP_TITLE = "This session's prompt and Copilot command (a new command restarts its Copilot)";
const SETTINGS_NOTE = "Changes here reach a running session the next time its Copilot starts.";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCENARIOS = path.join(ROOT, "electron", "test", "fixtures", "scenarios"); // the scripted runtime's scenarios
const HEADER_SCENARIO = path.join(SCENARIOS, "header-scenario.mjs");
const OLLAMA_SCENARIO = path.join(SCENARIOS, "ollama-scenario.mjs");
const OLLAMA_DOWN_SCENARIO = path.join(SCENARIOS, "ollama-down-scenario.mjs");
const MODEL_SWITCH_SCENARIO = path.join(SCENARIOS, "model-switch-scenario.mjs");
export const PANEL_SCENARIO = path.join(SCENARIOS, "panel-scenario.mjs");
const QUESTION_SCENARIO = path.join(SCENARIOS, "question-scenario.mjs");
const LIMIT_SCENARIO = path.join(SCENARIOS, "limit-scenario.mjs");
const HOOKS_SCENARIO = path.join(SCENARIOS, "hooks-scenario.mjs");
const PLAN_EXIT_SCENARIO = path.join(SCENARIOS, "plan-exit-scenario.mjs");
const MD_SANITIZE_SCENARIO = path.join(SCENARIOS, "md-sanitize-scenario.mjs");
const BASELINE_DIR = path.join(ROOT, "electron", "test", "fixtures", "ui-baseline");

// --- command lines a user types for a session (the app hands them to the system shell as written)
const WIN = process.platform === "win32";
/** The scripted runtime with args (text) and the variables vars in its environment, in the system shell's syntax:
 *  sh (`A='v' '…/scripted-runtime.mjs' --tag x`), or cmd.exe (`set "A=v" && "…\node.exe" "…\scripted-runtime.mjs"
 *  --tag x`: cmd would hand the .mjs to its file association, see RUNTIME_COMMAND). The app appends its own
 *  arguments (--headless --no-auto-update --port 0). */
function agentLine(args, vars = {}) {
  const set = Object.entries(vars).map(([k, v]) => (WIN ? `set "${k}=${v}" && ` : `${k}='${v}' `)).join("");
  return `${set}${WIN ? RUNTIME_COMMAND : `'${RUNTIME_PATH}'`} ${args}`;
}
/** A line that starts the scripted runtime (with the app's arguments) only while the file flag exists; otherwise it
 *  exits at once with 1. */
const agentIfFile = (flag) => (WIN ? `if not exist "${flag}" (exit 1) else ${RUNTIME_COMMAND}` : `sh -c 'test -f "$0" || exit 1; exec "$@"' '${flag}' '${RUNTIME_PATH}'`);
/** The arguments the app gives a Copilot command it starts as the runtime of its sessions (copilot-command.mjs
 *  RUNTIME_ARGS): what the scripted runtime records after a command's own arguments ($SCRIPTED_ARGV_FILE). */
const RUNTIME_ARGS = ["--headless", "--no-auto-update", "--port", "0"];
/** An argument that marks the processes of a check's own command line (Linux: processesWith). */
const PROCESS_MARK = `ui-check-mark-${process.pid}`;
/** Linux: the pids of the processes with `arg` among their arguments. */
const processesWith = (arg) =>
  readdirSync("/proc")
    .filter((p) => /^\d+$/.test(p))
    .filter((p) => {
      try {
        return readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").includes(arg);
      } catch {
        return false; // gone, or not ours
      }
    });

// --- what the scripted runtime keeps of a session (electron/test/fixtures/sdk/scripted-runtime.mjs): its folder in the
// launch's Copilot home, session-state/<id>/, holds scripted-runtime.json (its record, from its create on: `starts`
// has the options of every create, resume and options.update, with the instructions those options named) and
// events.jsonl (the stored events, from the session's first turn on). A session closed before its first turn is
// deleted, folder and all (design 4.6).
const sessionFolder = (app, id) => path.join(app.dir, "copilot-home", "session-state", id);
/** The runtime's record of session id, null while there is none. */
function runtimeRecord(app, id) {
  try {
    return JSON.parse(readFileSync(path.join(sessionFolder(app, id), "scripted-runtime.json"), "utf8"));
  } catch {
    return null;
  }
}
/** What reached the runtime for session id, in order: [{ kind: "create" | "resume" | "update", instructions, options }]
 *  (instructions: the text of every *.instructions.md in the folders the options named). */
const startsOf = (app, id) => runtimeRecord(app, id)?.starts ?? [];
/** The stored events of session id (its events.jsonl), [] while it has none. */
function storedEvents(app, id) {
  try {
    return readFileSync(path.join(sessionFolder(app, id), "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
/** The prompts the runtime took for session id (its root user messages, as the app sent them), in order. */
const promptsOf = (app, id) => storedEvents(app, id).filter((e) => e.type === "user.message" && !e.agentId).map((e) => e.data.content);
/** A check that sets SCRIPTED_LOG_FILE to RUNTIME_LOG (withRuntimeLog) gets every request the runtimes took there. */
const RUNTIME_LOG = path.join(os.tmpdir(), `ui-check-runtime-log-${process.pid}.jsonl`);
/** Every request of `method` (its wire name, "session.create", "session.history.compact", …) the launch's runtimes
 *  took, in order: { pid, params }, `pid` the runtime's process that took it. */
const runtimeRequests = (method) =>
  (existsSync(RUNTIME_LOG) ? readFileSync(RUNTIME_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
    .filter(({ message }) => message?.method === method)
    .map(({ pid, message }) => ({ pid, params: message.params ?? {} }));
/** The params of every request of `method` the launch's runtimes took, in order. */
const runtimeCalls = (method) => runtimeRequests(method).map((r) => r.params);
/** The check `check` with the runtimes logging their requests to RUNTIME_LOG. Not removed when the check starts: the
 *  launch's runtimes may have logged already (the Settings command's starts with the app). Removed once the app and
 *  its runtimes have stopped (close() is idempotent), so that no late request of theirs reaches a later check. */
const withRuntimeLog = (check) => ({
  ...check,
  env: { ...check.env, SCRIPTED_LOG_FILE: RUNTIME_LOG },
  async run(app) {
    try {
      await check.run(app);
    } finally {
      await app.close();
      rmSync(RUNTIME_LOG, { force: true });
    }
  },
});

let recording = false;
/** run.mjs --record: the baseline checks write their file instead of comparing with it. */
export const setRecording = (on) => (recording = on);

/** The dump equals electron/test/fixtures/ui-baseline/<name>.json (the v0.15.0 chat), or is recorded there. */
function baseline(name, dump) {
  const file = path.join(BASELINE_DIR, `${name}.json`);
  if (recording) return writeFileSync(file, JSON.stringify(dump, null, 2) + "\n");
  if (!existsSync(file)) throw new Error(`no baseline ${path.relative(ROOT, file)}: run node scripts/ui-check/run.mjs --record`);
  assert.deepStrictEqual(dump, readBaseline(name));
}
const readBaseline = (name) => JSON.parse(readFileSync(path.join(BASELINE_DIR, `${name}.json`), "utf8"));

/** The three prompts of panel-scenario.mjs, the second one's permission answered. */
async function playScenario(app) {
  await app.newSession();
  await app.send("Look around.");
  await app.idle();
  await app.send("Run both checks.");
  await app.answerPermission();
  await app.idle();
  await app.send("Anything else?");
  await app.idle();
}

/** A renderer reload keeps the session open in main. app.reload() closes the session and replays its history. */
async function reloadWindow(app, sessionId) {
  const id = JSON.stringify(sessionId);
  const view = `views.get(${id})`;
  const cwd = await app.ev(`${view}.cwd`);
  await app.ev(`(setTimeout(() => location.reload(), 0), true)`);
  await app.check(`typeof views !== "undefined" && !views.has(${id}) && document.readyState === "complete"`, "the reloaded window");
  await app.ev(`(openSession({ sessionId: ${id}, cwd: ${JSON.stringify(cwd)} }), true)`);
  await app.check(`${view} && !${view}.resuming`, "the reopened view");
}

const V = `views.get("scripted-work")`; // the view of the scenario's session (driver.mjs: newSession)
const HISTORY_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"; // a session Copilot's history files can belong to (a UUID)
const WAIT_SCENARIO = path.join(SCENARIOS, "panel-wait-scenario.mjs");
const SPLIT_SCENARIO = path.join(SCENARIOS, "tool-split-scenario.mjs");
const CHANGES_SCENARIO = path.join(SCENARIOS, "changes-scenario.mjs");
const OUTSIDE_SCENARIO = path.join(SCENARIOS, "changes-outside-scenario.mjs");
const LINK_SCENARIO = path.join(SCENARIOS, "link-scenario.mjs");
const CHILD_PROMPT_SCENARIO = path.join(SCENARIOS, "child-prompt-scenario.mjs");
const CHILD_PARAMS_SCENARIO = path.join(SCENARIOS, "child-params-scenario.mjs");
const START_FIELDS_SCENARIO = path.join(SCENARIOS, "start-fields-scenario.mjs");
const ACTION_SCENARIO = path.join(SCENARIOS, "action-scenario.mjs");
const PERMISSION_WAIT_SCENARIO = path.join(SCENARIOS, "permission-wait-scenario.mjs");
const PANEL_MODES = ["subagents", "all"];
const savedMode = (app) => app.ev(`api.getSettings().then((s) => s.activityPanel)`);

/** What breaks "every group's body is where the mode says" in the page, one message each (none: it holds): inline
 *  the body is inside its group, in a panel mode inside the group's entry in panelBody; the entries are those of the
 *  log's panel groups, in log order; the panel holds the slot exactly when it has an entry (and the session belongs to
 *  no tree, or Activity is the chosen one), and is hidden exactly when it does not hold it. */
function placementErrors(app, mode) {
  return app.ev(`(() => {
    const v = ${V}, mode = ${JSON.stringify(mode)}, errors = [];
    const groups = [...v.log.querySelectorAll(":scope > .group")];
    const inPanel = (g) => mode === "all" || (mode === "subagents" && g._info.kind === "subagent");
    groups.forEach((g, i) => {
      const name = "group " + i + " (" + g._info.kind + ", " + JSON.stringify(g._info.title) + ")";
      if (inPanel(g)) {
        if (!g._entry || g._body.parentNode !== g._entry || g._entry.parentNode !== v.panelBody) errors.push(name + ": its body is not in its entry in the panel");
        if (!g.classList.contains("in-panel")) errors.push(name + ": no class in-panel");
      } else {
        if (g._body.parentNode !== g) errors.push(name + ": its body is not inside it");
        if (g.classList.contains("in-panel")) errors.push(name + ": class in-panel");
        if (g._entry?.isConnected) errors.push(name + ": its entry is in the page");
      }
    });
    const entries = [...v.panelBody.children];
    const expected = groups.filter(inPanel).map((g) => g._entry);
    if (entries.length !== expected.length || entries.some((e, i) => e !== expected[i])) errors.push("the panel's entries are not those of the log's panel groups in log order");
    const activity = !!entries.length && (!v.commsAvailable || v.slot().tenant === "activity");
    if ((v.panelKind === "activity") !== activity) errors.push("panelKind is " + v.panelKind + " with " + entries.length + " entries");
    if (v.panel.hidden !== (v.panelKind !== "activity")) errors.push("panel.hidden is " + v.panel.hidden + " with panelKind " + v.panelKind);
    if (v.activityBtn.hidden !== !entries.length) errors.push("the Activity button's hidden is " + v.activityBtn.hidden + " with " + entries.length + " entries");
    return errors;
  })()`);
}
const assertPlacement = async (app, mode, when) => assert.deepStrictEqual(await placementErrors(app, mode), [], `placement in mode ${mode} ${when}`);

/** The sync subagent's last message block in panel-wait-scenario (null before its first half arrived). */
const HALF_BLOCK = `([...${V}.log.querySelectorAll(":scope > .group.subagent")].flatMap((g) => [...g._body.querySelectorAll(".msg.agent")]).find((b) => b.textContent.includes("a.txt has")) ?? null)`;
/** The first prompt of panel-wait-scenario until its subagent stops halfway through its last message. */
async function untilHalfway(app) {
  await app.newSession();
  await app.send("Look around.");
  await app.check(`!!${HALF_BLOCK}`, "the subagent's message to stop halfway");
  assert.equal(await app.ev(`${HALF_BLOCK}._md().trim()`), "a.txt has", "the pause of panel-wait-scenario");
}

// --- scrolling (panel-scroll-scenario.mjs, in a window 500 px high so that the log and the panel overflow)
const SCROLL_SCENARIO = path.join(SCENARIOS, "panel-scroll-scenario.mjs");
const LOG = `${V}.log`;
const PANEL = `${V}.panelBody`;
const FIRST_GROUP = `${V}.log.querySelector(":scope > .group")`; // the work group (the thought and the tool)
const SUB_GROUP = `${V}.log.querySelector(":scope > .group.subagent")`;
/** The subagent's message block (null before it exists). */
const SUB_BLOCK = `(${SUB_GROUP}?._body.querySelector(".msg.agent") ?? null)`;
/** dist: how far (px) the scroller is from its bottom; over: how much its content is taller than it; top: scrollTop. */
const scrollState = (app, el) => app.ev(`(() => { const e = ${el}; return { top: e.scrollTop, dist: e.scrollHeight - e.scrollTop - e.clientHeight, over: e.scrollHeight - e.clientHeight }; })()`);
const frames = (app) => app.ev("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
/** Scrolls el as you would (the app sees only the scroll event), then waits for that event to have been handled. */
async function scrollTo(app, el, top) {
  await app.ev(`${el}.scrollTop = ${top}`);
  await frames(app);
}
const untilPart = (app, k) => app.check(`!!${SUB_BLOCK}?.textContent.includes("Part ${k}.")`, `the subagent's part ${k}`);
async function assertAtBottom(app, el, what) {
  const s = await scrollState(app, el);
  assert.ok(s.dist <= 2, `${what}: ${s.dist} px from the bottom`);
  return s;
}
/** The first prompt of panel-scroll-scenario in the short window, until the subagent's group exists. */
async function untilSubagent(app) {
  await app.resize(1280, 500);
  await app.newSession();
  await app.send("Explain the files.");
  await app.check(`!!${SUB_GROUP}`, "the subagent's group");
}
/** A history of n turns as session updates (for writeStoredSession), each a question, a work group (a thought, a
 *  tool), a sync task with its subagent's message (a subagent group) and a two-paragraph answer. */
function longHistory(n) {
  const para = words(3, "The answer goes on about the folder, its files and what each of them holds.");
  return Array.from({ length: n }, (_, i) => {
    const agentId = `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`;
    const text = (messageId, t, meta) => ({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: t }, ...meta });
    return [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: `Question ${i}` } },
      { sessionUpdate: "agent_thought_chunk", messageId: `th${i}`, content: { type: "text", text: `Thinking ${i}` } },
      { sessionUpdate: "tool_call", toolCallId: `ls${i}`, title: "ls", kind: "execute", status: "completed", rawInput: { command: "ls" } },
      {
        sessionUpdate: "tool_call",
        toolCallId: `task${i}`,
        title: "Explain the files",
        kind: "other",
        status: "pending",
        rawInput: { agent_type: "explore", name: `explain-${i}`, description: "Explain the files", prompt: "Explain the files.", mode: "sync" },
      },
      text(`s${i}`, `Subagent ${i}. ${para}`, { _meta: { "github.com/copilot": { agentId } } }),
      { sessionUpdate: "tool_call_update", toolCallId: `task${i}`, status: "completed", content: [{ type: "content", content: { type: "text", text: "Explained." } }], rawOutput: { content: "Explained." } },
      text(`m${i}`, `Answer ${i}. ${para}\n\n${para}`),
    ];
  }).flat();
}
const words = (n, line) => Array.from({ length: n }, () => line).join(" ");
/**
 * Writes what the scripted runtime keeps of a session that had turns (see sessionFolder), as if it had played them:
 * the session's start, then for each user_message_chunk of `updates` a user message and an assistant turn holding the
 * SDK events of the updates after it (from-update.mjs, as the runtime converts a scenario's steps); only the stored
 * events (not the ephemeral ones). An open of the id (openSession) is then a resume of it, and its replay shows them.
 */
async function writeStoredSession(app, id, cwd, updates, scenario) {
  const converter = createConverter();
  const events = [];
  const start = Date.now() - 60_000;
  const add = (e) => {
    if (e.ephemeral) return;
    events.push({ type: e.type, data: e.data ?? {}, id: randomUUID(), timestamp: new Date(start + events.length).toISOString(), parentId: events.at(-1)?.id ?? null, ...(e.agentId ? { agentId: e.agentId } : {}) });
  };
  let turn = false;
  const endTurn = () => {
    converter.flush().forEach(add);
    if (turn) add({ type: "assistant.turn_end", data: { turnId: "0" } });
    turn = false;
  };
  add({ type: "session.start", data: { sessionId: id, version: 1, producer: "scripted-runtime", startTime: new Date(start).toISOString(), context: { cwd }, alreadyInUse: false } });
  let prompts = 0;
  for (const u of updates) {
    if (u.sessionUpdate === "user_message_chunk") {
      endTurn();
      add({ type: "user.message", data: { content: u.content.text, messageId: randomUUID() } });
      add({ type: "assistant.turn_start", data: { turnId: "0" } });
      turn = true;
      prompts++;
    } else converter.convert(u).forEach(add);
  }
  endTurn();
  const dir = sessionFolder(app, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e) + "\n").join(""));
  // the record's fields as the runtime writes them (scripted-runtime.mjs newRecord), for a stored session: the
  // options of the launch's scenario (optionsFor)
  const { configOptions = [] } = (await import(pathToFileURL(scenario).href)).default;
  const options = structuredClone((typeof configOptions === "function" ? configOptions(cwd) : configOptions) ?? []);
  const record = {
    sessionId: id, cwd, name: null, summary: null, clientName: null, startTime: new Date(start).toISOString(), prompts, configOptions: options,
    model: { contextTier: null, reasoningEffort: null }, mode: null, permissionMode: null, todos: [], commands: [], starts: [], stored: true, storeAtDetach: false,
  };
  writeFileSync(path.join(dir, "scripted-runtime.json"), JSON.stringify(record, null, 2));
}
/** Opens the subagent's entry as a mode switch carries an open group over: not a click, which stops the follow. */
const openSubEntry = (app) => app.ev(`${SUB_GROUP}._entry.open = true`);
/** In a panel mode (the subagent's body is in the panel): its entry open, the panel scrolled to its end, following. */
async function followingPanel(app) {
  await openSubEntry(app);
  await frames(app);
  await scrollTo(app, PANEL, `${PANEL}.scrollHeight`);
  assert.equal(await app.ev(`${V}.panelFollow`), true, "the panel follows");
}

// --- width, collapse and the narrow drawer (Task 5)
// a folder that does not exist: the broker-restart check restarts nothing
const NO_BROKER_REPO = path.join(os.tmpdir(), "copilot-relay-ui-check-no-such-repo");
const LONG_WAIT_SCENARIO = path.join(SCENARIOS, "panel-long-wait-scenario.mjs");
/** The view's panel as you see it (the one in the right-hand slot): its width in real pixels, 0 when it is not shown. */
const panelWidth = (app, v = V) => app.ev(`(() => { const p = ${v}.shownPanel() ?? ${v}.panel; return p.checkVisibility() ? Math.round(p.getBoundingClientRect().width) : 0; })()`);
const shown = (app, el) => app.ev(`${el}.checkVisibility()`);
/** Drags the view's handle dx px (negative: left) with the pointer, as you would; then waits for the layout. */
async function dragHandle(app, dx, v = V) {
  await app.ev(`(() => {
    const h = ${v}.panelHandle, r = h.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const ev = (type, clientX) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, buttons: type === "pointerup" ? 0 : 1, clientX, clientY: y });
    h.dispatchEvent(ev("pointerdown", x));
    const dx = ${dx};
    document.elementFromPoint(x + dx / 2, y)?.dispatchEvent(ev("pointermove", x + dx / 2));
    document.body.dispatchEvent(ev("pointermove", x + dx));
    document.body.dispatchEvent(ev("pointerup", x + dx));
  })()`);
  await frames(app);
}
const panelButton = (v = V) => `${v}.panel.querySelector(".panel-head button")`;
/** Clicks the panel head's button (collapse, or close the drawer). */
async function panelHeadButton(app, v = V) {
  await app.ev(`${panelButton(v)}.click()`);
  await frames(app);
}
async function activityButton(app, v = V) {
  assert.equal(await app.ev(`${v}.activityBtn.hidden`), false, "Activity is in the Panel menu");
  await app.ev(`${v}.activityBtn.click()`);
  await frames(app);
}
/** Clicks the first in-panel group's header in the chat. */
async function headerClick(app, v = V) {
  await app.ev(`${v}.log.querySelector(":scope > .group.in-panel > summary").click()`);
  await frames(app);
}
/** The first prompt of panel-scenario in the view. */
async function firstTurn(app) {
  await app.newSession();
  await app.send("Look around.");
  await app.idle();
}
/** How often word occurs (case-insensitive) in the bodies of view's main-thread bubbles (the log's own .msg.user,
 *  .msg.relay and .msg.agent), counted from the DOM text. */
const mainCount = (app, view, word) =>
  app.ev(`[...${view}.log.children].filter((e) => e.matches(".msg.user, .msg.relay, .msg.agent"))
    .map((e) => e.querySelector(":scope > .body, :scope > .md").textContent.toLowerCase())
    .reduce((n, t) => n + t.split(${JSON.stringify(word)}).length - 1, 0)`);
/** Ctrl+F on the page, as a key press does. */
const openFind = (app, view) =>
  app.ev(`(document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true })), !${view}.findBar.el.hidden)`);
/** Types text into the view's find bar. */
const typeFind = (app, view, text) =>
  app.ev(`(() => { const i = ${view}.findBar.input; i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
/** A key pressed in the view's find bar input. */
const findKey = (app, view, key, mods = {}) =>
  app.ev(`(${view}.findBar.input.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true, ...${JSON.stringify(mods)} })), true)`);
/** The find bar of a view: hidden, its counter text. */
const findState = (view) => `(() => { const b = ${view}.findBar; return { hidden: b.el.hidden, counter: b.el.querySelector(".find-count").textContent }; })()`;
/** A second session (in the launch's folder) that has played panel-scenario's first prompt; it is the active view. */
async function secondView(app) {
  await app.startSession(app.dir); // the parent folder of the scenario's session
  const id = await app.ev(`[...views.keys()].find((id) => id !== "scripted-work") ?? null`);
  assert.ok(id, "a second view");
  const v = `views.get(${JSON.stringify(id)})`;
  await app.ev(`(() => { const v = ${v}; v.input.value = "Look around."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
  await app.check(`(() => { const v = ${v}; return !v.busy && !!v.panelBody.firstElementChild && Date.now() - (v.lastUpdate ?? 0) > 300; })()`, "the second view's turn");
  await frames(app);
  return { id, v };
}
/** Types text into the sidebar's filter field. */
const typeSearch = (app, text) => app.ev(`(() => { const i = document.querySelector("#search"); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input")); })()`);
const untilHits = (app) => app.check(`document.querySelectorAll("#session-list .content-hit").length >= 2`, "the message hits");
/** Plays the scenario in HISTORY_ID's session, writes its events.jsonl from the real texts of the main-thread bubbles
 *  (the replay shows the same texts) and reloads (or runs reload instead). */
async function seedHistory(app, v, reload = () => app.reload()) {
  await playScenario(app);
  const texts = await app.ev(`[...${v}.log.children].filter((e) => e.matches(".msg.user, .msg.agent"))
    .map((e) => [e.classList.contains("user") ? "user.message" : "assistant.message", e.querySelector(":scope > .body, :scope > .md").textContent])`);
  const at = new Date().toISOString();
  const events = texts.map(([type, content], i) => ({ type, data: type === "user.message" ? { content } : { messageId: `m${i}`, content }, timestamp: at }));
  const dir = path.join(app.dir, "copilot-home", "session-state", HISTORY_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "events.jsonl"), [{ type: "session.start", data: {}, timestamp: at }, ...events].map((e) => JSON.stringify(e)).join("\n") + "\n");
  await reload();
}
/** Closes the view of HISTORY_ID and lists its session (the list as the window shows it, set here), so a click opens
 *  it again. */
async function closeAndList(app, id) {
  await app.ev(`(async () => { const v = views.get(${id}); sessions = [{ sessionId: ${id}, cwd: v.cwd, title: "history" }]; await closeView(${id}); renderList(); })()`);
  await app.check(`!views.has(${id})`, "the view to close");
}
const activate = async (app, id) => {
  await app.ev(`activate(${JSON.stringify(id)})`);
  await frames(app);
};
/** Closes the app, keeping its folder, and launches it again there with the view of scripted-work open. */
async function relaunch(app, width = 1280) {
  await app.close({ keep: true });
  const again = await launch({ scenario: PANEL_SCENARIO, dir: app.dir, width });
  try {
    await again.ev(`openSession({ sessionId: "scripted-work", cwd: ${JSON.stringify(path.join(app.dir, "work"))} })`, "the session to reopen");
    await again.check(`(() => { const v = ${V}; return v && !v.busy && !v.resuming && !!v.panelBody.firstElementChild && Date.now() - (v.lastUpdate ?? 0) > 300; })()`, "the replay");
    await frames(again);
  } catch (e) {
    await again.close();
    throw e;
  }
  return again;
}
/** In the narrow layout: the drawer's state as you see it. */
const drawerState = (app) => app.ev(`(() => {
  const v = ${V};
  return { narrow: v.row.classList.contains("narrow"), shown: v.panel.checkVisibility(), hidden: v.panel.hidden, logWidth: v.log.offsetWidth, rowWidth: v.row.clientWidth };
})()`);
const storedUi = (app) => app.ev("localStorage.getItem(UI_KEY)");

// --- edit mode, a dead view, Stop, a view switched while hidden, the turn marks (Task 6)
/** What breaks "a panel entry is dimmed exactly when its group in the log comes after the message being edited" (none
 *  while not editing), one message each; with the number of entries dimmed and not. */
const dimState = (app) => app.ev(`(() => {
  const v = ${V}, from = v.edit?.el ?? null, errors = [];
  let dimmed = 0, clear = 0;
  [...v.log.querySelectorAll(":scope > .group")].forEach((g, i) => {
    if (!g._entry) return;
    const after = !!from && !!(from.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING);
    const dim = g._entry.classList.contains("dim");
    if (dim !== after) errors.push("group " + i + " (" + g._info.kind + "): dim " + dim + ", after the edited message " + after);
    if (!g.classList.contains("in-panel")) return;
    const opacity = getComputedStyle(g._entry).opacity;
    if (opacity !== (after ? "0.45" : "1")) errors.push("group " + i + ": its entry's opacity is " + opacity);
    if (after) dimmed++;
    else clear++;
  });
  return { errors, dimmed, clear };
})()`);
/** The scripted session has no Copilot history to count (its id is no UUID): startEdit's own code, its one history
 *  call (api.countFrom, for the banner) answered in the page. */
async function stubEditCount(app) {
  const ok = await app.ev(`(() => {
    const src = SessionView.prototype.startEdit.toString();
    if (src.split("api.countFrom(").length !== 2) return false;
    window.__countFrom = async () => ({ removedUserMessages: 2, removedEvents: 0 });
    SessionView.prototype.startEdit = (0, eval)("({ " + src.replace("api.countFrom(", "__countFrom(") + " })").startEdit;
    return true;
  })()`);
  assert.equal(ok, true, "startEdit calls api.countFrom once");
}
/** A parent started with its own command (--tag parent) asks for a child; the card's command field, which starts
 *  with the parent's command, is set to a command with --tag <tag> (null: cleared) and the card is approved. */
async function childFromCard(app, tag) {
  const argvFile = path.join(app.dir, "argv.jsonl");
  const withTag = (t) => agentLine(`--tag ${t}`, { SCRIPTED_ARGV_FILE: argvFile });
  const typed = tag === null ? "" : withTag(tag);
  const lines = () => (existsSync(argvFile) ? readFileSync(argvFile, "utf8").split("\n").filter(Boolean) : []);
  const stored = () => JSON.parse(readFileSync(path.join(app.dir, "config", "copilot-relay-desktop", "session-commands.json"), "utf8"));
  const D = `document.querySelector("#prompt-dialog")`;
  const card = `${V}.el.querySelectorAll(".perm.delegation")[0]`;
  const type = (el, text) => app.ev(`(() => { const t = ${el}; t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await app.ev(`(window.__newSession = newSession(${JSON.stringify(path.join(app.dir, "work"))}), true)`);
  await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the prompt dialog with the command field");
  await type(`${D}.querySelector(".pe-command")`, withTag("parent"));
  await app.ev(`document.querySelector("#prompt-ok").click()`);
  await app.ev(`window.__newSession`, "newSession to return");
  await app.check(`!!${V} && !${V}.busy`, "the parent's view");
  await app.check(`!!${V}.relayName && !${V}.relayChip.hidden && !${V}.relayChip.classList.contains("off")`, "the parent to connect to the broker");
  // the driver's send needs the session newSession() of the driver made: this one was started by its dialog
  await app.ev(`(() => { const v = ${V}; v.input.value = "create_session kid Do-it"; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
  await app.check(`!!${card}?.querySelector(".pe-command") && !${card}.querySelector(".opts button.primary").disabled`, "the card");
  assert.equal(await app.ev(`${card}.querySelector(".pe-command").value`), withTag("parent"), "the card starts with the parent's command");
  await type(`${card}.querySelector(".pe-command")`, typed);
  await app.ev(`${card}.querySelector(".opts button.primary").click()`);
  await app.check(`!!views.get("scripted-work-2")`, "the child's view");
  await app.check(`${card}.classList.contains("done") && !${V}.busy`, "the card to be answered and the parent idle");
  assert.equal(stored()["scripted-work"], withTag("parent"), "the parent keeps its own command");
  if (tag === null) {
    assert.equal(lines().length, 1, "the Settings command records no arguments: the child did not take the parent's command");
    assert.equal("scripted-work-2" in stored(), false, "no own command for a child started with the Settings command");
  } else {
    await until(async () => lines().length === 2, "the child's start");
    assert.deepEqual(JSON.parse(lines()[1]), ["--tag", tag, ...RUNTIME_ARGS], "the child's command started a runtime of its own");
    assert.equal(stored()["scripted-work-2"], typed, "the child's own command is the card's");
  }
}
/** A parent whose stored command was replaced by one that cannot be run asks for a child: resolves when the card is
 *  there (its command field holds the broken command). notices(): the relay notices in the parent's chat. */
async function brokenChildCard(app) {
  await app.newSession();
  const file = path.join(app.dir, "config", "copilot-relay-desktop", "session-commands.json");
  const card = `${V}.el.querySelectorAll(".perm.delegation")[0]`;
  await app.check(`!!${V}.relayName && !${V}.relayChip.hidden && !${V}.relayChip.classList.contains("off")`, "the parent to connect to the broker");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ "scripted-work": "/nonexistent/copilot-ui-check" }));
  await app.send("create_session kid Do-it");
  await app.check(`!!${card}?.querySelector(".pe-command") && !${card}.querySelector(".opts button.primary").disabled`, "the card");
  assert.equal(await app.ev(`${card}.querySelector(".pe-command").value`), "/nonexistent/copilot-ui-check");
  const notices = () => app.ev(`[...${V}.log.querySelectorAll(".msg.relay")].map((e) => e.textContent)`);
  return { card, notices };
}
/** Every group's mark: in the chat, and in its entry when its body is in the panel (else null). */
const groupMarks = (app) => app.ev(`[...${V}.log.querySelectorAll(":scope > .group")].map((g) => ({
  kind: g._info.kind,
  chat: g.querySelector(":scope > summary .mark").textContent,
  entry: g.classList.contains("in-panel") ? g._entry.querySelector(":scope > summary .mark").textContent : null,
}))`);
/** For each turn (from its user message to the next one): how many of its other log children have Fork and Delete;
 *  and the children with more than one Fork. */
const turnActs = (app) => app.ev(`(() => {
  const counts = [], doubles = [];
  [...${V}.log.children].forEach((e, i) => {
    if (e.classList.contains("msg") && (e.classList.contains("user") || e.classList.contains("relay"))) return counts.push(0);
    if (!counts.length) return;
    const labels = [...e.querySelectorAll(".acts button.act")].map((b) => b.textContent);
    const forks = labels.filter((l) => l === "Fork").length;
    if (forks > 1) doubles.push(i);
    if (forks && labels.includes("Delete")) counts[counts.length - 1]++;
  });
  return { counts, doubles };
})()`);
/** The marks of panel-wait-scenario's groups after a Stop halfway through the sync subagent, as mode off shows them:
 *  the two work groups (before and after the plan) ✓, their tools ended; the subagent ⊘, stopped before its task
 *  ended. */
/** Every work group's header as shown: the leading mark and its class, the title's text and tooltip, the classes of
 *  the marks inside the title; the same for its panel entry (null when its body is not in the panel). */
const workHeaders = (app) => app.ev(`[...${V}.log.querySelectorAll(":scope > .group.work")].map((g) => {
  const head = (s) => {
    const title = s.querySelector(".title");
    return { mark: s.querySelector(".mark").textContent, cls: s.querySelector(".mark").className, text: title.textContent, tip: title.title, inner: [...title.querySelectorAll(".mark")].map((m) => m.className) };
  };
  return { chat: head(g.querySelector(":scope > summary")), entry: g.classList.contains("in-panel") ? head(g._entry.querySelector(":scope > summary")) : null };
})`);
const STOP_MARKS = [
  { kind: "work", chat: "✓" },
  { kind: "work", chat: "✓" },
  { kind: "subagent", chat: "⊘" },
];

/** The changes checks' repository in the launch's work folder: one commit of README.md, b.txt and a .gitignore (it
 *  hid the scripted ACP agent's file, kept so that the commit stays the same). git runs only there, isolated and with
 *  a test identity. */
async function changesRepo(app) {
  const work = path.join(app.dir, "work");
  writeFileSync(path.join(work, "README.md"), "# work\n");
  writeFileSync(path.join(work, "b.txt"), "b\n");
  writeFileSync(path.join(work, ".gitignore"), ".scripted-agent.json\n");
  await gitIn(work, ["init", "-q", "-b", "main"]);
  await gitIn(work, ["add", "README.md", "b.txt", ".gitignore"]);
  await gitIn(work, ["commit", "-q", "-m", "first"]);
  return work;
}

/** A new session's turn of changes-scenario.mjs, then notes.txt as its edit wrote it, recorded as touched. */
async function notesWritten(app, work) {
  const id = await app.newSession();
  await app.send("Write the notes.");
  await app.idle();
  // the start point is taken in the background (git status, git rev-parse): the turn can be over before it is (seen
  // with git on Windows)
  await app.check(`api.changesList(${JSON.stringify(id)}).then((l) => l.repos.length === 1)`, "the start point to be recorded");
  // written after the turn: it did not exist at the start point
  writeFileSync(path.join(work, "notes.txt"), "hello\n");
  await app.check(`api.changesList(${JSON.stringify(id)}).then((l) => l.repos[0]?.files.some((f) => f.path === "notes.txt" && f.touched))`, "the edit to be recorded");
  return id;
}

const FP = `document.querySelector("#file-preview")`;
/** A section of its list: "files", "git" or "other". */
const fpSec = (name) => `${FP}.querySelector('.fp-sec[data-section="${name}"] .fp-sec-body')`;
/** The rows of the Files section: path, depth, open, colour, state letter, marks, selected. */
const fpTree = (app) => app.ev(`[...${fpSec("files")}.querySelectorAll(".fp-tree-row")].map((r) => ({
  rel: r.dataset.rel,
  depth: Number(r.style.getPropertyValue("--depth")),
  open: r.querySelector(".fp-arrow").textContent === "▾",
  dirty: r.classList.contains("dirty"),
  ignored: r.classList.contains("ignored"),
  state: r.querySelector(".fp-tree-state")?.textContent ?? "",
  active: r.classList.contains("active"),
}))`);
const fpTreeRow = (rel) => `[...${fpSec("files")}.querySelectorAll(".fp-tree-row")].find((r) => r.dataset.rel === ${JSON.stringify(rel)})`;
/** The Git changes section: per group its name and rows (state letter, marks, path, selected). */
const fpGroups = (app) => app.ev(`[...${FP}.querySelectorAll(".fp-group")].map((g) => ({
  name: g.querySelector(".fp-group-name").textContent,
  rows: [...g.querySelectorAll(".fp-row")].map((r) => ({
    state: r.querySelector(".fp-state").textContent,
    flags: [...r.querySelectorAll(".fp-flag")].map((f) => f.textContent).join(""),
    path: r.querySelector(".fp-row-path").textContent,
    active: r.classList.contains("active"),
  })),
}))`);
const fpRow = (rel) => `[...${fpSec("git")}.querySelectorAll(".fp-row")].find((r) => r.querySelector(".fp-row-path").textContent === ${JSON.stringify(rel)})`;
const fpArrow = (rel) => `${fpRow(rel)}.querySelector(".fp-arrow")`;
/** The block of commit rows under rel's row (null when it is folded). */
const fpCommitsOf = (rel) => `(() => { const b = ${fpRow(rel)}?.nextElementSibling; return b?.classList.contains("fp-commits") ? b : null; })()`;
/** The commit rows under rel's row: label and selected. */
const fpCommits = (app, rel) => app.ev(`[...(${fpCommitsOf(rel)}?.querySelectorAll(".fp-commit") ?? [])].map((c) => ({ label: c.textContent, active: c.classList.contains("active") }))`);
const fpDiffTypes = (app) => app.ev(`[...${FP}.querySelectorAll(".fp-diff .dv-line")].map((l) => l.className.replace("dv-line ", ""))`);
const fpListed = (app) => app.check(`!${FP}.hidden && ${FP}.querySelector(".fp-loading").hidden && ${fpSec("git")}.querySelectorAll(".fp-row").length > 0`, "the list of changes");
/** The Files item of the header's Panel menu in the view `v` (an expression): it switches the slot to the file browser, or hides / shows it. */
const changesBtn = (v = V) => `[...${v}.el.querySelectorAll(".head button")].find((b) => b.textContent === "Files")`;
/** The view's Changes panel on screen (its menu item, clicked only while the panel is not, since it toggles), and
 *  the list read. */
async function fpOpen(app) {
  await app.ev(`(${FP}.hidden || !${V}.row.contains(${FP})) && ${changesBtn()}.click()`);
  await fpListed(app);
}
/** A window wide enough for the Changes panel (55 % of the row) to give its panes beside the list column the room
 *  Both needs (UiState.CHANGES.bothMin), for the checks that show the diff and the file side by side (search, split,
 *  zoom). At the default 1280 px the panel is about 550 px and Both is disabled. */
const FP_WIDE = 2400;
/** Esc in the panel with nothing in it to close first: the panel hides, and the browser detaches. */
async function fpHide(app) {
  await app.ev(`${FP}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
  await app.check(`${FP}.hidden`, "the panel to hide");
}
/** Clicks the row of rel and waits for its diff (or a message) in the diff pane. */
async function fpSelect(app, rel) {
  await app.ev(`${fpRow(rel)}.click()`);
  await app.check(`${fpRow(rel)}.classList.contains("active") && !!${FP}.querySelector(".fp-diff .dv, .fp-diff .fp-msg")`, `the diff of ${rel}`);
}

/** The file editor in the file pane. */
const ED = `${FP}.querySelector(".fp-content > .cm-editor")`;
const fpBtn = (act) => `${FP}.querySelector('.fp-head [data-act="${act}"]')`;
const editBarText = `(${FP}.querySelector(".fp-edit-bar").checkVisibility() ? [...${FP}.querySelectorAll(".fp-edit-bar > *")].filter((e) => e.checkVisibility() && e.textContent).map((e) => e.textContent).join("|") : null)`;
/** Opens the Files row of rel and starts its edit. */
async function fpEdit(app, rel) {
  await app.ev(`${fpTreeRow(rel)}.click()`);
  await app.check(`${FP}.querySelector(".fp-name").textContent === ${JSON.stringify(rel.split("/").pop())} && !${fpBtn("edit")}.disabled`, `${rel} to be editable`);
  await app.ev(`${fpBtn("edit")}.click()`);
  await app.check(`!!${ED} && ${ED}.contains(document.activeElement)`, `the editor of ${rel}, focused`);
}
/** Puts the cursor at the start of line n of the editor (which must be on screen) with a real click. */
async function fpClickLine(app, n) {
  const [x, y] = await app.ev(`(() => { const r = [...${ED}.querySelectorAll(".cm-line")][${n - 1}].getBoundingClientRect(); return [r.left + 1, r.top + r.height / 2]; })()`);
  await app.clickAt(x, y);
  await frames(app);
}
const edText = `[...${ED}.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\\n")`;
const conflictsText = `${FP}.querySelector(".fp-conflicts").textContent.replace(/[‹›\\s]+$|^\\s+/g, "")`;
/** The block of an open conflict that is drawn: its text, and whether it and the line under it are in view. */
const fpConflict = (app, name) => app.ev(`(() => {
  const block = ${ED}.querySelector('.cm-conflict[aria-label=${JSON.stringify(name)}]');
  if (!block) return null;
  const b = block.getBoundingClientRect(), s = ${ED}.querySelector(".cm-scroller").getBoundingClientRect();
  return {
    sides: [...block.querySelectorAll(".cm-conflict-side")].map((e) => e.textContent),
    under: block.nextElementSibling?.textContent,
    marked: block.nextElementSibling?.classList.contains("cm-conflict-mine"),
    inView: b.top >= s.top && b.bottom + 18 <= s.bottom,
  };
})()`);
const fpChoice = (name, choice) => `#file-preview .cm-conflict[aria-label="${name}"] button[aria-label^="${choice}"]`;
/** Types word into the editor, letter by letter. */
async function fpType(app, word) {
  for (const letter of word) await app.pressLetter(letter);
}
/** window.confirm answers `yes` and keeps what it was asked in __asked. */
const answerConfirm = (app, yes) => app.ev(`(window.__asked = [], window.confirm = (text) => (__asked.push(text), ${yes}), true)`);

/** The current match of the changes browser's find bar: its text and line, whether it is inside its pane's visible part
 *  (beside the sticky line numbers), and how far its middle is below the pane's. */
const fpCurrent = (app, pane) => app.ev(`(() => {
  const r = [...(CSS.highlights.get("pane-find-current") ?? [])][0];
  if (!r) return null;
  const p = ${FP}.querySelector(${JSON.stringify(pane)});
  const a = r.getBoundingClientRect(), b = p.getBoundingClientRect();
  const left = p.querySelector(".fp-gutter")?.getBoundingClientRect().right ?? b.left;
  return { text: r.toString(), line: r.startContainer.data.slice(r.startContainer.data.lastIndexOf("\\n", r.startOffset) + 1).split("\\n")[0], inView: a.width > 0 && a.top >= b.top && a.bottom <= b.bottom && a.left >= left && a.right <= b.right, off: (a.top + a.bottom - b.top - b.bottom) / 2 };
})()`);

/** A text-size gesture as the keyboard and the wheel send it, on what has the focus: Ctrl down, the wheel ("in", "out")
 *  or a key ("+", "-", "0"), Ctrl up. Resolves whether the app took the event (the window must not zoom). */
const sizeGesture = (app, how, { ctrl = "ControlLeft" } = {}) => app.ev(`(() => {
  const t = document.activeElement ?? document.body;
  const how = ${JSON.stringify(how)}, code = ${JSON.stringify(ctrl)};
  const init = { bubbles: true, cancelable: true, ctrlKey: true };
  t.dispatchEvent(new KeyboardEvent("keydown", { ...init, key: "Control", code }));
  const e = how === "in" || how === "out"
    ? new WheelEvent("wheel", { ...init, deltaY: how === "in" ? -100 : 100 })
    : new KeyboardEvent("keydown", { ...init, key: how, code: { "+": "Equal", "-": "Minus", 0: "Digit0" }[how] });
  t.dispatchEvent(e);
  t.dispatchEvent(new KeyboardEvent("keyup", { ...init, ctrlKey: false, key: "Control", code }));
  return e.defaultPrevented;
})()`);

/** held-typed: your own messages typed during a turn wait in the "Your messages" list (the switch on); the same run with
 *  the queue setting off and on, as Send works during a turn in both. Every prompt of the scenario waits on a permission. */
function heldTypedCheck(queue) {
  return {
    name: queue ? "held-typed-queue" : "held-typed",
    modes: ["off"],
    scenario: path.join(SCENARIOS, "held-typed-scenario.mjs"),
    settings: { queueMidTurn: queue },
    sessionId: HISTORY_ID, // the switch is stored per session id; main accepts only a UUID
    async run(app) {
      const V = `views.get(${JSON.stringify(HISTORY_ID)})`;
      assert.equal(await app.ev(`queueMidTurn`), queue, "the queue setting");
      const rows = () => app.ev(`${V}.el.querySelectorAll(".held-row").length`);
      const head = () => app.ev(`${V}.el.querySelector('.held-group[data-kind="user"] .held-head')?.textContent ?? null`);
      const status = () => app.ev(`${V}.statusEl.textContent`);
      const users = () => app.ev(`[...${V}.log.querySelectorAll(":scope > .msg.user .body")].map((e) => e.textContent)`);
      const relays = () => app.ev(`${V}.log.querySelectorAll(":scope > .msg.relay").length`);
      const queued = () => app.ev(`${V}.queue.map((i) => i.prompt)`);
      const sendOff = () => app.ev(`${V}.sendBtn.disabled`);
      const enter = (text) => app.ev(`(() => { const v = ${V}; v.input.value = ${JSON.stringify(text)}; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      const click = (sel) => app.ev(`${V}.el.querySelector(${JSON.stringify(sel)}).click()`);
      const turn = async (text) => {
        await app.send(text); // its permission keeps the turn running
        await app.check(`${V}.prompting`, "a running turn");
        // the card sets the status line when it arrives: wait for it, so a later status text is not overwritten
        await app.check(`!!${V}.el.querySelector(".perm:not(.done) .opts button.primary")`, "the turn's permission card");
      };
      // answers permissions until nothing runs (with the queue on, the queued message's turn follows or joins this one)
      const end = async () => {
        await app.answerPermission();
        for (let i = 0; i < 8 && (await app.ev(`${V}.busy`)); i++) {
          if (await app.ev(`!!${V}.el.querySelector(".perm:not(.done) .opts button.primary")`)) await app.answerPermission();
          else await new Promise((r) => setTimeout(r, 150));
        }
        await app.idle();
      };

      await app.newSession();
      // the harness has no relay client (and window.api is frozen): the view's acknowledgement is recorded instead
      await app.ev(`(() => { window.__acks = []; ${V}.ackDiscarded = (id) => window.__acks.push(id); })()`);

      // 1. during a turn Send is enabled; a typed message is held (not queued), the box is empty
      await turn("Start.");
      assert.equal(await sendOff(), false, "Send is enabled during a turn");
      await enter("check the README");
      assert.equal(await head(), "Your messages (1)");
      assert.equal(await app.ev(`${V}.el.querySelector(".held-from").textContent`), "you");
      assert.deepEqual(await queued(), [], "the queue is empty");
      assert.equal(await app.ev(`${V}.input.value`), "", "the box is empty");
      await enter("second typed");
      assert.equal(await head(), "Your messages (2)");
      assert.deepEqual(await users(), ["Start."], "nothing was sent");
      // 2. the turn ends: nothing is released, no new turn
      await end();
      assert.equal(await rows(), 2, "the rows stay");
      assert.deepEqual(await users(), ["Start."], "no new turn started");
      assert.equal(await status(), "2 messages waiting for approval");
      assert.equal(await sendOff(), false, "idle: Send is enabled");
      // 3. approve: a turn starts; its bubble is your own message
      await click(".held-approve");
      await app.check(`${V}.log.querySelectorAll(":scope > .msg.user").length === 2`, "the approved message's turn");
      assert.deepEqual(await users(), ["Start.", "check the README"]);
      assert.equal(await relays(), 0, "no relay bubble");
      assert.equal(await rows(), 1);
      await end();
      // 4. closing asks about the held message of yours
      assert.equal(await app.ev(`closeQuestion([${JSON.stringify(HISTORY_ID)}])`), "This session has queued messages of yours that were not sent. Close and discard them?");
      // 6. ✕: gone, the line says so, nothing is acknowledged or remembered
      await click(".held-discard");
      assert.equal(await rows(), 0);
      assert.equal(await app.ev(`${V}.log.textContent.trim().endsWith("Discarded your message.")`), true);
      assert.deepEqual(await app.ev(`window.__acks`), [], "no acknowledgement");
      assert.equal(await app.ev(`${V}.discarded.size`), 0, "nothing in discarded");
      assert.equal(await app.ev(`closeQuestion([${JSON.stringify(HISTORY_ID)}])`), null, "nothing left to ask about");
      // 8. what Send refuses during a turn it still refuses
      await turn("Another.");
      await enter("/rename x");
      assert.equal(await status(), "Wait until Copilot finishes this turn.");
      assert.equal(await rows(), 0);
      assert.deepEqual(await queued(), []);
      await app.ev(`${V}.input.value = ""; ${V}.statusEl.textContent = ""`);
      // 7. the switch off: Send is as before this feature
      await click('.held-switch[data-kind="user"]');
      await app.check(`${V}.holdOn.user === false`, "the user switch off");
      if (queue) {
        assert.equal(await sendOff(), false);
        await enter("queued one");
        assert.deepEqual(await queued(), ["queued one"], "queued, not held");
        assert.equal(await rows(), 0);
      } else {
        assert.equal(await sendOff(), true, "Send is disabled");
        await enter("ignored");
        assert.equal(await rows(), 0);
        assert.deepEqual(await queued(), []);
      }
      await click('.held-switch[data-kind="user"]');
      await app.check(`${V}.holdOn.user === true`, "the user switch on");
      assert.equal(await sendOff(), false);
      await enter("last words");
      assert.equal(await head(), "Your messages (1)");
      await end();
      // 5. a view that comes back dead does not keep it: it is counted as discarded
      assert.equal(await rows(), 1);
      await app.ev(`api.closeSession(${JSON.stringify(HISTORY_ID)})`); // main opens the session again: session/load fails (scenario)
      await app.ev(`reopenView(${V})`, "the reopen");
      await app.check(`${V}.dead && !${V}.resuming`, "the dead view");
      // the runtime's refusal of the resume, worded by its JSON-RPC layer ("Request session.resume failed with message:
      // …")
      const dead = await app.ev(`${V}.log.textContent`);
      assert.match(dead, /Could not resume this session: (Request session\.resume failed with message: )?scripted load failure/, `the failure came from the runtime's resume: ${dead.slice(-300)}`);
      assert.equal((await app.ev(`${V}.log.textContent`)).includes("1 queued message(s) waiting for this session were discarded."), true);
      assert.equal(await rows(), 0);
      assert.equal(await app.ev(`${V}.held.length`), 0);
    },
  };
}

/** held-typed-delete: deleting a session counts the held typed message in the discard text (the view is dropped with it). */
const heldTypedDeleteCheck = {
  name: "held-typed-delete",
  modes: ["off"],
  scenario: path.join(SCENARIOS, "held-typed-scenario.mjs"),
  sessionId: HISTORY_ID,
  async run(app) {
    const V = `views.get(${JSON.stringify(HISTORY_ID)})`;
    await app.newSession();
    await app.send("Start."); // its permission keeps the turn running
    await app.check(`${V}.prompting`, "a running turn");
    await app.ev(`(() => { const v = ${V}; v.input.value = "keep this"; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
    assert.equal(await app.ev(`${V}.held.length`), 1);
    await app.answerPermission();
    await app.idle();
    assert.equal(await app.ev(`${V}.held.length`), 1, "still held");
    const res = await app.ev(`deleteOne({ sessionId: ${JSON.stringify(HISTORY_ID)}, cwd: ${V}.cwd, title: "t" })`);
    assert.equal(res.deleted, true);
    assert.equal(res.text.includes("1 queued message(s) waiting for it were discarded"), true, res.text);
  },
};

// ---------- cache keeper ----------
// The keeper's UI checks run against keeper-scenario.mjs: every turn reports 160000 tokens of context and writes a
// checkpoint whose cache expires 9 s later. With the leads below the keeper pings 3 s after a turn, counts down 4 s
// after the ping and compacts 2 s later. The compaction is Copilot's history.compact with the keeper's instructions
// (design 4.4); the scripted runtime logs the calls it gets (RUNTIME_LOG).
const KEEPER_SCENARIO = path.join(SCENARIOS, "keeper-scenario.mjs");
const KEEPER_COMPACT =
  "Ignore the messages that start with [keep-alive] and their one-dot replies. Quote verbatim the last other user message and your answer to it.";
const KEEPER_NOTICE = "Compacted automatically before the prompt cache expired (−4 messages)";
const KV = `views.get(${JSON.stringify(HISTORY_ID)})`;
const keeperChip = (app) => app.ev(`${KV}.keeperChip.hidden ? null : ${KV}.keeperText.textContent`);
/** The prompts the runtime took for the keeper's session, in order. */
const agentPrompts = (app) => promptsOf(app, HISTORY_ID);
/** The instructions of every history.compact the runtime got, in order. */
const compactions = () => runtimeCalls("session.history.compact").map((p) => p.customInstructions ?? "");
/** The prompts and answers the runtime stored for the keeper's session, in order: "user <text>" (a ping as "user
 *  ping"), "agent <text>". */
const agentTalk = (app) =>
  storedEvents(app, HISTORY_ID)
    .filter((e) => !e.agentId)
    .flatMap((e) => {
      if (e.type === "user.message") return [`user ${e.data.content.startsWith(KEEPALIVE_MARKER) ? "ping" : e.data.content}`];
      return e.type === "assistant.message" && e.data.content ? [`agent ${e.data.content}`] : [];
    });
const pingSent = (app) => until(async () => agentPrompts(app).some((p) => p.startsWith(KEEPALIVE_MARKER)), "the keep-alive ping", 7000);
const keeperSleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The chat's rows from your first message on (the "New session in" line before it left out): [class, text] of your
 *  messages, the answers (their text only, without the row's buttons and time), notices and errors. */
const CHAT_ROWS = `(() => {
  const rows = [...${KV}.log.querySelectorAll(":scope > .msg")];
  return rows.slice(rows.findIndex((e) => e.matches(".user"))).map((e) => [e.className, (e.querySelector(":scope > .body, :scope > .md") ?? e).textContent.trim()]);
})()`;
const chatRows = (app) => app.ev(CHAT_ROWS);

/** A keeper check: the keeper on with one ping by default, its leads and retries short (main's test hooks). */
const keeperCheck = (name, run, env = {}, pings = 1) =>
  withRuntimeLog({
    name,
    modes: ["off"],
    scenario: KEEPER_SCENARIO,
    sessionId: HISTORY_ID, // main reads the cache expiry of a UUID session only
    settings: { cacheKeeper: { enabled: true, pings, minContext: 50000 } },
    env: { COPILOT_RELAY_KEEPER_LEADS_MS: "6000,5000,3000,1000", COPILOT_RELAY_KEEPER_RETRY_MS: "200", ...env },
    run,
  });

/** "hello" answered and the session idle: the keeper's pause starts. */
async function keeperStart(app) {
  await app.newSession();
  await app.send("hello");
  await app.check(`[...${KV}.log.querySelectorAll(":scope > .msg.agent")].some((e) => e.textContent.includes("Answer to hello."))`, "the answer to hello");
  await app.idle();
}

const keeperChecks = [
  // The ping (2 s) or the countdown and compaction (3 s and 3.5 s) would fall between the two completions.
  // Check the actual order in the session log, including a positive check that the keeper replanned.
  ...["ping", "compact"].map((action) => keeperCheck(
    `keeper-subagents-${action}`,
    async (app) => {
      await app.newSession();
      await app.send("Run background tasks.");
      await app.check(`${KV}.statusEl.textContent === "Waiting for subagents…"`, "the prompt to leave work in the background");
      const actions = () => storedEvents(app, HISTORY_ID).flatMap((e) => {
        if (e.type === "subagent.completed") return ["done"];
        if (e.type === "tool.execution_start" && e.agentId) return ["tool"];
        if (e.type === "user.message" && e.data.content.startsWith(KEEPALIVE_MARKER)) return ["ping"];
        if (e.type === "session.compaction_start") return ["compact"];
        return [];
      });
      await until(async () => actions().includes(action), `the ${action} after the last subagent`, 8000);
      assert.deepEqual(actions(), ["done", "tool", "done", action]);
      assert.deepEqual(runtimeCalls("session.abort"), []);
    },
    { COPILOT_RELAY_KEEPER_LEADS_MS: "7000,6000,5500,1000", SCRIPTED_KEEPER_PING_WAIT_MS: "1500" },
    action === "ping" ? 1 : 0,
  )),
  // the ping is sent and stays out of the chat; the countdown follows, and Not now ends it without a compaction
  keeperCheck("keeper-ping-not-now", async (app) => {
    await keeperStart(app);
    await pingSent(app);
    await until(async () => (await keeperChip(app)) === "♻ Keeping the cache warm (1/1)", "the chip after the ping");
    // the countdown lasts 2 s: Not now is clicked in the same evaluation that sees it, what it shows captured there
    const seen = await app.check(
      `(() => {
        const v = ${KV};
        if (v.keeperChip.hidden || !v.keeperText.textContent.startsWith("⏳ Compacting in") || !document.querySelector("span.keeper-mark")) return null;
        const seen = { notNowHidden: v.keeperNotNow.hidden, rows: ${CHAT_ROWS} };
        v.el.querySelector("button.keeper-not-now").click();
        return seen;
      })()`,
      "the countdown chip and the ⏳ mark in the session list",
    );
    assert.equal(seen.notNowHidden, false, "Not now must be offered in the countdown");
    assert.deepEqual(seen.rows, [["msg user", "hello"], ["msg agent", "Answer to hello."]], "the ping must leave no row in the chat");
    await until(async () => (await keeperChip(app)) === null, "Not now to hide the chip");
    await keeperSleep(6000);
    assert.deepEqual(compactions(), [], "there must be no compaction after Not now");
    assert.equal(await keeperChip(app), null);
  }),
  // without Not now the keeper compacts: its notice is in the chat, Copilot's own reply line is not
  keeperCheck("keeper-compact", async (app) => {
    await keeperStart(app);
    await pingSent(app);
    await until(async () => compactions().includes(KEEPER_COMPACT), "the compaction");
    await app.check(`[...${KV}.log.querySelectorAll(":scope > .msg.system")].some((e) => e.textContent === ${JSON.stringify(KEEPER_NOTICE)})`, "the compaction notice");
    await until(async () => (await keeperChip(app)) === null, "the chip to go after the compaction");
    const rows = await chatRows(app);
    assert.deepEqual(rows, [["msg user", "hello"], ["msg agent", "Answer to hello."], ["msg system", KEEPER_NOTICE]]);
    assert.ok(!(await app.ev(`${KV}.log.textContent.includes("Compacted conversation history")`)), "Copilot's reply line must not be in the chat");
    assert.equal(compactions().length, 1);
    assert.ok(!agentPrompts(app).some((p) => p.startsWith("/compact")), "no /compact prompt");
  }),
  // a message sent while a ping runs waits for it, then goes out once and is answered
  keeperCheck(
    "keeper-prompt-waits",
    async (app) => {
      await keeperStart(app);
      await pingSent(app);
      await app.send("second"); // the ping waits 1.5 s before its answer
      assert.ok(!agentTalk(app).includes("agent ."), "second must be sent while the ping runs (before its answer)");
      // main holds second back until the ping's turn ended: the agent got it after the ping's answer
      await until(async () => agentPrompts(app).includes("second"), "second to reach the agent");
      assert.deepEqual(agentTalk(app).slice(0, 5), ["user hello", "agent Answer to hello.", "user ping", "agent .", "user second"], "second must reach the agent after the ping's answer");
      await app.check(`[...${KV}.log.querySelectorAll(":scope > .msg.agent")].some((e) => e.textContent.includes("Answer to second."))`, "the answer to second");
      await app.idle();
      const talk = agentTalk(app).slice(0, 6); // a next ping may follow 3 s after second's turn
      assert.deepEqual(talk, ["user hello", "agent Answer to hello.", "user ping", "agent .", "user second", "agent Answer to second."], "second must be answered once, after the ping");
      assert.equal(agentPrompts(app).filter((p) => p === "second").length, 1, "second must reach the agent once");
      const rows = await chatRows(app);
      assert.deepEqual(rows.filter(([c]) => c === "msg user"), [["msg user", "hello"], ["msg user", "second"]]);
      assert.deepEqual(rows.filter(([c]) => c === "msg error" || c === "msg system"), [], "there must be no notice or error");
    },
    { SCRIPTED_KEEPER_PING_WAIT_MS: "1500" },
  ),
  // the session's switch off: nothing follows the turn
  keeperCheck("keeper-switch-off", async (app) => {
    await app.newSession();
    await app.check(`${KV}.keeperSwitch.checked`, "the switch to be on");
    await app.ev(`${KV}.el.querySelector("input.keeper-switch").click()`);
    await app.check(`api.keeperGet(${JSON.stringify(HISTORY_ID)}).then((r) => r.optedOut === true)`, "the opt-out to be stored");
    await app.send("hello");
    await app.idle();
    await keeperSleep(8000);
    assert.deepEqual(agentPrompts(app), ["hello"], "nothing must be sent after hello");
    assert.equal(await keeperChip(app), null);
  }),
];

// --- the Communication panel (comms-*): a tree through a real broker. Every session lives in a folder named by a UUID,
// so its id is that UUID (the scripted runtime takes such a folder name as the id; main serves comms:get and
// comms:text for UUID session ids only).
const COMMS_SCENARIO = path.join(SCENARIOS, "comms-scenario.mjs");
const J = JSON.stringify;
const VC = (id) => `views.get(${J(id)})`;
const relayConnected = (id) => `(() => { const v = ${VC(id)}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`;
/** A new session in a new UUID folder of the launch, connected to the broker and idle; its id. */
async function commsSession(app, dir = app.dir) {
  const id = randomUUID();
  mkdirSync(path.join(dir, id));
  await app.startSession(path.join(dir, id));
  await app.check(`${relayConnected(id)} && !${VC(id)}.busy`, `session ${id} to connect to the broker`);
  return id;
}
/** Types text into the view's message box and presses Enter; resolves once its message is in the log, and (unless
 *  idle is false) once the turn has ended. */
async function commsSend(app, id, text, { idle = true } = {}) {
  const mine = `${VC(id)}.log.querySelectorAll(":scope > .msg.user").length`;
  const before = await app.ev(mine);
  await app.ev(`(() => { const v = ${VC(id)}; v.input.value = ${J(text)}; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
  await app.check(`${mine} > ${before}`, `the message to ${id} to be sent`);
  if (idle) await app.check(`!${VC(id)}.busy`, `the turn of ${id} to end`);
}
/** The parent asks for a child (create_session in a new UUID folder) and its card is approved: the child's view is
 *  open, connected, under the parent in the tree; its id. extra: more fields of the request (e.g. its agent). */
async function commsChild(app, parent, name, task, extra = {}, { command = null } = {}) {
  const id = randomUUID();
  mkdirSync(path.join(app.dir, id));
  await commsSend(app, parent, `create_session_json ${J({ name, task, folder: path.join(app.dir, id), ...extra })}`, { idle: false });
  const card = `[...${VC(parent)}.el.querySelectorAll(".perm.delegation")].at(-1)`;
  await app.check(`!!${card} && !${card}.classList.contains("done") && !${card}.querySelector(".opts button.primary").disabled`, `the card for ${name}`);
  // `command`: the child's own Copilot command, typed on the card (its own runtime: one per command, design D4)
  if (command != null) await app.ev(`(() => { const t = ${card}.querySelector(".pe-command"); t.value = ${J(command)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await app.ev(`${card}.querySelector(".opts button.primary").click()`);
  await app.check(`!!${VC(id)} && ${relayConnected(id)}`, `the view of ${name}`);
  await app.check(`!${VC(parent)}.busy && tree.parentOf.get(${J(id)}) === ${J(parent)}`, `${name} under its parent`);
  return id;
}
/** What the view's right-hand slot shows (the view must be the active one: a hidden view shows nothing). */
const slotOf = (app, id) => app.ev(`(() => {
  const v = ${VC(id)};
  return { kind: v.panelKind, activity: v.panel.checkVisibility(), comms: v.commsPanel.checkVisibility(), activityBtn: !v.activityBtn.hidden, commsBtn: !v.commsBtn.hidden };
})()`);
/** The graph's nodes in the view's Communication panel: id, classes, status line and whether that line shows whole. */
const graphNodes = (app, id) => app.ev(`[...${VC(id)}.commsBody.querySelectorAll(".cn")].map((n) => {
  const s = n.querySelector(".cn-status"), sr = s.getBoundingClientRect(), nr = n.getBoundingClientRect();
  return { id: n.dataset.id, cls: [...n.classList], name: n.querySelector(".cn-name").textContent, status: s.textContent,
    whole: s.scrollWidth <= s.clientWidth && sr.left >= nr.left && sr.right <= nr.right };
})`);
const nodeOf = async (app, view, id) => (await graphNodes(app, view)).find((n) => n.id === id);
/** The classes of the edge from → to in the view's graph (null: no such edge). */
const edgeClasses = (app, view, from, to) => app.ev(`${VC(view)}.commsBody.querySelector(${J(`.ce-lines > g[data-from="${from}"][data-to="${to}"]`)})?.getAttribute("class").split(" ") ?? null`);
const commsPart = (view, sel) => `${VC(view)}.commsBody.querySelector(${J(sel)})`;
/** Heights (px) of the Communication panel's parts. */
const commsHeights = (app, view) => app.ev(`(() => {
  const b = ${VC(view)}.commsBody, q = (s) => b.querySelector(s).getBoundingClientRect().height;
  return { body: b.clientHeight, graph: q(".comms-graph"), bar: q(".comms-split"), summary: q(".comms-summary"), log: q(".comms-log") };
})()`);
/** Drags the split bar dy px (negative: up) with the pointer, as you would; then waits for the layout. */
async function dragSplit(app, view, dy) {
  await app.ev(`(() => {
    const bar = ${commsPart(view, ".comms-split")}, r = bar.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const ev = (type, clientY) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY });
    bar.dispatchEvent(ev("pointerdown", y));
    document.body.dispatchEvent(ev("pointermove", y + ${dy} / 2));
    document.body.dispatchEvent(ev("pointermove", y + ${dy}));
    document.body.dispatchEvent(ev("pointerup", y + ${dy}));
  })()`);
  await frames(app);
}
/** A parent (the active view) with the Communication panel shown, and its children (names), created in order. */
async function commsTree(app, names) {
  const parent = await commsSession(app);
  const kids = [];
  for (const name of names) kids.push(await commsChild(app, parent, name, `Do the ${name} part.`));
  await activate(app, parent);
  return { parent, kids };
}

const commsChecks = [
  {
    // the Communication item only while the session belongs to a tree; the Panel menu's items switch the slot and
    // exactly one of the two panels shows; the shown one's button collapses it; the choice is stored and comes back
    // after a relaunch (also over Activity, which the session has too)
    name: "comms-switch",
    modes: ["all"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const parent = await commsSession(app);
      await commsSend(app, parent, "work");
      await app.check(`!!${VC(parent)}.panelBody.firstElementChild`, "an Activity entry");
      await frames(app);
      assert.deepEqual(await slotOf(app, parent), { kind: "activity", activity: true, comms: false, activityBtn: true, commsBtn: false }, "no tree: Activity only, no Communication button");
      const kid = await commsChild(app, parent, "helper", "Help.");
      await activate(app, parent);
      assert.deepEqual(await slotOf(app, parent), { kind: "activity", activity: true, comms: false, activityBtn: true, commsBtn: true }, "a child: the Communication button, Activity still chosen");

      await app.ev(`${VC(parent)}.commsBtn.click()`);
      await frames(app);
      assert.deepEqual(await slotOf(app, parent), { kind: "comms", activity: false, comms: true, activityBtn: true, commsBtn: true }, "Communication switches the slot");
      await app.check(`${VC(parent)}.commsBody.querySelectorAll(".cn").length === 2`, "the graph of parent and child");
      assert.equal(JSON.parse(await storedUi(app)).slotDefault.tenant, "comms", "the choice is stored as the default");
      await app.ev(`${VC(parent)}.activityBtn.click()`);
      await frames(app);
      assert.deepEqual(await slotOf(app, parent), { kind: "activity", activity: true, comms: false, activityBtn: true, commsBtn: true }, "Activity switches back");
      assert.equal(JSON.parse(await storedUi(app)).slotDefault.tenant, "activity");
      await app.ev(`${VC(parent)}.commsBtn.click()`);
      await frames(app);
      assert.equal((await slotOf(app, parent)).comms, true, "Communication again");
      // the shown panel's button collapses it (nothing shows) and brings it back
      await app.ev(`${VC(parent)}.commsBtn.click()`);
      await frames(app);
      assert.deepEqual(await slotOf(app, parent), { kind: "comms", activity: false, comms: false, activityBtn: true, commsBtn: true }, "collapsed");
      await app.ev(`${VC(parent)}.commsBtn.click()`);
      await frames(app);
      assert.deepEqual(await slotOf(app, parent), { kind: "comms", activity: false, comms: true, activityBtn: true, commsBtn: true }, "shown again");

      // the child's view follows the stored choice (it has no Activity entry)
      await activate(app, kid);
      assert.deepEqual(await slotOf(app, kid), { kind: "comms", activity: false, comms: true, activityBtn: false, commsBtn: true }, "the child shows Communication");

      // relaunched (a new broker with the same state files): the parent's replay has its Activity entry again, the
      // stored choice wins
      await app.close({ keep: true });
      const again = await launch({ scenario: COMMS_SCENARIO, dir: app.dir, broker: true });
      try {
        assert.equal(await again.ev("ui.slotDefault.tenant"), "comms", "the choice read back");
        await again.ev(`openSession({ sessionId: ${J(parent)}, cwd: ${J(path.join(app.dir, parent))} })`, "the parent to reopen");
        await again.check(`(() => { const v = ${VC(parent)}; return v && !v.busy && !v.resuming && !!v.panelBody.firstElementChild; })()`, "the replay");
        await again.check(`tree.parentOf.get(${J(kid)}) === ${J(parent)}`, "the link from the broker");
        await again.check(`${VC(parent)}.panelKind === "comms"`, "Communication in the slot");
        await frames(again);
        assert.deepEqual(await slotOf(again, parent), { kind: "comms", activity: false, comms: true, activityBtn: true, commsBtn: true }, "after the relaunch");
      } finally {
        await again.close();
      }
    },
  },
  {
    // the slot's tenant and its hidden state are kept per session: a choice in one session leaves the other as it
    // was; a session without its own state follows the default (the last header button or hiding), and everything
    // comes back after a relaunch
    name: "slot-per-session",
    modes: ["all"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { parent, kids: [kid] } = await commsTree(app, ["helper"]);
      for (const id of [kid, parent]) await commsSend(app, id, "work"); // both have an Activity entry and Communication
      const state = (id) => app.ev(`(() => { const v = ${VC(id)}; return { kind: v.panelKind, collapsed: v.row.classList.contains("collapsed") }; })()`);
      const stored = async () => JSON.parse((await app.ev(`localStorage.getItem("copilot-sessions.changes-sessions.v1")`)) ?? "{}");
      await activate(app, parent);
      await frames(app);
      assert.deepEqual(await state(parent), { kind: "activity", collapsed: false }, "A: the default, Activity");
      await app.ev(`${VC(parent)}.commsBtn.click()`);
      await frames(app);
      assert.deepEqual(await state(parent), { kind: "comms", collapsed: false }, "A chose Communication");
      assert.deepEqual((await stored())[parent]?.slot, { tenant: "comms", hidden: false }, "A's choice stored under its id");
      // B follows the default, which the choice moved
      await activate(app, kid);
      await frames(app);
      assert.equal(await app.ev(`${VC(kid)}.slot().own`), false, "B has no state of its own yet");
      // B chooses Activity, then hides: A is untouched
      await app.ev(`${VC(kid)}.activityBtn.click()`);
      await frames(app);
      assert.deepEqual(await state(kid), { kind: "activity", collapsed: false }, "B chose Activity: A's Communication did not move it");
      await app.ev(`${VC(kid)}.panelClose.click()`);
      await frames(app);
      assert.deepEqual(await state(kid), { kind: "activity", collapsed: true }, "B hidden");
      assert.deepEqual(await state(parent), { kind: "comms", collapsed: false }, "A still Communication, not collapsed");
      assert.deepEqual((await stored())[kid]?.slot, { tenant: "activity", hidden: true }, "B's state stored");
      assert.deepEqual(await app.ev("ui.slotDefault"), { tenant: "activity", hidden: true }, "the hiding updated the default");
      assert.equal(await app.ev(`"rightPanel" in JSON.parse(localStorage.getItem(UI_KEY)) || "panelCollapsed" in JSON.parse(localStorage.getItem(UI_KEY))`), false, "the old global keys are gone");

      await app.close({ keep: true });
      const again = await launch({ scenario: COMMS_SCENARIO, dir: app.dir, broker: true });
      try {
        for (const id of [parent, kid]) await again.ev(`openSession({ sessionId: ${J(id)}, cwd: ${J(path.join(app.dir, id))} })`, "the session to reopen");
        await again.check(`[${J(parent)}, ${J(kid)}].every((id) => { const v = views.get(id); return v && !v.busy && !v.resuming && !!v.panelBody.firstElementChild && tree.parentOf.get(${J(kid)}) === ${J(parent)}; })`, "both replayed, linked");
        await activate(again, parent);
        await frames(again);
        const at = (id) => again.ev(`(() => { const v = ${VC(id)}; return { kind: v.panelKind, collapsed: v.row.classList.contains("collapsed") }; })()`);
        assert.deepEqual(await at(parent), { kind: "comms", collapsed: false }, "A after the relaunch");
        assert.deepEqual(await at(kid), { kind: "activity", collapsed: true }, "B after the relaunch");
        // a session opened now has no state of its own: the default (the hiding in B)
        const third = await commsSession(again);
        assert.deepEqual(await again.ev(`${VC(third)}.slot()`), { tenant: "activity", hidden: true, own: false }, "a new session follows the default");
        assert.equal(await again.ev(`${VC(third)}.row.classList.contains("collapsed")`), true, "and shows it hidden");
      } finally {
        await again.close();
      }
    },
  },
  {
    // a parent with two children through a real broker: three nodes; a child working on its task (a permission it
    // waits on) has the working state, its clock in full on its status line, and the parent's edge to it in progress;
    // its report_result turns it into waiting for a task and adds a report row, whose expansion fetches the whole text
    name: "comms-graph-e2e",
    modes: ["off"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const parent = await commsSession(app);
      const slow = await commsChild(app, parent, "log-analyst", `Analyse the logs ${SLOW}`);
      await app.check(`${VC(slow)}.busy && !!${VC(slow)}.el.querySelector(".perm:not(.done)")`, "the slow child at work");
      const quick = await commsChild(app, parent, "migration-writer", "Write the migration.");
      await app.check(`!${VC(quick)}.busy`, "the quick child's task done");
      await activate(app, parent);
      assert.deepEqual(await slotOf(app, parent), { kind: "comms", activity: false, comms: true, activityBtn: false, commsBtn: true }, "Communication in the slot (mode off: no Activity)");
      await app.check(`${VC(parent)}.commsBody.querySelectorAll(".cn").length === 3`, "three nodes");
      const nodes = await graphNodes(app, parent);
      assert.deepEqual(nodes.map((n) => n.id).sort(), [parent, slow, quick].sort(), "the parent and its two children");
      assert.ok(nodes.every((n) => !n.cls.includes("outside")), "all in the tree");
      assert.ok(nodes.find((n) => n.id === parent).cls.includes("current"), "the parent's node is the current one");
      const relayNames = await app.ev(`[${J(parent)}, ${J(slow)}, ${J(quick)}].map((id) => views.get(id).relayName)`);
      assert.match(relayNames[1], /^log-analyst-/);
      assert.deepEqual(nodes.map((n) => n.name).sort(), [...relayNames].sort(), "the relay names");

      // the slow child works: its clock first and whole, ticking; the parent's edge to it in progress
      await app.check(`!!${commsPart(parent, `.cn[data-id="${slow}"].st-working`)}`, "the working child");
      const working = await nodeOf(app, parent, slow);
      assert.match(working.status, /^\d+:\d\d working$/, `the status line: ${working.status}`);
      assert.equal(working.whole, true, `the status line shows whole: ${working.status}`);
      await until(async () => (await nodeOf(app, parent, slow)).status !== working.status, "the clock to tick");
      assert.ok((await edgeClasses(app, parent, parent, slow)).includes("live-in-progress"), "the parent's edge to the working child");
      // the quick child did its task without a report: the parent waits for it
      const quickNode = await nodeOf(app, parent, quick);
      assert.match(quickNode.status, /^\d+:\d\d report due$/, `the quick child's status: ${quickNode.status}`);
      assert.equal(quickNode.whole, true);
      assert.ok((await edgeClasses(app, parent, quick, parent)).includes("live-waiting-report"));
      const taskRows = await app.ev(`[...${VC(parent)}.commsBody.querySelectorAll(".cl-row.k-task")].length`);
      assert.equal(taskRows, 2, "a task row per child");

      // the work ends and the child reports (a text longer than the preview)
      await app.ev(`${VC(slow)}.el.querySelector(".perm:not(.done) .opts button.primary").click()`);
      await app.check(`!${VC(slow)}.busy`, "the slow child's turn to end");
      const report = `Found three issues in the logs. ${words(12, "The cache leaks under load and the retries pile up.")} End of report.`;
      assert.ok(report.length > 400);
      await commsSend(app, slow, `report_result ${report}`);
      await app.check(`!!${commsPart(parent, `.cn[data-id="${slow}"].st-waiting-task`)}`, "the reported child waits for a task");
      assert.equal((await edgeClasses(app, parent, parent, slow)).includes("live-in-progress"), false, "no task in progress any more");
      const row = `${commsPart(parent, ".cl-row.k-report")}`;
      await app.check(`!!${row}`, "the report row");
      const preview = await app.ev(`${row}.querySelector(".cl-text").textContent`);
      assert.ok(preview.endsWith("…") && preview.length < report.length && report.startsWith(preview.slice(0, -1)), `the preview: ${preview}`);
      assert.equal(await app.ev(`${row}.querySelector(".cl-route").textContent`), `${relayNames[1]} → ${relayNames[0]}`);
      await app.ev(`${row}.click()`);
      await app.check(`${row}.classList.contains("open") && ${row}.querySelector(".cl-text").textContent === ${J(report)}`, "the whole report in the expanded row");
    },
  },
  {
    // dragging the bar between graph and log changes the split and stores it (every view of the tree takes it); each
    // part keeps at least 120 px however far it is dragged
    name: "comms-split",
    modes: ["off"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { parent, kids } = await commsTree(app, ["helper"]);
      await app.check(`${VC(parent)}.commsBody.querySelectorAll(".cn").length === 2`, "the graph");
      await frames(app);
      const start = await commsHeights(app, parent);
      const total = start.body - start.bar - start.summary;
      assert.ok(total >= 300, `room for both parts: ${total} px`);
      assert.equal(await app.ev("ui.commsSplitSet"), false, "not dragged yet");
      const dy = start.graph - 60 >= 140 ? -60 : 60; // within the limits from where the graph starts
      await dragSplit(app, parent, dy);
      const moved = await commsHeights(app, parent);
      assert.ok(Math.abs(moved.graph - (start.graph + dy)) <= 1, `the graph follows the bar (no jump where it was grabbed): ${start.graph} → ${moved.graph}`);
      const split = await app.ev("ui.commsSplit");
      assert.ok(Math.abs(split - moved.graph / total) < 0.01, `the share ${split} for ${moved.graph} of ${total} px`);
      const stored = JSON.parse(await storedUi(app));
      assert.deepEqual([stored.commsSplit, stored.commsSplitSet], [split, true], "stored");
      // far up and far down: each part keeps its 120 px
      for (const dy of [-2000, 4000]) {
        await dragSplit(app, parent, dy);
        const h = await commsHeights(app, parent);
        assert.ok(h.graph >= 119.5 && h.log >= 119.5, `dragged ${dy} px: graph ${h.graph}, log ${h.log}`);
        assert.ok(Math.abs(h.graph + h.log - total) <= 2, `the two parts fill the panel: ${h.graph} + ${h.log} of ${total}`);
      }
      const last = await commsHeights(app, parent);
      assert.ok(Math.abs(last.log - 120) <= 1, `the log at its minimum: ${last.log}`);
      // the child's view of the same tree takes the stored split
      await activate(app, kids[0]);
      await frames(app);
      assert.ok(Math.abs((await commsHeights(app, kids[0])).graph - last.graph) <= 1, "the same split in the child's view");
    },
  },
  {
    // a narrow window: the panel is a drawer over the log; a tree too big for it scrolls in the graph area, its labels
    // keep the UI font (size and family)
    name: "comms-narrow",
    modes: ["off"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { parent } = await commsTree(app, ["first-helper", "second-helper", "third-helper"]);
      await app.resize(620, 520);
      await frames(app);
      const P = VC(parent);
      assert.equal(await app.ev(`${P}.isNarrow()`), true, "the narrow layout");
      assert.equal((await slotOf(app, parent)).comms, false, "the drawer closed");
      await app.ev(`${P}.commsBtn.click()`);
      await frames(app);
      assert.deepEqual(await slotOf(app, parent), { kind: "comms", activity: false, comms: true, activityBtn: false, commsBtn: true }, "Communication opens the drawer");
      const over = await app.ev(`(() => {
        const v = ${P}, p = v.commsPanel.getBoundingClientRect(), r = v.row.getBoundingClientRect();
        return { position: getComputedStyle(v.commsPanel).position, right: p.right === r.right, logWidth: v.log.offsetWidth === v.row.clientWidth, width: Math.round(p.width) };
      })()`);
      assert.deepEqual(over, { position: "absolute", right: true, logWidth: true, width: 280 }, "the drawer over the log");
      await app.check(`${P}.commsBody.querySelectorAll(".cn").length === 4`, "four nodes");
      await frames(app);
      const fit = await app.ev(`(() => {
        const g = ${P}.commsBody.querySelector(".comms-graph"), body = getComputedStyle(document.body);
        const ui = parseFloat(body.fontSize);
        const labels = [...g.querySelectorAll(".cn-name, .cn-status, .ce-label text")].filter((e) => e.checkVisibility());
        const small = labels.filter((e) => parseFloat(getComputedStyle(e).fontSize) < ui - 0.01).map((e) => e.textContent + " " + getComputedStyle(e).fontSize);
        const family = labels.filter((e) => getComputedStyle(e).fontFamily !== body.fontFamily).map((e) => e.textContent + " " + getComputedStyle(e).fontFamily);
        const widths = [...g.querySelectorAll(".cn")].map((n) => n.getBoundingClientRect().width);
        return { ui, labels: labels.length, small, family, minWidth: Math.min(...widths), scrolls: g.scrollHeight > g.clientHeight + 1 || g.scrollWidth > g.clientWidth + 1, overflow: getComputedStyle(g).overflow };
      })()`);
      assert.ok(fit.labels >= 8, `labels found: ${fit.labels}`);
      assert.deepEqual(fit.small, [], `no label below the UI font (${fit.ui} px)`);
      assert.deepEqual(fit.family, [], "every label in the UI font");
      assert.ok(fit.minWidth >= 139.5, `boxes at least 140 px wide: ${fit.minWidth}`);
      assert.equal(fit.scrolls, true, "the graph area scrolls");
      assert.equal(fit.overflow, "auto");
      // its button closes the drawer again
      await app.ev(`${P}.commsBtn.click()`);
      await frames(app);
      assert.equal((await slotOf(app, parent)).comms, false, "the drawer closed");
    },
  },
  {
    // sessions of one tree show the same graph: opening a child from the parent's graph (double click) shows the same
    // nodes at once, from the cache (no fetch, no node removed or redrawn); a released child loses its Communication
    // button and falls back to Activity, while the parent's graph marks it released
    name: "comms-same-tree",
    modes: ["all"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { parent, kids: [kid, other] } = await commsTree(app, ["helper", "second-helper"]);
      // an Activity entry in both: Communication is the stored choice, not the only panel there is
      for (const id of [kid, parent]) await commsSend(app, id, "work");
      await activate(app, parent);
      await app.ev(`${VC(parent)}.commsBtn.click()`);
      await app.check(`ui.slotDefault.tenant === "comms" && ${VC(parent)}.panelKind === "comms"`, "Communication chosen");
      await app.check(`${VC(parent)}.commsBody.querySelectorAll(".cn").length === 3`, "the parent's graph");
      // (and no refetch after a links change still due)
      await app.check(`!commsFetching.size && !commsSoon.size && !commsStale.size && !!commsByRoot.get(${J(`cli:${parent}`)})?.events`, "the tree's log fetched");
      await frames(app);
      const ids = (await graphNodes(app, parent)).map((n) => n.id).sort();
      // watch the child's panel from here on: a node removed (its first draw only adds them) or a note over the log
      await app.ev(`(() => {
        window.__entry = commsByRoot.get(${J(`cli:${parent}`)});
        window.__mutations = [];
        window.__watch = new MutationObserver((list) => {
          for (const m of list) {
            for (const n of m.removedNodes) if (n.nodeType === 1 && (n.matches(".cn") || n.querySelector(".cn"))) __mutations.push("removed " + n.className);
            for (const n of m.addedNodes) if (n.nodeType === 1 && n.matches(".cl-note")) __mutations.push("note " + n.textContent);
          }
        });
        __watch.observe(${VC(kid)}.commsBody, { childList: true, subtree: true });
        return true;
      })()`);
      await app.ev(`${commsPart(parent, `.cn[data-id="${kid}"]`)}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
      await app.check(`activeId === ${J(kid)}`, "the child's view active");
      await frames(app);
      await frames(app);
      const kidSlot = await slotOf(app, kid);
      assert.deepEqual(kidSlot, { kind: "comms", activity: false, comms: true, activityBtn: true, commsBtn: true }, "the child shows Communication too");
      const kidNodes = await graphNodes(app, kid);
      assert.deepEqual(kidNodes.map((n) => n.id).sort(), ids, "the same nodes");
      assert.ok(kidNodes.find((n) => n.id === kid).cls.includes("current"), "the child's own node highlighted");
      assert.ok(!kidNodes.find((n) => n.id === parent).cls.includes("current"));
      assert.equal(await app.ev(`commsByRoot.get(${J(`cli:${parent}`)}) === __entry && !commsFetching.size`), true, "no fetch: the tree's cached log");
      assert.deepEqual(await app.ev("(__watch.disconnect(), __mutations)"), [], "no node removed, no note in the child's panel");
      assert.equal(await app.ev(`!!${commsPart(kid, ".cl-note")}`), false, "no note over the log");

      // the parent releases the child: its Communication button goes, Activity holds the slot
      await activate(app, parent);
      const kidName = await app.ev(`${VC(kid)}.relayName`);
      await commsSend(app, parent, `release_session ${kidName}`, { idle: false });
      await app.check(`!!${VC(parent)}.el.querySelector(".perm.link:not(.done)")`, "the release card");
      await app.ev(`${VC(parent)}.el.querySelector(".perm.link:not(.done) .opts button.primary").click()`);
      await app.check(`tree.parentOf.get(${J(kid)}) == null`, "the child released");
      await app.check(`${VC(kid)}.panelKind === "activity"`, "the child falls back to Activity");
      await activate(app, kid);
      assert.deepEqual(await slotOf(app, kid), { kind: "activity", activity: true, comms: false, activityBtn: true, commsBtn: false }, "the released child: Activity, no Communication button");
      assert.equal(await app.ev("ui.slotDefault.tenant"), "comms", "the stored default stays");
      // the parent keeps its tree (the other child) and shows the released one apart
      await activate(app, parent);
      assert.equal((await slotOf(app, parent)).comms, true, "the parent still shows Communication");
      await app.check(`!!${commsPart(parent, `.cn.released[data-id="${kid}"]`)}`, "the released child marked in the parent's graph");
      assert.ok((await graphNodes(app, parent)).some((n) => n.id === other && !n.cls.includes("outside")), "the other child still in the tree");
    },
  },
  {
    // the panel follows the broker after its first load: the root's view closed (its online state comes from the
    // broker's peers, it has no link) turns its node closed in a child's panel; a child forgotten by the broker (a
    // delete) leaves the graph and the log with its events
    name: "comms-refresh",
    modes: ["off"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { parent, kids: [kid, other] } = await commsTree(app, ["helper", "second-helper"]);
      const otherName = await app.ev(`${VC(other)}.relayName`);
      await activate(app, kid);
      await app.check(`${VC(kid)}.commsBody.querySelectorAll(".cn").length === 3`, "the child's graph");
      await app.check(`!!${commsPart(kid, `.cn[data-id="${parent}"]:not(.st-closed)`)}`, "the open root not closed");
      // the routes of the log's rows (the relay's notices to the parent name the child in their text, not their route)
      const routes = () => app.ev(`[...${VC(kid)}.commsBody.querySelectorAll(".cl-row .cl-route")].map((r) => r.textContent)`);
      assert.ok((await routes()).some((t) => t.includes(otherName)), "the other child's task row");

      // the root's view closes (only it): its node turns closed from the broker's fresh peers
      await app.ev(`closeViews([${J(parent)}])`);
      await app.check(`!views.has(${J(parent)})`, "the root's view to close");
      await app.check(`!!${commsPart(kid, `.cn[data-id="${parent}"].st-closed`)}`, "the closed root's node closed");

      // the other child is closed and forgotten (as a delete does): its node and its rows go
      await app.ev(`closeViews([${J(other)}])`);
      await app.check(`!views.has(${J(other)})`, "the other child's view to close");
      await app.ev(`api.forgetLinks([${J(`cli:${other}`)}])`);
      await app.check(`tree.parentOf.get(${J(other)}) === undefined`, "the forgotten child out of the links");
      await app.check(`!${commsPart(kid, `.cn[data-id="${other}"]`)}`, "the forgotten child's node to go");
      const left = await routes();
      assert.equal(left.some((t) => t.includes(otherName)), false, `no row of the forgotten child: ${JSON.stringify(left)}`);
      assert.deepEqual((await graphNodes(app, kid)).map((n) => n.id).sort(), [parent, kid].sort(), "the root and the child left");
    },
  },
  {
    // a failed load: "Loading…" only for the first one, then the failure stays on screen; one timed retry, after it no
    // fetch while no panel shows the tree; a panel back on screen fetches again (at most every 5 s) keeping the failure
    // (or the older broker's note) shown until the answer comes. No broker and the relay off: every load fails.
    name: "comms-fetch-retry",
    modes: ["off"],
    async run(app) {
      const id = await app.newSession();
      const root = `cli:${id}`;
      const V0 = VC(id);
      await app.ev(`(() => {
        window.__starts = [];
        window.__sets = [];
        const fetch0 = fetchComms;
        window.fetchComms = (k) => { if (k === ${J(root)} && !commsFetching.has(k)) __starts.push(Date.now()); return fetch0(k); };
        const set0 = commsByRoot.set.bind(commsByRoot);
        commsByRoot.set = (k, v) => { if (k === ${J(root)}) __sets.push(["loading", "error", "unsupported", "events"].find((x) => x in v)); return set0(k, v); };
        setLinks({ links: [{ key: ${J(root)}, parent: null, name: "root", createdAt: 1 }, { key: "cli:fake-child", parent: ${J(root)}, name: "fake-child", createdAt: 2 }] });
        return true;
      })()`);
      await app.check(`!${V0}.commsBtn.hidden`, "the Communication button");
      if ((await app.ev(`${V0}.panelKind`)) !== "comms") await app.ev(`${V0}.commsBtn.click()`);
      await app.check(`${V0}.commsPanel.checkVisibility()`, "the panel on screen");
      await app.check(`!!commsByRoot.get(${J(root)})?.error && !commsFetching.size`, "the first load to fail");
      const note = () => app.ev(`${commsPart(id, ".cl-note")}?.textContent ?? null`);
      await app.check(`${commsPart(id, ".cl-note")}?.textContent.startsWith("Could not load the message history")`, "the failure shown");
      // off the screen: the one retry in 5 s, then nothing
      await app.ev(`${V0}.hidePanel()`);
      await frames(app);
      assert.equal(await app.ev(`${V0}.commsPanel.checkVisibility()`), false, "the panel collapsed");
      await keeperSleep(6500);
      assert.equal(await app.ev("__starts.length"), 2, "the first load and one retry");
      await keeperSleep(6000);
      assert.equal(await app.ev("__starts.length"), 2, "no fetch after the retry");
      assert.deepEqual(await app.ev("__sets"), ["loading", "error", "error"], "Loading… only for the first load");

      // back on screen: one fetch, the failure stays shown while it runs
      const back = await app.ev(`(() => {
        ${V0}.togglePanel();
        drawComms();
        const e = commsByRoot.get(${J(root)});
        return { starts: __starts.length, fetching: commsFetching.has(${J(root)}), error: !!e.error, loading: !!e.loading, note: ${commsPart(id, ".cl-note")}?.textContent ?? null };
      })()`);
      assert.equal(back.starts, 3, "a panel on screen fetches the old failure again");
      assert.deepEqual([back.fetching, back.error, back.loading], [true, true, false], "the failure kept while it runs");
      assert.match(back.note ?? "", /^Could not load the message history/);
      await app.check("!commsFetching.size", "its answer");
      assert.match((await note()) ?? "", /^Could not load the message history/);
      await keeperSleep(6000);
      assert.ok((await app.ev("__starts.length")) <= 4, "no timed retry after a later failure (a draw may fetch every 5 s)");

      // an older broker's note stays shown while a panel on screen asks again
      await app.check("!commsFetching.size", "no fetch running");
      const old = await app.ev(`(() => {
        commsByRoot.set(${J(root)}, { unsupported: true, at: Date.now() - 6000 });
        const before = __starts.length;
        drawComms();
        const e = commsByRoot.get(${J(root)});
        const n = ${commsPart(id, ".cl-note")};
        return { started: __starts.length - before, fetching: commsFetching.has(${J(root)}), unsupported: !!e.unsupported, loading: !!e.loading, note: n?.textContent ?? null, hint: !!n?.classList.contains("hint") };
      })()`);
      assert.deepEqual(old, { started: 1, fetching: true, unsupported: true, loading: false, note: await app.ev("CommsView.OLD_BROKER"), hint: true }, "the note kept while it runs");
      assert.ok(!(await app.ev("__sets")).slice(1).includes("loading"), "never Loading… again");
    },
  },
  {
    // a click on the split bar without a drag keeps the graph's auto height (nothing stored); a drag stores the share;
    // a double click gives the graph its needed height again
    name: "comms-split-click",
    modes: ["off"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { parent } = await commsTree(app, ["helper"]);
      await app.check(`${VC(parent)}.commsBody.querySelectorAll(".cn").length === 2`, "the graph");
      await frames(app);
      const auto = (await commsHeights(app, parent)).graph;
      await dragSplit(app, parent, 0);
      await dragSplit(app, parent, 2); // under 3 px: still a click
      assert.equal(await app.ev("ui.commsSplitSet"), false, "a click stores no split");
      assert.equal((JSON.parse(await storedUi(app)) ?? {}).commsSplitSet ?? false, false, "nothing stored");
      assert.ok(Math.abs((await commsHeights(app, parent)).graph - auto) <= 1, "the graph keeps its auto height");
      await dragSplit(app, parent, auto - 80 >= 140 ? -80 : 80); // within the limits from the auto height
      assert.equal(await app.ev("ui.commsSplitSet"), true, "a drag stores the split");
      const dragged = (await commsHeights(app, parent)).graph;
      assert.ok(Math.abs(dragged - auto) > 40, `the graph follows the drag: ${auto} → ${dragged}`);
      await app.ev(`${commsPart(parent, ".comms-split")}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
      await frames(app);
      await frames(app);
      assert.equal(await app.ev("ui.commsSplitSet"), false, "a double click: auto again");
      assert.equal(JSON.parse(await storedUi(app)).commsSplitSet, false, "stored");
      assert.ok(Math.abs((await commsHeights(app, parent)).graph - auto) <= 1, "the graph's needed height again");
    },
  },
];

// ---------- the reply fallback (docs/superpowers/specs/2026-11-27-relay-fallback-design.md) ----------
// A delegated child whose agent ("limited", see fallback-scenario.mjs) has no relay tools: the app tells it in its
// prompt that its last message is forwarded, and forwards it to the parent as its report (after Send on a card, or at
// once with the approval off). Parent and child sit in UUID folders: main keeps the switch and the pending forwards
// per session id, and reads the agent's tools from the session's history, which it does only for a UUID.
const FALLBACK_SCENARIO = path.join(SCENARIOS, "fallback-scenario.mjs");
/** Known failure on the SDK path: a delegated child's first prompt gets no note, as main reads the agent's tools from
 *  events.jsonl, which Copilot writes only from the first turn on (or the disconnect of a named session). */
/** The prompts the scripted runtime took for the session (as sent: with the note, the wrapper). A delegated child's
 *  final name goes through name.set, not as a /rename prompt. */
const promptsIn = (app, id) => promptsOf(app, id);
/** The texts of the held replies of children in the view. */
const childReplies = (app, id) => app.ev(`[...${VC(id)}.el.querySelectorAll('.held-group[data-kind="child"] .held-text')].map((e) => e.title || e.textContent.trim())`);
/** The view's forward cards: their question, the reply's full text, the line under them. */
const forwardCards = (app, id) => app.ev(`[...${VC(id)}.el.querySelectorAll(".fallback-card")].map((c) => ({
  head: c.querySelector(".held-head").textContent,
  text: c.querySelector(".held-text").title,
  line: c.querySelector(".fallback-line")?.textContent ?? null,
}))`);
const systemLines = (app, id) => app.ev(`[...${VC(id)}.log.querySelectorAll(":scope > .msg.system")].map((e) => e.textContent)`);
const bubbleTexts = (app, id) => app.ev(`[...${VC(id)}.log.querySelectorAll(":scope > .msg.user, :scope > .msg.relay")].map((e) => (e.querySelector(".body") ?? e).textContent)`);
const sentLine = (to) => `Sent this reply to "${to}" as its report (no relay tools).`;
const askedCard = (to) => `This session has no relay tools. Send this reply to "${to}" as its report?`;
/** A parent asks for a child running agent (omitted: the default agent) on task; the child's turn starts at once. */
async function fallbackChild(app, { task = FB.TASK, agent = "limited", command = null } = {}) {
  const parent = await commsSession(app);
  const child = await commsChild(app, parent, "kid", task, agent ? { agent } : {}, { command });
  return { parent, child, parentName: await app.ev(`${VC(parent)}.relayName`), childDir: path.join(app.dir, child) };
}
/** The child's prompts: the first one ends with the note naming the parent (a report), and its bubble does not show it. */
async function assertNoted(app, { child, childDir, parentName }) {
  const [first] = promptsIn(app, child);
  assert.ok(first.endsWith(`\n\n${fallbackNote({ toName: parentName, kind: "report" })}`), `the note at the end of the first prompt: ${first}`);
  const bubbles = await bubbleTexts(app, child);
  assert.ok(bubbles[0]?.includes("Count the files"), `the task's bubble: ${JSON.stringify(bubbles)}`);
  for (const t of bubbles) assert.ok(!t.includes(NOTE_MARK) && !t.includes("cannot use the relay tools"), `a bubble shows the note: ${t}`);
}
const answerPermissionIn = async (app, id) => {
  await app.check(`!!${VC(id)}.el.querySelector(".perm:not(.done) .opts button.primary")`, "a permission card");
  await app.ev(`${VC(id)}.el.querySelector(".perm:not(.done) .opts button.primary").click()`);
};
const settle = () => new Promise((r) => setTimeout(r, 600)); // a forward or a card would have come by now
/** fallback-midturn and fallback-replay: the queue on, the child's first turn waits for a permission, an unlinked
 *  session's message is approved in the child meanwhile and delivered mid-turn; the chain (first prompt, the delivered
 *  message, the continue prompt) ends with one card, to the parent. */
async function midTurnCard(app) {
  assert.equal(await app.ev("queueMidTurn"), true, "the queue setting");
  const other = await commsSession(app);
  const s = await fallbackChild(app, { task: FB.TASK_WAIT });
  const { child, childDir, parentName } = s;
  await app.check(`!!${VC(child)}.el.querySelector(".perm:not(.done) .opts button.primary") && ${VC(child)}.prompting`, "the child's turn waiting for its permission");
  const childName = await app.ev(`${VC(child)}.relayName`);
  await commsSend(app, other, `send_message ${childName} hello child`);
  const held = `${VC(child)}.el.querySelector('.held-group[data-kind="other"] .held-approve')`;
  await app.check(`!!${held}`, "the other session's message held in the child");
  await app.ev(`${held}.click()`);
  await app.check(`${VC(child)}.queue.length === 1`, "the approved message queued during the turn");
  await answerPermissionIn(app, child);
  await app.check(`!${VC(child)}.busy && ${VC(child)}.el.querySelectorAll(".fallback-card").length > 0`, "the chain to end with a card");
  await settle();
  const prompts = promptsIn(app, child);
  assert.equal(prompts.length, 3, `the first prompt, the delivered message, the continue prompt: ${JSON.stringify(prompts)}`);
  assert.ok(prompts[1].startsWith("[queued message, delivered during your work]\n") && prompts[1].includes("hello child"), prompts[1]);
  assert.ok(!prompts[1].includes(NOTE_MARK), "no note on the delivered message");
  assert.ok(prompts[2].startsWith("[continue after queued messages]\n") && !prompts[2].includes(NOTE_MARK), prompts[2]);
  await assertNoted(app, s);
  assert.deepEqual(await forwardCards(app, child), [{ head: askedCard(parentName), text: FB.FINAL, line: null }], "one card, the chain's last reply to the first sender");
  return { ...s, other };
}
/** Send on the child's only card: the parent holds the reply as the child's report, the child's line says it went. */
async function sendForward(app, { parent, child, parentName }, text) {
  await app.ev(`${VC(child)}.el.querySelector(".fallback-card .fallback-send").click()`);
  await app.check(`${VC(child)}.el.querySelectorAll(".fallback-card").length === 0`, "the card to go");
  await until(async () => (await childReplies(app, parent)).some((t) => t.includes(text)), "the report held in the parent");
  await until(async () => (await systemLines(app, child)).some((t) => t.startsWith(sentLine(parentName))), "the sent line in the child");
}

const fallbackChecks = [
  {
    // a child without relay tools: its prompt carries the note (its bubble does not show it), its reply waits on a
    // card, the "Forwarded replies" switch shows; Send forwards it to the parent as its report
    name: "fallback-card",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const s = await fallbackChild(app);
      const { child, parent, parentName } = s;
      await app.check(`!${VC(child)}.busy && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the card in the child");
      await assertNoted(app, s);
      assert.deepEqual(await forwardCards(app, child), [{ head: askedCard(parentName), text: FB.RESULT, line: null }]);
      assert.equal(await app.ev(`${VC(child)}.fallbackLabel.hidden`), false, "the switch shows");
      assert.equal(await app.ev(`${VC(child)}.fallbackSwitch.checked`), true, "on by default");
      await settle();
      assert.deepEqual(await childReplies(app, parent), [], "nothing reached the parent before Send");
      await sendForward(app, s, FB.RESULT);
      assert.deepEqual(await app.ev(`api.fallbackList(${J(child)})`), [], "nothing pending in main");
    },
  },
  {
    // the child's own switch off (during its turn): the reply goes to the parent at once, no card, a sent line
    name: "fallback-off",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const s = await fallbackChild(app, { task: FB.TASK_WAIT });
      const { child, parent, parentName } = s;
      await app.check(`!${VC(child)}.fallbackLabel.hidden && !!${VC(child)}.el.querySelector(".perm:not(.done)")`, "the switch during the child's turn");
      await app.ev(`${VC(child)}.fallbackSwitch.click()`);
      await app.check(`${VC(child)}.fbApproval === false`, "the switch off");
      assert.equal(await app.ev(`api.getFallbackApproval(${J(child)})`), false, "saved for the session");
      await answerPermissionIn(app, child);
      await until(async () => (await childReplies(app, parent)).some((t) => t.includes(FB.RESULT)), "the report held in the parent");
      await until(async () => (await systemLines(app, child)).some((t) => t.startsWith(sentLine(parentName))), "the sent line in the child");
      await settle();
      assert.deepEqual(await forwardCards(app, child), [], "no card");
      await assertNoted(app, s);
    },
  },
  {
    // Don't send: nothing reaches the parent, a line says so
    name: "fallback-dont",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { child, parent, parentName } = await fallbackChild(app);
      await app.check(`!${VC(child)}.busy && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the card in the child");
      await app.ev(`${VC(child)}.el.querySelector(".fallback-card .fallback-drop").click()`);
      await app.check(`${VC(child)}.el.querySelectorAll(".fallback-card").length === 0`, "the card to go");
      await until(async () => (await systemLines(app, child)).includes(`Did not send this reply to "${parentName}".`), "the line in the child");
      await settle();
      assert.deepEqual(await childReplies(app, parent), [], "nothing reached the parent");
      assert.ok(!(await app.ev(`${VC(parent)}.log.textContent`)).includes(FB.RESULT), "nor its chat");
      assert.ok(!(await systemLines(app, child)).some((t) => t.startsWith("Sent this reply")), "no sent line");
      assert.deepEqual(await app.ev(`api.fallbackList(${J(child)})`), [], "nothing pending in main");
    },
  },
  withRuntimeLog({
    // Don't send in a dead view (the child's process exited): the card goes, main keeps nothing, nothing is sent. The
    // child has a command of its own (typed on the card), so it runs in a runtime of its own (one per command, design
    // D4) and only that one is ended: the parent stays, and nothing reaches it
    name: "fallback-dead-dont",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { child, childDir, parent, parentName } = await fallbackChild(app, { command: agentLine("--tag child") });
      await app.check(`!${VC(child)}.busy && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the card in the child");
      const creates = runtimeRequests("session.create");
      const childPid = creates.find((r) => r.params.workingDirectory === childDir)?.pid;
      const parentPid = creates.find((r) => r.params.workingDirectory !== childDir)?.pid;
      assert.ok(childPid && parentPid && childPid !== parentPid, `the child in a runtime of its own: ${JSON.stringify(creates.map((r) => r.pid))}`);
      assert.ok(app.runtimes().includes(childPid), "the child's runtime is one of the launch's");
      process.kill(childPid, "SIGKILL");
      await app.check(`${VC(child)}.dead`, "the child's view to be dead");
      assert.equal(await app.ev(`${VC(parent)}.dead`), false, "the parent's runtime runs on");
      assert.equal(await app.ev(`${VC(child)}.el.querySelectorAll(".fallback-card").length`), 1, "the card stays in the dead view");
      await app.ev(`${VC(child)}.el.querySelector(".fallback-card .fallback-drop").click()`);
      await app.check(`${VC(child)}.el.querySelectorAll(".fallback-card").length === 0`, "the card to go");
      await until(async () => (await systemLines(app, child)).includes(`Did not send this reply to "${parentName}".`), "the line in the child");
      assert.ok(!(await systemLines(app, child)).some((t) => t.startsWith("Not sent")), "no Not sent line");
      assert.deepEqual(await app.ev(`api.fallbackList(${J(child)})`), [], "nothing pending in main");
      await settle();
      assert.equal(await app.ev(`${VC(parent)}.dead`), false);
      assert.ok(!(await childReplies(app, parent)).some((t) => t.includes(FB.RESULT)), "the reply did not reach the parent");
    },
  }),
  {
    // Stop while the note is asked: the prompt never goes out, and the pending notes it took (a notice for the model)
    // go with the next prompt, as they would without the fallback
    name: "fallback-stop-notes",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { child, childDir } = await fallbackChild(app);
      await app.check(`!${VC(child)}.busy && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the child's turn to end");
      const sentBefore = promptsIn(app, child).length;
      // window.api is frozen: runPrompt is rebuilt with its note request held until the check lets it go
      const ok = await app.ev(`(() => {
        const src = SessionView.prototype.runPrompt.toString();
        if (src.split("api.fallbackNote(").length !== 2) return false;
        window.__noteGate = new Promise((r) => { window.__openNote = r; });
        window.__fallbackNote = (...a) => window.__noteGate.then(() => api.fallbackNote(...a));
        SessionView.prototype.runPrompt = (0, eval)("({ " + src.replace("api.fallbackNote(", "__fallbackNote(") + " })").runPrompt;
        return true;
      })()`);
      assert.equal(ok, true, "runPrompt asks api.fallbackNote once");
      await app.ev(`${VC(child)}.pendingNotes.push("NOTICE: kid2 was adopted.")`);
      const enter = (text) => app.ev(`(() => { const v = ${VC(child)}; v.input.value = ${J(text)}; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await enter("first try");
      await app.check(`${VC(child)}.busy`, "the prompt waiting for its note");
      await app.ev(`${VC(child)}.stopBtn.click()`);
      await app.ev(`__openNote()`);
      await app.check(`!${VC(child)}.busy`, "the stopped turn to end");
      await settle();
      assert.equal(promptsIn(app, child).length, sentBefore, "the stopped prompt never went out");
      assert.deepEqual(await app.ev(`${VC(child)}.pendingNotes`), ["NOTICE: kid2 was adopted."], "the notes wait for the next prompt");
      await enter("second try");
      await until(async () => promptsIn(app, child).length === sentBefore + 1, "the next prompt to go out");
      const last = promptsIn(app, child).at(-1);
      assert.ok(last.startsWith("NOTICE: kid2 was adopted.\n\nsecond try"), last);
      assert.deepEqual(await app.ev(`${VC(child)}.pendingNotes`), [], "taken by the prompt that went out");
    },
  },
  {
    // a child with the default agent (it has the relay tools): no note, no switch, no card, nothing forwarded
    name: "fallback-default-agent",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { child, parent, childDir } = await fallbackChild(app, { agent: null });
      await until(async () => (await app.ev(`${VC(child)}.log.textContent`)).includes(FB.RESULT), "the child's reply");
      await app.check(`!${VC(child)}.busy`, "the child's turn to end");
      await settle();
      const [first] = promptsIn(app, child);
      assert.ok(first.endsWith(FB.TASK) && !first.includes(NOTE_MARK), `the prompt as without the fallback: ${first}`);
      assert.equal(await app.ev(`${VC(child)}.fbCannot`), false, "no note was given");
      assert.equal(await app.ev(`${VC(child)}.fallbackLabel.hidden`), true, "no switch");
      assert.deepEqual(await forwardCards(app, child), [], "no card");
      assert.deepEqual(await app.ev(`api.fallbackList(${J(child)})`), [], "nothing pending in main");
      assert.deepEqual(await childReplies(app, parent), [], "nothing forwarded to the parent");
    },
  },
  {
    // the queue on: a message of another session delivered mid-turn joins the chain; one card, to the parent (the
    // sender of the chain's first message), with the continue prompt's reply; the other session gets nothing
    name: "fallback-midturn",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true, queueMidTurn: true },
    broker: true,
    async run(app) {
      const s = await midTurnCard(app);
      await sendForward(app, s, FB.FINAL);
      await settle();
      assert.equal(await app.ev(`${VC(s.other)}.el.querySelectorAll(".held-row").length`), 0, "nothing held in the other session");
      assert.ok(!(await app.ev(`${VC(s.other)}.log.textContent`)).includes(FB.FINAL), "nothing in the other session's chat");
    },
  },
  {
    // the child reopened with a card pending: the replayed bubbles show no note and no wrapper, the card is back and
    // Send still forwards it
    name: "fallback-replay",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true, queueMidTurn: true },
    broker: true,
    async run(app) {
      const s = await midTurnCard(app);
      const { child, childDir, parentName } = s;
      await app.ev(`closeView(${J(child)})`);
      await app.check(`!views.has(${J(child)})`, "the child's view to close");
      await app.ev(`openSession({ sessionId: ${J(child)}, cwd: ${J(childDir)} })`, "the child to reopen");
      await app.check(`!!${VC(child)} && !${VC(child)}.busy && !${VC(child)}.resuming`, "the reopened child");
      const bubbles = await bubbleTexts(app, child);
      assert.equal(bubbles.length, 3, JSON.stringify(bubbles));
      for (const t of bubbles) {
        for (const shown of [NOTE_MARK, "cannot use the relay tools", "[queued message, delivered during your work]", "[End of the queued message."]) assert.ok(!t.includes(shown), `a replayed bubble shows ${shown}: ${t}`);
      }
      assert.ok(bubbles[0].includes(FB.TASK_WAIT), bubbles[0]);
      // the delivered message as it went out, without the wrapper (a relay header line is hidden as in any bubble)
      const inner = await app.ev(`FileLinks.parseRelayHeader(MessageQueue.unwrap(${J(promptsIn(app, child)[1])})).display`);
      assert.ok(inner.includes("hello child"), inner);
      assert.equal(bubbles[1], inner, "the mid-turn bubble shows the unwrapped text");
      assert.equal(bubbles[2], "↻ continuing the task");
      await app.check(`${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the pending card again");
      assert.deepEqual(await forwardCards(app, child), [{ head: askedCard(parentName), text: FB.FINAL, line: null }]);
      assert.equal(await app.ev(`${VC(child)}.fallbackLabel.hidden`), false, "the switch shows with a card pending");
      await sendForward(app, s, FB.FINAL);
    },
  },
  {
    // the app quits with a card pending: kept in fallback-pending.json, listed by main after the relaunch, the card
    // is back when the child opens, and Send still forwards the reply to the parent
    name: "fallback-restart",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { child, parent, parentName } = await fallbackChild(app);
      await app.check(`!${VC(child)}.busy && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the card in the child");
      const file = path.join(app.dir, "config", "copilot-relay-desktop", "fallback-pending.json");
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), [child], "the forward on disk");
      const dir = app.dir;
      await app.close({ keep: true });
      const again = await launch({ scenario: FALLBACK_SCENARIO, dir, broker: true });
      try {
        const listed = await again.ev(`api.fallbackList(${J(child)})`);
        assert.deepEqual(listed.map((f) => [f.toName, f.kind, f.text]), [[parentName, "report", FB.RESULT]], "main lists the forward after the restart");
        await again.ev(`openSession({ sessionId: ${J(parent)}, cwd: ${J(path.join(dir, parent))} })`, "the parent to reopen");
        await again.check(`!!${VC(parent)} && ${relayConnected(parent)} && !${VC(parent)}.busy && !${VC(parent)}.resuming`, "the reopened parent");
        await again.ev(`openSession({ sessionId: ${J(child)}, cwd: ${J(path.join(dir, child))} })`, "the child to reopen");
        await again.check(`!!${VC(child)} && ${relayConnected(child)} && !${VC(child)}.busy && !${VC(child)}.resuming && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the card again");
        assert.deepEqual(await forwardCards(again, child), [{ head: askedCard(parentName), text: FB.RESULT, line: null }]);
        await sendForward(again, { parent, child, parentName }, FB.RESULT);
        assert.deepEqual(await again.ev(`api.fallbackList(${J(child)})`), [], "nothing pending in main");
        assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {}, "nothing left on disk");
      } finally {
        await again.close();
      }
    },
  },
  {
    // the flags of a forward that did not get through (an older broker, no answer) are kept on disk: the "broker too
    // old" and "Not sent" lines are on the cards after a restart (the file is edited while the app is closed: the
    // broker cannot be made to refuse a forward here)
    name: "fallback-restart-flags",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { child } = await fallbackChild(app);
      await app.check(`!${VC(child)}.busy && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the card in the child");
      const file = path.join(app.dir, "config", "copilot-relay-desktop", "fallback-pending.json");
      const dir = app.dir;
      await app.close({ keep: true });
      const stored = JSON.parse(readFileSync(file, "utf8"));
      const [first] = stored[child];
      stored[child] = [
        { ...first, old: true },
        { ...first, id: "second", text: "second reply", error: "no answer" },
      ];
      writeFileSync(file, JSON.stringify(stored));
      const again = await launch({ scenario: FALLBACK_SCENARIO, dir, broker: true });
      try {
        assert.deepEqual((await again.ev(`api.fallbackList(${J(child)})`)).map((f) => [f.old ?? null, f.error ?? null]), [[true, null], [null, "no answer"]]);
        await again.ev(`openSession({ sessionId: ${J(child)}, cwd: ${J(path.join(dir, child))} })`, "the child to reopen");
        await again.check(`!!${VC(child)} && !${VC(child)}.busy && !${VC(child)}.resuming && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 2`, "both cards");
        assert.deepEqual((await forwardCards(again, child)).map((c) => c.line), [await again.ev("Fallback.OLD_BROKER"), "Not sent: no answer"]);
      } finally {
        await again.close();
      }
    },
  },
  {
    // "Delete this reply" under a pending card: the cut history no longer holds the reply, so the reopened view shows
    // no card (and main keeps no forward to send)
    name: "fallback-truncate",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { child, childDir, parent } = await fallbackChild(app);
      await app.check(`!${VC(child)}.busy && ${VC(child)}.el.querySelectorAll(".fallback-card").length === 1`, "the card in the child");
      // Copilot's history of the turn, as the scripted runtime stored it: the prompt as sent, then the reply
      const file = path.join(app.dir, "copilot-home", "session-state", child, "events.jsonl");
      const own = () => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => !e.agentId);
      const isReply = (e) => e.type === "assistant.message" && String(e.data?.content ?? "").includes(FB.RESULT);
      assert.ok(own().some(isReply), "the reply in the history");
      const reply = `[...${VC(child)}.log.querySelectorAll(":scope > .msg.agent")].find((e) => e._kind === "reply")`;
      await app.check(`!!${reply}`, "the reply with its actions");
      await app.ev(`(() => { window.confirm = () => true; const v = ${VC(child)}; window.__cut = v.historyAction(${reply}, "delete"); })()`);
      await app.ev(`window.__cut`, "the delete to finish");
      await app.check(`!!${VC(child)} && !${VC(child)}.busy && !${VC(child)}.resuming`, "the reopened child");
      assert.equal(own().some(isReply), false, "the reply cut from the history");
      assert.deepEqual(own().filter((e) => e.type === "user.message").map((e) => e.data.content), promptsIn(app, child).slice(0, 1), "its prompt kept");
      await settle();
      assert.deepEqual(await forwardCards(app, child), [], "no card after the reopen");
      assert.deepEqual(await app.ev(`api.fallbackList(${J(child)})`), [], "nothing pending in main");
      assert.deepEqual(await childReplies(app, parent), [], "nothing reached the parent");
    },
  },
  {
    // Settings → Sessions: the approval off by default, saved; a new child's reply goes at once, without a card
    name: "fallback-settings",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      await app.ev(`document.querySelector("#btn-settings").click()`);
      await app.check(`document.querySelector("#settings").open`, "the Settings page");
      assert.equal(await app.ev(`document.querySelector("#set-fallback").checked`), true, "on by default");
      await app.ev(`document.querySelector("#set-fallback").click()`);
      await app.ev(`document.querySelector("#set-close").click()`);
      await app.check(`!document.querySelector("#settings").open`, "the Settings page to close");
      await app.check(`api.getSettings().then((s) => s.approveFallback === false)`, "the setting saved");
      const s = await fallbackChild(app);
      const { child, parent, parentName } = s;
      await until(async () => (await childReplies(app, parent)).some((t) => t.includes(FB.RESULT)), "the report held in the parent");
      await until(async () => (await systemLines(app, child)).some((t) => t.startsWith(sentLine(parentName))), "the sent line in the child");
      await settle();
      assert.deepEqual(await forwardCards(app, child), [], "no card");
      assert.equal(await app.ev(`${VC(child)}.fallbackSwitch.checked`), false, "the child's switch follows the setting");
      await assertNoted(app, s);
    },
  },
];

// ---------- the card of a reached credit limit (docs/superpowers/specs/2026-12-21-credit-limit-design.md) ----------
const LIMIT_CARD_SCENARIO = path.join(SCENARIOS, "limit-card-scenario.mjs");
const VH = `views.get(${JSON.stringify(HISTORY_ID)})`;
/** The view's open limit card. */
const limitCard = (view) => `${view}.log.querySelector(".perm.limit:not(.done)")`;
/** What the open card shows: its lines, the field's value (null without one), the buttons that show, the error. */
const limitCardState = (app, view) => app.ev(`(() => {
  const c = ${limitCard(view)};
  if (!c) return null;
  const shown = (sel) => [...c.querySelectorAll(sel)].filter((e) => e.checkVisibility()).map((e) => e.textContent);
  const f = c.querySelector("input");
  return { title: shown("b")[0], lines: shown(".limit-line"), field: f.checkVisibility() ? f.value : null, buttons: shown("button"), error: shown(".err")[0] ?? null };
})()`);
/** The lines of the cards that were answered, oldest first. */
const limitDone = (app, view) => app.ev(`[...${view}.log.querySelectorAll(".perm.limit.done")].map((c) => c.textContent)`);
/** The view is idle and shows a card one can answer, with the credits used on it. */
const limitCardReady = (app, view) => app.check(`!${view}.busy && !${view}.runtimeTurn && ${view}.limitCard?.used > 0 && ${limitCard(view)}?.querySelector("button").disabled === false`, "a limit card to answer");
const typeOnLimitCard = (app, view, text) => app.ev(`(() => { const f = ${limitCard(view)}.querySelector("input"); f.focus(); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
/** Clicks (twice, as an impatient user does) the card's button `label`. */
const clickLimitCard = (app, view, label) => app.ev(`(() => { const b = [...${limitCard(view)}.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(label)} && b.checkVisibility()); b.click(); b.click(); })()`);
/** The limit typed into the header's field and committed. */
async function limitInHeader(app, view, value) {
  await app.ev(`(() => { const f = ${view}.limitField; f.focus(); f.value = ${JSON.stringify(String(value))}; f.blur(); })()`);
  await app.check(`${view}.creditLimit === ${value}`, `the limit ${value}`);
}
/** Types text into the view's message box and presses Enter, whatever becomes of it. */
const typeAndEnter = (app, view, text) => app.ev(`(() => { const v = ${view}; v.input.value = ${JSON.stringify(text)}; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
/** What the runtime took for the session, in order: the prompts' texts and the limits set (numbers, null: none). */
const promptsAndLimits = (app, id) =>
  storedEvents(app, id)
    .filter((e) => !e.agentId && (e.type === "user.message" || e.type === "session.session_limits_changed"))
    .map((e) => (e.type === "user.message" ? e.data.content : (e.data.sessionLimits?.maxAiCredits ?? null)));
const queuedTexts = (app, view) => app.ev(`${view}.queue.map((i) => i.text)`);
const statusOf = (app, view) => app.ev(`${view}.statusEl.textContent`);
const userBubbles = (app, view) => app.ev(`[...${view}.log.querySelectorAll(":scope > .msg.user .body")].map((e) => e.textContent)`);
/** window.api is frozen: `fn` (source of a function of the window) is built again with its call of api.`call` made by
 *  `stub` (source of a function); `set` puts it in place. */
async function replaceApiCall(app, { fn, set, call, stub, method = false }) {
  const done = await app.ev(`(() => {
    const src = ${fn}.toString();
    if (src.split("api.${call}(").length !== 2) return false;
    window.__${call} = ${stub};
    const next = src.replace("api.${call}(", "__${call}(");
    ${set} = ${method} ? (0, eval)("({ " + next + " })").${fn.split(".").at(-1)} : (0, eval)("(" + next + ")");
    return true;
  })()`);
  assert.equal(done, true, `${fn} calls api.${call} once`);
}
/** The Continue of the card's round trip to main is held until __openGate(). */
const gateContinue = (app) => {
  const fn = "SessionView.prototype.continueAtLimit";
  return replaceApiCall(app, { fn, set: fn, call: "limitAnswer", method: true, stub: `async (...a) => { const r = await api.limitAnswer(...a); if (window.__gate) await window.__gate; return r; }` });
};
const closeGate = (app) => app.ev(`(() => { window.__gate = new Promise((r) => { window.__openGate = () => { window.__gate = null; r(); }; }); })()`);
const deleteAnswers = (app, stub) => replaceApiCall(app, { fn: "deleteOne", set: "window.deleteOne", call: "deleteSession", stub });
/** A task that a queued message interrupts, whose turn crosses the limit: the card, and the task's continue prompt waits. */
async function taskAtLimit(app, message) {
  await app.ev(`${VH}.holdOn.user = false`); // what you type during a turn is queued, not held
  await app.send(FB.TASK_WAIT);
  await app.check(`!!${VH}.el.querySelector(".perm:not(.done) .opts button.primary") && ${VH}.prompting`, "the task waiting for its permission");
  await typeAndEnter(app, VH, message);
  await app.answerPermission();
  await limitCardReady(app, VH);
  await settle();
  const prompts = promptsOf(app, HISTORY_ID);
  assert.ok(prompts.at(-1).startsWith("[queued message, delivered during your work]\n"), `the message, and no continue prompt yet: ${JSON.stringify(prompts)}`);
}
/** Deletes the session, with a yes to the question; resolves when the delete is over. */
const deleteNow = (app) => app.ev(`(() => { window.confirm = () => true; window.__old = ${VH}; return deleteSessionFlow({ sessionId: ${VH}.sessionId, cwd: ${VH}.cwd, title: "" }); })()`);
const RESUME = (view) => `[...${view}.queueEl.querySelectorAll("button")].find((b) => b.textContent.includes("resume"))`;
const SOFT_CAP = "Soft cap: one model call can go over it.";
const RAISED_80 = "Limit raised to 80 AI credits.";

const limitCardChecks = [
  {
    // a turn the limit cuts: the card; what you type waits (also with the queue setting off); a refused value stays on the
    // card; Raise and continue sets the limit, sends `Continue.` once and then the queue. Stop here holds the queue until
    // the limit is raised in the header
    name: "limit-card",
    scenario: LIMIT_CARD_SCENARIO,
    modes: ["off"],
    settings: { queueMidTurn: false },
    sessionId: HISTORY_ID,
    async run(app) {
      const id = HISTORY_ID;
      await app.newSession();
      assert.equal(await app.ev("queueMidTurn"), false);
      await limitInHeader(app, VH, 30);
      await app.send(LC.CUT);
      await limitCardReady(app, VH);
      assert.deepEqual(await limitCardState(app, VH), {
        title: "Credit limit reached", lines: ["Limit 30 AI credits · used 47.26", SOFT_CAP], field: "78", buttons: ["Raise and continue", "Stop here"], error: null,
      });
      assert.equal(await app.ev(`${VH}.log.lastElementChild === ${limitCard(VH)}`), true, "at the end of the conversation");
      assert.equal(await app.ev(`document.activeElement === ${limitCard(VH)}.querySelector("input")`), true, "the field has the focus");
      assert.deepEqual(await app.ev(`${VH}.pendingCards.map((c) => c.kind)`), ["limit"]);
      assert.equal(await statusOf(app, VH), "Credit limit reached");

      // typed in the composer: it waits
      await typeAndEnter(app, VH, "And the docs?");
      assert.deepEqual([await queuedTexts(app, VH), await statusOf(app, VH), await app.ev(`${VH}.input.value`)], [["And the docs?"], "Credit limit reached (1 queued)", ""]);

      // refused by the check; Escape takes the typed value back, and nothing is sent
      await typeOnLimitCard(app, VH, "40");
      await clickLimitCard(app, VH, "Raise and continue");
      assert.equal((await limitCardState(app, VH)).error, "Already used 47.26 AI credits: enter more.");
      await app.pressEscape();
      assert.deepEqual([(await limitCardState(app, VH)).field, (await limitCardState(app, VH)).error], ["78", null], "Escape");
      await settle();
      assert.deepEqual([promptsOf(app, id), await app.ev(`${VH}.creditLimit`)], [[LC.CUT], 30], "nothing sent");

      await typeOnLimitCard(app, VH, "80");
      await clickLimitCard(app, VH, "Raise and continue");
      await until(async () => promptsOf(app, id).length === 3, "Continue. and the queued message");
      await app.idle();
      assert.deepEqual(promptsAndLimits(app, id).slice(-4), [LC.CUT, 80, "Continue.", "And the docs?"], "the order");
      assert.deepEqual(await userBubbles(app, VH), [LC.CUT, "Continue.", "And the docs?"]);
      assert.deepEqual(await limitDone(app, VH), [`${RAISED_80} Continuing.`]);
      assert.deepEqual([await queuedTexts(app, VH), await app.ev(`${VH}.pendingCards.length`), await statusOf(app, VH)], [[], 0, ""]);

      // over it again, and Stop here: the queue stays
      await app.send(LC.CUT);
      await limitCardReady(app, VH);
      assert.equal((await limitCardState(app, VH)).lines[0], "Limit 80 AI credits · used 94.52");
      await typeAndEnter(app, VH, "Later.");
      await clickLimitCard(app, VH, "Stop here");
      await app.check(`!${limitCard(VH)}`, "the card answered");
      await settle();
      assert.equal((await limitDone(app, VH)).at(-1), "Stopped at the credit limit (80 AI credits).");
      assert.equal(promptsOf(app, id).length, 4, "no further prompt");
      assert.deepEqual([await queuedTexts(app, VH), await statusOf(app, VH)], [["Later."], "Credit limit reached (1 queued)"]);

      // stopped, a message goes out as usual; Copilot blocks it, and the card is there again
      await app.send("Really?");
      await limitCardReady(app, VH);
      assert.deepEqual([promptsOf(app, id).at(-1), await queuedTexts(app, VH), (await limitCardState(app, VH)).buttons[0]], ["Really?", ["Later."], "Raise and continue"]);
      await clickLimitCard(app, VH, "Stop here");
      await app.check(`!${limitCard(VH)}`, "the card answered");

      await limitInHeader(app, VH, 200);
      await until(async () => promptsOf(app, id).length === 6, "the held message");
      await app.idle();
      assert.deepEqual(promptsAndLimits(app, id).slice(-3), ["Really?", 200, "Later."]);
      assert.equal((await limitDone(app, VH)).length, 3);
    },
  },
  {
    // the limit raised in the header while the card is open. A cut turn's card then only asks to continue; a finished
    // turn's is done, and only what was queued goes out
    name: "limit-card-header",
    scenario: LIMIT_CARD_SCENARIO,
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const id = HISTORY_ID;
      await app.newSession();
      await limitInHeader(app, VH, 30);
      await app.send(LC.CUT);
      await limitCardReady(app, VH);
      await typeAndEnter(app, VH, "Next.");
      await limitInHeader(app, VH, 80);
      await app.check(`${limitCard(VH)}.querySelector("button").textContent === "Continue"`, "the raised card");
      assert.deepEqual(await limitCardState(app, VH), {
        title: "Credit limit reached", lines: ["Limit is now 80 AI credits · used 47.26", SOFT_CAP], field: null, buttons: ["Continue", "Stop here"], error: null,
      });
      await settle();
      assert.deepEqual([promptsOf(app, id), await queuedTexts(app, VH)], [[LC.CUT], ["Next."]], "nothing was sent");
      await clickLimitCard(app, VH, "Continue");
      await until(async () => promptsOf(app, id).length === 3, "Continue. and the queued message");
      await app.idle();
      assert.deepEqual(promptsOf(app, id), [LC.CUT, "Continue.", "Next."]);
      assert.deepEqual(await limitDone(app, VH), [`${RAISED_80} Continuing.`]);

      // finished
      await app.send(LC.FINISHED);
      await limitCardReady(app, VH);
      assert.deepEqual([(await limitCardState(app, VH)).buttons, (await limitCardState(app, VH)).field], [["Raise limit", "Stop here"], "175"]);
      await limitInHeader(app, VH, 120);
      await app.check(`!${limitCard(VH)}`, "the card answered");
      await settle();
      assert.equal((await limitDone(app, VH)).at(-1), "Limit raised to 120 AI credits.");
      assert.equal(promptsOf(app, id).length, 4, "no prompt");

      // finished, raised on the card: only the queue goes out
      await app.send(LC.FINISHED);
      await limitCardReady(app, VH);
      await typeAndEnter(app, VH, "One more.");
      await typeOnLimitCard(app, VH, "180");
      await clickLimitCard(app, VH, "Raise limit");
      await until(async () => promptsOf(app, id).length === 6, "the queued message");
      await app.idle();
      assert.deepEqual(promptsAndLimits(app, id).slice(-3), [LC.FINISHED, 180, "One more."]);
      assert.equal((await limitDone(app, VH)).at(-1), "Limit raised to 180 AI credits.");

      // a cut turn's card, raised in the header and then stopped: nothing goes out before you resume the queue
      await app.send(LC.CUT);
      await limitCardReady(app, VH);
      await typeAndEnter(app, VH, "The last one.");
      await limitInHeader(app, VH, 300);
      await app.check(`${limitCard(VH)}.querySelector("button").textContent === "Continue"`, "the raised card");
      await clickLimitCard(app, VH, "Stop here");
      await app.check(`!${limitCard(VH)}`, "the card answered");
      await settle();
      assert.deepEqual([promptsOf(app, id).length, await queuedTexts(app, VH), await statusOf(app, VH)], [7, ["The last one."], "Queue paused (1)"]);
      await app.ev(`${RESUME(VH)}.click()`);
      await until(async () => promptsOf(app, id).length === 8, "the queued message");
      await app.idle();
      assert.deepEqual(promptsAndLimits(app, id).slice(-3), [LC.CUT, 300, "The last one."]);
      assert.equal((await limitDone(app, VH)).at(-1), "Stopped at the credit limit.");
    },
  },
  {
    // a queued message delivered during a task crosses the limit: the interrupted task's continue prompt (a paid one)
    // waits for the limit too, behind `Continue.` when the message's own turn was cut
    name: "limit-card-task",
    scenario: LIMIT_CARD_SCENARIO,
    modes: ["off"],
    settings: { queueMidTurn: true },
    sessionId: HISTORY_ID,
    async run(app) {
      const id = HISTORY_ID;
      const task = (message) => taskAtLimit(app, message);
      const isContinue = (text) => text.startsWith("[continue after queued messages]\n");
      await app.newSession();
      await limitInHeader(app, VH, 30);
      await task(LC.FINISHED);
      await typeOnLimitCard(app, VH, "80");
      await clickLimitCard(app, VH, "Raise limit");
      await until(async () => promptsOf(app, id).length === 3, "the task's continue prompt");
      await app.idle();
      assert.ok(isContinue(promptsOf(app, id)[2]), promptsOf(app, id)[2]);

      await task(LC.CUT);
      await typeOnLimitCard(app, VH, "200");
      await clickLimitCard(app, VH, "Raise and continue");
      await until(async () => promptsOf(app, id).length === 7, "Continue. and the task's continue prompt");
      await app.idle();
      await settle();
      const last = promptsOf(app, id).slice(5);
      assert.ok(last.length === 2 && last[0] === "Continue." && isContinue(last[1]), JSON.stringify(last));

      // queued before the turn that crosses the limit has ended: it does not go out at that turn's end
      await limitInHeader(app, VH, 100);
      await app.ev(`(() => { const v = ${VH}; for (const t of ${JSON.stringify([LC.FINISHED, "Early."])}) { v.input.value = t; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); } })()`);
      await limitCardReady(app, VH);
      await settle();
      assert.deepEqual([promptsOf(app, id).at(-1), await queuedTexts(app, VH)], [LC.FINISHED, ["Early."]]);
      await limitInHeader(app, VH, 200);
      await until(async () => promptsOf(app, id).at(-1) === "Early.", "the queued message after the raise");
      await app.idle();

      // raised in the header, then Stop here: the interrupted task is given up
      const stopRaised = async (limit) => {
        await limitInHeader(app, VH, limit);
        await app.check(`${limitCard(VH)}.querySelector("button").textContent === "Continue"`, "the raised card");
        await clickLimitCard(app, VH, "Stop here");
        await app.check(`!${limitCard(VH)}`, "the card answered");
        await settle();
      };
      await limitInHeader(app, VH, 180);
      await task(LC.CUT);
      let count = promptsOf(app, id).length;
      await stopRaised(300);
      await app.send("Something else.");
      await app.idle();
      await settle();
      assert.deepEqual(promptsOf(app, id).slice(count), ["Something else."], "no continue prompt");

      // with a message queued it waits, as after an ordinary Stop: resumed, the message and then the task go on
      await limitInHeader(app, VH, 230);
      await task(LC.CUT);
      await typeAndEnter(app, VH, "One more.");
      count = promptsOf(app, id).length;
      await stopRaised(300);
      assert.deepEqual([promptsOf(app, id).length, await queuedTexts(app, VH)], [count, ["One more."]]);
      await app.ev(`${RESUME(VH)}.click()`);
      await until(async () => promptsOf(app, id).length === count + 2, "the message and the continue prompt");
      await app.idle();
      const [answer, goesOn] = promptsOf(app, id).slice(count);
      assert.ok(answer.includes("One more.") && isContinue(goesOn), JSON.stringify([answer, goesOn]));
    },
  },
  {
    // the moment between Raise and continue and its `Continue.`, and a `Continue.` that fails
    name: "limit-card-continue",
    scenario: LIMIT_CARD_SCENARIO,
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const id = HISTORY_ID;
      const v = VH;
      await app.newSession();
      await gateContinue(app);
      const free = () => app.check(`!${v}.busy && !${v}.limitHold && !${v}.deleting`, "the view free again");

      // it fails: its error, and the queue goes on
      await limitInHeader(app, v, 30);
      await app.send(LC.CUT_FAILS);
      await limitCardReady(app, v);
      await typeAndEnter(app, v, "And the docs?");
      await typeOnLimitCard(app, v, "80");
      await clickLimitCard(app, v, "Raise and continue");
      await until(async () => promptsOf(app, id).at(-1) === "And the docs?", "the queued message");
      await app.idle();
      const log = await app.ev(`${v}.log.textContent`);
      assert.ok(log.includes(LC.ERROR), log);
      assert.deepEqual([await queuedTexts(app, v), await app.ev(`${v}.limitHold`), await app.ev(`${v}.pendingCards.length`)], [[], false, 0]);

      // Stop meanwhile: `Continue.` is not sent, and the queue is paused
      await app.send(LC.CUT);
      await limitCardReady(app, v);
      await typeAndEnter(app, v, "Later.");
      let count = promptsOf(app, id).length;
      await closeGate(app);
      await typeOnLimitCard(app, v, "130");
      await clickLimitCard(app, v, "Raise and continue");
      await app.check(`${v}.busy && !${v}.stopBtn.disabled && ${v}.limitCard?.raised`, "the answer on its way");
      await app.ev(`${v}.stopBtn.click()`);
      await app.ev(`__openGate()`);
      await free();
      await settle();
      assert.deepEqual([promptsOf(app, id).length, await queuedTexts(app, v), await statusOf(app, v)], [count, ["Later."], "Queue paused (1)"]);
      assert.equal((await limitDone(app, v)).at(-1), "Stopped at the credit limit.");
      await app.ev(`${RESUME(v)}.click()`);
      await until(async () => promptsOf(app, id).length === count + 1, "the queued message");
      await app.idle();

      // a delete meanwhile that main refuses: the view works on, and `Continue.` was not sent
      await app.send(LC.CUT);
      await limitCardReady(app, v);
      count = promptsOf(app, id).length;
      await deleteAnswers(app, `() => new Promise((r) => { window.__refuse = () => r({ refused: "not now" }); })`);
      await closeGate(app);
      await typeOnLimitCard(app, v, "300");
      await clickLimitCard(app, v, "Raise and continue");
      await app.check(`${v}.busy && ${v}.limitCard?.raised`, "the answer on its way");
      await app.ev(`(() => { window.confirm = () => true; window.__deleted = deleteSessionFlow({ sessionId: ${v}.sessionId, cwd: ${v}.cwd, title: "" }); })()`);
      await app.check(`${v}.deleting`, "the delete");
      await app.ev(`__openGate()`);
      await app.check(`!${limitCard(v)}`, "the card answered");
      await app.ev(`(() => { __refuse(); return __deleted; })()`);
      await free();
      await settle();
      assert.equal(promptsOf(app, id).length, count, "no Continue.");
      await app.send("Still there?");
      await app.idle();
      assert.equal(promptsOf(app, id).at(-1), "Still there?");
    },
  },
  {
    // the view built again with the card open (here after a delete that failed): the interrupted task, whose continue
    // prompt waits for the card, is not lost. Copilot blocks it over the limit, which opens the card again
    name: "limit-card-reopen",
    scenario: LIMIT_CARD_SCENARIO,
    modes: ["off"],
    settings: { queueMidTurn: true },
    sessionId: HISTORY_ID,
    async run(app) {
      const id = HISTORY_ID;
      await app.newSession();
      await limitInHeader(app, VH, 30);
      await taskAtLimit(app, LC.FINISHED);
      assert.equal(promptsOf(app, id).length, 2);
      await deleteAnswers(app, `async () => { throw new Error("no access"); }`);
      await deleteNow(app);
      await app.check(`${VH} !== window.__old && !${VH}.resuming`, "the view built again");
      await limitCardReady(app, VH);
      const prompts = promptsOf(app, id);
      assert.ok(prompts.length === 3 && prompts[2].startsWith("[continue after queued messages]\n"), JSON.stringify(prompts));
      await typeOnLimitCard(app, VH, "200");
      await clickLimitCard(app, VH, "Raise and continue");
      await until(async () => promptsOf(app, id).length === 4, "Continue.");
      await app.idle();
      assert.equal(promptsOf(app, id)[3], "Continue.");
    },
  },
  {
    // the card goes without your answer although the limit is raised: nothing that waited goes out before you say so. A
    // cut turn's raised card at a restart in place and in a view built again, and a finished turn's card raised under
    // a click on Stop here
    name: "limit-card-lost",
    scenario: LIMIT_CARD_SCENARIO,
    modes: ["off"],
    settings: { queueMidTurn: true },
    sessionId: HISTORY_ID,
    async run(app) {
      const id = HISTORY_ID;
      const raise = async (limit) => {
        await limitInHeader(app, VH, limit);
        await app.check(`${limitCard(VH)}.querySelector("button").textContent === "Continue"`, "the raised card");
      };
      const cutAndRaised = async (limit, queued) => {
        await app.send(LC.CUT);
        await limitCardReady(app, VH);
        await typeAndEnter(app, VH, queued);
        await raise(limit);
      };
      const heldThenResumed = async (text) => {
        await settle();
        assert.deepEqual([promptsOf(app, id).at(-1), await queuedTexts(app, VH), await app.ev(`${VH}.queueEl.querySelector(".queue-paused")?.textContent`), await app.ev(`!!${limitCard(VH)}`)], [LC.CUT, [text], "Paused", false]);
        await app.ev(`${RESUME(VH)}.click()`);
        await until(async () => promptsOf(app, id).at(-1) === text, "the queued message");
        await app.idle();
      };
      await app.newSession();
      await limitInHeader(app, VH, 30);

      // a Setup save with a new command restarts Copilot, and the view stays
      await cutAndRaised(80, "After the restart.");
      await app.ev(`(() => { window.__view = ${VH}; void ${VH}.editPrompt(); })()`);
      await app.check(`document.querySelector("#prompt-dialog").open`, "the Setup dialog");
      await app.ev(`(() => { const t = document.querySelector("#prompt-dialog .pe-command"); t.value = ${JSON.stringify(agentLine("--tag two"))}; t.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#prompt-ok").click(); })()`);
      await app.check(`!document.querySelector("#prompt-dialog").open && !${VH}.busy && !${limitCard(VH)}`, "the restart");
      assert.equal(await app.ev(`${VH} === window.__view`), true, "the same view");
      assert.equal((await limitDone(app, VH)).at(-1), "The session was reopened.");
      await heldThenResumed("After the restart.");

      // a delete that fails builds the view again
      await deleteAnswers(app, `async () => { throw new Error("no access"); }`);
      const rebuilt = async () => {
        await deleteNow(app);
        await app.check(`${VH} !== window.__old && !${VH}.resuming && !${VH}.busy`, "the view built again");
      };
      await cutAndRaised(130, "After the delete.");
      await rebuilt();
      await heldThenResumed("After the delete.");

      // with only an interrupted task held
      await taskAtLimit(app, LC.CUT);
      await raise(180);
      let count = promptsOf(app, id).length;
      await rebuilt();
      await settle();
      await app.send("Something else.");
      await app.idle();
      await settle();
      assert.deepEqual(promptsOf(app, id).slice(count), ["Something else."], "no continue prompt");

      // Stop here on a finished turn's card while the limit is raised: main's refusal comes before its word of the raise
      await app.send(LC.FINISHED);
      await limitCardReady(app, VH);
      await typeAndEnter(app, VH, "After the stop.");
      const fn = "SessionView.prototype.stopAtLimit";
      await replaceApiCall(app, { fn, set: fn, call: "limitAnswer", method: true, stub: `async (...a) => {
        const v = ${VH};
        const event = new Promise((r) => { v.setLimit = r; });
        api.setCreditLimit(v.sessionId, 300);
        const raised = await event;
        delete v.setLimit;
        const answer = await api.limitAnswer(...a);
        setTimeout(() => { v.setLimit(raised); window.__late = answer; }, 200);
        return answer;
      }` });
      count = promptsOf(app, id).length;
      await clickLimitCard(app, VH, "Stop here");
      await app.check(`window.__late === false && !${limitCard(VH)}`, "the refusal, then the raise");
      await settle();
      assert.deepEqual([promptsOf(app, id).length, await queuedTexts(app, VH), await statusOf(app, VH)], [count, ["After the stop."], "Queue paused (1)"]);
    },
  },
  {
    // the window reloads with the card open: the session opened again shows the same card, and it still works. When the
    // session's Copilot ends, the card goes
    name: "limit-card-reload",
    scenario: LIMIT_CARD_SCENARIO,
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      await app.newSession();
      await limitInHeader(app, VH, 30);
      await app.send(LC.CUT);
      await limitCardReady(app, VH);
      const before = await limitCardState(app, VH);
      await reloadWindow(app, HISTORY_ID);
      await limitCardReady(app, VH);
      assert.deepEqual(await limitCardState(app, VH), before);
      await typeOnLimitCard(app, VH, "80");
      await clickLimitCard(app, VH, "Raise and continue");
      await until(async () => promptsOf(app, HISTORY_ID).length === 2, "Continue.");
      await app.idle();
      assert.deepEqual(promptsAndLimits(app, HISTORY_ID).slice(-2), [80, "Continue."]);

      await app.send(LC.CUT);
      await limitCardReady(app, VH);
      for (const pid of app.runtimes()) process.kill(pid, "SIGKILL");
      await app.check(`${VH}.dead`, "the view to be dead");
      assert.deepEqual(await app.ev(`[!!${limitCard(VH)}, ${VH}.limitHold, ${VH}.openCards.size, ${VH}.pendingCards.length]`), [false, false, 0, 0]);
    },
  },
  {
    // a relay message whose turn the limit cuts, in a session without relay tools: nothing is forwarded until the reply
    // is there. Raise and continue resumes the chain, so the sender gets it; Stop here ends it without a forward
    name: "limit-relay",
    scenario: LIMIT_CARD_SCENARIO,
    modes: ["off"],
    settings: { relay: true },
    broker: true,
    async run(app) {
      const s = await fallbackChild(app);
      const { parent, child, parentName } = s;
      const view = VC(child);
      await app.check(`!${view}.busy && ${view}.el.querySelectorAll(".fallback-card").length === 1`, "the child's report");
      await sendForward(app, s, FB.RESULT);
      await app.ev(`${view}.fallbackSwitch.click()`); // from now on a reply is forwarded at once
      await app.check(`${view}.fbApproval === false`, "the switch off");
      await activate(app, child);
      await limitInHeader(app, view, 30);
      const childName = await app.ev(`${view}.relayName`);
      const deliver = async (text) => {
        await commsSend(app, parent, `send_message ${childName} ${text}`);
        const approve = `${view}.el.querySelector('.held-group[data-kind="parent"] .held-approve')`;
        await app.check(`!!${approve}`, "the parent's message held in the child");
        await app.ev(`${approve}.click()`);
      };
      const ask = async () => {
        await deliver(LC.CUT);
        await limitCardReady(app, view);
        assert.equal((await limitCardState(app, view)).lines.at(-1), `A message from ${parentName} is waiting for this reply.`);
        await settle();
      };
      const forwarded = async () => (await systemLines(app, child)).filter((t) => t.startsWith("Sent this reply"));

      await ask();
      assert.equal((await forwarded()).length, 1, "nothing forwarded but the report");
      assert.deepEqual(await forwardCards(app, child), []);
      await typeOnLimitCard(app, view, "80");
      await clickLimitCard(app, view, "Raise and continue");
      await until(async () => (await childReplies(app, parent)).some((t) => t.includes(LC.WENT_ON)), "the reply in the parent");
      await until(async () => (await forwarded()).length === 2, "the sent line in the child");
      assert.equal(promptsIn(app, child).at(-1), "Continue.");
      const replies = await childReplies(app, parent);

      await ask();
      const prompts = promptsIn(app, child).length;
      await clickLimitCard(app, view, "Stop here");
      await app.check(`!${limitCard(view)}`, "the card answered");
      await settle();
      assert.equal((await limitDone(app, view)).at(-1), `Stopped at the credit limit (80 AI credits). No reply was sent to ${parentName}.`);
      assert.deepEqual([(await forwarded()).length, promptsIn(app, child).length, await forwardCards(app, child)], [2, prompts, []]);
      assert.deepEqual(await childReplies(app, parent), replies);
      assert.equal(await app.ev(`${view}.fbSeq`), null, "the chain is over");

      // the turn that crossed the limit was stopped, which ended the chain: the card does not say that the parent waits,
      // also not after the raise, and what follows is not for the parent
      await limitInHeader(app, view, 120);
      await deliver(LC.CUT_SLOW);
      await app.check(`!!${limitCard(view)} && ${view}.busy`, "the card during the turn");
      assert.equal((await limitCardState(app, view)).lines.at(-1), `A message from ${parentName} is waiting for this reply.`);
      await app.ev(`${view}.stopBtn.click()`);
      await limitCardReady(app, view);
      assert.equal((await limitCardState(app, view)).lines.at(-1), SOFT_CAP);
      await limitInHeader(app, view, 150);
      await app.check(`${limitCard(view)}.querySelector("button").textContent === "Continue"`, "the raised card");
      assert.equal((await limitCardState(app, view)).lines.at(-1), SOFT_CAP);
      await clickLimitCard(app, view, "Continue");
      await until(async () => promptsIn(app, child).at(-1) === "Continue.", "Continue.");
      await app.check(`!${view}.busy`, "its turn to end");
      await settle();
      assert.deepEqual([(await forwarded()).length, await childReplies(app, parent)], [2, replies]);

      // the window reloads with the card open: the new view goes on with main's chain
      await limitInHeader(app, view, 170);
      await ask();
      const parentCwd = await app.ev(`${VC(parent)}.cwd`);
      await reloadWindow(app, child);
      await app.ev(`openSession(${J({ sessionId: parent, cwd: parentCwd })}, { activate: false })`);
      await limitCardReady(app, view);
      await typeOnLimitCard(app, view, "300");
      await clickLimitCard(app, view, "Raise and continue");
      await until(async () => (await childReplies(app, parent)).length === replies.length + 1, "the second reply in the parent");
      assert.ok((await forwarded()).length === 1 && promptsIn(app, child).at(-1) === "Continue.", "forwarded from the new view");
    },
  },
];

export const checks = [
  {
    name: "baseline-live",
    async run(app) {
      await playScenario(app);
      baseline("live", await app.dump());
    },
  },
  {
    name: "baseline-replay",
    async run(app) {
      await playScenario(app);
      await app.reload();
      baseline("replay", await app.dump());
    },
  },
  {
    // every top-level user/relay/agent message shows HH:MM inside its right padding, clear of its text; one date line
    name: "message-times-live",
    modes: ["off"],
    async run(app) {
      await playScenario(app);
      const r = await app.ev(`(() => {
        const v = ${V};
        const rect = (e) => e.getBoundingClientRect();
        const timed = [...v.log.querySelectorAll(":scope > .msg.user, :scope > .msg.relay, :scope > .msg.agent")].filter((e) => !e.hidden);
        const seps = [...v.log.querySelectorAll(":scope > .day-sep")];
        const bad = (e) => {
          const t = e.querySelector(":scope > .time"), b = e.querySelector(":scope > .body, :scope > .md");
          return !t || !b || rect(t).left < rect(b).right || rect(t).right > rect(e).right || rect(t).top < rect(e).top || rect(t).width === 0;
        };
        return {
          timed: timed.length,
          clocks: timed.map((e) => e.querySelector(":scope > .time")?.textContent ?? null),
          bad: timed.filter(bad).length,
          seps: seps.length,
          sepFirst: seps[0]?.nextElementSibling === timed[0],
          sepText: seps[0]?.textContent === MessageTimes.dayLabel(Date.now()),
          elsewhere: v.el.querySelectorAll(".time").length - timed.length,
        };
      })()`);
      assert.ok(r.timed > 3, "the scenario's three prompts and their answers");
      assert.ok(r.clocks.every((c) => /^\d\d:\d\d$/.test(c ?? "")), JSON.stringify(r.clocks));
      assert.deepEqual({ bad: r.bad, seps: r.seps, sepFirst: r.sepFirst, sepText: r.sepText, elsewhere: r.elsewhere }, { bad: 0, seps: 1, sepFirst: true, sepText: true, elsewhere: 0 });
      // nothing of a message lies under its time: one word, wrapping and unbroken text, relay bubbles, the continue
      // line, and answers that start with a table, an image or code wider than the message
      await app.ev(`(() => {
        const v = ${V};
        const add = (el, name) => { v.flush(); v.append(el); el.dataset.probe = name; };
        add(v.userBubble("ok"), "one word");
        add(v.userBubble("word ".repeat(400)), "wrapping");
        add(v.userBubble("x".repeat(900)), "unbroken");
        add(bubble("relay", "hi", "other"), "relay");
        add(bubble("relay", "relay text ".repeat(200), "a-very-long-session-name-".repeat(12)), "relay, long from");
        add(h("div", { class: "msg user continue" }, h("div", { class: "body" }, MessageQueue.CONTINUE_LABEL)), "continue line");
        const answer = (text, id, name) => { v.stream("agent", text, id); v.flush(); [...v.log.querySelectorAll(":scope > .msg.agent")].at(-1).dataset.probe = name; };
        const cols = Array.from({ length: 40 }, (_, i) => "column_" + i);
        const row = (cells) => "| " + cells.join(" | ") + " |";
        answer([row(cols), row(cols.map(() => "---")), row(cols.map((c) => c + "_value"))].join("\\n"), "probe-table", "wide table first");
        answer("<img src='data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%222000%22 height=%2250%22/>' width='2000' height='50'>", "probe-img", "wide image first");
        answer("~~~\\n" + "c".repeat(500) + "\\n~~~", "probe-code", "long code first");
      })()`);
      await app.idle();
      const under = await app.ev(`(() => {
        const v = ${V};
        const hit = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
        const own = (n) => n.closest(".time, .acts, .copy");
        // what of a rectangle shows: clipped by every scrolling box between its node and the message
        const shown = (q, node, msg) => {
          let r = { left: q.left, right: q.right, top: q.top, bottom: q.bottom };
          for (let p = node; p && p !== msg; p = p.parentElement) {
            if (getComputedStyle(p).overflowX === "visible") continue;
            const c = p.getBoundingClientRect();
            r = { left: Math.max(r.left, c.left), right: Math.min(r.right, c.right), top: Math.max(r.top, c.top), bottom: Math.min(r.bottom, c.bottom) };
          }
          return r;
        };
        const bad = [];
        const probes = [...v.log.querySelectorAll(":scope > [data-probe]")];
        for (const el of probes) {
          const t = el.querySelector(":scope > .time");
          if (!t) { bad.push(el.dataset.probe + ": no time"); continue; }
          const tr = t.getBoundingClientRect();
          let covered = false;
          const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let n = tw.nextNode(); n && !covered; n = tw.nextNode()) {
            if (!n.data.trim() || own(n.parentElement)) continue;
            const range = document.createRange();
            range.selectNodeContents(n);
            covered = [...range.getClientRects()].some((q) => hit(shown(q, n.parentElement, el), tr));
          }
          for (const d of el.querySelectorAll("table, img, pre")) if (!own(d) && hit(shown(d.getBoundingClientRect(), d.parentElement, el), tr)) covered = true;
          if (covered) bad.push(el.dataset.probe);
        }
        return { probes: probes.length, bad };
      })()`);
      assert.deepEqual(under, { probes: 9, bad: [] });
      // the first message of the next day gets its own date line
      const next = await app.ev(`(() => {
        const v = ${V};
        const el = bubble("user", "after midnight");
        v.log.append(el);
        const d = new Date();
        d.setDate(d.getDate() + 1);
        v.stamp(el, d.getTime());
        v.stamp(el, 0); // a second stamp changes nothing
        return { seps: v.log.querySelectorAll(":scope > .day-sep").length, before: el.previousElementSibling?.className, times: el.querySelectorAll(".time").length };
      })()`);
      assert.deepEqual(next, { seps: 2, before: "day-sep", times: 1 });
    },
  },
  {
    // replayed messages take the times of the history: users by ordinal, agents by messageId; never a shifted time
    name: "message-times-replay",
    modes: ["off"],
    async run(app) {
      await playScenario(app);
      await app.reload();
      const SETUP = `const v = ${V};
        const day = (d, h, m) => new Date(2026, 10, d, h, m).getTime();
        const users = [...v.log.querySelectorAll(":scope > .msg.user")];
        const agents = [...v.log.querySelectorAll(":scope > .msg.agent")].filter((e) => typeof e._messageId === "string");
        const clock = (e) => e.querySelector(":scope > .time")?.textContent ?? null;`;
      const r = await app.ev(`(() => {
        ${SETUP}
        const before = v.el.querySelectorAll(".time, .day-sep").length; // the scripted session has no events.jsonl
        users[1].hidden = true; // an empty replayed prompt: counted, not stamped
        const last = agents.at(-1);
        v.applyTimes({ users: [day(21, 20, 22), day(21, 20, 30), day(22, 9, 5)], agents: Object.fromEntries(agents.map((e) => [e._messageId, e === last ? day(22, 9, 6) : day(21, 20, 23)])) });
        const seps = [...v.log.querySelectorAll(":scope > .day-sep")];
        return {
          before, users: users.length, agents: agents.length > 1,
          userClocks: users.map(clock), agentClocks: [...new Set(agents.map(clock))],
          seps: seps.map((s) => [s.textContent === MessageTimes.dayLabel(day(21, 12, 0)), s.textContent === MessageTimes.dayLabel(day(22, 12, 0)), users.indexOf(s.nextElementSibling)]),
        };
      })()`);
      assert.deepEqual(r, {
        before: 0, users: 3, agents: true,
        userClocks: ["20:22", null, "09:05"], agentClocks: ["20:23", "09:06"],
        seps: [[true, false, 0], [false, true, 2]],
      });
      // one user time too few: no user message is stamped, the agent ones are; a late block of the history keeps its time
      await app.reload();
      const m = await app.ev(`(() => {
        ${SETUP}
        v.applyTimes({ users: [day(21, 20, 22), day(21, 20, 30)], agents: { ...Object.fromEntries(agents.map((e) => [e._messageId, day(21, 20, 23)])), "late-1": day(21, 20, 40) } });
        v.stream("agent", "late", "late-1");
        v.flush();
        const late = [...v.log.querySelectorAll(":scope > .msg.agent")].at(-1);
        return { userClocks: users.map(clock), agentClocks: [...new Set(agents.map(clock))], late: clock(late), seps: v.log.querySelectorAll(":scope > .day-sep").length };
      })()`);
      assert.deepEqual(m, { userClocks: [null, null, null], agentClocks: ["20:23"], late: "20:40", seps: 1 });
    },
  },
  {
    // the real open path: the reopened session's events.jsonl is read (api.messageTimes) and its times are shown
    name: "message-times-history",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const v = `views.get(${JSON.stringify(HISTORY_ID)})`;
      await playScenario(app);
      const ids = await app.ev(`[...${v}.log.querySelectorAll(":scope > .msg.agent")].map((e) => e._messageId)`);
      assert.ok(ids.length > 1 && ids.every((id) => typeof id === "string"), JSON.stringify(ids));
      const iso = (d, h, m) => new Date(2026, 10, d, h, m, 30).toISOString();
      const user = (d, h, m) => ({ type: "user.message", data: { content: "x" }, timestamp: iso(d, h, m) });
      const answer = (id, d, h, m) => ({ type: "assistant.message", data: { messageId: id, content: "x" }, timestamp: iso(d, h, m) });
      const dir = path.join(app.dir, "copilot-home", "session-state", HISTORY_ID);
      mkdirSync(dir, { recursive: true });
      const events = [
        { type: "session.start", data: {}, timestamp: iso(21, 9, 0) },
        user(21, 20, 22),
        ...ids.slice(0, -1).map((id) => answer(id, 21, 20, 23)),
        user(21, 23, 58),
        user(22, 9, 5),
        answer(ids.at(-1), 22, 9, 6),
      ];
      writeFileSync(path.join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
      await app.reload();
      const r = await app.ev(`(() => {
        const v = ${v};
        const clock = (e) => e.querySelector(":scope > .time")?.textContent ?? null;
        const users = [...v.log.querySelectorAll(":scope > .msg.user")];
        const agents = [...v.log.querySelectorAll(":scope > .msg.agent")];
        return {
          userClocks: users.map(clock),
          agentClocks: [...new Set(agents.map(clock))],
          sepsBeforeUser: [...v.log.querySelectorAll(":scope > .day-sep")].map((s) => users.indexOf(s.nextElementSibling)),
        };
      })()`);
      assert.deepEqual(r, { userClocks: ["20:22", "23:58", "09:05"], agentClocks: ["20:23", "09:06"], sepsBeforeUser: [0, 2] });
    },
  },
  {
    // the agent sends no usage_update on session/load: the header's context meter starts with the figures the
    // session's last run left in events.jsonl (its shutdown's currentTokens, its last call's maxPromptTokens)
    name: "context-on-load",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const v = `views.get(${JSON.stringify(HISTORY_ID)})`;
      await playScenario(app);
      assert.equal(await app.ev(`${v}.usageLabel.textContent`), "context: —", "the scenario reports no usage");
      const at = "2026-11-26T10:00:00.000Z";
      const events = [
        { type: "session.start", data: {}, timestamp: at },
        // the shutdown counts deferred tools the model never gets: the last call's prompt is the figure
        { type: "session.usage_record", data: { usage: { inputTokens: 56402, maxPromptTokens: 200000, interactionType: "conversation-agent", toolTokenCount: 22215 } }, timestamp: at },
        { type: "session.shutdown", data: { currentTokens: 138904, systemTokens: 18269, conversationTokens: 15126, toolDefinitionsTokens: 105504 }, timestamp: at },
      ];
      const dir = path.join(app.dir, "copilot-home", "session-state", HISTORY_ID);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
      await app.reload();
      await app.check(`${v}.usageLabel.textContent.startsWith("56.4k / 200k · 28%")`, "the context meter from the file");
      assert.equal(await app.ev(`${v}.usageChip.classList.contains("ok")`), true);
    },
  },
  {
    // the open fails: the dead view settles (no running mark, no background line) with the error line last; a few
    // times, as the order of the answer and the replay's end used to vary. Copilot refuses the resume before the
    // history is read (getEvents only after a resume, design 3.6), so nothing is replayed
    name: "failed-load-settles",
    modes: ["off"],
    scenario: path.join(SCENARIOS, "failing-load-scenario.mjs"),
    async run(app) {
      await playScenario(app);
      for (let i = 1; i <= 6; i++) {
        await app.reload();
        const v = `views.get("scripted-work")`;
        const state = await app.ev(`({ dead: ${v}.dead, running: ${v}.log.querySelectorAll(".mark.running").length, bg: ${v}.bgEl.hidden ? "" : ${v}.bgEl.textContent })`);
        assert.deepStrictEqual(state, { dead: true, running: 0, bg: "" }, `failed load ${i}`);
        const dump = await app.dump();
        assert.equal(dump.thread, "", `failed load ${i}: nothing replayed`);
        assert.deepStrictEqual(dump.log.at(-1), ["msg error", null, null, false], `failed load ${i}: the error line`);
        assert.match(await app.ev(`${v}.log.lastElementChild.textContent`), /^Could not resume this session: .*scripted load failure/, `failed load ${i}: the error`);
      }
    },
  },
  {
    // closed while it resumes and opened again: the second view ends its replay (the first open's end must not
    // take the second one's wait, nor end it early), and its session is the runtime's: main drops the first open's
    // handle without a disconnect, which would end the second one's session on the same runtime (sdk-backend.mjs,
    // close; the double cancels a resume under way, and fails later calls, after a detach of the id [run])
    name: "reopen-while-resuming",
    modes: ["off"],
    scenario: path.join(SCENARIOS, "slow-load-scenario.mjs"),
    async run(app) {
      await playScenario(app);
      const id = JSON.stringify("scripted-work");
      await app.ev(`(async () => {
        window.confirm = () => true; // "still working, close?": yes
        const cwd = views.get(${id}).cwd;
        await closeView(${id});
        openSession({ sessionId: ${id}, cwd });
        await new Promise((r) => setTimeout(r, 500));
        await closeView(${id});
        openSession({ sessionId: ${id}, cwd });
      })()`);
      await app.idle();
      assert.equal(await app.ev(`views.get(${id}).statusEl.textContent === "Resuming session…"`), false);
      assert.deepStrictEqual(await app.dump(), readBaseline("replay"));
      // a prompt after the reopen goes through (the scenario has no fourth reply: the turn ends without one)
      await app.send("One more.");
      await app.idle();
      const after = await app.ev(`(() => { const v = views.get(${id}); return { dead: v.dead, busy: v.busy, errors: v.log.querySelectorAll(".msg.error").length, last: [...v.log.querySelectorAll(":scope > .msg.user")].at(-1)?.textContent.includes("One more.") }; })()`);
      assert.deepStrictEqual(after, { dead: false, busy: false, errors: 0, last: true });
      assert.equal(promptsOf(app, "scripted-work").at(-1), "One more.", "the runtime stored it");
    },
  },
  {
    // local models (design 2026-12-05-ollama-local-models, 5.1): with the setting on, the session's model select lists
    // the tool-capable Ollama model ("gemma4:12b (local, free)", not the other one), and choosing it applies
    name: "local-model-in-select",
    scenario: OLLAMA_SCENARIO,
    modes: ["off"],
    settings: { localModels: { enabled: true } },
    async run(app) {
      await app.newSession();
      const sel = `[...document.querySelectorAll("select")].find((x) => [...x.options].some((o) => o.textContent.startsWith("gemma4:12b (local, free)")))`;
      await app.check(`!!(${sel})`, "the local model in a model select");
      assert.equal(await app.ev(`[...document.querySelectorAll("select option")].some((o) => o.textContent.startsWith("tiny:1b"))`), false, "no model without tools");
      await app.ev(`(() => { const s = ${sel}; const o = [...s.options].find((x) => x.textContent.startsWith("gemma4:12b (local, free)")); s.value = o.value; s.dispatchEvent(new Event("change")); })()`);
      await app.check(`(${sel}).selectedOptions[0].textContent.startsWith("gemma4:12b (local, free)")`, "the choice to stay");
      assert.deepEqual(await app.ev(`[...document.querySelectorAll(".msg.error")].map((e) => e.textContent)`), [], "no error line");
    },
  },
  {
    // local models (5.2): the Settings section shows the last discovery once a session opened, unchecking it stores
    // enabled: false (the helper kept), and the helper select lists the tool-capable model
    name: "local-settings",
    scenario: OLLAMA_SCENARIO,
    modes: ["off"],
    settings: { localModels: { enabled: true } },
    async run(app) {
      await app.ev(`document.querySelector("#btn-settings").click()`);
      await app.check(`document.querySelector("#settings").open`, "the Settings window");
      assert.equal(await app.ev(`document.querySelector("#set-local").checked`), true);
      assert.match(await app.ev(`document.querySelector("#set-local-status").textContent`), /^Not checked yet: open a session\.$/);
      await app.ev(`document.querySelector("#settings").close()`);
      await app.newSession();
      await app.ev(`document.querySelector("#btn-settings").click()`);
      await app.check(`document.querySelector("#settings").open`, "the Settings window");
      await app.check(`/^Found at .+: gemma4:12b\.$/.test(document.querySelector("#set-local-status").textContent)`, "the discovery line");
      assert.deepEqual(await app.ev(`[...document.querySelector("#set-helper").options].map((o) => o.textContent)`), ["None", "gemma4:12b"]);
      await app.ev(`(() => { const s = document.querySelector("#set-helper"); s.value = s.options[1].value; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      await app.ev(`document.querySelector("#set-local").click()`);
      await app.ev(`document.querySelector("#set-close").click()`);
      await app.check(`!document.querySelector("#settings").open`, "the Settings window to close");
      await app.check(`api.getSettings().then((s) => s.localModels.enabled === false)`, "the setting saved");
      const l = await app.ev(`api.getSettings().then((s) => s.localModels)`);
      assert.equal(l.enabled, false);
      assert.match(l.helperModel, /\/gemma4:12b$/);
    },
  },
  {
    // local models (5.2): a session pinned to gemma whose Copilot restarts with Ollama down (a new Setup command whose
    // runtime plays ollama-down-scenario.mjs) is held: the hold line names the model, the Model select shows it as
    // "(local, not available)" and every Copilot model is a choice. A restart with Ollama up (the Settings command
    // again) ends the hold in the kept view; held again, a window reload shows the line again; a prompt does not run;
    // picking a Copilot model ends the hold and the prompt runs
    name: "local-hold",
    scenario: OLLAMA_SCENARIO,
    modes: ["off"],
    settings: { localModels: { enabled: true } },
    sessionId: HISTORY_ID,
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const V = `views.get(${id})`;
      const D = `document.querySelector("#prompt-dialog")`;
      const modelSel = `[...(${V}?.selects.querySelectorAll("select") ?? [])].find((x) => [...x.options].some((o) => o.textContent.startsWith("gemma4:12b (local")))`;
      const shownModel = `(${modelSel})?.selectedOptions[0]?.textContent`;
      const pinsFile = path.join(app.dir, "config", "copilot-relay-desktop", "local-pins.json");
      const down = agentLine("--tag down", { SCRIPTED_SCENARIO: OLLAMA_DOWN_SCENARIO });
      /** Setup with a new command (empty: the Settings command): the session's Copilot restarts, the view stays. */
      const restartWith = async (command) => {
        await app.ev(`${V}.el.querySelector(".head .prompt-btn").click()`);
        await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the Setup dialog");
        await app.ev(`(() => { const t = ${D}.querySelector(".pe-command"); t.value = ${JSON.stringify(command)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
        await app.ev(`document.querySelector("#prompt-ok").click()`);
        await app.check(`!${D}.open`, "the dialog to close");
      };
      const held = async () => {
        await app.check(`!${V}.holdLine.hidden`, "the hold line");
        assert.match(await app.ev(`${V}.holdLine.textContent`), /gemma4:12b/);
        await app.check(`${shownModel} === "gemma4:12b (local, not available)"`, "the pin, not available, as the current model");
      };
      await app.newSession();
      await app.check(`!!(${modelSel})`, "the local model in the Model select");
      await app.ev(`(() => { const s = ${modelSel}; s.value = [...s.options].find((x) => x.textContent.startsWith("gemma4:12b (local, free)")).value; s.dispatchEvent(new Event("change")); })()`);
      await app.send("First.");
      await app.idle();
      await until(async () => existsSync(pinsFile) && /gemma4:12b/.test(readFileSync(pinsFile, "utf8")), "the pin stored");
      // its Copilot restarts with Ollama down: held
      await restartWith(down);
      await held();
      const copilot = await app.ev(`[...(${modelSel}).options].map((o) => o.value).filter((v) => !v.startsWith("ollama-"))`);
      assert.deepEqual(copilot, ["claude-sonnet-5.5", "gpt-5.5"], "every Copilot model is a choice");
      // a restart with Ollama up: the kept view's line goes, the session is back on gemma
      await restartWith("");
      await app.check(`${V}.holdLine.hidden`, "the hold line to go after a restart with Ollama up");
      await app.check(`${shownModel}?.startsWith("gemma4:12b (local, free)")`, "the session back on gemma");
      // held again; a window reload shows the line again (the session stays open in main)
      await restartWith(down);
      await held();
      await reloadWindow(app, HISTORY_ID);
      await app.check(`!${V}.holdLine.hidden`, "the hold line after the reload");
      assert.match(await app.ev(`${V}.holdLine.textContent`), /gemma4:12b/);
      // a prompt waits
      await app.send("Second.");
      await new Promise((r) => setTimeout(r, 1000));
      assert.equal(promptsOf(app, HISTORY_ID).includes("Second."), false, "the held prompt did not run");
      assert.equal(await app.ev(`!${V}.holdLine.hidden`), true, "still held");
      // a Copilot model: the hold ends and the prompt runs
      await app.check(`${shownModel} === "gemma4:12b (local, not available)"`, "the Model select after the reload");
      await app.ev(`(() => { const s = ${modelSel}; s.value = "claude-sonnet-5.5"; s.dispatchEvent(new Event("change")); })()`);
      await app.check(`${V}.holdLine.hidden`, "the hold line to go");
      await app.idle();
      await until(async () => promptsOf(app, HISTORY_ID).includes("Second."), "the prompt to run");
      assert.deepEqual(await app.ev(`[...${V}.log.querySelectorAll(".msg.error")].map((e) => e.textContent)`), [], "no error line");
    },
  },
  {
    // Opening and closing Settings without touching the select keeps the mode, in the page and on disk (a relaunch reads it back)
    name: "save-keeps-mode",
    modes: ["all"],
    async run(app) {
      await app.ev(`document.querySelector("#btn-settings").click()`);
      await app.check(`document.querySelector("#settings").open`, "the Settings window");
      await app.ev(`document.querySelector("#set-close").click()`);
      await app.check(`!document.querySelector("#settings").open`, "the Settings window to close");
      assert.equal(await app.ev(`api.getSettings().then((s) => s.activityPanel)`), "all");
      await app.close({ keep: true });
      const again = await launch({ scenario: PANEL_SCENARIO, dir: app.dir });
      try {
        assert.equal(await again.ev(`api.getSettings().then((s) => s.activityPanel)`), "all");
        await again.ev(`document.querySelector("#btn-settings").click()`);
        await again.check(`document.querySelector("#settings").open`, "the Settings window");
        assert.equal(await again.ev(`document.querySelector("#set-activity").value`), "all");
      } finally {
        await again.close();
      }
    },
  },
  {
    // Settings is a page over the whole window: the list of sections, one section shown; a change is saved at once, a
    // typed text when its field is left or the window closes; the keyboard moves in the list; Enter keeps the window
    name: "settings-page",
    modes: ["off"],
    async run(app) {
      const open = async () => {
        await app.click("#btn-settings");
        await app.check(`document.querySelector("#settings").open`, "the Settings page");
      };
      const closed = () => app.check(`!document.querySelector("#settings").open`, "Settings to close");
      const shown = () => app.ev(`[...document.querySelectorAll("#settings .set-section")].filter((e) => e.offsetHeight > 0).map((e) => e.id)`);
      const tab = (name) => app.click(`#settings [aria-controls="${name}"]`);
      await app.resize(1400, 900);
      await open();
      const r = await app.ev(`(() => { const b = document.querySelector("#settings").getBoundingClientRect(); return [b.left, b.top, b.width, b.height, innerWidth, innerHeight]; })()`);
      assert.deepStrictEqual(r.slice(0, 4), [0, 0, r[4], r[5]], "covers the window");
      assert.deepStrictEqual(
        await app.ev(`[...document.querySelectorAll("#settings [role=tab]")].map((e) => e.textContent)`),
        ["Copilot", "Sessions", "Prompts", "Hooks", "Schedules", "Cache keeper", "Local models (Ollama)", "Relay", "Files", "About"],
        "the sections, in order",
      );
      assert.deepStrictEqual(await shown(), ["sec-copilot"], "the first section alone");
      assert.equal(await app.ev(`document.activeElement.id`), "tab-sec-copilot", "the focus on its tab");
      // every section fits, beside the list and under it
      for (const [w, beside] of [[1400, true], [760, false]]) {
        await app.resize(w, 900);
        await app.check(`(document.querySelector(".set-nav").getBoundingClientRect().right <= document.querySelector("#settings .page-body").getBoundingClientRect().left) === ${beside}`, `the list ${beside ? "beside" : "above"} at ${w} px`);
        for (const id of await app.ev(`[...document.querySelectorAll("#settings .set-section")].map((e) => e.id)`)) {
          await tab(id);
          assert.deepStrictEqual(await shown(), [id], "one section shown");
          assert.ok(await app.ev(`(() => { const b = document.querySelector("#settings .page-body"); return b.scrollWidth <= b.clientWidth; })()`), `no horizontal scroll in ${id} at ${w} px`);
        }
      }
      // a box is saved when clicked, without closing
      await tab("sec-sessions");
      const before = await app.ev(`api.getSettings().then((s) => s.queueMidTurn)`);
      await app.click("#set-queue");
      await app.check(`api.getSettings().then((s) => s.queueMidTurn === ${!before})`, "the box saved at once");
      await app.check(`document.querySelector("#set-status").textContent === "Saved"`, "the Saved note");
      // the command: Enter saves it and the window stays; a typed one is saved by Escape too
      const type = (text) => app.ev(`(() => { const i = document.querySelector("#set-command"); i.focus(); i.select(); document.execCommand("insertText", false, ${JSON.stringify(text)}); })()`);
      await tab("sec-copilot");
      await type("copilot-one");
      await app.pressEnter();
      await app.check(`api.getSettings().then((s) => s.copilotCommand === "copilot-one")`, "the command saved by Enter");
      assert.equal(await app.ev(`document.querySelector("#settings").open`), true, "Enter keeps the window open");
      await app.check(`document.querySelector("#set-hint").textContent.includes("Currently used: copilot-one")`, "the hint follows");
      await type("copilot-two");
      await app.pressEscape();
      await closed();
      await app.check(`api.getSettings().then((s) => s.copilotCommand === "copilot-two")`, "the typed command saved by Escape");
      // a text typed and left for another section
      await open();
      await type("copilot-three");
      await tab("sec-relay");
      await app.check(`api.getSettings().then((s) => s.copilotCommand === "copilot-three")`, "the typed command saved by leaving");
      // ⚙ comes back to the last section, not to Schedules
      await tab("schedules");
      await app.click("#set-close");
      await closed();
      await open();
      assert.deepStrictEqual(await shown(), ["sec-relay"], "the last settings section");
      // the keyboard in the list
      const arrow = (key) => app.ev(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
      await arrow("ArrowDown");
      assert.deepStrictEqual([await shown(), await app.ev(`document.activeElement.id`)], [["sec-files"], "tab-sec-files"], "ArrowDown");
      await arrow("Home");
      assert.deepStrictEqual(await shown(), ["sec-copilot"], "Home");
      // Escape and at once ⚙ again, before the late close event: the typed text is saved and shown, the window stays
      await type("copilot-four");
      await app.ev(`(() => { document.querySelector("#settings").close(); return settingsPage.open(); })()`);
      await new Promise((r) => setTimeout(r, 500));
      assert.deepStrictEqual(await app.ev(`[document.querySelector("#settings").open, document.querySelector("#set-command").value]`), [true, "copilot-four"], "reopened at once");
      // an emptied number goes back to its default
      await tab("sec-keeper");
      await app.ev(`(() => { const i = document.querySelector("#set-keeper-pings"); i.value = ""; i.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      await app.check(`document.querySelector("#set-keeper-pings").value === "6"`, "the default number of prompts");
      await app.check(`document.querySelector("#set-status").textContent === ""`, "the Saved note to go");
      // a value main refuses as the window closes: said in the sidebar, and still in its field when opened again
      await tab("sec-copilot");
      const long = "x".repeat(4001);
      await app.ev(`(() => { const i = document.querySelector("#set-command"); i.value = ${JSON.stringify(long)}; i.dispatchEvent(new Event("input", { bubbles: true })); settingsPage.close(); })()`);
      await app.check(`document.querySelector("#side-status").textContent.startsWith("Settings: Not saved:")`, "the failure in the sidebar");
      await open();
      assert.equal(await app.ev(`document.querySelector("#set-command").value`), long, "the refused text kept");
      assert.match(await app.ev(`document.querySelector("#set-status").textContent`), /^Not saved: /);
      assert.equal(await app.ev(`api.getSettings().then((s) => s.copilotCommand)`), "copilot-four", "the stored command kept");
      // a session closing in the background keeps the window; one shown closes it
      await app.ev(`activate(null, { keepPage: true })`);
      assert.equal(await app.ev(`document.querySelector("#settings").open`), true, "keepPage");
      await app.ev(`activate(null)`);
      await closed();
    },
  },
  {
    // Settings → About: the build's version, commit and date as main serves them; a click on the commit copies it whole;
    // without a commit the cell is plain text (nothing to copy)
    name: "settings-about",
    modes: ["off"],
    async run(app) {
      await app.ev(`document.querySelector("#btn-settings").click()`);
      await app.check(`document.querySelector("#settings").open && document.querySelector("#about-version").textContent !== ""`, "the About section filled");
      await app.click("#tab-sec-about");
      const want = await app.ev(`api.buildInfo().then((i) => UiState.buildInfoView(i))`);
      const shown = await app.ev(`["#about-version", "#about-commit", "#about-built"].map((s) => document.querySelector(s).textContent)`);
      assert.deepEqual(shown, [want.version, want.commit, want.built], "the section shows main's build info");
      // run from source in the checkout: no build date, a commit
      assert.equal(want.built, "run from source", "no build-info.json in the checkout");
      assert.ok(want.commitFull, "the checkout's commit");
      await app.ev(`document.querySelector("#about-commit button").click()`);
      await app.check(`document.querySelector(".toast")?.textContent === "Commit copied"`, "the copy toast");
      assert.equal(await app.ev(`navigator.clipboard.readText()`), want.commitFull, "the full SHA on the clipboard");
      // a packaged build: its version and date; and without a commit, plain "unknown"
      await app.ev(`renderAbout({ version: "0.48.0", commit: null, dirty: false, date: "2026-12-17T14:08:00.000Z", dev: false })`);
      assert.deepEqual(
        await app.ev(`["#about-version", "#about-commit"].map((s) => document.querySelector(s).textContent)`),
        ["0.48.0", "unknown"],
      );
      assert.equal(await app.ev(`document.querySelector("#about-commit button")`), null, "no copy button without a commit");
      assert.equal(await app.ev(`document.querySelector("#about-built").title`), "2026-12-17T14:08:00.000Z", "the UTC time as the title");
      assert.match(await app.ev(`document.querySelector("#about-built").textContent`), /^2026-12-1[78] \d\d:\d\d$/, "the local time");
      await app.pressEscape();
      await app.check(`!document.querySelector("#settings").open`, "Settings closed");
    },
  },
  {
    // Hooks is a section of Settings: a hook is added, edited, switched off and deleted in the app's own hook file (in
    // the launch's COPILOT_HOME); a script-only event has no prompt; a typed form survives a close and keeps its scope;
    // a file changed on disk is not overwritten unasked; a broken one is shown and left alone
    name: "hooks-section",
    modes: ["off"],
    scenario: HOOKS_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      await app.newSession(); // its folder makes the repository a scope
      const file = path.join(app.dir, "copilot-home", "hooks", "copilot-relay.json");
      const stored = () => JSON.parse(readFileSync(file, "utf8"));
      const Q = (s) => `document.querySelector("#sec-hooks ${s}")`;
      const press = async (text) => {
        const button = `[...document.querySelectorAll("#sec-hooks button")].find((b) => b.textContent === ${JSON.stringify(text)} && !b.disabled)`;
        await app.check(`!!${button}`, `the button ${text}`);
        await app.ev(`(() => { const b = ${button}; b.focus(); b.click(); })()`);
      };
      const type = (s, text) => app.ev(`(() => { const i = ${Q(s)}; i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      const choose = (s, value) => app.ev(`(() => { const i = ${Q(s)}; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      const kinds = () => app.ev(`[...${Q(".hk-kind")}.options].map((o) => o.value)`);
      const listed = (name) => app.check(`[...document.querySelectorAll("#sec-hooks .hk-row b")].map((b) => b.textContent).join() === ${JSON.stringify(name)}`, `the list: ${name || "no hooks"}`);
      const focused = (key) => app.check(`document.activeElement.dataset.key === ${JSON.stringify(key)}`, `the focus on ${key}`);
      const gone = () => app.check(`!document.querySelector("#settings").open && !HooksSettings.isOpen()`, "Settings to close");
      const reopen = async () => {
        await app.click("#btn-settings"); // ⚙ comes back to Hooks: it has no button of its own
        await app.check(`document.querySelector("#settings").open && HooksSettings.isOpen()`, "the Hooks section again");
      };
      await app.click("#btn-settings");
      await app.check(`document.querySelector("#settings").open`, "the Settings page");
      await app.click("#tab-sec-hooks");

      // the hooks of other files: text only, whatever it holds
      await app.check(`${Q(".hk-others td:nth-child(3)")}?.textContent === ${JSON.stringify(HOOKS_MARKUP)}`, "the other hook's source as text");
      assert.equal(await app.ev(`!!${Q("img")} || !!window.__injected`), false, "no markup of a hook file is made");
      assert.deepStrictEqual(await app.ev(`[...document.querySelectorAll("#sec-hooks .hk-others > p")].map((p) => p.textContent)`), ["a warning", "an error"]);

      // add an inline prompt; an event without prompts offers none and switches back to a script
      await press("+ Add hook");
      await app.check(`document.activeElement === ${Q(".hk-name")}`, "the form, its name focused");
      await choose(".hk-event", "agentStop");
      assert.deepStrictEqual(await kinds(), ["script", "prompt"]);
      await choose(".hk-kind", "prompt");
      await choose(".hk-event", "sessionEnd");
      assert.deepStrictEqual([await kinds(), await app.ev(`${Q(".hk-kind")}.value`)], [["script"], "script"], "no prompt on sessionEnd");
      await choose(".hk-event", "agentStop");
      await choose(".hk-kind", "prompt");
      await type(".hk-name", HOOKS_MARKUP);
      await type(".hk-content textarea", "Run the tests.");
      await press("Save");
      await listed(HOOKS_MARKUP);
      const item = stored().hooks.agentStop[0];
      const id = item._relay.id;
      assert.deepStrictEqual([item._relay.name, item._relay.kind, item._relay.source], [HOOKS_MARKUP, "prompt", "inline"]);
      assert.equal(readFileSync(path.join(path.dirname(file), "copilot-relay", `${id}.md`), "utf8"), "Run the tests.");
      await focused(`edit:${id}`);
      // the open session's runtime has no plugins.reload
      const reloadFailed = `[...document.querySelectorAll("#sec-hooks .hk-status")].some((p) => p.textContent === "Not applied to an open session: it applies to new sessions.")`;
      await app.check(reloadFailed, "the failed reload said");
      assert.equal(await app.ev(`!!${Q("img")} || !!window.__injected`), false, "a name is text");

      // edit the name; the file changes on disk meanwhile: the first Save writes nothing, the second one does
      await press("Edit");
      await app.check(`${Q(".hk-content textarea")}?.value === "Run the tests."`, "the form with the prompt's text");
      await type(".hk-name", "tests");
      writeFileSync(file, `${JSON.stringify({ ...stored(), note: "by hand" })}\n`);
      // a button disabled while it saves would lose the focus at the next frame
      assert.equal(await app.ev(`(() => { const b = ${Q("form button[type=submit]")}; b.focus(); b.click(); return b.disabled; })()`), false, "Save stays enabled while it saves");
      await app.check(`${Q("form .sch-error")}?.textContent.startsWith("The hook file changed on disk.")`, "the change on disk said in the form");
      assert.equal(await app.ev(`${Q(".hk-name")}.value`), "tests", "the typed name stays");
      await app.check(`document.activeElement.textContent === "Save"`, "the focus still on Save");
      assert.equal(stored().hooks.agentStop[0]._relay.name, HOOKS_MARKUP, "nothing written yet");
      await press("Save");
      await listed("tests");
      assert.deepStrictEqual([stored().hooks.agentStop[0]._relay.name, stored().note], ["tests", "by hand"]);
      const { note, ...own } = stored();
      writeFileSync(file, JSON.stringify(own)); // without it the last delete removes the file

      // switched off: the list was read before the write above, so the first click only reads it again
      const toggle = `[data-key='on:${id}']`;
      assert.equal(await app.ev(`${Q(toggle)}.getAttribute("aria-label")`), "Hook tests", "the switch is named after the hook, without its state");
      await app.check(reloadFailed, "the failed reload of the last save");
      await app.click(`#sec-hooks ${toggle}`);
      await app.check(`${Q(".hk-status")}.textContent.startsWith("The hook file changed on disk.") && ${Q(toggle)}.checked`, "the change on disk said in the list");
      assert.equal(await app.ev(reloadFailed), true, "nothing was written: the earlier failed reload is still said");
      await until(async () => !(await app.ev(`${Q(toggle)}.checked`)) || (await app.click(`#sec-hooks ${toggle}`)), "the hook switched off");
      await until(async () => stored()._relay?.disabled?.length === 1, "the hook among the switched-off ones");
      assert.deepStrictEqual([stored()._relay.disabled[0].event, stored().hooks?.agentStop], ["agentStop", undefined]);

      // a typed form survives a close and another section, and says its scope
      await app.check(reloadFailed, "the failed reload of the switch");
      await app.click("#tab-sec-copilot");
      await app.click("#tab-sec-hooks");
      await listed("tests");
      assert.equal(await app.ev(reloadFailed), false, "a failed reload that was seen is not said again");
      await press("+ Add hook");
      await type(".hk-name", "Typed");
      // a reload that fails while the form is open is said when the list is back, also after a close
      await app.ev(`(async () => { for (const on of [true, false]) await api.hooksSetEnabled(null, ${JSON.stringify(id)}, on, (await api.hooksList(null)).rev); })()`);
      await new Promise((r) => setTimeout(r, 300)); // its failures come after the writes' answers
      await app.pressEscape();
      await gone();
      await reopen();
      assert.equal(await app.ev(`${Q(".hk-name")}?.value`), "Typed", "the typed name after a close");
      await app.click("#tab-sec-copilot");
      await app.click("#tab-sec-hooks");
      assert.equal(await app.ev(`${Q(".hk-name")}?.value`), "Typed", "the typed name after another section");
      assert.equal(await app.ev(`${Q(".hk-where")}.textContent`), "Scope: All repositories");
      await press("Cancel");
      await focused("add");
      await app.check(reloadFailed, "the failed reload that came while the form was open");

      // the repository: a script file in it is stored relative, one outside it warns; deleted, its row says so
      await app.check(`[...${Q(".hk-scope select")}.options].some((o) => o.value === ${JSON.stringify(realpathSync(work))})`, "the repository among the scopes");
      await choose(".hk-scope select", realpathSync(work));
      await listed("");
      await app.check(`${Q(".hk-others")}.textContent.includes("no discovery here")`, "the failed discovery in one line");
      await press("+ Add hook");
      assert.equal(await app.ev(`${Q(".hk-where")}.textContent`), `Scope: ${realpathSync(work)}`);
      assert.equal(await app.ev(`!!${Q(".hk-scope")}`), false, "the form's scope cannot change");
      await choose(".hk-event", "preToolUse");
      await choose(".hk-source", "file");
      await type(".hk-name", "guard");
      await type("#hk-file", path.join(app.dir, "guard.ps1"));
      assert.deepStrictEqual(await app.ev(`[...document.querySelectorAll("#sec-hooks form .hk-mark")].map((p) => p.textContent)`), [
        "This script has only PowerShell. In a repository it blocks the tools of people on Linux and macOS.",
        "This file is outside the repository. Others will not have it, and the hook would block their tool calls.",
      ]);
      const guard = path.join(realpathSync(work), "guard.sh");
      writeFileSync(guard, "exit 0\n");
      await type("#hk-file", guard);
      assert.equal(await app.ev(`!!${Q("form .hk-mark")}`), false, "no warning left");
      await press("Save");
      await listed("guard");
      const repoFile = path.join(work, ".github", "hooks", "copilot-relay.json");
      assert.equal(JSON.parse(readFileSync(repoFile, "utf8")).hooks.preToolUse[0]._relay.file, "guard.sh");

      // its command changed by hand, as in a cloned repository: marked, not switched on until a save writes it anew
      const inRepo = () => JSON.parse(readFileSync(repoFile, "utf8"));
      const changed = inRepo();
      const guardItem = changed.hooks.preToolUse[0];
      const guardOn = `[data-key='on:${guardItem._relay.id}']`;
      const markOf = (text) => `[...document.querySelectorAll("#sec-hooks .hk-row .hk-mark")].some((p) => p.textContent.startsWith(${JSON.stringify(text)}))`;
      guardItem.bash = "exit 1";
      writeFileSync(repoFile, JSON.stringify({ version: 1, _relay: { disabled: [{ event: "preToolUse", hook: guardItem }] } }));
      await choose(".hk-scope select", realpathSync(work));
      await app.check(markOf("Edited outside the app"), "the mark of an edited hook");
      await app.click(`#sec-hooks ${guardOn}`);
      await app.check(`${Q(".hk-status")}.textContent.startsWith("This hook was edited outside the app") && !${Q(guardOn)}.checked`, "the refusal, the hook still off");
      await press("Edit");
      await press("Save");
      await listed("guard");
      assert.equal(await app.ev(markOf("Edited outside the app")), false, "the save took it over");
      assert.equal(inRepo()._relay.disabled[0].hook.bash, "bash './guard.sh'");
      await until(async () => (await app.ev(`${Q(guardOn)}.checked`)) || (await app.click(`#sec-hooks ${guardOn}`)), "the hook switched on");
      await until(async () => inRepo().hooks?.preToolUse?.length === 1, "the hook among the switched-on ones");

      rmSync(guard);
      await choose(".hk-scope select", "");
      await listed("tests");
      await choose(".hk-scope select", realpathSync(work));
      await app.check(`${Q(".hk-row .hk-mark")}?.textContent.includes("blocks every tool call")`, "the missing script's mark");
      await press("Delete");
      await press("Delete");
      await listed("");
      assert.equal(existsSync(repoFile), false, "the repository's file gone");

      // a file that does not parse: its error, no writes
      await choose(".hk-scope select", "");
      await listed("tests");
      const good = readFileSync(file, "utf8");
      writeFileSync(file, "{ broken");
      await choose(".hk-scope select", "");
      await app.check(`${Q(".hk-status")}.textContent.startsWith("The hook file cannot be read") && ${Q("[data-key=add]")}.disabled`, "the broken file's error, no Add");
      writeFileSync(file, good);
      await choose(".hk-scope select", "");

      // delete, with the confirmation in the row: the focus goes to its Cancel; the file goes with the last hook
      await listed("tests");
      await press("Delete");
      await app.check(`${Q(".hk-row .sch-actions")}.textContent.includes('Delete "tests"?') && document.activeElement.textContent === "Cancel"`, "the confirmation, Cancel focused");
      assert.deepStrictEqual(await app.ev(`[...document.querySelectorAll("#sec-hooks .sch-actions button")].map((b) => document.getElementById(b.getAttribute("aria-describedby"))?.textContent)`), ['Delete "tests"?', 'Delete "tests"?'], "both buttons are described by the question");
      await press("Cancel");
      await focused(`delete:${id}`);
      assert.equal(existsSync(file), true, "still there");
      await press("Delete");
      await press("Delete");
      await listed("");
      assert.equal(existsSync(file), false, "the hook file gone");

      // no horizontal scroll in a narrow window, the form included
      await app.resize(760, 900);
      await press("+ Add hook");
      assert.ok(await app.ev(`(() => { const b = document.querySelector("#settings .page-body"); return b.scrollWidth <= b.clientWidth; })()`), "the form fits at 760 px");
      await press("Cancel");
      await app.pressEscape();
      await gone();
    },
  },
  {
    // Schedules is a section of Settings with its own button, ⏰; a typed job form survives a close and another section;
    // a notification click shows its run over whatever section is open
    name: "schedules-page",
    modes: ["off"],
    async run(app) {
      const shows = `document.querySelector("#settings").open && !document.querySelector("#schedules").hidden && Schedules.isOpen()`;
      const gone = `!document.querySelector("#settings").open && !Schedules.isOpen()`;
      const name = `document.querySelector("#schedules .sch-form input")`;
      await app.click("#btn-schedules");
      await app.check(shows, "the Schedules section");
      await app.check(`[...document.querySelectorAll("#schedules button")].some((b) => b.textContent === "+ New job")`, "the job list");
      await app.click("#set-close");
      await app.check(gone, "Close to close Settings");
      // "+ New job", a name typed, Escape: reopened, the form holds it; so it does after another section
      await app.click("#btn-schedules");
      await app.check(`${shows} && [...document.querySelectorAll("#schedules button")].some((b) => b.textContent === "+ New job")`, "the job list again");
      await app.ev(`(() => { const b = [...document.querySelectorAll("#schedules button")].find((x) => x.textContent === "+ New job"); b.focus(); b.click(); })()`);
      await app.check(`!!${name} && document.activeElement === ${name}`, "the job form, its first field focused");
      await app.ev(`(() => { const i = ${name}; i.value = "Typed"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.pressEscape();
      await app.check(gone, "Escape to close Settings");
      await app.click("#btn-schedules");
      await app.check(`${shows} && ${name}?.value === "Typed"`, "the typed name after a close");
      await app.click("#tab-sec-copilot");
      assert.equal(await app.ev(`Schedules.isOpen()`), false, "another section leaves Schedules");
      await app.click("#tab-schedules");
      await app.check(`${shows} && ${name}?.value === "Typed"`, "the typed name after another section");
      // a notification click with another section open and a text typed there: the run's page, the text saved
      await app.click("#tab-sec-copilot");
      await app.ev(`(() => { const i = document.querySelector("#set-command"); i.focus(); i.select(); document.execCommand("insertText", false, "copilot-typed"); })()`);
      await app.ev(`openJobRun({ jobId: "nope", runId: "nope" })`);
      await app.check(`${shows} && !!document.querySelector("#schedules .sch-notice")`, "the run (gone: the list with a notice)");
      await app.check(`api.getSettings().then((s) => s.copilotCommand === "copilot-typed")`, "the typed command saved");
      await app.pressEscape();
      await app.check(gone, "Escape to close Settings");
      // with the image viewer open: the viewer closes (it would sit under the modal page)
      await app.ev(`viewer.open([{ src: "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", name: "a" }], 0, null)`);
      await app.check(`viewer.isOpen`, "the image viewer");
      await app.ev(`openJobRun({ jobId: "nope", runId: "nope" })`);
      await app.check(shows, "Schedules from the notification");
      assert.equal(await app.ev(`viewer.isOpen`), false, "the viewer closed");
    },
  },
  {
    // every group's body is where the mode says, live and after a replay
    name: "panel-placement",
    async run(app) {
      const mode = await savedMode(app);
      await playScenario(app);
      await assertPlacement(app, mode, "live");
      await app.reload();
      await assertPlacement(app, mode, "after the replay");
    },
  },
  {
    // an in-panel group's header in the chat shows its entry; both headers say the same, ⏸ included; the card does not
    // take the focus out of the panel
    name: "header-shows",
    modes: PANEL_MODES,
    async run(app) {
      await app.newSession();
      await app.send("Look around.");
      await app.idle();
      // the focus in the panel (wide layout): an arriving permission card leaves it there
      await app.ev(`${V}.panel.querySelector(".panel-entry > summary").focus()`);
      await app.send("Run both checks.");
      await app.check(`!!${V}.el.querySelector(".perm:not(.done)")`, "a permission card");
      assert.equal(await app.ev(`${V}.panel.contains(document.activeElement)`), true, "the focus still in the panel after the card arrived");
      const waiting = await app.ev(`[...${V}.log.querySelectorAll(":scope > .group")]
        .filter((g) => g.querySelector(":scope > summary .title").textContent.includes("⏸"))
        .map((g) => ({ inPanel: g.classList.contains("in-panel"), entry: g._entry?.querySelector(":scope > summary .title").textContent ?? null }))`);
      assert.equal(waiting.length, 1, "one group header with ⏸ in the chat");
      assert.equal(waiting[0].inPanel, true, "the waiting group is in the panel");
      assert.match(waiting[0].entry ?? "", /⏸/, "its entry's header shows ⏸");
      await app.answerPermission();
      await app.idle();
      await app.send("Anything else?");
      await app.idle();
      const headers = await app.ev(`[...${V}.log.querySelectorAll(":scope > .group.in-panel")].map((g) => {
        const head = (s) => [s.querySelector(".mark").textContent, s.querySelector(".title").textContent];
        return [head(g.querySelector(":scope > summary")), head(g._entry.querySelector(":scope > summary"))];
      })`);
      assert.ok(headers.length > 0, "groups in the panel");
      for (const [chat, entry] of headers) assert.deepStrictEqual(entry, chat, "the entry's header equals the group's header");
      const shown = await app.ev(`(() => {
        const g = ${V}.log.querySelector(":scope > .group.in-panel");
        window.__shown = g;
        g.querySelector(":scope > summary").click();
        return { groupOpen: g.open, entryOpen: g._entry.open, flash: g._entry.classList.contains("flash") };
      })()`);
      assert.deepStrictEqual(shown, { groupOpen: false, entryOpen: true, flash: true });
      await app.check(`!__shown._entry.classList.contains("flash")`, "the highlight to end");
    },
  },
  {
    // all six transitions after the scenario: placement, the chat (baseline), one Fork/Delete bar per group at most,
    // and every open state carried over (one more group opened where it is after each step)
    name: "mode-transitions",
    modes: ["off"],
    async run(app) {
      await playScenario(app);
      const live = readBaseline("live");
      await app.ev(`(() => {
        const v = ${V};
        window.__opened = [v.log.querySelector(":scope > .group.work"), v.log.querySelector(":scope > .group.subagent")];
        for (const g of __opened) g.open = true;
      })()`);
      for (const mode of ["subagents", "all", "off", "all", "subagents", "off"]) {
        const when = `after the switch to ${mode}`;
        await app.setMode(mode);
        await assertPlacement(app, mode, when);
        assert.deepStrictEqual(await app.dump(), live, `the chat ${when}`);
        assert.equal(await app.ev(`[...${V}.el.querySelectorAll(".group")].filter((g) => g.querySelectorAll(".acts").length > 1).length`), 0, `groups with two .acts ${when}`);
        const wrong = await app.ev(`(() => {
          const v = ${V};
          const groups = [...v.log.querySelectorAll(":scope > .group")];
          const wrong = groups.filter((g) => {
            const holder = g._body.parentNode;
            return holder.open !== __opened.includes(g) || (holder !== g && g.open);
          }).map((g) => groups.indexOf(g));
          const next = groups.find((g) => !__opened.includes(g));
          if (next) {
            next._body.parentNode.open = true;
            __opened.push(next);
          }
          return wrong;
        })()`);
        assert.deepStrictEqual(wrong, [], `groups whose open state did not follow their body ${when}`);
      }
    },
  },
  {
    // parallel sync subagents merge while their bodies are in the panel: the source and its entry go, the target's
    // entry takes the open state
    name: "merge-in-panel",
    modes: PANEL_MODES,
    scenario: WAIT_SCENARIO,
    async run(app) {
      const mode = await savedMode(app);
      const tests = `[...${V}.log.querySelectorAll(":scope > .group.subagent")].filter((g) => g._body.textContent.includes("Tests: all pass."))`;
      await app.newSession();
      await app.send("Look around.");
      await app.idle();
      await app.send("Run both checks.");
      await app.check(`${tests}.length === 1 && !!${V}.panelBody && ${tests}[0]._entry?.parentNode === ${V}.panelBody`, "the standalone group's entry");
      assert.equal(await app.ev(`(() => {
        window.__from = ${tests}[0];
        __from._entry.querySelector(":scope > summary").click();
        return __from._entry.open && __from.isConnected;
      })()`), true, "the standalone entry open before the merge");
      await app.answerPermission();
      await app.idle();
      const after = await app.ev(`(() => {
        const v = ${V};
        const groups = [...v.log.querySelectorAll(":scope > .group")];
        const g = ${tests};
        return {
          groups: g.length,
          title: g[0]?._info.title,
          entryOpen: !!g[0]?._entry?.open,
          fromGone: !__from.isConnected && !__from._entry.isConnected,
          detached: [...v.panelBody.children].filter((e) => !groups.some((x) => x._entry === e)).length,
        };
      })()`);
      assert.deepStrictEqual(after, { groups: 1, title: "Check the tests", entryOpen: true, fromGone: true, detached: 0 });
      await assertPlacement(app, mode, "after the merge");
    },
  },
  {
    // the mode switches while a subagent streams: its block moves with the body and gets the rest of its text once
    name: "switch-while-streaming",
    modes: ["off"],
    scenario: WAIT_SCENARIO,
    async run(app) {
      await untilHalfway(app);
      await app.ev(`window.__block = ${HALF_BLOCK}`);
      await app.setMode("all");
      assert.deepStrictEqual(
        await app.ev(`({ same: ${HALF_BLOCK} === __block, text: __block._md().trim(), inPanel: ${V}.panelBody.contains(__block) })`),
        { same: true, text: "a.txt has", inPanel: true },
        "the block in the panel while the subagent still streams",
      );
      await app.idle();
      const blocks = await app.ev(`[...${V}.log.querySelectorAll(":scope > .group.subagent")].flatMap((g) => [...g._body.querySelectorAll(".msg.agent")]).filter((b) => b.textContent.includes("a.txt has")).map((b) => ({ same: b === __block, text: b._md().trim() }))`);
      assert.deepStrictEqual(blocks, [{ same: true, text: "a.txt has two lines." }]);
      await assertPlacement(app, "all", "after the turn");
    },
  },
  {
    // the link and path handler works inside the panel: click and middle click
    name: "panel-links",
    modes: ["all"],
    async run(app) {
      await playScenario(app);
      const calls = await app.ev(`(() => {
        const v = ${V};
        const calls = [];
        v.openLink = (href) => calls.push(href);
        const body = v.log.querySelector(":scope > .group.in-panel")._body;
        const a = document.createElement("a");
        a.setAttribute("href", "https://example.com/doc");
        a.addEventListener("click", (e) => e.preventDefault()); // never navigate the page, whatever the app does
        const p = document.createElement("span");
        p.dataset.path = "a.txt";
        body.append(a, p);
        const ev = (type, button) => new MouseEvent(type, { bubbles: true, cancelable: true, button });
        a.dispatchEvent(ev("click", 0));
        a.dispatchEvent(ev("auxclick", 1));
        p.dispatchEvent(ev("click", 0));
        return calls;
      })()`);
      assert.deepStrictEqual(calls, ["https://example.com/doc", "https://example.com/doc", "a.txt"]);
    },
  },
  {
    name: "session-activity",
    modes: ["off", "subagents"],
    scenario: path.join(SCENARIOS, "session-activity-scenario.mjs"),
    settings: { relay: true },
    broker: true,
    async run(app) {
      const id = await app.newSession();
      await app.check(`!!${V}.relayName`, "the session to register");
      const brokerBusy = async () => (await (await fetch(`${app.broker.url}/api/comms?key=cli:${id}`)).json()).peers[`cli:${id}`]?.busy;
      const read = () => app.ev(`(() => {
        const v = ${V};
        return { dot: !!document.querySelector(".item.active .dot.busy"), comms: commsLive()[v.sessionId].busy,
          line: v.statusEl.textContent, agents: v.bgEl.hidden ? "" : v.bgEl.textContent, send: !v.sendBtn.disabled };
      })()`);
      await app.send("Check the build.");
      await app.idle();
      const waiting = { dot: true, comms: true, line: "Waiting for subagents…", agents: "2 subagents running", send: true };
      assert.deepEqual(await read(), waiting);
      await reloadWindow(app, id);
      assert.deepEqual(await read(), waiting, "the fresh window picks up both still-running subagents");
      const delivery = () => app.ev(`(() => {
        const root = "cli:" + ${V}.sessionId;
        const event = { id: "m", ts: Date.now(), kind: "message", fromKey: "cli:sender", toKey: root, status: "delivered" };
        return CommsModel.build({ comms: { root, events: [event] }, live: commsLive() }).edges[0].live;
      })()`);
      assert.equal(await delivery(), null, "only subagents are running");
      assert.equal(await brokerBusy(), true);
      await app.check(`${V}.bgEl.textContent === "1 subagent running"`, "the nested agent to finish");
      assert.deepEqual(await read(), { dot: true, comms: true, line: "Waiting for subagents…", agents: "1 subagent running", send: true });
      assert.equal(await brokerBusy(), true);
      await app.check(`${V}.log.textContent.includes("Checking the result.")`, "Copilot to start its own turn");
      await app.idle();
      assert.deepEqual(await read(), { dot: true, comms: true, line: "Working…", agents: "", send: true });
      assert.equal(await delivery(), "reading", "the autonomous turn can read a new message");
      assert.equal(await brokerBusy(), true);
      await app.check(`${V}.statusEl.textContent === ""`, "the autonomous turn to end");
      assert.deepEqual(await read(), { dot: false, comms: false, line: "", agents: "", send: true });
      await until(async () => (await brokerBusy()) === false, "the broker to see the end");
      await app.reload();
      assert.deepEqual(await read(), { dot: false, comms: false, line: "", agents: "", send: true });
    },
  },
  {
    // "N subagents running" shows the first running subagent's entry
    name: "running-button",
    modes: ["subagents"],
    scenario: WAIT_SCENARIO,
    async run(app) {
      await untilHalfway(app);
      const shown = await app.ev(`(() => {
        const v = ${V};
        const g = ${HALF_BLOCK}.closest(".panel-entry, .group");
        if (v.bgEl.hidden) return "no running button";
        v.bgEl.click();
        const group = [...v.log.querySelectorAll(":scope > .group")].find((x) => x._entry === g);
        return { entry: g.classList.contains("panel-entry"), entryOpen: g.open, groupOpen: group?.open ?? null };
      })()`);
      assert.deepStrictEqual(shown, { entry: true, entryOpen: true, groupOpen: false });
      await app.idle();
    },
  },
  {
    // a following panel stays at its bottom while a subagent streams into an open entry
    name: "panel-follows",
    modes: ["all"],
    scenario: SCROLL_SCENARIO,
    async run(app) {
      await untilSubagent(app);
      await openSubEntry(app);
      let s;
      for (let k = 1; k <= PARTS; k++) {
        await untilPart(app, k);
        s = await assertAtBottom(app, PANEL, `the panel after part ${k}`);
      }
      assert.ok(s.over > 100, `the panel overflows (${s.over} px)`);
      await app.idle();
    },
  },
  {
    // a group shown from the chat stops the panel's follow (its own scroll does not turn it back on); scrolling to
    // the end follows again; opening an entry by its own header stops it too
    name: "panel-stops-after-show",
    modes: ["all"],
    scenario: SCROLL_SCENARIO,
    async run(app) {
      await untilSubagent(app);
      await openSubEntry(app);
      await untilPart(app, 4);
      const before = await assertAtBottom(app, PANEL, "the panel after part 4");
      assert.ok(before.over > 0, `the panel overflows after part 4 (${before.over} px)`);
      const top = await app.ev(`(() => { ${FIRST_GROUP}.querySelector(":scope > summary").click(); return ${PANEL}.scrollTop; })()`);
      assert.ok(top < before.top, "the shown entry scrolled into view");
      for (const k of [5, 6]) {
        await untilPart(app, k);
        assert.deepStrictEqual(await app.ev(`({ top: ${PANEL}.scrollTop, follow: ${V}.panelFollow })`), { top, follow: false }, `the panel after part ${k}`);
      }
      await scrollTo(app, PANEL, `${PANEL}.scrollHeight`);
      await untilPart(app, 7);
      await assertAtBottom(app, PANEL, "the panel after part 7, scrolled to its end");
      // the work entry's own header: a click closes it, the next one opens it
      await app.ev(`${FIRST_GROUP}._entry.querySelector(":scope > summary").click()`);
      await frames(app);
      const opened = await app.ev(`(() => { ${FIRST_GROUP}._entry.querySelector(":scope > summary").click(); return { top: ${PANEL}.scrollTop, open: ${FIRST_GROUP}._entry.open }; })()`);
      assert.equal(opened.open, true, "the entry opened by its header");
      await untilPart(app, 9);
      assert.deepStrictEqual(await app.ev(`({ top: ${PANEL}.scrollTop, follow: ${V}.panelFollow })`), { top: opened.top, follow: false }, "the panel after part 9");
      await app.idle();
    },
  },
  {
    // a following log keeps its bottom when the panel first shows (the log gets narrower) and through mode switches
    name: "log-keeps-bottom",
    modes: ["subagents"],
    scenario: SCROLL_SCENARIO,
    async run(app) {
      await untilSubagent(app);
      assert.equal(await app.ev(`${V}.panel.hidden`), false, "the panel shows");
      const s = await assertAtBottom(app, LOG, "the log when the first subagent group appears");
      assert.ok(s.over > 100, `the log overflows (${s.over} px)`);
      await app.idle();
      for (const mode of ["off", "subagents"]) {
        await app.setMode(mode);
        await frames(app);
        assert.equal(await app.ev(`${V}.follow`), true, `the log follows after the switch to ${mode}`);
        await assertAtBottom(app, LOG, `the log after the switch to ${mode}`);
      }
      // the panel resized, collapsed and expanded
      const width = await panelWidth(app);
      await dragHandle(app, -60);
      assert.equal(await panelWidth(app), width + 60, "the panel dragged wider");
      for (const [what, act] of [["the drag", () => {}], ["collapsing", () => panelHeadButton(app)], ["expanding", () => activityButton(app)]]) {
        await act();
        await frames(app);
        assert.equal(await app.ev(`${V}.follow`), true, `the log follows after ${what}`);
        await assertAtBottom(app, LOG, `the log after ${what}`);
      }
    },
  },
  {
    // a scrolled-up log stays put while groups are created, a header shows its group and the mode switches
    name: "log-keeps-place",
    modes: ["all"],
    scenario: SCROLL_SCENARIO,
    async run(app) {
      await app.resize(1280, 500);
      await app.newSession();
      await app.send("Explain the files.");
      await app.check(`${LOG}.scrollHeight - ${LOG}.clientHeight > 100`, "the long answer");
      await scrollTo(app, LOG, 0);
      const place = (when) => app.ev(`({ top: ${LOG}.scrollTop, follow: ${V}.follow })`).then((s) => assert.deepStrictEqual(s, { top: 0, follow: false }, `the log ${when}`));
      await place("scrolled to the top");
      await app.check(`!!${SUB_GROUP}`, "the subagent's group");
      await place("when the groups appear");
      await app.ev(`${FIRST_GROUP}.querySelector(":scope > summary").click()`);
      await frames(app);
      await place("after a header showed its group");
      await app.idle();
      await place("after the turn");
      for (const mode of ["subagents", "off", "all"]) {
        await app.setMode(mode);
        await frames(app);
        await place(`after the switch to ${mode}`);
      }
      await dragHandle(app, -60);
      await place("after the panel was dragged wider");
      await panelHeadButton(app);
      assert.equal(await panelWidth(app), 0, "the panel collapsed");
      await place("after the panel collapsed");
      await activityButton(app);
      await place("after the panel expanded");
    },
  },
  {
    // the handle's drag sets the width in real pixels, clamped to [280, row − 480] at every chat scale; every view
    // has it, and it is kept after a relaunch (a window 1600 wide: the row is 1300, the maximum 820)
    name: "panel-width",
    modes: ["all"],
    async run(app) {
      await app.resize(1600, 800);
      await firstTurn(app);
      assert.equal(await app.ev(`${V}.row.clientWidth`), 1300, "the row of a window 1600 wide");
      assert.equal(await panelWidth(app), 420, "the default width");
      await dragHandle(app, -100);
      assert.equal(await panelWidth(app), 520, "dragged 100 px left");
      for (const scale of [1, 0.7, 2]) {
        await app.ev(`(() => { ui.chatScale = ${scale}; applyChatScale(); })()`);
        await frames(app);
        await dragHandle(app, -2000);
        assert.equal(await panelWidth(app), 1300 - 480, `dragged far left at chat scale ${scale}`);
        await dragHandle(app, 2000);
        assert.equal(await panelWidth(app), 280, `dragged far right at chat scale ${scale}`);
      }
      await app.ev(`(() => { ui.chatScale = 1; applyChatScale(); })()`);
      await dragHandle(app, -220);
      assert.equal(await panelWidth(app), 500, "dragged back to 500");
      const { v } = await secondView(app);
      assert.equal(await panelWidth(app, v), 500, "the second view's width");
      await activate(app, "scripted-work");
      assert.equal(await panelWidth(app), 500, "the first view shown again");
      const again = await relaunch(app, 1600);
      try {
        assert.equal(await again.ev("ui.panelWidth"), 500, "the stored width after a relaunch");
        assert.equal(await panelWidth(again), 500, "the width after a relaunch");
      } finally {
        await again.close();
      }
    },
  },
  {
    // the panel head's button collapses the panel in every view, kept after a relaunch; "Activity" and a header
    // click in the chat bring it back
    name: "panel-collapse",
    modes: ["all"],
    async run(app) {
      await firstTurn(app);
      const { id, v } = await secondView(app);
      await activate(app, "scripted-work");
      assert.equal(await panelWidth(app), 420, "the panel shows");
      await panelHeadButton(app);
      assert.equal(await panelWidth(app), 0, "collapsed by its head's button");
      assert.equal(await app.ev(`${V}.log.offsetWidth === ${V}.row.clientWidth`), true, "the log takes the row");
      assert.equal(await app.ev(`${V}.panel.hidden`), false, "panel.hidden: the view still has entries");
      await activate(app, id);
      assert.equal(await panelWidth(app, v), 0, "collapsed in the second view");
      await activate(app, "scripted-work");
      const again = await relaunch(app);
      try {
        assert.equal(await panelWidth(again), 0, "still collapsed after a relaunch");
        await activityButton(again);
        assert.equal(await panelWidth(again), 420, "Activity brings it back");
        assert.equal(await again.ev("ui.slotDefault.hidden"), false, "stored: not collapsed");
        await panelHeadButton(again);
        assert.equal(await panelWidth(again), 0, "collapsed again");
        await headerClick(again);
        assert.equal(await panelWidth(again), 420, "a header click in the chat brings it back");
        assert.equal(await again.ev(`${V}.log.querySelector(":scope > .group.in-panel")._entry.open`), true, "its entry open");
      } finally {
        await again.close();
      }
    },
  },
  {
    // a view below 760 px (window 900: view 600): the panel is a drawer over the log, closed until shown; crossing
    // between the layouts writes nothing and opens nothing
    name: "drawer",
    modes: ["all"],
    async run(app) {
      await app.resize(900, 800);
      await firstTurn(app);
      const closed = await drawerState(app);
      assert.deepStrictEqual(closed, { narrow: true, shown: false, hidden: false, logWidth: 600, rowWidth: 600 }, "the narrow layout, drawer closed");
      assert.equal(await app.ev(`${V}.activityBtn.hidden`), false, "Activity is in the Panel menu");
      await headerClick(app);
      const open = await drawerState(app);
      assert.deepStrictEqual(open, { ...closed, shown: true }, "a header click opens the drawer, the log keeps its width");
      const over = await app.ev(`(() => {
        const v = ${V}, p = v.panel.getBoundingClientRect(), r = v.row.getBoundingClientRect();
        return { position: getComputedStyle(v.panel).position, right: p.right === r.right, top: p.top === r.top, bottom: p.bottom === r.bottom, width: Math.round(p.width) };
      })()`);
      assert.deepStrictEqual(over, { position: "absolute", right: true, top: true, bottom: true, width: 420 }, "the drawer over the log's right side");
      await panelHeadButton(app);
      assert.deepStrictEqual(await drawerState(app), closed, "its button closes it");
      await activityButton(app);
      assert.deepStrictEqual(await drawerState(app), open, "Activity opens it");
      await activityButton(app);
      assert.deepStrictEqual(await drawerState(app), closed, "Activity closes it");
      // crossing to the wide layout and back
      const stored = await storedUi(app);
      await app.resize(1280, 800);
      await frames(app);
      assert.equal(await panelWidth(app), 420, "the wide layout shows the panel");
      await app.resize(900, 800);
      await frames(app);
      assert.deepStrictEqual(await drawerState(app), closed, "back in the narrow layout: the drawer stays closed");
      assert.equal(await storedUi(app), stored, "nothing stored by the crossing");
      // collapsed in the wide layout: the narrow one does not open the drawer, the wide one keeps it collapsed
      await app.resize(1280, 800);
      await frames(app);
      await panelHeadButton(app);
      assert.equal(await panelWidth(app), 0, "collapsed");
      const collapsed = await storedUi(app);
      await app.resize(900, 800);
      await frames(app);
      assert.deepStrictEqual(await drawerState(app), closed, "collapsed, then narrow: the drawer closed");
      await app.resize(1280, 800);
      await frames(app);
      assert.equal(await panelWidth(app), 0, "wide again: still collapsed");
      assert.equal(await storedUi(app), collapsed, "nothing stored by the crossings");
    },
  },
  {
    // Esc with the drawer open while a turn runs: inside the drawer it closes the drawer (the turn runs on), in the
    // message box it stops the turn (the drawer stays)
    name: "drawer-esc",
    modes: ["all"],
    scenario: LONG_WAIT_SCENARIO,
    async run(app) {
      await app.resize(900, 800);
      await app.newSession();
      await app.send("Look around.");
      await app.check(`${V}.busy && !!${V}.log.querySelector(":scope > .group.subagent.in-panel")`, "the turn's groups");
      await app.ev(`(() => { const v = ${V}, stop = v.cancel; window.__stops = 0; v.cancel = function () { __stops++; return stop.call(this); }; })()`);
      const esc = (target) => app.ev(`(() => { const t = ${target}; t.focus(); t.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); })()`);
      const state = () => app.ev(`({ open: ${V}.panel.checkVisibility(), busy: ${V}.busy, stops: __stops })`);
      // Esc in the Panel menu closes the menu only
      await app.click(".session-view.active .panel-btn");
      await app.pressEscape();
      assert.equal(await app.ev(`${V}.panelMenuEl.hidden`), true, "Esc closes the Panel menu");
      assert.deepStrictEqual(await state(), { open: false, busy: true, stops: 0 }, "the turn runs on");
      await headerClick(app);
      assert.deepStrictEqual(await state(), { open: true, busy: true, stops: 0 }, "the drawer open while the turn runs");
      await esc(`${V}.panel.querySelector(".panel-entry > summary")`);
      await frames(app);
      assert.deepStrictEqual(await state(), { open: false, busy: true, stops: 0 }, "Esc inside the drawer closes it, the turn runs on");
      assert.equal(await app.ev(`document.activeElement === ${V}.panelBtn`), true, "the focus back on the Panel button");
      // a double Esc: the second one lands where the focus went, and must not stop the turn
      await esc("document.activeElement");
      await frames(app);
      assert.deepStrictEqual(await state(), { open: false, busy: true, stops: 0 }, "a second Esc after the drawer closed");
      // a held Esc: its repeated keydowns inside the open drawer do nothing
      await activityButton(app);
      await app.ev(`(() => { const t = ${V}.panel.querySelector(".panel-entry > summary"); t.focus(); t.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true, cancelable: true })); })()`);
      await frames(app);
      assert.deepStrictEqual(await state(), { open: true, busy: true, stops: 0 }, "a repeated Esc inside the drawer");
      await esc(`${V}.input`);
      await app.check(`!${V}.busy`, "the turn to stop"); // the scripted runtime ends the turn on abort()
      await frames(app);
      assert.deepStrictEqual(await state(), { open: true, busy: false, stops: 1 }, "Esc in the message box stops the turn, the drawer stays");
    },
  },
  {
    // a permission card arriving under an open drawer closes it: the question must be visible
    name: "drawer-permission",
    modes: ["all"],
    async run(app) {
      await app.resize(900, 800);
      await firstTurn(app);
      await headerClick(app);
      assert.equal(await shown(app, `${V}.panel`), true, "the drawer open");
      await app.send("Run both checks.");
      await app.check(`!!${V}.el.querySelector(".perm:not(.done)")`, "a permission card");
      await frames(app);
      assert.equal(await shown(app, `${V}.panel`), false, "the card closed the drawer");
      assert.equal(await shown(app, `${V}.el.querySelector(".perm:not(.done)")`), true, "the card shows");
      await app.answerPermission();
      await app.idle();
      // a delegation card ("New session requested") closes it too (as main would send one: no session is created)
      await headerClick(app);
      assert.equal(await shown(app, `${V}.panel`), true, "the drawer open again");
      const start = `{ cwd: ${V}.cwd, tier: "default", agent: "", model: "", own: "", command: "", agents: [], models: [], currentModel: null, parentName: "the session", from: {}, notes: {} }`;
      await app.ev(`${V}.delegationCard({ requestId: "ui-check", name: "child", task: "A task.", start: ${start} })`);
      await frames(app);
      assert.equal(await shown(app, `${V}.panel`), false, "the delegation card closed the drawer");
      assert.equal(await shown(app, `${V}.el.querySelector(".perm.delegation")`), true, "the delegation card shows");
      // a parent without custom agents: the Agent select holds only the default and cannot be changed
      assert.deepEqual(await app.ev(`(() => { const s = ${V}.el.querySelector(".perm.delegation select.dc-agent"); return [s.disabled, [...s.options].map((o) => o.textContent)]; })()`), [true, ["default"]]);
    },
  },
  {
    // the link and unlink cards (as main would send them: no broker request stands behind them)
    name: "link-card",
    modes: ["off"],
    async run(app) {
      await firstTurn(app);
      await app.ev(`${V}.linkCard({ requestId: "ui-adopt", kind: "adopt", childName: "docs-9f8e7d", childCwd: "/tmp/docs", parentName: "backend-a1b2c3", task: "" })`);
      await frames(app);
      const text = (sel) => app.ev(`${V}.el.querySelector(${JSON.stringify(sel)}).textContent`);
      assert.match(await text(".perm.link"), /Link sessions/);
      assert.match(await text(".perm.link"), /backend-a1b2c3 asks to take docs-9f8e7d as its sub-session\./);
      assert.match(await text(".perm.link"), /Closing backend-a1b2c3 will also close docs-9f8e7d\./);
      // the same id again adds no second card
      await app.ev(`${V}.linkCard({ requestId: "ui-adopt", kind: "adopt", childName: "x", childCwd: "", parentName: "y", task: "" })`);
      assert.equal(await app.ev(`${V}.el.querySelectorAll(".perm.link").length`), 1);
      // the harness runs the app with relay: false, so the session has no relay client and the answer does not
      // arrive (it throws, it is not a 404): the card says so and both buttons come back
      await app.ev(`${V}.el.querySelector(".perm.link button.primary").click()`);
      await app.check(`!!${V}.el.querySelector(".perm.link .opts .err")`, "the answer that did not arrive");
      assert.match(await text(".perm.link .opts"), /Could not answer:.*no longer connected to copilot-relay\./);
      assert.equal(await app.ev(`${V}.el.querySelector(".perm.link").classList.contains("done")`), false, "the card still open");
      assert.deepEqual(await app.ev(`[...${V}.el.querySelectorAll(".perm.link .opts button")].map((b) => b.textContent)`), ["Approve", "Reject"]);
      await app.ev(`${V}.linkCard({ requestId: "ui-release", kind: "release", childName: "docs-9f8e7d", childCwd: "", parentName: "backend-a1b2c3", task: "Update the API reference" })`);
      await frames(app);
      const release = `${V}.el.querySelectorAll(".perm.link")[1].textContent`;
      assert.match(await app.ev(release), /Unlink sessions/);
      assert.match(await app.ev(release), /backend-a1b2c3 asks to release its sub-session docs-9f8e7d\./);
      assert.match(await app.ev(release), /Update the API reference/);
      assert.match(await app.ev(`${V}.el.querySelectorAll(".perm.link")[1].querySelector(".task")?.textContent ?? ""`), /Update the API reference/, "the task sits in .perm.link .task");
      assert.match(await app.ev(release), /becomes a top-level session and keeps its own sub-sessions\./);
    },
  },
  {
    // the action cards of close_session, set_pinned and delete_session, as main would send them (no broker request
    // stands behind them): actionCalls, the cards' calls to main, are replaced (window.api is frozen), Approve is
    // answered "go" and Reject "rejected"; a confirm() would fail the check (the card is the question)
    name: "action-card",
    modes: ["off"],
    async run(app) {
      const PARENT = "scripted-work";
      const CHILD = "scripted-child";
      const OTHER = "scripted-other";
      const C = `views.get(${J(CHILD)})`;
      await firstTurn(app);
      for (const id of [CHILD, OTHER]) {
        const dir = path.join(app.dir, id.replace("scripted-", ""));
        mkdirSync(dir);
        await app.startSession(dir);
        await app.check(`!!views.get(${J(id)}) && !views.get(${J(id)}).busy`, `the session ${id}`);
      }
      await app.ev(`activate(${J(PARENT)})`);
      // two children, the second with a grandchild that is not open here
      await app.ev(`setLinks({ links: [
        { key: "cli:${PARENT}", parent: null, name: "work", createdAt: 1 },
        { key: "cli:${CHILD}", parent: "cli:${PARENT}", name: "child", createdAt: 2 },
        { key: "cli:${OTHER}", parent: "cli:${PARENT}", name: "other", createdAt: 3 },
        { key: "cli:scripted-grand", parent: "cli:${OTHER}", name: "grand", createdAt: 4 },
      ] })`);
      await app.ev(`(() => {
        window.__answers = [];
        window.__done = [];
        actionCalls.answer = async (sessionId, requestId, approved) => (window.__answers.push([sessionId, requestId, approved]), approved ? { result: "go", text: "" } : { result: "rejected", text: "You rejected it." });
        window.__openAtDone = []; // whether the session that asked was still open when it was told
        actionCalls.done = async (...a) => (window.__done.push(a), window.__openAtDone.push(views.has(a[0])), true);
        window.confirm = (q) => { throw new Error("confirm: " + q); };
      })()`);
      const card = (op, id, target, name, self = false) =>
        app.ev(`${V}.actionCard({ sessionId: ${J(PARENT)}, requestId: ${J(id)}, op: ${J(op)}, targetSessionId: ${J(target)}, targetName: ${J(name)}, self: ${self}, callerName: "work" })`);
      const cards = `${V}.el.querySelectorAll(".perm.action")`;
      const last = `[...${cards}].at(-1)`;
      const done = () => app.ev(`window.__done`);
      const click = (approve) => app.ev(`${last}.querySelector(${J(approve ? ".opts button.primary" : ".opts button:not(.primary)")}).click()`);
      const result = () => app.ev(`${last}.querySelector(".opts").textContent`);

      // pin: Approve pins the session (a main one) and tells the session that asked
      await card("pin", "a-pin", PARENT, "work", true);
      await frames(app);
      assert.match(await app.ev(`${last}.textContent`), /Pin a session/);
      assert.match(await app.ev(`${last}.textContent`), /work asks to pin itself\./);
      await card("pin", "a-pin", PARENT, "work", true); // main sends an open card again (a view opened, a reload): one card
      assert.equal(await app.ev(`${cards}.length`), 1, "one card for a request id");
      await click(true);
      await app.check(`${last}.classList.contains("done")`, "the pin card to be done");
      assert.equal(await app.ev(`ui.pinned.has(${J(PARENT)})`), true, "the session is pinned");
      assert.deepEqual(await done(), [[PARENT, "a-pin", true, 'Pinned "work".']]);
      assert.equal(await result(), 'Pinned "work".');

      // a pin of a pinned session: no card, the app answers at once
      await card("pin", "a-pin-2", PARENT, "work", true);
      assert.equal(await app.ev(`${cards}.length`), 1, "no card for a session that is already pinned");
      assert.deepEqual((await done())[1], [PARENT, "a-pin-2", true, '"work" is already pinned.']);

      // a child cannot be pinned: no card, the session that asked is told; also when it became one while the card waited
      await card("pin", "a-pin-3", CHILD, "child");
      await card("unpin", "a-pin-4", CHILD, "child");
      assert.equal(await app.ev(`${cards}.length`), 1, "no card for a child");
      assert.deepEqual((await done()).slice(2), [[PARENT, "a-pin-3", false, "Only a main session can be pinned."], [PARENT, "a-pin-4", true, '"child" is already unpinned.']]);
      assert.deepEqual(await app.ev(`runAction("pin", ${J(CHILD)}, "child", [])`), { ok: false, text: "Only a main session can be pinned." });

      // delete: the card lists the sub-session with an unchecked "Delete too"; Reject deletes nothing. The target is
      // working (as the delete dialog says, the card says it is stopped)
      const delRows = () => app.ev(`[...${last}.querySelectorAll(".del-row")].map((r) => [r.querySelector(".del-name").textContent, r.querySelector("input[type=checkbox]").checked, r.querySelector("label").textContent])`);
      await app.ev(`Object.defineProperty(views.get(${J(OTHER)}), "prompting", { value: true, configurable: true })`);
      await card("delete", "a-del", OTHER, "other");
      await app.ev(`delete views.get(${J(OTHER)}).prompting`);
      await frames(app);
      assert.match(await app.ev(`${last}.textContent`), /work asks to delete "other" from disk\./);
      assert.match(await app.ev(`[...${last}.querySelectorAll(":scope > .note")].at(-1).textContent`), /^Copilot is still working in it and will be stopped\. Its whole history is removed/);
      assert.deepEqual(await delRows(), [["grand", false, "Delete too"]]);
      await click(false);
      await app.check(`${last}.classList.contains("done")`, "the delete card to be done");
      assert.equal(await result(), "You rejected it.");
      assert.equal(await app.ev(`views.has(${J(OTHER)})`), true, "nothing was deleted");
      assert.equal((await done()).length, 4, "a rejected request runs nothing and reports nothing");

      // a delete of a session that is no longer listed (and not open): nothing runs, the session that asked is told
      await card("delete", "a-del-gone", "scripted-gone", "gone");
      await click(true);
      await app.check(`${last}.classList.contains("done")`, "the card of the missing session to be done");
      assert.deepEqual((await done()).at(-1), [PARENT, "a-del-gone", false, '"gone" is no longer there.']);

      // a target the window cannot name (not a cli: key): Approve is refused on the card, main is not asked
      await card("close", "a-nokey", null, "web-peer");
      await click(true);
      await app.check(`${last}.classList.contains("done")`, "the card of the unknown session to be done");
      assert.equal(await result(), "This session cannot be found here.");
      assert.deepEqual((await done()).at(-1), [PARENT, "a-nokey", false, "This session cannot be found here."]);
      assert.equal((await app.ev(`window.__answers`)).some(([, id]) => id === "a-nokey"), false);

      // an action that throws: the card ends with the error (no "Approving…" left), the session that asked is told
      await app.ev(`(() => { window.__togglePin = togglePin; window.togglePin = () => { throw new Error("boom"); }; })()`);
      await card("unpin", "a-throw", PARENT, "work", true);
      await click(true);
      await app.check(`${last}.classList.contains("done")`, "the card of the failed action to be done");
      await app.ev(`window.togglePin = window.__togglePin`);
      assert.equal(await result(), 'Could not unpin "work": boom');
      assert.deepEqual((await done()).at(-1), [PARENT, "a-throw", false, 'Could not unpin "work": boom']);

      // close: the child (with a paused queued message of yours, which closeViews would ask about) closes, no question
      await app.ev(`(() => { const v = ${C}; v.paused = true; v.queue.push({ kind: "app", text: "left", prompt: "left" }); v.renderQueue(); })()`);
      await card("close", "a-close", CHILD, "child");
      assert.match(await app.ev(`${last}.textContent`), /Its open sub-sessions close too; all stay resumable\. If it is working, it is stopped\./);
      await click(true);
      await app.check(`!views.has(${J(CHILD)})`, "the child's view to close");
      await app.check(`${last}.classList.contains("done")`, "the close card to be done");
      assert.deepEqual((await done()).at(-1), [PARENT, "a-close", true, 'Closed "child".']);

      // close itself during its own turn: approved, it waits for the turn's end, reports first, then closes
      await app.send("Run both checks."); // its permission keeps the turn running
      await app.check(`${V}.busy && !!${V}.el.querySelector(".perm:not(.done):not(.action) .opts button.primary")`, "a running turn with a permission card");
      await card("close", "a-self", PARENT, "work", true);
      await frames(app);
      assert.match(await app.ev(`${last}.textContent`), /work asks to close itself\./);
      assert.match(await app.ev(`${last}.textContent`), /It closes when its turn has ended; its open sub-sessions close too \(a working one is stopped\)\. All stay resumable\./);
      await click(true);
      await app.check(`window.__answers.some(([, id]) => id === "a-self")`, "the self-close to be answered");
      await keeperSleep(300);
      assert.equal(await app.ev(`views.has(${J(PARENT)})`), true, "the view stays while its turn runs");
      assert.equal((await done()).some(([, id]) => id === "a-self"), false, "nothing reported during the turn");
      await app.ev(`${V}.el.querySelector(".perm:not(.done):not(.action) .opts button.primary").click()`);
      await app.check(`!views.has(${J(PARENT)})`, "the view to close after its turn");
      assert.deepEqual((await done()).at(-1), [PARENT, "a-self", true, 'Closed "work".']);
      assert.equal(await app.ev(`window.__openAtDone.at(-1)`), true, "told before its view closed");
    },
  },
  {
    // an approved delete card (as in action-card): the target is deleted from disk, its sub-session (unchecked) is
    // not, and no dialog asks again. The session that asks is the driver's, the target a second one in a folder named
    // by a UUID, which the scripted runtime takes as its id (main deletes a UUID session only)
    name: "action-card-delete",
    modes: ["off"],
    async run(app) {
      const PARENT = "scripted-work";
      const P = V;
      await app.newSession();
      const dir = path.join(app.dir, HISTORY_ID);
      mkdirSync(dir);
      await app.startSession(dir);
      await app.check(`!!views.get(${J(HISTORY_ID)}) && !views.get(${J(HISTORY_ID)}).busy`, "the session to delete");
      await app.ev(`activate(${J(PARENT)})`);
      await app.ev(`setLinks({ links: [
        { key: "cli:${PARENT}", parent: null, name: "parent", createdAt: 1 },
        { key: "cli:${HISTORY_ID}", parent: "cli:${PARENT}", name: "target", createdAt: 2 },
        { key: "cli:scripted-grand", parent: "cli:${HISTORY_ID}", name: "grand", createdAt: 3 },
      ] })`);
      await app.ev(`(() => {
        window.__done = [];
        actionCalls.answer = async () => ({ result: "go", text: "" });
        actionCalls.done = async (...a) => (window.__done.push(a), true);
        window.confirm = (q) => { throw new Error("confirm: " + q); };
      })()`);
      await app.ev(`${P}.actionCard({ sessionId: ${J(PARENT)}, requestId: "a-del", op: "delete", targetSessionId: ${J(HISTORY_ID)}, targetName: "target", self: false, callerName: "parent" })`);
      const card = `${P}.el.querySelector(".perm.action")`;
      assert.deepEqual(await app.ev(`[...${card}.querySelectorAll(".del-row input[type=checkbox]")].map((b) => b.checked)`), [false], "the sub-session's box, unchecked");
      assert.equal(await shown(app, card), true, "the card shows");
      await app.ev(`${card}.querySelector(".opts button.primary").click()`);
      await app.check(`${card}.classList.contains("done")`, "the delete card to be done");
      // the harness runs without a relay: the broker cannot forget the deleted session's links, a problem the card names
      const TOLD = 'Deleted "target". Problems: the sub-session tree could not be updated: The relay is switched off in this app.';
      assert.equal(await app.ev(`${card}.querySelector(".opts").textContent`), TOLD);
      assert.equal(await app.ev(`views.has(${J(HISTORY_ID)})`), false, "the target's view is gone");
      assert.deepEqual(await app.ev(`[...deletedIds]`), [HISTORY_ID], "only the target was deleted");
      assert.equal(await app.ev(`document.querySelector("#delete-tree").open`), false, "no delete-tree dialog");
      assert.deepEqual(await app.ev(`window.__done`), [[PARENT, "a-del", true, TOLD]]);
    },
  },
  {
    // insert_input (as main would send it): the text goes after what the box holds, nothing is sent
    name: "insert-input",
    modes: ["off"],
    async run(app) {
      await firstTurn(app);
      const before = promptsOf(app, "scripted-work").length;
      assert.ok(before > 0, "the runtime stores the session's prompts");
      const mine = `${V}.log.querySelectorAll(":scope > .msg.user").length`;
      const sent = await app.ev(mine);
      await app.ev(`(() => { const v = ${V}; v.input.value = "abc"; })()`);
      await app.ev(`${V}.insertInput("/rename x")`);
      assert.equal(await app.ev(`${V}.input.value`), "abc /rename x");
      assert.deepEqual(await app.ev(`[${V}.input.selectionStart, ${V}.input.selectionEnd]`), [13, 13], "the caret at the end");
      await keeperSleep(500);
      assert.equal(await app.ev(mine), sent, "no message sent");
      assert.equal(promptsOf(app, "scripted-work").length, before, "no prompt reached Copilot");
      assert.equal(await app.ev(`${V}.busy`), false);
      // a programmatic value fires no "input" event: the cache keeper is told the box holds text all the same
      assert.equal(await app.ev(`${V}.keeperHeldSent`), true, "the keeper is told the box holds text");

      // recall mode (Shift+Up showed an earlier message): the typed draft comes back and the text goes after it
      await app.ev(`(() => { const v = ${V}; v.input.value = "typed"; v.recall(-1); })()`);
      assert.notEqual(await app.ev(`${V}.input.value`), "typed", "an earlier message is in the box");
      assert.equal(await app.ev(`!!${V}.recallEl`), true);
      await app.ev(`${V}.insertInput("more")`);
      assert.equal(await app.ev(`${V}.input.value`), "typed more", "the typed draft kept, the text after it");
      assert.equal(await app.ev(`!${V}.recallEl && !${V}.log.querySelector(".recalled") && ${V}.draft === ""`), true, "recall mode ended");

      // an inserted "/command" opens the slash popup as typed text does
      await app.ev(`(() => { const v = ${V}; v.commands = [{ name: "rename", description: "Rename this session" }]; v.input.value = ""; v.hidePopup(); })()`);
      await app.ev(`${V}.insertInput("/ren")`);
      assert.equal(await app.ev(`!${V}.cmdPopup.hidden && ${V}.cmdPopup.textContent.includes("/rename")`), true, "the slash popup shows");
    },
  },
  ...[
    ["child-prompt", {}, (own) => `D\n\n${CHILD_PART}\n\n${own}`],
    ["child-prompt-no-child-part", { promptChild: "" }, (own) => `D\n\n${own}`],
    ["child-prompt-built-in-default", { promptDefault: undefined }, (own) => `${DEFAULT_PART}\n\n${CHILD_PART}\n\n${own}`],
  ].map(([name, extra, expected]) => ({
    // create_session through a real broker: the approved child starts with the default part (the built-in one when
    // the setting is absent), the child part (unless the setting is empty) and the own part written on the card; its
    // first message carries the reminder. The child has the parent's command, so it lives in the parent's runtime: its
    // create there carries its prompt
    name,
    modes: ["off"],
    scenario: CHILD_PROMPT_SCENARIO,
    settings: { relay: true, promptDefault: "D", ...extra },
    broker: true,
    async run(app) {
      await app.newSession();
      await app.check(`(() => { const v = ${V}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`, "the parent to connect to the broker");
      await app.ev(`api.onDelegationRequest((r) => { window.__request = r.requestId; })`);
      await app.send("create_session kid Do-it");
      await app.check(`!!window.__request && !!${V}.el.querySelector(".perm.delegation")`, "the delegation card");
      await app.ev(`api.answerDelegation(window.__request, true, "K")`);
      const CHILD = "scripted-work-2";
      const C = `views.get(${JSON.stringify(CHILD)})`;
      await app.check(`!!${C}`, "the child's view");
      await until(async () => promptsOf(app, CHILD).some((p) => p.includes("Do-it")), "the child's first message");
      assert.deepEqual(startsOf(app, "scripted-work").map((s) => s.kind), ["create"], "the parent's start");
      const starts = startsOf(app, CHILD);
      assert.deepEqual(starts.map((s) => s.kind), ["create"], "the child's start");
      assert.deepEqual(starts[0].instructions, [expected("K")]);
      assert.ok(promptsOf(app, CHILD)[0].includes(REMINDER), "the child's first message carries the reminder");
      assert.equal(app.runtimes().length, 1, "one runtime: the child has the parent's command");
    },
  })),
  {
    // the card's name and effort (createChild): the child is named after the card, not the request, and the effort is
    // set after the model it inherits from the parent
    name: "child-name-effort",
    modes: ["off"],
    scenario: START_FIELDS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      await app.newSession();
      await app.check(`(() => { const v = ${V}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`, "the parent to connect to the broker");
      await app.ev(`api.onDelegationRequest((r) => { window.__request = r.requestId; })`);
      await app.send("create_session kid Do-it");
      await app.check(`!!window.__request && !!${V}.el.querySelector(".perm.delegation")`, "the delegation card");
      const result = await app.ev(`api.answerDelegation(window.__request, true, "K", undefined, { name: "renamed", effort: "high" })`);
      assert.deepEqual(result, { outcome: "created" });
      const CHILD = "scripted-work-2";
      const C = `views.get(${J(CHILD)})`;
      await app.check(`!!${C}?.relayName`, "the child to connect to the broker");
      assert.match(await app.ev(`${C}.relayName`), /^renamed-[0-9a-f]{6}$/);
      const record = runtimeRecord(app, CHILD);
      assert.equal(startsOf(app, CHILD)[0]?.options.name, "renamed", "named after the card at its create");
      assert.equal(record.configOptions.find((o) => o.id === "model").currentValue, "m-a", "the parent's model");
      assert.equal(record.model.reasoningEffort, "high", "the card's effort");
      await app.check(`!${V}.busy && !${C}.busy`, "both sessions idle");
    },
  },
  {
    // the card's name and effort fields (start-fields.js): the name the parent asked for, editable; the effort the
    // parent asked for, from that model's list, which follows the model ("" is the parent's model: its efforts);
    // Approve sends both, as the child shows
    name: "card-name-effort",
    modes: ["off"],
    scenario: START_FIELDS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      await app.newSession();
      await app.check(`(() => { const v = ${V}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`, "the parent to connect to the broker");
      // the parent runs on m-a once it had a turn
      await app.send("Hello.");
      await app.idle();
      const C0 = `${V}.el.querySelector(".perm.delegation")`;
      await app.send(`create_session_json ${J({ name: "kid", task: "Do-it", model: "m-b", reasoning_effort: "low" })}`);
      await app.check(`!!${C0} && !${C0}.querySelector(".opts button.primary").disabled`, "the delegation card");
      const sel = (cls) => `${C0}.querySelector("select.${cls}")`;
      const effort = () => app.ev(`(() => { const s = ${sel("dc-effort")}; return { disabled: s.disabled, value: s.value, labels: [...s.options].map((o) => o.textContent) }; })()`);
      const choose = (cls, v) => app.ev(`(() => { const s = ${sel(cls)}; s.value = ${J(v)}; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      assert.deepEqual(await app.ev(`[...${C0}.querySelectorAll(".start-fields > dt")].map((e) => e.textContent)`), ["Name", "Folder", "Context", "Agent", "Model", "Reasoning effort"]);
      assert.deepEqual(await app.ev(`(() => { const n = ${C0}.querySelector(".sf-name"); return [n.value, n.disabled, n.required]; })()`), ["kid", false, true]);
      assert.equal(await app.ev(`${sel("dc-model")}.value`), "m-b");
      assert.deepEqual(await effort(), { disabled: false, value: "low", labels: ["default", "low", "high"] });
      assert.equal(await app.ev(`${sel("dc-effort")}.closest(".dc-value").querySelector(".dc-from")?.textContent ?? null`), `from ${await app.ev(`${V}.relayName`)}`);
      // the inherited model offers the parent's model's efforts
      await choose("dc-model", "");
      assert.deepEqual(await effort(), { disabled: false, value: "low", labels: ["default", "low", "medium", "high"] });
      await choose("dc-model", "m-b");
      await choose("dc-effort", "high");
      await app.ev(`(() => { const n = ${C0}.querySelector(".sf-name"); n.value = "renamed"; n.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`${C0}.querySelector(".opts button.primary").click()`);
      await app.check(`${C0}.classList.contains("done")`, "the card to be answered");
      assert.match(await app.ev(`${C0}.querySelector(".opts").textContent`), /Approved/);
      const CHILD = "scripted-work-2";
      const C = `views.get(${J(CHILD)})`;
      await app.check(`!!${C}?.relayName`, "the child to connect to the broker");
      assert.match(await app.ev(`${C}.relayName`), /^renamed-[0-9a-f]{6}$/);
      const record = runtimeRecord(app, CHILD);
      assert.equal(startsOf(app, CHILD)[0]?.options.name, "renamed", "named after the card");
      assert.equal(record.configOptions.find((o) => o.id === "model").currentValue, "m-b", "the card's model");
      assert.equal(record.model.reasoningEffort, "high", "the card's effort");
      await app.check(`!${V}.busy && !${C}.busy`, "both sessions idle");
    },
  },
  {
    // adopt_session and release_session through a real broker (the driver's: its own port and state files): the
    // agent calls the tool, main carries the card to the window and the answer back, the broker changes the link and
    // tells both sessions. The parent is the driver's session, the child a second one in <app.dir>/child.
    name: "link-e2e",
    modes: ["off"],
    scenario: LINK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const PARENT = "scripted-work";
      const CHILD = "scripted-child";
      const C = `views.get(${JSON.stringify(CHILD)})`;
      await app.newSession();
      const childDir = path.join(app.dir, "child");
      mkdirSync(childDir);
      await app.startSession(childDir);
      await app.check(`!!${C} && !${C}.busy`, "the child session");
      await app.ev(`activate(${JSON.stringify(PARENT)})`);
      const connected = (v) => `(() => { const v = ${v}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`;
      await app.check(connected(V), "the parent to connect to the broker");
      await app.check(connected(C), "the child to connect to the broker");
      const parentName = await app.ev(`${V}.relayName`);
      const childName = await app.ev(`${C}.relayName`);

      // the broker's own view: a session it lists as online has registered with it
      const online = async (id) => (await (await fetch(`${app.broker.url}/api/peer/list?key=none`)).json()).find((p) => p.key === `cli:${id}`)?.online;
      const linkedOnBroker = async () => (await (await fetch(`${app.broker.url}/api/links`)).json()).links.some((l) => l.key === `cli:${CHILD}` && l.parent === `cli:${PARENT}`);
      const parentOf = () => app.ev(`tree.parentOf.get(${JSON.stringify(CHILD)}) ?? null`);
      const texts = (v, sel) => app.ev(`[...${v}.log.querySelectorAll(${JSON.stringify(sel)})].map((e) => e.textContent)`);
      const childPrompts = () => app.ev(`${C}.log.querySelectorAll(":scope > .msg.user, :scope > .msg.relay").length`);
      const card = (i) => `${V}.el.querySelectorAll(".perm.link")[${i}]`;
      const cardResult = (i) => app.ev(`${card(i)}.querySelector(".opts").textContent`);
      /** Sends the tool's prompt in the parent; the agent's reply (the tool's text) says the user was asked. */
      const ask = async (tool) => {
        const replies = ":scope > .msg.agent > .md"; // the body only: its Markdown is rendered after the element exists
        const before = (await texts(V, replies)).length;
        await app.send(`${tool} ${childName}`);
        await app.check(`!!${V}.log.querySelectorAll(${JSON.stringify(replies)})[${before}]?.textContent.trim()`, `the reply to ${tool}`);
        const reply = (await texts(V, replies))[before];
        assert.match(reply, /^The user was asked to approve it\./, `the reply to ${tool}: ${reply}`);
      };
      /** Waits for link card i to be open (the only open card of the parent), returns its text. */
      const openCard = async (i) => {
        await app.check(`!!${card(i)} && !${card(i)}.classList.contains("done")`, `link card ${i + 1}`);
        await frames(app);
        assert.equal(await app.ev(`${V}.el.querySelectorAll(".perm:not(.done)").length`), 1, "one open card in the parent");
        return app.ev(`${card(i)}.textContent`);
      };
      const click = (i, approve) => app.ev(`${card(i)}.querySelector(${JSON.stringify(approve ? ".opts button.primary" : ".opts button:not(.primary)")}).click()`);
      const answered = async (i) => {
        await app.check(`${card(i)}.classList.contains("done")`, `link card ${i + 1} to be answered`);
        return cardResult(i);
      };
      const notice = (v, sel, text, what) => app.check(`[...${v}.log.querySelectorAll(${JSON.stringify(sel)})].some((e) => e.textContent.includes(${JSON.stringify(text)}))`, what);

      // 1. the request: a card, nothing linked yet
      await ask("adopt_session");
      const adopt = await openCard(0);
      assert.match(adopt, /Link sessions/);
      assert.ok(adopt.includes(childName), adopt);
      assert.equal(await linkedOnBroker(), false, "nothing linked before the answer");

      // 2. approved: linked in the tree and in both views; the child is told without a turn of its own
      const childBefore = await childPrompts();
      await click(0, true);
      assert.equal(await answered(0), "→ Linked");
      await app.check(`tree.parentOf.get(${JSON.stringify(CHILD)}) === ${JSON.stringify(PARENT)}`, "the link in the tree (links:update)");
      assert.equal(await linkedOnBroker(), true, "linked on the broker after the approval");
      await notice(C, ":scope > .msg.system", `The user made this session a child of "${parentName}". "${parentName}" cannot see this chat and waits for your report. When the work you are doing is done, always send it the result (or a short summary, or a note that it is finished) with the report_result tool, exactly once.`, "the child's notice");
      await notice(V, ":scope > .msg.relay", `Session "${childName}" is now your child. It will send you its result with report_result.`, "the parent's notice");
      await app.check(`${C}.parentSessionId === ${JSON.stringify(PARENT)}`, "the child's parentSessionId");
      await frames(app);
      assert.equal(await app.ev(`${C}.busy`), false, "the child started no turn");
      assert.equal(await childPrompts(), childBefore, "no prompt in the child's log");

      // 3. the unlink request
      await app.idle();
      await ask("release_session");
      assert.match(await openCard(1), /Unlink sessions/);

      // 4. rejected: the link stays (checked after the parent's notice, so a links:update would have come)
      await click(1, false);
      assert.equal(await answered(1), "→ Rejected");
      await notice(V, ":scope > .msg.relay", `The user rejected the request to release "${childName}".`, "the parent's notice of the rejection");
      assert.equal(await parentOf(), PARENT, "the child still under the parent");
      assert.equal(await linkedOnBroker(), true, "still linked on the broker after the rejection");

      // 5. asked again and approved: released
      await app.idle();
      await ask("release_session");
      assert.match(await openCard(2), /Unlink sessions/);
      await click(2, true);
      assert.equal(await answered(2), "→ Released");
      await app.check(`tree.parentOf.get(${JSON.stringify(CHILD)}) !== ${JSON.stringify(PARENT)}`, "the link gone from the tree");
      assert.equal(await linkedOnBroker(), false, "unlinked on the broker after the release");
      await app.check(`${C}.parentSessionId === null`, "the child's parentSessionId cleared");
      await notice(C, ":scope > .msg.system", `The user ended the link to "${parentName}". You no longer report to it.`, "the child's notice of the release");

      // 6. the broker restarts while the card is open: its request is gone
      await app.idle();
      await ask("adopt_session");
      await openCard(3);
      await app.broker.restart();
      // the chip alone does not show the gap (it stays "connected" through a short outage: RelayClient logs the lost
      // stream before it clears connected); the new broker lists both sessions once they have registered with it
      await until(async () => (await online(PARENT)) && (await online(CHILD)), "both sessions to register with the restarted broker");
      await app.check(connected(V), "the parent's relay chip connected again");
      await click(3, true);
      assert.equal(await answered(3), "This request is no longer pending.");
      assert.equal(await linkedOnBroker(), false, "nothing linked after the restart");

      // 7. the child closes while the card is open: the broker refuses at approval
      await app.idle();
      await app.check(connected(V), "the parent connected");
      await ask("adopt_session");
      await openCard(4);
      await app.ev(`closeView(${JSON.stringify(CHILD)})`);
      await app.check(`!views.has(${JSON.stringify(CHILD)})`, "the child's view to close");
      await until(async () => (await online(CHILD)) === false, "the broker to see the child offline");
      await click(4, true);
      assert.equal(await answered(4), `Session "${childName}" is closed now. Open it and ask again.`);
      assert.equal(await linkedOnBroker(), false, "nothing linked after the refusal");
    },
  },
  {
    // set_pinned, insert_input and close_session through a real broker (as link-e2e; the child is delegated as in
    // child-prompt): the agent calls the tool without Copilot's permission card, main carries the action card to the
    // window and the answers back (actionCalls not replaced), the window does the action and the broker tells the
    // session that asked without waking it; insert_input fills the child's box and sends nothing; a self-close
    // approved during the turn waits for the turn's end
    name: "action-e2e",
    modes: ["off"],
    scenario: ACTION_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const PARENT = "scripted-work";
      const CHILD = "scripted-work-2";
      const C = `views.get(${J(CHILD)})`;
      const connected = (v) => `(() => { const v = ${v}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`;
      const online = async (id) => (await (await fetch(`${app.broker.url}/api/peer/list?key=none`)).json()).find((p) => p.key === `cli:${id}`)?.online;
      await app.newSession();
      await app.check(connected(V), "the parent to connect to the broker");
      await app.send("create_session kid Do-it");
      const delegation = `${V}.el.querySelector(".perm.delegation")`;
      await app.check(`!!${delegation} && !${delegation}.querySelector(".opts button.primary").disabled`, "the delegation card");
      await app.ev(`${delegation}.querySelector(".opts button.primary").click()`);
      await app.check(`${delegation}.classList.contains("done")`, "the delegation card to be answered");
      await app.check(connected(C), "the child to connect to the broker");
      await app.ev(`activate(${J(PARENT)})`);
      await app.check(`!${V}.busy && !${C}.busy`, "both sessions idle");
      const parentName = await app.ev(`${V}.relayName`);
      const childName = await app.ev(`${C}.relayName`);

      const replies = ":scope > .msg.agent > .md"; // the body only: its Markdown is rendered after the element exists
      const texts = (v, sel) => app.ev(`[...${v}.log.querySelectorAll(${J(sel)})].map((e) => e.textContent)`);
      /** Sends the tool's prompt in the parent; the agent's reply is the tool's text. */
      const call = async (tool, args, expected) => {
        const before = (await texts(V, replies)).length;
        await app.send(`relay_json ${tool} ${J(args)}`);
        await app.check(`!!${V}.log.querySelectorAll(${J(replies)})[${before}]?.textContent.trim()`, `the reply to ${tool}`);
        assert.equal((await texts(V, replies))[before].trim(), expected, `the reply to ${tool}`);
      };
      const asked = (op, name) => `The user was asked to approve: ${op} "${name}". The outcome arrives later as a message from relay. Do not wait for it.`;
      const card = `[...${V}.el.querySelectorAll(".perm.action")].at(-1)`;
      const openCard = async (what) => {
        await app.check(`!!${card} && !${card}.classList.contains("done")`, what);
        return app.ev(`${card}.textContent`);
      };
      const approve = () => app.ev(`${card}.querySelector(".opts button.primary").click()`);
      const cardResult = () => app.ev(`${card}.querySelector(".opts").textContent`);
      const parentPrompts = () => promptsOf(app, PARENT).length;

      // 1. the parent pins itself: no Copilot permission card, an action card; Approve pins it in the sidebar
      await call("set_pinned", { pinned: true }, asked("pin", parentName));
      await app.idle();
      assert.equal(await app.ev(`${V}.el.querySelectorAll(".perm:not(.delegation):not(.action)").length`), 0, "no permission card for the relay tool");
      const pin = await openCard("the pin card");
      assert.match(pin, /Pin a session/);
      assert.ok(pin.includes(`${parentName} asks to pin itself.`), pin);
      const before = parentPrompts();
      await approve();
      await app.check(`${card}.classList.contains("done")`, "the pin card to be done");
      const OUTCOME = `Pinned "${parentName}".`;
      assert.equal(await cardResult(), OUTCOME);
      assert.equal(await app.ev(`ui.pinned.has(${J(PARENT)})`), true, "the parent is pinned");

      // 2. the outcome reaches the parent without waking it: a line in its view, kept for its next prompt
      await app.check(`[...${V}.log.querySelectorAll(":scope > .msg.system")].some((e) => e.textContent.includes(${J(OUTCOME)}))`, "the parent's line of the outcome");
      await app.check(`${V}.pendingNotes.some((n) => n.startsWith(${J(`[from relay]\n${OUTCOME}`)}))`, "the outcome kept for the parent's next prompt");
      await keeperSleep(500);
      assert.equal(await app.ev(`${V}.busy`), false, "the outcome started no turn");
      assert.equal(parentPrompts(), before, "no prompt reached Copilot for the outcome");

      // 3. insert_input into the child (no card): its box holds the text, nothing is sent; the parent's prompt that
      // called it carries the pin's outcome
      const childBefore = promptsOf(app, CHILD).length;
      await call("insert_input", { text: "/rename better", name: childName }, `Sent to the app for the input of "${childName}".`);
      await app.idle();
      assert.ok(promptsOf(app, PARENT).at(-1).startsWith(`[from relay]\n${OUTCOME}\n\n`), "the next prompt carries the outcome");
      assert.equal(await app.ev(`${V}.pendingNotes.length`), 0, "the note went with that prompt");
      await app.check(`${C}.input.value === "/rename better"`, "the text in the child's box");
      await keeperSleep(300);
      assert.equal(promptsOf(app, CHILD).length, childBefore, "nothing sent in the child");
      assert.equal(await app.ev(`${C}.busy`), false, "the child started no turn");
      assert.equal(await app.ev(`${V}.el.querySelectorAll(".perm:not(.delegation):not(.action)").length`), 0, "no permission card for insert_input");

      // 4. the parent closes itself: approved while its turn still runs (a tool waits for its permission), it closes
      // only after that turn, its open child with it
      await call("close_session", {}, asked("close", parentName));
      const close = await openCard("the close card");
      assert.ok(close.includes(`${parentName} asks to close itself.`), close);
      await app.check(`${V}.busy && !!${V}.el.querySelector(".perm:not(.done):not(.action) .opts button.primary")`, "the turn running with a permission card");
      await approve();
      await app.check(`${card}.querySelector(".opts").textContent.includes("Closes when this turn has ended")`, "the close to wait for the turn");
      await keeperSleep(300);
      assert.equal(await app.ev(`views.has(${J(PARENT)})`), true, "the parent stays while its turn runs");
      await app.ev(`${V}.el.querySelector(".perm:not(.done):not(.action) .opts button.primary").click()`);
      await app.check(`!views.has(${J(PARENT)})`, "the parent to close after its turn");
      await app.check(`!views.has(${J(CHILD)})`, "its open child to close with it");
      await until(async () => (await online(PARENT)) === false, "the broker to see the parent offline");
    },
  },
  {
    // replies of a child to its parent wait for the user (held): through a real broker the child's send_message and
    // report_result arrive marked fromChild, the parent's view holds them (no turn), approving queues one, the
    // broker's count follows the acknowledgements, a reopened view shows what is still unacknowledged, and the
    // discard acknowledges. The parent is the driver's session, the child a second one in <app.dir>/child.
    name: "held-e2e",
    modes: ["off"],
    scenario: LINK_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const PARENT = "scripted-work";
      const CHILD = "scripted-child";
      const C = `views.get(${JSON.stringify(CHILD)})`;
      await app.newSession();
      const childDir = path.join(app.dir, "child");
      mkdirSync(childDir);
      await app.startSession(childDir);
      await app.check(`!!${C} && !${C}.busy`, "the child session");
      await app.ev(`activate(${JSON.stringify(PARENT)})`);
      const connected = (v) => `(() => { const v = ${v}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`;
      await app.check(connected(V), "the parent to connect to the broker");
      await app.check(connected(C), "the child to connect to the broker");
      const parentName = await app.ev(`${V}.relayName`);
      const childName = await app.ev(`${C}.relayName`);
      const heldOnBroker = async () => (await (await fetch(`${app.broker.url}/api/links`)).json()).held?.[`cli:${PARENT}`] ?? 0;
      const rows = () => app.ev(`${V}.el.querySelectorAll(".held-row").length`);
      const rowTexts = () => app.ev(`[...${V}.el.querySelectorAll(".held-row .held-text")].map((e) => e.textContent.trim())`);
      /** Types into the child's message box and presses Enter (the driver's send is for its own session). */
      const sendInChild = async (text) => {
        const mine = `${C}.log.querySelectorAll(":scope > .msg.user").length`;
        const before = await app.ev(mine);
        await app.ev(`(() => { const v = ${C}; v.input.value = ${JSON.stringify(text)}; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
        await app.check(`${mine} > ${before}`, "the child's message to be sent");
      };
      const parentTurns = () => app.ev(`${V}.log.querySelectorAll(":scope > .msg.user, :scope > .msg.relay").length`);

      // link them: the parent asks for adopt_session, the card is approved
      await app.send(`adopt_session ${childName}`);
      await app.check(`!!${V}.el.querySelector(".perm.link:not(.done)")`, "the link card");
      await app.ev(`${V}.el.querySelector(".perm.link .opts button.primary").click()`);
      await app.check(`${C}.parentSessionId === ${JSON.stringify(PARENT)}`, "the child's parent");
      await app.idle();
      const turns = await parentTurns();

      // 1. send_message from the child: held, no turn in the parent
      await sendInChild(`send_message ${parentName} hello parent`);
      await app.check(`${V}.el.querySelectorAll(".held-row").length === 1`, "one held row in the parent");
      assert.deepEqual(await rowTexts(), ["hello parent"]);
      await until(async () => (await heldOnBroker()) === 1, "the broker to count 1 held reply");
      await frames(app);
      assert.equal(await app.ev(`${V}.busy`), false, "no turn in the parent");
      assert.equal(await parentTurns(), turns, "nothing added to the parent's log");

      // 2. report_result: a second row, oldest on top
      await app.check(`!${C}.busy`, "the child's turn to end");
      await sendInChild("report_result done");
      await app.check(`${V}.el.querySelectorAll(".held-row").length === 2`, "two held rows");
      assert.match((await rowTexts())[0], /^hello parent$/);
      assert.match((await rowTexts())[1], /done/);
      await until(async () => (await heldOnBroker()) === 2, "the broker to count 2 held replies");

      // 3. approve the top row: a parent turn starts and the broker's count drops to 1
      await app.ev(`${V}.el.querySelector(".held-row .held-approve").click()`);
      await app.check(`${V}.log.querySelectorAll(":scope > .msg.user, :scope > .msg.relay").length > ${turns}`, "a turn from the approved reply");
      await app.idle();
      await until(async () => (await heldOnBroker()) === 1, "the broker to count 1 held reply after the approval");
      assert.equal(await rows(), 1, "one row left");

      // 4. the view reopened: the unacknowledged reply is there again
      await app.reload();
      await app.check(`${V}.el.querySelectorAll(".held-row").length === 1`, "the held row after the reopen");
      assert.match((await rowTexts())[0], /done/);

      // 5. discard acknowledges
      await app.ev(`${V}.el.querySelector(".held-row .held-discard").click()`);
      await app.check(`${V}.el.querySelectorAll(".held-row").length === 0`, "the row to go");
      await until(async () => (await heldOnBroker()) === 0, "the broker to count 0 held replies after the discard");
    },
  },
  {
    // held messages of every kind through a real broker: an order of the parent and a message of an unlinked session
    // are held in the child's view (no turn) and counted in the broker's heldByKind, approving acknowledges, a reopened
    // view shows what is still unacknowledged, a message of the user sent from the relay GUI (POST /api/send) starts a
    // turn when the session is idle and is held during a turn, a discard acknowledges, and deleting an unlinked session
    // in the app makes the broker forget its outbox items. Parent = the driver's session, child = a second one in
    // <app.dir>/child, the third one in <app.dir>/<a UUID> is not linked. The scenario's second prompt of a session waits
    // for a permission (a running turn).
    name: "held-kinds-e2e",
    modes: ["off"],
    scenario: path.join(SCENARIOS, "held-kinds-scenario.mjs"),
    settings: { relay: true },
    broker: true,
    async run(app) {
      const PARENT = "scripted-work";
      const CHILD = "scripted-child";
      const OTHER = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"; // a UUID: deleting a session needs one (the scripted agent takes a UUID folder name as the id)
      const C = `views.get(${JSON.stringify(CHILD)})`;
      const O = `views.get(${JSON.stringify(OTHER)})`;
      await app.newSession();
      const childDir = path.join(app.dir, "child");
      const otherDir = path.join(app.dir, OTHER);
      mkdirSync(childDir);
      mkdirSync(otherDir);
      await app.startSession(childDir);
      await app.startSession(otherDir);
      await app.ev(`activate(${JSON.stringify(PARENT)})`);
      const connected = (v) => `(() => { const v = ${v}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`;
      for (const [v, what] of [[V, "the parent"], [C, "the child"], [O, "the other session"]]) await app.check(connected(v), `${what} to connect to the broker`);
      const childName = await app.ev(`${C}.relayName`);
      const otherName = await app.ev(`${O}.relayName`);
      const heldByKind = async () => (await (await fetch(`${app.broker.url}/api/links`)).json()).heldByKind?.[`cli:${CHILD}`] ?? {};
      // the broker's counts of the child per kind (a kind without an item counts 0); `want` names the non-zero ones
      const heldIs = (want, what) => until(async () => {
        const got = await heldByKind();
        return ["child", "parent", "other"].every((k) => (got[k] ?? 0) === (want[k] ?? 0));
      }, what);
      const head = (kind) => app.ev(`${C}.el.querySelector('.held-group[data-kind="${kind}"] .held-head')?.textContent ?? null`);
      const turnsExpr = (v) => `${v}.log.querySelectorAll(":scope > .msg.user, :scope > .msg.relay").length`;
      /** Types into another session's message box and presses Enter (the driver's send is for its own session). */
      const typeIn = async (v, text) => {
        const before = await app.ev(turnsExpr(v));
        await app.ev(`(() => { const v = ${v}; v.input.value = ${JSON.stringify(text)}; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
        await app.check(`${turnsExpr(v)} > ${before}`, "the message to be sent");
      };
      const answerIn = async (v) => {
        await app.check(`!!${v}.el.querySelector(".perm:not(.done) .opts button.primary")`, "a permission card");
        await app.ev(`${v}.el.querySelector(".perm:not(.done) .opts button.primary").click()`);
        await app.check(`!${v}.el.querySelector(".perm:not(.done)")`, "the permission to be answered");
      };
      const post = (text) => fetch(`${app.broker.url}/api/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: childName, text }) });

      // 1. link the child to the parent
      await app.send(`adopt_session ${childName}`);
      await app.check(`!!${V}.el.querySelector(".perm.link:not(.done)")`, "the link card");
      await app.ev(`${V}.el.querySelector(".perm.link .opts button.primary").click()`);
      await app.check(`${C}.parentSessionId === ${JSON.stringify(PARENT)}`, "the child's parent");
      await app.idle();
      assert.equal(await app.ev(turnsExpr(C)), 0, "the child has had no turn");

      // 2. an order of the parent is held in the child: no turn, counted on the broker
      await app.send(`send_message ${childName} order one`);
      await app.check(`${C}.el.querySelectorAll(".held-row").length === 1`, "the held order");
      assert.equal(await head("parent"), "Orders from parent (1)");
      await heldIs({ parent: 1 }, "the broker to count the held order");
      assert.equal(await app.ev(`${C}.busy`), false, "no turn in the child");
      assert.equal(await app.ev(turnsExpr(C)), 0, "nothing added to the child's log");
      await answerIn(V); // the parent's own turn waits for a permission
      await app.idle();

      // 3. a message of the unlinked session: its own list
      await typeIn(O, `send_message ${childName} hello`);
      await app.check(`!!${C}.el.querySelector('.held-group[data-kind="other"]')`, "the other session's row");
      assert.equal(await head("other"), "Other sessions (1)");
      assert.equal(await app.ev(`${C}.el.querySelector('.held-group[data-kind="other"] .held-text').textContent.trim()`), "hello");
      await heldIs({ parent: 1, other: 1 }, "the broker to count both");
      assert.equal(await app.ev(turnsExpr(C)), 0, "still no turn in the child");

      // 4. approve the order: the child's turn starts, then the broker's count of orders is 0
      await app.ev(`${C}.el.querySelector('.held-group[data-kind="parent"] .held-approve').click()`);
      await app.check(`${C}.log.querySelectorAll(":scope > .msg.relay").length === 1`, "the approved order's turn");
      await app.idle();
      await heldIs({ other: 1 }, "the broker to count only the other message after the approval");
      assert.equal(await head("parent"), null);

      // 5. the view closed and opened again: the unacknowledged message of the other session is back, in the same list
      await app.ev(`closeView(${JSON.stringify(CHILD)})`);
      await app.check(`!views.has(${JSON.stringify(CHILD)})`, "the child's view to close");
      await app.ev(`openSession({ sessionId: ${JSON.stringify(CHILD)}, cwd: ${JSON.stringify(childDir)} })`, "the child to reopen");
      await app.check(`!!${C} && !!${C}.el.querySelector('.held-group[data-kind="other"]')`, "the other session's row after the reopen");
      assert.equal(await head("other"), "Other sessions (1)");
      assert.equal(await app.ev(`${C}.el.querySelectorAll(".held-row").length`), 1, "that row only");
      await app.check(`!${C}.busy && !${C}.resuming`, "the reopened child");

      // a message of the child to the third session stays in the broker's outbox unacknowledged (step 8 deletes that
      // unlinked session); it is the child's second prompt, so the next turn of the child is the one that waits
      const outboxFor = (key) => Object.values(JSON.parse(readFileSync(path.join(app.dir, "relay-delegations.json"), "utf8")).outbox ?? {}).filter((i) => i.toKey === key);
      await typeIn(C, `send_message ${otherName} for you`);
      await app.check(`${O}.el.querySelectorAll(".held-row").length === 1`, "the message held in the other session");
      await until(async () => outboxFor(`cli:${OTHER}`).length === 1, "the item in the broker's outbox");
      await app.idle(); // the parent's view: the child's turn ends meanwhile
      await app.check(`!${C}.busy`, "the child's turn to end");

      // 6. the relay GUI's message: an idle session starts a turn (nothing held); during a turn it is held
      const before = await app.ev(turnsExpr(C));
      assert.equal((await post("from the gui")).status, 204);
      await app.check(`${C}.prompting && ${turnsExpr(C)} > ${before}`, "the GUI message's turn");
      assert.equal(await head("user"), null, "an idle session holds nothing of the user");
      assert.equal((await post("second from the gui")).status, 204);
      await app.check(`!!${C}.el.querySelector('.held-group[data-kind="user"]')`, "the held message during the turn");
      assert.equal(await head("user"), "Your messages (1)");
      assert.equal(await app.ev(`${C}.el.querySelector('.held-group[data-kind="user"] .held-text').textContent.trim()`), "second from the gui");
      assert.equal((await heldByKind()).user, undefined, "the broker never counts the user kind");
      await answerIn(C);
      await app.idle();
      assert.equal(await head("user"), "Your messages (1)", "it waits for Approve after the turn");

      // 7. discard the other session's message: no `other` count on the broker
      await app.ev(`${C}.el.querySelector('.held-group[data-kind="other"] .held-discard').click()`);
      await app.check(`!${C}.el.querySelector('.held-group[data-kind="other"]')`, "the other row to go");
      await heldIs({}, "the broker to have no held count left");

      // 8. deleting the third (unlinked) session in the app, with the child's message still unacknowledged in the
      // broker's outbox, makes the broker forget the item
      assert.equal(outboxFor(`cli:${OTHER}`).length, 1, "the item is still in the outbox");
      // the whole flow of the delete button (its confirmation answered yes): main deletes, then the broker forgets
      await app.ev(`(() => { window.confirm = () => true; window.__deleted = deleteSessionFlow({ sessionId: ${JSON.stringify(OTHER)}, cwd: ${JSON.stringify(otherDir)}, title: "t" }); })()`);
      await app.check(`!views.has(${JSON.stringify(OTHER)})`, "the deleted session's view to go");
      await until(async () => outboxFor(`cli:${OTHER}`).length === 0, "the broker to forget the deleted session's outbox items");
    },
  },
  {
    // a size change alone (nothing appended): a following log, and a following panel with an open entry, keep their
    // bottoms when the window gets narrower (the log's text reflows) and lower
    name: "resize-keeps-bottom",
    scenario: SCROLL_SCENARIO,
    async run(app) {
      const panel = (await savedMode(app)) !== "off";
      await untilSubagent(app);
      await app.idle();
      if (panel) await followingPanel(app);
      assert.equal(await app.ev(`${V}.follow`), true, "the log follows");
      assert.ok((await assertAtBottom(app, LOG, "the log before the resize")).over > 100, "the log overflows");
      if (panel) assert.ok((await assertAtBottom(app, PANEL, "the panel before the resize")).over > 100, "the panel overflows");
      await app.resize(1000, 500);
      await frames(app);
      await assertAtBottom(app, LOG, "the log in a narrower window");
      await app.resize(1000, 400);
      await frames(app);
      await assertAtBottom(app, LOG, "the log in a lower window");
      if (panel) await assertAtBottom(app, PANEL, "the panel in a lower window");
    },
  },
  {
    // the view streams while another view is active: shown again, its following log and panel are at their bottoms
    name: "switch-keeps-bottom",
    scenario: SCROLL_SCENARIO,
    async run(app) {
      const panel = (await savedMode(app)) !== "off";
      await app.resize(1280, 500);
      await app.newSession();
      await app.startSession(app.dir); // a second session, in the launch's folder
      const other = await app.ev(`[...views.keys()].find((id) => id !== "scripted-work") ?? null`);
      assert.ok(other, "a second view");
      await app.ev(`activate("scripted-work")`);
      await app.send("Explain the files.");
      await app.check(`!!${SUB_GROUP}`, "the subagent's group");
      if (panel) await followingPanel(app);
      await app.ev(`activate(${JSON.stringify(other)})`);
      await app.idle();
      assert.equal(await app.ev(`${V}.el.classList.contains("active")`), false, "the view streamed while hidden");
      await app.ev(`activate("scripted-work")`);
      await frames(app);
      assert.ok((await assertAtBottom(app, LOG, "the log shown again")).over > 100, "the log overflows");
      if (panel) assert.ok((await assertAtBottom(app, PANEL, "the panel shown again")).over > 100, "the panel overflows");
    },
  },
  {
    // sending and the end of a replay take the log and the panel to their bottoms
    name: "forced-scroll",
    modes: ["all"],
    scenario: SCROLL_SCENARIO,
    async run(app) {
      await untilSubagent(app);
      await app.idle();
      await openSubEntry(app);
      await frames(app);
      assert.ok((await scrollState(app, PANEL)).over > 100, "the panel overflows");
      await scrollTo(app, PANEL, 0);
      await scrollTo(app, LOG, 0);
      await app.send("Again.");
      await assertAtBottom(app, LOG, "the log after sending");
      await assertAtBottom(app, PANEL, "the panel after sending");
      await app.idle();
      await app.reload();
      await frames(app);
      assert.ok((await scrollState(app, LOG)).over > 100, "the replayed log overflows");
      await assertAtBottom(app, LOG, "the log after the replay");
      await assertAtBottom(app, PANEL, "the panel after the replay");
    },
  },
  ...[
    ["replay-ends-at-bottom", PANEL_SCENARIO],
    ["failed-replay-ends-at-bottom", path.join(SCENARIOS, "failing-load-scenario.mjs")],
  ].map(([name, scenario]) => ({
    // a long history opened (a replay, nothing scrolls during it): the log, and in a panel mode the panel, end at
    // their bottoms and follow. When Copilot refuses the resume nothing is replayed (the history is read only after a
    // resume, design 3.6): the dead view's error line is the last and
    // the log follows
    name,
    scenario,
    async run(app) {
      const panel = (await savedMode(app)) !== "off";
      await app.resize(1280, 500);
      const work = path.join(app.dir, "work");
      await writeStoredSession(app, "scripted-work", work, longHistory(30), scenario);
      await app.ev(`openSession({ sessionId: "scripted-work", cwd: ${JSON.stringify(work)} })`, "the session to open");
      await app.check(`(() => { const v = ${V}; return v && !v.busy && !v.resuming && Date.now() - (v.lastUpdate ?? 0) > 300; })()`, "the open to end");
      await frames(app);
      const failed = scenario !== PANEL_SCENARIO;
      assert.equal(await app.ev(`${V}.dead`), failed, failed ? "the load failed" : "the load succeeded");
      if (failed) assert.equal(await app.ev(`${LOG}.lastElementChild.className`), "msg error", "the error line is the last");
      assert.deepStrictEqual(await app.ev(`({ follow: ${V}.follow, panelFollow: ${V}.panelFollow })`), { follow: true, panelFollow: true }, "both follow");
      if (failed) {
        assert.equal(await app.ev(`${LOG}.querySelectorAll(":scope > .msg.user").length`), 0, "nothing replayed");
        return;
      }
      assert.ok((await assertAtBottom(app, LOG, "the log after the replay")).over > 100, "the log overflows");
      if (panel) assert.ok((await assertAtBottom(app, PANEL, "the panel after the replay")).over > 100, "the panel overflows");
    },
  })),
  {
    // editing the second message dims the panel entries of the groups after it, as the log dims those groups; a
    // group created meanwhile is dimmed, a mode switch keeps the rule, cancelling the edit undims everything
    name: "edit-dim",
    modes: ["all"],
    scenario: path.join(SCENARIOS, "late-group-scenario.mjs"),
    async run(app) {
      const groups = `${V}.log.querySelectorAll(":scope > .group").length`;
      await playScenario(app);
      await stubEditCount(app);
      assert.deepStrictEqual((await dimState(app)).errors, [], "before the edit");
      const before = await app.ev(groups);
      await app.ev(`${V}.log.querySelectorAll(":scope > .msg.user")[1]._editAct.click()`);
      await app.check(`!!${V}.edit`, "the edit to start");
      await frames(app);
      const editing = await dimState(app);
      assert.deepStrictEqual(editing.errors, [], "editing the second message");
      assert.ok(editing.dimmed > 0 && editing.clear > 0, `entries dimmed and not (${editing.dimmed}, ${editing.clear})`);
      assert.equal(await app.ev(groups), before, "the late group not there yet");
      await app.check(`${groups} > ${before}`, "the late group");
      await frames(app);
      assert.deepStrictEqual((await dimState(app)).errors, [], "after a group was created during the edit");
      assert.equal(await app.ev(`[...${V}.log.querySelectorAll(":scope > .group")].find((g) => g._body.textContent.includes(${JSON.stringify(LATE_TEXT)}))._entry.classList.contains("dim")`), true, "the late group's entry dimmed");
      for (const mode of ["subagents", "off", "all"]) {
        await app.setMode(mode);
        await frames(app);
        assert.equal(await app.ev(`!!${V}.edit`), true, `still editing after the switch to ${mode}`);
        assert.deepStrictEqual((await dimState(app)).errors, [], `after the switch to ${mode}`);
      }
      await app.ev(`${V}.editBar.querySelector("button").click()`);
      await frames(app);
      assert.equal(await app.ev(`!!${V}.edit`), false, "the edit cancelled");
      const cancelled = await dimState(app);
      assert.deepStrictEqual([cancelled.errors, cancelled.dimmed], [[], 0], "after the cancel: no entry dimmed");
    },
  },
  {
    // the agent process killed while a subagent runs: no ● left in the chat or the panel, a mode switch on the dead
    // view keeps the placement, resuming builds the view and its panel again from the replay
    name: "dead-view",
    modes: ["all"],
    scenario: WAIT_SCENARIO,
    async run(app) {
      await untilHalfway(app);
      assert.ok(await app.ev(`!!${V}.panelBody.querySelector(".mark.running")`), "a ● entry in the panel");
      const pids = app.runtimes();
      assert.equal(pids.length, 1, "one runtime for the session");
      process.kill(pids[0], "SIGKILL");
      await app.check(`${V}.dead`, "the view to be dead");
      await frames(app);
      assert.deepStrictEqual(
        await app.ev(`({ chat: ${V}.log.querySelectorAll(".mark.running").length, panel: ${V}.panelBody.querySelectorAll(".mark.running").length, bg: ${V}.bgEl.hidden })`),
        { chat: 0, panel: 0, bg: true },
        "no ● in the dead view",
      );
      await assertPlacement(app, "all", "in the dead view");
      await app.setMode("subagents");
      await assertPlacement(app, "subagents", "after a switch on the dead view");
      await app.setMode("all");
      await assertPlacement(app, "all", "after a switch back on the dead view");
      await app.ev(`window.__dead = ${V}`);
      await app.ev(`openSession({ sessionId: "scripted-work", cwd: ${JSON.stringify(path.join(app.dir, "work"))} })`, "the session to resume");
      await app.idle();
      assert.equal(await app.ev(`${V} !== __dead && !${V}.dead && !__dead.el.isConnected`), true, "a new view");
      assert.ok(await app.ev(`${V}.panelBody.childElementCount`) > 0, "the new view's panel has entries");
      await assertPlacement(app, "all", "after resuming");
    },
  },
  {
    // Stop while a sync subagent streams: the group's header in the chat and its entry in the panel show the marks
    // of mode off
    name: "stop-marks",
    scenario: WAIT_SCENARIO,
    async run(app) {
      const mode = await savedMode(app);
      await untilHalfway(app);
      await app.ev(`${V}.stopBtn.click()`);
      await app.idle();
      assert.equal(await app.ev(`${V}.bgEl.hidden`), true, "no running subagent after Stop");
      const marks = await groupMarks(app);
      assert.deepStrictEqual(marks.map(({ kind, chat }) => ({ kind, chat })), STOP_MARKS, "the marks in the chat");
      for (const m of marks) if (m.entry !== null) assert.equal(m.entry, m.chat, `the ${m.kind} entry's mark`);
      await assertPlacement(app, mode, "after the Stop");
    },
  },
  {
    // the mode switched while another view is active: shown again, the view has its groups where the new mode says
    // and its following log and panel at their bottoms
    name: "inactive-view",
    modes: ["all"],
    scenario: SCROLL_SCENARIO,
    async run(app) {
      await app.resize(1280, 500);
      await app.newSession();
      await app.startSession(app.dir); // a second session, in the launch's folder
      const other = await app.ev(`[...views.keys()].find((id) => id !== "scripted-work") ?? null`);
      assert.ok(other, "a second view");
      await activate(app, "scripted-work");
      await app.send("Explain the files.");
      await app.idle();
      await followingPanel(app);
      for (const mode of ["subagents", "off", "all"]) {
        await activate(app, other);
        await app.setMode(mode);
        assert.equal(await app.ev(`${V}.el.classList.contains("active")`), false, `the view hidden while the mode switched to ${mode}`);
        await activate(app, "scripted-work");
        await assertPlacement(app, mode, `shown again after the switch to ${mode}`);
        assert.equal(await app.ev(`${V}.follow`), true, `the log follows after the switch to ${mode}`);
        assert.ok((await assertAtBottom(app, LOG, `the log shown again after the switch to ${mode}`)).over > 100, "the log overflows");
        if (mode !== "off") assert.ok((await assertAtBottom(app, PANEL, `the panel shown again after the switch to ${mode}`)).over > 100, "the panel overflows");
      }
    },
  },
  {
    // every turn has exactly one Fork/Delete outside its user message, live and after a replay
    name: "one-acts-per-turn",
    async run(app) {
      await playScenario(app);
      assert.deepStrictEqual(await turnActs(app), { counts: [1, 1, 1], doubles: [] }, "live");
      await app.reload();
      assert.deepStrictEqual(await turnActs(app), { counts: [1, 1, 1], doubles: [] }, "after the replay");
    },
  },
  {
    // a work group whose tools ended in different ways shows a count per outcome, each after the first with its own
    // coloured mark; while a tool runs, and when all ended the same way, one mark and "N tools"; the same after a replay
    name: "split-header",
    scenario: SPLIT_SCENARIO,
    async run(app) {
      const tip = "2 · ✗ 1 · ○ 1 · 1 thought";
      const split = { mark: "✓", cls: "mark completed", text: tip, tip, inner: ["mark failed", "mark quiet"] };
      const plain = { mark: "✓", cls: "mark completed", text: "2 tools", tip: "2 tools", inner: [] };
      const all = (await app.ev(`api.getSettings().then((s) => s.activityPanel)`)) === "all"; // the work groups are in the panel
      const assertHeaders = async (what) => {
        const headers = await workHeaders(app);
        assert.deepStrictEqual(headers.map((h) => h.chat), [split, plain], `the two work groups' headers (${what})`);
        for (const h of headers) assert.deepStrictEqual(h.entry, all ? h.chat : null, `the entry's header (${what})`);
      };
      await app.newSession();
      await app.send("Edit both.");
      await app.check(`${V}.log.querySelector(":scope > .group.work > summary .title")?.textContent.includes(${JSON.stringify(RUNNING_TITLE)})`, "the last tool to run");
      const running = `4 tools · 1 thought · ${RUNNING_TITLE}`;
      assert.deepStrictEqual((await workHeaders(app))[0].chat, { mark: "●", cls: "mark running", text: running, tip: running, inner: [] }, "no split while a tool runs");
      await app.idle();
      await app.send("Check them.");
      await app.idle();
      await assertHeaders("live");
      await app.reload();
      await assertHeaders("after the replay");
    },
  },
  {
    // Settings > Relay broker: the question before a restart, and the run's rows. The repository folder does not
    // exist (or, last, the field is empty), so the run stops at its first step: the button is never clicked with a
    // real folder in the field.
    name: "broker-restart",
    modes: ["off"],
    scenario: LONG_WAIT_SCENARIO,
    settings: { brokerRepo: NO_BROKER_REPO },
    async run(app) {
      const rows = () => app.ev(`[...document.querySelectorAll("#broker-steps li")].map((li) => ({ cls: li.className, text: li.textContent }))`);
      const openSettings = async () => {
        await app.ev(`document.querySelector("#btn-settings").click()`);
        await app.check(`document.querySelector("#settings").open`, "the Settings window");
        await app.check(`document.querySelector("#set-broker-repo").value !== ""`, "the repository field");
        // safety: nothing below clicks the button unless the field holds the folder that does not exist
        assert.equal(await app.ev(`document.querySelector("#set-broker-repo").value`), NO_BROKER_REPO, "the repository field");
      };
      await app.newSession();
      await openSettings();
      assert.equal(await app.ev(`document.querySelector("#broker-restart").disabled`), false, "the button enabled");
      assert.deepStrictEqual(await rows(), [], "no steps before a run");
      await app.ev(`document.querySelector("#settings").close()`);
      // a working session: the question comes first, and "no" starts nothing
      await app.send("Look around.");
      await app.check(`${V}.busy`, "the turn to run");
      await openSettings();
      await app.ev(`(() => { window.confirm = (m) => ((window.__q = m), false); document.querySelector("#broker-restart").click(); })()`);
      await app.check(`!!window.__q`, "the question");
      assert.match(await app.ev(`window.__q`), /^1 session is working/, "the question");
      assert.deepStrictEqual(await rows(), [], "no step after No");
      await app.ev(`document.querySelector("#settings").close()`);
      await app.ev(`${V}.cancel()`);
      await app.idle();
      // no turn: no question, the run stops at Check
      await openSettings();
      await app.ev(`(() => { window.__q = null; window.confirm = (m) => ((window.__q = m), false); document.querySelector("#broker-restart").click(); })()`);
      await app.check(`document.querySelectorAll("#broker-steps li").length === 6 && !document.querySelector("#broker-restart").disabled`, "the run to stop");
      assert.equal(await app.ev(`window.__q`), null, "no question without working sessions");
      const stopped = await rows();
      assert.equal(stopped[0].cls, "failed");
      assert.ok(stopped[0].text.includes("Check: Not a copilot-relay folder:"), stopped[0].text);
      assert.deepStrictEqual(stopped.slice(1).map((r) => r.cls), ["pending", "pending", "pending", "pending", "pending"]);
      assert.equal(await app.ev(`document.querySelector("#broker-summary").textContent`), "Stopped at Check. The broker was not restarted.");
      // reopened: the same rows and summary
      await app.ev(`document.querySelector("#settings").close()`);
      await openSettings();
      assert.deepStrictEqual(await rows(), stopped, "the rows after reopening");
      assert.equal(await app.ev(`document.querySelector("#broker-summary").textContent`), "Stopped at Check. The broker was not restarted.");
      // an emptied field is refused by Check: no fallback to the default folder
      const emptied = "Check: Set the copilot-relay repository folder first (an absolute path).";
      await app.ev(`document.querySelector("#set-broker-repo").value = ""`);
      // safety: the only other state in which the button is clicked is an empty field
      assert.equal(await app.ev(`document.querySelector("#set-broker-repo").value`), "", "the emptied repository field");
      await app.ev(`(() => { window.confirm = () => false; document.querySelector("#broker-restart").click(); })()`);
      await app.check(`(() => { const li = document.querySelector("#broker-steps li"); return !!li && li.textContent.includes(${JSON.stringify(emptied)}) && !document.querySelector("#broker-restart").disabled; })()`, "the run on an empty field to stop");
      const refused = await rows();
      assert.equal(refused[0].cls, "failed");
      assert.ok(refused[0].text.includes(emptied), refused[0].text);
      assert.deepStrictEqual(refused.slice(1).map((r) => r.cls), ["pending", "pending", "pending", "pending", "pending"]);
      assert.equal(await app.ev(`document.querySelector("#broker-summary").textContent`), "Stopped at Check. The broker was not restarted.");
    },
  },
  {
    // the session folder's tree: one level at a time, colours and letters before the agent has done anything, a diff
    // from a row of Files, the open folders and the selection kept across a session switch and a restart, a link that
    // opens the folders above its file
    name: "files-tree",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      mkdirSync(path.join(work, "docs", "deep"), { recursive: true });
      mkdirSync(path.join(work, "node_modules"));
      writeFileSync(path.join(work, "docs", "deep", "x.md"), "# deep text\n");
      writeFileSync(path.join(work, "node_modules", "m.js"), "m\n");
      appendFileSync(path.join(work, ".gitignore"), "node_modules/\n");
      await gitIn(work, ["add", "-A"]);
      await gitIn(work, ["commit", "-q", "-m", "docs"]);
      const A = await app.newSession();
      const panel = `filePreview.host === ${VC(A)} && ${FP}.querySelector(".fp-loading").hidden`;
      const contentShows = (a, text) => a.check(`${FP}.querySelector(".fp-content").textContent.includes(${J(text)})`, `the file pane to show ${text}`);
      const rels = async (a) => (await fpTree(a)).map((r) => r.rel);
      const TOP = ["docs", "node_modules", ".gitignore", "b.txt", "README.md"];
      const DEEP = ["docs", "docs/deep", "docs/deep/x.md", ...TOP.slice(1)];

      await app.ev(`${changesBtn()}.click()`);
      await app.check(`${panel} && !!${fpTreeRow("docs")}`, "the tree");
      assert.deepEqual((await rels(app)).filter((r) => r !== ".scripted-agent.json"), TOP);
      assert.ok((await fpTree(app)).every((r) => r.depth === 0 && !r.open && !r.active), "one level, nothing open or selected");
      await contentShows(app, "Pick a file.");

      await app.ev(`${fpTreeRow("docs")}.click()`);
      await app.check(`!!${fpTreeRow("docs/deep")}`, "docs opened");
      assert.ok(!(await rels(app)).includes("docs/deep/x.md"), "only its own level");
      await app.ev(`${fpTreeRow("docs/deep")}.click()`);
      await app.check(`!!${fpTreeRow("docs/deep/x.md")}`, "docs/deep opened");
      await app.ev(`${fpTreeRow("docs/deep/x.md")}.click()`);
      await contentShows(app, "deep text");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-view button.active").dataset.view`), "file", "File for a row of Files");

      // colours with ⟳, and the diff of a repository the agent has not touched
      writeFileSync(path.join(work, "README.md"), "# changed\n");
      writeFileSync(path.join(work, "docs", "new.txt"), "new\n");
      await app.ev(`${FP}.querySelector('[data-act="refresh"]').click()`);
      await app.check(`${fpTreeRow("README.md")}?.classList.contains("dirty") && !!${fpTreeRow("docs/new.txt")}`, "README.md's colour");
      const by = Object.fromEntries((await fpTree(app)).map((r) => [r.rel, r]));
      assert.deepEqual([by["README.md"].state, by["docs/new.txt"].state, by.docs.state, by.docs.dirty, by["docs/deep"].dirty], ["M", "?", "•", true, false]);
      assert.deepEqual([by.node_modules.ignored, by["b.txt"].ignored, by["b.txt"].dirty], [true, false, false]);
      assert.equal(await app.ev(`getComputedStyle(${fpTreeRow("README.md")}.querySelector(".fp-tree-name")).color`), "rgb(227, 160, 60)");
      assert.deepEqual((await app.ev(`api.changesList(${J(A)})`)).repos, [], "nothing recorded");
      assert.deepEqual((await fpGroups(app)).map((g) => g.rows.map((r) => r.path)), [["README.md", "docs/new.txt"]], "the repository in Git changes all the same");
      await app.ev(`${fpTreeRow("README.md")}.click()`);
      await app.ev(`${FP}.querySelector('[data-view="diff"]').click()`);
      await app.check(`!!${FP}.querySelector(".fp-diff .dv")`, "README.md's diff");
      const types = await fpDiffTypes(app);
      assert.ok(types.includes("add") && types.includes("del"), `README.md's diff: ${types}`);

      // another session and back: the folders are open at once, before anything is read again
      await app.ev(`${fpTreeRow("docs/deep/x.md")}.click()`);
      await contentShows(app, "deep text");
      const B = randomUUID();
      const other = path.join(app.dir, B);
      mkdirSync(path.join(other, "docs"), { recursive: true });
      await app.startSession(other);
      await app.check(`!!${VC(B)} && !${VC(B)}.busy`, "the second session");
      await app.ev(`${VC(B)}.setSlot({ tenant: "changes", hidden: false })`);
      await app.check(`filePreview.host === ${VC(B)} && ${FP}.querySelector(".fp-loading").hidden && !!${fpTreeRow("docs")}`, "B's tree");
      assert.deepEqual((await fpTree(app)).filter((r) => r.open), [], "B's docs is closed");
      const atOnce = await app.ev(`(activate(${J(A)}), [...${fpSec("files")}.querySelectorAll(".fp-tree-row")].map((r) => r.dataset.rel))`);
      assert.ok(DEEP.every((r) => atOnce.includes(r)), `A's tree at once: ${atOnce}`);
      await app.check(`${panel} && ${fpTreeRow("docs/deep/x.md")}?.classList.contains("active")`, "x.md still selected");
      await contentShows(app, "deep text");

      // a folded section stays folded; a link opens the closed folders above its file
      await app.ev(`${FP}.querySelector('[data-section="other"] .fp-sec-head').click()`);
      assert.equal(await app.ev(`${fpSec("other")}.checkVisibility()`), false, "Other files folded");
      await app.ev(`${fpTreeRow("docs")}.click()`);
      assert.ok(!(await rels(app)).includes("docs/deep"), "docs closed");
      await app.ev(`${fpTreeRow("b.txt")}.click()`);
      await app.ev(`filePreview.open(${VC(A)}, "docs/deep/x.md:1")`);
      await app.check(`${fpTreeRow("docs/deep/x.md")}?.classList.contains("active")`, "x.md's row from the link");

      await app.ev(`(() => { const v = ${VC(A)}; v.input.value = "Write the notes."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`); // a session without a turn is not kept
      await app.check(`!${VC(A)}.busy && ${VC(A)}.log.textContent.includes("Wrote notes.txt.")`, "A's turn");
      await app.close({ keep: true });
      const again = await launch({ scenario: CHANGES_SCENARIO, dir: app.dir, width: 1600 });
      try {
        await again.ev(`openSession({ sessionId: ${J(A)}, cwd: ${J(work)} })`, "the session to reopen");
        await again.check(`${panel} && ${fpTreeRow("docs/deep/x.md")}?.classList.contains("active")`, "x.md selected after the restart");
        await contentShows(again, "deep text");
        assert.equal(await again.ev(`${fpSec("other")}.checkVisibility()`), false, "Other files still folded");
        if (process.env.FILES_SHOT) await again.screenshot(process.env.FILES_SHOT);
      } finally {
        await again.close();
      }
    },
  },
  {
    // at the app's start the first level of every listed session's folder is read in the background: a slow folder holds
    // up neither the list of sessions nor the others, git is not asked, and a folder that is gone says so only once its
    // panel is opened
    name: "files-start",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      writeFileSync(path.join(work, "README.md"), "# changed\n");
      const folder = (name) => path.join(app.dir, name);
      for (const name of ["slow", "gone"]) {
        mkdirSync(folder(name));
        writeFileSync(path.join(folder(name), `${name}.txt`), "x\n");
      }
      const ids = {};
      for (const name of ["work", "slow", "gone"]) {
        await app.startSession(folder(name));
        ids[name] = `scripted-${name}`;
        await app.check(`!!${VC(ids[name])} && !${VC(ids[name])}.busy`, `the session in ${name}`);
        await app.ev(`(() => { const v = ${VC(ids[name])}; v.input.value = "Write the notes."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
        await app.check(`!${VC(ids[name])}.busy && ${VC(ids[name])}.log.textContent.includes("Wrote notes.txt.")`, `the turn in ${name}`);
      }
      await app.close({ keep: true });
      rmSync(folder("gone"), { recursive: true });
      const again = await launch({ scenario: CHANGES_SCENARIO, dir: app.dir, width: 1600, env: { COPILOT_RELAY_TREE_DELAY: "slow:5000" } });
      try {
        await again.check(`sessions.length === 3`, "the three sessions");
        const listedAt = Date.now();
        const open = (name) => again.ev(`openSession({ sessionId: ${J(ids[name])}, cwd: ${J(folder(name))} })`, `the session in ${name} to open`);
        await again.ev(`filePreview.host === null`);
        await open("work");
        // the rows of the moment the panel opens: read before, and without git's colours
        const atOnce = await again.ev(`(${VC(ids.work)}.setSlot({ tenant: "changes", hidden: false }), syncChangesHost(), [...${fpSec("files")}.querySelectorAll(".fp-tree-row")].map((r) => [r.dataset.rel, r.classList.contains("dirty")]))`);
        assert.deepEqual(atOnce.filter(([rel]) => !rel.startsWith(".")), [["b.txt", false], ["README.md", false]], "work's first level at once, git not asked yet");
        assert.ok(Date.now() - listedAt < 4500, "before the slow folder is read");
        await again.check(`${fpTreeRow("README.md")}?.classList.contains("dirty")`, "git's colours once the panel is open");
        await open("gone");
        await again.ev(`(${VC(ids.gone)}.setSlot({ tenant: "changes", hidden: false }), syncChangesHost(), true)`);
        await again.check(`filePreview.host === ${VC(ids.gone)} && ${fpSec("files")}.textContent.includes("Folder not found")`, "the note of the folder that is gone");
      } finally {
        await again.close();
      }
    },
  },
  {
    // a turn's end reads the tree and the list again: new rows and colours without ⟳, while the file on show, the
    // selection and the scroll positions stay
    name: "files-refresh",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      for (let i = 0; i < 80; i++) writeFileSync(path.join(work, `a${String(i).padStart(2, "0")}.txt`), "a\n");
      const long = (last) => Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n") + `\n${last}\n`;
      writeFileSync(path.join(work, "long.txt"), long("old end"));
      await gitIn(work, ["add", "-A"]);
      await gitIn(work, ["commit", "-q", "-m", "files"]);
      await app.newSession();
      await app.resize(1600, 800);
      await app.ev(`${changesBtn()}.click()`);
      await app.check(`${FP}.querySelector(".fp-loading").hidden && !!${fpTreeRow("long.txt")}`, "the tree");
      await app.ev(`${fpTreeRow("long.txt")}.click()`);
      await app.check(`${FP}.querySelector(".fp-content").textContent.includes("old end")`, "long.txt");
      const tree = fpSec("files");
      const text = `${FP}.querySelector(".fp-scroll")`;
      const at = await app.ev(`(${text}.scrollTop = 3000, ${tree}.scrollTop = 500, { text: ${text}.scrollTop, tree: ${tree}.scrollTop })`);
      assert.ok(at.text > 1000 && at.tree > 300, `both scrolled: ${JSON.stringify(at)}`);
      await frames(app);
      const stays = async (when) => {
        const now = await app.ev(`({ text: ${text}.scrollTop, tree: ${tree}.scrollTop, active: ${fpTreeRow("long.txt")}?.classList.contains("active"), loader: !${FP}.querySelector(".fp-loading").hidden })`);
        assert.ok(Math.abs(now.text - at.text) <= 2 && Math.abs(now.tree - at.tree) <= 2, `${when}: ${JSON.stringify([at, now])}`);
        assert.deepEqual([now.active, now.loader], [true, false], when);
      };

      writeFileSync(path.join(work, "notes.txt"), "hello\n"); // what the turn's edit says
      assert.equal(await app.ev(`!!${fpTreeRow("notes.txt")}`), false, "not listed before the turn");
      await app.send("Write the notes.");
      await app.idle();
      await app.check(`(() => { const r = ${fpTreeRow("notes.txt")}; return r?.classList.contains("dirty") && r.textContent.includes("●") && r.querySelector(".fp-tree-state").textContent === "?"; })()`, "notes.txt's row, coloured and marked");
      await app.check(`${fpRow("notes.txt")}?.textContent.includes("●")`, "notes.txt in Git changes");
      await frames(app);
      await stays("after the turn");

      // what is selected in a pane stays while its text is the same (⟳ reads as a turn's end does; a sent message
      // takes the focus, and the selection with it)
      const keeps = async (node, has) => {
        const text = await app.ev(`(() => { const n = ${node}; getSelection().setBaseAndExtent(n, 0, n, n.childNodes.length); return getSelection().toString(); })()`);
        assert.ok(text.includes(has), `selected: ${text.slice(0, 60)}`);
        await app.ev(`${FP}.querySelector('[data-act="refresh"]').click()`);
        await fpListed(app);
        await app.ev("new Promise((r) => setTimeout(r, 500))"); // the pane's own read has answered by now
        assert.equal(await app.ev(`getSelection().toString()`), text, `the selection with ${has}`);
      };
      await keeps(`${FP}.querySelector(".fp-content .fp-text")`, "line 3");

      writeFileSync(path.join(work, "long.txt"), long("new end"));
      await app.send("Write the notes again.");
      await app.idle();
      await app.check(`${FP}.querySelector(".fp-content").textContent.includes("new end") && ${fpTreeRow("long.txt")}.classList.contains("dirty")`, "long.txt's new text and colour");
      await frames(app);
      await stays("after the change of the file on show");

      await app.ev(`${FP}.querySelector('[data-view="diff"]').click()`);
      await app.check(`!!${FP}.querySelector(".fp-diff .dv")`, "long.txt's diff");
      await keeps(`${FP}.querySelector(".fp-diff .dv")`, "new end");
    },
  },
  {
    // editing a file: the marks of unsaved changes, the bytes a save writes, Cancel, what cannot be edited, and the
    // editor's bundle loaded only at the first Edit
    name: "files-edit",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const win = path.join(work, "win.txt");
      writeFileSync(win, "\ufeffone\r\ntwo\r\n");
      writeFileSync(path.join(work, "latin.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
      await gitIn(work, ["add", "-A"]);
      await gitIn(work, ["commit", "-q", "-m", "files"]);
      writeFileSync(path.join(work, "b.txt"), "b\nB\n"); // in Git changes from the start
      await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("win.txt")} && ${fpTreeRow("b.txt")}.classList.contains("dirty")`, "the tree with its colours");
      const loaded = `!!document.querySelector('script[src="vendor/editor.js"]')`;
      const shown = (act) => app.ev(`!${fpBtn(act)}.hidden`);

      await app.ev(`${fpTreeRow("latin.txt")}.click()`);
      await app.check(`${fpBtn("edit")}.title === "This file is not valid UTF-8." && ${fpBtn("edit")}.disabled`, "why latin.txt cannot be edited");
      assert.equal(await app.ev(loaded), false, "the editor is not loaded before the first Edit");

      await fpEdit(app, "win.txt");
      assert.equal(await app.ev(loaded), true);
      assert.deepEqual([await shown("edit"), await shown("save"), await shown("edit-refresh"), await shown("cancel")], [false, true, true, true]);
      assert.equal(await app.ev(editBarText), "");
      await fpType(app, "xy");
      await app.check(`${fpTreeRow("win.txt")}.textContent.includes("✎") && ${editBarText} === "Unsaved changes"`, "win.txt marked as unsaved");
      assert.equal(readFileSync(win, "utf8"), "\ufeffone\r\ntwo\r\n");
      if (process.env.FILES_SHOT) await app.screenshot(process.env.FILES_SHOT);
      await app.ev(`${fpBtn("save")}.click()`);
      await app.check(`!${fpTreeRow("win.txt")}.textContent.includes("✎") && ${fpTreeRow("win.txt")}.classList.contains("dirty") && !!${fpRow("win.txt")}`, "win.txt saved: no mark, orange, in Git changes");
      assert.equal(readFileSync(win, "utf8"), "\ufeffxyone\r\ntwo\r\n", "the BOM and the line ends stay");
      await app.ev("new Promise((r) => setTimeout(r, 600))"); // the watcher has reported the app's own write by now
      assert.equal(await app.ev(editBarText), "Saved.", "no bar for the app's own write");
      assert.equal(await app.ev(`${ED}.contains(document.activeElement)`), true, "the focus is in the text after Save");

      // the diff beside it, the buttons staying
      await app.ev(`${FP}.querySelector('[data-view="diff"]').click()`);
      await app.check(`${FP}.querySelector(".fp-diff")?.textContent.includes("xyone")`, "the saved change in the diff");
      assert.equal(await shown("save"), true);

      // from Git changes: the mark there, and Cancel
      await app.ev(`${fpRow("b.txt")}.click()`);
      await app.check(`!${fpBtn("edit")}.hidden && !${fpBtn("edit")}.disabled && ${FP}.querySelector(".fp-view .active").dataset.view === "diff"`, "b.txt's diff");
      await app.ev(`${fpBtn("edit")}.click()`);
      await app.check(`!!${ED}?.checkVisibility() && ${ED}.contains(document.activeElement)`, "b.txt's editor, in File view");
      await fpType(app, "q");
      await app.check(`${fpRow("b.txt")}.textContent.includes("✎") && ${fpTreeRow("b.txt")}.textContent.includes("✎")`, "the mark in both sections");
      await app.ev(`${FP}.querySelector('[data-view="diff"]').click()`);
      await frames(app);
      assert.equal(await app.ev(`${ED}.checkVisibility()`), false, "Diff by its button, also while editing");
      await app.ev(`${fpRow("b.txt")}.click()`);
      await frames(app);
      assert.equal(await app.ev(`${ED}?.checkVisibility()`), true, "the row of an edited file shows its editor");
      await app.ev(`${fpRow("win.txt")}.click()`);
      await app.check(`${FP}.querySelector(".fp-name").textContent === "win.txt" && ${FP}.querySelector(".fp-diff").textContent.includes("xyone")`, "win.txt's diff");
      await app.ev(`${fpRow("b.txt")}.click()`);
      await app.check(`${ED}?.checkVisibility()`, "b.txt's editor after another row");
      await frames(app);
      assert.deepEqual(await app.ev(`[${FP}.querySelector(".fp-name").textContent, ${FP}.querySelector(".fp-path").textContent.endsWith("b.txt"), ${edText}.startsWith("qb")]`), ["b.txt", true, true], "the head names the file in the editor");
      await answerConfirm(app, false);
      await app.ev(`${fpBtn("cancel")}.click()`);
      assert.deepEqual([await app.ev("__asked"), (await app.ev(edText)).startsWith("qb")], [["Discard your changes to b.txt?"], true], "No: still editing");
      await answerConfirm(app, true);
      await app.ev(`${fpBtn("cancel")}.click()`);
      await app.check(`!${ED} && ${FP}.querySelector(".fp-content .fp-text")?.textContent === "b\\nB" && !${fpRow("b.txt")}.textContent.includes("✎")`, "the preview again");
      assert.equal(readFileSync(path.join(work, "b.txt"), "utf8"), "b\nB\n");
      assert.deepEqual([await shown("edit"), await shown("save")], [true, false]);

      // a Markdown file as its source
      await app.ev(`${fpTreeRow("README.md")}.click()`);
      await app.check(`!!${FP}.querySelector(".fp-content .fp-md") && !${fpBtn("edit")}.disabled && !${fpBtn("md")}.hidden`, "README.md rendered");
      await app.ev(`${fpBtn("edit")}.click()`);
      await app.check(`!!${ED}`, "README.md's editor");
      assert.ok((await app.ev(edText)).startsWith("# work"));
      assert.equal(await shown("md"), false);
      await app.ev(`${fpBtn("cancel")}.click()`);
      await app.check(`!!${FP}.querySelector(".fp-content .fp-md")`, "README.md rendered again");

      // deleted on disk: asked before it is created again
      await fpEdit(app, "win.txt");
      await fpType(app, "z");
      rmSync(win);
      await app.check(`${editBarText} === "Deleted on disk|Unsaved changes"`, "the bar of a deleted file");
      await answerConfirm(app, false);
      await app.ev(`${fpBtn("save")}.click()`);
      await app.check(`__asked.length === 1 && !${fpBtn("save")}.disabled`, "the question");
      assert.deepEqual([await app.ev("__asked[0]"), existsSync(win)], ["win.txt was deleted on disk. Create it again with your text?", false]);
      await answerConfirm(app, true);
      await app.ev(`${fpBtn("save")}.click()`);
      await app.check(`${editBarText} === "Saved."`, "win.txt created again");
      assert.equal(readFileSync(win, "utf8"), "\ufeffzxyone\r\ntwo\r\n");

      // deleted, the list read again and its row in Git changes clicked, then there again: the bar still follows the disk
      await fpEdit(app, "b.txt");
      await fpType(app, "q");
      rmSync(path.join(work, "b.txt"));
      await app.check(`${editBarText} === "Deleted on disk|Unsaved changes"`, "the bar of b.txt");
      await app.ev(`${FP}.querySelector('[data-act="refresh"]').click()`);
      await fpListed(app);
      await app.ev(`${fpRow("b.txt")}.click()`);
      await app.ev("new Promise((r) => setTimeout(r, 500))"); // the pane's own read has failed by now
      assert.equal(await app.ev(editBarText), "Deleted on disk|Unsaved changes");
      writeFileSync(path.join(work, "b.txt"), "the agent's\n");
      await app.check(`${editBarText} === "Changed on disk|Refresh|Unsaved changes"`, "the bar of b.txt created again");
      assert.ok((await app.ev(edText)).startsWith("qb"), "the text is not replaced");
    },
  },
  {
    // an unsaved edit outlives another file, another session and a hidden panel: its text, its scroll position, its undo
    name: "files-edit-switch",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const long = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
      writeFileSync(path.join(work, "long.txt"), long);
      const A = await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("long.txt")}`, "the tree");
      await fpEdit(app, "long.txt");
      await fpType(app, "abc");
      const scroller = `${ED}.querySelector(".cm-scroller")`;
      await frames(app); // the typing scrolls to the cursor
      await app.ev(`${scroller}.scrollTop = 3000`);
      await frames(app);
      await frames(app);
      // what is at the top of the editor: its position in px alone would hide a wrong place in the text
      const top = () => app.ev(`(() => { const t = ${scroller}.getBoundingClientRect().top; const l = [...${ED}.querySelectorAll(".cm-line")].find((x) => x.getBoundingClientRect().bottom > t + 1); return [l.textContent, Math.round(l.getBoundingClientRect().top - t)]; })()`);
      const at = await top();
      assert.match(at[0], /^line 1[5-7]\d$/);
      const same = async (when) => {
        await frames(app);
        await frames(app);
        assert.deepEqual(await top(), at, when);
        assert.equal(await app.ev(editBarText), "Unsaved changes", when);
      };

      await app.ev(`${fpTreeRow("b.txt")}.click()`);
      await app.check(`!${ED} && ${FP}.querySelector(".fp-content").textContent.includes("b") && ${fpBtn("save")}.hidden`, "b.txt");
      assert.ok(await app.ev(`${fpTreeRow("long.txt")}.textContent.includes("✎")`), "marked while another file shows");
      await app.ev(`${fpTreeRow("long.txt")}.click()`);
      await app.check(`!!${ED}`, "long.txt's editor again");
      await same("after another file");

      await app.ev(`${FP}.querySelector('[data-view="diff"]').click()`);
      await frames(app);
      await app.ev(`${FP}.querySelector('[data-view="file"]').click()`);
      await same("after the diff");

      const B = randomUUID();
      mkdirSync(path.join(app.dir, B));
      await app.startSession(path.join(app.dir, B));
      await app.check(`!!${VC(B)} && !${VC(B)}.busy`, "the second session");
      await app.ev(`${VC(B)}.setSlot({ tenant: "changes", hidden: false })`);
      await app.check(`filePreview.host === ${VC(B)} && ${FP}.querySelector(".fp-loading").hidden && !${ED}`, "B's panel");
      await app.ev(`activate(${J(A)})`);
      await app.check(`filePreview.host === ${VC(A)} && !!${ED}`, "long.txt's editor in A again");
      await same("after another session");

      await fpHide(app);
      await fpOpen(app);
      await app.check(`!!${ED}`, "long.txt's editor after the panel was hidden");
      await same("after the panel was hidden");

      await app.ev(`${ED}.querySelector(".cm-content").focus({ preventScroll: true })`);
      await app.pressLetter("z", { ctrl: true });
      await app.check(`${editBarText} === "" && !${fpTreeRow("long.txt")}.textContent.includes("✎")`, "Ctrl+Z takes the typing back");
      assert.equal(readFileSync(path.join(work, "long.txt"), "utf8"), long);
    },
  },
  {
    // a save that leaves no change to HEAD takes the file's only row away (its session's folder is a subfolder of the
    // repository): the editor, its undo and the focus stay
    name: "files-edit-norow",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const file = path.join(work, "out.txt");
      mkdirSync(path.join(work, "sub"));
      writeFileSync(file, "aout\n");
      await gitIn(work, ["add", "-A"]);
      await gitIn(work, ["commit", "-q", "-m", "out"]);
      writeFileSync(file, "out\n");
      await app.startSession(path.join(work, "sub"));
      const S = VC("scripted-sub");
      await app.check(`!!${S} && !${S}.busy`, "the session in the subfolder");
      await app.resize(1600, 800);
      await app.ev(`${changesBtn(S)}.click()`);
      await app.check(`!!${fpRow("out.txt")}`, "out.txt in Git changes");
      await app.ev(`${fpRow("out.txt")}.click()`);
      await app.check(`!${fpBtn("edit")}.disabled && !${fpBtn("edit")}.hidden`, "out.txt to be editable");
      await app.ev(`${fpBtn("edit")}.click()`);
      await app.check(`!!${ED} && ${ED}.contains(document.activeElement)`, "the editor");
      await app.pressLetter("a");
      await app.pressLetter("s", { ctrl: true });
      await app.check(`!${fpRow("out.txt")} && ${FP}.querySelector(".fp-loading").hidden`, "the row to go");
      await app.ev("new Promise((r) => setTimeout(r, 500))"); // and what was read after it
      assert.equal(readFileSync(file, "utf8"), "aout\n");
      assert.deepEqual(await app.ev(`[${ED}?.checkVisibility(), ${ED}?.contains(document.activeElement), ${editBarText}]`), [true, true, "Saved."]);
      await app.pressLetter("b");
      assert.ok((await app.ev(edText)).startsWith("about\n"), "typing goes on");
      await app.pressLetter("z", { ctrl: true });
      await app.pressLetter("z", { ctrl: true });
      assert.ok((await app.ev(edText)).startsWith("out\n"), "with the undo from before the save");
      await app.ev(`${FP}.querySelector('[data-act="refresh"]').click()`);
      await app.check(`${FP}.querySelector(".fp-loading").hidden && ${ED}?.checkVisibility() && ${fpBtn("save")}.checkVisibility()`, "the editor after another read of the list");

      // another session and back, still without a row
      const A = await app.newSession();
      await app.check(`filePreview.host !== ${S}`, "the other session");
      await app.ev(`activate("scripted-sub")`);
      await app.check(`filePreview.host === ${S} && ${FP}.querySelector(".fp-loading").hidden && ${ED}?.checkVisibility()`, "the editor in its session again");
      await app.ev("new Promise((r) => setTimeout(r, 500))");
      const shown = `[${ED}?.checkVisibility(), ${FP}.querySelector(".fp-name").textContent, ${editBarText}]`;
      assert.deepEqual(await app.ev(shown), [true, "out.txt", "Unsaved changes"], `back from ${A}`);

      // on show through a commit, in Diff view, when its last row goes
      await app.ev(`(() => { const v = ${S}; v.input.value = "Write the notes."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await app.check(`!${S}.busy && api.changesList("scripted-sub").then((l) => l.repos.length === 1)`, "the start point to be recorded");
      writeFileSync(file, "aout\nmore\n");
      await gitIn(work, ["commit", "-q", "-am", "more"]);
      writeFileSync(path.join(work, "b.txt"), "b\nB\n");
      const reread = `${FP}.querySelector('[data-act="refresh"]').click()`;
      await app.ev(reread);
      await app.check(`!!${fpRow("b.txt")} && ${fpArrow("out.txt")}?.textContent === "▸"`, "out.txt with its commit");
      await app.ev(`${fpRow("b.txt")}.click()`);
      await app.check(`!${ED} && ${FP}.querySelector(".fp-name").textContent === "b.txt"`, "b.txt");
      await app.ev(`${fpArrow("out.txt")}.click()`);
      await app.check(`${fpCommitsOf("out.txt")}?.querySelectorAll(".fp-commit").length === 1`, "the commit");
      await app.ev(`${fpCommitsOf("out.txt")}.querySelector(".fp-commit").click()`);
      await app.check(`${FP}.querySelector(".fp-diff").checkVisibility() && ${FP}.querySelector(".fp-diff").textContent.includes("more") && !${ED}?.checkVisibility()`, "the commit's diff");
      await gitIn(work, ["reset", "-q", "--hard", "HEAD~1"]);
      await app.ev(reread);
      await app.check(`!${fpRow("out.txt")} && ${FP}.querySelector(".fp-loading").hidden`, "no row for out.txt");
      await frames(app);
      assert.deepEqual((await app.ev(shown)).slice(0, 2), [true, "out.txt"], "its editor is drawn");
    },
  },
  {
    // the ways out with unsaved changes: closing the window, quitting and reloading ask first; Cancel keeps the window and
    // the text, a running save ends before the app does, and a page that hangs or crashed keeps nobody in
    name: "files-edit-quit",
    modes: ["off"],
    inspect: true,
    scenario: CHANGES_SCENARIO,
    // a merge takes 2 s (not on Windows, which starts only a git.exe)
    env: WIN ? {} : { SHELL: "/bin/false", PATH: `${path.join(ROOT, "electron", "test", "fixtures", "git-slow-merge")}:${process.env.PATH}` },
    async run(app) {
      const work = await changesRepo(app);
      const file = path.join(work, "one.txt");
      mkdirSync(path.join(work, "sub"));
      writeFileSync(file, "1\n2\n3\n4\n5\n6\n");
      writeFileSync(path.join(work, "sub", "b.txt"), "sub\n");
      // the keys of the menu do not come from a page: its items are clicked
      const menu = (label) => app.inMain(`electron.Menu.getApplicationMenu().items.flatMap((i) => i.submenu.items).find((i) => i.label === ${J(label)} || i.role === ${J(label)}).click()`);
      const quits = (of, what) => until(async () => of.mainPid() === null, what);
      await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("one.txt")} && !!${fpTreeRow("sub")}`, "the tree");
      await fpEdit(app, "one.txt");
      await fpType(app, "x");
      const pid = app.mainPid();

      app.answerDialogs("Cancel");
      await app.inMain("electron.BrowserWindow.getAllWindows()[0].close()");
      await until(async () => app.dialogs().length === 1, "the question at the window's close");
      assert.deepEqual(app.dialogs(), [{ message: "1 file has unsaved changes.", detail: "one.txt" }]);
      await menu("quit");
      await until(async () => app.dialogs().length === 2, "the question at Quit");
      await app.ev("new Promise((r) => setTimeout(r, 500))");
      assert.deepEqual([app.dialogs().length, app.mainPid(), app.runtimes().length], [2, pid, 1], "each asked once; the window and the agents stay");
      assert.ok((await app.ev(edText)).startsWith("x1\n"), "the text stays");

      // two of one name, the second typed just now
      await app.ev(`${fpTreeRow("sub")}.click()`);
      await app.check(`!!${fpTreeRow("sub/b.txt")}`, "sub's file");
      for (const rel of ["b.txt", "sub/b.txt"]) {
        await fpEdit(app, rel);
        await fpType(app, "y");
      }
      app.answerDialogs("Cancel");
      await menu("Reload");
      await until(async () => app.dialogs().length === 1, "the question at Reload");
      assert.deepEqual(app.dialogs(), [{ message: "Reloading discards unsaved changes in 3 files.", detail: "one.txt\nwork/b.txt\nsub/b.txt" }]);
      await app.ev("new Promise((r) => setTimeout(r, 500))");
      assert.ok((await app.ev(edText)).startsWith("ysub"), "still there");

      // after a yes main has forgotten the edits, and the file can be edited again
      app.answerDialogs("Reload");
      await app.ev("(window.__before = true)");
      await menu("Reload");
      await app.check(`typeof views !== "undefined" && !window.__before && document.readyState === "complete"`, "the reloaded window");
      assert.equal(app.dialogs().length, 1);
      await menu("Reload");
      await app.ev("new Promise((r) => setTimeout(r, 500))").catch(() => {}); // the page goes meanwhile
      await app.check(`typeof views !== "undefined" && document.readyState === "complete"`, "the window reloaded again");
      assert.equal(app.dialogs().length, 1, "nothing to ask about now");
      await app.ev(`openSession({ sessionId: "scripted-work", cwd: ${J(work)} })`, "the session to reopen");
      await app.check(`${V} && !${V}.resuming`, "the reopened session");
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("one.txt")}`, "the tree again");
      await fpEdit(app, "one.txt");
      assert.ok((await app.ev(edText)).startsWith("1\n"), "the unsaved text is gone, as said");
      await fpType(app, "z");
      await app.pressLetter("s", { ctrl: true });
      await app.check(`${editBarText} === "Saved."`, "the save on a new base");
      assert.equal(readFileSync(file, "utf8"), "z1\n2\n3\n4\n5\n6\n");

      // quit during a save
      await fpType(app, "q");
      writeFileSync(file, "z1\n2\n3\n4\n5\nsix\n");
      await app.check(`${editBarText}?.startsWith("Changed on disk")`, "the bar");
      app.answerDialogs("Quit");
      await app.pressLetter("s", { ctrl: true });
      await app.check(WIN ? "true" : `${fpBtn("save")}.disabled`, "the save to run");
      await menu("quit");
      await quits(app, "the app to quit");
      if (!WIN) {
        assert.deepEqual(app.dialogs(), [{ message: "1 file has unsaved changes.", detail: "one.txt" }], "one question, a file being saved counts");
        assert.equal(readFileSync(file, "utf8"), "zq1\n2\n3\n4\n5\nsix\n", "the save ended");
      }
      await app.close({ keep: true });

      // a page that hangs; one that crashed
      let dir = app.dir;
      for (const how of ["hangs", "crashed"]) {
        const again = await launch({ scenario: CHANGES_SCENARIO, dir, width: 1600 });
        try {
          await again.startSession(work);
          await again.check(`${V} && !${V}.busy`, "the session");
          await fpOpen(again);
          await again.check(`!!${fpTreeRow("one.txt")}`, "the tree");
          await fpEdit(again, "one.txt");
          await fpType(again, "x");
          again.answerDialogs("Quit");
          if (how === "hangs") await again.ev("(setTimeout(() => { for (;;); }, 0), true)");
          else again.crash();
          await settle();
          again.detach();
          process.kill(again.mainPid(), "SIGTERM");
          await quits(again, `the app to quit when its page ${how}`);
          if (!WIN) assert.equal(again.dialogs().length, how === "hangs" ? 1 : 0, `${how}: asked only while there is a text to lose`);
        } finally {
          await again.close({ keep: how === "hangs" });
        }
      }
    },
  },
  {
    // deleting sessions: asked about the unsaved changes that only they have, also by an action card; what another session
    // edits too stays. An unsaved edit that no section lists, or whose session is gone, has a row in Other files
    name: "files-edit-delete",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      // B's folder lies in A's, so both trees have its file; main deletes only sessions whose id is a UUID
      const [A, B, C] = [HISTORY_ID, "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"];
      const folders = { [A]: path.join(app.dir, A), [B]: path.join(app.dir, A, B), [C]: path.join(app.dir, C) };
      for (const id of [A, B, C]) mkdirSync(folders[id]);
      const both = path.join(folders[B], "both.txt");
      const own = path.join(folders[A], "own.txt");
      const outside = path.join(app.dir, WIN ? "out.txt" : "<b>out.txt");
      for (const file of [both, own, outside]) writeFileSync(file, "text\n");
      const show = async (id) => {
        await app.ev(`(activate(${J(id)}), ${VC(id)}.setSlot({ tenant: "changes", hidden: false }), syncChangesHost(), true)`);
        await app.check(`filePreview.host === ${VC(id)} && ${FP}.querySelector(".fp-loading").hidden`, "the panel");
      };
      const start = async (id) => {
        await app.startSession(folders[id]);
        await app.check(`!!${VC(id)} && !${VC(id)}.busy`, "the session");
        await show(id);
      };
      const otherRow = (file) => `[...${fpSec("other")}.querySelectorAll(".fp-row")].find((r) => r.title === ${J(file)})`;
      const others = () => app.ev(`[...${fpSec("other")}.querySelectorAll(".fp-row")].map((r) => [r.title, !!r.querySelector(".fp-forget"), r.textContent.includes("✎")])`);
      const reread = async () => {
        await app.ev(`${FP}.querySelector('[data-act="refresh"]').click()`);
        await app.check(`${FP}.querySelector(".fp-loading").hidden`, "the list");
        await frames(app);
      };
      await app.resize(1600, 800);
      await start(A);
      await app.check(`!!${fpTreeRow("own.txt")}`, "the tree");
      await fpEdit(app, "own.txt");
      await fpType(app, "a");

      // a file outside: its row outlives the ✕
      await app.ev(`(filePreview.open(${VC(A)}, ${J(outside)}), true)`);
      await app.check(`!${FP}.querySelector(".fp-confirm").hidden`, "the question for the file outside");
      await app.ev(`${FP}.querySelector('.fp-confirm [data-act="allow"]').click()`);
      await app.check(`!!${otherRow(outside)} && ${FP}.querySelector(".fp-path").textContent === ${J(outside)} && !${fpBtn("edit")}.disabled && !${fpBtn("edit")}.hidden`, "the file outside");
      await app.ev(`${fpBtn("edit")}.click()`);
      await app.check(`!!${ED} && ${ED}.contains(document.activeElement)`, "its editor");
      await fpType(app, "a");
      assert.deepEqual(await others(), [[outside, true, true]]);
      await app.ev(`${otherRow(outside)}.querySelector(".fp-forget").click()`);
      await app.check(`!!${otherRow(outside)} && !${otherRow(outside)}.querySelector(".fp-forget")`, "its row without ✕");
      await app.ev(`${otherRow(outside)}.click()`);
      await app.check(`${ED}?.checkVisibility() && ${edText}.startsWith("atext")`, "its text from there");
      await app.ev(`${ED}.querySelector(".cm-content").focus()`);
      await app.pressLetter("s", { ctrl: true });
      await app.check(`!${otherRow(outside)} && ${editBarText} === "Saved." && ${FP}.querySelector(".fp-loading").hidden`, "no row once it is saved");
      await app.ev("new Promise((r) => setTimeout(r, 500))"); // and what was read after it
      await fpType(app, "b");
      await app.check(`${otherRow(outside)}?.classList.contains("active")`, "the row again, selected");

      // a file that its folder no longer has
      rmSync(own);
      await reread();
      await app.check(`!${fpTreeRow("own.txt")} && !!${otherRow(own)}`, "the deleted file's row");
      assert.deepEqual(await others(), [[own, false, true], [outside, false, true]]);
      await app.ev(`${otherRow(own)}.click()`);
      await app.check(`${ED}?.checkVisibility() && ${FP}.querySelector(".fp-name").textContent === "own.txt" && ${edText}.startsWith("atext")`, "its text");
      if (process.env.FILES_SHOT) await app.screenshot(process.env.FILES_SHOT);

      // both.txt in A, then in B too
      await app.ev(`${fpTreeRow(B)}.click()`);
      await app.check(`!!${fpTreeRow(`${B}/both.txt`)}`, "both.txt in A's tree");
      await fpEdit(app, `${B}/both.txt`);
      await fpType(app, "a");
      await start(B);
      await app.check(`!!${fpTreeRow("both.txt")}`, "B's tree");
      assert.deepEqual(await others(), [], "A's edits are not B's");
      await app.ev(`${fpTreeRow("both.txt")}.click()`);
      await app.check(`${ED}?.checkVisibility()`, "the same edit in B");
      await app.ev(`${ED}.querySelector(".cm-content").focus()`);
      await fpType(app, "b");
      const shared = await app.ev(edText);

      // the delete's own question is answered yes, the one about the files as `yes` says
      const question = `These files have unsaved changes made only in the sessions you are deleting:\nown.txt\n${path.basename(outside)}\n\nDelete and discard the changes?`;
      const answer = (yes) => app.ev(`(window.__asked = [], window.confirm = (text) => (__asked.push(text), ${yes} || !text.startsWith("These files")), true)`);
      const remove = () => app.ev(`deleteSessionFlow({ sessionId: ${J(A)}, cwd: ${J(folders[A])}, title: "t" })`);
      const unsaved = () => app.ev(`filePreview.unsavedOnlyIn([${J(A)}, ${J(B)}])`);
      const all = [own, outside, both];
      await answer(false);
      await remove();
      assert.deepEqual(await app.ev(`[__asked.length, __asked[1], views.has(${J(A)})]`), [2, question, true], "No: A stays");
      assert.deepEqual(await unsaved(), all);

      // by an action card, whose answer says why not
      await app.ev(`(() => {
        window.__done = [];
        actionCalls.answer = async () => ({ result: "go", text: "" });
        actionCalls.done = async (...a) => (window.__done.push(a), true);
      })()`);
      const KEPT = "Kept: it has unsaved file changes.";
      const own1 = `[...${VC(A)}.el.querySelectorAll(".perm.action")].at(-1)`;
      const askSelf = async (yes) => {
        await app.ev("(window.__done = [], true)");
        await answer(yes);
        await app.ev(`${VC(A)}.actionCard({ sessionId: ${J(A)}, requestId: "a-self-${yes}", op: "delete", targetSessionId: ${J(A)}, targetName: "self", self: true, callerName: "self" })`);
        await app.ev(`${own1}.querySelector(".opts button.primary").click()`);
      };
      await askSelf(false);
      await app.check(`${own1}.classList.contains("done")`, "A's own card to be done");
      assert.deepEqual(await app.ev(`[${own1}.querySelector(".opts").textContent, __done, __asked]`), [KEPT, [[A, "a-self-false", false, KEPT]], [question]], "A is not told that it is deleted");
      await app.ev("(window.__done = [], true)");
      await answer(false);
      await app.ev(`${VC(B)}.actionCard({ sessionId: ${J(B)}, requestId: "a-del", op: "delete", targetSessionId: ${J(A)}, targetName: "target", self: false, callerName: "b" })`);
      const card = `${VC(B)}.el.querySelector(".perm.action")`;
      await app.ev(`${card}.querySelector(".opts button.primary").click()`);
      await app.check(`${card}.classList.contains("done")`, "the card to be done");
      assert.deepEqual(await app.ev(`[${card}.querySelector(".opts").textContent, __done, __asked, views.has(${J(A)})]`), [KEPT, [[B, "a-del", false, KEPT]], [question], true]);
      assert.deepEqual(await unsaved(), all);

      // a delete that fails after the yes
      await app.ev("(window.__deleteOne = deleteOne, true)");
      await deleteAnswers(app, `async () => ({ refused: "busy" })`);
      await answer(true);
      await remove();
      assert.equal(await app.ev("__asked.length"), 2);
      assert.deepEqual(await unsaved(), all, "the edits of a session that was not deleted stay");
      await app.ev("(window.deleteOne = __deleteOne, true)");

      await askSelf(true);
      await app.check(`!views.has(${J(A)})`, "A to delete itself");
      assert.deepEqual(await app.ev(`[__asked, __done.map((d) => d.slice(0, 3))]`), [[question], [[A, "a-self-true", true]]], "asked once");
      assert.deepEqual(await unsaved(), [both], "only what B has too");
      assert.deepEqual([await app.ev(edText), await app.ev(`${ED}.checkVisibility()`)], [shared, true], "B's editor stays as it was");
      assert.deepEqual([readFileSync(both, "utf8"), readFileSync(outside, "utf8"), existsSync(own)], ["text\n", "atext\n", false], "nothing was written");

      // B disappears outside the app: its edit is every session's
      await start(C);
      assert.deepEqual(await others(), []);
      await app.ev(`(closeViewsNow([${J(B)}]), true)`);
      await app.check(`!views.has(${J(B)})`, "B to close");
      await app.ev(`api.deleteSession(${J(B)})`);
      await app.ev("refresh()");
      await app.check(`!!${otherRow(both)}`, "both.txt's row in C");
      assert.deepEqual(await others(), [[both, false, true]]);
      await app.ev(`${otherRow(both)}.click()`);
      await app.check(`${ED}?.checkVisibility()`, "its editor in C");
      assert.equal(await app.ev(edText), shared);

      // many files: ten are named
      await answer(false);
      await app.ev(`((was) => { filePreview.unsavedOnlyIn = () => Array.from({ length: 12 }, (_, i) => "/w/f" + i); askDiscardEdits([]); filePreview.unsavedOnlyIn = was; })(filePreview.unsavedOnlyIn)`);
      assert.deepEqual((await app.ev("__asked[0]")).split("\n").slice(9, 13), ["f8", "f9", "and 2 more", ""]);
    },
  },
  {
    // what is typed after the delete was confirmed was not named in a question: it stays, with a row in every session.
    // And a selected row of a deleted file that is there again goes on as its row in Files
    name: "files-edit-late",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    env: { COPILOT_RELAY_TREE_DELAY: "dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee:300" }, // the tree's answer comes after the list's
    async run(app) {
      const ids = ["a", "b", "c", "d"].map((c) => `${c.repeat(8)}-bbbb-4ccc-8ddd-eeeeeeeeeeee`);
      const [A, B, C, D] = ids;
      const file = (id) => path.join(app.dir, id, "sub", `${id[0]}.txt`);
      for (const id of ids) {
        mkdirSync(path.dirname(file(id)), { recursive: true });
        writeFileSync(file(id), "text\n");
        await app.startSession(path.join(app.dir, id));
        await app.check(`!!${VC(id)} && !${VC(id)}.busy`, "the session");
      }
      await app.resize(1600, 800);
      const edit = async (id) => {
        await app.ev(`(activate(${J(id)}), ${VC(id)}.setSlot({ tenant: "changes", hidden: false }), syncChangesHost(), true)`);
        await app.check(`filePreview.host === ${VC(id)} && ${FP}.querySelector(".fp-loading").hidden && !!${fpTreeRow("sub")}`, "the panel");
        await app.ev(`${fpTreeRow("sub")}.click()`);
        await app.check(`!!${fpTreeRow(`sub/${id[0]}.txt`)}`, "its file");
        await fpEdit(app, `sub/${id[0]}.txt`);
      };
      const others = () => app.ev(`[...${fpSec("other")}.querySelectorAll(".fp-row")].map((r) => r.title)`);

      // the file's folder is read again, and has it again
      await edit(D);
      await fpType(app, "x");
      rmSync(file(D));
      const reread = `${FP}.querySelector('[data-act="refresh"]').click()`;
      await app.ev(reread);
      await app.check(`!${fpTreeRow("sub/d.txt")} && ${fpSec("other")}.querySelectorAll(".fp-row").length === 1`, "the deleted file's row");
      await app.ev(`${fpSec("other")}.querySelector(".fp-row").click()`);
      await app.check(`${fpSec("other")}.querySelector(".fp-row").classList.contains("active")`, "the row, selected");
      writeFileSync(file(D), "text\n");
      await app.ev(reread);
      await app.check(`!!${fpTreeRow("sub/d.txt")} && !${fpSec("other")}.querySelector(".fp-row")`, "its row in Files");
      await app.check(`${fpTreeRow("sub/d.txt")}.classList.contains("active")`, "that row, selected");
      assert.equal(await app.ev(`${ED}?.checkVisibility()`), true);

      // the deletes wait at their gate; C's has nothing unsaved at the question
      await deleteAnswers(app, `async (id) => { await new Promise((r) => (window.__gates ??= {})[id] = r); return api.deleteSession(id); }`);
      const atGate = (id) => app.check(`!!window.__gates?.[${J(id)}]`, "the delete to run");
      await answerConfirm(app, true);
      await edit(C);
      await app.ev(`(window.__deleted = deleteSessionFlow({ sessionId: ${J(C)}, cwd: ${J(path.join(app.dir, C))}, title: "t" }), true)`);
      await atGate(C);
      await app.ev(`${ED}.querySelector(".cm-content").focus()`);
      await fpType(app, "late");
      await app.ev(`(__gates[${J(C)}](), __deleted.then(() => true))`);
      assert.equal(await app.ev("__asked.length"), 1);

      // A (with a.txt unsaved) and its sub-session B one after the other, B's file changed meanwhile
      await app.ev(`setLinks({ links: [
        { key: "cli:${A}", parent: null, name: "a", createdAt: 1 },
        { key: "cli:${B}", parent: "cli:${A}", name: "b", createdAt: 2 },
      ] })`);
      await edit(A);
      await fpType(app, "x");
      await edit(B);
      await answerConfirm(app, true);
      await app.ev(`(window.__deleted = deleteChosen(sessionById(${J(A)}), tree, new Set([${J(B)}])), true)`);
      await atGate(A);
      await app.ev(`${ED}.querySelector(".cm-content").focus()`);
      await fpType(app, "late");
      await app.ev(`(__gates[${J(A)}](), true)`);
      await atGate(B);
      await app.ev(`(__gates[${J(B)}](), __deleted.then(() => true))`);
      assert.deepEqual(await app.ev(`[__asked.length, __asked[0].includes("\\na.txt\\n"), [...views.keys()]]`), [1, true, [D]]);
      await app.ev(`(activate(${J(D)}), true)`);
      await app.check(`filePreview.host === ${VC(D)} && ${FP}.querySelector(".fp-loading").hidden`, "D's panel");
      assert.deepEqual(await others(), [file(C), file(B)], "the late changes have a row, a.txt's are gone");
      await app.ev(`${fpSec("other")}.querySelector(".fp-row").click()`);
      await app.check(`${ED}?.checkVisibility() && ${edText}.startsWith("latetext")`, "the text");
    },
  },
  {
    // a reload waits for the sub-sessions to stop: what is typed meanwhile was not named in the question, so it asks again
    name: "files-edit-reload-late",
    modes: ["off"],
    scenario: FALLBACK_SCENARIO,
    settings: { relay: true },
    broker: true,
    inspect: true,
    async run(app) {
      if (WIN) return; // the runtime is held with a signal
      const { parent, child } = await fallbackChild(app);
      writeFileSync(path.join(app.dir, parent, "f.txt"), "text\n");
      await app.ev(`(activate(${J(parent)}), ${VC(parent)}.setSlot({ tenant: "changes", hidden: false }), syncChangesHost(), true)`);
      await app.resize(1600, 800);
      await app.check(`filePreview.host === ${VC(parent)} && !!${fpTreeRow("f.txt")}`, "the tree");
      await fpEdit(app, "f.txt");
      const reload = `electron.Menu.getApplicationMenu().items.flatMap((i) => i.submenu.items).find((i) => i.label === "Reload").click()`;
      const held = app.runtimes(); // they answer no close: main waits its 4 s
      for (const pid of held) process.kill(pid, "SIGSTOP");
      try {
        app.answerDialogs("Reload");
        await app.inMain(reload);
        await until(async () => app.dialogs().length === 1, "the question");
        app.answerDialogs("Cancel");
        await fpType(app, "x");
        await until(async () => app.dialogs().length === 1, "the second question");
      } finally {
        for (const pid of held) {
          try {
            process.kill(pid, "SIGCONT");
          } catch {} // main has stopped it
        }
      }
      assert.deepEqual(app.dialogs(), [{ message: "Reloading discards unsaved changes in 1 file.", detail: "f.txt" }]);
      await settle();
      assert.ok((await app.ev(edText)).startsWith("xtext"), "Cancel keeps the window and the text");
      await app.check(`${VC(child)}.dead && !${VC(parent)}.dead`, "the stopped sub-session to say so");
    },
  },
  {
    // the way into the editor: a bundle that does not load says so and is tried again, Edit keeps the place of the
    // preview, and a link with a line or a hit of the text search goes to its line in a file being edited
    name: "files-edit-open",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      writeFileSync(path.join(work, "long.txt"), Array.from({ length: 400 }, (_, i) => (i === 319 ? "the needle" : `line ${i + 1}`)).join("\n") + "\n");
      await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("long.txt")}`, "the tree");
      await app.ev(`${fpTreeRow("long.txt")}.click()`);
      const preview = `${FP}.querySelector(".fp-content .fp-scroll")`;
      await app.check(`!!${preview} && !${fpBtn("edit")}.disabled`, "long.txt");
      await app.ev(`${preview}.scrollTop = 199 * 18`);

      await app.ev(`(document.head.append = (script) => { delete document.head.append; script.src = "vendor/missing.js"; document.head.append(script); }, true)`);
      await app.ev(`${fpBtn("edit")}.click()`);
      await app.check(`!${FP}.querySelector(".fp-error").hidden && !${fpBtn("edit")}.disabled`, "the error");
      assert.deepEqual(await app.ev(`[${FP}.querySelector(".fp-error").textContent, !!${preview}, !!document.querySelector('script[src^="vendor/"]')]`), ["The editor could not be loaded.", true, false]);
      await app.ev(`${fpBtn("edit")}.click()`);
      await app.check(`!!${ED} && ${ED}.contains(document.activeElement) && ${FP}.querySelector(".fp-error").hidden`, "the editor at the second try");

      const scroller = `${ED}.querySelector(".cm-scroller")`;
      const first = `(() => { const t = ${scroller}.getBoundingClientRect().top; return [...${ED}.querySelectorAll(".cm-line")].find((x) => x.getBoundingClientRect().bottom > t + 2)?.textContent; })()`;
      await app.check(`${first} === "line 200"`, "the preview's first line first in the editor");
      await app.pressLetter("x");
      assert.ok((await app.ev(edText)).includes("\nxline 200\n"), "the cursor is there too");

      // the cursor's line is on screen
      const at = (text) => `(() => { const l = ${ED}?.querySelector(".cm-activeLine"), s = ${scroller}?.getBoundingClientRect(), r = l?.getBoundingClientRect(); return l?.textContent === ${J(text)} && r.top >= s.top && r.bottom <= s.bottom; })()`;
      await app.ev(`filePreview.open(${V}, "long.txt:50")`);
      await app.check(at("line 50"), "line 50 from a link");
      await app.ev(`${fpTreeRow("b.txt")}.click()`);
      await app.check(`!${ED}`, "b.txt");
      await app.ev(`(() => { const f = ${FP}.querySelector(".fp-filter"); f.value = "needle"; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.check(`!!${FP}.querySelector(".fp-hits .content-hit")`, "the hit");
      await app.ev(`${FP}.querySelector(".fp-hits .content-hit").click()`);
      await app.check(at("the needle"), "the hit's line");
      await app.ev(`filePreview.open(${V}, "long.txt:390")`);
      await app.check(at("line 390"), "line 390 from a link");
      await app.ev(`${FP}.querySelector(".fp-hits .content-title").click()`);
      await app.check(at("the needle"), "the first hit, by the file's name");
    },
  },
  {
    // the disk changes during an edit: a bar over unsaved changes and a merge at the save, whose undo leads to another
    // merge and not over the disk's line; without unsaved changes the new text at the same place
    name: "files-edit-disk",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const file = path.join(work, "long.txt");
      const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`);
      const textOf = (over = {}) => lines.map((l, i) => over[i + 1] ?? l).join("\n") + "\n";
      writeFileSync(file, textOf());
      await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("long.txt")}`, "the tree");
      await fpEdit(app, "long.txt");
      const undo = async () => app.pressLetter("z", { ctrl: true });

      await fpType(app, "my");
      writeFileSync(file, textOf({ 5: "line 5 of the disk" }));
      await app.check(`${editBarText} === "Changed on disk|Refresh|Unsaved changes"`, "the bar");
      if (process.env.FILES_SHOT) await app.screenshot(process.env.FILES_SHOT);
      assert.ok((await app.ev(edText)).startsWith("myline 1\nline 2\nline 3\nline 4\nline 5\n"), "the text is not replaced");
      await app.ev(`${fpBtn("save")}.click()`);
      await app.check(`${editBarText} === "Merged with changes on disk."`, "the merge");
      const merged = textOf({ 1: "myline 1", 5: "line 5 of the disk" });
      assert.equal(readFileSync(file, "utf8"), merged);
      assert.ok((await app.ev(edText)).startsWith("myline 1\nline 2\nline 3\nline 4\nline 5 of the disk\n"));
      await app.ev("new Promise((r) => setTimeout(r, 600))");
      assert.equal(await app.ev(editBarText), "Merged with changes on disk.", "no bar for the app's own write");

      await undo();
      await app.check(`${edText}.startsWith("myline 1\\nline 2\\nline 3\\nline 4\\nline 5\\n")`, "the merge undone");
      await app.check(`${editBarText}?.startsWith("Changed on disk")`, "the bar: the disk is not what this text stands on");
      await app.pressLetter("s", { ctrl: true });
      await app.check(`${edText}.includes("line 5 of the disk") && !${fpBtn("save")}.disabled`, "the disk's line again");
      assert.equal(readFileSync(file, "utf8"), merged);

      // Refresh in the bar: merged, not written
      await fpType(app, "x");
      const other = textOf({ 1: "myline 1", 5: "line 5 of the disk", 9: "nine" });
      writeFileSync(file, other);
      await app.check(`${editBarText}?.startsWith("Changed on disk")`, "the bar again");
      await app.click("#file-preview .fp-edit-bar button");
      await app.check(`${editBarText} === "Merged with changes on disk." && ${edText}.includes("\\nnine\\n")`, "the disk's line in the text");
      assert.equal(readFileSync(file, "utf8"), other);

      // an overlap writes nothing
      await app.ev(`${fpBtn("save")}.click()`);
      await app.check(`${editBarText} === "Saved."`, "saved");
      await fpType(app, "k");
      const theirs = readFileSync(file, "utf8").replace(/^.*\n/, "theirs\n");
      writeFileSync(file, theirs);
      await app.ev(`${fpBtn("save")}.click()`);
      await app.check(`${conflictsText} === "1 conflict left"`, "the conflict");
      assert.equal(readFileSync(file, "utf8"), theirs);
      await answerConfirm(app, true);
      await app.ev(`${fpBtn("cancel")}.click()`);
      await app.check(`!${ED} && ${FP}.querySelector(".fp-content").textContent.includes("theirs")`, "the disk's text in the preview");

      // nothing typed: the new text, at the same place
      await app.ev(`${fpBtn("edit")}.click()`);
      await app.check(`!!${ED}`, "the editor");
      const scroller = `${ED}.querySelector(".cm-scroller")`;
      await frames(app); // Edit scrolls to the preview's line
      await app.ev(`${scroller}.scrollTop = 2000`);
      await frames(app);
      const first = `(() => { const t = ${scroller}.getBoundingClientRect().top; return [...${ED}.querySelectorAll(".cm-line")].find((x) => x.getBoundingClientRect().bottom > t + 1).textContent; })()`;
      const at = await app.ev(first);
      writeFileSync(file, theirs.replace("line 120\n", "line 120 changed\n"));
      await app.check(`${edText}.includes("line 120 changed")`, "the new text");
      await frames(app);
      assert.deepEqual([await app.ev(first), await app.ev(editBarText)], [at, ""]);
    },
  },
  {
    // three overlapping changes: one of each choice, by the mouse and by the keyboard, the count and ‹ ›, a choice undone;
    // nothing is saved before the last one, and everything is still there after another file
    name: "files-conflict",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const file = path.join(work, "long.txt");
      const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`);
      const textOf = (over = {}) => lines.map((l, i) => (i + 1 in over ? over[i + 1] : l)).filter((l) => l !== null).join("\n") + "\n"; // null: deleted
      writeFileSync(file, textOf());
      await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("long.txt")}`, "the tree");
      await fpEdit(app, "long.txt");
      const scroller = `${ED}.querySelector(".cm-scroller")`;
      for (const n of [5, 120, 250]) {
        await frames(app);
        await app.ev(`${scroller}.scrollTop = ${Math.max(0, (n - 10) * 18)}`);
        await frames(app);
        const index = await app.ev(`[...${ED}.querySelectorAll(".cm-line")].findIndex((l) => l.textContent === "line ${n}") + 1`);
        await fpClickLine(app, index);
        await fpType(app, "my");
      }
      const theirs = textOf({ 5: "<b>five</b>\nand more", 120: null, 250: "disk 250" });
      writeFileSync(file, theirs);
      await app.ev(`${FP}.querySelector('[data-view="diff"]').click()`);
      await app.ev(`${fpBtn("save")}.click()`);
      await app.check(`${conflictsText} === "3 conflicts left" && ${ED}.checkVisibility()`, "the count, and the text in place of the diff");
      const disabled = () => app.ev(`[...${FP}.querySelectorAll('[data-act="save"], [data-act="edit-refresh"], [data-act="cancel"]')].map((b) => b.disabled)`);
      assert.deepEqual(await disabled(), [true, true, false, true], "Save, Refresh, Cancel, the bar's Refresh");
      await frames(app);
      await frames(app);
      assert.deepEqual(await fpConflict(app, "Conflict 1 of 3"), { sides: ["on disk:<b>five</b>\nand more"], under: "myline 5", marked: true, inView: true });
      if (process.env.FILES_SHOT) await app.screenshot(process.env.FILES_SHOT);
      await app.pressLetter("s", { ctrl: true });
      await frames(app);
      assert.deepEqual([await app.ev(conflictsText), readFileSync(file, "utf8")], ["3 conflicts left", theirs], "Ctrl+S saves nothing");

      const inText = `document.activeElement === ${ED}.querySelector(".cm-content")`;
      await app.click('#file-preview [data-act="conflict-next"]');
      await frames(app);
      await frames(app);
      assert.deepEqual(await fpConflict(app, "Conflict 2 of 3"), { sides: ["on disk:deleted"], under: "myline 120", marked: true, inView: true });
      await app.click('#file-preview [data-act="conflict-prev"]');
      await frames(app);
      await frames(app);
      assert.equal((await fpConflict(app, "Conflict 1 of 3")).inView, true);
      await app.click(fpChoice("Conflict 1 of 3", "Mine"));
      await app.check(`${conflictsText} === "2 conflicts left" && ${inText}`, "Mine, the focus in the text");

      // by the keyboard: › leads to the buttons
      await app.ev(`${fpBtn("conflict-next")}.focus()`);
      await app.pressEnter();
      await app.check(`document.activeElement.getAttribute("aria-label") === "Mine, conflict 1 of 2"`, "the focus on the block's first button");
      await frames(app);
      assert.equal((await fpConflict(app, "Conflict 1 of 2")).under, "myline 120");
      await app.pressTab();
      await app.pressEnter();
      await app.check(`${conflictsText} === "1 conflict left" && ${inText} && !${edText}.includes("line 120")`, "Disk: my line is gone");
      await app.pressLetter("z", { ctrl: true });
      await app.check(`${conflictsText} === "2 conflicts left" && ${edText}.includes("myline 120")`, "Ctrl+Z opens the conflict again");
      assert.equal(await app.ev(`${fpBtn("save")}.disabled`), true);

      // another file, and a change on disk meanwhile
      await app.ev(`${fpTreeRow("b.txt")}.click()`);
      await app.check(`!${ED}`, "b.txt");
      assert.equal(await app.ev(`${fpBtn("conflict-next")}.checkVisibility()`), false);
      writeFileSync(file, `${theirs}newer\n`);
      await app.ev(`${fpTreeRow("long.txt")}.click()`);
      await app.check(`!!${ED} && ${editBarText} === "Changed on disk|Refresh|Unsaved changes" && ${conflictsText} === "2 conflicts left"`, "the conflicts after another file, with the bar");
      assert.deepEqual(await disabled(), [true, true, false, true]);
      await frames(app);
      await frames(app);
      await app.click(fpChoice("Conflict 1 of 2", "Disk"));
      await app.check(`${conflictsText} === "1 conflict left"`, "Disk by the mouse");
      await app.click('#file-preview [data-act="conflict-next"]');
      await frames(app);
      await frames(app);
      await app.click(fpChoice("Conflict 1 of 1", "Both"));
      await app.check(`${conflictsText} === "" && !${ED}.querySelector(".cm-conflict, .cm-conflict-mine") && !${fpBtn("save")}.disabled && !${fpBtn("conflict-next")}.checkVisibility()`, "none left");
      assert.equal(readFileSync(file, "utf8"), `${theirs}newer\n`, "nothing was written");
      await app.pressLetter("s", { ctrl: true });
      await app.check(`${editBarText} === "Merged with changes on disk."`, "saved, with the newer change");
      assert.equal(readFileSync(file, "utf8"), `${textOf({ 5: "myline 5", 120: null, 250: "myline 250\ndisk 250" })}newer\n`);

      // the user is at another file when the answer comes: the conflict is in view at the next showing
      await fpType(app, "q");
      writeFileSync(file, readFileSync(file, "utf8").replace("myline 250", "again 250"));
      await app.ev(`${scroller}.scrollTop = 0`);
      await frames(app);
      await app.ev(`(${fpBtn("save")}.click(), ${fpTreeRow("b.txt")}.click())`);
      await app.check(`!${ED} && ${fpTreeRow("long.txt")}.textContent.includes("✎")`, "b.txt");
      await app.ev("new Promise((r) => setTimeout(r, 300))");
      await app.ev(`${fpTreeRow("long.txt")}.click()`);
      await app.check(`!!${ED} && ${conflictsText} === "1 conflict left"`, "the conflict of a save that was left");
      await frames(app);
      await frames(app);
      assert.deepEqual(await fpConflict(app, "Conflict 1 of 1"), { sides: ["on disk:again 250"], under: "qmyline 250", marked: true, inView: true });
    },
  },
  {
    // the blocks' buttons by a hasty hand: a double click answers one conflict, a held key answers one and types nothing,
    // and the editor's undo and search work from them
    name: "files-conflict-keys",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const file = path.join(work, "end.txt");
      const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
      writeFileSync(file, lines.join("\n") + "\n");
      await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("end.txt")}`, "the tree");
      await fpEdit(app, "end.txt");
      const scroller = `${ED}.querySelector(".cm-scroller")`;
      const toEnd = async () => {
        await app.ev(`${scroller}.scrollTop = 1e6`);
        await frames(app);
        await app.ev(`${scroller}.scrollTop = 1e6`);
        await frames(app);
      };
      await toEnd();
      for (const n of [50, 54, 58]) {
        await fpClickLine(app, await app.ev(`[...${ED}.querySelectorAll(".cm-line")].findIndex((l) => l.textContent === "line ${n}") + 1`));
        await fpType(app, "my");
      }
      // the last block is higher than the one before it by the four lines between them: at the end of the text, its going
      // brings the other's buttons to the same place
      const disk = (n) => Array.from({ length: n === 58 ? 5 : 1 }, (_, i) => `disk ${n}.${i}`).join("\n");
      writeFileSync(file, lines.map((l, i) => ([50, 54, 58].includes(i + 1) ? disk(i + 1) : l)).join("\n") + "\n");
      await app.ev(`${fpBtn("save")}.click()`);
      await app.check(`${conflictsText} === "3 conflicts left"`, "the conflicts");
      await toEnd();
      await app.doubleClick(fpChoice("Conflict 3 of 3", "Mine"));
      assert.equal(await app.ev(conflictsText), "2 conflicts left", "a double click answers one");

      const text = () => app.ev(edText);
      const before = await text();
      const inText = `document.activeElement === ${ED}.querySelector(".cm-content")`;
      const toButtons = async () => {
        await app.ev(`${fpBtn("conflict-next")}.focus()`);
        await app.pressEnter();
        await app.check(`!!document.activeElement.closest(".cm-conflict")`, "the focus on a block's button");
      };
      // › itself held: to the buttons, and no answer
      await app.ev(`${fpBtn("conflict-next")}.focus()`);
      await app.holdKey("Enter");
      assert.deepEqual([await app.ev(conflictsText), await text()], ["2 conflicts left", before], "› held answers nothing");
      for (const key of ["Enter", " "]) {
        await toButtons();
        await app.holdKey(key);
        await app.check(`${conflictsText} === "1 conflict left" && ${inText}`, `${JSON.stringify(key)} held: one answer`);
        assert.equal(await text(), before, "and nothing typed");
        await app.pressLetter("z", { ctrl: true });
        await app.check(`${conflictsText} === "2 conflicts left"`, "the answer undone");
      }

      // the editor's keys from a button
      await toButtons();
      await app.pressLetter("f", { ctrl: true });
      await app.check(`${ED}.querySelector(".cm-search")?.contains(document.activeElement)`, "Ctrl+F from a button");
      await app.pressEscape();
      await toButtons();
      await app.pressLetter("z", { ctrl: true });
      await app.check(`${conflictsText} === "3 conflicts left" && ${inText}`, "Ctrl+Z from a button, the focus in the text");
      await toButtons();
      await app.pressLetter("z", { ctrl: true, shift: true });
      await app.check(`${conflictsText} === "2 conflicts left" && ${inText}`, "redo from a button");
      assert.equal(await text(), before);
    },
  },
  {
    // the merge itself fails: the whole file is asked for, with the difference, and each answer is one undo step
    name: "files-conflict-nogit",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    // no login shell, whose PATH would come first. Windows starts only a git.exe: there the text has more marker
    // characters than a merge takes
    env: WIN ? {} : { SHELL: "/bin/false", PATH: `${path.join(ROOT, "electron", "test", "fixtures", "git-no-merge")}:${process.env.PATH}` },
    async run(app) {
      const work = await changesRepo(app);
      const file = path.join(work, "f.txt");
      const tail = `two\n${WIN ? `${"=".repeat(1001)}\n` : ""}`;
      writeFileSync(file, `one\n${tail}`);
      await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("f.txt")}`, "the tree");
      await fpEdit(app, "f.txt");
      await fpType(app, "my");
      const theirs = `<i>disk</i>\n${tail}`;
      writeFileSync(file, theirs);
      const asked = () => app.check(`/^Not merged: .+\\|Keep mine\\|Take disk$/s.test(${editBarText}) && !!${FP}.querySelector(".fp-whole")`, "the question");
      await app.ev(`${fpBtn("save")}.click()`);
      await asked();
      if (!WIN) assert.match(await app.ev(editBarText), /merge-file is broken here/);
      if (process.env.FILES_SHOT) await app.screenshot(process.env.FILES_SHOT);
      assert.deepEqual(await app.ev(`[...${FP}.querySelectorAll(".fp-whole .dv-line")].slice(1, 4).map((l) => l.querySelector(".dv-sign").textContent + l.querySelector(".dv-text").textContent)`), ["-myone", "+<i>disk</i>", " two"]);
      assert.equal(await app.ev(`${FP}.querySelector(".fp-whole").getBoundingClientRect().bottom <= ${ED}.getBoundingClientRect().top + 1`), true, "above the editor");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-whole-legend").textContent`), "- mine, + on disk");
      assert.deepEqual(await app.ev(`[${fpBtn("save")}.disabled, ${fpBtn("edit-refresh")}.disabled, ${fpBtn("cancel")}.disabled]`), [true, true, false]);
      await fpType(app, "x");
      await app.pressLetter("z", { ctrl: true });
      await app.pressLetter("s", { ctrl: true });
      assert.ok((await app.ev(edText)).startsWith("myone\n"), "locked");
      await app.ev(`${fpTreeRow("b.txt")}.click()`);
      await app.check(`!${ED} && !${FP}.querySelector(".fp-whole")`, "b.txt");
      assert.ok(await app.ev(`${fpTreeRow("f.txt")}.textContent.includes("✎")`));
      await app.ev(`${fpTreeRow("f.txt")}.click()`);
      await asked();

      await app.click('#file-preview [data-act="take-disk"]');
      await app.check(`!${FP}.querySelector(".fp-whole") && ${edText}.startsWith("<i>disk</i>\\n") && ${editBarText} === "" && ${ED}.contains(document.activeElement)`, "Take disk");
      await app.pressLetter("z", { ctrl: true });
      await app.check(`${edText}.startsWith("myone\\n") && ${editBarText} === "Changed on disk|Refresh|Unsaved changes"`, "Ctrl+Z: my text, on the older base");
      await app.click("#file-preview .fp-edit-bar button");
      await asked();
      await app.click('#file-preview [data-act="keep-mine"]');
      await app.check(`!${FP}.querySelector(".fp-whole") && ${editBarText} === "Unsaved changes" && !${fpBtn("save")}.disabled`, "Keep mine");
      assert.equal(readFileSync(file, "utf8"), theirs, "nothing is written before Save");
      await app.pressLetter("s", { ctrl: true });
      await app.check(`${editBarText} === "Saved."`, "saved");
      assert.equal(readFileSync(file, "utf8"), `myone\n${tail}`);

      // a difference that is cut says so; Enter held on an answer types nothing
      const legend = `${FP}.querySelector(".fp-whole-legend").textContent`;
      const big = (side) => Array.from({ length: 10500 }, (_, i) => `${side} ${i}`).join("\n") + "\n" + tail;
      const bigFile = path.join(work, "big.txt");
      writeFileSync(bigFile, big("one"));
      await app.ev(`${FP}.querySelector('[data-act="refresh"]').click()`);
      await app.check(`!!${fpTreeRow("big.txt")}`, "big.txt");
      await fpEdit(app, "big.txt");
      await fpType(app, "my");
      writeFileSync(bigFile, big("two"));
      await app.ev(`${fpBtn("save")}.click()`);
      await asked();
      assert.equal(await app.ev(legend), "- mine, + on disk; only the first 20,000 lines are shown");
      await app.ev(`${FP}.querySelector('[data-act="keep-mine"]').focus()`);
      await app.holdKey("Enter");
      await app.check(`!${FP}.querySelector(".fp-whole")`, "Keep mine by a held Enter");
      assert.ok((await app.ev(edText)).startsWith("myone 0\none 1\n"));
    },
  },
  {
    // the editor gets its own keys, by real presses, and the chat none of them; the text size scales it once
    name: "files-edit-keys",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const file = path.join(work, "keys.txt");
      writeFileSync(file, Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
      await app.newSession();
      await app.resize(1600, 800);
      await fpOpen(app);
      await app.check(`!!${fpTreeRow("keys.txt")}`, "the tree");
      await fpEdit(app, "keys.txt");
      await app.ev(`(() => { window.__seen = []; document.addEventListener("keydown", (e) => __seen.push(e.key)); })()`);

      await app.pressEscape();
      await frames(app);
      assert.deepEqual(await app.ev(`[!!${ED}, ${FP}.hidden, ${ED}.contains(document.activeElement)]`), [true, false, true], "Esc leaves the editor and the panel as they are");
      await app.pressLetter("a");
      assert.ok((await app.ev(edText)).startsWith("aline 1\n"));
      assert.equal(await app.ev(`${V}.input.value`), "", "the letter is not in the message box");

      const search = `${ED}.querySelector(".cm-search")`;
      const own = `${FP}.querySelector(".find-bar")`;
      await app.pressLetter("f", { ctrl: true });
      await app.check(`!!${search} && ${search}.contains(document.activeElement)`, "the editor's search");
      assert.equal(await app.ev(`${own}.hidden`), true, "not the panel's find bar");
      await app.pressEscape();
      await app.check(`!${search} && ${ED}.contains(document.activeElement) && !${FP}.hidden`, "Esc closes the editor's search only");
      await app.ev(`${fpBtn("max")}.focus()`);
      await app.pressLetter("f", { ctrl: true });
      await app.check(`!!${search} && ${own}.hidden`, "the editor's search from the panel's head");
      await app.pressEscape();

      await app.pressLetter("s", { ctrl: true });
      await app.check(`${editBarText} === "Saved."`, "Ctrl+S in the editor");
      assert.ok(readFileSync(file, "utf8").startsWith("aline 1\n"));
      await app.pressLetter("b");
      await app.ev(`${fpTreeRow("keys.txt")}.closest(".fp-items").querySelector('[tabindex="0"]').focus()`);
      await app.pressLetter("s", { ctrl: true });
      await app.check(`${editBarText} === "Saved."`, "Ctrl+S in the list");
      assert.ok(readFileSync(file, "utf8").includes("b"));

      // the text size
      const height = () => app.ev(`${ED}.querySelectorAll(".cm-line")[3].getBoundingClientRect().height`);
      const before = await height();
      await app.ev(`${ED}.querySelector(".cm-content").focus()`);
      for (let i = 0; i < 5; i++) await sizeGesture(app, "in");
      await frames(app);
      assert.equal(await app.ev(`${fpBtn("scale")}.textContent`), "150 %");
      assert.ok(Math.abs((await height()) / before - 1.5) < 0.05, `scaled once: ${before} -> ${await height()}`);
      if (process.env.FILES_SHOT) await app.screenshot(process.env.FILES_SHOT);
      await fpClickLine(app, 15);
      await app.pressLetter("k");
      assert.equal((await app.ev(edText)).split("\n")[14], "kline 15", "a click puts the cursor on its line");
      // but the Ctrl and the + of the text size
      assert.deepEqual(await app.ev(`__seen.filter((k) => k !== "Control" && k !== "+")`), [], "no key of the editor reaches the page");
    },
  },
  {
    // the list follows the disk by itself, without ⟳: an edit and a commit from outside, in place (no loader, the scroll
    // position, the selection and an unsaved edit stay); nothing is drawn while nothing changes, and a hidden panel
    // asks nothing
    name: "changes-auto",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      writeFileSync(path.join(work, "b.txt"), "b\nsecond\nthird\n");
      await gitIn(work, ["commit", "-q", "-am", "lines"]);
      await notesWritten(app, work);
      await app.resize(1600, 800);
      await fpOpen(app);
      const soon = (expr, what) => until(() => app.ev(expr), what, 10_000);
      const wait = (ms) => app.ev(`new Promise((r) => setTimeout(r, ${ms}))`);
      const polls = () => app.ev("filePreview.pollCount");
      await soon(`!!${fpTreeRow("README.md")}`, "the tree");
      await app.ev(`(() => { const l = ${FP}.querySelector(".fp-loading"); window.__loader = 0; new MutationObserver(() => { if (!l.hidden) __loader++; }).observe(l, { attributes: true }); })()`);

      writeFileSync(path.join(work, "README.md"), "# work\nmore\n");
      await soon(`!!${fpRow("README.md")} && ${fpTreeRow("README.md")}.classList.contains("dirty")`, "README.md in Git changes, and its colour in Files");
      assert.equal(await app.ev("__loader"), 0, "no loader");

      await gitIn(work, ["commit", "-q", "-am", "from outside"]);
      await soon(`${fpRow("README.md")}?.textContent.includes("✓") && ${fpArrow("README.md")}.textContent === "▸"`, "README.md committed, with its arrow");

      // an unfolded file's commits stay drawn while the list is read again
      await app.ev(`${fpArrow("README.md")}.click()`);
      await soon(`!!${fpCommitsOf("README.md")}?.querySelector(".fp-commit")`, "its commit");
      await app.ev(`(() => { window.__reading = 0; window.__watch = new MutationObserver(() => { if (${fpSec("git")}.textContent.includes("Reading…")) __reading++; }); __watch.observe(${fpSec("git")}, { subtree: true, childList: true, characterData: true }); })()`);
      writeFileSync(path.join(work, "c.txt"), "x\n");
      await soon(`!!${fpRow("c.txt")}`, "a file beside the unfolded one");
      await wait(500); // its commits are read again
      assert.deepEqual(await app.ev(`[__reading, !!${fpCommitsOf("README.md")}?.querySelector(".fp-commit")]`), [0, true], "no Reading…");
      await app.ev(`(__watch.disconnect(), ${fpArrow("README.md")}.click())`);

      // the keyboard focus of a search hit stays on its file when another one appears above it
      const filter = (text) => app.ev(`(() => { const i = ${FP}.querySelector(".fp-filter"); i.value = ${J(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      const titles = `[...${FP}.querySelectorAll(".content-title .name")].map((e) => e.textContent)`;
      const focusedHit = `document.activeElement.closest(".content-session")?.querySelector(".name").textContent`;
      await filter("more");
      await soon(`!!${FP}.querySelector(".content-hit")`, "the hits");
      await app.ev(`${FP}.querySelector(".content-hit").focus()`);
      assert.equal(await app.ev(focusedHit), "README.md");
      writeFileSync(path.join(work, "A-more.txt"), "more\n");
      await soon(`${titles}.join() === "A-more.txt,README.md"`, "a hit above");
      assert.deepEqual(await app.ev(`[${focusedHit}, document.activeElement.className]`), ["README.md", "content-hit"]);
      await filter("");

      // a press that a redraw comes into: the click still lands, then the list is drawn
      await soon(`!!${fpRow("README.md")}`, "the list without the filter");
      const [x, y] = await app.ev(`(() => { const r = ${fpRow("README.md")}.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
      await app.mouse("mousePressed", x, y);
      const beforePress = await polls();
      writeFileSync(path.join(work, "A-pressed.txt"), "x\n");
      // the second check from here comes after the read that the first difference started
      await until(async () => (await polls()) >= beforePress + 2, "the list to be read during the press", 10_000);
      assert.equal(await app.ev(`!!${fpRow("A-pressed.txt")}`), false, "no redraw while pressed");
      await app.mouse("mouseReleased", x, y);
      await until(() => app.ev(`!!${fpRow("A-pressed.txt")}`), "the new row after the click", 1000);
      assert.equal(await app.ev(`${fpRow("README.md")}.classList.contains("active")`), true, "the click landed");

      for (let i = 10; i < 70; i++) writeFileSync(path.join(work, `f${i}.txt`), "x\n");
      await soon(`!!${fpRow("f69.txt")}`, "60 more files");
      await app.ev(`${fpRow("README.md")}.click()`);
      await app.check(`${fpRow("README.md")}.classList.contains("active")`, "README.md selected");
      await scrollTo(app, fpSec("git"), 200);
      writeFileSync(path.join(work, "g.txt"), "x\n");
      await soon(`!!${fpRow("g.txt")}`, "one more file");
      await frames(app);
      assert.deepEqual(await app.ev(`[${fpSec("git")}.scrollTop, ${fpRow("README.md")}.classList.contains("active")]`), [200, true], "the scroll position and the selection stay");

      await fpEdit(app, "b.txt");
      await fpClickLine(app, 2);
      await fpType(app, "q");
      const editing = () => app.ev(`[${edText}, getSelection().anchorNode?.parentElement?.closest(".cm-line")?.textContent, ${ED}.contains(document.activeElement), ${editBarText}]`);
      const before = await editing();
      assert.deepEqual(before.slice(1), ["qsecond", true, "Unsaved changes"]);
      writeFileSync(path.join(work, "other.txt"), "x\n");
      await soon(`!!${fpRow("other.txt")}`, "another file, during the edit");
      await wait(500); // and what is read after the list
      assert.deepEqual(await editing(), before, "the text, the cursor's line and the focus stay");

      await app.ev(`(() => { window.__drawn = 0; new MutationObserver((m) => (__drawn += m.length)).observe(${fpSec("git")}, { subtree: true, childList: true, attributes: true, characterData: true }); })()`);
      const asked = await polls();
      await wait(7000);
      assert.ok((await polls()) > asked, "the disk was checked");
      assert.equal(await app.ev("__drawn"), 0, "nothing drawn while nothing changes");
      assert.equal(await app.ev("__loader"), 0, "no loader");

      await fpHide(app);
      const hidden = await polls();
      writeFileSync(path.join(work, "hidden.txt"), "x\n");
      await wait(7000);
      assert.equal(await polls(), hidden, "a hidden panel asks nothing");
      await fpOpen(app);
      await soon(`!!${fpRow("hidden.txt")}`, "the file written while the panel was hidden");

      assert.equal(await app.ev(`${FP}.querySelectorAll('[data-act="add"], .fp-group-head button').length`), 0, "nothing to add or remove");
    },
  },
  {
    // which repositories are listed follows by itself: one two folders deep once its parent folder is opened in Files,
    // one beside the session folder where the agent edited a file, its mark readable in the 260-px list
    name: "changes-places",
    modes: ["off"],
    scenario: OUTSIDE_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const outside = path.join(app.dir, "outside-repository");
      const deep = path.join(work, "group", "deep");
      for (const dir of [outside, deep]) {
        mkdirSync(dir, { recursive: true });
        await gitIn(dir, ["init", "-q", "-b", "main"]);
        writeFileSync(path.join(dir, "a.txt"), "a\n");
        await gitIn(dir, ["add", "a.txt"]);
        await gitIn(dir, ["commit", "-q", "-m", "first"]);
      }
      writeFileSync(path.join(deep, "new.txt"), "new\n");
      const id = await app.newSession();
      await app.resize(1600, 800);
      await app.send("Write the notes.");
      await app.idle();
      await app.check(`api.changesList(${J(id)}, ${J(work)}).then((l) => l.repos.some((r) => r.place === "outside"))`, "the edit outside to be recorded");
      writeFileSync(path.join(outside, "notes.txt"), "hello\n");
      await fpOpen(app);
      const soon = (expr, what) => until(() => app.ev(expr), what, 10_000);
      const group = (name) => `[...${FP}.querySelectorAll(".fp-group")].find((g) => g.querySelector(".fp-group-name").textContent === ${J(name)})`;

      await soon(`!!${group("outside-repository")} && !!${fpTreeRow("group")}`, "the repository outside, and the tree");
      assert.equal(await app.ev(`!!${group("deep")}`), false, "not searched for");
      await app.ev(`${fpTreeRow("group")}.click()`);
      await soon(`!!${group("deep")} && !!${fpRow("new.txt")}`, "the deeper repository, its parent folder opened");

      const head = `${group("outside-repository")}.querySelector(".fp-group-head")`;
      assert.equal(await app.ev(`${head}.querySelector(".fp-group-place")?.textContent`), "outside the session folder");
      if (process.env.PLACES_SHOT) await app.screenshot(process.env.PLACES_SHOT);
      const m = await app.ev(`(() => {
        const list = ${FP}.querySelector(".fp-list").getBoundingClientRect();
        const name = ${head}.querySelector(".fp-group-name");
        const place = ${head}.querySelector(".fp-group-place").getBoundingClientRect();
        return { list: list.width, name: name.getBoundingClientRect().width, cut: name.scrollWidth > name.clientWidth, inside: place.left >= list.left && place.right <= list.right };
      })()`);
      assert.equal(m.list, 260);
      assert.ok(m.name >= 60, `the group's name is readable: ${J(m)}`);
      assert.ok(m.inside, `the mark is inside the list: ${J(m)}`);
    },
  },
  {
    // the agent's first tool call records the session folder's repository (start point, the edited file touched) and
    // api.changesList serves it; the replay of a reopen records nothing: one repository, the record keeps its time.
    // git runs only in the launch's work folder, isolated and with a test identity.
    name: "changes-records",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const id = await notesWritten(app, work);
      const list = `api.changesList(${JSON.stringify(id)})`;
      const live = await app.ev(list);
      assert.equal(live.repos.length, 1, "one repository");
      const [repo] = live.repos;
      assert.equal(repo.root, realpathSync(work), "the session folder's repository");
      assert.equal(repo.source, "auto");
      assert.equal(repo.error, null);
      assert.deepStrictEqual(repo.files, [{ path: "notes.txt", state: "?", uncommitted: true, committed: false, touched: true, dirtyAtStart: false }]);
      const opened = (p) => `api.changesOpened(${JSON.stringify(id)}, ${JSON.stringify(p)})`;
      const readme = path.join(repo.root, "README.md");
      assert.deepStrictEqual(live.opened, [], "nothing opened yet");
      assert.match(await app.ev(`${opened(readme)}.then(() => "ok", (e) => e.message)`), /not opened in the preview/, "a path that was not read");
      await app.ev(`api.readFile(${JSON.stringify(work)}, "README.md", { viewingCwd: ${JSON.stringify(work)} })`);
      await app.ev(opened(readme));
      assert.deepStrictEqual((await app.ev(list)).opened, [readme], "the opened file");
      await app.reload();
      assert.deepStrictEqual((await app.ev(list)).opened, [readme], "after the replay");
      await app.ev(`api.changesForgetOpened(${JSON.stringify(id)}, ${JSON.stringify(readme)})`);
      assert.deepStrictEqual((await app.ev(list)).opened, [], "forgotten");
      await app.reload();
      const replayed = (await app.ev(list)).repos;
      assert.equal(replayed.length, 1, "one repository after the replay");
      assert.equal(replayed[0].at, repo.at, "the start point's time after the replay");
    },
  },
  {
    // the Changes button opens the browser on the session's repository: rows with their marks, a file that unfolds to
    // its commits and their git diff; a file link in the chat opens that file alone with its row selected; ⟳ keeps the
    // selection and reads the unfolded files' commits again.
    name: "changes-browser",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      await notesWritten(app, work);
      writeFileSync(path.join(work, "README.md"), "# changed\n"); // stays uncommitted
      writeFileSync(path.join(work, "b.txt"), "b\nc\n");
      await gitIn(work, ["add", "b.txt"]);
      await gitIn(work, ["commit", "-q", "-m", "second"]);

      await fpOpen(app);
      assert.equal(await app.ev(`${V}.row.contains(${FP}) && ${V}.log.checkVisibility()`), true, "the panel beside the chat");
      const groups = await fpGroups(app);
      assert.deepStrictEqual(groups.map((g) => g.name), ["work"], "one group named after the session folder");
      assert.deepStrictEqual(groups[0].rows.map(({ state, flags, path: p }) => ({ state, flags, path: p })), [
        { state: "M", flags: "", path: "README.md" },
        { state: "M", flags: "✓", path: "b.txt" },
        { state: "?", flags: "●", path: "notes.txt" },
      ]);

      await fpSelect(app, "README.md");
      assert.equal(await app.ev(`${fpArrow("README.md")}.textContent`), "", "README.md has no commits: no arrow");
      assert.equal(await app.ev(`${fpRow("README.md")}.classList.contains("active")`), true, "README.md's row selected");
      assert.ok((await fpDiffTypes(app)).includes("del") && (await fpDiffTypes(app)).includes("add"), "README.md's diff has a removed and an added line");
      // selected as Ctrl+A does: each line's sign stays on that line in the copied text
      const copied = await app.ev(`(() => { getSelection().selectAllChildren(${FP}.querySelector(".fp-diff .dv")); const t = getSelection().toString(); getSelection().removeAllRanges(); return t; })()`);
      assert.ok(copied.includes("-# work") && copied.includes("+# changed"), `README.md's copied diff: ${JSON.stringify(copied)}`);

      // b.txt has only a commit: its row shows no uncommitted change and does not unfold by itself
      assert.equal(await app.ev(`${fpArrow("b.txt")}.textContent`), "▸", "b.txt's arrow");
      await fpSelect(app, "b.txt");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-diff .fp-msg")?.textContent`), "No changes.", "b.txt's uncommitted version");
      assert.equal(await app.ev(`${FP}.querySelectorAll(".fp-commit").length`), 0, "no commit rows before the arrow is used");

      await app.ev(`${fpArrow("b.txt")}.click()`);
      await app.check(`!!${fpCommitsOf("b.txt")}?.querySelector(".fp-commit")`, "b.txt's commits");
      const commits = await fpCommits(app, "b.txt");
      assert.equal(commits.length, 1, "b.txt has one commit");
      assert.match(commits[0].label, /^[0-9a-f]{7} second$/, "b.txt's commit");
      assert.equal(commits[0].active, false, "the commit is not selected by the unfold");
      assert.equal(await app.ev(`${fpRow("b.txt")}.classList.contains("active")`), true, "b.txt's row stays selected");
      const indent = await app.ev(`(() => {
        const text = document.createRange();
        text.selectNodeContents(${fpCommitsOf("b.txt")}.querySelector(".fp-commit"));
        return { commit: text.getBoundingClientRect().left, name: ${fpRow("b.txt")}.querySelector(".fp-file").getBoundingClientRect().left };
      })()`);
      assert.ok(indent.commit >= indent.name, `the commit starts under its file's name: ${JSON.stringify(indent)}`);

      await app.ev(`${fpCommitsOf("b.txt")}.querySelector(".fp-commit").click()`);
      await app.check(`!!${FP}.querySelector(".fp-diff .dv")`, "b.txt's commit diff");
      assert.equal((await fpCommits(app, "b.txt"))[0].active, true, "the commit selected");
      assert.deepStrictEqual(
        await app.ev(`[${fpRow("b.txt")}.classList.contains("current"), ${fpRow("b.txt")}.classList.contains("active")]`),
        [true, false],
        "b.txt's row carries the weaker mark",
      );
      assert.ok((await fpDiffTypes(app)).includes("add"), "b.txt's commit diff has an added line");

      await fpSelect(app, "notes.txt");
      const types = await fpDiffTypes(app);
      assert.ok(types.length > 0 && types.every((t) => t === "add"), `notes.txt is all added: ${types}`);

      await fpHide(app);
      await app.ev(`${V}.log.querySelector('.diff-path[data-path="notes.txt"]').click()`);
      await app.check(`!${FP}.hidden && ${V}.row.contains(${FP}) && ${FP}.querySelector(".fp-content").textContent.includes("hello")`, "notes.txt alone, in the panel");
      await fpListed(app);
      await app.check(`${fpTreeRow("notes.txt")}?.classList.contains("active")`, "notes.txt's row selected in Files");
      assert.equal(await app.ev(`${fpRow("notes.txt")}.classList.contains("current")`), true, "the weaker mark in Git changes");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-diff").hidden`), true, "no diff pane for a file link");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-view button.active")?.dataset.view`), "file", "File for a file link");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-content").hidden`), false, "the file's content");

      // b.txt stays unfolded (the fold state is kept per session) and its commits were read again with the list
      await app.check(`!!${fpCommitsOf("b.txt")}?.querySelector(".fp-commit")`, "b.txt's commits after the link");
      await app.ev(`${fpCommitsOf("b.txt")}.querySelector(".fp-commit").click()`);
      await app.check(`${fpCommitsOf("b.txt")}.querySelector(".fp-commit").classList.contains("active") && !!${FP}.querySelector(".fp-diff .dv")`, "b.txt's commit selected");
      await gitIn(work, ["add", "-A"]);
      await gitIn(work, ["commit", "-q", "-m", "third"]);
      const loader = await app.ev(`(() => { ${FP}.querySelector('[data-act="refresh"]').click(); return !${FP}.querySelector(".fp-loading").hidden; })()`);
      assert.equal(loader, true, "the loader while the list is read");
      await fpListed(app);
      const after = (await fpGroups(app))[0].rows;
      assert.equal(after.find((r) => r.path === "README.md").flags, "✓", "README.md committed");
      assert.equal(await app.ev(`${fpArrow("README.md")}.textContent`), "▸", "README.md's arrow once it has a commit");
      await app.check(`${fpCommitsOf("b.txt")}?.querySelector(".fp-commit")?.classList.contains("active")`, "b.txt's commit still selected after ⟳");
      assert.deepStrictEqual(after.filter((r) => r.active).map((r) => r.path), [], "no file row is the selection after ⟳");

      // an unfold whose answer comes for the list a ⟳ replaces: once the list settles, the commits of the new list
      await app.ev(`(() => { ${fpArrow("README.md")}.click(); ${FP}.querySelector('[data-act="refresh"]').click(); })()`);
      await fpListed(app);
      await app.check(`!!${fpCommitsOf("README.md")}?.querySelector(".fp-commit, .fp-note.err")`, "README.md's commits");
      const readme = await fpCommits(app, "README.md");
      assert.equal(readme.length, 1, `README.md has one commit: ${JSON.stringify(readme)}`);
      assert.ok(readme[0].label.endsWith(" third"), `README.md's commit: ${readme[0].label}`);
      assert.equal(await app.ev(`${FP}.querySelectorAll(".fp-items .err").length`), 0, "no error in the list");
    },
  },
  {
    // the field above the changes list filters it by path and finds text in its files: a hit opens the file at it with
    // the find bar on its match; Ctrl+F finds text in the pane on show (the diff, the file, a windowed large file),
    // follows the pane you work in and a change on disk; Esc closes the bar, then the browser
    name: "changes-search",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      await notesWritten(app, work);
      mkdirSync(path.join(work, "src"));
      writeFileSync(path.join(work, "README.md"), "# changed\n\nsome **needle** text\n");
      const code = Array.from({ length: 400 }, (_, i) => (i === 299 ? `const x = "${"y".repeat(400)} Needle";` : `const v${i} = ${i};`));
      writeFileSync(path.join(work, "src", "code.js"), code.join("\n") + "\n");
      // over 2 MB: shown windowed
      const big = Array.from({ length: 200000 }, (_, i) => (i % 50000 === 49999 ? `needle ${i + 1}` : `plain line ${i + 1}`));
      writeFileSync(path.join(work, "big.txt"), big.join("\n") + "\n");

      writeFileSync(path.join(work, "cr.js"), "let crumb = 1;\rlet b = crumb;\rlet c = crumb;\r"); // lone CRs
      await app.resize(FP_WIDE, 800);

      const bar = `${FP}.querySelector(".find-bar")`;
      const type = (sel, text) => app.ev(`(() => { const i = ${FP}.querySelector(${JSON.stringify(sel)}); i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      const key = (k, mods = {}) => app.ev(`(document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true, ...${JSON.stringify(mods)} })), true)`);
      const counter = (text, what) => app.check(`!${bar}.hidden && ${bar}.querySelector(".find-count").textContent === ${JSON.stringify(text)}`, `the counter ${text} (${what})`);
      const paths = () => app.ev(`[...${fpSec("git")}.querySelectorAll(".fp-row-path")].map((p) => p.textContent)`);
      const treePaths = () => app.ev(`[...${fpSec("files")}.querySelectorAll(".fp-tree-row")].map((r) => r.dataset.rel)`);
      const current = (pane) => fpCurrent(app, pane);

      await fpOpen(app);
      assert.deepEqual(await paths(), ["README.md", "big.txt", "cr.js", "notes.txt", "src/code.js"]);

      // by path
      await type(".fp-filter", "SRC/");
      assert.deepEqual(await paths(), ["src/code.js"], "the list filtered by path");
      assert.deepEqual(await treePaths(), [], "src is not opened: nothing in Files");
      assert.equal(await app.ev(`${fpSec("files")}.textContent`), "Only opened folders are filtered.");
      await type(".fp-filter", "");
      await app.ev(`${fpTreeRow("src")}.click()`);
      await app.check(`!!${fpTreeRow("src/code.js")}`, "src opened");
      await app.ev(`${fpTreeRow("src")}.click()`);
      await type(".fp-filter", "SRC/");
      assert.deepEqual(await treePaths(), ["src", "src/code.js"], "the folder read before, though it is closed");
      await type(".fp-filter", "zzzz");
      await app.check(`${fpSec("git")}.textContent === "No matches"`, "No matches");

      // by text
      await type(".fp-filter", "needle");
      await app.check(`!!${FP}.querySelector(".content-hit")`, "the hits");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-hits-title").textContent`), "In files (6 matches in 3 files)");
      assert.deepEqual(await app.ev(`[...${FP}.querySelectorAll(".content-title")].map((e) => e.textContent)`), ["README.md1", "big.txt4", "src/code.js1"]);

      assert.equal(await app.ev(`(() => { const hit = [...${FP}.querySelectorAll(".content-hit")].at(-1); return hit.querySelector("mark").getBoundingClientRect().bottom <= hit.getBoundingClientRect().bottom + 1; })()`), true, "the match of a long line is in the part of the snippet shown");

      // a hit in a Markdown file: the file pane with its source
      await app.ev(`${FP}.querySelector(".content-hit").click()`);
      await counter("1/1", "README.md's hit");
      assert.deepEqual(await app.ev(`[${FP}.querySelector(".fp-diff").hidden, ${FP}.querySelector(".fp-content").hidden, !!${FP}.querySelector(".fp-md")]`), [true, false, false], "File, as source");
      assert.equal((await current(".fp-scroll"))?.text, "needle");
      // far to the right and down in a highlighted file
      await app.ev(`[...${FP}.querySelectorAll(".content-hit")].at(-1).click()`);
      await app.check(`${FP}.querySelector(".fp-name").textContent === "code.js"`, "code.js");
      await counter("1/1", "code.js's hit");
      const far = await current(".fp-scroll");
      assert.deepEqual([far?.text, far?.inView], ["Needle", true], JSON.stringify(far));
      // the third hit of the windowed file
      await app.ev(`[...${FP}.querySelectorAll(".content-session")][1].querySelectorAll(".content-hit")[2].click()`);
      await counter("3/4", "big.txt's third hit");
      const third = await current(".fp-scroll");
      assert.deepEqual([third?.line, third?.inView], ["needle 150000", true], JSON.stringify(third));
      await key("Enter");
      await counter("4/4", "the next match");
      assert.equal((await current(".fp-scroll"))?.line, "needle 200000");
      await key("Enter");
      await counter("1/4", "around the end");
      // scrolled away by hand: no mark, and back
      await app.ev(`(${FP}.querySelector(".fp-scroll").scrollTop = 0, true)`);
      await app.check(`CSS.highlights.get("pane-find-current").size === 0`, "no mark out of view");
      await app.ev(`(${FP}.querySelector(".fp-scroll").scrollTop = 50000 * 18, true)`);
      await app.check(`CSS.highlights.get("pane-find-current").size === 1`, "the mark back in view");

      // lines that end with a CR alone: the pane counts them, the search does not
      await type(".fp-filter", "crumb");
      await app.check(`${FP}.querySelectorAll(".content-hit").length === 3`, "cr.js's hits");
      await app.ev(`${FP}.querySelectorAll(".content-hit")[1].click()`);
      await counter("2/3", "cr.js's second hit");

      // Esc: the bar, then the filter's text while its field has the focus, then the panel hides
      await key("Escape");
      await app.check(`${bar}.hidden && !${FP}.hidden && !CSS.highlights.has("pane-find-match")`, "the bar to close");
      await app.ev(`${FP}.querySelector(".fp-filter").focus()`);
      await key("Escape");
      assert.equal((await paths()).length, 5, "the whole list after Esc in the field");

      // Ctrl+F in a diff; in Both the bar follows the pane you work in
      await fpSelect(app, "README.md");
      await key("f", { ctrlKey: true });
      assert.equal(await app.ev(`document.activeElement === ${bar}.querySelector("input") && document.activeElement.placeholder`), "Find in diff");
      assert.equal(await app.ev(`${V}.findBar.el.hidden`), true, "the session's own bar stays closed");
      await type(".find-bar input", "#");
      await counter("1/2", "the removed and the added heading");
      await type(".find-bar input", "work");
      await counter("1/1", "the removed line");
      await app.ev(`${FP}.querySelector('[data-view="both"]').click()`);
      await app.check(`!!${FP}.querySelector(".fp-md")`, "the file beside the diff");
      await counter("1/1", "still the diff");
      assert.equal(await app.ev(`${bar}.querySelector("input").placeholder`), "Find in diff");
      await app.ev(`${FP}.querySelector(".fp-md").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
      await app.check(`${bar}.querySelector("input").placeholder === "Find in file"`, "the bar to follow into the file");
      await counter("0/0", "no such word in the file");
      await type(".find-bar input", "ed");
      await counter("1/2", "changed, needle");
      // a change on disk keeps the current match
      await key("Enter");
      await counter("2/2", "the second match in the rendered file");
      writeFileSync(path.join(work, "README.md"), "# changed\n\nsome **needle** text\n\nadded\n");
      await counter("2/3", "read again after the change on disk");

      // going to the other pane does not scroll it: its first match from the visible part on is current
      writeFileSync(path.join(work, "README.md"), Array.from({ length: 300 }, (_, i) => `para ${i}\n`).join("\n"));
      await type(".find-bar input", "para");
      await counter("1/300", "the long file");
      await app.check(`${FP}.querySelector(".fp-diff").textContent.includes("para 299")`, "the diff read again too");
      for (const [pane, scroller] of [["diff", ".fp-diff"], ["file", ".fp-md"]]) {
        // the other pane is scrolled by hand, then clicked
        const at = await app.ev(`(() => {
          const s = ${FP}.querySelector("${scroller}");
          s.scrollTop = 2000;
          const before = s.scrollTop;
          s.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
          return { before, after: s.scrollTop, placeholder: ${bar}.querySelector("input").placeholder, count: ${bar}.querySelector(".find-count").textContent };
        })()`);
        assert.equal(at.placeholder, `Find in ${pane}`);
        assert.ok(at.before > 1000 && at.after === at.before, `${pane}: not scrolled: ${JSON.stringify(at)}`);
        assert.match(at.count, /^\d{2,3}\/300$/, `${pane}: a match further on`);
        assert.equal((await current(scroller))?.inView, true, `${pane}: the current match is in view`);
      }
      // its match is out of view (far below, or above when none follows): the next step goes to it, not past it
      await type(".find-bar input", "para 2");
      await app.check(`${bar}.querySelector(".find-count").textContent.startsWith("1/")`, "the first match in the file");
      const total = (await app.ev(`${bar}.querySelector(".find-count").textContent`)).split("/")[1];
      await app.ev(`(() => { const s = ${FP}.querySelector(".fp-diff"); s.scrollTop = s.scrollHeight; s.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); })()`);
      await app.ev(`(() => { const s = ${FP}.querySelector(".fp-md"); s.scrollTop = 4000; s.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); })()`);
      const before = await app.ev(`${bar}.querySelector(".find-count").textContent`);
      assert.equal((await current(".fp-md"))?.inView, false, `the match is out of view: ${before} of ${total}`);
      await app.ev(`${bar}.querySelector('[title^="Next"]').click()`);
      assert.equal(await app.ev(`${bar}.querySelector(".find-count").textContent`), before, "the same match");
      assert.equal((await current(".fp-md"))?.inView, true, "shown by the step");

      await key("Escape");
      await app.check(`${bar}.hidden && !${FP}.hidden`, "the bar to close again");
      await key("Escape");
      await app.check(`${FP}.hidden && ${V}.row.classList.contains("collapsed")`, "the panel to hide");
    },
  },
  {
    // Diff, File and Both choose the panes, kept with the divider's ratio for the next opening; a commit shows its
    // diff and a file without a diff (a link) the file, for that showing only; a change on disk reads the file and its
    // uncommitted diff again in place, without reading the list again
    name: "changes-split",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      await notesWritten(app, work);
      writeFileSync(path.join(work, "README.md"), "# changed\n"); // stays uncommitted
      writeFileSync(path.join(work, "b.txt"), "b\ncommitted\n"); // committed, no uncommitted change
      await gitIn(work, ["add", "b.txt"]);
      await gitIn(work, ["commit", "-q", "-m", "second"]);
      await app.resize(FP_WIDE, 800);
      const openBrowser = () => fpOpen(app);
      const closeBrowser = () => fpHide(app);
      const viewBtn = (v) => `${FP}.querySelector('.fp-view button[data-view="${v}"]')`;
      const active = () => app.ev(`[...${FP}.querySelectorAll(".fp-view button.active")].map((b) => b.dataset.view).join()`);
      const stored = () => app.ev(`JSON.parse(localStorage.getItem("copilot-sessions.changes.v1"))`);
      const panes = (a = app) => a.ev(`(() => {
        const w = (s) => { const e = ${FP}.querySelector(s); return e.checkVisibility() ? e.getBoundingClientRect() : null; };
        const d = w(".fp-diff"), c = w(".fp-content"), p = w(".fp-panes");
        return { diff: d?.width ?? 0, content: c?.width ?? 0, beside: !!(d && c && c.left >= d.right), ratio: d ? d.width / p.width : 0 };
      })()`);
      const contentShows = (text) => app.check(`${FP}.querySelector(".fp-content").textContent.includes(${JSON.stringify(text)})`, `the file pane to show ${text}`);

      await openBrowser();
      await fpSelect(app, "README.md");
      assert.deepStrictEqual(await app.ev(`[...${FP}.querySelectorAll(".fp-view button")].map((b) => b.textContent)`), ["Diff", "File", "Both"]);
      assert.equal(await active(), "diff", "Diff on the first opening");
      assert.equal((await panes()).content, 0, "no file pane in Diff");

      await app.ev(`${viewBtn("both")}.click()`);
      await contentShows("changed");
      const split = await panes();
      assert.ok(split.beside && split.diff > 100 && split.content > 100, `Both: the file beside its diff: ${JSON.stringify(split)}`);
      assert.equal(await active(), "both");

      await app.ev(`(() => {
        const s = ${FP}.querySelector(".fp-split"), r = s.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const ev = (type, clientX) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, buttons: type === "pointerup" ? 0 : 1, clientX, clientY: y });
        s.dispatchEvent(ev("pointerdown", x));
        document.elementFromPoint(x - 100, y)?.dispatchEvent(ev("pointermove", x - 100));
        document.body.dispatchEvent(ev("pointermove", x - 200));
        document.body.dispatchEvent(ev("pointerup", x - 200));
      })()`);
      await frames(app);
      const dragged = await panes();
      assert.ok(Math.abs(split.diff - 200 - dragged.diff) <= 2, `dragged 200 px left: ${split.diff} → ${dragged.diff}`);
      const afterDrag = await stored();
      assert.deepStrictEqual(afterDrag, { view: "both", ratio: afterDrag.ratio, scale: 1 }, "stored: the view, the ratio and the text size");
      assert.ok(Math.abs(afterDrag.ratio - dragged.ratio) <= 0.01, `stored ratio ${afterDrag.ratio}, dragged ${dragged.ratio}`);

      await closeBrowser();
      await openBrowser();
      await app.check(`${fpRow("README.md")}.classList.contains("active") && !!${FP}.querySelector(".fp-diff .dv")`, "README.md's diff again");
      await contentShows("changed");
      const again = await panes();
      assert.equal(await active(), "both", "Both after reopening");
      assert.ok(again.content > 100, "the file pane after reopening");
      assert.ok(Math.abs(again.ratio - dragged.ratio) <= 0.01, `the ratio after reopening: ${dragged.ratio} → ${again.ratio}`);

      const adds = `${FP}.querySelectorAll(".fp-diff .dv-line.add").length`;
      const addsBefore = await app.ev(adds);
      await app.ev(`window.__fpRows = [...${FP}.querySelectorAll(".fp-row")]`);
      const t0 = Date.now();
      appendFileSync(path.join(work, "README.md"), "appended on disk\n");
      await contentShows("appended on disk");
      await app.check(`${adds} === ${addsBefore + 1}`, "one more added line in the diff");
      assert.ok(Date.now() - t0 < 2000, `followed the disk in ${Date.now() - t0} ms`);
      const sameRows = await app.ev(`(() => { const now = [...${FP}.querySelectorAll(".fp-row")]; return now.length === window.__fpRows.length && now.every((r, i) => r === window.__fpRows[i]); })()`);
      assert.equal(sameRows, true, "the list's rows are the same nodes");

      // Ctrl+A selects the pane that has the focus; with the diff pane hidden, the file pane
      const selectAllIn = (pane) => app.ev(`(() => {
        (${JSON.stringify(pane)} ? ${FP}.querySelector(${JSON.stringify(pane)}) : ${FP}).focus();
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true }));
        const s = getSelection(), where = s.rangeCount ? s.getRangeAt(0).commonAncestorContainer : null;
        const r = { content: !!where && ${FP}.querySelector(".fp-content").contains(where), diff: !!where && ${FP}.querySelector(".fp-diff").contains(where) };
        s.removeAllRanges();
        return r;
      })()`);
      assert.deepStrictEqual(await selectAllIn(".fp-content .fp-md"), { content: true, diff: false }, "Ctrl+A in the file pane");
      assert.deepStrictEqual(await selectAllIn(".fp-diff"), { content: false, diff: true }, "Ctrl+A in the diff pane");

      // a file with only committed changes, edited on disk while selected: its uncommitted diff shows without ⟳
      await fpSelect(app, "b.txt");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-diff .fp-msg")?.textContent`), "No changes.", "b.txt before the edit");
      await contentShows("committed"); // read, so watched
      appendFileSync(path.join(work, "b.txt"), "edited on disk\n");
      await contentShows("edited on disk");
      await app.check(`${FP}.querySelectorAll(".fp-diff .dv .dv-line.add").length > 0`, "b.txt's diff after the edit on disk");

      await app.ev(`${viewBtn("file")}.click()`);
      const fileOnly = await panes();
      assert.ok(fileOnly.diff === 0 && fileOnly.content > 100, `File: the file alone ${JSON.stringify(fileOnly)}`);
      await contentShows("edited on disk");
      assert.equal(await active(), "file");
      assert.equal((await stored()).view, "file", "stored: File");
      assert.deepStrictEqual(await selectAllIn(null), { content: true, diff: false }, "Ctrl+A with the diff pane hidden");
      // edited on disk while the diff pane is hidden: git is asked when the pane shows, not the list's older flags
      appendFileSync(path.join(work, "b.txt"), "edited again\n");
      await contentShows("edited again");
      await app.ev(`${viewBtn("diff")}.click()`);
      await app.check(`[...${FP}.querySelectorAll(".fp-diff .dv-line.add")].some((l) => l.textContent.includes("edited again"))`, "b.txt's diff once its pane shows");
      await app.ev(`${viewBtn("file")}.click()`);

      // a commit shows its diff with File stored; the next row shows the stored view again
      await app.ev(`${fpArrow("b.txt")}.click()`);
      await app.check(`!!${fpCommitsOf("b.txt")}?.querySelector(".fp-commit")`, "b.txt's commits");
      await app.ev(`${fpCommitsOf("b.txt")}.querySelector(".fp-commit").click()`);
      await app.check(`${fpCommitsOf("b.txt")}.querySelector(".fp-commit").classList.contains("active") && !!${FP}.querySelector(".fp-diff .dv")`, "b.txt's commit diff");
      assert.equal(await active(), "diff", "Diff for a commit");
      const commitPanes = await panes();
      assert.ok(commitPanes.diff > 100 && commitPanes.content === 0, `the commit's diff alone ${JSON.stringify(commitPanes)}`);
      assert.equal((await stored()).view, "file", "stored: still File");
      await app.ev(`${fpRow("README.md")}.click()`);
      await app.check(`${fpRow("README.md")}.classList.contains("active")`, "README.md's row selected");
      await contentShows("appended on disk");
      assert.equal(await active(), "file", "File again for a changed file");
      assert.equal((await panes()).diff, 0, "no diff pane in File");

      // a file link shows the file alone with Both stored; Both then shows its diff beside it
      await app.ev(`${viewBtn("both")}.click()`);
      await app.check(`!!${FP}.querySelector(".fp-diff .dv")`, "README.md's diff in Both");
      await closeBrowser();
      await app.ev(`${V}.log.querySelector('.diff-path[data-path="notes.txt"]').click()`);
      await contentShows("hello");
      await fpListed(app);
      await app.check(`${fpTreeRow("notes.txt")}?.classList.contains("active")`, "notes.txt's row selected in Files");
      assert.equal(await active(), "file", "File for a file link");
      assert.equal((await panes()).diff, 0, "no diff pane for a file link");
      assert.equal((await stored()).view, "both", "stored: still Both");
      await app.ev(`${viewBtn("both")}.click()`);
      await app.check(`!!${FP}.querySelector(".fp-diff .dv")`, "notes.txt's diff");
      const types = await fpDiffTypes(app);
      assert.ok(types.length > 0 && types.every((t) => t === "add"), `notes.txt is all added: ${types}`);
      const linked = await panes();
      assert.ok(linked.beside && Math.abs(linked.ratio - again.ratio) <= 0.01, `the stored split for the linked file: ${JSON.stringify(linked)}`);
      assert.ok(await app.ev(`${FP}.querySelector(".fp-content").textContent.includes("hello")`), "the linked file beside its diff");

      // a file deleted while its row is on show
      await fpSelect(app, "notes.txt");
      await contentShows("hello");
      rmSync(path.join(work, "notes.txt"));
      await contentShows("This file is deleted.");

      // a file deleted while shown alone, then a click on its row and its file: the pane keeps the note
      writeFileSync(path.join(work, "notes.txt"), "hello\n");
      await app.ev(`${V}.log.querySelector('.diff-path[data-path="notes.txt"]').click()`);
      await contentShows("hello");
      await fpListed(app); // read while notes.txt is there
      rmSync(path.join(work, "notes.txt"));
      await app.check(`!${FP}.querySelector(".fp-content").textContent.includes("hello")`, "the file pane to drop notes.txt's text");
      await fpSelect(app, "notes.txt");
      await app.ev(`${viewBtn("diff")}.click()`); // hide, then show again: the pane is painted from cur
      await app.ev(`${viewBtn("both")}.click()`);
      await contentShows("This file is deleted.");

      // an old stored value, read when the page loads again (a relaunch, the same folder): Show file is Both, with its
      // ratio, which is not the dragged one
      await app.ev(`localStorage.setItem("copilot-sessions.changes.v1", '{"showFile":true,"ratio":0.7}')`);
      await app.close({ keep: true });
      const relaunched = await launch({ scenario: CHANGES_SCENARIO, dir: app.dir, width: FP_WIDE });
      try {
        await relaunched.ev(`openSession({ sessionId: "scripted-work", cwd: ${JSON.stringify(work)} })`, "the session to reopen");
        await relaunched.check(`(() => { const v = ${V}; return v && !v.busy && !v.resuming; })()`, "the reopened session");
        // the link before the relaunch left Changes on screen in the session's slot: the browser attached while the
        // session was opening, and read the list once it was open (main knows the scripted id only then)
        await fpOpen(relaunched);
        await relaunched.ev(`${fpRow("README.md")}.click()`);
        await relaunched.check(`${fpRow("README.md")}.classList.contains("active") && !!${FP}.querySelector(".fp-diff .dv")`, "README.md's diff after the relaunch");
        assert.equal(await relaunched.ev(`[...${FP}.querySelectorAll(".fp-view button.active")].map((b) => b.dataset.view).join()`), "both", "Both from the old Show file");
        const old = await panes(relaunched);
        assert.ok(Math.abs(old.ratio - 0.7) <= 0.01, `the old ratio: ${JSON.stringify(old)}`);
      } finally {
        await relaunched.close();
      }
    },
  },
  {
    // Left Ctrl + wheel / + / - / 0 in the changes browser: the text of its panes, not the list, the header or the chat;
    // the line at the top stays, the header's button shows the size and resets it, and the size is kept
    name: "changes-zoom",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      await notesWritten(app, work);
      writeFileSync(path.join(work, "README.md"), Array.from({ length: 300 }, (_, i) => `para ${i}\n`).join("\n"));
      writeFileSync(path.join(work, "code.js"), Array.from({ length: 400 }, (_, i) => (i === 299 ? `const x = "${"y".repeat(400)} Needle";` : `const v${i} = ${i};`)).join("\n") + "\n");
      writeFileSync(path.join(work, "big.txt"), Array.from({ length: 200000 }, (_, i) => (i % 50000 === 49999 ? `needle ${i + 1}` : `plain line ${i + 1}`)).join("\n") + "\n"); // over 2 MB: windowed
      writeFileSync(path.join(app.dir, "outside.txt"), "outside\n");
      writeFileSync(path.join(work, "long.js"), Array.from({ length: 6000 }, (_, i) => `let w${i + 1};`).join("\n") + "\n"); // not windowed
      await app.resize(FP_WIDE, 800);

      const openBrowser = (a = app) => fpOpen(a);
      const setView = (v) => app.ev(`${FP}.querySelector('.fp-view button[data-view="${v}"]').click()`);
      const stored = () => app.ev(`JSON.parse(localStorage.getItem("copilot-sessions.changes.v1"))?.scale`);
      const zoomOf = (sel) => app.ev(`Math.round(${FP}.querySelector("${sel}").currentCSSZoom * 1000) / 1000`);
      /** The header's button: its text, null while it is hidden. */
      const button = (a = app) => a.ev(`(() => { const b = ${FP}.querySelector('[data-act="scale"]'); return b && !b.hidden ? b.textContent : null; })()`);
      // a gesture acts on the browser while the focus is in it: on its pane, or on the browser itself when the pane
      // that had it went (another view); with the panel hidden it stays where it is
      const focusIn = () => app.ev(`(${FP}.contains(document.activeElement) || ${FP}.hidden || ${FP}.focus(), true)`);
      const gesture = async (how, opts) => {
        await focusIn();
        return sizeGesture(app, how, opts);
      };
      const times = async (n, how) => {
        for (let i = 0; i < n; i++) await gesture(how);
        await frames(app);
      };
      const rects = (...sels) => app.ev(`${JSON.stringify(sels)}.map((s) => { const r = ${FP}.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); })`);
      /** The diff line at the top of its pane, and how far its top is from the pane's. */
      const topLine = () => app.ev(`(() => {
        const top = ${FP}.querySelector(".fp-diff").getBoundingClientRect().top;
        const r = [...${FP}.querySelectorAll(".dv-line")].find((l) => l.getBoundingClientRect().bottom > top + 2);
        return { text: r.querySelector(".dv-text").textContent, off: Math.abs(r.getBoundingClientRect().top - top) };
      })()`);

      await openBrowser();
      await fpSelect(app, "README.md");
      await app.check(`${FP}.querySelector(".fp-diff").textContent.includes("para 299")`, "README.md's diff");
      assert.equal(await button(), null, "no button at 100 %");

      // one step, and what it must not touch; Ctrl went down with the focus in the browser
      assert.equal(await gesture("in"), true, "the app takes the wheel");
      await frames(app);
      assert.deepEqual([await zoomOf(".fp-diff"), await button(), await stored(), await app.ev("ui.chatScale")], [1.1, "110 %", 1.1, 1], "one step up");
      assert.equal(await gesture("in", { ctrl: "ControlRight" }), true, "the window does not zoom with the right Ctrl");
      assert.equal(await stored(), 1.1, "the right Ctrl changes nothing");
      await times(1, "out");
      assert.equal(await stored(), 1, "one step down");
      await times(20, "+");
      assert.deepEqual([await button(), await stored()], ["200 %", 2], "the largest");
      await times(20, "-");
      assert.deepEqual([await button(), await stored()], ["70 %", 0.7], "the smallest");
      await times(1, "0");
      assert.deepEqual([await button(), await stored(), await zoomOf(".fp-diff")], [null, 1, 1], "back to 100 %");

      // only the text of the pane grows, around the line at its top
      const FIXED = [".fp-list", ".fp-head", ".fp-row", ".fp-diff"];
      const before = await rects(...FIXED);
      await app.ev(`(() => { const d = ${FP}.querySelector(".fp-diff"), dv = d.querySelector(".dv"); d.scrollTop = dv.children[100].offsetTop - dv.offsetTop; })()`);
      await frames(app);
      const top = await topLine();
      await times(10, "in");
      assert.equal(await button(), "200 %");
      assert.deepEqual(await rects(...FIXED), before, "the list, the header and the pane itself keep their size");
      const row = await app.ev(`${FP}.querySelectorAll(".dv-line")[100].getBoundingClientRect().height`);
      assert.ok(Math.abs(row - 36) <= 0.5, `a diff line at 200 %: ${row} px`);
      const topNow = await topLine();
      assert.ok(topNow.text === top.text && topNow.off <= 2, `the line at the top: ${JSON.stringify([top, topNow])}`);

      // Both: one size for the two panes, the split where it was
      await times(1, "0");
      await setView("both");
      await app.check(`!!${FP}.querySelector(".fp-md")`, "the file beside its diff");
      const split = await rects(".fp-diff", ".fp-content");
      await times(5, "+");
      assert.deepEqual([await zoomOf(".fp-diff"), await zoomOf(".fp-md")], [1.5, 1.5], "both panes");
      assert.deepEqual(await rects(".fp-diff", ".fp-content"), split, "the panes keep their widths");

      // a large file, rendered in parts: smaller text leaves no blank part
      await setView("file");
      await app.ev(`${fpRow("big.txt")}.click()`);
      await app.check(`!!${FP}.querySelector(".fp-win")`, "big.txt, windowed");
      await times(10, "+");
      await app.ev(`(${FP}.querySelector(".fp-scroll").scrollTop = 100000 * 18, true)`);
      await frames(app);
      await times(13, "-");
      const win = await app.ev(`(() => {
        const s = ${FP}.querySelector(".fp-scroll"), p = s.getBoundingClientRect(), w = ${FP}.querySelector(".fp-win").getBoundingClientRect();
        return { at: s.scrollTop / 18, covered: w.top <= p.top && w.bottom >= p.bottom, win: [w.top, w.bottom], pane: [p.top, p.bottom] };
      })()`);
      assert.ok(win.covered && Math.abs(win.at - 100000) <= 1, `the windowed file at 70 %: ${JSON.stringify(win)}`);

      // deep in a long file that is not windowed: the sizes whose line is not a whole number of screen pixels
      const scroller = `${FP}.querySelector(".fp-panes > :not([hidden]) .fp-scroll, .fp-panes > .fp-diff:not([hidden])")`;
      /** How many lines the line with this text is from the top of its pane, and from the mark. */
      const lineAt = (text) => app.ev(`(() => {
        const s = ${scroller}, w = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
        const want = ${JSON.stringify(text)};
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          const i = n.data.indexOf(want);
          if (i < 0) continue;
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + want.length);
          const line = 18 * s.currentCSSZoom, mid = (b) => (b.top + b.bottom) / 2, b = r.getBoundingClientRect();
          const mark = s.querySelector(".fp-mark:not([hidden])")?.getBoundingClientRect();
          return { top: (mid(b) - s.getBoundingClientRect().top) / line - 0.5, mark: mark ? (mid(mark) - mid(b)) / line : null };
        }
        return null;
      })()`);
      const near = (n) => typeof n === "number" && Math.abs(n) <= 0.2;
      await times(1, "0");
      await times(2, "-");
      assert.equal(await button(), "80 %");
      assert.equal(await app.ev(`filePreview.open(${V}, "long.js:5000")`), true);
      await app.check(`!!${FP}.querySelector(".fp-mark:not([hidden])")`, "the marked line of long.js");
      await frames(app);
      for (const [steps, how, size] of [[0, "-", "80 %"], [1, "-", "70 %"], [5, "+", "120 %"]]) {
        await times(steps, how);
        assert.equal(await button(), size);
        const at = await lineAt("w5000");
        assert.ok(near(at?.mark), `the mark on line 5000 at ${size}: ${JSON.stringify(at)}`);
      }
      const deep = async (what) => {
        await times(1, "0");
        // line 5000 at the top: its middle half a line below the pane's top
        await app.ev(`(() => { const s = ${scroller}; s.scrollTop += ${(await lineAt("w5000")).top} * 18; })()`);
        await frames(app);
        assert.ok(near((await lineAt("w5000")).top), `${what}: line 5000 at the top`);
        for (const [steps, how, size] of [[3, "-", "70 %"], [5, "+", "120 %"]]) {
          await times(steps, how);
          const at = await lineAt("w5000");
          assert.ok(near(at?.top), `${what}: line 5000 stays at the top at ${size}: ${JSON.stringify(at)}`);
        }
      };
      await deep("the file");
      await fpHide(app);
      await openBrowser();
      await app.ev(`${fpRow("long.js")}.click()`);
      await setView("diff");
      await app.check(`${FP}.querySelector(".fp-diff").textContent.includes("w6000")`, "long.js's diff");
      await deep("the diff");
      await setView("file");
      await times(1, "0");
      await times(10, "+");

      // a link to a line at 200 %; the file then changes on disk
      assert.equal(await app.ev(`filePreview.open(${V}, "code.js:300")`), true);
      await app.check(`!!${FP}.querySelector(".fp-mark:not([hidden])")`, "the marked line");
      await frames(app);
      const mark = await app.ev(`(() => { const m = ${FP}.querySelector(".fp-mark").getBoundingClientRect(), p = ${FP}.querySelector(".fp-scroll").getBoundingClientRect(); return { height: m.height, inside: m.top >= p.top && m.bottom <= p.bottom }; })()`);
      assert.ok(mark.inside && Math.abs(mark.height - 36) <= 0.5, `the marked line: ${JSON.stringify(mark)}`);
      const codeTop = () => app.ev(`${FP}.querySelector(".fp-scroll").scrollTop`);
      const at = await codeTop();
      assert.ok(at > 1000, `scrolled to the line: ${at}`);
      appendFileSync(path.join(work, "code.js"), "// appended on disk\n");
      await app.check(`${FP}.querySelector(".fp-content").textContent.includes("appended on disk")`, "the change on disk");
      assert.deepEqual([await codeTop(), await zoomOf(".fp-scroll")], [at, 2], "the place and the size after a change on disk");
      const line = (await lineAt("v300")).top;
      await times(3, "out");
      const lineNow = (await lineAt("v300")).top;
      assert.ok(near(lineNow - line), `the lines keep their place in the pane: ${line} → ${lineNow}`);

      // Ctrl+F brings its match into view at any size: down, sideways in a long line, and in the windowed file
      const bar = `${FP}.querySelector(".find-bar")`;
      const find = async (text, count) => {
        await focusIn();
        await app.ev(`(document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true })), true)`);
        // a text without a match first: the counter of the search before can be the same
        for (const [q, n] of [["no such text", "0/0"], [text, count]]) {
          await app.ev(`(() => { const i = ${bar}.querySelector("input"); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
          await app.check(`${bar}.querySelector(".find-count").textContent === ${JSON.stringify(n)}`, `${q}: ${n}`);
        }
        await frames(app);
      };
      /** The match is on show, in the middle of its pane. */
      const onShow = async (pane, line, what) => {
        const m = await fpCurrent(app, pane);
        assert.ok(m?.inView && m.line.includes(line) && Math.abs(m.off) <= 40, `${what}: ${JSON.stringify({ ...m, line: m?.line.slice(-40) })}`);
      };
      for (const [steps, how, size] of [[3, "-", "70 %"], [10, "+", "200 %"]]) {
        await times(1, "0");
        await times(steps, how);
        assert.equal(await button(), size);
        await app.ev(`${fpRow("code.js")}.click()`);
        await app.check(`!!${FP}.querySelector(".fp-scroll") && ${FP}.querySelector(".fp-name").textContent === "code.js"`, "code.js");
        await find("Needle", "1/1");
        await onShow(".fp-scroll", "Needle", `far right in code.js at ${size}`);
        await app.ev(`${fpRow("big.txt")}.click()`);
        await app.check(`!!${FP}.querySelector(".fp-win")`, "big.txt");
        await find("needle 150000", "1/1");
        await onShow(".fp-scroll", "needle 150000", `big.txt at ${size}`);
        await app.ev(`${fpRow("README.md")}.click()`);
        await app.check(`!!${FP}.querySelector(".fp-md")`, "README.md");
        await find("para 250", "1/1");
        await onShow(".fp-md", "para 250", `the rendered file at ${size}`);
        await setView("diff");
        await app.check(`!!${FP}.querySelector(".fp-diff .dv")`, "README.md's diff");
        await find("para 250", "1/1");
        await onShow(".fp-diff", "para 250", `the diff at ${size}`);
        await app.ev(`(() => { const d = ${FP}.querySelector(".fp-diff"); d.scrollTop = d.scrollHeight; })()`);
        await find("para 50", "1/1");
        await onShow(".fp-diff", "para 50", `up in the diff at ${size}`);
        await setView("file");
      }
      await app.ev(`${bar}.querySelector("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
      await app.check(`${bar}.hidden`, "the find bar to close");
      await app.ev(`${fpRow("code.js")}.click()`);
      await app.check(`!!${FP}.querySelector(".fp-scroll") && ${FP}.querySelector(".fp-name").textContent === "code.js"`, "code.js again");

      // the button
      await app.ev(`(() => { const b = ${FP}.querySelector('[data-act="scale"]'); b.focus(); b.click(); })()`);
      assert.deepEqual([await button(), await stored(), await zoomOf(".fp-scroll")], [null, 1, 1], "reset by the button");
      assert.equal(await app.ev(`document.activeElement !== ${FP} && ${FP}.contains(document.activeElement)`), true, "the focus goes to the pane");

      // not under the question about a file outside the folder, and the chat's own size once the browser is closed
      await app.ev(`(filePreview.open(${V}, ${JSON.stringify(path.join(app.dir, "outside.txt"))}), true)`);
      await app.check(`!${FP}.querySelector(".fp-confirm").hidden`, "the question");
      await times(1, "+");
      assert.deepEqual([await stored(), await app.ev("ui.chatScale")], [1, 1], "nothing changes under the question");
      await app.ev(`${FP}.querySelector('[data-act="deny"]').click()`);
      await times(5, "+");
      assert.equal(await stored(), 1.5);
      await fpHide(app);
      await times(1, "+");
      assert.deepEqual([await stored(), await app.ev("ui.chatScale")], [1.5, 1.1], "the chat's own size with the panel hidden");

      await app.close({ keep: true });
      const again = await launch({ scenario: CHANGES_SCENARIO, dir: app.dir, width: FP_WIDE });
      try {
        await again.ev(`openSession({ sessionId: "scripted-work", cwd: ${JSON.stringify(work)} })`, "the session to reopen");
        await again.check(`(() => { const v = ${V}; return v && !v.busy && !v.resuming; })()`, "the reopened session");
        await openBrowser(again);
        assert.equal(await button(again), "150 %", "the size after a relaunch");
        await again.ev(`${fpRow("README.md")}.click()`); // File is the stored view
        await again.check(`${FP}.querySelector(".fp-md")?.currentCSSZoom === 1.5`, "the file at the kept size");
      } finally {
        await again.close();
      }
    },
  },
  {
    // a file opened from a link is selected in Files, or listed under Other files when it is outside the session folder, until
    // the session changes it or its ✕; its row shows the file as File, read without the confirmation only while it is
    // still the file that was opened
    name: "changes-opened",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      appendFileSync(path.join(work, ".gitignore"), "ig.txt\n");
      await gitIn(work, ["add", ".gitignore"]);
      await gitIn(work, ["commit", "-q", "-m", "ignore"]);
      writeFileSync(path.join(work, "ig.txt"), "ignored\n");
      const id = await notesWritten(app, work);
      writeFileSync(path.join(app.dir, "outside.txt"), "from outside\n");
      const outside = realpathSync(path.join(app.dir, "outside.txt"));
      const real = realpathSync(work);

      const open = (href) => app.ev(`filePreview.open(${V}, ${JSON.stringify(href)})`);
      const openBrowser = () => fpOpen(app);
      const closeBrowser = () => fpHide(app);
      const openedRows = () => app.ev(`[...${fpSec("other")}.querySelectorAll(".fp-row")].map((r) => r.querySelector(".fp-row-path").textContent)`);
      const openedRow = (label) => `[...${fpSec("other")}.querySelectorAll(".fp-row")].find((r) => r.querySelector(".fp-row-path").textContent === ${JSON.stringify(label)})`;
      const groupRow = (rel) => `[...${FP}.querySelectorAll(".fp-group .fp-row")].find((r) => r.querySelector(".fp-row-path").textContent === ${JSON.stringify(rel)})`;
      const contentShows = (text) => app.check(`${FP}.querySelector(".fp-content").textContent.includes(${JSON.stringify(text)})`, `the file pane to show ${text}`);
      const active = () => app.ev(`[...${FP}.querySelectorAll(".fp-view button.active")].map((b) => b.dataset.view).join()`);
      const stored = () => app.ev(`localStorage.getItem("copilot-sessions.changes.v1")`);
      const confirmShown = `!${FP}.querySelector(".fp-confirm").hidden`;
      const recorded = () => app.ev(`api.changesList(${JSON.stringify(id)}).then((l) => l.opened)`);

      // a file of the session folder without changes: selected in Files, and not in Other files
      const before = await stored();
      await open("README.md");
      await app.check(`${FP}.querySelector(".fp-content .fp-md h1")?.textContent === "work"`, "README.md rendered");
      await app.check(`${FP}.querySelector(".fp-loading").hidden && !!${fpTreeRow("README.md")}?.classList.contains("active")`, "README.md's row selected in Files");
      assert.deepStrictEqual(await openedRows(), [], "the other files after README.md");
      assert.equal(await active(), "file", "File for an opened file");
      assert.equal(await stored(), before, "the stored view unchanged");

      // a changed file: selected in Files too, with the weaker mark in its group
      await open("notes.txt");
      await contentShows("hello");
      await app.check(`${FP}.querySelector(".fp-loading").hidden && !!${fpTreeRow("notes.txt")}?.classList.contains("active") && ${groupRow("notes.txt")}?.classList.contains("current")`, "notes.txt's rows marked");
      assert.deepStrictEqual(await openedRows(), [], "notes.txt is not among the other files");
      assert.equal((await recorded())[0], path.join(real, "notes.txt"), "notes.txt recorded first");

      // a file outside the session folder: after the confirmation it is a row of Other files, by its absolute path
      await open(path.join(app.dir, "outside.txt"));
      await app.check(confirmShown, "the confirmation for outside.txt");
      await app.ev(`${FP}.querySelector('[data-act="allow"]').click()`);
      await contentShows("from outside");
      await app.check(`${FP}.querySelector(".fp-loading").hidden && (${openedRow(outside)})?.classList.contains("active") === true`, "outside.txt's opened row selected");
      assert.deepStrictEqual(await openedRows(), [outside], "the other files");
      await closeBrowser();
      await openBrowser();
      await app.ev(`${openedRow(outside)}.click()`);
      await contentShows("from outside");
      assert.equal(await app.ev(confirmShown), false, "no confirmation for the file that was opened");

      // Diff on a row without a diff: no changes, and the stored view is Diff
      await app.ev(`${FP}.querySelector('.fp-view button[data-view="diff"]').click()`);
      await app.check(`${FP}.querySelector(".fp-diff .fp-msg")?.textContent === "No changes."`, "No changes. for an opened file");
      assert.equal(JSON.parse(await stored()).view, "diff", "stored: Diff");

      // changed: README.md gets its row in Git changes and its colour in Files
      writeFileSync(path.join(work, "README.md"), "# changed\n");
      await app.ev(`${FP}.querySelector('[data-act="refresh"]').click()`);
      await app.check(`${FP}.querySelector(".fp-loading").hidden && !!${groupRow("README.md")}`, "README.md in its group");
      await app.check(`${fpTreeRow("README.md")}.classList.contains("dirty")`, "README.md's colour");
      assert.equal(await app.ev(`${fpTreeRow("README.md")}.querySelector(".fp-tree-state").textContent`), "M", "README.md's letter");

      // deleted: the row says so and stays listed
      await fpSelect(app, "README.md"); // outside.txt is not on show
      rmSync(outside);
      await app.ev(`${openedRow(outside)}.click()`);
      await contentShows("This file is deleted.");
      assert.equal(await active(), "file", "File again for an opened file");
      assert.deepStrictEqual(await openedRows(), [outside], "the deleted file is still listed");

      // ✕ on another row: the file on show stays
      writeFileSync(path.join(app.dir, "third.txt"), "third\n");
      const third = realpathSync(path.join(app.dir, "third.txt"));
      await open(third);
      await app.check(confirmShown, "the confirmation for third.txt");
      await app.ev(`${FP}.querySelector('[data-act="allow"]').click()`);
      await app.check(`${FP}.querySelector(".fp-loading").hidden && !!${openedRow(third)}?.classList.contains("active")`, "third.txt's row selected");
      assert.deepStrictEqual(await openedRows(), [third, outside], "the other files, newest first");
      await app.ev(`${openedRow(outside)}.click()`);
      await contentShows("This file is deleted.");
      await app.ev(`${openedRow(third)}.querySelector(".fp-forget").click()`);
      await app.check(`${FP}.querySelector(".fp-loading").hidden && !${openedRow(third)}`, "third.txt's row to go");
      assert.equal(await app.ev(`${openedRow(outside)}.classList.contains("active")`), true, "outside.txt's row still selected");
      await contentShows("This file is deleted.");

      // ✕ takes it off the list, and the file on show from it off show: nothing is selected
      await app.ev(`${openedRow(outside)}.querySelector(".fp-forget").click()`);
      await app.check(`${FP}.querySelector(".fp-loading").hidden && !${openedRow(outside)}`, "outside.txt's row to go");
      assert.ok(!(await recorded()).includes(outside), "outside.txt no longer recorded");
      await contentShows("Pick a file.");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-name").textContent`), "", "no name");

      // a path on show that now leads outside the session folder: not shown, and its row asks the confirmation, as a
      // link does
      if (process.platform !== "win32") {
        const leadsOut = "This path now leads to a file outside the session folder.";
        const secretShown = `${FP}.textContent.includes("second outside")`;
        await open("ig.txt");
        await contentShows("ignored");
        await app.check(`${fpTreeRow("ig.txt")}?.classList.contains("ignored")`, "ig.txt greyed");
        assert.equal(await app.ev(confirmShown), false, "no confirmation for ig.txt");
        await app.check(`${FP}.querySelector(".fp-loading").hidden && !!${fpTreeRow("ig.txt")}`, "ig.txt's row");
        await fpSelect(app, "README.md");
        await app.ev(`${fpTreeRow("ig.txt")}.click()`); // on show from its row, so watched
        await contentShows("ignored");
        writeFileSync(path.join(app.dir, "second.txt"), "second outside\n");
        const second = realpathSync(path.join(app.dir, "second.txt"));
        rmSync(path.join(work, "ig.txt"));
        symlinkSync(second, path.join(work, "ig.txt"));
        await app.check(`${FP}.querySelector(".fp-content").textContent.includes(${JSON.stringify(leadsOut)}) || ${secretShown}`, "the watcher's read of ig.txt");
        assert.equal(await app.ev(secretShown), false, "the outside file is not shown by the watcher");
        await contentShows(leadsOut);
        assert.equal(await app.ev(confirmShown), false, "no confirmation from the watcher");
        await app.ev(`${fpTreeRow("ig.txt")}.click()`);
        await app.check(confirmShown, "the confirmation for ig.txt's new target");
        assert.equal(await app.ev(`${FP}.querySelector(".fp-confirm-path").textContent`), second, "the confirmation names the file the path leads to");
        assert.equal(await app.ev(secretShown), false, "the outside file is not shown");
        await app.ev(`${FP}.querySelector('[data-act="deny"]').click()`);
        await contentShows(leadsOut);
        assert.equal(await app.ev(secretShown), false, "the outside file is not shown after Cancel");
        // the browser opened again with ig.txt's row selected: an automatic selection shows the note and asks nothing
        await closeBrowser();
        await openBrowser();
        await app.check(`!!${fpTreeRow("ig.txt")}?.classList.contains("active")`, "ig.txt's row selected again");
        await contentShows(leadsOut);
        assert.equal(await app.ev(confirmShown), false, "no confirmation when the browser opens");
        assert.equal(await app.ev(secretShown), false, "the outside file is not shown when the browser opens");
      }

      // the other files are kept for the session
      await open(third);
      await app.check(confirmShown, "the confirmation for third.txt again");
      await app.ev(`${FP}.querySelector('[data-act="allow"]').click()`);
      await app.check(`${FP}.querySelector(".fp-loading").hidden && !!${openedRow(third)}`, "third.txt's row again");
      const listed = await openedRows();
      await closeBrowser();
      await app.reload();
      await openBrowser();
      assert.deepStrictEqual(await openedRows(), listed, "the opened rows after the reload");
    },
  },
  {
    // the Changes panel beside the chat takes only the keys typed in it: Esc and Ctrl+F in the message box are the
    // chat's (the turn stops, the chat's find bar opens, the panel stays), Ctrl+F in a pane is the browser's, Tab
    // leaves the panel, and Esc in it with nothing else to close hides it, the focus on the header's Changes
    name: "changes-panel-keys",
    modes: ["off"],
    scenario: LONG_WAIT_SCENARIO,
    async run(app) {
      writeFileSync(path.join(app.dir, "work", "keys.txt"), "alpha\nbeta\n");
      await app.newSession();
      await app.send("Look around.");
      await app.check(`${V}.busy`, "the turn to run");
      await app.ev(`(() => { const v = ${V}, stop = v.cancel; window.__stops = 0; v.cancel = function () { __stops++; return stop.call(this); }; })()`);
      const key = (target, k, mods = {}) =>
        app.ev(`(() => { const t = ${target}; t.focus(); t.dispatchEvent(new KeyboardEvent("keydown", { key: ${J(k)}, bubbles: true, cancelable: true, ...${J(mods)} })); return true; })()`);
      const bar = `${FP}.querySelector(".find-bar")`;

      await app.ev(`${changesBtn()}.click()`);
      await app.check(`!${FP}.hidden && ${V}.row.contains(${FP}) && ${FP}.querySelector(".fp-loading").hidden`, "the panel beside the chat");
      assert.equal(await app.ev(`${V}.log.checkVisibility() && ${V}.input.checkVisibility()`), true, "the log and the message box stay on screen");
      assert.equal(await app.ev(`filePreview.open(${V}, "keys.txt")`), true);
      await app.check(`${FP}.querySelector(".fp-content").textContent.includes("beta")`, "keys.txt in the panel");

      // Esc in the message box: the turn stops, the panel stays
      await key(`${V}.input`, "Escape");
      await app.check(`!${V}.busy`, "the turn to stop"); // the scripted runtime ends the turn on abort()
      assert.deepStrictEqual(await app.ev(`({ shown: !${FP}.hidden, stops: __stops })`), { shown: true, stops: 1 }, "Esc in the message box stops the turn, the panel stays");

      // Ctrl+F: the chat's bar from the message box, the browser's from its pane
      await key(`${V}.input`, "f", { ctrlKey: true });
      assert.deepStrictEqual(await app.ev(`[${V}.findBar.el.hidden, ${bar}.hidden]`), [false, true], "Ctrl+F in the message box: the chat's find bar");
      await app.ev(`(${V}.findBar.close(), true)`);
      await app.ev(`${FP}.querySelector('.fp-view button[data-view="diff"]').click()`);
      await app.check(`!!${FP}.querySelector(".fp-diff .fp-msg, .fp-diff .dv")`, "the diff pane");
      await key(`${FP}.querySelector(".fp-diff")`, "f", { ctrlKey: true });
      assert.deepStrictEqual(
        await app.ev(`[${V}.findBar.el.hidden, ${bar}.hidden, document.activeElement === ${bar}.querySelector("input")]`),
        [true, false, true],
        "Ctrl+F in the diff pane: the browser's find bar",
      );
      await key(`${bar}.querySelector("input")`, "Escape");
      await app.check(`${bar}.hidden && !${FP}.hidden`, "the browser's bar to close, the panel stays");

      // Tab from the browser's last control leaves it (no trap)
      const last = `[...${FP}.querySelectorAll("button, input, [tabindex]")].filter((e) => e.tabIndex >= 0 && e.checkVisibility()).at(-1)`;
      await app.ev(`(${last}.focus(), true)`);
      assert.equal(await app.ev(`${FP}.contains(document.activeElement)`), true, "the focus on the browser's last control");
      await app.pressTab();
      await frames(app);
      assert.equal(await app.ev(`${FP}.contains(document.activeElement)`), false, "Tab leaves the panel");

      // Ctrl+N typed in the panel reaches the app (a new session)
      await app.ev(`(() => { window.__news = 0; window.__newSession = newSession; window.newSession = () => { __news++; }; })()`);
      await key(`${FP}.querySelector(".fp-diff")`, "n", { ctrlKey: true });
      assert.equal(await app.ev(`(window.newSession = window.__newSession, __news)`), 1, "Ctrl+N in the panel reaches the app");

      // a held Esc (repeat) closes nothing: the find bar stays open, the panel stays
      await key(`${FP}.querySelector(".fp-diff")`, "f", { ctrlKey: true });
      assert.equal(await app.ev(`!${bar}.hidden`), true, "the browser's find bar open");
      await key(`${bar}.querySelector("input")`, "Escape", { repeat: true });
      assert.deepStrictEqual(await app.ev(`[${bar}.hidden, ${FP}.hidden]`), [false, false], "a repeated Esc leaves the find bar and the panel");
      await key(`${bar}.querySelector("input")`, "Escape");
      await app.check(`${bar}.hidden && !${FP}.hidden`, "Esc closes the find bar");

      // Esc in the panel: it hides, the focus goes to the header's Panel button (not the message box: Esc there stops)
      await key(`${FP}.querySelector(".fp-diff")`, "Escape");
      await frames(app);
      assert.deepStrictEqual(
        await app.ev(`({ collapsed: ${V}.row.classList.contains("collapsed"), hidden: ${FP}.hidden, host: filePreview.host === null, focus: document.activeElement === ${V}.panelBtn })`),
        { collapsed: true, hidden: true, host: true, focus: true },
        "Esc in the panel hides it",
      );
    },
  },
  {
    // one browser for the window, in the active session's slot: a session whose slot shows another panel detaches it,
    // one whose slot shows Changes gets it with its own list; quick switches show the list of the session on show
    name: "changes-panel-switch",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const A = await notesWritten(app, work);
      const other = path.join(app.dir, "other");
      mkdirSync(other);
      writeFileSync(path.join(other, "o.txt"), "o\n");
      await gitIn(other, ["init", "-q", "-b", "main"]);
      await gitIn(other, ["add", "o.txt"]);
      await gitIn(other, ["commit", "-q", "-m", "first"]);
      const B = "scripted-other";
      await app.startSession(other);
      await app.check(`!!${VC(B)} && !${VC(B)}.busy`, "the second session");
      await app.ev(`(() => { const v = ${VC(B)}; v.input.value = "Write the notes."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await app.check(`api.changesList(${J(B)}).then((l) => l.repos.length === 1)`, "B's repository to be recorded");
      await app.check(`!${VC(B)}.busy`, "B's turn to end");
      writeFileSync(path.join(other, "b-notes.txt"), "b\n");
      await app.ev(`${VC(B)}.setSlot({ tenant: "activity", hidden: false })`);
      const names = async () => (await fpGroups(app)).map((g) => g.name);

      await activate(app, A);
      await fpOpen(app);
      assert.deepStrictEqual(await names(), ["work"], "A's list");
      await activate(app, B);
      assert.deepStrictEqual(await app.ev(`[${FP}.hidden, filePreview.host === null, ${VC(B)}.row.contains(${FP})]`), [true, true, false], "B shows Activity: the browser is detached");
      await app.ev(`(activate(${J(A)}), activate(${J(B)}), activate(${J(A)}), true)`);
      await fpListed(app);
      await app.ev("new Promise((r) => setTimeout(r, 500))"); // any older answer has come by now
      assert.deepStrictEqual(await names(), ["work"], "A's list after A, B, A");
      assert.equal(await app.ev(`filePreview.host === ${VC(A)} && ${VC(A)}.row.contains(${FP})`), true, "in A's slot");

      // B shows Changes too: the browser moves into B's slot with B's list, and back
      await app.ev(`${VC(B)}.setSlot({ tenant: "changes", hidden: false })`);
      await activate(app, B);
      await app.check(`${VC(B)}.row.contains(${FP}) && !${FP}.hidden && ${FP}.querySelector(".fp-loading").hidden && ${FP}.querySelectorAll(".fp-row").length > 0`, "B's list");
      assert.deepStrictEqual(await names(), ["other"], "B's list in B's slot");
      assert.equal(
        await app.ev(`Math.round(${FP}.getBoundingClientRect().width) === UiState.panelLayout(${VC(B)}.row.clientWidth, ui.changesWidth, "changes").width`),
        true,
        "B's panel at Changes' width",
      );
      await app.ev(`(activate(${J(A)}), activate(${J(B)}), activate(${J(A)}), true)`);
      await fpListed(app);
      await app.ev("new Promise((r) => setTimeout(r, 500))");
      assert.deepStrictEqual(await names(), ["work"], "A's list after A, B, A: B's answer dropped");
      assert.equal(await app.ev(`${VC(A)}.row.contains(${FP}) && !${VC(B)}.row.contains(${FP})`), true, "in A's slot only");
    },
  },
  {
    // Changes' own geometry: below an 840 px row a drawer of the row minus 40 px, above it beside the log at 55 % of
    // the row (the log keeps 480 px); its handle stores Changes' own width, not Activity's
    name: "changes-panel-narrow",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      await notesWritten(app, work);
      writeFileSync(path.join(work, "README.md"), "# changed\n"); // for the Markdown head at the end
      const off = 1280 - (await app.ev(`${V}.row.clientWidth`)); // the sidebar and its handle
      const rowAt = async (w) => {
        await app.resize(w + off, 800);
        await frames(app);
        assert.equal(await app.ev(`${V}.row.clientWidth`), w, "the row's width");
      };
      const geo = () => app.ev(`(() => {
        const v = ${V}, p = ${FP}.getBoundingClientRect(), r = v.row.getBoundingClientRect();
        return { attached: v.row.contains(${FP}) && !${FP}.hidden, narrow: v.isNarrow(), position: getComputedStyle(${FP}).position, width: Math.round(p.width), right: Math.round(r.right - p.right), log: v.log.offsetWidth, close: ${FP}.querySelector('[data-act="close"]').title };
      })()`);
      await rowAt(800);
      await app.ev(`${changesBtn()}.click()`);
      await frames(app);
      assert.deepStrictEqual(await geo(), { attached: true, narrow: true, position: "absolute", width: 760, right: 0, log: 800, close: "Close (Esc)" }, "a drawer of 760 px over the log");
      await rowAt(1400);
      const wide = await geo();
      assert.deepStrictEqual({ ...wide, log: wide.log >= 480 }, { attached: true, narrow: false, position: "relative", width: 770, right: 0, log: true, close: "Hide the changes panel (Esc)" }, `beside the log at 55 %: ${JSON.stringify(wide)}`);
      assert.equal(await app.ev(`document.querySelector('#viewer [data-act="close"]').title`), "Close (Esc)", "the image viewer's ✕ unchanged");
      const panelWidth = await app.ev("ui.panelWidth");
      // the handle dragged 100 px to the left
      await app.ev(`(() => {
        const h = ${V}.panelHandle, r = h.getBoundingClientRect(), x = r.left, y = r.top + r.height / 2;
        const ev = (type, clientX) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, buttons: type === "pointerup" ? 0 : 1, clientX, clientY: y });
        h.dispatchEvent(ev("pointerdown", x));
        document.body.dispatchEvent(ev("pointermove", x - 100));
        document.body.dispatchEvent(ev("pointerup", x - 100));
      })()`);
      await frames(app);
      assert.equal((await geo()).width, 870, "dragged 100 px wider");
      assert.deepStrictEqual(await app.ev(`[ui.changesWidth, JSON.parse(localStorage.getItem(UI_KEY)).changesWidth, ui.panelWidth]`), [870, 870, panelWidth], "Changes' own width stored, Activity's unchanged");

      // the head at the panel's minimum (360 px): a Markdown file shown, the list folded; every control stays inside
      // the panel and the title keeps a readable width
      await rowAt(840);
      await fpOpen(app);
      await fpSelect(app, "README.md");
      await app.ev(`${FP}.querySelector('.fp-view button[data-view="file"]').click()`);
      await app.check(`!${FP}.querySelector('.fp-head [data-act="md"]').hidden`, "the Markdown toggle");
      await frames(app);
      const head = await app.ev(`(() => {
        const p = ${FP}.getBoundingClientRect(), q = (s) => ${FP}.querySelector(s).getBoundingClientRect();
        return { width: Math.round(p.width), close: Math.round(p.right - q('.fp-head [data-act="close"]').right), max: Math.round(p.right - q('.fp-head [data-act="max"]').right), system: Math.round(p.right - q('.fp-head [data-act="system"]').right), title: Math.round(q(".fp-title").width) };
      })()`);
      assert.equal(head.width, 360, `the panel at its minimum: ${JSON.stringify(head)}`);
      assert.ok(head.close >= 0 && head.max >= 0 && head.system >= 0, `» ⤢ ↗ inside the panel: ${JSON.stringify(head)}`);
      assert.ok(head.title >= 80, `the title keeps a readable width: ${JSON.stringify(head)}`);
    },
  },
  {
    // the file list is a 260 px column: ☰ folds it (stored per session) and ‹ › step through the files while it is
    // folded; a panel under 640 px folds it whatever is stored, and ☰ then shows it as an overlay that a pick or Esc closes
    name: "changes-list-column",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const A = await notesWritten(app, work);
      writeFileSync(path.join(work, "README.md"), "# changed\n"); // stays uncommitted
      const other = path.join(app.dir, "other");
      mkdirSync(other);
      const B = "scripted-other";
      await app.startSession(other);
      await app.check(`!!${VC(B)} && !${VC(B)}.busy`, "the second session");
      await app.ev(`${VC(B)}.setSlot({ tenant: "changes", hidden: false })`);
      await activate(app, A);
      await app.resize(1600, 800);
      await fpOpen(app);
      const head = (act) => `${FP}.querySelector('.fp-head [data-act="${act}"]')`;
      const col = () => app.ev(`(() => {
        const l = ${FP}.querySelector(".fp-list"), b = (a) => ${FP}.querySelector('.fp-head [data-act="' + a + '"]');
        return { list: l.checkVisibility(), width: Math.round(l.getBoundingClientRect().width), overlay: getComputedStyle(l).position === "absolute", steps: b("prev").checkVisibility() && b("next").checkVisibility() };
      })()`);
      const stored = async (id) => JSON.parse((await app.ev(`localStorage.getItem(PanelMemory.KEY)`)) ?? "{}")[id]?.listFolded;
      const steps = () => app.ev(`[${head("prev")}.disabled, ${head("next")}.disabled]`);
      assert.equal(await app.ev(`${FP}.offsetWidth >= UiState.CHANGES.listFoldAt`), true, "a panel of 640 px or more");
      assert.deepStrictEqual(await col(), { list: true, width: 260, overlay: false, steps: false }, "the list a 260 px column, no ‹ ›");

      await fpSelect(app, "README.md");
      await app.ev(`${head("list")}.click()`);
      await frames(app);
      assert.deepStrictEqual(await col(), { list: false, width: 0, overlay: false, steps: true }, "☰ folds the list, ‹ › show");
      assert.equal(await stored(A), true, "folded, stored for the session");
      assert.deepStrictEqual(await steps(), [true, false], "‹ disabled on the first file");
      await app.ev(`${head("next")}.click()`);
      await app.check(`${fpRow("notes.txt")}.classList.contains("active") && ${FP}.querySelector(".fp-name").textContent === "notes.txt"`, "› selects the next file, notes.txt");
      assert.deepStrictEqual(await steps(), [false, true], "› disabled on the last file");
      await app.ev(`${head("prev")}.click()`);
      await app.check(`${fpRow("README.md")}.classList.contains("active")`, "‹ selects README.md again");
      await app.ev(`${head("list")}.click()`);
      await frames(app);
      assert.deepStrictEqual(await col(), { list: true, width: 260, overlay: false, steps: false }, "☰ again shows the column");
      assert.equal(await stored(A), false, "unfolded, stored");
      await app.ev(`${head("list")}.click()`);

      // the fold is the session's own: after a reload it is still folded, the other session's is not
      await app.reload();
      await app.check(`!${FP}.hidden && ${V}.row.contains(${FP})`, "the panel after the reload");
      await frames(app);
      assert.deepStrictEqual(await col(), { list: false, width: 0, overlay: false, steps: true }, "still folded after the reload");
      await activate(app, B);
      await app.check(`!${FP}.hidden && ${VC(B)}.row.contains(${FP})`, "the panel in B's slot");
      await frames(app);
      assert.deepStrictEqual(await col(), { list: true, width: 260, overlay: false, steps: false }, "B's list not folded");

      // under 640 px: folded whatever is stored (A's stored value is unfolded now), ☰ shows an overlay
      await activate(app, A);
      await fpListed(app);
      await app.ev(`${head("list")}.click()`);
      assert.equal(await stored(A), false, "A unfolded");
      await app.resize(1280, 800);
      await frames(app);
      assert.equal(await app.ev(`${FP}.offsetWidth < UiState.CHANGES.listFoldAt`), true, "a panel under 640 px");
      assert.deepStrictEqual(await col(), { list: false, width: 0, overlay: false, steps: true }, "folded under 640 px");
      assert.equal(await stored(A), false, "the auto-fold stores nothing");
      await app.ev(`${head("list")}.click()`);
      await frames(app);
      assert.deepStrictEqual(await col(), { list: true, width: 260, overlay: true, steps: true }, "☰ shows the list over the panes");
      await app.ev(`${fpRow("notes.txt")}.click()`);
      await frames(app);
      assert.equal(await app.ev(`${fpRow("notes.txt")}.classList.contains("active")`), true, "notes.txt selected");
      assert.deepStrictEqual(await col(), { list: false, width: 0, overlay: false, steps: true }, "the pick closed the overlay");
      await app.ev(`${head("list")}.click()`);
      await frames(app);
      assert.equal((await col()).overlay, true, "the overlay again");
      await app.ev(`(() => { const f = ${FP}.querySelector(".fp-filter"); f.focus(); f.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); })()`);
      await frames(app);
      assert.deepStrictEqual(await col(), { list: false, width: 0, overlay: false, steps: true }, "Esc closed the overlay");
      assert.equal(await app.ev(`!${FP}.hidden && ${FP}.contains(document.activeElement)`), true, "the panel stays, the focus in it");
      assert.equal(await stored(A), false, "the overlay stores nothing");
    },
  },
  {
    // ⤢ gives Changes the whole row (the message box stays), per session; Esc puts it back beside the log; a card
    // that needs an answer turns it off (stored); the narrow layout has no ⤢
    name: "changes-max",
    modes: ["off"],
    async run(app) {
      await firstTurn(app);
      await app.ev(`${changesBtn()}.click()`);
      await app.check(`!${FP}.hidden && ${V}.row.contains(${FP})`, "the panel beside the chat");
      const maxBtn = `${FP}.querySelector('.fp-head [data-act="max"]')`;
      const state = () => app.ev(`(() => {
        const v = ${V};
        return { log: v.log.checkVisibility(), input: v.input.checkVisibility(), fills: Math.round(${FP}.getBoundingClientRect().width) === v.row.clientWidth, shown: !${FP}.hidden };
      })()`);
      const stored = async () => JSON.parse((await app.ev(`localStorage.getItem(PanelMemory.KEY)`)) ?? "{}")["scripted-work"]?.maximized;
      assert.deepStrictEqual(await state(), { log: true, input: true, fills: false, shown: true }, "side by side");
      const close = `${FP}.querySelector('.fp-head [data-act="close"]').textContent`;
      assert.equal(await app.ev(close), "»", "» hides the panel beside the log");
      await app.ev(`${maxBtn}.click()`);
      await frames(app);
      assert.deepStrictEqual(await state(), { log: false, input: true, fills: true, shown: true }, "⤢: the panel fills the row, the message box stays");
      assert.equal(await stored(), true, "maximised, stored for the session");
      await app.ev(`(() => { ${FP}.focus(); ${FP}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); })()`);
      await frames(app);
      assert.deepStrictEqual(await state(), { log: true, input: true, fills: false, shown: true }, "Esc: side by side again, the panel stays");
      assert.equal(await stored(), false, "not maximised, stored");

      await app.ev(`${maxBtn}.click()`);
      await frames(app);
      assert.equal((await state()).fills, true, "maximised again");
      await app.send("Run both checks.");
      await app.check(`!!${V}.el.querySelector(".perm:not(.done)")`, "a permission card");
      await frames(app);
      assert.deepStrictEqual(await state(), { log: true, input: true, fills: false, shown: true }, "the card puts the log back");
      assert.equal(await shown(app, `${V}.el.querySelector(".perm:not(.done)")`), true, "the card shows");
      assert.equal(await stored(), false, "the card turned maximise off, stored");
      await app.answerPermission();
      await app.idle();

      // ⤢ in a session that follows the default makes its slot state its own: another session's » leaves it
      await app.startSession(app.dir);
      const B = await app.ev(`[...views.keys()].find((id) => id !== "scripted-work") ?? null`);
      assert.ok(B, "a second view");
      const VB = VC(B);
      await app.check(`!${VB}.busy && activeId === ${J(B)}`, "B, active");
      await app.check(`!${FP}.hidden && ${VB}.row.contains(${FP})`, "B shows Changes (the default)");
      assert.equal(await app.ev(`${VB}.slot().own`), false, "B has no slot state of its own");
      await app.ev(`${maxBtn}.click()`);
      await frames(app);
      const recordB = JSON.parse(await app.ev(`localStorage.getItem(PanelMemory.KEY)`))[B];
      assert.deepStrictEqual({ slot: recordB?.slot, maximized: recordB?.maximized }, { slot: { tenant: "changes", hidden: false }, maximized: true }, "⤢ stored B's slot as its own");
      await activate(app, "scripted-work");
      await app.ev(`${FP}.querySelector('.fp-head [data-act="close"]').click()`);
      await frames(app);
      assert.deepStrictEqual(await app.ev("ui.slotDefault"), { tenant: "changes", hidden: true }, "» in A hid the default");
      await activate(app, B);
      assert.deepStrictEqual(
        await app.ev(`({ shown: !${FP}.hidden && ${VB}.row.contains(${FP}), log: ${VB}.log.checkVisibility(), max: ${VB}.row.classList.contains("changes-max") })`),
        { shown: true, log: false, max: true },
        "B still shows Changes, maximised",
      );
      await activate(app, "scripted-work");

      await app.resize(900, 800);
      await frames(app);
      await app.ev(`${FP}.hidden && ${changesBtn()}.click()`);
      await app.check(`!${FP}.hidden && ${V}.isNarrow()`, "the drawer");
      assert.equal(await app.ev(`${maxBtn}.checkVisibility()`), false, "no ⤢ in the narrow layout");
      assert.equal(await app.ev(close), "✕", "✕ closes the drawer");
    },
  },
  {
    // Both needs a panes area of 720 px: narrower, the button is disabled and the diff shows; the stored view stays
    // Both and comes back with the room
    name: "changes-both-room",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      await notesWritten(app, work);
      writeFileSync(path.join(work, "README.md"), "# changed\n");
      await app.resize(FP_WIDE, 800);
      await fpOpen(app);
      await fpSelect(app, "README.md");
      await app.ev(`${FP}.querySelector('.fp-view button[data-view="both"]').click()`);
      const state = () => app.ev(`(() => {
        const b = ${FP}.querySelector('.fp-view button[data-view="both"]');
        return {
          disabled: b.disabled, title: b.title,
          diff: ${FP}.querySelector(".fp-diff").checkVisibility(), file: ${FP}.querySelector(".fp-content").checkVisibility(),
          active: ${FP}.querySelector(".fp-view button.active")?.dataset.view, stored: JSON.parse(localStorage.getItem("copilot-sessions.changes.v1")).view,
          room: ${FP}.querySelector(".fp-panes").offsetWidth >= UiState.CHANGES.bothMin,
        };
      })()`);
      await frames(app);
      assert.deepStrictEqual(await state(), { disabled: false, title: "", diff: true, file: true, active: "both", stored: "both", room: true }, "Both with room");
      await app.resize(1280, 800);
      await frames(app);
      assert.deepStrictEqual(await state(), { disabled: true, title: "Needs a wider panel", diff: true, file: false, active: "diff", stored: "both", room: false }, "no room: the diff, Both disabled");
      await app.resize(FP_WIDE, 800);
      await frames(app);
      assert.deepStrictEqual(await state(), { disabled: false, title: "", diff: true, file: true, active: "both", stored: "both", room: true }, "room again: both panes");
    },
  },
  {
    // each session keeps its own browser: A's commit, filter and diff scroll come back after B had the panel; after a
    // restart (a change since the last switch kept too) the selection and the filter, read once the session is open
    // (no ⟳); a link in A's chat wins over A's stored selection; deleting B while it is shown detaches the browser and
    // drops B's record
    name: "changes-memory",
    modes: ["off"],
    scenario: CHANGES_SCENARIO,
    async run(app) {
      const work = await changesRepo(app);
      const A = await notesWritten(app, work);
      writeFileSync(path.join(work, "b.txt"), Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
      await gitIn(work, ["add", "b.txt"]);
      await gitIn(work, ["commit", "-q", "-m", "second"]);
      const B = randomUUID(); // main deletes only a session with a UUID: the runtime names it after its folder
      const other = path.join(app.dir, B);
      mkdirSync(other);
      writeFileSync(path.join(other, "o.txt"), "o\n");
      await gitIn(other, ["init", "-q", "-b", "main"]);
      await gitIn(other, ["add", "o.txt"]);
      await gitIn(other, ["commit", "-q", "-m", "first"]);
      await app.startSession(other);
      await app.check(`!!${VC(B)} && !${VC(B)}.busy`, "the second session");
      await app.ev(`(() => { const v = ${VC(B)}; v.input.value = "Write the notes."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await app.check(`api.changesList(${J(B)}).then((l) => l.repos.length === 1)`, "B's repository to be recorded");
      await app.check(`!${VC(B)}.busy`, "B's turn to end");
      writeFileSync(path.join(other, "o.txt"), "o changed\n"); // stays uncommitted
      await app.ev(`${VC(B)}.setSlot({ tenant: "changes", hidden: false })`);
      await app.resize(1600, 800);
      await activate(app, A);
      await fpOpen(app);
      const filter = `${FP}.querySelector(".fp-filter")`;
      const typeFilter = (a, text) => a.ev(`(() => { const f = ${filter}; f.value = ${J(text)}; f.dispatchEvent(new Event("input")); })()`);
      const diffLines = `${FP}.querySelectorAll(".fp-diff .dv-line").length > 100`;
      const stored = async (a) => JSON.parse((await a.ev(`localStorage.getItem(PanelMemory.KEY)`)) ?? "{}");

      // A: b.txt's commit, the filter "txt", the diff scrolled
      await app.ev(`${fpArrow("b.txt")}.click()`);
      await app.check(`!!${fpCommitsOf("b.txt")}?.querySelector(".fp-commit")`, "b.txt's commits");
      await app.ev(`${fpCommitsOf("b.txt")}.querySelector(".fp-commit").click()`);
      await app.check(`${fpCommitsOf("b.txt")}.querySelector(".fp-commit").classList.contains("active") && ${diffLines}`, "b.txt's commit diff");
      await typeFilter(app, "txt");
      const top = await app.ev(`(() => { const d = ${FP}.querySelector(".fp-diff"); d.scrollTop = 1000; return d.scrollTop; })()`);
      assert.ok(top > 500, `the diff scrolled: ${top}`);
      await frames(app); // its scroll event

      // B (Changes too): its own list, no filter; another file selected there
      await activate(app, B);
      await app.check(`${VC(B)}.row.contains(${FP}) && !${FP}.hidden && ${FP}.querySelector(".fp-loading").hidden && !!${fpRow("o.txt")}`, "B's list");
      assert.equal(await app.ev(`${filter}.value`), "", "B has no filter");
      await fpSelect(app, "o.txt");

      // back to A: its commit, its filter, its diff at the same place
      await activate(app, A);
      await app.check(
        `${VC(A)}.row.contains(${FP}) && !!${fpCommitsOf("b.txt")}?.querySelector(".fp-commit.active") && ${diffLines} && Math.abs(${FP}.querySelector(".fp-diff").scrollTop - ${top}) <= 2`,
        "A's commit, its diff where it was",
      );
      assert.equal(await app.ev(`${filter}.value`), "txt", "A's filter");
      assert.equal(await app.ev(`${FP}.querySelector(".fp-error").hidden`), true, "no error");

      // a change after the switch, then the app closes while A shows the panel: kept too
      await typeFilter(app, "b.t");
      await app.close({ keep: true });
      const again = await launch({ scenario: CHANGES_SCENARIO, dir: app.dir, width: 1600 });
      try {
        for (const [id, cwd] of [[B, other], [A, work]]) await again.ev(`openSession({ sessionId: ${J(id)}, cwd: ${J(cwd)} })`, "the session to reopen");
        await again.check(`(() => { const v = ${VC(A)}; return v && !v.busy && !v.resuming; })()`, "A reopened");
        // the list was read once A was open: no "Unknown session", no ⟳
        await again.check(`filePreview.host === ${VC(A)} && ${FP}.querySelector(".fp-loading").hidden && ${fpRow("b.txt")}?.classList.contains("current") && ${diffLines}`, "A's commit after the restart");
        assert.equal(await again.ev(`${filter}.value`), "b.t", "A's filter after the restart");
        assert.equal(await again.ev(`${FP}.querySelector(".fp-error").hidden`), true, "no error after the restart");

        // a link in A's chat while A's memory holds b.txt's commit: the link wins
        await typeFilter(again, "");
        await fpHide(again);
        assert.ok((await stored(again))[A]?.sel?.key?.includes("b.txt"), "A's memory holds b.txt");
        await again.ev(`${V}.log.querySelector('.diff-path[data-path="notes.txt"]').click()`);
        await again.check(`!${FP}.hidden && ${FP}.querySelector(".fp-name").textContent === "notes.txt" && ${FP}.querySelector(".fp-content").textContent.includes("hello")`, "notes.txt from the link");
        await fpListed(again);
        await again.ev("new Promise((r) => setTimeout(r, 500))"); // the restore's answers have come by now
        assert.deepStrictEqual(
          await again.ev(`({ name: ${FP}.querySelector(".fp-name").textContent, view: ${FP}.querySelector(".fp-view button.active")?.dataset.view, row: !!${fpTreeRow("notes.txt")}?.classList.contains("active"), text: ${FP}.querySelector(".fp-content").textContent.includes("hello") })`),
          { name: "notes.txt", view: "file", row: true, text: true },
          "the link wins over A's stored selection",
        );

        // B deleted while it is shown: the browser detaches (A's panel is hidden) and B's record goes
        await fpHide(again);
        await activate(again, B);
        await again.check(`filePreview.host === ${VC(B)} && ${FP}.querySelector(".fp-loading").hidden`, "the browser in B's slot");
        assert.ok(B in (await stored(again)), "B has a record");
        await again.ev(`(() => { window.confirm = () => true; window.__deleted = deleteSessionFlow({ sessionId: ${J(B)}, cwd: ${J(other)}, title: "t" }); })()`);
        await again.check(`!views.has(${J(B)})`, "B's view to go");
        await again.ev(`window.__deleted`);
        assert.equal(await again.ev(`filePreview.host === null && ${FP}.hidden`), true, "detached");
        assert.equal(B in (await stored(again)), false, "B's record gone from the stored JSON");
        assert.equal(A in (await stored(again)), true, "A's record stays");
      } finally {
        await again.close();
      }
    },
  },
  {
    // replies from sub-sessions wait in their own list until approved (messages as main sends them: fromChild)
    name: "held-replies",
    modes: ["off"],
    sessionId: HISTORY_ID, // the switch is stored per session id; main accepts only a UUID
    async run(app) {
      const V = `views.get(${JSON.stringify(HISTORY_ID)})`;
      await firstTurn(app);
      const child = (id, from, text = "first\nmore") => app.ev(`${V}.incoming(${JSON.stringify({ from, text, prompt: `P-${id}`, deliveryId: id, fromChild: true, wake: true })})`);
      const rows = () => app.ev(`${V}.el.querySelectorAll(".held-row").length`);
      const shownEl = (sel) => app.ev(`(() => { const e = ${V}.el.querySelector(${JSON.stringify(sel)}); return !!e && !e.hidden && e.offsetParent !== null; })()`);
      const status = () => app.ev(`${V}.statusEl.textContent`);
      const queued = () => app.ev(`${V}.queue.map((i) => i.prompt)`);
      const clickIn = (sel, i = 0) => app.ev(`${V}.el.querySelectorAll(${JSON.stringify(sel)})[${i}].click()`);

      // 1. two replies are held, not queued
      await child("h1", "docs-9f8e7d");
      await child("h2", "tests-41ac0b");
      await frames(app);
      assert.equal(await rows(), 2, "two held rows");
      assert.equal(await app.ev(`${V}.el.querySelector(".held-from").textContent`), "docs-9f8e7d");
      assert.equal(await app.ev(`${V}.el.querySelector(".held-text").textContent`), "first");
      assert.equal(await shownEl(".queue-strip"), false, "the queue stays hidden");
      assert.equal(await status(), "2 messages waiting for approval");
      assert.equal(await app.ev(`document.querySelector(".item.active .held-mark")?.textContent ?? null`), "⏸ 2");
      assert.equal(await shownEl(".held-switch"), true, "the switch shows with held replies");
      // 2. a redelivery is ignored
      await child("h1", "docs-9f8e7d");
      assert.equal(await rows(), 2, "a redelivered held message adds no row");
      // the row expands to the full text (plain text) and back
      await clickIn(".held-text");
      assert.equal(await app.ev(`${V}.el.querySelector(".held-text").textContent`), "first\nmore");
      await clickIn(".held-text");
      assert.equal(await app.ev(`${V}.el.querySelector(".held-text").textContent`), "first");
      // 3. a message that is not from a child goes the old way
      await app.ev(`${V}.setBusy(true)`);
      await app.ev(`${V}.incoming({ from: "relay", text: "note", prompt: "P-note", deliveryId: "n1", wake: true })`);
      assert.equal(await rows(), 2);
      assert.deepEqual(await queued(), ["P-note"]);
      await app.ev(`${V}.queue.length = 0; ${V}.renderQueue(); ${V}.setBusy(false)`);
      // 4. approve the second one: a turn starts
      await clickIn(".held-approve", 1);
      await app.check(`${V}.log.querySelectorAll(":scope > .msg.relay").length === 1`, "the approved reply's turn");
      assert.equal(await rows(), 1);
      assert.equal(await app.ev(`${V}.log.querySelector(":scope > .msg.relay .from").textContent`), "from tests-41ac0b");
      await app.answerPermission(); // the scenario's second prompt asks once
      await app.idle();
      // 5. approving while busy queues it, delivered after the turn
      await app.ev(`${V}.setBusy(true)`);
      await clickIn(".held-approve", 0);
      assert.equal(await rows(), 0);
      assert.equal(await app.ev(`${V}.el.querySelector(".queue-from").textContent`), "from docs-9f8e7d:");
      assert.deepEqual(await queued(), ["P-h1"]);
      await app.ev(`${V}.setBusy(false)`);
      await app.check(`${V}.queue.length === 0 && ${V}.log.querySelectorAll(":scope > .msg.relay").length === 2`, "the queued reply's turn");
      await app.idle();
      // 6. discard
      await child("h3", "docs-9f8e7d");
      await clickIn(".held-discard");
      assert.equal(await rows(), 0);
      assert.ok((await app.ev(`${V}.log.textContent`)).includes("Discarded a reply from docs-9f8e7d."));
      // 7. the switch off moves everything to the queue, in order; later ones go straight there
      await app.ev(`${V}.setBusy(true)`);
      await child("h4", "docs-9f8e7d");
      await child("h5", "tests-41ac0b");
      await app.ev(`${V}.el.querySelector('.held-switch[data-kind="child"]').click()`);
      await app.check(`${V}.holdOn.child === false`, "the switch off");
      await frames(app);
      assert.equal(await shownEl(".held"), false, ".held hidden");
      assert.deepEqual(await queued(), ["P-h4", "P-h5"]);
      await child("h6", "docs-9f8e7d");
      assert.deepEqual(await queued(), ["P-h4", "P-h5", "P-h6"]);
      assert.equal(await rows(), 0);
      await app.ev(`${V}.el.querySelector('.held-switch[data-kind="child"]').click()`);
      await app.check(`${V}.holdOn.child === true`, "the switch on");
      assert.deepEqual(await queued(), ["P-h4", "P-h5", "P-h6"], "nothing moves back");
      await app.ev(`${V}.queue.length = 0; ${V}.renderQueue(); ${V}.setBusy(false)`);
      // 8. the wait note after a long wait
      await app.ev(`${V}.setBusy(true)`);
      await child("h7", "docs-9f8e7d");
      await app.ev(`(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 61000; })()`);
      await clickIn(".held-approve");
      await app.ev(`Date.now = window.__realNow`);
      const [prompt] = await queued();
      assert.ok(prompt.endsWith("call list_sessions for their current state.)"), prompt);
      await app.ev(`${V}.queue.length = 0; ${V}.renderQueue(); ${V}.setBusy(false)`);
      // 9. a dead parent: approving is off, discarding still works
      await child("h8", "docs-9f8e7d");
      await app.ev(`${V}.markDead({ code: 1, signal: null, stderr: "" })`);
      await frames(app);
      assert.equal(await app.ev(`${V}.el.querySelector(".held-approve").disabled`), true);
      assert.equal(await app.ev(`${V}.el.querySelector(".held-discard").disabled`), false);
      // the discard of a dead view does not reach the broker (the harness has no relay client): the id is kept, and a
      // redelivery is dropped, not held again
      await clickIn(".held-discard");
      assert.equal(await rows(), 0);
      assert.equal(await app.ev(`${V}.discarded.has("h8")`), true, "the unconfirmed discard is remembered");
      await child("h8", "docs-9f8e7d");
      assert.equal(await rows(), 0, "a redelivered discarded reply is not held again");
      assert.equal(await app.ev(`${V}.discarded.has("h8")`), true, "still unconfirmed");
    },
  },
  {
    // held messages of every kind (parent order, other session, relay-GUI user, child): one list and one switch each
    name: "held-kinds",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const V = `views.get(${JSON.stringify(HISTORY_ID)})`;
      await firstTurn(app);
      // the harness has no relay client (and window.api is frozen): the view's acknowledgement is recorded instead
      await app.ev(`(() => { window.__acks = []; ${V}.ackDiscarded = (id) => window.__acks.push(id); })()`);
      const send = (m) => app.ev(`${V}.incoming(${JSON.stringify({ wake: true, ...m })})`);
      const held = (kind, id, from, text = "do x") => send({ from, text, prompt: `P-${id}`, deliveryId: id, ...(kind === "child" ? { fromChild: true } : { heldAs: kind }), ...(kind === "user" ? { human: true } : {}) });
      const shownEl = (sel) => app.ev(`(() => { const e = ${V}.el.querySelector(${JSON.stringify(sel)}); return !!e && !e.hidden && e.offsetParent !== null; })()`);
      const head = (kind) => app.ev(`${V}.el.querySelector('.held-group[data-kind="${kind}"] .held-head')?.textContent ?? null`);
      const kinds = () => app.ev(`[...${V}.el.querySelectorAll(".held-group")].map((g) => g.dataset.kind)`);
      const queued = () => app.ev(`${V}.queue.map((i) => i.prompt)`);
      const relays = () => app.ev(`${V}.log.querySelectorAll(":scope > .msg.relay").length`);
      const click = (sel) => app.ev(`${V}.el.querySelector(${JSON.stringify(sel)}).click()`);
      const switchEl = (kind) => `.held-switch[data-kind="${kind}"]`;
      const reset = () => app.ev(`${V}.queue.length = 0; ${V}.renderQueue(); ${V}.setBusy(false)`);

      // the switch row before anything is held: the child switch is first in the DOM; user shows, parent does not
      assert.equal(await app.ev(`${V}.el.querySelector("input.held-switch").dataset.kind`), "child");
      assert.equal(await shownEl(switchEl("user")), true, "the user switch shows in a session without relatives");
      assert.equal(await shownEl(switchEl("parent")), false, "no parent, no parent switch");
      assert.equal(await app.ev(`${V}.holdBar.textContent.trim().startsWith("Approve:")`), true);

      // 1. an order from the parent and a message of another session are held, no turn starts
      await held("parent", "p1", "lead");
      await held("other", "o1", "api-77e2");
      await frames(app);
      assert.deepEqual(await kinds(), ["parent", "other"]);
      assert.equal(await head("parent"), "Orders from parent (1)");
      assert.equal(await head("other"), "Other sessions (1)");
      assert.equal(await shownEl(".queue-strip"), false, "the queue is empty");
      assert.equal(await relays(), 0, "no turn started");
      assert.equal(await app.ev(`${V}.statusEl.textContent`), "2 messages waiting for approval");
      assert.equal(await app.ev(`document.querySelector(".item.active .held-mark")?.textContent ?? null`), "⏸ 2");
      assert.equal(await shownEl(switchEl("parent")), true, "the parent switch shows with a held order");

      // 2. the first task of a sub-session has no mark and no delivery id: it is not held, a turn starts (it asks a
      // permission, so the turn runs on: "a turn is running" for the user message below)
      await send({ from: "lead", text: "task", prompt: "P-task" });
      await app.check(`${V}.log.querySelectorAll(":scope > .msg.relay").length === 1 && ${V}.prompting`, "the task's turn");
      assert.equal((await kinds()).length, 2, "nothing else was held");
      // a message of the user during that turn is held (as u3 of step 5, it is approved there)
      await held("user", "u3", "user", "hi");
      assert.equal(await head("user"), "Your messages (1)");
      await app.answerPermission();
      await app.idle();

      // 3. a reply of a child adds a group; the DOM order is parent, other, user, child
      await held("child", "c1", "docs-9f8e7d");
      await frames(app);
      assert.deepEqual(await kinds(), ["parent", "other", "user", "child"]);

      // 4. approve the order: its turn starts, the bubble names the sender, the other lists stay
      await click('.held-group[data-kind="parent"] .held-approve');
      await app.check(`${V}.log.querySelectorAll(":scope > .msg.relay").length === 2`, "the approved order's turn");
      assert.equal(await app.ev(`[...${V}.log.querySelectorAll(":scope > .msg.relay .from")].at(-1).textContent`), "from lead");
      await app.idle();
      assert.deepEqual(await kinds(), ["other", "user", "child"]);
      assert.equal(await head("other"), "Other sessions (1)");
      assert.equal(await head("child"), "Replies from sub-sessions (1)");
      assert.equal(await shownEl(switchEl("parent")), false, "the parent switch hides again");

      // 5. messages of the user: without a turn they go to the queue, a replayed one is held, approving keeps `human`
      await app.ev(`${V}.setBusy(true)`);
      await held("user", "u1", "user", "hi 1");
      assert.deepEqual(await queued(), ["P-u1"], "no turn running: not held");
      await app.ev(`${V}.queue.length = 0; ${V}.renderQueue()`);
      await send({ from: "user", human: true, heldAs: "user", deliveryId: "u2", replayed: true, prompt: "P-u2", text: "hi 2" });
      assert.equal(await head("user"), "Your messages (2)", "a replayed message is held");
      await click('.held-group[data-kind="user"] .held-approve'); // u3, the older one
      assert.deepEqual(await queued(), ["P-u3"]);
      assert.equal(await app.ev(`${V}.queue[0].human`), true, "the approved message keeps human");
      await reset();

      // 6. discard: the row is gone, the line names the sender, the broker is told
      await click('.held-group[data-kind="other"] .held-discard');
      assert.equal(await head("other"), null);
      assert.equal(await app.ev(`${V}.log.textContent.trim().endsWith("Discarded a message from api-77e2.")`), true);
      assert.deepEqual(await app.ev(`window.__acks`), ["o1"]);

      // 7. a switch off moves only its own kind into the queue; on moves nothing back
      await app.ev(`${V}.setBusy(true)`);
      await held("other", "o2", "api-77e2");
      await click(switchEl("other"));
      await app.check(`${V}.holdOn.other === false`, "the other switch off");
      assert.deepEqual(await app.ev(`api.getHoldReplies(${JSON.stringify(HISTORY_ID)})`), { child: true, parent: true, other: false, user: true }, "main stored the switch");
      assert.deepEqual(await queued(), ["P-o2"]);
      assert.deepEqual(await kinds(), ["user", "child"], "the child reply is still held");
      await held("other", "o3", "api-77e2");
      assert.deepEqual(await queued(), ["P-o2", "P-o3"], "a new message goes to the queue");
      await click(switchEl("other"));
      await app.check(`${V}.holdOn.other === true`, "the other switch on");
      assert.equal((await app.ev(`api.getHoldReplies(${JSON.stringify(HISTORY_ID)})`)).other, true, "main stored it on again");
      assert.deepEqual(await queued(), ["P-o2", "P-o3"], "nothing moves back");
      await reset();
    },
  },
  {
    // the session's prompt reaches its Copilot through the instructions folder (the scripted runtime records the
    // options of every create, resume and options.update with the instructions they named): on creation, live after
    // a change (options.update, no restart: design 4.5), in a fork; a delete drops the own
    // part, and no folder outlives the sessions. The session id is a UUID: main takes only those for setPrompt and
    // forks.
    name: "prompt-applied",
    modes: ["off"],
    sessionId: HISTORY_ID,
    settings: { promptDefault: "D" },
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const V = `views.get(${id})`;
      const work = path.join(app.dir, "work");
      const userData = path.join(app.dir, "config", "copilot-relay-desktop");
      const starts = () => startsOf(app, HISTORY_ID);
      const lastStart = () => starts().at(-1)?.instructions;
      const ownParts = () => {
        try {
          return JSON.parse(readFileSync(path.join(userData, "session-prompts.json"), "utf8"));
        } catch {
          return {};
        }
      };
      const userMessages = () => app.ev(`${V}.log.querySelectorAll(":scope > .msg.user").length`);

      // 1. a new session starts with the default part and its own part
      await app.newSession({ own: "O1" });
      assert.deepEqual(starts().map((s) => s.kind), ["create"]);
      assert.deepEqual(lastStart(), ["D\n\nO1"]);
      assert.equal(ownParts()[HISTORY_ID], "O1");
      await app.send("Look around.");
      await app.idle();
      const n = starts().length;
      // 2. the same text: nothing restarts
      assert.deepEqual(await app.ev(`api.setPrompt(${id}, "O1")`), { unchanged: true });
      assert.equal(starts().length, n, "no new start for an unchanged prompt");
      assert.equal(await app.ev(`${V}.dead`), false);
      // 3. a new text: the open session gets it live (options.update), its view stays as it is
      assert.deepEqual(await app.ev(`api.setPrompt(${id}, "O2")`), { applied: true });
      assert.deepEqual(starts().slice(n).map((s) => s.kind), ["update"], "one options.update, no restart");
      assert.deepEqual(lastStart(), ["D\n\nO2"]);
      assert.equal(await app.ev(`${V}.dead`), false);
      assert.equal(await userMessages(), 1, "the chat keeps the earlier turn");
      // 4. a fork keeps the own part (Copilot forks its stored history: the runtime's native fork); opened, its resume
      // carries the prompt
      const fork = await app.ev(`api.forkSession(${id}, { ordinal: 1, text: "Look around.", where: "afterReply" })`);
      assert.notEqual(fork.sessionId, HISTORY_ID);
      assert.equal(ownParts()[fork.sessionId], "O2");
      const F = `views.get(${JSON.stringify(fork.sessionId)})`;
      await app.ev(`openSession({ sessionId: ${JSON.stringify(fork.sessionId)}, cwd: ${JSON.stringify(work)} })`, "the fork to open");
      await app.check(`${F} && !${F}.resuming && !${F}.dead`, "the fork's view");
      assert.deepEqual(startsOf(app, fork.sessionId).map((s) => [s.kind, s.instructions]), [["resume", ["D\n\nO2"]]]);
      // 5. deleting the fork drops its own part
      const deleted = await app.ev(`api.deleteSession(${JSON.stringify(fork.sessionId)})`);
      assert.ok(!deleted?.refused, JSON.stringify(deleted));
      assert.equal(fork.sessionId in ownParts(), false);
      assert.equal(ownParts()[HISTORY_ID], "O2");
      // 6. no prompt folder outlives the processes
      const run = path.join(userData, "session-prompts", "run");
      assert.ok(readdirSync(run).length > 0, "the open session's folder exists while it runs");
      await app.close({ keep: true });
      try {
        assert.deepEqual(readdirSync(run), []);
      } finally {
        rmSync(app.dir, { recursive: true, force: true });
      }
    },
  },
  {
    // a new session opens the prompt editor in #prompt-dialog: the default part folded and read-only, a template
    // picked into an empty text area at once, one picked over typed text only after the inline question; Ctrl+Enter
    // starts the session with the text, Cancel starts nothing
    name: "new-session-prompt",
    modes: ["off"],
    settings: { promptDefault: "D", promptTemplates: [{ id: "t1", name: "Rev", text: "Review only." }] },
    async run(app) {
      const work = path.join(app.dir, "work");
      const starts = () => startsOf(app, "scripted-work");
      const D = `document.querySelector("#prompt-dialog")`;
      const own = () => app.ev(`${D}.querySelector(".pe-own").value`);
      const pick = (id) => app.ev(`(() => { const s = ${D}.querySelector(".pe-template"); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      const asking = () => app.ev(`(() => { const a = ${D}.querySelector(".pe-ask"); return !!a && !a.hidden && a.getClientRects().length > 0; })()`);
      const opened = () => app.check(`${D}.open`, "the prompt dialog");

      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await opened();
      assert.equal(await app.ev(`${D}.querySelector("h2").textContent`), "New session");
      assert.equal(await app.ev(`${D}.querySelector(".folder-path").textContent`), work);
      assert.equal(await app.ev(`document.querySelector("#prompt-ok").textContent`), "Start");
      // the folds: the default part, read-only; no child part for a new session
      const folds = await app.ev(`[...${D}.querySelectorAll("details")].map((d) => [d.querySelector("summary").textContent, d.querySelector("pre")?.textContent ?? null, d.open])`);
      assert.deepEqual(folds, [["Default (from Settings)", "D", false]]);
      assert.equal(await app.ev(`${D}.textContent.includes("Working with the parent")`), false);
      // a template into the empty text area: at once
      await pick("t1");
      assert.equal(await own(), "Review only.");
      assert.equal(await asking(), false);
      // over typed text: the inline question, and Keep leaves the text
      await app.ev(`(() => { const t = ${D}.querySelector(".pe-own"); t.value += " Be brief."; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await pick("t1");
      assert.equal(await asking(), true, "the Replace/Keep question");
      assert.equal(await own(), "Review only. Be brief.");
      await app.ev(`${D}.querySelector(".pe-keep").click()`);
      assert.equal(await asking(), false);
      assert.equal(await own(), "Review only. Be brief.");
      // Ctrl+Enter starts the session with the default part and the text
      await app.ev(`${D}.querySelector(".pe-own").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }))`);
      await app.ev(`window.__newSession`, "newSession to return");
      await app.check(`(() => { const v = views.get("scripted-work"); return v && !v.busy; })()`, "the new session");
      assert.equal(await app.ev(`${D}.open`), false);
      assert.deepEqual(starts().at(-1)?.instructions, ["D\n\nReview only. Be brief."]);
      // Cancel: no process, no view
      const n = starts().length;
      const shown = await app.ev(`views.size`);
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await opened();
      await app.ev(`${D}.querySelector(".pe-own").value = "Never."`);
      await app.ev(`document.querySelector("#prompt-cancel").click()`);
      await app.ev(`window.__newSession`, "newSession to return");
      assert.equal(await app.ev(`${D}.open`), false);
      await new Promise((r) => setTimeout(r, 500)); // a start would have written its entry by now
      assert.equal(starts().length, n, "no Copilot started");
      assert.equal(await app.ev(`views.size`), shown, "no view");
    },
  },
  {
    // the new-session dialog shows its folder with a Change… button; the folder it holds at Start is the session's
    name: "new-session-folder",
    modes: ["off"],
    async run(app) {
      const work = path.join(app.dir, "work");
      const other = path.join(app.dir, "other");
      const gone = path.join(app.dir, "gone");
      mkdirSync(other, { recursive: true });
      mkdirSync(gone, { recursive: true });
      const D = `document.querySelector("#prompt-dialog")`;
      const opened = () => app.check(`${D}.open`, "the prompt dialog");
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await opened();
      assert.equal(await app.ev(`document.querySelector("#prompt-title").textContent`), "New session");
      assert.equal(await app.ev(`${D}.querySelector(".folder-path").textContent`), work);
      assert.equal(await app.ev(`${D}.querySelector(".folder-change").textContent`), "Change…");
      assert.equal(await app.ev(`${D}.querySelector(".folder-change").disabled`), false);
      await app.ev(`${D}.querySelector(".folder-row")._row.set(${JSON.stringify(other)})`);
      assert.equal(await app.ev(`${D}.querySelector(".folder-path").textContent`), other);
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.ev(`window.__newSession`, "newSession to return");
      assert.equal(await app.ev(`${D}.open`), false);
      assert.equal(await app.ev(`[...views.values()].at(-1).cwd`), other, "the session runs in the changed folder");
      // a folder removed before Start: the dialog stays open, says why, and Start can be pressed again
      const shown = await app.ev(`views.size`);
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await opened();
      await app.ev(`${D}.querySelector(".folder-row")._row.set(${JSON.stringify(gone)})`);
      rmSync(gone, { recursive: true });
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.check(`${D}.querySelector("#prompt-note").textContent.startsWith("Could not start the session:")`, "the start error in the dialog");
      assert.equal(await app.ev(`${D}.querySelector("#prompt-note").textContent`), `Could not start the session: Folder does not exist: ${gone}`);
      assert.equal(await app.ev(`${D}.open`), true, "the dialog stays open");
      assert.equal(await app.ev(`${D}.querySelector(".folder-change").disabled`), false, "Change… can be used again");
      assert.equal(await app.ev(`document.querySelector("#prompt-ok").disabled`), false);
      await app.ev(`document.querySelector("#prompt-cancel").click()`);
      await app.ev(`window.__newSession`, "newSession to return");
      assert.equal(await app.ev(`views.size`), shown, "no view");
    },
  },
  {
    // a start that fails (a Copilot command that does not exist) keeps the new-session dialog open with the text and
    // says why in it; Cancel then starts nothing
    name: "new-session-start-error",
    modes: ["off"],
    settings: { copilotCommand: "/nonexistent/copilot-ui-check" },
    async run(app) {
      const work = path.join(app.dir, "work");
      const D = `document.querySelector("#prompt-dialog")`;
      const shown = await app.ev(`views.size`);
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await app.check(`${D}.open`, "the prompt dialog");
      await app.ev(`(() => { const t = ${D}.querySelector(".pe-own"); t.value = "Keep me."; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.check(`${D}.querySelector("#prompt-note").textContent.startsWith("Could not start the session:")`, "the start error in the dialog");
      const note = await app.ev(`${D}.querySelector("#prompt-note").textContent`);
      // cmd.exe ends with an ordinary exit code for a program that is not there, so on Windows the app cannot tell it
      // from a command that stopped by itself: its hint names both (copilot-command.mjs, stoppedHint)
      assert.match(note, WIN ? /The command stopped \(see above\)\. Check that the program is installed/ : /The program was not found, or cannot be run\./);
      // so the note must carry cmd's own message on the line after its exit code: that says what is missing (in the
      // display language of Windows, so only that there is one: "The system cannot find the path specified." in
      // English). The runtime module words the exit (copilot-runtime.mjs)
      if (WIN) assert.match(note, /the process ended before it printed its port \(exit code 1\)\n\S/);
      assert.match(note, /This is the command from Settings\./);
      assert.equal(await app.ev(`${D}.open`), true, "the dialog stays open");
      assert.equal(await app.ev(`${D}.querySelector(".pe-own").value`), "Keep me.");
      assert.equal(await app.ev(`document.querySelector("#prompt-ok").disabled`), false, "Start can be pressed again");
      assert.equal(await app.ev(`${D}.querySelector("#prompt-note").classList.contains("err")`), true);
      await app.ev(`document.querySelector("#prompt-cancel").click()`);
      assert.equal(await app.ev(`window.__newSession.then(() => true)`, "newSession to return"), true);
      assert.equal(await app.ev(`${D}.open`), false);
      assert.equal(await app.ev(`views.size`), shown, "no view");
    },
  },
  {
    // the start fields of a new session (sessions:new): named at its create and renamed to the relay's final name
    // (with its suffix) once it registered, as a delegated child is; the model set, then the effort from that model's
    // list. Called through the API: the dialog's fields are not built yet
    name: "new-session-fields-start",
    modes: ["off"],
    scenario: START_FIELDS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const work = path.join(app.dir, "work");
      const res = await app.ev(`api.newSession({ cwd: ${J(work)}, name: "fix-login", tier: "default", agent: "", model: "m-b", effort: "high", own: "", command: "" })`);
      assert.equal(res.sessionId, "scripted-work");
      const record = runtimeRecord(app, res.sessionId);
      assert.match(record.name, /^fix-login-[0-9a-f]{6}$/, "the native name is the relay's final name");
      assert.equal(startsOf(app, res.sessionId)[0]?.options.name, "fix-login", "named at its create");
      assert.equal(record.configOptions.find((o) => o.id === "model").currentValue, "m-b", "the session's model");
      assert.equal(record.model.reasoningEffort, "high", "the session's effort");
      const shown = (id) => res.configOptions.find((o) => o.id === id)?.currentValue;
      assert.deepEqual([shown("model"), shown("reasoning_effort")], ["m-b", "high"], "the options the window gets");
    },
  },
  {
    // the New session dialog's start fields (start-fields.js): the six rows in order, the lists of start:lists (the
    // scripted account's models), asked again for another folder and kept when a command is refused; the effort list
    // follows the model; Start sends the name and the effort (as new-session-fields-start checks them)
    name: "new-session-dialog-fields",
    modes: ["off"],
    scenario: START_FIELDS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const work = path.join(app.dir, "work");
      const other = path.join(app.dir, "other");
      mkdirSync(other, { recursive: true });
      const D = `document.querySelector("#prompt-dialog")`;
      const sel = (cls) => `${D}.querySelector("select.${cls}")`;
      const labels = (cls) => app.ev(`[...${sel(cls)}.options].map((o) => o.textContent)`);
      const choose = (cls, v) => app.ev(`(() => { const s = ${sel(cls)}; s.value = ${J(v)}; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      const effort = () => app.ev(`(() => { const s = ${sel("dc-effort")}; return { disabled: s.disabled, value: s.value, labels: [...s.options].map((o) => o.textContent) }; })()`);
      const note = () => app.ev(`(() => { const n = ${D}.querySelector(".sf-lists-note"); return n.hidden ? null : n.textContent; })()`);
      const listsIn = () => app.check(`!${sel("dc-model")}.disabled`, "the lists");
      await app.ev(`(window.__newSession = newSession(${J(work)}), true)`);
      await app.check(`${D}.open`, "the prompt dialog");
      assert.deepEqual(await app.ev(`[...${D}.querySelectorAll(".start-fields > dt")].map((e) => e.textContent)`), ["Name", "Folder", "Context", "Agent", "Model", "Reasoning effort"]);
      assert.equal(await app.ev(`${D}.querySelector(".sf-name").placeholder`), "optional, e.g. fix-login");
      assert.equal(await app.ev(`${D}.querySelector(".folder-path").textContent`), work);
      assert.deepEqual(await labels("dc-context"), ["default (200k)", "200k", "1M"], "the Settings context first");
      await listsIn();
      assert.deepEqual(await labels("dc-model"), ["default", "m-a", "m-b"]);
      assert.deepEqual(await app.ev(`[${sel("dc-agent")}.disabled, [...${sel("dc-agent")}.options].map((o) => o.textContent)]`), [true, ["default"]], "no session open in the folder: only the default agent");
      assert.deepEqual(await effort(), { disabled: true, value: "", labels: ["default"] }, "the default model has no efforts");
      assert.equal(await note(), null);
      // the effort list follows the model
      await choose("dc-model", "m-b");
      assert.deepEqual(await effort(), { disabled: false, value: "", labels: ["default", "low", "high"] });
      await choose("dc-model", "m-a");
      assert.deepEqual(await effort(), { disabled: false, value: "", labels: ["default", "low", "medium", "high"] });
      await choose("dc-model", "m-b");
      await choose("dc-effort", "high");
      // another folder: the lists are asked again ("loading…" until they come), and what was chosen stays
      const loading = await app.ev(`(() => { ${D}.querySelector(".folder-row")._row.set(${J(other)}); return [...${sel("dc-model")}.options].map((o) => o.textContent); })()`);
      assert.deepEqual(loading, ["loading…"]);
      await listsIn();
      assert.deepEqual([await app.ev(`${sel("dc-model")}.value`), (await effort()).value], ["m-b", "high"]);
      // a command main refuses: the reason, and the lists stay; a usable one again clears it
      const command = (v) => app.ev(`(() => { const c = ${D}.querySelector(".pe-command"); c.value = ${J(v)}; c.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      await command("x".repeat(4001));
      await app.check(`${D}.querySelector(".sf-lists-note").hidden === false`, "the refusal in the dialog");
      assert.equal(await note(), "Could not read the lists: The command is longer than 4000 characters.");
      assert.deepEqual(await labels("dc-model"), ["default", "m-a", "m-b"], "the lists stay");
      await command("");
      await app.check(`${D}.querySelector(".sf-lists-note").hidden`, "the note to go");
      await listsIn();
      await app.ev(`${D}.querySelector(".folder-row")._row.set(${J(work)})`);
      await app.ev(`(() => { const n = ${D}.querySelector(".sf-name"); n.value = "fix-login"; n.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      // Start right after a change does not wait for the lists: it sends what the fields hold (the chosen model and
      // effort stay chosen while the lists load)
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.ev(`window.__newSession`, "newSession to return");
      assert.equal(await app.ev(`${D}.open`), false);
      const id = "scripted-work";
      await app.check(`!!views.get(${J(id)})`, "the new session's view");
      const record = runtimeRecord(app, id);
      assert.match(record.name, /^fix-login-[0-9a-f]{6}$/, "the native name is the relay's final name");
      assert.equal(startsOf(app, id)[0]?.options.name, "fix-login", "named at its create");
      assert.equal(record.configOptions.find((o) => o.id === "model").currentValue, "m-b", "the session's model");
      assert.equal(record.model.reasoningEffort, "high", "the session's effort");
    },
  },
  {
    // an effort with no model on a fresh session, whose live model is not known yet (Copilot refuses an effort then:
    // "send a prompt first"): the model is set explicitly first (the first one listed), then the effort applies
    name: "new-session-effort-only",
    modes: ["off"],
    scenario: START_FIELDS_SCENARIO,
    async run(app) {
      const work = path.join(app.dir, "work");
      const res = await app.ev(`api.newSession({ cwd: ${J(work)}, name: "", tier: "", agent: "", model: "", effort: "high", own: "", command: "" }).then((r) => r, (e) => ({ error: e.message }))`);
      assert.equal(res.error, undefined, res.error);
      const record = runtimeRecord(app, res.sessionId);
      assert.equal(record.configOptions.find((o) => o.id === "model").currentValue, "m-a", "the scripted default model");
      assert.equal(record.model.reasoningEffort, "high", "the session's effort");
      assert.deepEqual(record.switches.map((s) => [s.modelId, s.reasoningEffort ?? null]), [["m-a", null], ["m-a", "high"]], "the model first, then the effort");
    },
  },
  withRuntimeLog({
    // an effort the chosen model does not offer: the start fails with the reason and the new session goes, deleted
    // as it never had a turn
    name: "new-session-bad-effort",
    modes: ["off"],
    scenario: START_FIELDS_SCENARIO,
    async run(app) {
      const work = path.join(app.dir, "work");
      const shown = await app.ev(`views.size`);
      const error = await app.ev(`api.newSession({ cwd: ${J(work)}, name: "", tier: "", agent: "", model: "m-b", effort: "max", own: "", command: "" }).then(() => null, (e) => e.message)`);
      assert.match(error ?? "", /Unknown reasoning effort "max" for this model\. Valid efforts: low, high\./);
      assert.equal(await app.ev(`views.size`), shown, "no view");
      // an unnamed session without a turn is deleted by its close already (design 4.6), then by the discard
      await until(async () => runtimeCalls("session.delete").length > 0, "the discarded session's delete");
      assert.deepEqual([...new Set(runtimeCalls("session.delete").map((p) => p.sessionId))], ["scripted-work"]);
      assert.equal(existsSync(sessionFolder(app, "scripted-work")), false, "its folder is gone");
    },
  }),
  {
    // a command that runs and ends by itself with its own message (here a shell line; with Copilot, an argument it does
    // not take): the note carries that message and says to check the command, not to install Copilot
    name: "new-session-start-stopped",
    modes: ["off"],
    settings: { copilotCommand: "sh -c 'echo bad-flag-here >&2; exit 3' x" },
    async run(app) {
      if (process.platform === "win32") return; // a POSIX shell line
      const D = `document.querySelector("#prompt-dialog")`;
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(path.join(app.dir, "work"))}), true)`);
      await app.check(`${D}.open`, "the prompt dialog");
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.check(`${D}.querySelector("#prompt-note").textContent.startsWith("Could not start the session:")`, "the start error in the dialog");
      const note = await app.ev(`${D}.querySelector("#prompt-note").textContent`);
      assert.match(note, /the process ended before it printed its port \(exit code 3\)/);
      assert.match(note, /bad-flag-here/);
      assert.match(note, /The command stopped \(see above\)\. Check the program and its arguments; if they are right, check that you are signed in/);
      assert.match(note, /This is the command from Settings\./);
      assert.doesNotMatch(note, /Otherwise install it/);
      assert.doesNotMatch(note, /On Windows/);
      await app.ev(`document.querySelector("#prompt-cancel").click()`);
      assert.equal(await app.ev(`window.__newSession.then(() => true)`, "newSession to return"), true);
    },
  },
  {
    // a start that never answers (a command that sleeps) ends at the start deadline: the note says so, the dialog
    // stays open with Start and Cancel enabled, and the command's process is gone (found by the mark it carries: a
    // runtime runs in the home folder, not in the session's)
    name: "new-session-start-deadline",
    modes: ["off"],
    settings: { copilotCommand: `sh -c 'sleep 30; :' ${PROCESS_MARK}` },
    env: { COPILOT_RELAY_START_TIMEOUT_MS: "1000" },
    async run(app) {
      if (process.platform === "win32") return;
      const work = path.join(app.dir, "work");
      const D = `document.querySelector("#prompt-dialog")`;
      const leftovers = () => processesWith(PROCESS_MARK);
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await app.check(`${D}.open`, "the prompt dialog");
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.check(`${D}.querySelector("#prompt-note").textContent.includes("Copilot did not answer within 1 seconds.")`, "the deadline text in the dialog");
      assert.equal(await app.ev(`${D}.open`), true, "the dialog stays open");
      assert.equal(await app.ev(`document.querySelector("#prompt-ok").disabled`), false, "Start can be pressed again");
      assert.equal(await app.ev(`document.querySelector("#prompt-cancel").disabled`), false, "Cancel can be pressed");
      await until(async () => leftovers().length === 0, "the command's process to be gone");
      await app.ev(`document.querySelector("#prompt-cancel").click()`);
      await app.ev(`window.__newSession.then(() => true)`, "newSession to return");
    },
  },
  {
    // a signal sent to the app's main process (Ctrl+C in a terminal, a kill) leaves no Copilot of the launch behind:
    // each Copilot leads its own process group, so the signal does not reach it, but Electron's own handling of the
    // signal quits the app through before-quit, which kills every Copilot; this guards that path. The agent alone
    // would end by itself when the app dies (its stdin closes), so the command leaves a `sleep` behind it in the
    // same group: only a kill of the group removes it.
    name: "signal-kills-copilots",
    modes: ["off"],
    settings: { copilotCommand: `sh -c '"$0" "$@"; sleep 60' ${RUNTIME_PATH}` },
    async run(app) {
      if (process.platform === "win32") return;
      // the shell that waits to run `sleep` carries the runtime's path among its arguments (a runtime runs in the
      // home folder, so the session's folder does not find it)
      const inWork = () => processesWith(RUNTIME_PATH);
      await app.newSession();
      assert.ok(app.runtimes().length >= 1, "a runtime for the session");
      const main = app.mainPid();
      assert.ok(main, "the app's main process");
      process.kill(main, "SIGTERM");
      await until(async () => !existsSync(`/proc/${main}`), "the app to exit");
      await until(async () => app.runtimes().length === 0 && inWork().length === 0, "no process of the session to be left after SIGTERM");
    },
  },
  {
    // the child's approval card carries the prompt editor between the task and the buttons: both Settings parts
    // folded (the child one is the built-in text while Settings has none), and Approve starts the child with the text
    // written on it (create_session through a real broker, as in child-prompt); Reject starts nothing
    name: "child-card-prompt",
    modes: ["off"],
    scenario: CHILD_PROMPT_SCENARIO,
    settings: { relay: true, promptDefault: "D", promptTemplates: [{ id: "t1", name: "Rev", text: "Review only." }] },
    broker: true,
    async run(app) {
      await app.newSession();
      // every create, resume and options.update of every session the runtime holds, with the instructions they named
      const allStarts = () => {
        try {
          return readdirSync(path.join(app.dir, "copilot-home", "session-state")).flatMap((id) => startsOf(app, id));
        } catch {
          return [];
        }
      };
      const card = (i) => `${V}.el.querySelectorAll(".perm.delegation")[${i}]`;
      await app.check(`(() => { const v = ${V}; return !!v?.relayName && !v.relayChip.hidden && !v.relayChip.classList.contains("off"); })()`, "the parent to connect to the broker");
      await app.send("create_session kid Do-it");
      await app.check(`!!${card(0)}?.querySelector(".prompt-editor") && !${card(0)}.querySelector(".opts button.primary").disabled`, "the editor on the card");
      // task, editor, buttons in this order
      const order = await app.ev(`[...${card(0)}.children].map((e) => (e.querySelector(".prompt-editor") ? "editor" : e.className))`);
      assert.ok(order.indexOf("task") >= 0 && order.indexOf("task") < order.indexOf("editor") && order.indexOf("editor") < order.indexOf("opts"), JSON.stringify(order));
      const folds = await app.ev(`[...${card(0)}.querySelectorAll("details")].map((d) => [d.querySelector("summary").textContent, d.querySelector("pre")?.textContent ?? null])`);
      assert.deepEqual(folds, [["Default (from Settings)", "D"], ["Working with the parent (from Settings)", CHILD_PART]]);
      assert.deepEqual(await app.ev(`[...${card(0)}.querySelectorAll(".pe-template option")].map((o) => o.textContent)`), ["— none —", "Rev"]);
      await app.ev(`(() => { const t = ${card(0)}.querySelector(".pe-own"); t.value = "K1"; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`${card(0)}.querySelector(".opts button.primary").click()`);
      await app.check(`${card(0)}.classList.contains("done")`, "the card to be answered");
      assert.match(await app.ev(`${card(0)}.querySelector(".opts").textContent`), /Approved/);
      assert.equal(await app.ev(`${card(0)}.querySelector(".pe-own").disabled`), true, "an answered card's text is no longer editable");
      await app.check(`!!views.get("scripted-work-2")`, "the child's view");
      // the child's create with the card's text
      await until(async () => startsOf(app, "scripted-work-2").length > 0, "the child's create");
      assert.deepEqual(startsOf(app, "scripted-work-2").map((s) => [s.kind, s.instructions]), [["create", [`D\n\n${CHILD_PART}\n\nK1`]]]);
      await app.idle();
      // Reject: nothing starts, whatever the card holds
      await app.send("create_session kid2 Never");
      await app.check(`!!${card(1)}?.querySelector(".prompt-editor") && !${card(1)}.querySelector(".opts button.primary").disabled`, "the second card's editor");
      await app.ev(`${card(1)}.querySelector(".pe-own").value = "Never."`);
      await app.ev(`[...${card(1)}.querySelectorAll(".opts button")].find((b) => b.textContent === "Reject").click()`);
      await app.check(`${card(1)}.classList.contains("done")`, "the second card to be answered");
      assert.match(await app.ev(`${card(1)}.querySelector(".opts").textContent`), /Rejected/);
      await app.idle();
      await new Promise((r) => setTimeout(r, 500)); // a child would have been created by now
      assert.equal(await app.ev(`views.has("scripted-work-3")`), false, "no child for the rejected request");
      assert.ok(!JSON.stringify(allStarts()).includes("Never."), "nothing started with the rejected card's text");
    },
  },
  {
    // the Copilot the app starts has COPILOT_RELAY_MANAGED: the copilot-relay extension, if Copilot loads it, stays out
    // and does not register the session a second time (it took the session's stream from the app on Windows)
    name: "copilot-env-managed",
    modes: ["off"],
    env: { SCRIPTED_ENV_FILE: ENV_FILE },
    async run(app) {
      // not removed when the check starts: the Settings command's runtime may have started with the app (the session
      // list) and written its line already; removed once the app and its runtimes have stopped
      const envFile = ENV_FILE;
      try {
        await app.newSession();
        await app.check(`!!${V} && !${V}.busy`, "the session's view");
        const lines = readFileSync(envFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
        assert.ok(lines.length >= 1, "the runtime was started");
        assert.ok(lines.every((l) => l.COPILOT_RELAY_MANAGED === "1"), `every start had COPILOT_RELAY_MANAGED=1: ${JSON.stringify(lines)}`);
      } finally {
        await app.close();
        rmSync(envFile, { force: true });
      }
    },
  },
  withRuntimeLog({
    // a delegated child starts with its parent's stored command (not Settings') and keeps it as its own: the approval
    // card's command field starts with the parent's command, and the card is approved as it is. The parent is given
    // its command in the new-session dialog; the scripted runtime records the arguments of every start in
    // $SCRIPTED_ARGV_FILE, and every request with its process id in the runtime log (withRuntimeLog).
    name: "child-command-inherited",
    modes: ["off"],
    scenario: CHILD_PROMPT_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const argvFile = path.join(app.dir, "argv.jsonl");
      const command = agentLine("--tag parent", { SCRIPTED_ARGV_FILE: argvFile });
      const lines = () => (existsSync(argvFile) ? readFileSync(argvFile, "utf8").split("\n").filter(Boolean) : []);
      const stored = () => JSON.parse(readFileSync(path.join(app.dir, "config", "copilot-relay-desktop", "session-commands.json"), "utf8"));
      const D = `document.querySelector("#prompt-dialog")`;
      const card = `${V}.el.querySelectorAll(".perm.delegation")[0]`;
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(path.join(app.dir, "work"))}), true)`);
      await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the prompt dialog with the command field");
      await app.ev(`(() => { const t = ${D}.querySelector(".pe-command"); t.value = ${JSON.stringify(command)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.ev(`window.__newSession`, "newSession to return");
      await app.check(`!!${V} && !${V}.busy`, "the parent's view");
      await app.check(`!!${V}.relayName && !${V}.relayChip.hidden && !${V}.relayChip.classList.contains("off")`, "the parent to connect to the broker");
      assert.deepEqual(lines().map((l) => JSON.parse(l)), [["--tag", "parent", ...RUNTIME_ARGS]]);
      // the driver's send needs the session newSession() of the driver made: this one was started by its dialog
      await app.ev(`(() => { const v = ${V}; v.input.value = "create_session kid Do-it"; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await app.check(`!!${card}?.querySelector(".prompt-editor") && !${card}.querySelector(".opts button.primary").disabled`, "the card");
      assert.equal(await app.ev(`${card}.querySelector(".pe-command").value`), command, "the card's command field starts with the parent's command");
      await app.ev(`${card}.querySelector(".opts button.primary").click()`);
      await app.check(`${card}.classList.contains("done")`, "the card to be answered");
      assert.equal(await app.ev(`${card}.querySelector(".pe-command").disabled`), true, "an answered card's command cannot be edited");
      await app.check(`!!views.get("scripted-work-2")`, "the child's view");
      // the child has the parent's command, so it lives in the parent's runtime (one runtime per command): no second
      // start, the child's create went to the process that took the parent's create
      await until(async () => startsOf(app, "scripted-work-2").length > 0, "the child's create");
      assert.equal(startsOf(app, "scripted-work-2")[0].kind, "create");
      const creates = runtimeRequests("session.create");
      assert.equal(creates.length, 2, "the parent's create and the child's");
      assert.equal(creates[1].pid, creates[0].pid, "the child's create went to the parent's runtime");
      // (the Settings command's runtime runs beside it: the session list and the quota go there, never a create)
      const lists = runtimeRequests("sessions.list");
      assert.ok(lists.length > 0 && lists.every((r) => r.pid !== creates[0].pid), "the Settings command's runtime is another one");
      assert.deepEqual(lines().map((l) => JSON.parse(l)), [["--tag", "parent", ...RUNTIME_ARGS]], "no other start");
      assert.equal(stored()["scripted-work-2"], command, "the child's own command is the parent's");
      assert.equal(stored()["scripted-work"], command);
      await app.check(`!${V}.busy`, "the parent to be idle");
    },
  }),
  {
    // the approval card's command field decides the child's command: another command typed on the card starts the
    // child with it and is kept as the child's own, and the parent keeps its own (childFromCard)
    name: "child-command-card",
    modes: ["off"],
    scenario: CHILD_PROMPT_SCENARIO,
    settings: { relay: true },
    broker: true,
    run: (app) => childFromCard(app, "card"),
  },
  {
    // a cleared command field on the approval card: the child starts with the Settings command (which records no
    // arguments) and gets no stored command of its own. A check of its own, so that the child is the folder's first
    // (the scripted runtime's ids count a folder's sessions).
    name: "child-command-card-empty",
    modes: ["off"],
    scenario: CHILD_PROMPT_SCENARIO,
    settings: { relay: true },
    broker: true,
    run: (app) => childFromCard(app, null),
  },
  {
    // a child whose Copilot does not start (the card's command cannot be run): the card says why, stays open with its
    // fields and buttons usable again, and the parent is told nothing; another command on the card and a second
    // Approve create the child. The card starts with a broken command because the parent's stored one is replaced in
    // the file while the parent runs (the store reads the file on every use).
    name: "child-card-retry",
    modes: ["off"],
    scenario: CHILD_PROMPT_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { card, notices } = await brokenChildCard(app);
      // as a real click does, the button takes the focus first (a script's click() leaves it where it was)
      await app.ev(`(() => { const b = ${card}.querySelector(".opts button.primary"); b.focus(); b.click(); })()`);
      await app.check(`!${card}.querySelector(".delegation-error").hidden`, "the start error on the card");
      const error = await app.ev(`${card}.querySelector(".delegation-error").textContent`);
      assert.match(error, /Could not start "\/nonexistent\/copilot-ui-check": /);
      assert.ok(error.includes("This is the command from the child's approval card. Change it on the card and approve again, or reject the request."), error);
      assert.deepEqual(
        await app.ev(`({ done: ${card}.classList.contains("done"), buttons: [...${card}.querySelectorAll(".opts button")].map((b) => b.textContent + (b.disabled ? " (off)" : "")), command: ${card}.querySelector(".pe-command").disabled, own: ${card}.querySelector(".pe-own").disabled, kept: ${card}.querySelector(".pe-command").value, waiting: ${V}.openCards.size })`),
        { done: false, buttons: ["Approve", "Reject"], command: false, own: false, kept: "/nonexistent/copilot-ui-check", waiting: 1 },
        "the card takes another answer",
      );
      assert.equal(await app.ev(`views.has("scripted-work-2")`), false, "no view for the child that did not start");
      assert.equal(await app.ev(`${card}.querySelector(".pe-template").disabled`), true, "a control that was off before the click stays off (no templates)");
      assert.equal(await app.ev(`document.activeElement === ${card}.querySelector(".pe-command")`), true, "the command field has the focus again");
      // the same command again: a second failure leaves the card as the first did
      await app.ev(`${card}.querySelector(".opts button.primary").click()`);
      await app.check(`${card}.querySelectorAll(".opts button").length === 2 && !${card}.querySelector(".delegation-error").hidden`, "the card open again after the second failure");
      assert.equal(await app.ev(`${card}.classList.contains("done") || ${card}.querySelector(".pe-command").disabled`), false);
      assert.deepEqual(await notices(), [], "the parent is told nothing while the card is open");
      // a cleared field is the Settings command, which runs
      await app.ev(`(() => { const t = ${card}.querySelector(".pe-command"); t.value = ""; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`${card}.querySelector(".opts button.primary").click()`);
      await app.check(`!!views.get("scripted-work-2")`, "the child's view after the second Approve");
      await app.check(`${card}.classList.contains("done")`, "the card to be answered");
      assert.match(await app.ev(`${card}.querySelector(".opts").textContent`), /Approved/);
      assert.equal(await app.ev(`${card}.querySelector(".delegation-error").hidden`), true, "the error goes with the retry");
      // the parent's only notice is the creation: a notice of the failed starts would have come before it (it takes the
      // way through the broker, so it is looked for only now)
      // every message of the chat (the creation comes as a system note, a failure would come as a relay notice); the
      // card is not one of them
      const messages = () => app.ev(`[...${V}.log.querySelectorAll(":scope > .msg")].map((e) => e.textContent)`);
      await until(async () => (await messages()).some((t) => t.includes("was created")), "the parent to be told of the creation");
      assert.ok(!(await messages()).some((t) => t.includes("was not created") || t.includes("copilot-ui-check")), "no notice of the failed starts");
      await app.idle();
    },
  },
  {
    // after a failed start the card can also be rejected: nothing starts, the card is answered, and the parent is told
    // of the rejection (not of the failed start, whose text holds the command)
    name: "child-card-retry-reject",
    modes: ["off"],
    scenario: CHILD_PROMPT_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const { card, notices } = await brokenChildCard(app);
      await app.ev(`${card}.querySelector(".opts button.primary").click()`);
      await app.check(`!${card}.querySelector(".delegation-error").hidden`, "the start error on the card");
      await app.ev(`[...${card}.querySelectorAll(".opts button")].find((b) => b.textContent === "Reject").click()`);
      await app.check(`${card}.classList.contains("done")`, "the card to be answered");
      assert.match(await app.ev(`${card}.querySelector(".opts").textContent`), /Rejected/);
      await until(async () => (await notices()).some((t) => t.includes("rejected the request")), "the parent to be told of the rejection");
      assert.ok(!(await notices()).some((t) => t.includes("copilot-ui-check")), "the command does not travel to the parent");
      assert.equal(await app.ev(`views.has("scripted-work-2")`), false, "no child");
      await app.idle();
    },
  },
  {
    // every parameter the parent asks for is on the card, editable, and the child starts with what the card shows:
    // the folder row, the Context, Agent and Model selects, the own part, the parent's command with the added
    // arguments and the warning, a "from" mark per value the parent set; a value that cannot be taken gets a note;
    // a folder removed before Approve leaves the card answerable; a bad command never makes a card (the tool says no);
    // the added arguments are shown in full, wrapped, however long the first one is
    name: "child-card-params",
    modes: ["off"],
    scenario: CHILD_PARAMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const argvFile = path.join(app.dir, "argv.jsonl");
      const command = agentLine("--tag parent", { SCRIPTED_ARGV_FILE: argvFile });
      const lines = () => (existsSync(argvFile) ? readFileSync(argvFile, "utf8").split("\n").filter(Boolean) : []);
      const D = `document.querySelector("#prompt-dialog")`;
      const card = (i) => `${V}.el.querySelectorAll(".perm.delegation")[${i}]`;
      const work = path.join(app.dir, "work");
      const other = path.join(app.dir, "other");
      mkdirSync(other);
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the prompt dialog with the command field");
      await app.ev(`(() => { const t = ${D}.querySelector(".pe-command"); t.value = ${JSON.stringify(command)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.ev(`window.__newSession`, "newSession to return");
      await app.check(`!!${V} && !${V}.busy`, "the parent's view");
      await app.check(`!!${V}.relayName && !${V}.relayChip.hidden && !${V}.relayChip.classList.contains("off")`, "the parent to connect to the broker");
      const parentName = await app.ev(`${V}.relayName`);
      // the driver's send needs the session newSession() of the driver made: this one was started by its dialog
      const ask = (fields) => app.ev(`(() => { const v = ${V}; v.input.value = ${JSON.stringify(`create_session_json ${JSON.stringify(fields)}`)}; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      const ready = (i) => app.check(`!!${card(i)}?.querySelector(".prompt-editor") && !${card(i)}.querySelector(".opts button.primary").disabled`, `card ${i}`);
      const shownOn = (i) =>
        app.ev(`(() => { const c = ${card(i)}; const sel = (s) => c.querySelector(s); return {
          folder: sel(".folder-row .folder-path").textContent,
          context: sel("select.dc-context").value,
          agent: sel("select.dc-agent").value,
          model: sel("select.dc-model").value,
          firstModel: [sel("select.dc-model").options[0].value, sel("select.dc-model").options[0].textContent],
          own: sel(".pe-own").value,
          command: sel(".pe-command").value,
          warning: [...c.querySelectorAll(".dc-warning")].map((e) => e.textContent),
          args: [...c.querySelectorAll(".dc-args")].map((e) => e.textContent),
          from: [...c.querySelectorAll(".dc-from")].map((e) => e.textContent),
          notes: [...c.querySelectorAll(".dc-note")].map((e) => e.textContent),
        }; })()`);
      // the card's controls that are not the buttons: off while an answer runs
      const controls = (i) => `[${card(i)}.querySelector(".folder-row .folder-change"), ...${card(i)}.querySelectorAll("select.dc-context, select.dc-agent, select.dc-model, .pe-own, .pe-command")]`;
      const messages = () => app.ev(`[...${V}.log.querySelectorAll(":scope > .msg")].map((e) => e.textContent)`);

      // 1. every field the parent set
      await ask({ name: "kid", task: "T", folder: other, prompt: "P1", context: "long_context", agent: "rev", model: "m-b", command: "copilot --foo bar" });
      await ready(0);
      const from = `from ${parentName}`;
      assert.deepEqual(await shownOn(0), {
        folder: other,
        context: "long_context",
        agent: "rev",
        model: "m-b",
        firstModel: ["", "inherited (m-a)"],
        own: "P1",
        command: `${command} --foo bar`,
        warning: ["Written by the session that asked. It runs when you approve."],
        args: [`Arguments added by ${parentName}: --foo bar`],
        from: [from, from, from, from, from, from],
        notes: [],
      });
      // Approve: while the start runs nothing on the card can be changed (read in the click's own task)
      const during = await app.ev(`(() => { ${card(0)}.querySelector(".opts button.primary").click(); return ${controls(0)}.map((c) => c.className + ":" + c.disabled); })()`);
      assert.ok(during.length === 6 && during.every((d) => d.endsWith(":true")), JSON.stringify(during));
      const C = `views.get("scripted-other")`;
      await app.check(`!!${C}`, "the child's view");
      await app.check(`${card(0)}.classList.contains("done")`, "the card to be answered");
      assert.match(await app.ev(`${card(0)}.querySelector(".opts").textContent`), /Approved/);
      assert.equal(await app.ev(`${C}.cwd`), other, "the child works in the card's folder");
      // set on the child's Copilot (session/set_config_option), as its header shows
      assert.deepEqual(await app.ev(`[${C}.agentOption?.currentValue, [...${C}.selects.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "m-a"))?.value]`), ["rev", "m-b"], "the child's agent and model");
      // the card's command (with the added arguments) started a runtime of its own; the tier goes with the child's
      // create (inference.contextTier, design 4.5), not on the command line
      await until(async () => lines().length === 2, "the child's runtime to start");
      const argv = JSON.parse(lines()[1]).join(" ");
      for (const part of ["--tag parent", "--foo bar"]) assert.ok(argv.includes(part), `${part} in ${argv}`);
      assert.equal(startsOf(app, "scripted-other")[0]?.options.inference?.contextTier, "long_context", "the tier of the child's create");
      await app.check(`!!${C}.relayName`, "the child to connect to the broker");
      const childName = await app.ev(`${C}.relayName`);
      const created = `Session "${childName}" was created in the folder "${other}" and has started on its task. It will send you its result with report_result.`;
      await until(async () => (await messages()).some((t) => t.includes(created)), "the parent to be told where the child works");
      await app.check(`!${V}.busy && !${C}.busy`, "both sessions idle");

      // 2. a folder that is not there: the parent's folder and a note; a folder removed before Approve: the card stays
      await ask({ name: "kid2", task: "T2", folder: "/nope" });
      await ready(1);
      const second = await shownOn(1);
      assert.equal(second.folder, work, "the parent's folder");
      assert.deepEqual(second.notes, ['Asked for the folder "/nope", which is not an existing absolute path.']);
      const gone = path.join(app.dir, "gone");
      mkdirSync(gone);
      await app.ev(`${card(1)}.querySelector(".folder-row")._row.set(${JSON.stringify(gone)})`);
      rmSync(gone, { recursive: true });
      await app.ev(`${card(1)}.querySelector(".opts button.primary").click()`);
      await app.check(`!${card(1)}.querySelector(".delegation-error").hidden`, "the start error on the card");
      assert.equal(await app.ev(`${card(1)}.querySelector(".delegation-error").textContent`), `Folder does not exist: ${gone}`);
      assert.equal(await app.ev(`${card(1)}.classList.contains("done")`), false, "the card takes another answer");
      assert.deepEqual(await app.ev(`${controls(1)}.filter((c) => c.disabled).map((c) => c.className)`), [], "its controls are usable again");
      assert.deepEqual(await app.ev(`[...${card(1)}.querySelectorAll(".opts button")].map((b) => b.textContent)`), ["Approve", "Reject"]);

      // 3. another program as the command: the tool refuses it, nothing reaches the window
      const before = (await messages()).length;
      await ask({ name: "kid3", task: "T3", command: "node x" });
      const refused = 'Not sent: Only the copilot command is allowed, not "node".';
      await until(async () => (await messages()).slice(before).some((t) => t.includes(refused)), "the tool's refusal in the parent's chat");
      await app.check(`!${V}.busy`, "the parent to be idle");
      await new Promise((r) => setTimeout(r, 500)); // a card would have come by now
      assert.equal(await app.ev(`${V}.el.querySelectorAll(".perm.delegation").length`), 2, "no card for the refused command");

      // 4. a long first argument cannot push a later one out of sight: the added arguments wrap, in full, under the field
      const long = `--x=${"a".repeat(300)}`;
      await ask({ name: "kid4", task: "T4", command: `copilot ${long} --danger` });
      await ready(2);
      assert.equal((await shownOn(2)).command, `${command} ${long} --danger`);
      const shown = await app.ev(`(() => {
        const c = ${card(2)}, e = c.querySelector(".dc-args"), text = e.firstChild;
        const range = document.createRange();
        range.setStart(text, text.length - "--danger".length);
        range.setEnd(text, text.length);
        const inside = (r, o) => r.width > 0 && r.left >= o.left - 0.5 && r.right <= o.right + 0.5 && r.top >= o.top - 0.5 && r.bottom <= o.bottom + 0.5;
        const word = range.getBoundingClientRect(), box = e.getBoundingClientRect();
        return { text: e.textContent, children: e.childNodes.length, wraps: box.height > word.height * 1.5, clipped: e.scrollWidth > e.clientWidth, inBox: inside(word, box), inCard: inside(word, c.getBoundingClientRect()) };
      })()`);
      assert.deepEqual(shown, { text: `Arguments added by ${parentName}: ${long} --danger`, children: 1, wraps: true, clipped: false, inBox: true, inCard: true });
    },
  },
  withRuntimeLog({
    // the child's own lists can differ from the parent's: an agent the parent offers but the child's folder does not
    // (agents are per folder; the model list is the account's, so a model the folder
    // lacks cannot happen) is refused after the child's create; the discarded child is deleted (it had no turn,
    // design 4.6), the card stays open with the reason, the parent is told nothing, and another agent on the card
    // and a second Approve create the child (with the changed value). A parent closed while its card is open takes
    // its request with it: an answer then finds nothing open and creates nothing.
    name: "child-config-retry",
    modes: ["off"],
    scenario: CHILD_PARAMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const card = (i) => `${V}.el.querySelectorAll(".perm.delegation")[${i}]`;
      const otherB = path.join(app.dir, "other-b");
      const creates = () => runtimeCalls("session.create");
      const createsIn = (dir) => creates().filter((p) => path.resolve(p.workingDirectory ?? "") === path.resolve(dir));
      mkdirSync(otherB);
      await app.newSession();
      await app.check(`!!${V}.relayName && !${V}.relayChip.hidden && !${V}.relayChip.classList.contains("off")`, "the parent to connect to the broker");
      const inOtherB = `[...views.values()].find((v) => v.cwd === ${JSON.stringify(otherB)})`;
      const messages = () => app.ev(`[...${V}.log.querySelectorAll(":scope > .msg")].map((e) => e.textContent)`);
      await app.send(`create_session_json ${JSON.stringify({ name: "kid", task: "T", folder: otherB, agent: "rev" })}`);
      await app.check(`!!${card(0)}?.querySelector(".prompt-editor") && !${card(0)}.querySelector(".opts button.primary").disabled`, "the card");
      assert.equal(await app.ev(`${card(0)}.querySelector("select.dc-agent").value`), "rev");
      await app.ev(`${card(0)}.querySelector(".opts button.primary").click()`);
      await app.check(`!${card(0)}.querySelector(".delegation-error").hidden`, "the refusal on the card");
      const refusal = await app.ev(`${card(0)}.querySelector(".delegation-error").textContent`);
      assert.match(refusal, /^(Cannot use agent "rev": there are no custom agents available\.|Unknown agent "rev"\. Valid agents: .*)$/, refusal);
      assert.equal(await app.ev(`${card(0)}.classList.contains("done")`), false, "the card takes another answer");
      assert.equal(await app.ev(`!!${inOtherB}`), false, "no view for the discarded child");
      assert.equal(createsIn(otherB).length, 1, "the child was created in other-b before it was refused");
      await until(async () => runtimeCalls("session.delete").length === 1, "the discarded child's delete");
      const [{ sessionId: discarded }] = runtimeCalls("session.delete");
      assert.ok(discarded.startsWith("scripted-other-b"), `the discarded child was deleted: ${discarded}`);
      assert.equal(existsSync(sessionFolder(app, discarded)), false, "its folder is gone");
      // the default agent, and a second Approve
      await app.ev(`(() => { const s = ${card(0)}.querySelector("select.dc-agent"); s.value = ""; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      await app.ev(`${card(0)}.querySelector(".opts button.primary").click()`);
      await app.check(`!!${inOtherB}`, "the child's view in other-b");
      await app.check(`${card(0)}.classList.contains("done")`, "the card to be answered");
      assert.match(await app.ev(`${card(0)}.querySelector(".opts").textContent`), /Approved/);
      await until(async () => (await messages()).some((t) => t.includes("was created")), "the parent to be told of the creation");
      assert.ok(!(await messages()).some((t) => t.includes("was not created") || t.includes('agent "rev"')), "no outcome for the refused start");
      assert.equal(createsIn(otherB).length, 2, "the second create in other-b");
      await app.idle();
      await app.check(`!${inOtherB}.busy`, "the child to be idle");

      // the parent closes while its second card is open
      await app.ev(`api.onDelegationRequest((r) => { window.__request = r.requestId; })`);
      await app.send(`create_session_json ${JSON.stringify({ name: "kid2", task: "T2" })}`);
      await app.check(`!!window.__request && !!${card(1)}?.querySelector(".prompt-editor")`, "the second card");
      await app.idle();
      const createsBefore = creates().length;
      const viewsBefore = await app.ev(`views.size`);
      await app.ev(`[...${V}.el.querySelectorAll(".head button")].find((b) => b.textContent === "Close").click()`);
      await app.check(`!views.has("scripted-work")`, "the parent's view to close");
      assert.equal(await app.ev(`api.answerDelegation(window.__request, true, "", "", {})`), false, "the request is no longer open");
      await new Promise((r) => setTimeout(r, 500)); // a child would have been created by now
      assert.equal(creates().length, createsBefore, "no child created");
      assert.ok((await app.ev(`views.size`)) < viewsBefore, "no view came");
    },
  }),
  {
    // the header's Setup button: the dialog holds the stored own part and the Setup note, and "Save" gives the open
    // session the new text live (options.update, no restart: design 4.5); the button follows the busy state; a refusal (main's, or a
    // turn the view started meanwhile) keeps the dialog open with the text. A UUID: main takes only those. Every
    // prompt of the scenario waits for its permission, so a turn runs until the check answers it.
    name: "session-prompt-edit",
    modes: ["off"],
    scenario: PERMISSION_WAIT_SCENARIO,
    sessionId: HISTORY_ID,
    settings: { promptDefault: "D" },
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const V = `views.get(${id})`;
      const work = path.join(app.dir, "work");
      const starts = () => startsOf(app, HISTORY_ID);
      const D = `document.querySelector("#prompt-dialog")`;
      const btn = `${V}.el.querySelector(".head .prompt-btn")`;
      const note = () => app.ev(`(() => { const n = ${D}.querySelector("#prompt-note"); return n.hidden ? null : n.textContent; })()`);
      const own = () => app.ev(`${D}.querySelector(".pe-own").value`);
      const setOwn = (text) => app.ev(`(() => { const t = ${D}.querySelector(".pe-own"); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      const openDialog = async () => {
        await app.ev(`${btn}.click()`);
        await app.check(`${D}.open && !!${D}.querySelector(".pe-own")`, "the prompt dialog");
      };
      const ok = () => app.ev(`document.querySelector("#prompt-ok").click()`);
      const cancel = async () => {
        await app.ev(`document.querySelector("#prompt-cancel").click()`);
        await app.check(`!${D}.open`, "the dialog to close");
      };
      const userMessages = () => app.ev(`${V}.log.querySelectorAll(":scope > .msg.user").length`);
      const WAIT = "Wait until Copilot finishes this turn.";

      await app.newSession({ own: "O1" });
      await app.send("First.");
      await app.answerPermission();
      await app.idle();
      assert.equal(await app.ev(`${btn}.textContent`), "Setup");
      assert.equal(await app.ev(`${btn}.title`), SETUP_TITLE);
      assert.equal(await app.ev(`${btn}.disabled`), false);
      // 1. the dialog: the stored own part, the Setup note, "Save"; a top-level session has no child fold
      await openDialog();
      assert.equal(await own(), "O1");
      assert.equal(await note(), SETUP_NOTE);
      assert.equal(await app.ev(`document.querySelector("#prompt-ok").textContent`), "Save");
      assert.deepEqual(await app.ev(`[...${D}.querySelectorAll("details summary")].map((s) => s.textContent)`), ["Default (from Settings)"]);
      // 2. main refuses (it runs a turn the view did not start: the api is frozen, so main is made to refuse for
      // real): the dialog stays open with the text and shows why; nothing restarts, the view is idle again
      const n = starts().length;
      await app.ev(`(window.__turn = api.prompt(${id}, "Second.", "app"), true)`);
      await app.check(`!!${V}.el.querySelector(".perm:not(.done)")`, "main's turn to wait for its permission");
      assert.equal(await app.ev(`${V}.busy`), false, "the view itself is idle");
      await setOwn("O2");
      await ok();
      await app.check(`${D}.querySelector("#prompt-note").textContent === ${JSON.stringify(WAIT)}`, "main's refusal in the dialog");
      assert.equal(await app.ev(`${D}.open`), true, "the dialog stays open");
      assert.equal(await own(), "O2", "the text is kept");
      assert.equal(await app.ev(`${D}.querySelector("#prompt-note").classList.contains("err")`), true);
      assert.equal(await app.ev(`document.querySelector("#prompt-ok").disabled`), false);
      assert.equal(await app.ev(`${V}.busy`), false, "the view is idle again");
      await cancel();
      await app.answerPermission();
      await app.ev(`window.__turn`, "main's turn to end");
      await app.idle();
      // 3. a turn the view starts while the dialog is open: refused in the page, the text kept
      await openDialog();
      assert.equal(await note(), SETUP_NOTE, "a new dialog shows the note again");
      await setOwn("O2");
      await app.ev(`(() => { const v = ${V}; v.input.value = "Third."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await app.check(`${V}.busy && !!${V}.el.querySelector(".perm:not(.done)")`, "the view's turn to wait for its permission");
      await ok();
      await app.check(`${D}.querySelector("#prompt-note").textContent === ${JSON.stringify(WAIT)}`, "the busy refusal");
      assert.equal(await app.ev(`${D}.open`), true);
      assert.equal(await own(), "O2");
      await cancel();
      // 4. the button is disabled while the view is busy
      assert.equal(await app.ev(`${btn}.disabled`), true, "disabled during the turn");
      await app.answerPermission();
      await app.idle();
      assert.equal(await app.ev(`${btn}.disabled`), false, "enabled again after the turn");
      assert.equal(starts().length, n, "nothing restarted so far");
      // 5. an unchanged text: the dialog closes, nothing restarts
      await openDialog();
      assert.equal(await own(), "O1", "a new dialog shows the stored text");
      await ok();
      await app.check(`!${D}.open`, "the dialog to close");
      assert.equal(await app.ev(`${V}.busy`), false);
      assert.equal(starts().length, n);
      // 6. a new text: Save gives it to the open session live (one options.update), the view stays
      const shown = await userMessages();
      await app.ev(`(window.__promptView = ${V}, true)`);
      await openDialog();
      await setOwn("O3");
      await ok();
      await app.check(`!${D}.open`, "the dialog to close");
      await until(async () => starts().length === n + 1, "the new text to reach Copilot");
      assert.deepEqual(starts().slice(n).map((s) => [s.kind, s.instructions]), [["update", ["D\n\nO3"]]], "an update, no restart");
      await app.check(`${V}.statusEl.textContent === "Session prompt changed (no restart needed)."`, "the live change's line");
      await app.idle();
      assert.equal(await app.ev(`${V} === window.__promptView && !${V}.dead`), true, "the same view: no reopen");
      assert.equal(await userMessages(), shown, "the chat as it was");
      assert.equal(await app.ev(`${btn}.disabled`), false);
      assert.equal(await app.ev(`api.getPrompt(${id}).then((p) => p.own)`), "O3");
    },
  },
  {
    // the command field of the new-session dialog: what is typed there reaches the agent's command line (the scripted
    // agent records its arguments in $SCRIPTED_ARGV_FILE) and is stored for the session
    name: "session-command-new",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const work = path.join(app.dir, "work");
      const argvFile = path.join(app.dir, "argv.jsonl");
      const D = `document.querySelector("#prompt-dialog")`;
      const lines = () => (existsSync(argvFile) ? readFileSync(argvFile, "utf8").split("\n").filter(Boolean) : []);
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the prompt dialog with the command field");
      assert.equal(await app.ev(`${D}.querySelector(".pe-command").placeholder`), `Settings: ${RUNTIME_COMMAND}`);
      await app.ev(`(() => { const t = ${D}.querySelector(".pe-command"); t.value = ${JSON.stringify(agentLine("--tag one", { SCRIPTED_ARGV_FILE: argvFile }))}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.ev(`window.__newSession`, "newSession to return");
      await app.check(`views.has(${JSON.stringify(HISTORY_ID)})`, "the view");
      assert.equal(lines().at(-1), JSON.stringify(["--tag", "one", ...RUNTIME_ARGS]));
      const stored = JSON.parse(readFileSync(path.join(app.dir, "config", "copilot-relay-desktop", "session-commands.json"), "utf8"));
      assert.equal(stored[HISTORY_ID], agentLine("--tag one", { SCRIPTED_ARGV_FILE: argvFile }));
    },
  },
  {
    // plain Enter in the command field must not submit the form (its first submit button is Cancel, which would
    // close the dialog and lose the text); Ctrl+Enter accepts, as in the text area. Real key events: a synthetic
    // one does not trigger the browser's implicit submission.
    name: "session-command-enter",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const work = path.join(app.dir, "work");
      const D = `document.querySelector("#prompt-dialog")`;
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the prompt dialog");
      await app.ev(`(() => { for (const [sel, text] of [[".pe-own", "Keep me."], [".pe-command", ${JSON.stringify(agentLine("--tag enter"))}]]) { const t = ${D}.querySelector(sel); t.value = text; t.dispatchEvent(new Event("input", { bubbles: true })); } ${D}.querySelector(".pe-command").focus(); })()`);
      await app.pressEnter();
      await app.ev("new Promise((r) => setTimeout(r, 300))");
      assert.equal(await app.ev(`${D}.open`), true, "plain Enter leaves the dialog open");
      assert.equal(await app.ev(`${D}.querySelector(".pe-own").value`), "Keep me.");
      assert.equal(await app.ev(`${D}.querySelector(".pe-command").value`), agentLine("--tag enter"));
      await app.pressEnter({ ctrl: true });
      await app.ev(`window.__newSession`, "newSession to return");
      await app.check(`!${D}.open && views.has(${JSON.stringify(HISTORY_ID)})`, "Ctrl+Enter to start the session");
    },
  },
  {
    // Setup: the command field is empty with the Settings command as placeholder; a new command (and text) restarts
    // Copilot with it, exactly one start; the same values again restart nothing
    name: "session-command-setup",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const V = `views.get(${id})`;
      const argvFile = path.join(app.dir, "argv.jsonl");
      const D = `document.querySelector("#prompt-dialog")`;
      const btn = `${V}.el.querySelector(".head .prompt-btn")`;
      const lines = () => (existsSync(argvFile) ? readFileSync(argvFile, "utf8").split("\n").filter(Boolean) : []);
      const set = (sel, text) => app.ev(`(() => { const t = ${D}.querySelector(${JSON.stringify(sel)}); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      const command = agentLine("--tag two", { SCRIPTED_ARGV_FILE: argvFile });
      await app.newSession();
      assert.equal(await app.ev(`${btn}.textContent`), "Setup");
      assert.equal(await app.ev(`${btn}.title`), SETUP_TITLE);
      await app.ev(`${btn}.click()`);
      await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the Setup dialog");
      assert.ok((await app.ev(`${D}.querySelector("#prompt-title").textContent`)).startsWith("Setup: "));
      assert.equal(await app.ev(`${D}.querySelector(".pe-command").value`), "");
      assert.equal(await app.ev(`${D}.querySelector(".pe-command").placeholder`), `Settings: ${RUNTIME_COMMAND}`);
      assert.equal(await app.ev(`${D}.querySelector("label.pe-command-row > span").textContent`), "Copilot command");
      await set(".pe-command", command);
      await set(".pe-own", "Own text.");
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.check(`!${D}.open`, "the dialog to close");
      await until(async () => lines().length === 1, "the restart with the new command");
      await app.idle();
      assert.deepEqual(lines().map((l) => JSON.parse(l)), [["--tag", "two", ...RUNTIME_ARGS]]);
      // unchanged: nothing restarts
      await app.ev(`${btn}.click()`);
      await app.check(`${D}.open`, "the Setup dialog again");
      assert.equal(await app.ev(`${D}.querySelector(".pe-command").value`), command);
      assert.equal(await app.ev(`${D}.querySelector(".pe-own").value`), "Own text.");
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.check(`!${D}.open`, "the dialog to close");
      await app.idle();
      assert.equal(lines().length, 1, "no new start for unchanged values");
    },
  },
  {
    // a broken own command leaves a dead view whose Setup still works: clearing the field brings it back and drops
    // the stored command
    name: "session-command-repair",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const V = `views.get(${id})`;
      const D = `document.querySelector("#prompt-dialog")`;
      const btn = () => `${V}.el.querySelector(".head .prompt-btn")`;
      const storeFile = path.join(app.dir, "config", "copilot-relay-desktop", "session-commands.json");
      const stored = () => (existsSync(storeFile) ? JSON.parse(readFileSync(storeFile, "utf8")) : {});
      const setup = async (command) => {
        await app.ev(`${btn()}.click()`);
        await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the Setup dialog");
        await app.ev(`(() => { const t = ${D}.querySelector(".pe-command"); t.value = ${JSON.stringify(command)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
        await app.ev(`document.querySelector("#prompt-ok").click()`);
        await app.check(`!${D}.open`, "the dialog to close");
      };
      await app.newSession();
      await setup("/nonexistent/copilot-ui-check");
      await app.check(`${V} && ${V}.dead`, "the view to be dead");
      assert.ok((await app.ev(`${V}.el.textContent`)).includes("This is this session's own command."));
      assert.equal(await app.ev(`${btn()}.disabled`), false, "Setup stays available on a dead view");
      assert.equal(stored()[HISTORY_ID], "/nonexistent/copilot-ui-check");
      await setup("");
      await app.check(`${V} && !${V}.dead && !${V}.resuming`, "the view to be alive again");
      assert.equal(HISTORY_ID in stored(), false, "no stored command");
    },
  },
  {
    // a dead view whose cause was fixed elsewhere (the command works now, nothing in the dialog changes): "Save and
    // restart" with unchanged values reopens the view. The runtime module holds a failed start of a command for 60 s
    // (failureHoldMs); the user's restart starts it again all the same (sessions:open `restart`, acquire `retry`)
    name: "session-command-repair-unchanged",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const V = `views.get(${id})`;
      const D = `document.querySelector("#prompt-dialog")`;
      const flag = path.join(app.dir, "agent-ok");
      // starts the scripted runtime only while the flag file exists; otherwise it exits at once
      const command = agentIfFile(flag);
      await app.newSession();
      await app.ev(`${V}.el.querySelector(".head .prompt-btn").click()`);
      await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the Setup dialog");
      await app.ev(`(() => { const t = ${D}.querySelector(".pe-command"); t.value = ${JSON.stringify(command)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.check(`!${D}.open && ${V} && ${V}.dead`, "the view to be dead");
      writeFileSync(flag, "");
      await app.ev(`${V}.el.querySelector(".head .prompt-btn").click()`);
      await app.check(`${D}.open && !!${D}.querySelector(".pe-command")`, "the Setup dialog again");
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.check(`!${D}.open`, "the dialog to close");
      await app.check(`${V} && !${V}.dead && !${V}.resuming`, "the view to be alive again");
    },
  },
  {
    // a fork takes its origin's own command; deleting the fork drops it
    name: "session-command-fork-delete",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const D = `document.querySelector("#prompt-dialog")`;
      const work = path.join(app.dir, "work");
      const storeFile = path.join(app.dir, "config", "copilot-relay-desktop", "session-commands.json");
      const stored = () => JSON.parse(readFileSync(storeFile, "utf8"));
      const command = agentLine("--tag fork");
      await app.ev(`(window.__newSession = newSession(${JSON.stringify(work)}), true)`);
      await app.check(`${D}.open`, "the prompt dialog");
      await app.ev(`(() => { const t = ${D}.querySelector(".pe-command"); t.value = ${JSON.stringify(command)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await app.ev(`document.querySelector("#prompt-ok").click()`);
      await app.ev(`window.__newSession`, "newSession to return");
      await app.check(`views.has(${id}) && !views.get(${id}).busy`, "the view");
      // a turn: Copilot stores a session from its first turn on, and forks only a stored one (the runtime's native fork)
      await app.ev(`(() => { const v = views.get(${id}); v.input.value = "Look around."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await app.check(`(() => { const v = views.get(${id}); return v.log.querySelectorAll(":scope > .msg.user").length === 1 && !v.busy; })()`, "the turn");
      const fork = await app.ev(`api.forkSession(${id}, { ordinal: 1, text: "Look around.", where: "afterReply" })`);
      assert.notEqual(fork.sessionId, HISTORY_ID);
      assert.equal(stored()[fork.sessionId], command);
      const deleted = await app.ev(`api.deleteSession(${JSON.stringify(fork.sessionId)})`);
      assert.ok(!deleted?.refused, JSON.stringify(deleted));
      assert.equal(fork.sessionId in stored(), false);
      assert.equal(stored()[HISTORY_ID], command);
    },
  },
  {
    // the Settings hint explains what the command may carry, and the field takes up to 4000 characters
    name: "settings-command-hint",
    modes: ["off"],
    async run(app) {
      await app.ev(`document.querySelector("#btn-settings").click()`);
      await app.check(`document.querySelector("#settings").open`, "the Settings window");
      const hint = await app.ev(`document.querySelector("#set-hint").textContent`);
      assert.match(hint, /May carry arguments/);
      assert.match(hint, /--headless --no-auto-update --port 0/);
      assert.match(hint, /Currently used:/);
      assert.equal(await app.ev(`document.querySelector("#set-command").maxLength`), 4000);
    },
  },
  ...[
    // the built-in default part names relay tools: only a session with the relay gets it, a text of the user's own
    // applies always; an empty default part saved by an older version (no explicit mark) is dropped once at start
    // (the driver's sessions run without the relay unless a check asks for a broker: child-prompt-built-in-default)
    ["default-part-relay-off", { relay: false }, [], undefined],
    ["default-part-own-relay-off", { relay: false, promptDefault: "D" }, ["D"], "D"],
    ["default-part-old-empty", { promptDefault: "" }, [], undefined],
    ["default-part-explicit-empty", { promptDefault: "", promptDefaultExplicit: true }, [], ""],
  ].map(([name, settings, expected, onDisk]) => ({
    name,
    modes: ["off"],
    settings,
    async run(app) {
      const file = path.join(app.dir, "config", "copilot-relay-desktop", "settings.json");
      assert.equal(JSON.parse(readFileSync(file, "utf8")).promptDefault, onDisk, "the stored default part after the start");
      const starts = () => startsOf(app, "scripted-work");
      assert.equal(await app.ev(`api.getSettings().then((s) => s.defaultPart)`), expected.join(""));
      await app.newSession();
      await until(async () => starts().length === 1, "the session's create");
      assert.deepEqual(starts()[0].instructions, expected);
    },
  })),
  {
    // the Settings "Prompts" section: the default part and the child part, each with "Restore default" (the built-in text,
    // stored as no key), the templates (add, rename, edit, delete); a relaunch with the same folder shows them again
    name: "settings-prompts",
    modes: ["off"],
    async run(app) {
      const S = `document.querySelector("#settings")`;
      const file = path.join(app.dir, "config", "copilot-relay-desktop", "settings.json");
      const onDisk = () => JSON.parse(readFileSync(file, "utf8"));
      const type = (sel, text) => app.ev(`(() => { const t = document.querySelector(${JSON.stringify(sel)}); t.value = ${JSON.stringify(text)}; for (const e of ["input", "change"]) t.dispatchEvent(new Event(e, { bubbles: true })); })()`);
      const rows = `[...document.querySelectorAll("#set-templates .tpl-row")]`;
      const typeRow = (i, sel, text) => app.ev(`(() => { const t = ${rows}[${i}].querySelector(${JSON.stringify(sel)}); t.value = ${JSON.stringify(text)}; for (const e of ["input", "change"]) t.dispatchEvent(new Event(e, { bubbles: true })); })()`);
      const openSettings = async (a = app) => {
        await a.ev(`document.querySelector("#btn-settings").click()`);
        await a.check(`${S}.open`, "the Settings window");
        await a.ev(`document.querySelector("#tab-sec-prompts").click()`);
      };
      const save = async () => {
        await app.ev(`document.querySelector("#set-close").click()`);
        await app.check(`!${S}.open`, "the Settings window to close");
      };

      // each question is counted and answered with window.__yes
      await app.ev(`(() => { window.__asked = 0; window.__yes = true; window.confirm = () => (window.__asked++, window.__yes); })()`);
      await openSettings();
      assert.ok(await app.ev(`${S}.textContent.includes(${JSON.stringify(SETTINGS_NOTE)})`), "the note under the fields");
      assert.equal(await app.ev(`document.querySelector("#set-prompt-default").value`), DEFAULT_PART);
      assert.equal(await app.ev(`api.getSettings().then((s) => s.defaultPart)`), "", "the relay is off here: sessions do not get it");
      assert.equal(await app.ev(`document.querySelector("#set-prompt-default-restore").disabled`), true, "nothing to restore");
      assert.equal(await app.ev(`document.querySelector("#set-prompt-child").value`), CHILD_PART);
      assert.equal(await app.ev(`document.querySelector("#set-prompt-child-restore").disabled`), true, "nothing to restore");
      await type("#set-prompt-default", "X");
      await app.ev(`(() => { window.__yes = false; document.querySelector("#set-prompt-default-restore").click(); window.__yes = true; })()`);
      assert.deepEqual(await app.ev(`[window.__asked, document.querySelector("#set-prompt-default").value]`), [1, "X"], "No keeps the text");
      assert.equal(await app.ev(`document.querySelector("#set-prompt-default-restore").disabled`), false);
      await app.ev(`document.querySelector("#set-prompt-default-restore").click()`);
      assert.equal(await app.ev(`document.querySelector("#set-prompt-default").value`), DEFAULT_PART);
      assert.equal(await app.ev(`document.querySelector("#set-prompt-default-restore").disabled`), true);
      await type("#set-prompt-default", "DEF");
      await type("#set-prompt-child", "CH");
      assert.equal(await app.ev(`document.querySelector("#set-prompt-child-restore").disabled`), false);
      await app.ev(`document.querySelector("#set-prompt-child-restore").click()`);
      assert.equal(await app.ev(`document.querySelector("#set-prompt-child").value`), CHILD_PART);
      // Enter in a template's name goes to its text; and the window stays
      await app.ev(`document.querySelector("#set-template-add").click()`);
      await app.check(`document.activeElement === ${rows}[0].querySelector(".tpl-name")`, "the new template's name to be focused");
      await app.pressEnter();
      await app.check(`document.activeElement === ${rows}[0].querySelector(".tpl-text")`, "Enter to move to the template's text");
      assert.equal(await app.ev(`${S}.open`), true, "Enter in a template name keeps the Settings window open");
      // two templates: the first renamed, the second deleted
      await app.ev(`document.querySelector("#set-template-add").click()`);
      assert.equal(await app.ev(`${rows}.length`), 2);
      await typeRow(0, ".tpl-name", "First");
      await typeRow(0, ".tpl-text", "T1");
      await typeRow(1, ".tpl-name", "Second");
      await typeRow(1, ".tpl-text", "T2");
      await typeRow(0, ".tpl-name", "Renamed");
      await app.ev(`(() => { window.__asked = 0; window.__yes = false; ${rows}[1].querySelector(".tpl-delete").click(); window.__yes = true; })()`);
      assert.deepEqual(await app.ev(`[window.__asked, ${rows}.length]`), [1, 2], "No keeps the template");
      await app.ev(`${rows}[1].querySelector(".tpl-delete").click()`);
      assert.equal(await app.ev(`${rows}.length`), 1);
      assert.equal(await app.ev(`document.activeElement === ${rows}[0].querySelector(".tpl-name")`), true, "the focus on the template left");
      // one without a text goes without a question
      await app.ev(`(() => { window.__asked = 0; document.querySelector("#set-template-add").click(); ${rows}[1].querySelector(".tpl-delete").click(); })()`);
      assert.deepEqual(await app.ev(`[window.__asked, ${rows}.length]`), [0, 1], "an empty template");
      await save();
      await app.check(`api.getSettings().then((s) => s.promptDefault === "DEF")`, "the Settings to be saved");
      const s = await app.ev(`api.getSettings()`);
      assert.equal(s.promptDefault, "DEF");
      assert.equal(s.promptChild, null);
      assert.equal("promptChild" in onDisk(), false, "Restore default stores no key");
      assert.equal(s.promptTemplates.length, 1);
      assert.deepEqual({ name: s.promptTemplates[0].name, text: s.promptTemplates[0].text }, { name: "Renamed", text: "T1" });
      assert.match(s.promptTemplates[0].id, /^[0-9a-f-]{36}$/);
      // an emptied child part is stored as "" (no child part), and a save that changes nothing keeps everything
      await openSettings();
      await type("#set-prompt-child", "");
      await save();
      await until(async () => onDisk().promptChild === "", "the emptied child part to be saved");
      await openSettings();
      assert.equal(await app.ev(`document.querySelector("#set-prompt-child").value`), "");
      await save();
      assert.deepEqual(await app.ev(`api.getSettings().then((s) => [s.promptDefault, s.promptChild, s.promptTemplates])`), ["DEF", "", s.promptTemplates]);
      // Restore default on the default part stores no key, and the form shows the built-in text again
      await openSettings();
      await app.ev(`document.querySelector("#set-prompt-default-restore").click()`);
      await save();
      await until(async () => !("promptDefault" in onDisk()), "the default part to go back to the built-in text");
      assert.equal(await app.ev(`api.getSettings().then((s) => s.promptDefault)`), null);
      await openSettings();
      assert.equal(await app.ev(`document.querySelector("#set-prompt-default").value`), DEFAULT_PART);
      await type("#set-prompt-default", "DEF");
      await save();
      await until(async () => onDisk().promptDefault === "DEF", "the default part to be saved again");
      // a relaunch with the same folder reads them back, in the page and in the form
      await app.close({ keep: true });
      const again = await launch({ scenario: PANEL_SCENARIO, dir: app.dir });
      try {
        assert.deepEqual(await again.ev(`api.getSettings().then((s) => [s.promptDefault, s.promptChild, s.promptTemplates])`), ["DEF", "", s.promptTemplates]);
        await openSettings(again);
        assert.equal(await again.ev(`document.querySelector("#set-prompt-default").value`), "DEF");
        assert.equal(await again.ev(`document.querySelector("#set-prompt-child").value`), "");
        assert.deepEqual(await again.ev(`${rows}.map((r) => [r.querySelector(".tpl-name").value, r.querySelector(".tpl-text").value])`), [["Renamed", "T1"]]);
      } finally {
        await again.close();
      }
    },
  },
  heldTypedCheck(false),
  heldTypedCheck(true),
  heldTypedDeleteCheck,
  ...keeperChecks,
  {
    // the sidebar is one flat list of the main sessions, each once, their sub-sessions under them: pinned, open, the
    // rest, each by the last opening or closing; no section titles, folder headers or row buttons
    name: "sidebar-trees",
    modes: ["off"],
    async run(app) {
      await app.newSession();
      // one synchronous evaluation: no list refresh can come between setting the rows and reading the sidebar
      const out = await app.ev(`(() => {
        const keep = { sessions, links, pinned: new Set(ui.pinned), shown: new Set(ui.shown), folded: new Set(ui.folded), moved: new Map(ui.moved), stored: localStorage.getItem(UI_KEY) };
        const S = (sessionId, cwd) => ({ sessionId, cwd, title: sessionId, updatedAt: "2026-11-20T10:00:00Z" });
        const idOf = (r) => r.querySelector(".item").title.split("\\n")[2];
        const rows = () => [...document.querySelectorAll("#session-list > .item-row")];
        const read = () => [...document.querySelectorAll("#session-list > *")].map((el) =>
          el.classList.contains("item-row") ? idOf(el) + ":" + (el.style.getPropertyValue("--depth") || "0") : el.classList.contains("sub-title") ? "~" + (el.querySelector(".sub-toggle span:last-child")?.textContent ?? el.textContent.trim()) : "other " + el.className);
        const meta = (id) => rows().find((r) => idOf(r) === id).querySelector(".m-text").textContent;
        const r = {};
        try {
          sessions = [S("P", "/x/a"), S("C", "/x/b"), S("Q", "/x/a"), S("R", "/x/c")];
          ui.pinned.clear();
          ui.pinned.add("Q");
          ui.pinned.add("C"); // a child's pin does not count
          ui.shown.clear();
          ui.folded.clear();
          ui.moved.clear();
          for (const [k, x] of [["P", 100], ["R", 200], ["Q", 1]]) ui.moved.set(k, x);
          setLinks([{ key: "cli:C", parent: "cli:P", createdAt: 1, parentDeleted: false }]);
          r.first = read();
          r.pinMarks = [...document.querySelectorAll("#session-list .pin-mark")].map((m) => idOf(m.closest(".item-row")));
          r.buttons = document.querySelectorAll("#session-list .item-pin, #session-list .item-del, #session-list .new-here").length;
          ui.shown.add(UiState.keys.closedChildren("P"));
          renderList();
          r.expanded = read();
          r.meta = { P: meta("P"), C: meta("C") };
          // the shown time is brought up to date in place
          const span = rows().find((x) => idOf(x) === "P").querySelector(".m-time");
          span.dataset.at = new Date(Date.now() - 125000).toISOString();
          updateTimes();
          r.time = span.textContent;
          togglePin("C");
          r.childPin = ui.pinned.has("C");
          return r;
        } finally {
          $("#search").value = "";
          sessions = keep.sessions;
          for (const k of ["pinned", "shown", "folded"]) { ui[k].clear(); for (const x of keep[k]) ui[k].add(x); }
          ui.moved.clear();
          for (const [k, x] of keep.moved) ui.moved.set(k, x);
          if (keep.stored === null) localStorage.removeItem(UI_KEY);
          else localStorage.setItem(UI_KEY, keep.stored);
          setLinks(keep.links);
        }
      })()`);
      assert.deepEqual(out.first, ["Q:0", "scripted-work:0", "R:0", "P:0", "~Closed · 1"]);
      assert.deepEqual(out.pinMarks, ["Q"], "the mark on the pinned main session only");
      assert.equal(out.buttons, 0, "no pin, delete or + buttons");
      assert.deepEqual(out.expanded.slice(-3), ["P:0", "~Closed · 1", "C:1"]);
      assert.match(out.meta.P, /^a · \d+ (s|min|h|d|mo|y) · P$/, "folder, time without ago, id");
      assert.match(out.meta.C, /^b · /, "the child shows its own folder");
      assert.equal(out.time, "2 min");
      assert.equal(out.childPin, true, "togglePin leaves a child's stored pin alone");
    },
  },
  {
    // the order follows real openings and closings: opening puts a session on top of the open ones, closing on top of
    // the rest (a parent with its children in its Closed); showing an open one or a rebuilt view moves nothing
    name: "sidebar-order",
    modes: ["off"],
    scenario: ACTION_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const read = () => app.ev(`[...document.querySelectorAll("#session-list > .item-row, #session-list > .sub-title")].map((el) => el.classList.contains("sub-title") ? "~" + (el.querySelector(".sub-toggle span:last-child")?.textContent ?? el.textContent.trim()) : el.querySelector(".item").title.split("\\n")[2])`);
      const moved = (id) => app.ev(`ui.moved.get(${J(id)})`);
      const a = await commsSession(app);
      const b = await commsSession(app);
      assert.deepEqual(await read(), [b, a], "the last opened first");
      await app.ev(`activate(${J(a)})`);
      assert.deepEqual(await read(), [b, a], "showing an open session moves nothing");
      const kid = await commsChild(app, a, "kid", "Do it");
      await app.check(`!${VC(kid)}.busy`, "the child's turn to end");
      assert.deepEqual(await read(), [b, a, kid], "a new child does not move its parent");
      await commsSend(app, b, "hello"); // Copilot lists a session once it had a turn
      await commsSend(app, a, "hello");
      assert.deepEqual(await read(), [b, a, kid], "activity moves nothing");
      await app.ev(`refresh()`); // listed by Copilot, so they stay in the list once closed
      await app.ev(`closeView(${J(b)})`);
      assert.deepEqual(await read(), [a, kid, b]);
      await app.ev(`closeView(${J(a)})`);
      assert.deepEqual(await read(), [a, "~Closed · 1", b], "closed: on top of the rest, its child in its Closed");
      await app.ev(`openSession(sessions.find((s) => s.sessionId === ${J(b)}))`);
      assert.deepEqual(await read(), [b, a, "~Closed · 1"], "opened: on top of the open ones");
      const before = await moved(b);
      await app.ev(`(async () => { const v = ${VC(b)}; await api.closeSession(v.sessionId); await reopenView(v); })()`);
      assert.equal(await moved(b), before, "a view the app rebuilds keeps its date");
      assert.equal(await app.ev(`loadUi().moved.get(${J(b)})`), before, "the date is stored");
      // the stored state of an older version, and a damaged one
      const old = await app.ev(`(() => {
        const stored = localStorage.getItem(UI_KEY);
        try {
          localStorage.setItem(UI_KEY, JSON.stringify({ pinned: ["x"], collapsed: ["/x"], folded: [], shown: ["\\u0000closed:pinned:/x"] }));
          const first = loadUi();
          localStorage.setItem(UI_KEY, JSON.stringify({ moved: { a: 5, b: "x", c: null } }));
          return { size: first.moved.size, pinned: [...first.pinned], damaged: [...loadUi().moved] };
        } finally {
          localStorage.setItem(UI_KEY, stored);
        }
      })()`);
      assert.deepEqual(old, { size: 0, pinned: ["x"], damaged: [["a", 5]] });
      // a session that is gone from a complete list leaves the stored dates
      await app.ev(`(stampMoved("gone"), refresh())`);
      assert.equal(await moved("gone"), undefined);
      assert.equal(await moved(b), before);
    },
  },
  {
    // a session with sub-sessions folds at any level: its descendants leave the list and the fold is stored; a filter
    // shows every tree unfolded and refuses a toggle; activating a hidden session unfolds its ancestors
    name: "sidebar-folds",
    modes: ["off"],
    async run(app) {
      await app.newSession();
      const out = await app.ev(`(() => {
        const sv = views.get("scripted-work");
        const card = {};
        const keep = { sessions, links, held: heldByKey, heldByKind: heldByKindKey, busy: sv.busy, folded: new Set(ui.folded), shown: new Set(ui.shown), active: activeId, stored: localStorage.getItem(UI_KEY) };
        const S = (sessionId) => ({ sessionId, cwd: "/x/a", title: sessionId, updatedAt: "2026-11-20T10:00:00Z" });
        const idOf = (r) => r.querySelector(".item").title.split("\\n")[2];
        const rows = () => [...document.querySelectorAll("#session-list .item-row")].filter((r) => ["P", "C", "G"].includes(idOf(r)));
        const read = () => rows().map((r) => idOf(r) + ":" + (r.style.getPropertyValue("--depth") || "0"));
        const fold = (id) => rows().find((r) => idOf(r) === id)?.querySelector(".item-fold") ?? null;
        const r = {};
        try {
          sessions = [S("P"), S("C"), S("G")];
          ui.folded.clear();
          ui.shown.add(UiState.keys.closedChildren("P")); // nothing is open here: the children sit in P's Closed
          setLinks([{ key: "cli:C", parent: "cli:P", createdAt: 1, parentDeleted: false }, { key: "cli:G", parent: "cli:C", createdAt: 2, parentDeleted: false }]);
          r.open = read();
          r.toggles = ["P", "C", "G"].map((id) => fold(id)?.getAttribute("aria-expanded") ?? null);
          // the toggle sits over its row's slot in the title line; G keeps an empty slot so the titles line up
          r.onSlot = ["P", "C"].map((id) => {
            const t = fold(id).getBoundingClientRect();
            const s = rows().find((x) => idOf(x) === id).querySelector(".item .fold-slot").getBoundingClientRect();
            return Math.abs(t.left - s.left) <= 1 && Math.abs(t.top + t.height / 2 - (s.top + s.height / 2)) <= 2;
          });
          r.slotG = rows().find((x) => idOf(x) === "G").querySelector(".item .fold-slot") !== null;
          const before = activeId;
          fold("P").click();
          r.folded = read();
          r.activeKept = activeId === before;
          r.foldedToggle = fold("P").getAttribute("aria-expanded");
          r.stored = JSON.parse(localStorage.getItem(UI_KEY)).folded;
          r.loaded = loadUi().folded.has("P");
          $("#search").value = "g";
          renderList();
          r.search = read();
          fold("P").click();
          r.searchStatus = $("#side-status").textContent;
          r.searchFolded = [...ui.folded];
          r.searchAfter = read();
          $("#search").value = "";
          ui.folded.add("C");
          renderList();
          activate("G");
          r.unfolded = [...ui.folded];
          r.unfoldedRows = read();
          // a new link that puts the shown session under a folded parent unfolds it; your own fold of it stays
          activate("scripted-work");
          ui.folded.add("P");
          saveUi(); // stored folded, so the check below sees the link's unfold saved
          setLinks([...links, { key: "cli:scripted-work", parent: "cli:C", createdAt: 3, parentDeleted: false }]);
          r.linkUnfolded = !ui.folded.has("P") && JSON.parse(localStorage.getItem(UI_KEY)).folded.length === 0;
          fold("P").click();
          setLinks(links); // a later broadcast without a new link keeps it
          r.ownFold = ui.folded.has("P");
          activate("G");
          // a folded row's markers: the hidden open view works and waits for an answer, G (closed) holds 2 messages
          setLinks({ links, held: { "cli:G": 2 } });
          sv.busy = true;
          sv.openCards.add(card);
          ui.folded.add("P");
          renderList();
          const pRow = rows().find((x) => idOf(x) === "P");
          r.marks = [...pRow.querySelectorAll(".fold-marks > *")].map((m) => [m.className, m.textContent, ...[...m.querySelectorAll(".dot")].map((d) => d.className)].join("|"));
          r.mText = pRow.querySelector(".m .m-text")?.textContent ?? null;
          r.listed = rows().length;
          return r;
        } finally {
          sv.busy = keep.busy;
          sv.openCards.delete(card);
          $("#search").value = "";
          sessions = keep.sessions;
          ui.folded.clear();
          for (const id of keep.folded) ui.folded.add(id);
          ui.shown.clear();
          for (const k of keep.shown) ui.shown.add(k);
          if (keep.stored === null) localStorage.removeItem(UI_KEY);
          else localStorage.setItem(UI_KEY, keep.stored);
          setLinks({ links: keep.links, held: keep.held, heldByKind: keep.heldByKind });
          activate(keep.active);
        }
      })()`);
      assert.deepEqual(out.open, ["P:0", "C:1", "G:2"]);
      assert.deepEqual(out.toggles, ["true", "true", null], "a toggle on each session with sub-sessions");
      assert.deepEqual(out.onSlot, [true, true], "the toggle sits on the slot, at every depth");
      assert.equal(out.slotG, true, "a row without sub-sessions keeps the slot");
      assert.deepEqual(out.folded, ["P:0"], "folding the root hides every level under it");
      assert.equal(out.activeKept, true, "a toggle click does not open the session");
      assert.equal(out.foldedToggle, "false");
      assert.ok(out.stored.includes("P"), "the fold is stored");
      assert.equal(out.loaded, true, "and read back after a restart");
      assert.deepEqual(out.search, ["P:0", "C:1", "G:2"], "a filter shows the tree unfolded");
      assert.equal(out.searchStatus, "Clear the filter to fold or unfold sub-sessions.");
      assert.deepEqual(out.searchFolded, ["P"], "the stored fold is untouched while filtering");
      assert.deepEqual(out.searchAfter, out.search);
      assert.deepEqual(out.unfolded, [], "activating a hidden session unfolds its ancestors");
      assert.deepEqual(out.unfoldedRows, ["P:0", "C:1", "G:2"]);
      assert.equal(out.linkUnfolded, true, "a new link unfolds the shown session's ancestors, stored");
      assert.equal(out.ownFold, true, "folding the shown session's parent yourself is kept (as with folders)");
      assert.deepEqual(out.marks, ["attention|! 1", "fold-dot|1|dot busy", "held-mark|⏸ 2", "count|3"], "the hidden sessions' markers (none for 0), then how many are hidden");
      assert.match(out.mText, /^a · \d+ (d|mo|y) · P$/, "folder, time and id stay on the left");
      assert.equal(out.listed, 1, "P alone is listed");
    },
  },
  {
    // a session's children split into Open and Closed: Closed is collapsed until clicked (stored); a filter shows it
    // expanded and refuses the toggle
    name: "sidebar-closed",
    modes: ["off"],
    async run(app) {
      await app.newSession();
      const out = await app.ev(`(() => {
        const keep = { sessions, links, pinned: new Set(ui.pinned), shown: new Set(ui.shown), folded: new Set(ui.folded), moved: new Map(ui.moved), stored: localStorage.getItem(UI_KEY) };
        const S = (sessionId) => ({ sessionId, cwd: "/x/a", title: sessionId, updatedAt: "2026-11-20T10:00:00Z" });
        const idOf = (r) => r.querySelector(".item").title.split("\\n")[2];
        const read = () => [...document.querySelectorAll("#session-list .sub-title, #session-list .item-row")]
          .map((el) => el.classList.contains("sub-title") ? "~" + (el.querySelector(".sub-toggle span:last-child")?.textContent ?? el.textContent.trim()) : idOf(el));
        const toggle = () => document.querySelector("#session-list .sub-toggle");
        const key = UiState.keys.closedChildren("P");
        const r = {};
        try {
          sessions = [S("P"), S("D"), S("scripted-work")];
          ui.pinned.clear();
          ui.shown.clear();
          ui.folded.clear();
          setLinks([{ key: "cli:scripted-work", parent: "cli:P", createdAt: 1, parentDeleted: false }, { key: "cli:D", parent: "cli:P", createdAt: 2, parentDeleted: false }]);
          r.first = read();
          setLinks({ links, held: { "cli:D": 2 } });
          const marks = document.querySelector("#session-list .sub-title .fold-marks");
          r.marks = marks ? { display: getComputedStyle(marks).display, count: getComputedStyle(marks.querySelector(".count")).display, text: marks.textContent } : null;
          setLinks(links);
          toggle().click();
          r.after = read();
          r.expanded = toggle().getAttribute("aria-expanded");
          r.stored = JSON.parse(localStorage.getItem(UI_KEY)).shown.includes(key);
          r.loaded = loadUi().shown.has(key);
          ui.shown.clear();
          $("#search").value = "x/a";
          renderList();
          r.search = read();
          toggle().click();
          r.status = $("#side-status").textContent;
          r.unchanged = ui.shown.size === 0;
          // the delete flow's own cleanup drops a session's stored state, another's is kept
          for (const id of ["P", "Q"]) { ui.shown.add(UiState.keys.closedChildren(id)); stampMoved(id); }
          forgetSessionUi("P");
          r.deleted = { shown: [...ui.shown].length, p: ui.shown.has(key), movedP: ui.moved.has("P"), movedQ: ui.moved.has("Q"), stored: "P" in JSON.parse(localStorage.getItem(UI_KEY)).moved };
          return r;
        } finally {
          $("#search").value = "";
          sessions = keep.sessions;
          for (const k of ["pinned", "shown", "folded"]) { ui[k].clear(); for (const x of keep[k]) ui[k].add(x); }
          ui.moved.clear();
          for (const [k, x] of keep.moved) ui.moved.set(k, x);
          if (keep.stored === null) localStorage.removeItem(UI_KEY);
          else localStorage.setItem(UI_KEY, keep.stored);
          setLinks(keep.links);
        }
      })()`);
      assert.deepEqual(out.first, ["P", "~Open", "scripted-work", "~Closed · 1"], "D stays out of the list until Closed is opened");
      assert.ok(out.marks, "the collapsed Closed shows its hidden sessions' markers");
      assert.match(out.marks.display, /flex$/, "markers laid out as in a folded row (inline-flex, blockified as a flex item)");
      assert.equal(out.marks.count, "none", "no count pill: N is in the label");
      assert.match(out.marks.text, /2/, "the held message is marked");
      assert.deepEqual(out.after, ["P", "~Open", "scripted-work", "~Closed · 1", "D"]);
      assert.deepEqual([out.expanded, out.stored, out.loaded], ["true", true, true], "the expanded Closed is stored and read back");
      assert.deepEqual(out.search, out.after, "a filter shows it expanded");
      assert.equal(out.status, "Clear the filter to collapse or expand Closed.");
      assert.equal(out.unchanged, true, "the stored state is untouched while filtering");
      assert.deepEqual(out.deleted, { shown: 1, p: false, movedP: false, movedQ: true, stored: false });
    },
  },
  {
    // the context menu of a session row: its items act on the row's session (found by its id when picked), a list
    // drawn again keeps it, a session that left the list closes it
    name: "sidebar-menu",
    modes: ["off"],
    async run(app) {
      await app.newSession();
      const out = await app.ev(`(async () => {
        const keep = { sessions, links, pinned: new Set(ui.pinned), shown: new Set(ui.shown), stored: localStorage.getItem(UI_KEY), newSession: window.newSession, del: window.deleteSessionFlow };
        const S = (sessionId, cwd) => ({ sessionId, cwd, title: sessionId, updatedAt: "2026-11-20T10:00:00Z" });
        const row = (id) => document.querySelector('#session-list .item-row[data-id="' + id + '"]');
        const menu = () => document.querySelector(".row-menu");
        const open = (id, at = { clientX: 60, clientY: 200 }) => row(id).querySelector(".item").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, ...at }));
        const items = () => [...menu().querySelectorAll("button")].map((b) => (b.disabled ? "-" : "") + b.textContent);
        const pick = (name) => [...menu().querySelectorAll("button")].find((b) => b.textContent === name).click();
        const key = (k) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
        const order = () => [...document.querySelectorAll("#session-list > .item-row")].map((r) => r.dataset.id);
        const r = { calls: [] };
        try {
          window.newSession = (...a) => r.calls.push(["new", ...a]);
          window.deleteSessionFlow = (s) => r.calls.push(["delete", s.sessionId]);
          sessions = [S("P", "/x/web-app"), S("C", "/x/web-app"), S("R", "/x/docs")];
          ui.pinned.clear();
          ui.shown.clear();
          ui.shown.add(UiState.keys.closedChildren("P"));
          setLinks([{ key: "cli:C", parent: "cli:P", createdAt: 1, parentDeleted: false }]);
          r.prevented = !open("P");
          r.items = items();
          r.folder = [menu().querySelector(".rm-path").textContent, menu().querySelector(".rm-path").title];
          pick("Pin");
          r.closed = menu() === null;
          r.pinned = [order()[0], !!row("P").querySelector(".pin-mark")];
          open("P");
          pick("Unpin");
          r.unpinned = [order()[0], ui.pinned.has("P")];
          open("C");
          r.child = items();
          open("R"); // a second menu takes the first one's place
          r.one = document.querySelectorAll(".row-menu").length;
          pick("+");
          open("R");
          pick("Delete…");
          open("R");
          renderList();
          r.kept = menu() !== null;
          sessions = sessions.filter((s) => s.sessionId !== "R");
          renderList();
          r.gone = menu() === null;
          open("P");
          key("ArrowDown");
          r.focus1 = document.activeElement.textContent;
          key("End");
          r.focus2 = document.activeElement.textContent;
          key("Escape");
          r.escaped = [menu() === null, document.activeElement === row("P").querySelector(".item")];
          open("P", { clientX: innerWidth - 2, clientY: innerHeight - 2 });
          const b = menu().getBoundingClientRect();
          r.inside = b.right <= innerWidth && b.bottom <= innerHeight;
          document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
          r.outside = menu() === null;
          // the focus taken elsewhere (a card, a dialog) closes it: an Escape there must not leave it behind
          open("P");
          views.get("scripted-work").input.focus();
          r.focusLost = [menu() === null, document.activeElement === views.get("scripted-work").input];
          closeRowMenu();
          // from the keyboard there is no pointer position: under its row
          open("P", { button: 0, clientX: 0, clientY: 0 });
          const m = menu().getBoundingClientRect();
          const p = row("P").getBoundingClientRect();
          r.keyboard = Math.abs(m.left - p.left) < 30 && Math.abs(m.top - p.bottom) < 30;
          key("Escape");
          open("scripted-work");
          r.open = items();
          activate(null);
          pick("Rename…");
          r.rename = [activeId, document.activeElement?.className];
          key("Escape");
          const v = views.get("scripted-work");
          v.setBusy(true);
          open("scripted-work");
          r.busy = items();
          key("Escape");
          v.setBusy(false);
          return r;
        } finally {
          window.newSession = keep.newSession;
          window.deleteSessionFlow = keep.del;
          sessions = keep.sessions;
          for (const k of ["pinned", "shown"]) { ui[k].clear(); for (const x of keep[k]) ui[k].add(x); }
          if (keep.stored === null) localStorage.removeItem(UI_KEY);
          else localStorage.setItem(UI_KEY, keep.stored);
          setLinks(keep.links);
        }
      })()`);
      assert.equal(out.prevented, true, "no menu of the browser's own");
      assert.deepEqual(out.items, ["+", "Pin", "-Rename…", "-New sub-session…", "Delete…"]);
      assert.deepEqual(out.folder, ["📁 web-app", "/x/web-app"]);
      assert.equal(out.closed, true, "a choice closes it");
      assert.deepEqual(out.pinned, ["P", true]);
      assert.deepEqual(out.unpinned, ["scripted-work", false]);
      assert.deepEqual(out.child, ["+", "-Rename…", "-New sub-session…", "Delete…"], "a child cannot be pinned");
      assert.equal(out.one, 1);
      assert.deepEqual(out.calls, [["new", "/x/docs"], ["delete", "R"]]);
      assert.equal(out.kept, true, "a list drawn again keeps it");
      assert.equal(out.gone, true, "its session left the list");
      assert.deepEqual([out.focus1, out.focus2], ["+", "Delete…"], "arrows and End");
      assert.deepEqual(out.escaped, [true, true], "Escape closes it and gives the focus back to the row");
      assert.equal(out.inside, true, "it stays inside the window");
      assert.equal(out.outside, true, "a click elsewhere closes it");
      assert.deepEqual(out.focusLost, [true, true], "the focus going elsewhere closes it, and stays there");
      assert.equal(out.keyboard, true, "the Menu key opens it at its row");
      assert.deepEqual(out.open, ["+", "Pin", "Rename…", "-New sub-session…", "Delete…"]);
      assert.deepEqual(out.rename, ["scripted-work", "title-rename"], "Rename shows the session and edits its title");
      assert.equal(out.busy[2], "-Rename…", "not during a turn");
    },
  },
  {
    // New sub-session… of a row's menu: the New session dialog for a child of that session (open or closed), which
    // starts without a task under its parent; refused without the relay's link
    name: "new-subsession",
    modes: ["off"],
    scenario: ACTION_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const D = `document.querySelector("#prompt-dialog")`;
      const menu = (id) => app.ev(`document.querySelector('#session-list .item-row[data-id="${id}"] .item').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 60, clientY: 200 }))`);
      const child = async (parent, id) => {
        mkdirSync(path.join(app.dir, id));
        await menu(parent);
        await app.ev(`document.querySelector(".row-menu .rm-child").click()`);
        await app.check(`${D}.open`, "the dialog");
        const seen = await app.ev(`[document.querySelector("#prompt-title").textContent, ${D}.querySelector(".folder-path").textContent, ${D}.textContent.includes("Working with the parent")]`);
        await app.ev(`${D}.querySelector(".folder-row")._row.set(${J(path.join(app.dir, id))})`);
        await app.ev(`document.querySelector("#prompt-ok").click()`);
        return seen;
      };
      const depth = (id) => app.ev(`document.querySelector('#session-list .item-row[data-id="${id}"]')?.style.getPropertyValue("--depth") ?? null`);
      const parent = await commsSession(app);
      await commsSend(app, parent, "hello");
      await app.ev(`refresh()`);
      const name = await app.ev(`parentLabel(${J(parent)})`);

      const first = randomUUID();
      assert.deepEqual(await child(parent, first), [`New sub-session of "${name}"`, path.join(app.dir, parent), true]);
      await app.check(`!${D}.open && !!${VC(first)} && tree.parentOf.get(${J(first)}) === ${J(parent)}`, "the child under its parent");
      await app.check(relayConnected(first), "the child on the relay");
      assert.equal(await depth(first), "1");
      assert.equal(await app.ev(`activeId`), first, "the child is shown");
      assert.equal(await app.ev(`${VC(first)}.parentSessionId`), parent);
      assert.equal(promptsOf(app, first).length, 0, "no task was sent");

      // under a parent that is closed here
      await app.ev(`closeView(${J(parent)})`);
      const second = randomUUID();
      await child(parent, second);
      await app.check(`!!${VC(second)} && tree.parentOf.get(${J(second)}) === ${J(parent)}`, "the child of the closed parent");
      assert.equal(await depth(second), "1");
      assert.equal(await app.ev(`views.has(${J(parent)})`), false, "the parent stays closed");

      // refusals of main
      const refused = (fields) => app.ev(`api.newSession(${J(fields)}).then(() => "started", (e) => e.message)`);
      assert.match(await refused({ cwd: app.dir, parentSessionId: "nope" }), /Not a session id\.$/);
      await app.ev(`api.setSettings({ relay: false })`);
      assert.match(await refused({ cwd: app.dir, parentSessionId: parent }), /The relay is switched off in this app, so the new session cannot be linked to its parent\.$/);
      await app.ev(`settingApplied("relay", false)`);
      await menu(parent);
      assert.equal(await app.ev(`document.querySelector(".row-menu .rm-child").disabled`), true, "no sub-sessions without the relay");
      await app.ev(`closeRowMenu()`);
      await app.ev(`api.setSettings({ relay: true })`);
      await app.ev(`settingApplied("relay", true)`);

      // no broker answers: the dialog stays with the reason and the started session is discarded
      await app.ev(`closeView(${J(first)})`);
      await app.ev(`closeView(${J(second)})`);
      await app.broker.stop();
      const { port } = new URL(app.broker.url);
      const deaf = http.createServer((req, res) => res.writeHead(503).end());
      await new Promise((resolve, reject) => deaf.once("error", reject).listen(Number(port), "127.0.0.1", resolve));
      try {
        const third = randomUUID();
        await child(parent, third);
        await app.check(`${D}.querySelector("#prompt-note").textContent !== "" && !document.querySelector("#prompt-ok").disabled`, "the error in the dialog", 25_000);
        assert.match(await app.ev(`${D}.querySelector("#prompt-note").textContent`), /^Could not start the session: .*it did not connect to the relay broker in time\.$/);
        assert.equal(await app.ev(`${D}.open`), true);
        assert.equal(await app.ev(`views.size`), 0, "no view");
        await app.ev(`document.querySelector("#prompt-cancel").click()`);
        await app.ev(`refresh()`);
        assert.equal(await app.ev(`sessions.some((s) => s.sessionId === ${J(third)})`), false, "no session is left");
      } finally {
        deaf.closeAllConnections();
        await new Promise((resolve) => deaf.close(resolve));
      }
    },
  },
  {
    // the sidebar's width: 300 px by default, dragged by its handle within 300-600 px, stored, reset by a double click;
    // the rows' meta line is quieter and the titles regular
    name: "sidebar-width",
    modes: ["off"],
    async run(app) {
      await app.newSession();
      const keep = await app.ev(`localStorage.getItem(UI_KEY)`);
      const width = () => app.ev(`document.getElementById("sidebar").getBoundingClientRect().width`);
      const stored = () => app.ev(`JSON.parse(localStorage.getItem(UI_KEY)).sidebarWidth`);
      const drag = (dx) => app.ev(`(() => {
        const h = document.getElementById("side-handle");
        const x = h.getBoundingClientRect().left;
        const ev = (type, cx) => new PointerEvent(type, { clientX: cx, clientY: 50, button: 0, bubbles: true, cancelable: true });
        h.dispatchEvent(ev("pointerdown", x));
        window.dispatchEvent(ev("pointermove", x + ${dx}));
        window.dispatchEvent(ev("pointerup", x + ${dx}));
      })()`);
      const near = (a, b, msg) => assert.ok(Math.abs(a - b) <= 1, `${msg}: ${a} vs ${b}`);
      try {
        near(await width(), 300, "starts at 300");
        await drag(200);
        near(await width(), 500, "dragged +200");
        near(await stored(), 500, "stored");
        near(await app.ev(`loadUi().sidebarWidth`), 500, "loadUi");
        await drag(1000);
        near(await width(), 600, "capped at 600");
        await drag(-1000);
        near(await width(), 300, "floored at 300");
        await drag(150);
        await app.ev(`document.getElementById("side-handle").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
        near(await width(), 300, "double click resets");
        near(await stored(), 300, "stored after reset");
        const css = await app.ev(`(() => {
          const m = document.querySelector("#session-list .item .m .m-text"), b = document.querySelector("#session-list .item .t b");
          return { meta: m && getComputedStyle(m).color, weight: b && getComputedStyle(b).fontWeight };
        })()`);
        assert.equal(css.meta, "rgb(110, 118, 129)", "meta line colour");
        assert.equal(css.weight, "400", "title weight");
        // a wide stored width yields to a narrow window: the chat column keeps room
        await drag(1000);
        await app.resize(760, 600);
        const narrow = await app.ev(`({ side: document.getElementById("sidebar").getBoundingClientRect().width, main: document.getElementById("main").getBoundingClientRect().width, stored: ui.sidebarWidth })`);
        assert.ok(narrow.side <= 300 + 1, `sidebar capped at 760: ${narrow.side}`);
        assert.ok(narrow.main >= 400, `chat keeps room: ${narrow.main}`);
        assert.equal(narrow.stored, 600, "the stored width is untouched");
      } finally {
        await app.ev(`(() => { const k = ${JSON.stringify(keep)}; if (k === null) localStorage.removeItem(UI_KEY); else localStorage.setItem(UI_KEY, k); ui.sidebarWidth = loadUi().sidebarWidth; applySidebarWidth(); layoutPanels(); })()`);
      }
    },
  },
  {
    // one context select: Copilot's own option is hidden; a switch goes through it live (no reopen, the same Copilot)
    // and is stored as the session's override for the next start
    name: "header-one-context",
    scenario: HEADER_SCENARIO,
    modes: ["off"],
    sessionId: HISTORY_ID, // main switches the context of a UUID session only
    async run(app) {
      const V = `views.get(${JSON.stringify(HISTORY_ID)})`;
      await app.newSession();
      const ids = await app.ev(`[...${V}.selects.querySelectorAll("select")].map((s) => [...s.options].map((o) => o.value).join(","))`);
      assert.equal(ids.filter((v) => v.includes("long_context")).length, 1, `one context select: ${JSON.stringify(ids)}`);
      const before = { view: await app.ev(`(window.__headerView = ${V}, true)`), agents: (await app.runtimes()).join() };
      await app.ev(`(() => { const s = [...${V}.selects.querySelectorAll("select")].find((x) => [...x.options].some((o) => o.value === "inherit")); s.value = "long_context"; s.dispatchEvent(new Event("change")); })()`);
      // the select's liveSwitch (always on the SDK path): the line speaks of no restart (task 4.2)
      await app.check(`${V}.statusEl.textContent === "Context window changed." && !${V}.busy`, "the live switch");
      assert.equal(await app.ev(`${V} === window.__headerView`), before.view, "the same view: no reopen");
      assert.equal((await app.runtimes()).join(), before.agents, "the same Copilot process");
      const stored = JSON.parse(readFileSync(path.join(app.dir, "config", "copilot-relay-desktop", "context-tiers.json"), "utf8"));
      assert.equal(stored[HISTORY_ID], "long_context", "the override is stored for the next start");
      assert.equal(await app.ev(`[...${V}.selects.querySelectorAll("select")].find((x) => [...x.options].some((o) => o.value === "inherit")).value`), "long_context");
    },
  },
  {
    // the ⋯ menu: opens with the focus on its first item, arrows walk it, Esc closes it (focus back on ⋯), a click
    // outside closes it, an item runs and closes it
    name: "header-more-menu",
    scenario: HEADER_SCENARIO,
    modes: ["off"],
    async run(app) {
      await app.newSession();
      const open = () => app.ev(`!${V}.moreMenu.hidden && ${V}.moreBtn.getAttribute("aria-expanded") === "true"`);
      const focused = () => app.ev(`document.activeElement.textContent`);
      await app.click(".session-view.active .more-btn");
      assert.equal(await open(), true, "opened");
      assert.equal(await focused(), "Setup");
      assert.deepEqual(await app.ev(`${V}.moreItems().map((b) => b.textContent)`), ["Setup", "Copy thread", "Close", "Delete"], "no Close all sub-sessions outside a tree");
      const key = (k) => app.ev(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true }))`);
      await key("ArrowDown");
      assert.equal(await focused(), "Copy thread");
      await key("ArrowUp");
      await key("ArrowUp");
      assert.equal(await focused(), "Delete", "Up from the first item wraps to the last");
      await app.pressEscape();
      assert.equal(await open(), false, "Esc closes it");
      assert.equal(await app.ev(`document.activeElement === ${V}.moreBtn`), true, "the focus back on ⋯");
      assert.equal(await app.ev(`!!${V}.busy`), false);
      await app.click(".session-view.active .more-btn");
      assert.equal(await open(), true);
      await app.click(".session-view.active .log");
      assert.equal(await open(), false, "a click outside closes it");
      await app.click(".session-view.active .more-btn");
      await app.click(".session-view.active .more-btn");
      assert.equal(await open(), false, "a second click on ⋯ closes it");
      await app.click(".session-view.active .more-btn");
      await app.ev(`[...${V}.moreMenu.querySelectorAll("button")].find((b) => b.textContent === "Copy thread").click()`);
      assert.equal(await open(), false, "an item closes it");
      await app.check(`${V}.statusEl.textContent === "Thread copied to the clipboard as Markdown."`, "the copy note");
    },
  },
  {
    // the header's Panel menu: its label and tick follow the panel on screen, only available panels are listed; an item
    // shows its panel, the ticked one and "Hide panel" hide it; the focus goes to the button; the keyboard as in ⋯
    name: "header-panel-menu",
    modes: ["all"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const parent = await commsSession(app);
      await commsSend(app, parent, "work");
      await app.check(`!!${VC(parent)}.panelBody.firstElementChild`, "an Activity entry");
      const kid = await commsChild(app, parent, "helper", "Help.");
      await activate(app, parent);
      await frames(app);
      const P = VC(parent), BTN = ".session-view.active .panel-btn";
      const state = () => app.ev(`(() => {
        const v = ${P}, menu = v.panelMenuEl, on = (e) => e.checkVisibility();
        return { label: v.panelBtn.textContent, open: on(menu) && v.panelBtn.getAttribute("aria-expanded") === "true",
          ticked: [v.changesBtn, v.activityBtn, v.commsBtn].filter((b) => b.getAttribute("aria-checked") === "true").map((b) => b.textContent),
          hide: !v.panelHideBtn.hidden };
      })()`);
      const listed = () => app.ev(`[...${P}.panelMenuEl.querySelectorAll("button")].filter((b) => b.checkVisibility()).map((b) => b.textContent)`);
      const focusOnButton = () => app.ev(`document.activeElement === ${P}.panelBtn`);
      const pick = async (name) => {
        await app.click(BTN);
        await app.ev(`(() => { const b = ${P}.${name}; if (!b.checkVisibility()) throw new Error("${name} is not listed"); b.click(); })()`);
        await frames(app);
      };
      const hidden = { label: "Panel ▾", open: false, ticked: [], hide: false };

      // Activity on screen
      assert.ok(await app.ev(`!!document.querySelector(${J(BTN)})`), "the Panel button in the header");
      await app.click(BTN);
      assert.deepEqual(await state(), { label: "Panel: Activity ▾", open: true, ticked: ["Activity"], hide: true }, "opened");
      assert.deepEqual(await listed(), ["Files", "Activity", "Communication", "Hide panel"]);
      assert.equal(await app.ev(`document.activeElement === ${P}.changesBtn`), true, "the focus on the first item");
      await app.pressEscape();
      assert.equal((await state()).open, false, "Esc closes it");
      assert.equal(await focusOnButton(), true, "the focus back on the button");
      await app.click(BTN);
      await app.click(".session-view.active .log");
      assert.equal((await state()).open, false, "a click outside closes it");
      await app.click(BTN);
      await app.click(BTN);
      assert.equal((await state()).open, false, "a second click on the button closes it");

      // an item shows its panel; the ticked item and "Hide panel" hide it
      const comms = { label: "Panel: Communication ▾", open: false, ticked: ["Communication"], hide: true };
      await pick("commsBtn");
      assert.deepEqual(await slotOf(app, parent), { kind: "comms", activity: false, comms: true, activityBtn: true, commsBtn: true }, "Communication shown");
      assert.deepEqual(await state(), comms);
      assert.equal(await focusOnButton(), true, "the focus on the button after a pick");
      await pick("commsBtn");
      assert.equal((await slotOf(app, parent)).comms, false, "the ticked item hides the panel");
      assert.deepEqual(await state(), hidden);
      await pick("commsBtn");
      assert.deepEqual(await state(), comms, "shown again");
      await pick("panelHideBtn");
      assert.equal((await slotOf(app, parent)).comms, false, "Hide panel hides it");
      assert.deepEqual(await state(), hidden);
      assert.equal(await focusOnButton(), true, "the focus on the button after Hide panel");
      await pick("commsBtn");
      await app.ev(`${P}.commsClose.click()`);
      await frames(app);
      assert.deepEqual(await state(), hidden, "hidden with the panel's own »");

      // another session activated: the menu closes
      await app.click(BTN);
      await activate(app, kid);
      assert.equal(await app.ev(`${P}.panelMenuEl.hidden`), true, "a hidden view's menu is closed");
      await activate(app, parent);

      // the focused item goes while the menu is open: the focus stays in the menu, Esc still closes it
      const kidName = await app.ev(`${VC(kid)}.relayName`);
      await commsSend(app, parent, `release_session ${kidName}`, { idle: false });
      const card = `${P}.el.querySelector(".perm.link:not(.done) .opts button.primary")`;
      await app.check(`!!${card}`, "the release card");
      await app.click(BTN);
      await app.ev(`(${P}.commsBtn.focus(), ${card}.click())`);
      await app.check(`tree.parentOf.get(${J(kid)}) == null && ${P}.commsBtn.hidden`, "Communication gone from the menu");
      assert.deepEqual(await listed(), ["Files", "Activity"]);
      assert.equal(await app.ev(`document.activeElement === ${P}.changesBtn`), true, "the focus on an item still listed");
      await app.pressEscape();
      assert.equal((await state()).open, false, "Esc closes the menu");
      await app.check(`!${P}.busy`, "the turn to end");

      // narrow: the label follows the drawer
      await app.resize(620, 520);
      await frames(app);
      assert.deepEqual(await state(), hidden, "the drawer closed");
      await app.click(BTN);
      const box = await app.ev(`(() => { const r = ${P}.panelMenuEl.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()`);
      assert.equal(box, true, "the menu inside a narrow window");
      await app.pressEscape();
      await pick("activityBtn");
      assert.equal((await slotOf(app, parent)).activity, true, "the drawer open");
      assert.equal((await state()).label, "Panel: Activity ▾");
      await app.ev(`${P}.panelClose.click()`);
      await frames(app);
      assert.deepEqual(await state(), hidden, "the drawer closed again");
    },
  },
  {
    // 30 sub-sessions: a button beside the title, the header as high as without it; its list opens over the chat, scrolls, keeps its
    // place and focus through a redraw, and closes on a click outside, Esc, the button and a switch of session
    name: "children-dropdown",
    modes: ["off"],
    async run(app) {
      const id = await app.newSession();
      const root = `cli:${id}`;
      const P = VC(id), BTN = ".session-view.active .rel-children", MENU = `${P}.childrenMenuEl`;
      const link = (n, more = {}) => ({ key: `cli:kid-${n}`, parent: root, name: `kid-${n}`, createdAt: n + 2, ...more });
      const kids = Array.from({ length: 30 }, (_, n) => link(n, n === 1 ? { reported: true } : {}));
      const set = (list) => app.ev(`(setLinks({ links: ${J([{ key: root, parent: null, name: "root", createdAt: 1 }, ...list])} }), renderList(), true)`);
      const open = () => app.ev(`${MENU}.checkVisibility() && ${P}.childrenBtn.getAttribute("aria-expanded") === "true"`);
      const label = () => app.ev(`${P}.childrenBtn.getAttribute("aria-label")`);
      const logTop = () => app.ev(`${P}.log.getBoundingClientRect().top`);
      assert.equal(await app.ev(`${P}.relationsEl.checkVisibility()`), false, "nothing outside a tree");
      const headHeight = await app.ev(`${P}.el.querySelector(".head").offsetHeight`);

      await set([...kids, { key: "cli:grandkid", parent: "cli:kid-2", name: "grandkid", createdAt: 99 }]);
      await frames(app);
      assert.equal(await open(), false, "collapsed at first");
      assert.equal(await app.ev(`${P}.el.querySelector(".head").offsetHeight`), headHeight, "the header keeps its height");
      assert.equal(await app.ev(`${P}.row.getBoundingClientRect().top - ${P}.el.querySelector(".head").getBoundingClientRect().bottom`), 0, "no row under the header");
      assert.equal(await label(), "30 sub-sessions");
      assert.equal(await app.ev(`Math.round(${P}.childrenBtn.getBoundingClientRect().left - ${P}.titleEl.getBoundingClientRect().right)`), 8, "right beside the title");
      assert.equal(await app.ev(`${P}.childrenBtn.innerText.replace(/\\s+/g, " ").trim()`), "30 ▾");

      const top = await logTop();
      await app.click(BTN);
      assert.equal(await open(), true, "opened");
      assert.equal(await logTop(), top, "the chat does not move");
      const box = await app.ev(`(() => { const m = ${MENU}, r = m.getBoundingClientRect(); return { w: r.width, h: r.height, left: r.left - ${P}.childrenBtn.getBoundingClientRect().left, scrolls: m.scrollHeight > m.clientHeight, rows: m.children.length }; })()`);
      assert.ok(box.w >= 260 && box.w <= 420 && box.h <= 320, `the size: ${J(box)}`);
      assert.ok(Math.abs(box.left) <= 1 && box.scrolls && box.rows === 30, `the place and rows: ${J(box)}`);
      assert.deepEqual(await app.ev(`[...${MENU}.children].slice(0, 3).map((r) => r.textContent)`), ["kid-0", "kid-1✓", "kid-2+1"]);

      // a redraw while it is open: a row gone, another reported
      await app.ev(`(${MENU}.children[20].focus(), true)`);
      const scroll = await app.ev(`${MENU}.scrollTop`);
      assert.ok(scroll > 0, "scrolled to the focused row");
      await set(kids.map((k, n) => (n === 25 ? { ...k, reported: true } : k)).filter((_, n) => n !== 29));
      assert.equal(await open(), true, "still open");
      assert.equal(await app.ev(`document.activeElement.textContent`), "kid-20", "the focus kept");
      assert.equal(await app.ev(`${MENU}.scrollTop`), scroll, "the scroll kept");
      assert.equal(await app.ev(`${MENU}.children[25].textContent`), "kid-25✓");
      assert.equal(await label(), "29 sub-sessions");
      await set(kids.filter((_, n) => n !== 20));
      assert.equal(await app.ev(`document.activeElement.textContent`), "kid-21", "the focused row went: the next one");

      await app.pressEscape();
      assert.equal(await open(), false, "Esc closes it");
      assert.equal(await app.ev(`document.activeElement === ${P}.childrenBtn`), true, "the focus back on the button");
      await app.click(BTN);
      await app.click(".session-view.active .composer textarea"); // the middle of the chat is under the list
      assert.equal(await open(), false, "a click outside closes it");
      await app.click(BTN);
      await app.click(BTN);
      assert.equal(await open(), false, "a second click on the button closes it");

      // narrow: inside the view
      await app.click(BTN);
      await app.resize(620, 520);
      await frames(app);
      assert.equal(await app.ev(`(() => { const m = ${MENU}.getBoundingClientRect(), v = ${P}.el.getBoundingClientRect(); return m.left >= v.left && m.right <= v.right && m.bottom <= innerHeight; })()`), true, "inside a narrow view");

      // the last one gone: closed, no bar
      await set([]);
      assert.equal(await app.ev(`${MENU}.hidden && ${P}.relationsEl.hidden`), true, "nothing without sub-sessions");
    },
  },
  {
    // a real parent and child: the child's header shows the parent alone; the parent's button counts a working child; a
    // pick in the list switches to the child and closes the list
    name: "children-dropdown-switch",
    modes: ["off"],
    scenario: COMMS_SCENARIO,
    settings: { relay: true },
    broker: true,
    async run(app) {
      const parent = await commsSession(app);
      const kid = await commsChild(app, parent, "helper", "Help.");
      const P = VC(parent), K = VC(kid);
      await app.check(`!${P}.working && !${K}.working`, "both idle");
      await activate(app, kid);
      assert.equal(await app.ev(`${K}.parentEl.checkVisibility() && ${K}.childrenBtn.hidden`), true, "the parent alone");
      assert.match(await app.ev(`${K}.parentEl.querySelector("button").title`), /^Parent: .*, open\n/);
      await app.click(".session-view.active .rel-chip");
      await app.check(`activeId === ${J(parent)}`, "the parent shown");
      const label = () => app.ev(`${P}.childrenBtn.getAttribute("aria-label")`);
      assert.equal(await label(), "1 sub-session");
      await app.ev(`(${K}.setBusy(true), true)`);
      assert.equal(await label(), "1 sub-session, 1 working");
      assert.equal(await app.ev(`${P}.childrenBusy.checkVisibility() && ${P}.childrenBusy.textContent`), "1");
      await app.ev(`(${K}.setBusy(false), true)`);
      assert.equal(await label(), "1 sub-session");

      // a long title and a parent beside the button: the names give way, nothing leaves the title's column
      const inside = (v) => app.ev(`(() => {
        const t = ${v}.el.querySelector(".head .title"), r = t.getBoundingClientRect(), b = ${v}.childrenBtn.getBoundingClientRect();
        const parts = [...t.querySelectorAll(".title-row > b, .rel:not([hidden]), .rel-children:not([hidden])")].map((e) => e.getBoundingClientRect());
        return { inside: b.right <= r.right + 0.5, apart: parts.every((p, i) => !i || p.left >= parts[i - 1].right), whole: ${v}.childrenBtn.scrollWidth <= ${v}.childrenBtn.clientWidth + 1 };
      })()`);
      const fits = { inside: true, apart: true, whole: true };
      await activate(app, kid);
      await app.ev(`(${K}.titleEl.textContent = "A long session title that needs a lot more room", ${K}.renderChildren([{ id: ${J(parent)}, grandchildren: 0 }]), true)`);
      assert.deepEqual(await inside(K), fits, "a wide window");
      await app.resize(620, 520);
      await frames(app);
      await app.ev(`(${K}.renderChildren([{ id: ${J(parent)}, grandchildren: 0 }]), true)`);
      assert.deepEqual(await inside(K), fits, "a narrow window");
      await app.resize(1280, 800);
      await activate(app, parent);

      // the child waits for your answer: on the button and on its row, until the card is answered
      const ask = () => app.ev(`({ button: ${P}.childrenAsk.checkVisibility() && ${P}.childrenAsk.textContent, row: ${P}.childrenMenuEl.firstElementChild.querySelector(".attention")?.textContent ?? null })`);
      assert.deepEqual(await ask(), { button: false, row: null });
      await app.ev(`(window.__card = document.createElement("div"), ${K}.append(__card), ${K}.openCard(__card), true)`);
      assert.deepEqual(await ask(), { button: "! 1", row: "!" });
      assert.equal(await label(), "1 sub-session, 1 waiting for your answer");
      await app.ev(`(${K}.closeCard(__card), true)`);
      assert.deepEqual(await ask(), { button: false, row: null });

      // a closed relative's dot is hollow
      const hollow = await app.ev(`(() => { const d = document.createElement("span"); d.className = "dot off"; ${P}.parentEl.append(d); const c = getComputedStyle(d); const r = { bg: c.backgroundColor, ring: c.boxShadow !== "none" }; d.remove(); return r; })()`);
      assert.deepEqual(hollow, { bg: "rgba(0, 0, 0, 0)", ring: true });
      await app.click(".session-view.active .rel-children");
      await app.click(".session-view.active .rel-row");
      await app.check(`activeId === ${J(kid)}`, "the child shown");
      assert.equal(await app.ev(`${P}.childrenMenuEl.hidden`), true, "a pick closes the list");
      assert.equal(await app.ev(`document.activeElement === ${K}.input`), true, "the focus in the child's message box");
      await app.ev(`(setLinks({ links: [{ key: "cli:${kid}", parent: null, parentDeleted: true, name: "kid", createdAt: 2 }] }), renderList(), true)`);
      assert.equal(await app.ev(`${K}.parentEl.textContent`), "↑ deleted");
    },
  },
  {
    // the session id beside the folder: shown in full, a pointer over it, a click copies it and shows a toast under it
    name: "header-session-id",
    scenario: HEADER_SCENARIO,
    modes: ["off"],
    async run(app) {
      await app.newSession();
      const id = await app.ev(`${V}.sessionId`);
      assert.ok(id, "the view has a session id");
      assert.equal(await app.ev(`${V}.el.querySelector(".head .session-id").textContent`), id, "the id in the header");
      assert.equal(await app.ev(`getComputedStyle(${V}.idEl).cursor`), "pointer", "a pointer over it");
      const toastUnderId = `(() => { const t = document.querySelector(".toast"); if (!t || t.textContent !== "Session id copied") return false; return t.getBoundingClientRect().top >= ${V}.idEl.getBoundingClientRect().bottom; })()`;
      await app.click(".session-view.active .head .session-id");
      await app.check(toastUnderId, "a toast under the id");
      assert.equal(await app.ev(`navigator.clipboard.readText()`), id, "the id on the clipboard");
      await app.check(`!document.querySelector(".toast")`, "the toast goes by itself");
      await app.ev(`(${V}.idEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })), true)`);
      await app.check(toastUnderId, "Enter copies it too");
      assert.equal(await app.ev(`document.querySelectorAll(".toast").length`), 1, "one toast at a time");
    },
  },
  {
    // a model switch Copilot asks to confirm (task 4.1; the scripted runtime's `overflow`): the dialog, Cancel first and
    // focused; Esc and Cancel leave the model (the select goes back, no line); the long context window when offered
    // (the Context select follows it, stored for the next start); Compact and switch (the view busy while Copilot
    // compacts, then the line with the figures and the new model; the compacted conversation fits, so no question
    // after it); Stop during a compaction ends the wait, not the compaction (a pick meanwhile is refused, and the
    // outcome comes as a line). An applied switch says nothing. At the end, every switchTo as the runtime got it (read
    // once, when all is quiet: the runtime writes its record by a rename, which a read at the same time makes fail)
    name: "model-switch-dialog",
    scenario: MODEL_SWITCH_SCENARIO,
    modes: ["off"],
    sessionId: HISTORY_ID, // main stores the context window of a UUID session
    async run(app) {
      const V = `views.get(${JSON.stringify(HISTORY_ID)})`;
      await app.newSession();
      const modelSelect = `[...${V}.selects.querySelectorAll("select")].find((x) => [...x.options].some((o) => o.value === "gpt-5.5"))`;
      const contextSelect = `[...${V}.selects.querySelectorAll("select")].find((x) => [...x.options].some((o) => o.value === "inherit"))`;
      const pick = (value) => app.ev(`(() => { const s = ${modelSelect}; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change")); })()`);
      const lines = () => app.ev(`[...${V}.el.querySelectorAll(".msg.system, .msg.error")].map((e) => e.textContent)`);
      // the lines so far in the error: a wrong line says more than a missing one
      const line = (text, what) =>
        app.check(`[...${V}.el.querySelectorAll(".msg.system, .msg.error")].some((e) => e.textContent === ${JSON.stringify(text)})`, what).catch(async (e) => {
          const at = await app.ev(`({ open: document.querySelector("#model-switch").open, rv: document.querySelector("#model-switch").returnValue, busy: !!${V}.busy, status: ${V}.statusEl.textContent, model: ${modelSelect}.value })`);
          let rec = null;
          try {
            rec = JSON.parse(readFileSync(path.join(app.dir, "copilot-home", "session-state", HISTORY_ID, "scripted-runtime.json"), "utf8")).switches;
          } catch {}
          throw new Error(`${e.message}; the lines: ${JSON.stringify(await lines())}; ${JSON.stringify(at)}; ${JSON.stringify(rec)}`);
        });
      const dialog = `document.querySelector("#model-switch")`;
      const shown = async (what) => {
        await app.check(`${dialog}.open`, `the dialog (${what})`);
        return app.ev(`({ title: document.querySelector("#ms-title").textContent, text: document.querySelector("#ms-text").textContent, long: document.querySelector("#ms-long").hidden ? null : document.querySelector("#ms-long").textContent, focus: document.activeElement.id })`);
      };
      // a cancel's answer rebuilds the selects (the options as they are; nothing else does, nothing changed): waited for
      // before the next pick, which would otherwise reach the handle first and replace the question (a race the window
      // keeps silent: model-switch.test.mjs)
      const mark = () => app.ev(`(window.__modelSelect = ${modelSelect}, true)`);
      const rebuilt = (what) => app.check(`${modelSelect} !== window.__modelSelect`, what);
      const count = (await lines()).length;

      // Esc: nothing changes
      await pick("small-128k");
      assert.deepEqual(await shown("Esc"), {
        title: "Switch to Small 128K?",
        text: "The conversation (150k tokens) is larger than Small 128K's context window (128k).",
        long: null,
        focus: "ms-cancel",
      });
      assert.equal(await app.ev(`${modelSelect}.value`), "claude-sonnet-5.5", "the select shows the model that runs");
      await mark();
      await app.pressEscape();
      await app.check(`!${dialog}.open`, "the dialog to close");
      await rebuilt("the cancel's answer");
      assert.equal(await app.ev(`${modelSelect}.value`), "claude-sonnet-5.5");
      // Cancel: the same
      await pick("small-128k");
      await shown("Cancel");
      await mark();
      await app.click("#ms-cancel");
      await app.check(`!${dialog}.open`, "the dialog to close");
      await rebuilt("the cancel's answer");
      assert.equal(await app.ev(`${modelSelect}.value`), "claude-sonnet-5.5");
      assert.deepEqual((await lines()).slice(count), [], "a cancel adds no line");

      // the long context window, offered for this model
      await pick("long-128k");
      assert.equal((await shown("long context")).long, "Use the long context window (1M)");
      await app.click("#ms-long");
      await line("Model: Long 128K, with the long context window (1M).", "the long context line");
      assert.equal(await app.ev(`${modelSelect}.value`), "long-128k");
      assert.equal(await app.ev(`${contextSelect}.value`), "long_context", "the Context select follows it");
      const stored = JSON.parse(readFileSync(path.join(app.dir, "config", "copilot-relay-desktop", "context-tiers.json"), "utf8"));
      assert.equal(stored[HISTORY_ID], "long_context", "stored for the next start");

      // an applied switch says nothing
      let before = (await lines()).length;
      await pick("gpt-5.5");
      await app.check(`${modelSelect}.value === "gpt-5.5" && !${dialog}.open`, "the applied switch");
      await new Promise((r) => setTimeout(r, 300));
      assert.equal((await lines()).length, before, "an applied switch adds no line");

      // compact and switch: busy while Copilot compacts, then the figures and the new model
      await pick("small-128k");
      await shown("compact");
      await app.click("#ms-compact");
      await app.check(`${V}.busy && ${V}.statusEl.textContent === "Compacting the conversation for Small 128K… (Stop ends the wait)"`, "the view busy while Copilot compacts");
      await line("Model: Small 128K. Copilot compacted the conversation first (150k → 22k tokens).", "the compaction line");
      assert.equal(await app.ev(`${modelSelect}.value`), "small-128k");
      assert.equal(await app.ev(`!!${V}.busy`), false);

      // the compacted conversation fits: the other 128k model applies without a question (then a turn, before the
      // next pick: a pick's answer read after a later pick's switch carries that model, and the window's not-changed
      // line fires; backlog 2026-12-04-sdk-model-switch-dialog-deferred.md, C)
      before = (await lines()).length;
      await pick("long-128k");
      // a turn makes the conversation 150k again (the scenario's prompts)
      await app.send("more");
      await app.check(`!${V}.busy && [...${V}.el.querySelectorAll(".msg.agent")].some((e) => e.textContent.includes("Answer to more."))`, "the turn");
      assert.equal(await app.ev(`${modelSelect}.value`), "long-128k");
      assert.equal(await app.ev(`${dialog}.open`), false, "no question");
      assert.equal((await lines()).length, before, "no line for the applied switch");

      // Stop during a compaction: the wait ends at once; a pick meanwhile is refused (the select goes back); Copilot
      // goes on, and its outcome comes as a line
      await pick("small-128k");
      assert.equal((await shown("Stop")).text, "The conversation (150k tokens) is larger than Small 128K's context window (128k).");
      await app.click("#ms-compact");
      await app.check(`${V}.busy`, "the compaction");
      await app.ev(`${V}.stopBtn.click()`);
      await app.check(`[...${V}.el.querySelectorAll(".msg.system")].some((e) => e.textContent.startsWith("Stopped waiting. Copilot may still finish the compaction and switch to Small 128K"))`, "the Stop line");
      assert.equal(await app.ev(`${modelSelect}.value`), "long-128k", "not switched yet");
      await pick("gpt-5.5");
      await line("Could not change Model: Wait until Copilot finishes compacting the conversation.", "the refused pick");
      assert.equal(await app.ev(`${modelSelect}.value`), "long-128k", "the select went back");
      await line("Copilot compacted the conversation (150k to 22k tokens) and switched to Small 128K.", "the late outcome");
      await app.check(`${modelSelect}.value === "small-128k"`, "the select follows the switch");
      assert.deepEqual((await lines()).filter((t) => /^Could not|^Model was not changed/.test(t)), ["Could not change Model: Wait until Copilot finishes compacting the conversation."], "no other error, no not-changed line");

      // every switchTo as the runtime got it: [model, decision]; the refused pick sent none
      await app.check(`!${V}.busy`, "all quiet");
      await new Promise((r) => setTimeout(r, 300));
      const { switches } = JSON.parse(readFileSync(path.join(app.dir, "copilot-home", "session-state", HISTORY_ID, "scripted-runtime.json"), "utf8"));
      assert.deepEqual(switches.map((p) => [p.modelId, p.compactionDecision ?? "-"]), [
        ["small-128k", "-"], ["small-128k", "cancel"], // Esc
        ["small-128k", "-"], ["small-128k", "cancel"], // Cancel
        ["long-128k", "-"], ["long-128k", "cancel"], ["long-128k", "-"], // the long context window: cancel, then the tier
        ["gpt-5.5", "-"],
        ["small-128k", "-"], ["small-128k", "compact"],
        ["long-128k", "-"], // fits after the compaction
        ["small-128k", "-"], ["small-128k", "compact"], // Stop
      ]);
      assert.deepEqual([switches[4].contextTier, switches[6].contextTier], ["default", "long_context"]);
    },
  },
  {
    // message hits under the title/folder list: the filter field also searches the sessions' histories
    name: "content-search-sidebar",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      await playScenario(app);
      const dir = path.join(app.dir, "copilot-home", "session-state", HISTORY_ID);
      mkdirSync(dir, { recursive: true });
      const events = [
        { type: "session.start", data: {}, timestamp: new Date().toISOString() },
        { type: "user.message", data: { content: "alpha <b> one" }, timestamp: new Date().toISOString() },
        { type: "user.message", data: { content: "[from api-1]\nalpha two" }, timestamp: new Date().toISOString() },
        { type: "assistant.message", data: { messageId: "m1", content: "Alpha three" }, timestamp: new Date().toISOString() },
      ];
      writeFileSync(path.join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
      await app.reload();
      const type = (text) => app.ev(`(() => { const i = document.querySelector("#search"); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input")); })()`);
      const section = `document.querySelector("#session-list .content-results")`;
      await type("alpha");
      let r;
      await until(async () => {
        r = await app.ev(`(() => {
          const s = ${section};
          if (!s || !s.querySelector(".content-hit")) return null;
          const hits = [...s.querySelectorAll(".content-hit")];
          return {
            header: s.querySelector(".group-title").textContent.trim(),
            marks: hits.map((e) => e.querySelector("mark")?.textContent),
            firstText: hits[0].textContent,
            bElements: hits[0].querySelectorAll("b").length,
            props: hits.map((e) => e._hit?.sessionId),
          };
        })()`);
        return r;
      }, "the content section");
      assert.equal(r.header, "In messages (3 in 1 sessions)", JSON.stringify(r));
      assert.deepEqual(r.marks, ["alpha", "alpha", "Alpha"]);
      assert.ok(r.firstText.includes("<b>"), r.firstText);
      assert.equal(r.bElements, 0);
      assert.deepEqual(r.props, [HISTORY_ID, HISTORY_ID, HISTORY_ID]);
      await type("api-1"); // a sender header is not searchable
      await new Promise((res) => setTimeout(res, 800));
      assert.equal(await app.ev(`!!${section}`), false);
      await type("a"); // below two characters
      await new Promise((res) => setTimeout(res, 800));
      assert.equal(await app.ev(`!!${section}`), false);
    },
  },
  {
    // Ctrl+F: the find bar counts and highlights the word in the main-thread bubbles only, steps with wrap-around,
    // Esc clears the highlights
    name: "find-bar",
    modes: ["off"],
    async run(app) {
      await playScenario(app);
      const WORD = "look"; // "Look around." and "I'll look around first."
      const n = await mainCount(app, V, WORD);
      assert.ok(n >= 2, `the word in the main thread: ${n}`);
      assert.equal(await openFind(app, V), true, "Ctrl+F opens the bar");
      assert.equal(await app.ev(`document.activeElement === ${V}.findBar.input`), true, "the input has the focus");
      await typeFind(app, V, WORD);
      await app.check(`${findState(V)}.counter === "1/${n}"`, `the counter 1/${n}`);
      assert.equal(await app.ev(`CSS.highlights.get("find-match")?.size`), n);
      assert.equal(await app.ev(`CSS.highlights.get("find-current")?.size`), 1);
      assert.equal(await app.ev(`[...CSS.highlights.get("find-match")].every((r) => r.toString().toLowerCase() === ${JSON.stringify(WORD)})`), true);
      await findKey(app, V, "Enter");
      assert.equal((await app.ev(findState(V))).counter, `2/${n}`);
      await findKey(app, V, "Enter", { shiftKey: true });
      await findKey(app, V, "Enter", { shiftKey: true });
      assert.equal((await app.ev(findState(V))).counter, `${n}/${n}`, "Shift+Enter wraps to the last");
      await findKey(app, V, "ArrowDown");
      assert.equal((await app.ev(findState(V))).counter, `1/${n}`, "↓ wraps to the first");
      await findKey(app, V, "Escape");
      const closed = await app.ev(findState(V));
      assert.equal(closed.hidden, true, "Esc hides the bar");
      assert.equal(await app.ev(`CSS.highlights.get("find-match")?.size ?? 0`), 0, "Esc clears the highlights");
      assert.equal(await app.ev(`document.activeElement === ${V}.input`), true, "Esc gives the message box the focus");
      // a word only inside a tool group's output is not searched
      assert.equal(await app.ev(`${V}.log.textContent.includes("hello")`), true, "the tool output is in the log");
      await openFind(app, V);
      await typeFind(app, V, "hello");
      await app.check(`${findState(V)}.counter === "0/0"`, "the counter 0/0");
      assert.equal(await app.ev(`CSS.highlights.get("find-match")?.size ?? 0`), 0);
      // what of a bubble is text: a replayed relay message's sender header, the buttons and the time are not; a match
      // across elements is one range; a match in a closed <details> of an answer opens it
      const probe = await app.ev(`(() => {
        const log = document.createElement("div");
        const user = document.createElement("div");
        user.className = "msg user";
        user.innerHTML = '<div class="body">[from api-1]\\n[folder "/w"]\\nsay api-1</div><div class="acts"><button class="act">Fork</button><button class="copy">Copy</button></div><span class="time">12:34</span>';
        const agent = document.createElement("div");
        agent.className = "msg agent";
        agent.innerHTML = '<div class="md"><p>al<b>ph</b>a</p><details><summary>More</summary>alpha inside</details></div>';
        const group = document.createElement("details");
        group.className = "group work";
        group.textContent = "alpha in a tool";
        log.append(user, agent, group);
        const bar = new FindBar(log);
        const found = (q) => (bar.open(q), bar.matches.map((m) => m.range.toString()));
        const r = { header: found("api-1"), folder: found("folder"), fork: found("fork"), time: found("12:34"), alpha: found("alpha") };
        r.exact = bar.goTo({ k: 1, before: "", after: " inside" }).exact;
        r.counter = bar.count.textContent;
        r.open = agent.querySelector("details").open;
        bar.close();
        return r;
      })()`);
      assert.deepEqual(probe, { header: ["api-1"], folder: [], fork: [], time: [], alpha: ["alpha", "alpha"], exact: true, counter: "2/2", open: true });
    },
  },
  {
    // the current match ends in the middle of the log at any chat text size
    name: "find-bar-scale",
    modes: ["off"],
    async run(app) {
      await firstTurn(app);
      await app.ev(`(() => {
        for (let i = 1; i <= 200; i++) {
          const m = document.createElement("div");
          m.className = "msg agent";
          m.innerHTML = '<div class="md"><p>match ' + i + '</p></div>';
          ${V}.log.append(m);
        }
      })()`);
      for (const scale of [1, 0.7, 2]) {
        await app.ev(`(() => { ui.chatScale = ${scale}; applyChatScale(); })()`);
        await openFind(app, V);
        await typeFind(app, V, "match 150");
        await app.check(`${findState(V)}.counter === "1/1"`, "the match");
        await frames(app);
        const off = await app.ev(`(() => {
          const r = [...CSS.highlights.get("find-current")][0].getBoundingClientRect(), b = ${V}.log.getBoundingClientRect();
          return (r.top + r.bottom - b.top - b.bottom) / 2;
        })()`);
        assert.ok(Math.abs(off) <= 40, `at chat scale ${scale} the match is ${off} px from the log's middle`);
        await findKey(app, V, "Escape");
        await scrollTo(app, `${V}.log`, 0);
      }
    },
  },
  {
    // only the active view's bar highlights; a closed view leaves no ranges and throws nothing
    name: "find-bar-switch",
    modes: ["off"],
    async run(app) {
      await firstTurn(app);
      const WORD = "look";
      const n = await mainCount(app, V, WORD);
      await openFind(app, V);
      await typeFind(app, V, WORD);
      await app.check(`${findState(V)}.counter === "1/${n}"`, `the counter 1/${n}`);
      // live: a new message with the word counts, the current match stays
      await findKey(app, V, "Enter");
      await app.send("Look at both checks.");
      await app.answerPermission();
      await app.idle();
      await app.check(`${findState(V)}.counter === "2/${n + 1}"`, `the counter 2/${n + 1}`);
      assert.equal(await app.ev(`CSS.highlights.get("find-match")?.size`), n + 1);
      await app.startSession(app.dir); // a second session, in the launch's folder: the active view
      const id = await app.ev(`[...views.keys()].find((id) => id !== "scripted-work") ?? null`);
      assert.ok(id, "a second view");
      const other = `views.get(${JSON.stringify(id)})`;
      await app.ev(`(() => { const v = ${other}; v.input.value = "Look around."; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
      await app.check(`(() => { const v = ${other}; return !v.busy && Date.now() - (v.lastUpdate ?? 0) > 300; })()`, "the second view's turn");
      assert.ok((await mainCount(app, other, WORD)) > 0, "the word is in the second view too");
      const rangesIn = (v) => app.ev(`[...(CSS.highlights.get("find-match") ?? [])].filter((r) => ${v}.log.contains(r.startContainer)).length`);
      assert.equal(await rangesIn(other), 0, "no ranges in the second view");
      assert.equal(await app.ev(`CSS.highlights.get("find-match")?.size ?? 0`), 0, "the hidden view's ranges are not shown");
      await app.ev(`activate("scripted-work")`);
      assert.equal(await rangesIn(V), n + 1, "the ranges are back");
      assert.equal(await app.ev(`CSS.highlights.get("find-current")?.size`), 1);
      await app.ev(`(window.__errors = [], addEventListener("error", (e) => __errors.push(e.message)), addEventListener("unhandledrejection", (e) => __errors.push(String(e.reason))), true)`);
      await app.ev(`closeView("scripted-work")`);
      await app.check(`!views.has("scripted-work")`, "the view to close");
      await frames(app);
      assert.deepEqual(await app.ev(`__errors`), []);
      assert.equal(await app.ev(`CSS.highlights.get("find-match")?.size ?? 0`), 0, "no ranges left");
      assert.equal(await app.ev(`CSS.highlights.get("find-current")?.size ?? 0`), 0);
    },
  },
  {
    // a sidebar hit opens the session and lands the find bar on that hit; a hit no match agrees with says so
    name: "content-jump",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const v = `views.get(${id})`;
      await seedHistory(app, v);
      const WORD = "look";
      const n = await mainCount(app, v, WORD);
      assert.ok(n >= 2, `the word in the main thread: ${n}`);
      await typeSearch(app, WORD);
      await untilHits(app);
      await closeAndList(app, id);
      await app.ev(`document.querySelectorAll("#session-list .content-hit")[1].click()`);
      await app.check(`!!${v}`, "the session to open");
      await app.check(`${findState(v)}.counter === "2/${n}"`, `the counter 2/${n}`);
      const r = await app.ev(`(() => {
        const b = ${v}.findBar;
        const cur = [...CSS.highlights.get("find-current")];
        const rect = cur[0].getBoundingClientRect();
        const box = ${v}.log.getBoundingClientRect();
        return { open: b.isOpen, input: b.input.value, text: cur.map((x) => x.toString().toLowerCase()), inView: rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1, note: b.note.hidden, active: activeId };
      })()`);
      assert.deepEqual(r, { open: true, input: WORD, text: [WORD], inView: true, note: true, active: HISTORY_ID });
      // a jump with no hit (the session row) opens the bar on the first match
      await app.ev(`document.querySelector("#session-list .content-title").click()`);
      await app.check(`${findState(v)}.counter === "1/${n}"`, `the counter 1/${n}`);
    },
  },
  {
    // a snippet clicked while its session is still resuming (after the row's own click): the bar lands after the
    // replay, on that hit, with no note
    name: "content-jump-resuming",
    modes: ["off"],
    sessionId: HISTORY_ID,
    scenario: path.join(SCENARIOS, "slow-load-scenario.mjs"),
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const v = `views.get(${id})`;
      await seedHistory(app, v, async () => { await app.reload(); await app.check(`${v} && !${v}.resuming`, "the reload to settle"); });
      const n = await mainCount(app, v, "look");
      await typeSearch(app, "look");
      await untilHits(app);
      await closeAndList(app, id);
      await app.ev(`document.querySelector("#session-list .content-title").click()`);
      await app.check(`${v}?.resuming`, "the session to be resuming");
      await app.ev(`document.querySelectorAll("#session-list .content-hit")[1].click()`);
      await app.check(`${findState(v)}.counter === "2/${n}"`, `the counter 2/${n}`);
      await frames(app);
      const r = await app.ev(`(() => {
        const b = ${v}.findBar;
        const cur = [...CSS.highlights.get("find-current")];
        const rect = cur[0].getBoundingClientRect();
        const box = ${v}.log.getBoundingClientRect();
        return { resuming: ${v}.resuming, counter: b.count.textContent, text: cur.map((x) => x.toString().toLowerCase()), inView: rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1, note: b.note.hidden };
      })()`);
      assert.deepEqual(r, { resuming: false, counter: `2/${n}`, text: ["look"], inView: true, note: true });
    },
  },
  {
    // a hit the view does not agree with, and a session whose open fails: the note, no unhandled rejection
    name: "content-jump-dead",
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const v = `views.get(${id})`;
      await seedHistory(app, v);
      await typeSearch(app, "look");
      await untilHits(app);
      await app.ev(`(() => { const e = document.querySelectorAll("#session-list .content-hit")[1]; e._hit = { ...e._hit, k: 99, before: "zzzzzz", after: "zzzzzz" }; e.click(); })()`);
      await app.check(`${v}.findBar.isOpen && !${v}.findBar.note.hidden`, "the note");
      assert.equal(await app.ev(`${v}.findBar.note.textContent`), "This hit was not found in the loaded view");
      // the next search clears it
      await typeFind(app, v, "look around");
      await app.check(`${v}.findBar.note.hidden`, "the note gone");
      await app.ev(`${v}.findBar.close()`);
      assert.equal(await app.ev(`${v}.findBar.note.hidden`), true);
    },
  },
  {
    name: "content-jump-failed-open",
    modes: ["off"],
    sessionId: HISTORY_ID,
    scenario: path.join(SCENARIOS, "failing-load-scenario.mjs"),
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const v = `views.get(${id})`;
      await seedHistory(app, v, async () => { await app.reload(); await app.check(`${v} && ${v}.dead && !${v}.resuming`, "the dead view"); });
      await typeSearch(app, "look");
      await untilHits(app);
      await app.ev(`(window.__errors = [], addEventListener("error", (e) => __errors.push(e.message)), addEventListener("unhandledrejection", (e) => __errors.push(String(e.reason))), true)`);
      await app.ev(`document.querySelectorAll("#session-list .content-hit")[1].click()`);
      await app.check(`${v} && ${v}.dead && !${v}.resuming && ${v}.findBar.isOpen`, "the bar open over the dead view");
      await frames(app);
      assert.deepEqual(await app.ev(`__errors`), []);
      // nothing was replayed (Copilot refused the resume before the history was read, design 3.6): the bar finds nothing in the dead view
      assert.equal(await app.ev(`${v}.findBar.matches.length`), 0, "nothing replayed to search");
    },
  },
  {
    // the history holds raw Markdown, the view shows it rendered: the jump still agrees on the hit (no note)
    name: "content-jump-markdown",
    modes: ["off"],
    sessionId: HISTORY_ID,
    scenario: path.join(SCENARIOS, "markdown-scenario.mjs"),
    async run(app) {
      const id = JSON.stringify(HISTORY_ID);
      const v = `views.get(${id})`;
      await app.newSession();
      await app.send("Go.");
      await app.idle();
      const at = new Date().toISOString();
      const events = [
        { type: "session.start", data: {}, timestamp: at },
        { type: "user.message", data: { content: "Go." }, timestamp: at },
        { type: "assistant.message", data: { messageId: "md1", content: ANSWER_MARKDOWN }, timestamp: at },
      ];
      const dir = path.join(app.dir, "copilot-home", "session-state", HISTORY_ID);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
      await app.reload();
      for (const [word, near] of [["folder", "electron"], ["second", "item with link text"]]) {
        await typeSearch(app, word);
        await app.check(`document.querySelectorAll("#session-list .content-hit").length >= 1`, "the message hit");
        await closeAndList(app, id);
        await app.ev(`document.querySelectorAll("#session-list .content-hit")[0].click()`);
        await app.check(`${findState(v)}.counter === "1/1"`, `the counter 1/1 for ${word}`);
        await frames(app);
        const r = await app.ev(`(() => {
          const b = ${v}.findBar;
          return { note: b.note.hidden, text: [...CSS.highlights.get("find-current")].map((x) => x.toString().toLowerCase()), around: b.matches[b.current].text.includes(${JSON.stringify(near)}) };
        })()`);
        assert.deepEqual(r, { note: true, text: [word], around: true }, word);
        await app.ev(`${v}.findBar.close()`);
      }
    },
  },
  {
    // a question of the agent (design 5.1, task 4.4; question-scenario.mjs): the question and its choices are plain
    // text (the model's markup stays as written); a choice answers it and the turn goes on; the text box answers in
    // the user's own words; Stop while the card is open ends the turn and the card, and nothing more of the turn plays
    name: "question-card",
    scenario: QUESTION_SCENARIO,
    modes: ["off"],
    async run(app) {
      await app.newSession();
      const card = `${V}.el.querySelector(".perm.question:not(.done)")`;
      const replies = () => app.ev(`[...${V}.log.querySelectorAll(".msg.agent")].map((e) => e.textContent.trim())`);
      const lastDone = () => app.ev(`[...${V}.el.querySelectorAll(".perm.question.done")].at(-1)?.querySelector(".opts").textContent`);

      // a choice
      await app.send("Change a file.");
      await app.check(`!!${card}`, "the question card");
      assert.deepEqual(
        await app.ev(`(() => {
          const c = ${card};
          return { question: c.querySelector(".question-text").textContent, inside: c.querySelector(".question-text").children.length, choices: [...c.querySelectorAll(".opts > button")].map((b) => [b.textContent, b.children.length]), box: !!c.querySelector("input.question-answer"), status: ${V}.statusEl.textContent };
        })()`),
        { question: QUESTION_TEXT, inside: 0, choices: QUESTION_CHOICES.map((c) => [c, 0]), box: true, status: "Copilot asks you a question…" },
        "the card: plain text",
      );
      await app.ev(`[...${card}.querySelectorAll(".opts > button")][1].click()`);
      await app.check(`!${card}`, "the card answered");
      await app.idle();
      assert.equal(await lastDone(), `→ ${QUESTION_CHOICES[1]}`);
      assert.ok((await replies()).some((t) => t.includes(QUESTION_DONE(1))), "the turn went on after the answer");

      // the user's own words
      await app.send("Another one.");
      await app.check(`!!${card}`, "the second question card");
      await app.ev(`(() => { const i = ${card}.querySelector("input.question-answer"); i.value = "  src/c.ts  "; i.dispatchEvent(new Event("input")); })()`);
      await app.ev(`${card}.querySelector(".question-free button").click()`);
      await app.check(`!${card}`, "the second card answered");
      await app.idle();
      assert.equal(await lastDone(), "→ src/c.ts");
      assert.ok((await replies()).some((t) => t.includes(QUESTION_DONE(2))), "the turn went on after the typed answer");

      // Stop while the card is open: the turn ends, the card goes, the rest of the turn never plays
      await app.send("A third one.");
      await app.check(`!!${card}`, "the third question card");
      await app.ev(`${V}.stopBtn.click()`);
      await app.check(`!${card}`, "the card to go with the Stop");
      await app.idle();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal((await replies()).some((t) => t.includes(QUESTION_DONE(3))), false, "nothing of the stopped turn played");
      assert.equal(await app.ev(`!!${V}.busy`), false);

      // what reached Copilot: the choice and the trimmed words; the stopped question got the cancel's empty answer
      // (backlog 2026-12-04-sdk-user-input-deferred.md A2: a cancel answers "" rather than nothing)
      const rec = JSON.parse(readFileSync(path.join(app.dir, "copilot-home", "session-state", "scripted-work", "scripted-runtime.json"), "utf8"));
      const answered = (rec.answers ?? []).filter((a) => a.result).map((a) => a.result.answer);
      assert.deepEqual(answered, [QUESTION_CHOICES[1], "src/c.ts", ""], JSON.stringify(rec.answers));
    },
  },
  {
    // the session's credit limit in the header (limit-scenario.mjs): blur and Enter commit, Esc and a window that loses
    // the focus do not; a refused value (by the app's check or by the runtime) goes back to the limit in force and opens
    // the tooltip with the reason; the tooltip's delay and place; the limit after a reopen
    name: "limit-field",
    scenario: LIMIT_SCENARIO,
    modes: ["off"],
    sessionId: HISTORY_ID,
    async run(app) {
      const V = `views.get(${JSON.stringify(HISTORY_ID)})`;
      const field = `${V}.el.querySelector(".head .limit-field")`;
      const tip = `${V}.el.querySelector(".limit-tip")`;
      const focused = () => app.ev(`document.activeElement === ${field}`);
      const value = () => app.ev(`${field}.value`);
      const type = (text) => app.ev(`(() => { const f = ${field}; f.focus(); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      const blur = () => app.ev(`${field}.blur()`);
      const tipLines = () => app.ev(`${tip}.checkVisibility() ? [...${tip}.children].map((l) => l.textContent) : null`);
      const sent = () => startsOf(app, HISTORY_ID).filter((s) => s.kind === "update" && "limits" in (s.options.execution ?? {})).map((s) => s.options.execution.limits?.maxAiCredits ?? null);
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const pointer = (over) => app.hover(over ? ".session-view.active .head .limit-field" : ".session-view.active .log");
      /** Nothing more went to the runtime than `limits` (after time for a call that should not come). */
      const onlySent = async (limits, what) => {
        await pause(200);
        assert.deepEqual(sent(), limits, what);
      };

      await app.newSession();
      await pointer(false);
      assert.deepEqual(
        await app.ev(`(() => { const f = ${field}; return { placeholder: f.placeholder, label: f.getAttribute("aria-label"), labels: f.labels.length, type: f.type, value: f.value, off: f.disabled, after: f.previousElementSibling === ${V}.usageChip, tip: document.getElementById(f.getAttribute("aria-describedby"))?.getAttribute("role") }; })()`),
        { placeholder: "limit", label: "Session limit in AI credits", labels: 0, type: "text", value: "", off: false, after: true, tip: "tooltip" },
      );
      await app.send("One.");
      await app.idle();
      await app.check(`${V}.creditsUsed === 8.42`, "the credits used");

      // blur commits, once
      await type("50");
      await blur();
      await app.check(`${V}.creditLimit === 50`, "the limit 50");
      assert.deepEqual([sent(), await value()], [[50], "50"]);
      await app.ev(`${field}.focus()`);
      await blur();
      await onlySent([50], "an unchanged value sends nothing");

      // Esc reverts, Enter commits; both leave the field
      await type("60");
      await app.pressEscape();
      assert.deepEqual([await value(), await focused()], ["50", false], "Esc");
      await onlySent([50], "Esc sends nothing");
      await type("70");
      await app.pressEnter();
      assert.equal(await focused(), false, "Enter leaves the field");
      await app.check(`${V}.creditLimit === 70`, "the limit 70");
      assert.deepEqual([sent(), await value()], [[50, 70], "70"]);

      // committed again before the answer: compared with the value on its way, not with the limit in force
      const commits = (...values) => app.ev(`(() => { const f = ${field}; for (const v of ${JSON.stringify(values)}) { f.focus(); if (v !== null) f.value = v; f.blur(); } })()`);
      await commits("75", "70");
      await onlySent([50, 70, 75, 70], "75, then 70 again");
      assert.deepEqual([await app.ev(`${V}.creditLimit`), await value()], [70, "70"]);
      await commits("75", null); // left once more, unchanged
      await onlySent([50, 70, 75, 70, 75], "75 is sent once");
      await commits("70");
      await onlySent([50, 70, 75, 70, 75, 70], "70 again");

      // refused by the check, on blur: at once and without a hover; it goes after 4 s
      const minimum = "The minimum is 30 AI credits.";
      await type("10");
      await blur();
      assert.deepEqual([(await tipLines())?.[0], await value()], [minimum, "70"], "refused on blur");
      await pause(3000);
      assert.equal((await tipLines())?.[0], minimum, "still there after 3 s");
      await pause(1500);
      assert.equal(await tipLines(), null, "gone after 4 s");
      // on Enter; it goes on the next input, and the reason with it
      await type("10");
      await app.pressEnter();
      assert.deepEqual([(await tipLines())?.[0], await value()], [minimum, "70"], "refused on Enter");
      await type("7");
      assert.equal(await tipLines(), null, "gone on the next input");
      await app.pressEscape();
      // and on mouse leave
      await type("10");
      await pointer(true);
      await app.pressEnter();
      assert.equal((await tipLines())?.[0], minimum, "refused under the pointer");
      await pointer(false);
      assert.equal(await tipLines(), null, "gone on mouse leave");
      await onlySent([50, 70, 75, 70, 75, 70], "refused values are not sent");
      // the reason goes with its cause: another limit in force
      const reason = () => app.ev(`${V}.limitError`);
      assert.equal(await reason(), minimum);
      await app.ev(`${V}.setLimit({ rev: ${V}.limitRev, limit: 70, card: null })`);
      assert.equal(await reason(), minimum, "the same limit");
      await app.ev(`${V}.setLimit({ rev: ${V}.limitRev, limit: 71, card: null })`);
      assert.equal(await reason(), null, "another limit");
      await app.ev(`${V}.setLimit({ rev: ${V}.limitRev, limit: 70, card: null })`);

      // the header's figure is the runtime's: this turn wrote no usage checkpoint
      await app.send("Two.");
      await app.idle();
      await app.check(`${V}.usageLabel.textContent.endsWith(" · 38.42 AI credits")`, "the credits in the header");

      // refused by the runtime, which knows of more credits used than the app
      await app.ev(`${V}.creditsUsed = 8.42`);
      const refused = /already used 38\.42 AI credits/;
      for (const commit of [blur, () => app.pressEnter()]) {
        await type("35");
        await commit();
        await app.check(`${tip}.checkVisibility()`, "the runtime's refusal");
        assert.match((await tipLines())[0], refused);
        assert.equal(await value(), "70", "the limit in force");
      }
      await app.ev(`${V}.creditsUsed = 38.42`);
      await type("");
      await blur();
      await app.check(`${V}.creditLimit === null`, "no limit");
      assert.deepEqual([sent().at(-1), await value()], [null, ""]);
      const before = sent();

      // the window loses the focus while a number is half typed: the field is still the document's active element
      await type("5");
      await app.ev(`${field}.dispatchEvent(new FocusEvent("blur"))`);
      await onlySent(before, "a window without the focus commits nothing");
      assert.deepEqual([await value(), await focused()], ["5", true]);
      // a limit that comes while the field has the focus: kept, the text stays
      await app.ev(`${V}.setLimit({ rev: ${V}.limitRev, limit: 90, card: null })`);
      assert.deepEqual([await value(), await app.ev(`${V}.creditLimit`)], ["5", 90]);
      await app.pressEscape();
      assert.equal(await value(), "90");
      await app.ev(`${V}.setLimit({ rev: ${V}.limitRev, limit: null, card: null })`);
      assert.equal(await value(), "");

      // the tooltip: after a delay, below the field, inside the window (also a narrow one); on keyboard focus too
      const rules = ["Minimum 30, above what is used", "Soft cap: one model call can go over it", "Empty: no limit"];
      for (const width of [1280, 620]) {
        await app.resize(width, 800);
        await frames(app);
        assert.equal(await app.ev(`(() => { const e = ${V}.el.querySelector(".head"); return e.scrollWidth <= e.clientWidth; })()`), true, `the header fits at ${width}`);
        await pointer(true);
        await pause(100);
        assert.equal(await tipLines(), null, "not at once");
        await pause(600);
        assert.deepEqual(await tipLines(), ["No limit · used 38.42", ...rules]);
        assert.equal(
          await app.ev(`(() => { const t = ${tip}.getBoundingClientRect(), f = ${field}.getBoundingClientRect(); return t.top > f.bottom && t.left >= 0 && t.right <= innerWidth && t.bottom <= innerHeight; })()`),
          true,
          `below the field and inside the window at ${width}`,
        );
        await pointer(false);
        assert.equal(await tipLines(), null, "gone on mouse leave");
      }
      await app.resize(1280, 800);
      await app.ev(`(() => { const c = ${V}.usageChip; c.tabIndex = -1; c.focus(); })()`); // Tab goes on from the element before it
      await app.pressTab();
      assert.equal(await focused(), true, "Tab reaches the field");
      assert.equal((await tipLines())?.[0], "No limit · used 38.42", "the tooltip on keyboard focus");
      await blur();
      assert.equal(await tipLines(), null, "gone with the focus");

      // the limit stays with the session
      await type("80,5");
      await blur();
      await app.check(`${V}.creditLimit === 80.5 && ${field}.value === "80.5"`, "a decimal comma");
      await app.reload();
      await app.check(`${field}.value === "80.5" && !${field}.disabled`, "the limit of the reopened session");

      // a dead session: the field is off
      await type("10");
      await blur();
      assert.equal(await reason(), minimum);
      for (const pid of app.runtimes()) process.kill(pid, "SIGKILL");
      await app.check(`${V}.dead`, "the view to be dead");
      assert.equal(await app.ev(`${field}.disabled`), true, "off in a dead view");
      assert.equal(await reason(), null, "no reason on a field that is off");
    },
  },
  {
    // a plan-mode exit request (design 5.2, task 4.5; plan-exit-scenario.mjs): the summary is plain text, the plan is
    // rendered; an approval goes on with the turn and the Mode select follows the action; "Keep planning with
    // feedback…" sends the words and leaves the mode; Stop while the card is open ends the turn and the card
    name: "plan-exit-card",
    scenario: PLAN_EXIT_SCENARIO,
    modes: ["off"],
    async run(app) {
      await app.newSession();
      const card = `${V}.el.querySelector(".perm.plan-exit:not(.done)")`;
      const modeSelect = `[...${V}.selects.querySelectorAll("select")].find((x) => [...x.options].some((o) => o.value === "plan"))`;
      const setMode = async (value) => {
        await app.ev(`(() => { const s = ${modeSelect}; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change")); })()`);
        await app.check(`${modeSelect}.value === ${JSON.stringify(value)} && !${V}.busy`, `the Mode select on ${value}`);
      };
      const replies = () => app.ev(`[...${V}.log.querySelectorAll(".msg.agent")].map((e) => e.textContent.trim())`);
      const lastDone = () => app.ev(`[...${V}.el.querySelectorAll(".perm.plan-exit.done")].at(-1)?.querySelector(".opts").textContent`);
      const button = (label) => `[...${card}.querySelectorAll(".opts > button")].find((b) => b.textContent === ${JSON.stringify(label)})`;

      // approve: Agent mode
      await setMode("plan");
      await app.send("Plan it.");
      await app.check(`!!${card}`, "the plan-exit card");
      assert.deepEqual(
        await app.ev(`(() => {
          const c = ${card};
          const s = c.querySelector(".plan-summary");
          return { summary: s.textContent, inside: s.children.length, heading: c.querySelector(".plan-md h1")?.textContent ?? null, code: c.querySelectorAll(".plan-md code").length > 0, buttons: [...c.querySelectorAll(".opts > button")].map((b) => b.textContent), status: ${V}.statusEl.textContent };
        })()`),
        {
          summary: PLAN_SUMMARY,
          inside: 0,
          heading: "Plan: hello.txt",
          code: true,
          buttons: ["Implement on Autopilot", "Implement in Agent mode", "Leave plan mode only", "Keep planning with feedback…"],
          status: "Copilot asks to leave plan mode…",
        },
        "the card: the summary as plain text, the plan rendered",
      );
      await app.ev(`${button("Implement in Agent mode")}.click()`);
      await app.check(`!${card}`, "the card decided");
      await app.idle();
      assert.equal(await lastDone(), "→ Implement in Agent mode");
      assert.ok((await replies()).some((t) => t.includes(PLAN_DONE(1))), "the turn went on after the approval");
      await app.check(`${modeSelect}.value === "interactive"`, "the Mode select to follow the approval");

      // keep planning with feedback
      await setMode("plan");
      await app.send("Plan again.");
      await app.check(`!!${card}`, "the second plan-exit card");
      await app.ev(`${button("Keep planning with feedback…")}.click()`);
      await app.check(`!!${card}.querySelector("input.perm-feedback")`, "the feedback line");
      await app.ev(`(() => { const i = ${card}.querySelector("input.perm-feedback"); i.value = "Name it hi.txt"; })()`);
      await app.ev(`${button("Keep planning")}.click()`);
      await app.check(`!${card}`, "the second card decided");
      await app.idle();
      assert.equal(await lastDone(), "→ Keep planning with feedback: Name it hi.txt");
      assert.ok((await replies()).some((t) => t.includes(PLAN_DONE(2))), "the turn went on after the feedback");
      assert.equal(await app.ev(`${modeSelect}.value`), "plan", "the plan is kept: still in Plan mode");

      // Stop while the card is open
      await app.send("Plan a third time.");
      await app.check(`!!${card}`, "the third plan-exit card");
      await app.ev(`${V}.stopBtn.click()`);
      await app.check(`!${card}`, "the card to go with the Stop");
      await app.idle();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal((await replies()).some((t) => t.includes(PLAN_DONE(3))), false, "nothing of the stopped turn played");
      assert.equal(await app.ev(`${modeSelect}.value`), "plan", "a Stop approves nothing");
    },
  },
  {
    // app.js md() on a hostile reply (md-sanitize-scenario.mjs): no element or attribute that fetches, restyles or
    // poses as the app survives; the Markdown web image is a chip that opens the browser, never an <img>
    name: "md-sanitize",
    scenario: MD_SANITIZE_SCENARIO,
    modes: ["off"],
    async run(app) {
      await app.newSession();
      await app.send("Go.");
      await app.idle();
      const reply = `[...${V}.log.querySelectorAll(".msg.agent")].at(-1)`;
      await app.check(`!!${reply}?.querySelector(".img-chip")`, "the web image's chip");
      assert.deepEqual(
        await app.ev(`(() => {
          const r = ${reply};
          return {
            text: r.textContent.includes("styled"),
            img: r.querySelectorAll("img").length,
            style: r.querySelectorAll("style, [style]").length,
            ids: r.querySelectorAll("[id]").length,
            borrowed: r.querySelectorAll(".toast, [data-path], [onerror]").length,
            chips: [...r.querySelectorAll(".img-chip")].map((c) => c.textContent),
            dialogs: document.querySelectorAll("#prompt-dialog").length,
            pwned: window.__pwned ?? null,
            shown: getComputedStyle(document.body).display !== "none",
          };
        })()`),
        { text: true, img: 0, style: 0, ids: 0, borrowed: 0, chips: ["🖼 Open pic.png in the browser"], dialogs: 1, pwned: null, shown: true },
      );
    },
  },
  ...commsChecks,
  ...fallbackChecks,
  ...limitCardChecks,
];
