#!/usr/bin/env node
// A scripted Copilot runtime for tests and the UI checks: it stands in for `copilot --headless --port 0` as
// electron/copilot-runtime.mjs starts it, and speaks to the fake SDK (scripted-sdk.mjs), not to the real one. It
// listens on 127.0.0.1, prints "CLI server listening on port <n>", and takes one JSON object per line on each
// connection: a request { id, method, params } is answered with { id, result } or { id, error: { code, message } };
// a session's event goes out as { method: "session.event", params: { sessionId, event } }. Answers and events of a
// connection leave in the order they happen. The method names are the wire names of the real SDK ("session.create",
// "session.model.switchTo", "sessions.list", …). A method it does not have is answered with code -32601 and
// "Unhandled method <name>"; a call that fails says "Request <method> failed with message: <why>" (code -32603), as
// the real runtime's JSON-RPC layer words both. The first request must be `connect` with the token of
// $COPILOT_CONNECTION_TOKEN (any token when that is not set).
//
// It plays the scenarios in ../scenarios/, written for the scripted ACP agent of the UI checks (deleted in task 3.33)
// and played here unchanged. SCRIPTED_SCENARIO is the path of a module whose default export has `prompts`: an array
// whose n-th entry is the steps the n-th send() of a session plays, or a function (text, n) => steps for the prompt's
// text and its index n (from 0). The scenario's options:
//   load: { delay, error }  holds the answer of a resume back for delay ms, and makes it that error
//   uniqueIds: true      every create after the first one in a folder gets its own id (scripted-<folder>-2, ...), for
//                        a delegated child, which starts in its parent's folder
//   configOptions        the session's config options as the window gets them (an array, or (cwd) => array for options per
//                        folder): the model, mode, agent and permission states are made from them (none: no options)
//   agentTools: { [name]: string[] }  the tools of a custom agent (its subagent.selected and agent.getCurrent())
//   refuse: { [configId]: values[] }  a set to one of those values is not applied (see the method of each)
//   early: [update]      session updates the create sends before it answers
//   setDelay: ms         holds the answer of a model, mode, agent or permissions set back (a slow switch)
// The process's files: SCRIPTED_ARGV_FILE gets its arguments and SCRIPTED_ENV_FILE its relay variable
// ({ COPILOT_RELAY_MANAGED }), one JSON line per start; SCRIPTED_LOG_FILE every message it read, one JSON line
// { pid, message } each; SCRIPTED_PID_DIR <pid>.json { pid, cwd } at start, by which the UI-check driver on Windows
// finds the runtimes of its launch (the cwd is the runtime's own: the app starts it in the home folder, not in a
// session's). SCRIPTED_SESSION_ID (a UUID) is the id of a session whose create names none, for checks that need
// Copilot's history files of a known session; COPILOT_HOME is where those files go (below). Options of its own:
//   models: [Model]      the account's model list as models.list answers it (default: made from the model option)
//   catalogReady: true   every session has its model catalog resolved from the start (default: not until its
//                        session.model.list or its first turn, as on the real runtime; see below)
//   sendDelay: ms        holds every send() back that long; a queue.clear() or abort() meanwhile fails it with
//                        "Plugin admission was canceled", as the runtime does (design 3.5, [run])
//   startupModel: id     a session whose model option has the value "" runs on no named model (getCurrent() {},
//                        no selectedModel) until its first prompt starts: then a root session.model_change
//                        { previousModel: null, newModel: id, source: "startup", contextTier } comes before the
//                        prompt's user.message and the model is set (design 3.4, [run])
//   commandResults: { name: result | (input) => result }  built-in commands of the scenario's own: commands.list
//                        lists each name (kind "builtin"), and commands.invoke answers the result as given (any kind
//                        of rpc.d.ts SlashCommandInvocationResult); a function gets the input and may throw (the call
//                        fails with its message). They win over the double's own answers (compact, usage, the skills)
//   overflow: { tokens, limits: { id: n }, longContext: { id: n }, compactedTokens, compactMs }
//                        a model switch the conversation does not fit (design 4.5, task 4.1; measured on CLI 1.0.117,
//                        the probe's model-overflow on the company account, no fixture): a switchTo to a model of
//                        refuse.model (always), or to one whose limits[id] is below the conversation's tokens (the
//                        last usage figure of a turn, else `tokens`, else 150000), answers confirmation_required with
//                        { targetModelDisplayName, currentTokens, targetLimit: limits[id] (else 128000) } and
//                        longContextLimit: longContext[id] when that holds the tokens; the same switch with
//                        contextTier long_context then applies. A switchTo with compactionDecision answers it:
//                        "compact" plays a compaction (session.compaction_start and session.compaction_complete with
//                        trigger "model_switch", then session.usage_info, as fixture compact has them; compactMs
//                        apart, which nothing ends: [run] an abort does not stop a compaction) down to
//                        compactedTokens (default 22000), then the switch applies as any switch does; "cancel" changes
//                        nothing and answers status "cancelled" (the run saw the model unchanged; the status is a
//                        guess); another value fails (a guess). Every switchTo is recorded, its parameters as they
//                        came, in scripted-runtime.json `switches`
//   messagesRemoved: n   what history.compact reports removed (default 0; the measured runs removed 3 and 7: fixture
//                        compact)
//   noLimits: true       a runtime without the session's credit limit: options.update with `execution` is an
//                        unhandled method
//   mcp: { servers: [Server] }  the session's MCP servers: each server of the session options (connected, one tool),
//                        then these (one with the same name replaces it). Server: { name, status = "connected", error?,
//                        errorClassification?, source? (left out of the list answer and the summary when not given,
//                        as the runtime leaves the options' own server's out; "user" in its events), displayName?,
//                        tools = 1, reload?: { status, error? } (what a reload makes of it; default: it stays) }. As
//                        the runtime ([run] CLI 1.0.119, design 3.7) the servers load at the session's first mcp.list()
//                        or prompt, never at the create or the resume: per server status_changed pending, then its
//                        status (configSource; error and errorClassification when failed), then tools_loaded when
//                        connected. Every prompt's user.message has a session.mcp_servers_loaded (the summaries) before
//                        it (fixtures). mcp.list answers { servers } (the summaries: no tool counts) after the load;
//                        mcp.reload sends pending for every server, then each one's status as above, and answers {}.
//                        mcp.listConfigured answers { servers: [{ name, enabled: true, source?, displayName?, live }] }
//                        without a load or an event: `live` { status: "not_configured" } before the load, then the
//                        server's status (toolsLoaded, error). Without the option the runtime has no MCP servers:
//                        mcp.list and mcp.listConfigured answer none, mcp.reload {}, and no MCP event is sent (a
//                        { relay } step still calls the options' relay)
//   ollama: { models: [{ name, toolCalls, contextWindow }], down?, resumeDeselects? }  the runtime's built-in Ollama
//                        adapter (design 2026-12-05-ollama-local-models, section 3, [run] CLI 1.0.120; the keys of the
//                        answers as measured, values made up). session.providers.getCatalog lists the adapter "ollama",
//                        .discover one instance at http://127.0.0.1:11434 (none, outcome "unreachable" (a guess), when
//                        `down`), .models.list the models (capabilities.supports.toolCalls, limits.max_context_window_tokens),
//                        .models.prepareConfiguration the plan { provider, model, selectionId, providerDisposition,
//                        modelDisposition, warnings }, selectionId ollama-http-127.0.0.1-11434/<name>, a disposition
//                        "alreadyConfigured" for what the session holds. session.provider.add stores the models on the
//                        session and answers { models: [entry] }, billing { multiplier: 0 }: only then are they in its
//                        model.list and accepted by model.switchTo (requireAvailable too). They live with the session
//                        object of this process: a resume starts without them. With `resumeDeselects` a resume of a
//                        session whose model is a local id leaves it on no model, with a root session.model_deselected
//                        { previousModel, reason: "provider_withdrawn" }. A local model's turn plays the scenario's steps
//                        as any model's. Without the option getCatalog answers { providers: [] }, the other calls fail
//   discoverHooks: (params) => result  the answer of hooks.discover, { hooks, warnings, errors } (a throw fails the
//                        call); without it the method is an unhandled one
// The session's credit limit, `execution.limits.maxAiCredits` (measured by the probe of 2026-12-21, see
// docs/superpowers/specs/2026-12-21-credit-limit-design.md). The limit and the credits used are the session's
// (scripted-runtime.json), so a resume has them, and session.start (the create's `execution.limits`) and session.resume
// carry `sessionLimits` when a limit is set. options.update refuses a limit below 30 and one not above the credits
// used, in the runtime's words, else it stores it (null: none) and sends session.session_limits_changed.
// usage.getMetrics answers { totalNanoAiu, modelMetrics: {} }, and a { checkpoint } has that figure too. While the
// credits used are not below the limit, a prompt plays no steps and uses up no scenario entry: user.message,
// assistant.turn_start, session.info "session_limits", the turn's end and idle; and history.compact is refused.
// Which steps a prompt has is decided when it is sent, whether it is blocked when it starts: one queued before the
// crossing and blocked at its start has used its scenario entry, and one sent while over the limit plays an empty turn
// if the limit is raised before it starts.
//
// Steps, as SDK events (the conversion is from-update.mjs):
//   { u: update }        the events of a session update (from-update.mjs). Root content after a root tool's
//                        completion ends the turn and opens the next one (turnId + 1): one turn per model call
//   { e: event }         one SDK event as given ({ type, data, agentId?, ephemeral? }; id, timestamp, parentId added)
//   { perm: toolCall }   permission.requested of the matching kind; the next step waits for the decision
//                        (session.permissions.handlePendingPermissionRequest), which ends in permission.completed.
//                        A session whose SDK said it answers no requests gets none: the tool fails at once
//   { wait: ms }         a pause
//   { todosRead: ms }    holds until the app read the to-dos of the last plan step (plan.readSqlTodos after it), at
//                        most ms: the app reads them when the runtime signals a change, and Copilot's next model call
//                        takes far longer than that read (design 3.4)
//   { end: reason }      the turn's end: assistant.turn_end, then the next queued prompt or assistant.idle. The steps
//                        after it play as a turn nobody sent (their content opens a turn of its own). "cancelled"
//                        ends it as Stop does; any other reason as "end_turn" (the SDK has no stop reason)
//   { error: message }   the turn fails: session.error { originatingMessageId } and idle. As the first step the
//                        prompt never starts (no user.message), as fixture `error` shows
//   { credits: n }       the turn's model call costs n AI credits. When that takes the session over its limit, the
//                        session.info "session_limits" follows what was said so far; when it takes it past 50, 75 or
//                        90% of the limit, a session.info of the same type reports the credits used (`copilot help
//                        limits`; no run recorded one)
//   { checkpoint }       a session.usage_checkpoint with the cache entry (stored, so it reaches events.jsonl)
//   { switch: change }   Copilot changes the session's model state by itself ({ modelId?, contextTier?,
//                        reasoningEffort?, source = "automatic" }; what is left out stays): the state is set and a
//                        root session.model_change carries it, its contextTier key only when the change names one
//                        (a guess at the shape: the sources are rpc.d.ts ModelChangeSource, no run showed one)
//   { relay: "prompt" }  the relay tool the prompt names, the real way (fixture mcp): an MCP tool of the server
//                        "relay" of the session options, its permission request, the call after an approval, its
//                        completion, then the tool's text as the agent's message
//   { mcp: change }      an MCP server's status changes ({ name, status = "connected", error?, tools? }; the load
//                        runs first when it has not): the state mcp.list answers from is set, and status_changed (and
//                        tools_loaded when it is connected) is sent
//   { ask: question }    the model asks the user ({ question, choices?, allowFreeform?, toolCallId?, requestId?,
//                        wait? }; design 5.1):
//                        the root tool ask_user starts, user_input.requested (ephemeral), then the request
//                        userInput.request { sessionId, requestId, question, choices?, allowFreeform? } goes to the
//                        session's connection; the next step waits for its answer: user_input.completed { requestId,
//                        answer, wasFreeform } (ephemeral) and the tool's completion with "User answered: <answer>"
//                        (a client's error fails the tool). A Stop or an interrupt meanwhile ends the question with
//                        user_input.completed { requestId } and nothing more plays. Every answer that comes, also after
//                        a Stop, is recorded in scripted-runtime.json `answers` ({ requestId, question, result } or
//                        { requestId, question, error }). A session whose SDK gave no handler (interaction
//                        .requestUserInput) has no ask_user tool: the step plays nothing. `requestId` fixes the
//                        question's id (a scenario's { e } can then name it, as user_input.completed when Copilot
//                        ends the question itself); `wait: false` plays the next step at once: the answer is only
//                        recorded, and neither the question nor the tool ends unless a step says so. No run had a
//                        question: the tool's arguments and result, and the end on a Stop, are guesses from the types
//   { planExit: request } the model asks to leave plan mode ({ summary?, planContent?, actions?, recommendedAction?,
//                        toolCallId?, requestId?, wait? }; design 5.2; fixture plan-mode, whose values are the
//                        defaults): the root tool exit_plan_mode starts ({ summary, recommendedAction }, toolTitle
//                        "Plan ready for review"), exit_plan_mode.requested (ephemeral, with toolCallId), then the
//                        request exitPlanMode.request { sessionId, requestId, summary, planContent, actions,
//                        recommendedAction } goes to the session's connection; the next step waits for its answer:
//                        exit_plan_mode.completed { approved, selectedAction?, feedback?, requestId } (ephemeral); on an
//                        approval the session's mode changes to the one the action names (PLAN_EXIT_MODES, with
//                        session.mode_changed when it changes: a guess, no run approved a plan); then the tool's
//                        completion: for a plan not approved with feedback the fixture's "Plan not approved. User
//                        feedback:\n\n<feedback>\n\nPlease update the plan based on this feedback and try again." ("📝 Plan
//                        changes requested"), the words for the other answers and for a client's error (which fails
//                        the tool) are guesses. A Stop or an interrupt meanwhile ends the request with
//                        exit_plan_mode.completed { requestId } and nothing more plays. Every answer is recorded in
//                        `answers` ({ requestId, summary, result } or { requestId, summary, error }). A session whose
//                        SDK gave no handler (interaction.requestExitPlanMode) has no exit_plan_mode tool (design 4.1
//                        [run]): the step plays nothing. The step does not check that the session is in plan mode (the
//                        scenario sets it, or the test sets the Mode select). `requestId` and `wait: false` as for
//                        { ask }.
// A prompt is user.message { messageId of send(), clientTurnId, delivery }, a root system.message, then
// assistant.turn_start, its steps, assistant.turn_end, then assistant.idle and session.idle { mode } (fixture turn).
// A send() during a turn is queued (delivery "queued") and runs when the turn ends, with no idle between (fixture
// queue). Its messages name it, or the prompt before it when it was sent "immediate". A model.switchTo during a turn
// is deferred: it waits in the same queue as a /model command and applies, with its session.model_change, when the
// queue reaches it (design 6). abort() and interruptMainTurn() as design section 3.5.
// A send() with mode "immediate" during a turn waits in the steering lane (queue.pendingItems' steeringMessages): the
// turn takes it at its next model call, which follows a root tool round (fixture steering-immediate: the new
// assistant.turn_start, pending_messages.modified, then user.message { delivery: "steering", clientTurnId }), and the
// send's own steps play next, inside that turn, before the rest of the running prompt's steps (an { end } among them
// ends the turn). A turn that makes no more model call (text only, fixture queue) leaves it in the lane: at the turn's
// end it runs as a queued prompt of its own (delivery "queued"), ahead of the queue. queue.clear() empties the lane too
// (a guess: the types say "all pending queued items", no run had a steering message waiting). Also guesses: the
// clientTurnId echoed in a steering user.message (the probe sent its steering message without one), and that its steps
// play right after the step whose model call took it (the probe's model answered both in one reply).
// The session's model catalog ([run] CLI 1.0.119, free calls, design 4.5): a session that was created or resumed in
// this process has none until its session.model.list (or its first turn); model.startupAdmission says catalogReady
// false until then. A switchTo with requireAvailable answers { status: "cancelled", deferred: false, modelState: <the
// state now> } (with `modelId` the model that runs, when there is one; no message) until then, and for a model id the
// catalog does not have (the values of the model option) after it. Without requireAvailable any id applies.
//
// Copilot's history file: every stored (not ephemeral) event goes to $COPILOT_HOME/session-state/<id>/events.jsonl
// with its id, as the runtime writes it, and getEvents(), readPersistedEvents and the file hold the same ids. The
// file also gets the two bookkeeping types getEvents() leaves out (session.tool_baseline after session.start,
// session.usage_record after each root turn's end; where the runtime writes them, and that it never sends them, is
// a guess). The system.message
// after a user message is stored only when the history holds none, and is live-only otherwise (design 7). A
// disconnect adds session.shutdown. Fork copies the folder, truncate rewrites the file, delete removes the folder.
// What the runtime knows besides the events is in scripted-runtime.json in the same folder (written atomically, only
// when it changed): the prompt count, the config options, the options of every create, resume and options.update in
// `starts` (as the fake SDK sends them: handlers as flags), and every permission answer in `answers` ({ requestId,
// result as sent, settled }; a reject's feedback is in its result). Without $COPILOT_HOME the sessions live in this
// process.
//
// A session before its first turn is not stored, as on the real runtime ([run] CLI 1.0.119, design 4.6): its folder
// (scripted-runtime.json) is written at the create and stays after the disconnect until a delete, but it has no
// events.jsonl, is not in sessions.list, and its resume and readPersistedEvents fail with the measured words ("Failed
// to load session events: Session not found: <id>", "Persisted event journal is unavailable for session <id>"; the
// latter also for a deleted session and an id the runtime never had [run]). It is stored from its first root
// user.message on (the events so far are written then), or at its disconnect when it was named at the create (a name
// at the create makes the real runtime store it: listed after the disconnect, not before, and its persisted events
// answer from then on; a later name.set does not). A create with a `sessionId` takes that id; one that exists is not
// refused, as on the real runtime ([run]: over a kept folder, an open session and a stored one): the old session is
// replaced by a new one, which keeps its name when the create names none ([run], on a stored session).
//
// A detach (an SDK session's disconnect) ends the session id on its connection, whichever SDK session object sent it
// ([run] CLI 1.0.119, design 4.6): the runtime holds one session per id and connection, so after two resumes of an id
// on one connection and the first one's disconnect, the second one's calls fail "Session not found for sessionId:
// <id>" until a resume or create loads the id again; a resume of the id on that connection still under way when the
// detach comes fails with code -32800 "session.resume was cancelled" (here only a resume that waits, the scenario's
// load.delay; whether the real runtime words it with the JSON-RPC layer's prefix was not recorded). Another
// connection's session of the id is not touched.
//
// What stays different from the real runtime on purpose: the session id is scripted-<folder> (the folder name when it
// is a UUID, or $SCRIPTED_SESSION_ID) when the create names none, chosen by the runtime, not by the SDK; ephemeral
// events are only the ones the app's backend reads; each tool call that follows no text gets its own announcing
// message.
//
// Flags (after the command; the app's --headless --no-auto-update --port 0 are ignored):
//   --ignore-sigterm         only SIGKILL ends it (SIGTERM and runtime.shutdown are ignored: a stuck runtime)
//   --leave-child            starts a child that ignores SIGTERM (in its process group) and exits 0 on SIGTERM
//   --protocol-version <n>   the protocol version `connect` reports (default 4, the SDK 2.0.1's)
//   --signed-out             auth.getStatus says it is not signed in
//   --idle-exit-ms <ms>      exits after that long without a connection (default 300000): a runtime whose parent died
//                            without a word does not listen for ever
// It also exits when its stdin is a pipe and that pipe ends (the parent that holds it is gone).
// status.get (client.getStatus()) also answers the process's pid and the left child's, for tests.
// runtime.shutdown answers, writes a line to stderr and exits with code 0.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { agentEvent, approves, completedResult, configEvents, commandRows, createConverter, PERMISSION_MODES, relayToolFields, todoRows } from "./from-update.mjs";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const PROTOCOL_VERSION = Number(option("--protocol-version") ?? 4);
const IDLE_EXIT_MS = Number(option("--idle-exit-ms") ?? 300_000);

const scenario = process.env.SCRIPTED_SCENARIO ? (await import(pathToFileURL(process.env.SCRIPTED_SCENARIO).href)).default : {};
const { prompts = [], load = {}, uniqueIds = false, configOptions = [], agentTools = {}, refuse = {}, early = [], setDelay = 0, noLimits = false, models = null, sendDelay = 0, startupModel = null, catalogReady = false, overflow = {}, ollama = null, discoverHooks = null } = scenario;
const mcpOption = scenario.mcp ?? null; // the session's MCP servers (see `mcp` in the header)

// the same files as the scripted agent's: what reached the process through its command line and environment
if (process.env.SCRIPTED_ARGV_FILE) appendFileSync(process.env.SCRIPTED_ARGV_FILE, JSON.stringify(argv) + "\n");
if (process.env.SCRIPTED_ENV_FILE) appendFileSync(process.env.SCRIPTED_ENV_FILE, JSON.stringify({ COPILOT_RELAY_MANAGED: process.env.COPILOT_RELAY_MANAGED ?? null }) + "\n");
// and the same pid file: the UI-check driver on Windows finds the runtimes of its launch by it (it cannot read another
// process's environment). Never the launch's folder itself: one a runtime that was still starting finds gone, the
// driver's close() has removed (its app is stopped), and this runtime ends instead of making it again in the temp folder
if (process.env.SCRIPTED_PID_DIR) {
  const dir = process.env.SCRIPTED_PID_DIR;
  try {
    try {
      mkdirSync(dir); // not recursive: only inside the launch's folder as it still is
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
    }
    writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    process.exit(0);
  }
}
const logRead = (message) => {
  if (process.env.SCRIPTED_LOG_FILE) appendFileSync(process.env.SCRIPTED_LOG_FILE, JSON.stringify({ pid: process.pid, message }) + "\n");
};

if (flag("--ignore-sigterm")) process.on("SIGTERM", () => {});
let childPid = null;
if (flag("--leave-child")) {
  childPid = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid;
  process.on("SIGTERM", () => process.exit(0));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const baseIdOf = (cwd) => process.env.SCRIPTED_SESSION_ID || (UUID.test(path.basename(cwd)) ? path.basename(cwd) : `scripted-${path.basename(cwd)}`);
/** An error of a call: the JSON-RPC layer words it "Request <method> failed with message: <message>" (see below). */
const fail = (message) => new Error(message);
/** An error that goes out as it is, with its code (method not found, the handshake). */
const wireError = (message, code) => Object.assign(new Error(message), { code, wire: true });
const notFound = (id) => fail(`Session not found: ${id}`); // the wording is a guess
// a session call with an id the connection does not hold: never loaded, deleted, or detached ([run] CLI 1.0.119)
const notLoaded = (id) => fail(`Session not found for sessionId: ${id}`);
// the resume of a session without stored events, and its readPersistedEvents ([run] CLI 1.0.119, design 4.6)
const notStored = (id) => fail(`Failed to load session events: Session not found: ${id}`);
const noJournal = (id) => fail(`Persisted event journal is unavailable for session ${id}`);
/** A record says it is not stored only with `stored: false` (newRecord); one written by hand without it is stored. */
const isStored = (record) => record?.stored !== false;
const BOOKKEEPING = new Set(["session.tool_baseline", "session.usage_record"]); // in the file, not in getEvents() (design 3.6)

// ---- storage -------------------------------------------------------------------------------------------------

const HOME = process.env.COPILOT_HOME || null;
const sessionDir = (id) => path.join(HOME, "session-state", id);
const memory = new Map(); // without $COPILOT_HOME: id -> { record, events } (the live session's own objects)

/** Writes a file whole: a temp file, then a rename, so a reader never sees half of it. */
function writeAtomic(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, file);
}

const store = {
  /** { record, events } of a session, null when it does not exist; a file that cannot be read throws. */
  load(id) {
    if (!HOME) return memory.get(id) ?? null;
    const recordFile = path.join(sessionDir(id), "scripted-runtime.json");
    if (!existsSync(recordFile)) return null;
    let record;
    try {
      record = JSON.parse(readFileSync(recordFile, "utf8"));
    } catch (e) {
      throw new Error(`the stored session ${id} cannot be read (${recordFile}): ${e.message}`);
    }
    const eventsFile = path.join(sessionDir(id), "events.jsonl");
    const lines = existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").split("\n").filter((l) => l.trim()) : [];
    const events = lines.map((l, i) => {
      try {
        return JSON.parse(l);
      } catch (e) {
        throw new Error(`line ${i + 1} of ${eventsFile} cannot be read: ${e.message}`);
      }
    });
    return { record, events };
  },
  /** A new or opened session: in memory without $COPILOT_HOME, the record written otherwise. */
  put(record, events, cache) {
    if (!HOME) memory.set(record.sessionId, { record, events });
    this.saveRecord(record, cache);
  },
  saveRecord(record, cache) {
    if (!HOME) return;
    const text = JSON.stringify(record, null, 2);
    if (cache.saved === text) return; // nothing stored changed
    cache.saved = text;
    writeAtomic(path.join(sessionDir(record.sessionId), "scripted-runtime.json"), text);
  },
  append(id, event) {
    if (!HOME) return; // the events array is the memory's own
    mkdirSync(sessionDir(id), { recursive: true });
    appendFileSync(path.join(sessionDir(id), "events.jsonl"), JSON.stringify(event) + "\n");
  },
  rewrite(id, events) {
    if (!HOME) {
      if (memory.has(id)) memory.get(id).events = events;
      return;
    }
    writeAtomic(path.join(sessionDir(id), "events.jsonl"), events.map((e) => JSON.stringify(e) + "\n").join(""));
  },
  /** A fork: the source's folder copied for the new id (Copilot's other files of the session go with it). */
  copy(from, to) {
    if (HOME && existsSync(sessionDir(from))) cpSync(sessionDir(from), sessionDir(to), { recursive: true });
  },
  remove(id) {
    memory.delete(id);
    if (HOME) rmSync(sessionDir(id), { recursive: true, force: true, maxRetries: 5 });
  },
  ids() {
    if (!HOME) return [...memory.keys()];
    try {
      return readdirSync(path.join(HOME, "session-state")).filter((id) => existsSync(path.join(sessionDir(id), "scripted-runtime.json")));
    } catch {
      return [];
    }
  },
};

// uniqueIds: the n-th session of a folder gets scripted-<folder>-n, from a count that only grows, so a deleted
// session's id is never given again while another one holds a later id
const memoryCounts = {};
function nextCount(cwd) {
  const file = HOME ? path.join(HOME, "scripted-runtime-ids.json") : null;
  const counts = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : memoryCounts;
  counts[cwd] = (counts[cwd] ?? 0) + 1;
  if (file) writeAtomic(file, JSON.stringify(counts, null, 2));
  return counts[cwd];
}

/** The custom instructions in the given folders, as the agent reads them: every *.instructions.md of
 *  <dir>/.github/instructions/, trimmed, in the order of the folders and by file name. */
function instructionsIn(dirs) {
  const out = [];
  for (const dir of dirs ?? []) {
    const folder = path.join(dir, ".github", "instructions");
    let names = [];
    try {
      names = readdirSync(folder).filter((n) => n.endsWith(".instructions.md")).sort();
    } catch {} // a folder without instructions
    for (const n of names) out.push(readFileSync(path.join(folder, n), "utf8").trim());
  }
  return out;
}

// ---- sessions --------------------------------------------------------------------------------------------------

const live = new Map(); // session id -> the session this process holds

// a { planExit } step's summary and plan when it names none (fixture plan-mode)
const PLAN_SUMMARY = "- Create `hello.txt` in the workspace with the exact content `hi`.\n- Verify the file contains exactly `hi`.\n- The three-step plan and a tracked to-do are saved; approve leaving plan mode to implement it.";
const PLAN_CONTENT = "# Plan: Create `hello.txt`\r\n\r\nCreate `hello.txt` in the workspace with the exact content `hi`.\r\n\r\n## Steps\r\n1. Create `hello.txt` in the workspace.\r\n2. Write `hi` to the file.\r\n3. Verify the file contains exactly `hi`.\r\n";

const optionOf = (s, id) => s.record.configOptions.find((o) => o.id === id);
const optionsFor = (cwd) => structuredClone((typeof configOptions === "function" ? configOptions(cwd) : configOptions) ?? []);
const currentMode = (s) => optionOf(s, "mode")?.currentValue ?? s.record.mode ?? "interactive";
const isPrompt = (e) => e.type === "user.message" && !e.agentId && !e.data?.source && !e.data?.isAutopilotContinuation;

function newRecord(id, cwd, options) {
  return {
    sessionId: id, cwd, name: options.name ?? null, summary: null, clientName: options.clientName ?? null, startTime: now(),
    prompts: 0, configOptions: optionsFor(cwd), model: { contextTier: options.inference?.contextTier ?? null, reasoningEffort: options.inference?.reasoningEffort ?? null },
    mode: null, permissionMode: null, todos: [], commands: [], starts: [],
    limit: options.execution?.limits?.maxAiCredits ?? null, credits: 0, // the credit limit and the credits used
    // not stored before its first turn; named at the create: stored at its disconnect (see the header)
    stored: false, storeAtDetach: Boolean(options.name),
  };
}

/** The session is stored from now on (see the header): the events so far go to the file. */
function markStored(s) {
  if (isStored(s.record)) return;
  s.record.stored = true;
  save(s);
  store.rewrite(s.id, s.events);
}

function hold(record, events, conn, options) {
  const old = live.get(record.sessionId);
  if (old) stopPlayers(old);
  const s = {
    id: record.sessionId, record, events, conn, cache: old?.cache ?? { saved: null },
    view: events.filter((e) => !BOOKKEEPING.has(e.type)), // getEvents(): the stored events without bookkeeping, and the live-only ones
    // whether the SDK answers permission requests (create: a handler was given; resume: always, design 5)
    requestPermission: Boolean(options.permissions?.request),
    // whether the SDK answers questions of the agent (its user-input handler; design 5.1): only then is ask_user offered
    requestUserInput: Boolean(options.interaction?.requestUserInput),
    // whether the SDK answers plan-mode exit requests (design 5.2): only then is exit_plan_mode offered ([run] V8)
    requestExitPlanMode: Boolean(options.interaction?.requestExitPlanMode),
    planExits: new Map(),
    mcpServers: options.mcp?.servers ?? {},
    queue: [], turn: null, players: new Set(), waiters: [], perms: new Map(), questions: new Map(), admitting: new Set(), idleOwed: false, idleAborted: false,
    detachedBy: new Set(), // the connections whose detach ended this session for them (see the header)
    todoReads: 0, planAt: null, todoWaiters: [], // plan.readSqlTodos calls, their count at the last plan step ({ todosRead })
    converter: createConverter(), lastEventId: lastInChain(events), usage: null, origin: null,
    steering: [], // messages sent "immediate" during a turn, until the turn takes them (see the header)
    catalog: Boolean(catalogReady), // the session's model catalog is resolved (see the header)
    local: [], // the models `provider.add` gave the session (see `ollama` in the header)
    mcp: null, // the MCP servers once loaded (loadMcp): name -> Server of the `mcp` option
  };
  live.set(s.id, s);
  store.put(record, events, s.cache);
  return s;
}

/** The parent of the next event: the last stored event that is not bookkeeping. */
const lastInChain = (events) => events.findLast((e) => !BOOKKEEPING.has(e.type))?.id ?? null;

const save = (s) => store.saveRecord(s.record, s.cache);

/** Records what reached the runtime at a create, resume or options.update: the options as sent and the
 *  instructions of their instructions.directories. */
function recordStart(s, kind, options) {
  s.record.starts.push({ kind, instructions: instructionsIn(options.instructions?.directories), options });
  save(s);
}

/** The turn fields the runtime puts on a root event of a turn (fixtures turn, mcp): the message names the prompt that
 *  began the chain of turns (design 3.5, fixture queue). */
function decorate(s, ev) {
  const t = s.turn;
  const data = ev.data ?? {};
  if (!t || ev.agentId) return data;
  const turnId = String(t.turnId);
  if (ev.type === "assistant.message") {
    const { messageId, ...rest } = data;
    return { messageId, ...(t.origin ? { originatingMessageId: t.origin } : {}), ...rest, interactionId: t.interactionId, turnId };
  }
  if (ev.type === "tool.execution_start") return { ...data, turnId };
  if (ev.type === "tool.execution_complete") return { toolCallId: data.toolCallId, interactionId: t.interactionId, turnId, ...data };
  return data;
}

/**
 * Sends one event and stores it unless it is ephemeral or live-only. The parent of every event is the last event
 * that is not ephemeral (fixture turn 24-52); a live-only event is in that chain but not in the file (design 7).
 */
function emit(s, ev, { liveOnly = false } = {}) {
  if (BOOKKEEPING.has(ev.type)) {
    // the runtime's own bookkeeping: in the file only, never sent, not a parent of what follows (a guess)
    const event = { type: ev.type, data: ev.data ?? {}, id: randomUUID(), timestamp: now(), parentId: s.lastEventId };
    s.events.push(event);
    if (isStored(s.record)) store.append(s.id, event); // else written when the session is stored (markStored)
    return event;
  }
  const event = {
    type: ev.type, data: decorate(s, ev), id: randomUUID(), timestamp: now(), parentId: s.lastEventId,
    ...(ev.agentId ? { agentId: ev.agentId } : {}), ...(ev.ephemeral ? { ephemeral: true } : {}),
  };
  if (!ev.ephemeral) {
    s.lastEventId = event.id;
    if (!liveOnly) {
      s.events.push(event);
      if (isStored(s.record)) store.append(s.id, event); // else written when the session is stored (markStored)
    }
    s.view.push(event);
  }
  s.conn?.send({ method: "session.event", params: { sessionId: s.id, event } });
  return event;
}
const emitAll = (s, events) => events.forEach((e) => emit(s, e));

// ---- the credit limit (see the header) ---------------------------------------------------------------------------

const MIN_LIMIT = 30;
const LIMIT_TEXT = "Session limit reached. Increase or unset the session limit to continue.";
const usedCredits = (s) => s.record.credits ?? 0;
const overLimit = (s) => s.record.limit != null && usedCredits(s) >= s.record.limit;
const nanoAiu = (s) => Math.round(usedCredits(s) * 1e9);
/** The `sessionLimits` of session.start and session.resume: left out without a limit. */
const limitsOf = (record) => (record.limit != null ? { sessionLimits: { maxAiCredits: record.limit } } : {});
const sayLimit = (s) => emit(s, { type: "session.info", data: { infoType: "session_limits", message: LIMIT_TEXT } });
/** The report of the credits used, once per call however many steps it passed. */
function sayUsed(s, before) {
  const { limit } = s.record;
  const used = usedCredits(s);
  if (![0.5, 0.75, 0.9].some((step) => before < step * limit && used >= step * limit)) return;
  const last = used >= 0.9 * limit ? " If this session continues, the next model call is final; tools will be disabled." : "";
  emit(s, { type: "session.info", data: { infoType: "session_limits", message: `Session limits: ${Number(used.toFixed(2))}/${limit} AI credits used.${last}` } });
}

function setLimit(s, value) {
  if (value != null) {
    if (value < MIN_LIMIT) throw fail(`Minimum session limit is ${MIN_LIMIT} AI credits.`);
    const used = usedCredits(s);
    if (value <= used) throw fail(`This session has already used ${used.toFixed(2)} AI credits. The session limit must be above ${used.toFixed(2)}.`);
  }
  s.record.limit = value;
  save(s);
  emit(s, { type: "session.session_limits_changed", data: { sessionLimits: value == null ? null : { maxAiCredits: value } } });
}

/** { credits }: what a model call cost. The call that crosses the limit is followed by the session.info. */
function spend(s, credits) {
  const over = overLimit(s);
  const before = usedCredits(s);
  s.record.credits = usedCredits(s) + credits;
  save(s);
  if (!over && overLimit(s)) sayLimit(s);
  else if (!over && s.record.limit != null) sayUsed(s, before);
}

// ---- turns -----------------------------------------------------------------------------------------------------

function openTurn(s, owner) {
  s.turn = { owner, turnId: 0, interactionId: randomUUID(), messageId: null, origin: s.origin, toolRound: false };
  emit(s, { type: "assistant.turn_start", data: { turnId: "0", interactionId: s.turn.interactionId, agentMode: currentMode(s) } });
}

/** Root content after a root tool round: the model was called again, which is a new turn (fixture permission-shell
 *  54-56, mcp 54-55). */
function nextModelCall(s) {
  if (!s.turn?.toolRound) return;
  s.turn.toolRound = false;
  emitAll(s, s.converter.flush());
  emit(s, { type: "assistant.turn_end", data: { turnId: String(s.turn.turnId) } });
  s.turn.turnId++;
  emit(s, { type: "assistant.turn_start", data: { turnId: String(s.turn.turnId), interactionId: s.turn.interactionId, agentMode: currentMode(s) } });
  steerIn(s);
}
const noteToolRound = (s, events) => {
  if (s.turn && events.some((e) => e.type === "tool.execution_complete" && !e.agentId)) s.turn.toolRound = true;
};

/** The model call that just began takes the steering lane (fixture steering-immediate 33-35): each message as a
 *  user.message { delivery: "steering" } of the running turn (its origin stays the turn's: rpc.d.ts "Immediate
 *  steering does not replace the active run's origin"), and its steps play next in the turn's player. */
function steerIn(s) {
  if (!s.steering.length || !s.turn) return;
  const jobs = s.steering.splice(0);
  emit(s, { type: "pending_messages.modified", data: {}, ephemeral: true });
  for (const job of jobs) {
    emit(s, {
      type: "user.message",
      data: {
        ...(job.clientTurnId ? { clientTurnId: job.clientTurnId } : {}), content: job.content, messageId: job.messageId, delivery: "steering",
        interactionId: s.turn.interactionId, turnId: String(s.turn.turnId), ...(job.source ? { source: job.source } : {}), ...(job.attachments ? { attachments: job.attachments } : {}),
      },
    });
    s.turn.owner?.inject?.(job.steps);
  }
}

/** After a turn, or a prompt that never started: the queue drains in its order (deferred switches apply, the next
 *  prompt starts at once: no idle between, fixture queue), else assistant.idle, a turn some player waits for, and
 *  session.idle when nothing is left to play. What the steering lane still holds runs first, as queued prompts
 *  (fixture queue: "immediate" in a turn without a tool call arrived as queued, before the message queued earlier). */
function afterTurn(s, { aborted = false } = {}) {
  s.turn = null;
  if (s.steering.length) s.queue.unshift(...s.steering.splice(0));
  if (nextQueued(s)) return;
  s.origin = null;
  emit(s, { type: "assistant.idle", data: aborted ? { aborted: true } : {}, ephemeral: true });
  const waiter = s.waiters.shift();
  if (waiter) return waiter();
  s.idleOwed = true;
  s.idleAborted = aborted;
  settleIdle(s);
}
/** Drains the queue's head: the deferred switches before the next prompt apply, each as it was resolved at its call,
 *  with one session.model_change each (design 6, [run] spec6b.log H: after the turn's last assistant.turn_end,
 *  before assistant.idle); then the next prompt starts. A switch waits in the queue as a /model command, in call
 *  order with the prompts (rpc.d.ts: ModelSwitchToResult.deferred, QueuePendingItemsKind, deferIfModelChangeQueued;
 *  the order between a switch and a prompt is from the types, not from a run). Whether a prompt started. */
function nextQueued(s) {
  while (s.queue[0]?.kind === "command") {
    const { target } = s.queue.shift();
    applySwitch(s, target);
    emit(s, {
      type: "session.model_change",
      data: { source: "sdk", contextTier: target.contextTier, newModel: target.modelId, previousModel: target.before.modelId ?? null, reasoningEffort: target.reasoningEffort },
    });
  }
  if (!s.queue.length) return false;
  startPrompt(s, s.queue.shift());
  return true;
}

/** What a switchTo leads to, resolved against the state of the moment of the call ([run] spec2.log A, spec6.log H,
 *  spec6b.log H): a model change carries the effort over; a model-only switch (and a model change without a tier:
 *  a guess) drops the tier; an effort-only one keeps it. tierKey: the event's contextTier, undefined for no key: an
 *  idle switch that leaves the tier as it was has none ([run] spec6b.log, the tier and effort switch). */
function resolveSwitch(s, p) {
  const before = modelState(s);
  const modelChanged = (before.modelId ?? null) !== p.modelId;
  const current = s.record.model.contextTier ?? null;
  let contextTier = current;
  let tierKey;
  if (p.contextTier !== undefined) {
    contextTier = p.contextTier ?? null;
    if (modelChanged || contextTier !== current) tierKey = contextTier;
  } else if (p.reasoningEffort === undefined || modelChanged) contextTier = tierKey = null;
  const reasoningEffort = p.reasoningEffort !== undefined ? p.reasoningEffort : (before.reasoningEffort ?? null);
  return { before, modelId: p.modelId, contextTier, reasoningEffort, tierKey };
}
function applySwitch(s, target) {
  const option = optionOf(s, "model");
  if (option) option.currentValue = target.modelId;
  else s.record.model.modelId = target.modelId;
  s.record.model.contextTier = target.contextTier;
  s.record.model.reasoningEffort = target.reasoningEffort;
  save(s);
}

/** A change of the model state Copilot makes by itself (a scenario's `switch` step): what the change leaves out stays. */
function copilotSwitch(s, change = {}) {
  const before = modelState(s);
  const target = {
    modelId: change.modelId ?? before.modelId,
    contextTier: change.contextTier !== undefined ? change.contextTier : (s.record.model.contextTier ?? null),
    reasoningEffort: change.reasoningEffort !== undefined ? change.reasoningEffort : (before.reasoningEffort ?? null),
  };
  applySwitch(s, target);
  emit(s, {
    type: "session.model_change",
    data: {
      source: change.source ?? "automatic", ...(change.contextTier !== undefined ? { contextTier: change.contextTier } : {}), previousModel: before.modelId ?? null, newModel: target.modelId,
      ...(before.reasoningEffort ? { previousReasoningEffort: before.reasoningEffort } : {}), reasoningEffort: target.reasoningEffort,
    },
  });
}

/** session.idle only when nothing runs: the runtime sends it late when work goes on after a turn (design 3.5). */
function settleIdle(s) {
  if (!s.idleOwed || s.turn || s.queue.length || s.players.size) return;
  s.idleOwed = false;
  emit(s, { type: "session.idle", data: s.idleAborted ? { aborted: true, mode: currentMode(s) } : { mode: currentMode(s) }, ephemeral: true });
}

function closeTurn(s) {
  emitAll(s, s.converter.flush());
  emit(s, { type: "assistant.turn_end", data: { turnId: String(s.turn.turnId) } });
  emit(s, { type: "session.usage_record", data: { turnId: String(s.turn.turnId) } }); // bookkeeping, a guess
  afterTurn(s);
}

/** Every open permission request ends as "cancelled" (fixture permission-abort). */
function cancelPermissions(s) {
  for (const [requestId, p] of s.perms) {
    s.perms.delete(requestId);
    emit(s, { type: "permission.completed", data: { requestId, toolCallId: p.toolCallId, result: { kind: "cancelled", reason: "Session aborted" } }, ...(p.agentId ? { agentId: p.agentId } : {}) });
    p.resolve(null);
  }
}

/** Every open question of the agent ends: user_input.completed without an answer (a Stop or an interrupt; a guess,
 *  no run had one). Its request stays with the client: an answer that comes later is recorded and changes nothing. */
function endQuestions(s) {
  for (const [requestId, q] of s.questions) {
    s.questions.delete(requestId);
    emit(s, { type: "user_input.completed", data: { requestId }, ephemeral: true });
    q.end();
  }
}

/** Every open plan-mode exit request ends: exit_plan_mode.completed without a decision (a Stop or an interrupt; a
 *  guess, no run had one). Its request stays with the client: an answer that comes later is recorded and changes
 *  nothing. */
function endPlanExits(s) {
  for (const [requestId, p] of s.planExits) {
    s.planExits.delete(requestId);
    emit(s, { type: "exit_plan_mode.completed", data: { requestId }, ephemeral: true });
    p.end();
  }
}

/** The mode a { planExit } approval leaves plan mode for, by the action selected (types: ExitPlanModeAction; a guess:
 *  no run approved a plan, and `autopilot_fleet` has no mode of its own in the Mode select). No action: interactive. */
const PLAN_EXIT_MODES = { interactive: "interactive", autopilot: "autopilot", autopilot_fleet: "autopilot", exit_only: "interactive" };

/** The session's mode changed by the runtime itself (a { planExit } approval): as mode.set changes it, with
 *  session.mode_changed when it is another mode. */
function changeMode(s, mode) {
  const previousMode = currentMode(s);
  if (previousMode === mode) return;
  const option = optionOf(s, "mode");
  if (option) option.currentValue = mode;
  else s.record.mode = mode;
  save(s);
  emit(s, { type: "session.mode_changed", data: { previousMode, newMode: mode } });
}

/** send() calls still being admitted: a clear or an abort cuts them off (design 3.5, [run] spec4). */
function cutAdmissions(s) {
  for (const cut of s.admitting) cut();
  s.admitting.clear();
}

/** Stop as the runtime does it (fixtures abort, permission-abort): permission.completed for open requests, abort,
 *  the cancellation info, the interrupted model call, the turn's end and an aborted idle. The message being
 *  streamed is not stored. */
function stopTurn(s) {
  cancelPermissions(s);
  endQuestions(s);
  endPlanExits(s);
  emit(s, { type: "abort", data: { reason: "user_initiated" } });
  emit(s, { type: "session.info", data: { infoType: "cancellation", message: "Operation cancelled by user" }, ephemeral: true });
  s.converter.discard();
  emit(s, { type: "agent.interrupted", data: { activity: "model_call", turn: s.turn.turnId, cancelPhase: "mid_stream" }, ephemeral: true });
  emit(s, { type: "assistant.turn_end", data: { turnId: String(s.turn.turnId) } });
  afterTurn(s, { aborted: true });
}

function stopPlayers(s, which = [...s.players]) {
  for (const p of which) p.stop();
  s.waiters = s.waiters.filter((w) => !which.some((p) => p.waiter === w));
}

function startPrompt(s, job) {
  const blocked = overLimit(s); // no model call: none of its steps plays
  if (!blocked && job.steps[0] && "error" in job.steps[0]) {
    // a prompt that cannot run: no user.message and no turn (fixture error)
    emit(s, { type: "session.error", data: { errorType: "query", message: String(job.steps[0].error), originatingMessageId: job.messageId } });
    return afterTurn(s);
  }
  const player = blocked ? null : createPlayer(s, job.steps, job.text);
  s.catalog = true; // a turn resolves the session's model catalog (rpc.d.ts ModelGetReasoningSummariesResult.ready)
  if (startupModel && !modelState(s).modelId) {
    // a session created without a model learns it at its first turn, before the turn's user.message; the change
    // carries the tier the session has, null for none (design 3.4, [run] spec6.log)
    applySwitch(s, { modelId: startupModel, contextTier: s.record.model.contextTier ?? null, reasoningEffort: s.record.model.reasoningEffort ?? null });
    emit(s, { type: "session.model_change", data: { previousModel: null, newModel: startupModel, source: "startup", contextTier: s.record.model.contextTier ?? null } });
  }
  // the MCP servers load at the first prompt, and every prompt's user.message has their summary before it (`mcp`)
  if (mcpOption) {
    loadMcp(s);
    emit(s, { type: "session.mcp_servers_loaded", data: { servers: [...s.mcp.values()].map(mcpSummary) }, ephemeral: true });
  }
  // the messages of a turn name the prompt that began it; a prompt sent "immediate" joins the chain of the prompt
  // before it (fixtures queue 221 and 252, interrupt-queued 87)
  s.origin = job.mode === "immediate" ? (s.origin ?? job.messageId) : job.messageId;
  s.turn = { owner: player, turnId: 0, interactionId: randomUUID(), messageId: job.messageId, origin: s.origin, toolRound: false };
  markStored(s); // the first turn stores the session ([run], design 4.6)
  emit(s, {
    type: "user.message",
    data: {
      ...(job.clientTurnId ? { clientTurnId: job.clientTurnId } : {}), content: job.content, messageId: job.messageId, delivery: job.delivery,
      interactionId: s.turn.interactionId, turnId: "0", ...(job.source ? { source: job.source } : {}), ...(job.attachments ? { attachments: job.attachments } : {}),
    },
  });
  // the system prompt: stored when the history has none, live-only after that (design 7, [run])
  const stored = s.events.some((e) => e.type === "system.message" && !e.agentId);
  emit(s, { type: "system.message", data: { content: "You are the scripted Copilot runtime.", role: "system", interactionId: s.turn.interactionId } }, { liveOnly: stored });
  emit(s, { type: "assistant.turn_start", data: { turnId: "0", interactionId: s.turn.interactionId, agentMode: job.agentMode ?? currentMode(s) } });
  if (player) return player.run();
  sayLimit(s);
  closeTurn(s);
}

const pump = (s) => {
  if (!s.turn && s.queue.length && live.get(s.id) === s) nextQueued(s);
};

/** One prompt's steps, or what is left of them after its end. */
function createPlayer(s, steps, text) {
  let stopped = false;
  let wake = () => {};
  const cancelled = new Promise((r) => (wake = r));
  const player = {
    waiter: null,
    stop() {
      stopped = true;
      s.players.delete(player);
      wake();
    },
    run: () => play().catch((e) => {
      // a broken scenario (a steps function that throws, an update with no SDK event): said on stderr, and the turn
      // ends so that the session stays usable
      process.stderr.write(`scripted runtime: ${e?.stack ?? e}\n`);
      const owned = s.turn?.owner === player;
      player.stop();
      if (owned) closeTurn(s);
      settleIdle(s);
    }),
  };
  s.players.add(player);
  // what is left to play: a steering message's steps go in right after the step whose model call took it (steerIn),
  // several in the order they were sent (each after the ones injected before it at the same step)
  const list = [...steps];
  let at = -1;
  let cursor = { at: -1, next: 0 }; // where the next injection at step `at` goes
  player.inject = (more) => {
    if (!Array.isArray(more) || !more.length) return;
    if (cursor.at !== at) cursor = { at, next: at + 1 };
    list.splice(cursor.next, 0, ...more);
    cursor.next += more.length;
  };
  const owns = () => s.turn?.owner === player;
  /** The turn this player's content belongs to: its own, a new one when none runs, else the next after the one that
   *  runs (a turn nobody sent waits for the turns before it). */
  async function turn() {
    if (owns()) return;
    if (s.turn) {
      await Promise.race([new Promise((r) => { player.waiter = r; s.waiters.push(r); }), cancelled]);
      player.waiter = null;
      if (stopped) return;
    }
    openTurn(s, player);
  }

  async function play() {
    for (at = 0; at < list.length; at++) {
      const step = list[at];
      if (stopped) return;
      if ("end" in step) {
        if (!owns()) continue;
        if (step.end === "cancelled") stopTurn(s);
        else closeTurn(s);
      } else if ("u" in step) {
        const u = step.u;
        if (["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(u.sessionUpdate)) await turn();
        if (stopped) return;
        if (s.converter.isRootContent(u)) nextModelCall(s);
        sideEffects(s, u);
        const events = s.converter.convert(u);
        emitAll(s, events);
        noteToolRound(s, events);
      } else if ("e" in step) {
        emitAll(s, s.converter.flush());
        emit(s, step.e);
      } else if ("perm" in step) {
        await turn();
        if (stopped) return;
        await ask(step.perm);
      } else if ("relay" in step) {
        await relay();
      } else if ("ask" in step) {
        await turn();
        if (stopped) return;
        await askUser(step.ask ?? {});
      } else if ("planExit" in step) {
        await turn();
        if (stopped) return;
        await exitPlan(step.planExit ?? {});
      } else if ("wait" in step) await Promise.race([sleep(step.wait), cancelled]);
      else if ("todosRead" in step) await Promise.race([todosRead(s), sleep(step.todosRead), cancelled]);
      else if ("checkpoint" in step) checkpoint(s, step.checkpoint);
      else if ("credits" in step) {
        await turn();
        if (stopped) return;
        emitAll(s, s.converter.flush());
        spend(s, step.credits);
      }
      else if ("switch" in step) {
        emitAll(s, s.converter.flush());
        copilotSwitch(s, step.switch);
      } else if ("mcp" in step) {
        emitAll(s, s.converter.flush());
        mcpChange(s, step.mcp);
      }
      else if ("error" in step) {
        await turn();
        if (stopped) return;
        // an error inside a turn was never seen in a run: the error, then the turn's end and idle (a guess)
        emitAll(s, s.converter.flush());
        emit(s, { type: "session.error", data: { errorType: "query", message: String(step.error), ...(s.turn.origin ? { originatingMessageId: s.turn.origin } : {}) } });
        closeTurn(s);
        break;
      }
    }
    if (stopped) return;
    if (owns()) closeTurn(s);
    s.players.delete(player);
    settleIdle(s);
  }

  /** A permission request for a tool call, and its decision (null: cancelled, or no request could be made). */
  async function ask(toolCall) {
    emitAll(s, s.converter.flush());
    if (!s.requestPermission) {
      // no handler, no request: the tool fails at once (API notes 6, V6; the text of spec2.log F)
      const agentId = s.converter.ownerOf(toolCall.toolCallId);
      const events = [{ type: "tool.execution_complete", data: { toolCallId: toolCall.toolCallId, success: false, error: { message: "Permission denied and could not request permission from user. Copilot needed the user's approval and no one could answer.", code: "denied" } }, ...(agentId ? { agentId } : {}) }];
      emitAll(s, events);
      noteToolRound(s, events);
      return null;
    }
    const requestId = randomUUID();
    const event = s.converter.permission(toolCall, requestId);
    const decided = new Promise((resolve) => s.perms.set(requestId, { toolCallId: toolCall.toolCallId, agentId: event.agentId ?? null, request: event.data.promptRequest, resolve }));
    emit(s, event);
    return Promise.race([decided, cancelled.then(() => null)]);
  }

  /** { relay }: the relay tool the prompt names, as an MCP tool of the server "relay" (fixture mcp 45-55). */
  async function relay() {
    const call = relayCall(text);
    if (!call) return;
    await turn();
    if (stopped) return;
    const server = s.mcpServers.relay;
    if (!server?.url) return say("scripted runtime: no MCP server named relay was given");
    nextModelCall(s);
    const toolCallId = `call_relay_${randomUUID().slice(0, 8)}`;
    const tool = { toolName: `relay-${call.tool}`, arguments: call.args, ...relayToolFields(call.tool) };
    emitAll(s, s.converter.startTool(toolCallId, tool));
    const decision = await ask({ toolCallId, title: tool.toolName, kind: "other", rawInput: call.args });
    if (stopped) return;
    if (!decision) return; // failed without a request (no handler): ask() completed it
    if (!approves(decision)) {
      // the words of a denied tool are a guess
      emit(s, { type: "tool.execution_complete", data: { toolCallId, success: false, error: { message: "The user rejected this tool call.", code: "denied" } } });
      s.turn.toolRound = true;
      return;
    }
    const reply = await Promise.race([callRelay(server, call), cancelled.then(() => null)]);
    if (stopped) return;
    emit(s, { type: "tool.execution_complete", data: { toolCallId, success: true, result: { content: reply, detailedContent: reply, contents: [{ type: "text", text: reply }] } } });
    s.turn.toolRound = true;
    say(reply);
  }
  /** { ask }: the model asks the user (see the header). The next step waits for the answer, a Stop or an interrupt. */
  async function askUser(q) {
    emitAll(s, s.converter.flush());
    const conn = s.conn;
    if (!s.requestUserInput || !conn) return; // no handler: the runtime offers no ask_user tool (a guess)
    nextModelCall(s);
    const toolCallId = q.toolCallId ?? `call_ask_${randomUUID().slice(0, 8)}`;
    const requestId = q.requestId ?? randomUUID();
    const question = String(q.question ?? "");
    const offered = { ...(q.choices ? { choices: q.choices } : {}), ...(q.allowFreeform !== undefined ? { allowFreeform: q.allowFreeform } : {}) };
    emitAll(s, s.converter.startTool(toolCallId, { toolName: "ask_user", arguments: { question, ...offered } }));
    emit(s, { type: "user_input.requested", data: { requestId, question, ...offered, toolCallId }, ephemeral: true });
    let end;
    const ended = new Promise((r) => (end = r));
    if (q.wait !== false) s.questions.set(requestId, { end: () => end(null) });
    const answered = conn.request("userInput.request", { sessionId: s.id, requestId, question, ...offered }).then(
      (result) => ({ result }),
      (e) => ({ error: e?.message ?? String(e) }),
    );
    // every answer is recorded, also one that comes after a Stop (see the header)
    answered.then((outcome) => {
      (s.record.answers ??= []).push({ requestId, question, ...outcome });
      try {
        save(s);
      } catch (e) {
        process.stderr.write(`scripted runtime: the answer's record: ${e?.message ?? e}\n`);
      }
    });
    if (q.wait === false) return;
    const outcome = await Promise.race([answered, ended, cancelled.then(() => null)]);
    s.questions.delete(requestId);
    if (stopped || !outcome) return;
    const answer = outcome.result?.answer;
    emit(s, { type: "user_input.completed", data: { requestId, ...(outcome.error ? {} : { answer, wasFreeform: outcome.result?.wasFreeform }) }, ephemeral: true });
    if (outcome.error) {
      // the words of a failed question are a guess
      emit(s, { type: "tool.execution_complete", data: { toolCallId, success: false, error: { message: `Failed to get user input: ${outcome.error}`, code: "failure" } } });
    } else {
      const reply = `User answered: ${answer ?? ""}`;
      emit(s, { type: "tool.execution_complete", data: { toolCallId, success: true, result: { content: reply, detailedContent: reply, contents: [{ type: "text", text: reply }] } } });
    }
    s.turn.toolRound = true;
  }
  /** { planExit }: the model asks to leave plan mode (see the header). The next step waits for the decision, a Stop
   *  or an interrupt. */
  async function exitPlan(p) {
    emitAll(s, s.converter.flush());
    const conn = s.conn;
    if (!s.requestExitPlanMode || !conn) return; // no handler: the runtime offers no exit_plan_mode tool ([run] V8)
    nextModelCall(s);
    const toolCallId = p.toolCallId ?? `call_plan_${randomUUID().slice(0, 8)}`;
    const requestId = p.requestId ?? randomUUID();
    const summary = String(p.summary ?? PLAN_SUMMARY);
    const planContent = String(p.planContent ?? PLAN_CONTENT);
    const actions = p.actions ?? ["autopilot", "interactive", "exit_only"];
    const recommendedAction = p.recommendedAction ?? "interactive";
    emitAll(s, s.converter.startTool(toolCallId, { toolName: "exit_plan_mode", arguments: { summary, recommendedAction }, toolTitle: "Plan ready for review" }));
    emit(s, { type: "exit_plan_mode.requested", data: { requestId, summary, actions, recommendedAction, toolCallId, planContent }, ephemeral: true });
    let end;
    const ended = new Promise((r) => (end = r));
    if (p.wait !== false) s.planExits.set(requestId, { end: () => end(null) });
    const answered = conn.request("exitPlanMode.request", { sessionId: s.id, requestId, summary, planContent, actions, recommendedAction }).then(
      (result) => ({ result }),
      (e) => ({ error: e?.message ?? String(e) }),
    );
    // every answer is recorded, also one that comes after a Stop (see the header)
    answered.then((outcome) => {
      (s.record.answers ??= []).push({ requestId, summary, ...outcome });
      try {
        save(s);
      } catch (e) {
        process.stderr.write(`scripted runtime: the answer's record: ${e?.message ?? e}\n`);
      }
    });
    if (p.wait === false) return;
    const outcome = await Promise.race([answered, ended, cancelled.then(() => null)]);
    s.planExits.delete(requestId);
    if (stopped || !outcome) return;
    if (outcome.error) {
      // the words of a failed request are a guess
      emit(s, { type: "exit_plan_mode.completed", data: { requestId }, ephemeral: true });
      emit(s, { type: "tool.execution_complete", data: { toolCallId, success: false, error: { message: `Failed to get plan approval: ${outcome.error}`, code: "failure" } } });
      s.turn.toolRound = true;
      return;
    }
    const r = outcome.result ?? {};
    const approved = r.approved === true;
    const selectedAction = typeof r.selectedAction === "string" ? r.selectedAction : undefined;
    const feedback = typeof r.feedback === "string" && r.feedback ? r.feedback : undefined;
    emit(s, { type: "exit_plan_mode.completed", data: { approved, ...(selectedAction ? { selectedAction } : {}), ...(feedback ? { feedback } : {}), requestId }, ephemeral: true });
    let reply;
    let detail;
    if (approved) {
      const mode = PLAN_EXIT_MODES[selectedAction] ?? "interactive";
      changeMode(s, mode);
      // the words of an approval are a guess
      reply = selectedAction === "exit_only" ? "Plan approved. Plan mode is off; do not implement the plan until the user asks." : `Plan approved. The session is now in ${mode} mode: implement the plan.`;
      detail = "✅ Plan approved";
    } else {
      // fixture plan-mode; the words without feedback are a guess
      reply = feedback ? `Plan not approved. User feedback:\n\n${feedback}\n\nPlease update the plan based on this feedback and try again.` : "Plan not approved. Please update the plan and try again.";
      detail = "📝 Plan changes requested";
    }
    emit(s, { type: "tool.execution_complete", data: { toolCallId, success: true, result: { content: reply, detailedContent: detail } } });
    s.turn.toolRound = true;
  }
  function say(reply) {
    if (!reply) return;
    nextModelCall(s);
    emitAll(s, s.converter.convert({ sessionUpdate: "agent_message_chunk", messageId: `relay-${randomUUID().slice(0, 8)}`, content: { type: "text", text: reply } }));
  }

  return player;
}

/** A { todosRead } step: settles once plan.readSqlTodos came after the last plan step (at once when it did, or when
 *  no plan step came). */
const todosRead = (s) => (s.planAt == null || s.todoReads > s.planAt ? Promise.resolve() : new Promise((r) => s.todoWaiters.push(r)));

// ---- MCP servers (the `mcp` option; design 3.7) ------------------------------------------------------------------

/** A server as mcp.list and session.mcp_servers_loaded name it ([run]: no tool count; no source for the options' own). */
const mcpSummary = (server) => ({
  name: server.name, status: server.status, ...(server.source ? { source: server.source } : {}), ...(server.displayName ? { displayName: server.displayName } : {}),
  ...(server.status === "failed" && server.error ? { error: server.error } : {}),
});

/** A server's status_changed ([run]: pending names no source; a failure its error and its classification). */
function mcpStatusEvent(server) {
  const failed = server.status === "failed" && server.error;
  const data = { serverName: server.name, status: server.status, ...(server.status !== "pending" ? { configSource: server.source ?? "user" } : {}), ...(failed ? { error: server.error, errorClassification: server.errorClassification ?? "unclassified" } : {}) };
  return { type: "session.mcp_server_status_changed", data, ephemeral: true };
}

/** A server's status as it is now, and its tools when it is connected. */
function sendMcpStatus(s, server) {
  emit(s, mcpStatusEvent(server));
  if (server.status === "connected") emit(s, { type: "session.mcp_server_tools_loaded", data: { serverName: server.name, toolCount: server.tools ?? 1 }, ephemeral: true });
}

/** The servers the session is configured with: the options' own, then the scenario's (see `mcp` in the header). */
function mcpConfigured(s) {
  const servers = new Map();
  for (const name of Object.keys(s.mcpServers ?? {})) servers.set(name, { name, status: "connected", tools: 1 });
  for (const server of mcpOption?.servers ?? []) servers.set(server.name, { status: "connected", tools: 1, ...server });
  return servers;
}

/** The load of the session's MCP servers: once, at its first mcp.list() or prompt (see `mcp` in the header). */
function loadMcp(s) {
  if (!mcpOption || s.mcp) return;
  s.mcp = mcpConfigured(s);
  for (const server of s.mcp.values()) {
    emit(s, { type: "session.mcp_server_status_changed", data: { serverName: server.name, status: "pending" }, ephemeral: true });
    sendMcpStatus(s, server);
  }
}

/** A { mcp } step: a server's status changes (see the steps in the header). */
function mcpChange(s, change = {}) {
  loadMcp(s);
  s.mcp ??= new Map();
  const server = s.mcp.get(change.name) ?? { name: change.name, tools: 1 };
  Object.assign(server, { status: change.status ?? "connected", error: change.error ?? null }, change.tools != null ? { tools: change.tools } : {});
  s.mcp.set(server.name, server);
  sendMcpStatus(s, server);
}

/** What a { u } step changes besides its events: the state the runtime's calls answer from. */
function sideEffects(s, u) {
  if (u.sessionUpdate === "plan") {
    s.record.todos = todoRows(u);
    s.planAt = s.todoReads;
  }
  else if (u.sessionUpdate === "available_commands_update") s.record.commands = commandRows(u);
  else if (u.sessionUpdate === "session_info_update" && u.title) s.record.summary = u.title;
  else if (u.sessionUpdate === "usage_update") s.usage = { used: u.used, size: u.size };
  else if (u.sessionUpdate === "config_option_update") {
    const before = s.record.configOptions;
    s.record.configOptions = structuredClone(u.configOptions ?? []);
    emitAll(s, configEvents(before, s.record.configOptions));
  }
  save(s);
}

/** { checkpoint }: the runtime's usage checkpoint with the cache entry the step names (stored: the keeper reads it from
 *  events.jsonl). */
function checkpoint(s, { ttlMs, model }) {
  const cache = { modelId: model, cacheExpiresAt: new Date(Date.now() + ttlMs).toISOString(), cacheTtlSeconds: ttlMs / 1000 };
  emitAll(s, s.converter.flush());
  emit(s, { type: "session.usage_checkpoint", data: { totalNanoAiu: nanoAiu(s), totalPremiumRequests: 0, modelCacheState: [cache] } });
}

/** The relay tool a prompt names, as the scripted agent reads it: { tool, args }, or null. "relay_json <tool> <json>"
 *  calls any relay tool with the JSON object as its arguments. */
function relayCall(text) {
  const m = /(?:^|\n\n)(adopt_session|release_session|send_message|report_result|create_session_json|create_session|relay_json) ([^\n]*)$/.exec(text);
  if (!m) return null;
  let tool = m[1];
  let args = { name: m[2] };
  if (m[1] === "relay_json") {
    const [name, ...rest] = m[2].split(" ");
    tool = name;
    try {
      args = JSON.parse(rest.join(" ") || "{}");
    } catch (e) {
      args = { error: `relay_json: ${e.message}` };
    }
  }
  if (m[1] === "report_result") args = { text: m[2] };
  if (m[1] === "create_session") {
    const [name, ...rest] = m[2].split(" ");
    args = { name, task: rest.join(" ") };
  }
  if (m[1] === "create_session_json") {
    tool = "create_session";
    try {
      args = JSON.parse(m[2]);
    } catch (e) {
      args = { error: `create_session_json: ${e.message}` };
    }
  }
  if (m[1] === "send_message") {
    const [to, ...rest] = m[2].split(" ");
    args = { to, text: rest.join(" ") };
  }
  return { tool, args };
}

async function callRelay(server, { tool, args }) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const mcp = new Client({ name: "scripted-runtime", version: "1" });
  try {
    await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } }));
    const r = await mcp.callTool({ name: tool, arguments: args });
    return r.content.filter((c) => c.type === "text").map((c) => c.text).join("");
  } catch (e) {
    return `scripted runtime: ${tool} failed: ${e.message}`;
  } finally {
    await mcp.close().catch(() => {});
  }
}

// ---- calls -----------------------------------------------------------------------------------------------------

const BUILTIN_COMMANDS = [
  { name: "compact", description: "Summarize the conversation history to free context", kind: "builtin", allowDuringAgentExecution: true },
  { name: "usage", description: "Show the session's usage", kind: "builtin", allowDuringAgentExecution: true },
];
/** The scenario's own built-ins (its option commandResults), as commands.list lists them; a name of the double's own
 *  built-ins is listed once, with the scenario's answer. */
const commandResults = scenario.commandResults ?? {};
const scenarioCommands = () =>
  Object.keys(commandResults)
    .filter((name) => !BUILTIN_COMMANDS.some((c) => c.name === name))
    .map((name) => ({ name, description: `Scripted /${name}`, kind: "builtin", allowDuringAgentExecution: false }));

function modelState(s) {
  const modelId = optionOf(s, "model")?.currentValue || s.record.model.modelId || undefined;
  const { contextTier, reasoningEffort } = s.record.model;
  return { ...(modelId ? { modelId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}), ...(contextTier ? { contextTier } : {}) };
}

function agentInfo(option, value) {
  if (!value) return null;
  const entry = option?.options?.find((o) => o.value === value);
  return { id: value, name: value, displayName: entry?.name ?? value, description: entry?.description ?? "", ...(agentTools[value] ? { tools: agentTools[value] } : {}) };
}

function compact(s) {
  emit(s, { type: "session.compaction_start", data: { trigger: "manual", currentTokens: s.usage?.used ?? 0, tokenLimit: s.usage?.size ?? 0 } });
  const done = { success: true, tokensRemoved: 0, messagesRemoved: scenario.messagesRemoved ?? 0, summaryContent: "Scripted summary." };
  emit(s, { type: "session.compaction_complete", data: { ...done, trigger: "manual", preCompactionTokens: s.usage?.used ?? 0, postCompactionTokens: s.usage?.used ?? 0 } });
  return done;
}

/** What a switch to `modelId` finds (the scenario's `overflow`, see the header): null when the conversation fits the
 *  model's window, else the confirmation the runtime answers with. */
function overflowOf(s, modelId) {
  const tokens = s.usage?.used ?? overflow.tokens ?? 150000;
  const limit = overflow.limits?.[modelId];
  if (!refuse.model?.includes(modelId) && !(typeof limit === "number" && tokens > limit)) return null;
  const long = overflow.longContext?.[modelId];
  const targetModelDisplayName = optionOf(s, "model")?.options?.find((o) => o.value === modelId)?.name ?? modelId;
  return { targetModelDisplayName, currentTokens: tokens, targetLimit: limit ?? 128000, ...(typeof long === "number" && long >= tokens ? { longContextLimit: long } : {}) };
}

/** The compaction of a switch's "compact" answer (see the header): its events in the order and shape of fixture
 *  compact, with the trigger and the fields rpc.d.ts gives a model switch's compaction; the conversation is smaller
 *  after it. */
async function switchCompaction(s, modelId, over) {
  const compactionAttemptId = randomUUID();
  const pre = over.currentTokens;
  const post = Math.min(pre, overflow.compactedTokens ?? 22000);
  const tokenLimit = over.targetLimit;
  const model = modelState(s).modelId ?? "";
  emit(s, { type: "session.compaction_start", data: { compactionAttemptId, model, currentTokens: pre, tokenLimit, trigger: "model_switch", execution: "direct", switchTargetModel: modelId, targetPromptTokenLimit: tokenLimit } });
  if (overflow.compactMs) await sleep(overflow.compactMs);
  emit(s, {
    type: "session.compaction_complete",
    data: {
      success: true, outcome: "applied", compactionAttemptId, messagesRemoved: 0, preCompactionTokens: pre, postCompactionTokens: post, tokensRemoved: pre - post,
      summaryContent: "Scripted summary.", trigger: "model_switch", switchTargetModel: modelId,
    },
  });
  s.usage = { used: post, size: tokenLimit };
  emit(s, { type: "session.usage_info", data: { tokenLimit, currentTokens: post, messagesLength: 2 }, ephemeral: true });
}

function sessionEntry(record, events) {
  return {
    sessionId: record.sessionId, startTime: record.startTime, modifiedTime: events.at(-1)?.timestamp ?? record.startTime,
    ...(record.summary ? { summary: record.summary } : {}), ...(record.name ? { name: record.name } : {}),
    ...(record.clientName ? { clientName: record.clientName } : {}), isRemote: false, context: { cwd: record.cwd },
  };
}

// ---- Ollama (see `ollama` in the header) ------------------------------------------------------------------------

const OLLAMA_PROVIDER = { name: "ollama-http-127.0.0.1-11434", type: "openai", wireApi: "completions", transport: "http", baseUrl: "http://127.0.0.1:11434/v1", modelProvider: "ollama" };
const OLLAMA_REFERENCE = { id: "ollama:http://127.0.0.1:11434" };
const localId = (name) => `${OLLAMA_PROVIDER.name}/${name}`;
const isLocalId = (id) => typeof id === "string" && id.startsWith(`${OLLAMA_PROVIDER.name}/`);
const needOllama = () => {
  if (!ollama) throw fail("Ollama adapter is not available");
};
const ollamaModel = (name) => (ollama.models ?? []).find((m) => m.name === name);

/** The entries of a session's model.list that provider.add gave it (shape of the probe: billing.multiplier 0). */
const localEntries = (s) => s.local.map((m) => ({
  id: localId(m.name), name: m.name,
  capabilities: { supports: { toolCalls: m.toolCalls, vision: false }, limits: { max_prompt_tokens: m.contextWindow, max_context_window_tokens: m.contextWindow } },
  policy: { state: "enabled", terms: "" }, billing: { multiplier: 0 }, provider: { kind: "ollama", id: OLLAMA_PROVIDER.name },
}));

/** The model list: the scenario's `models`, else one entry per value of the model option, its fields read from the
 *  option entry as the window gets it (description "Versatile · Medium cost", _meta copilotUsage, copilotPriceCategory,
 *  copilotEnablement) and the efforts of the reasoning_effort option. Shapes of rpc.d.ts `Model`. */
function modelList() {
  if (models) return structuredClone(models);
  const list = optionsFor(process.cwd());
  const option = list.find((o) => o.id === "model");
  const efforts = list.find((o) => o.id === "reasoning_effort");
  const CATEGORIES = ["lightweight", "versatile", "powerful"];
  return (option?.options ?? []).filter((o) => o.value).map((o) => {
    const [category, price] = String(o.description ?? "").split(" · ");
    const picker = category?.toLowerCase();
    const priceCategory = o._meta?.copilotPriceCategory ?? price?.replace(/ cost$/i, "").toLowerCase().replace(/\s+/g, "_");
    const multiplier = Number.parseFloat(o._meta?.copilotUsage ?? "");
    return {
      id: o.value, name: o.name ?? o.value,
      capabilities: { supports: { vision: true, reasoningEffort: Boolean(efforts) }, limits: { max_context_window_tokens: 200000 } },
      policy: { state: o._meta?.copilotEnablement ?? "enabled", terms: "" },
      ...(Number.isFinite(multiplier) ? { billing: { multiplier } } : {}),
      ...(efforts ? { supportedReasoningEfforts: efforts.options.map((e) => e.value), defaultReasoningEffort: efforts.currentValue } : {}),
      ...(CATEGORIES.includes(picker) ? { modelPickerCategory: picker } : {}),
      ...(["low", "medium", "high", "very_high"].includes(priceCategory) ? { modelPickerPriceCategory: priceCategory } : {}),
    };
  });
}

const slowly = async () => {
  if (setDelay) await sleep(setDelay); // the scenario's slow switch
};

/** The calls on one session, by the method name after "session.". */
const sessionCalls = {
  async send(s, p) {
    if (sendDelay) {
      // admission takes a while; a clear or an abort meanwhile cuts this send off (design 3.5, [run])
      let cut;
      const cutOff = new Promise((r) => (cut = r));
      s.admitting.add(cut);
      const wasCut = await Promise.race([sleep(sendDelay).then(() => false), cutOff.then(() => true)]);
      s.admitting.delete(cut);
      if (wasCut || live.get(s.id) !== s) throw fail("Plugin admission was canceled");
    }
    const messageId = randomUUID();
    const blocked = overLimit(s); // uses up no scenario entry
    const n = blocked ? s.record.prompts : s.record.prompts++;
    save(s);
    const text = p.prompt ?? "";
    const steps = blocked ? [] : ((typeof prompts === "function" ? prompts(text, n) : prompts[n]) ?? []);
    // "immediate" in a turn without tool calls arrived as queued (fixture queue); during a turn it waits in the
    // steering lane for the turn's next model call (see the header)
    const busy = Boolean(s.turn || s.queue.length);
    const job = {
      kind: "message", messageId, queueId: randomUUID(), text, content: p.displayPrompt ?? text, steps, delivery: busy ? "queued" : "idle",
      clientTurnId: p.clientTurnId, source: p.source, attachments: p.attachments, agentMode: p.agentMode, mode: p.mode,
    };
    if (p.mode === "immediate" && s.turn) s.steering.push(job);
    else s.queue.push(job);
    if (busy) emit(s, { type: "pending_messages.modified", data: {}, ephemeral: true });
    setImmediate(() => pump(s)); // after the answer: send() resolves before its user.message arrives
    return { messageId };
  },
  abort(s) {
    // Stop: the remaining steps are not played, including those after an end step
    cutAdmissions(s);
    // a Stop empties the queue the deferred switches wait in ([types] V24; a guess that it drops them, and only them)
    s.queue = s.queue.filter((j) => j.kind !== "command");
    const turn = s.turn;
    stopPlayers(s);
    if (turn) stopTurn(s);
    else settleIdle(s); // steps after an end step that were still waiting: nothing more to play (no event: a guess)
    return { success: true };
  },
  interruptMainTurn(s, p) {
    if (!s.turn) return { interrupted: false };
    // the answer first, then the events (fixture interrupt-queued: agent.interrupted, the turn's end, abort
    // { user_abort }, the cancellation info, then the queued prompt's turn). Without flushQueued the queue is
    // cleared as a plain abort clears it (rpc.d.ts InterruptMainTurnRequest)
    setImmediate(() => {
      if (!s.turn) return;
      stopPlayers(s, [s.turn.owner]);
      cancelPermissions(s);
      endQuestions(s);
      endPlanExits(s);
      s.converter.discard();
      emit(s, { type: "agent.interrupted", data: { activity: "model_call", turn: s.turn.turnId, cancelPhase: "mid_stream" }, ephemeral: true });
      emit(s, { type: "assistant.turn_end", data: { turnId: String(s.turn.turnId) } });
      emit(s, { type: "abort", data: { reason: "user_abort" } });
      emit(s, { type: "session.info", data: { infoType: "cancellation", message: "Operation cancelled by user" }, ephemeral: true });
      if (!p.flushQueued && (s.queue.length || s.steering.length)) {
        s.queue.length = 0;
        s.steering.length = 0; // the steering lane with it (a guess)
        emit(s, { type: "pending_messages.modified", data: {}, ephemeral: true });
      }
      afterTurn(s, { aborted: !s.queue.length && !s.steering.length });
    });
    return { interrupted: true };
  },
  getMessages: (s) => ({ events: s.view }),
  detach(s, p, conn) {
    // a session named at its create is stored at its disconnect ([run], see the header)
    if (s.record.storeAtDetach) markStored(s);
    // a disconnect only adds session.shutdown to the history (design 7, [run])
    emit(s, { type: "session.shutdown", data: { shutdownType: "routine" } });
    if (s.conn === conn) s.conn = null;
    // the id is gone for this connection, whichever of its resumes the client meant; one still under way is cancelled
    s.detachedBy.add(conn);
    conn.detaches.set(s.id, (conn.detaches.get(s.id) ?? 0) + 1);
    return { success: true };
  },
  "model.getCurrent": (s) => modelState(s),
  // a read of what the session holds, never a fetch (rpc.d.ts); the keys as measured ([run] CLI 1.0.119)
  "model.startupAdmission": (s) => {
    const { modelId } = modelState(s);
    return { ...(modelId ? { selectedModel: modelId } : {}), catalogReady: s.catalog, requiresEnablement: false, claimedEnablement: false };
  },
  // resolves the session's catalog (see the header); the keys of the real answer ([run]), their values made up
  "model.list": (s) => {
    s.catalog = true;
    const list = [...modelList(), ...localEntries(s)];
    return {
      list,
      modelPriceCategories: list.filter((m) => m.modelPickerPriceCategory).map((m) => ({ id: m.id, priceCategory: m.modelPickerPriceCategory })),
      quotaSnapshots: {},
      resolvedAuthLogin: "scripted",
      auto: { defaultTier: "standard", tiers: [], providerId: "scripted" },
      providers: [{ kind: "copilot", id: "scripted", label: "Scripted", ordering: 0 }],
    };
  },
  async "model.switchTo"(s, p) {
    // every switch as it came, for tests and the UI checks (see the header: overflow)
    (s.record.switches ??= []).push(structuredClone(p ?? null));
    save(s);
    if (typeof p.modelId !== "string") throw fail("missing string parameter 'modelId'"); // [run] spec2.log E
    const option = optionOf(s, "model");
    const values = [...(option?.options?.map((o) => o.value) ?? []), ...s.local.map((m) => localId(m.name))];
    if (p.requireAvailable && (!s.catalog || !values.includes(p.modelId))) {
      // [run] CLI 1.0.119: no catalog yet, or a model it does not have: cancelled, no message, the state as it is
      const now = modelState(s);
      return { status: "cancelled", deferred: false, ...(now.modelId ? { modelId: now.modelId } : {}), modelState: now };
    }
    await slowly();
    // design section 6, "Set results", and 4.5: a switch the conversation does not fit asks for a decision (see the
    // header: overflow); the answer to it comes as compactionDecision
    const over = overflowOf(s, p.modelId);
    if (p.compactionDecision !== undefined) {
      if (p.compactionDecision === "cancel") {
        const now = modelState(s);
        return { status: "cancelled", deferred: false, ...(now.modelId ? { modelId: now.modelId } : {}), modelState: now };
      }
      if (p.compactionDecision !== "compact") throw fail(`Unknown compactionDecision: ${p.compactionDecision}`); // a guess
      if (over) await switchCompaction(s, p.modelId, over);
    } else if (over && !(p.contextTier === "long_context" && over.longContextLimit)) {
      return { status: "confirmation_required", modelId: p.modelId, confirmation: over };
    }
    const target = resolveSwitch(s, p);
    const { before } = target;
    const label = (m) => `${m.modelId}${m.reasoningEffort ? ` (${m.reasoningEffort})` : ""}`;
    const message = `Model changed from ${label(before)} to ${label(target)}`;
    if (s.turn) {
      // during a turn the switch waits for the turn's end; the answer has the state before it (design 6, [run])
      const queueId = String((s.switchCount = (s.switchCount ?? 0) + 1));
      s.queue.push({ kind: "command", queueId, target, content: `/model ${p.modelId}`, agentMode: currentMode(s) });
      emit(s, { type: "pending_messages.modified", data: {}, ephemeral: true }); // [run] spec6b.log H
      return { status: "applied", deferred: true, modelId: p.modelId, queueId, message, deprecationWarnings: [], modelState: before };
    }
    applySwitch(s, target);
    emit(s, {
      type: "session.model_change",
      data: {
        source: "sdk", ...(target.tierKey !== undefined ? { contextTier: target.tierKey } : {}), previousModel: before.modelId ?? null, newModel: p.modelId,
        ...(before.reasoningEffort ? { previousReasoningEffort: before.reasoningEffort } : {}), reasoningEffort: target.reasoningEffort,
      },
    });
    return { status: "applied", deferred: false, modelId: p.modelId, message, deprecationWarnings: [], modelState: modelState(s) };
  },
  // the runtime's Ollama adapter (see `ollama` in the header)
  "providers.getCatalog": () => ({ providers: ollama ? [{ adapterId: "ollama", providerKind: "ollama", automaticDiscovery: { mode: "automatic", networkScope: "loopbackOnly" } }] : [] }),
  "providers.discover"(s, p) {
    needOllama();
    if (p?.adapterId !== "ollama") throw fail(`Unknown provider adapter: ${p?.adapterId}`);
    if (ollama.down) return { outcome: { code: "unreachable" }, instances: [] };
    return { outcome: { code: "success" }, instances: [{ reference: OLLAMA_REFERENCE, inferenceEndpoint: "http://127.0.0.1:11434/v1", inferenceType: "openai" }] };
  },
  "providers.models.list"(s, p) {
    needOllama();
    if (ollama.down || p?.instance?.id !== OLLAMA_REFERENCE.id) throw fail("Ollama is not reachable");
    return {
      models: (ollama.models ?? []).map((m) => ({
        id: m.name, name: m.name,
        capabilities: { supports: { toolCalls: m.toolCalls, thinking: false, vision: false }, limits: { max_context_window_tokens: m.contextWindow } },
      })),
    };
  },
  "providers.models.prepareConfiguration"(s, p) {
    needOllama();
    const m = ollamaModel(p?.model?.id ?? p?.model?.name);
    if (!m) throw fail(`Unknown model: ${p?.model?.id ?? p?.model?.name}`);
    return {
      provider: { ...OLLAMA_PROVIDER },
      model: { id: m.name, provider: OLLAMA_PROVIDER.name, wireModel: m.name, name: m.name, maxContextWindowTokens: m.contextWindow, capabilities: { supports: { toolCalls: m.toolCalls } } },
      selectionId: localId(m.name),
      providerDisposition: s.local.length ? "alreadyConfigured" : "create",
      modelDisposition: s.local.some((x) => x.name === m.name) ? "alreadyConfigured" : "create",
      warnings: [{ code: "thinkingNotConfigurable" }],
    };
  },
  "provider.add"(s, p) {
    needOllama();
    const added = [];
    for (const model of p?.models ?? []) {
      const m = ollamaModel(model.id);
      if (!m) throw fail(`Unknown model: ${model.id}`);
      if (!s.local.some((x) => x.name === m.name)) s.local.push(m);
      added.push(localEntries(s).find((e) => e.id === localId(m.name)));
    }
    return { models: added };
  },
  "mode.get": (s) => currentMode(s),
  async "mode.set"(s, p) {
    await slowly();
    if (refuse.mode?.includes(p.mode)) {
      // the answer's shape is ModeSetResult's (rpc.d.ts); the figures are made up
      return { status: "confirmation_required", modelChanged: false, modeApplied: false, confirmation: { targetModelDisplayName: modelState(s).modelId ?? "", currentTokens: s.usage?.used ?? 150000, targetLimit: 128000 } };
    }
    const previousMode = currentMode(s);
    if (previousMode !== p.mode) {
      const option = optionOf(s, "mode");
      if (option) option.currentValue = p.mode;
      else s.record.mode = p.mode;
      save(s);
      emit(s, { type: "session.mode_changed", data: { previousMode, newMode: p.mode } });
    }
    // "unchanged" with modeApplied: what the probe saw for a mode change (API notes 6, V8)
    return { status: "unchanged", modelChanged: false, modeApplied: true };
  },
  "agent.list": (s) => {
    const option = optionOf(s, "agent");
    return { agents: (option?.options ?? []).filter((o) => o.value).map((o) => agentInfo(option, o.value)) };
  },
  "agent.getCurrent": (s) => {
    const option = optionOf(s, "agent");
    return { agent: agentInfo(option, option?.currentValue) };
  },
  async "agent.select"(s, p) {
    const option = optionOf(s, "agent");
    if (!option?.options?.some((o) => o.value === p.name && o.value)) throw fail(`Agent "${p.name}" not found`); // wording is a guess
    await slowly();
    if (refuse.agent?.includes(p.name)) throw fail(`Agent "${p.name}" cannot be selected now`); // a guess: no run refused one
    setAgent(s, option, p.name);
    return { agent: agentInfo(option, p.name) };
  },
  async "agent.deselect"(s) {
    const option = optionOf(s, "agent");
    await slowly();
    if (option) setAgent(s, option, "");
    return null;
  },
  "permissions.getMode": (s) => ({ mode: permissionMode(s) }),
  // assisted approval as the Permissions select of the scenario offers it ("auto"); without the select it is there
  "permissions.getCapabilities": (s) => {
    const option = optionOf(s, "allow_all");
    return { assistedApproval: option ? option.options.some((o) => o.value === "auto") : true, bypassPermissions: true };
  },
  async "permissions.setMode"(s, p) {
    const option = optionOf(s, "allow_all");
    const value = Object.keys(PERMISSION_MODES).find((k) => PERMISSION_MODES[k] === p.mode);
    await slowly();
    if (option && refuse.allow_all?.includes(value)) return { success: false, mode: permissionMode(s) }; // a guess
    const previousMode = permissionMode(s);
    if (option && value) option.currentValue = value;
    else s.record.permissionMode = p.mode;
    save(s);
    if (previousMode !== p.mode) emit(s, { type: "session.permissions_changed", data: { previousMode, mode: p.mode } });
    return { success: true, mode: p.mode };
  },
  "permissions.handlePendingPermissionRequest"(s, p) {
    const open = s.perms.get(p.requestId);
    // every answer as it reached the runtime, a late one too (`settled`: it decided an open request), for tests and
    // the UI checks: the feedback of a reject is in its `result`
    (s.record.answers ??= []).push({ requestId: p.requestId ?? null, result: p.result ?? null, settled: Boolean(open) });
    save(s);
    if (!open) return { success: false }; // already settled (design section 5, [run])
    s.perms.delete(p.requestId);
    emit(s, { type: "permission.completed", data: { requestId: p.requestId, toolCallId: open.toolCallId, result: completedResult(p.result) }, ...(open.agentId ? { agentId: open.agentId } : {}) });
    open.resolve(p.result ?? null);
    return { success: true };
  },
  "permissions.pendingRequests": (s) => ({ items: [...s.perms].map(([requestId, p]) => ({ requestId, request: p.request })) }),
  "commands.list": (s, p) => ({
    commands: [...(p.includeBuiltins === false ? [] : [...BUILTIN_COMMANDS, ...scenarioCommands()]), ...(p.includeSkills === false ? [] : s.record.commands)],
  }),
  "commands.invoke"(s, p) {
    if (Object.hasOwn(commandResults, p.name)) {
      const result = commandResults[p.name];
      return typeof result === "function" ? result(p.input ?? "") : structuredClone(result);
    }
    if (p.name === "compact") {
      compact(s);
      return { kind: "text", text: "Compacted conversation history." };
    }
    if (p.name === "usage") return { kind: "text", text: "Scripted runtime: no usage to show." };
    if (s.record.commands.some((c) => c.name === p.name)) {
      const typed = `/${p.name}${p.input ? ` ${p.input}` : ""}`;
      return { kind: "agent-prompt", prompt: typed, displayPrompt: typed };
    }
    throw fail(`Unknown slash command: /${p.name}`); // design 4.3, [run]
  },
  "queue.clear"(s) {
    cutAdmissions(s);
    s.queue.length = 0; // prompts and deferred switches ([types] V24)
    s.steering.length = 0; // and the steering lane (a guess, see the header)
    emit(s, { type: "pending_messages.modified", data: {}, ephemeral: true });
    settleIdle(s);
    return null;
  },
  "queue.pendingItems": (s) => ({
    items: s.queue.map((j) => ({ id: j.queueId, ...(j.kind === "message" ? { messageId: j.messageId } : {}), kind: j.kind, displayText: j.content, agentMode: j.agentMode ?? "interactive" })),
    steeringMessages: s.steering.map((j) => j.content),
  }),
  "name.get": (s) => ({ name: s.record.name ?? null }),
  "name.set"(s, p) {
    const name = String(p.name ?? "");
    if (name.trim().length < 1 || name.length > 100) throw fail("Session name must be between 1 and 100 characters"); // wording is a guess
    s.record.name = name;
    save(s);
    emit(s, { type: "session.title_changed", data: { title: name }, ephemeral: true }); // [run]
    return null;
  },
  "history.compact"(s) {
    if (overLimit(s)) throw fail(LIMIT_TEXT);
    return compact(s);
  },
  "usage.getMetrics": (s) => ({ totalNanoAiu: nanoAiu(s), modelMetrics: {} }),
  "history.truncate"(s, p) {
    const i = s.events.findIndex((e) => e.id === p.eventId);
    if (i < 0) throw fail(`Event ${p.eventId} not found in session ${s.id}`); // as fork words it ([run] probe-raw.log)
    const eventsRemoved = s.events.length - i;
    s.events = s.events.slice(0, i);
    store.rewrite(s.id, s.events);
    // the live-only events go with the cut; the chain goes on from the last event kept (fixture history 92)
    s.view = s.events.filter((e) => !BOOKKEEPING.has(e.type));
    s.lastEventId = lastInChain(s.events);
    s.record.prompts = s.events.filter(isPrompt).length; // the next prompt is the one after the messages kept, as in a fork
    save(s);
    emit(s, { type: "session.snapshot_rewind", data: { upToEventId: p.eventId, eventsRemoved }, ephemeral: true });
    return { eventsRemoved };
  },
  "plan.readSqlTodos": (s) => {
    s.todoReads++;
    // a { todosRead } step goes on after this answer is on its way, so the app shows the rows before the next step
    const waiters = s.todoWaiters.splice(0);
    if (waiters.length) setImmediate(() => waiters.forEach((w) => w()));
    return { rows: s.record.todos };
  },
  // the load's events go out before the answer, as the runtime's do ([run], see `mcp` in the header)
  "mcp.list"(s) {
    loadMcp(s);
    return { servers: [...(s.mcp?.values() ?? [])].map(mcpSummary) };
  },
  // what is configured, without a load and without an event ([run]: `live.status` not_configured before the load)
  "mcp.listConfigured"(s) {
    if (!mcpOption) return { servers: [] };
    const live = (server) => (s.mcp ? { status: server.status, toolsLoaded: server.status === "connected", ...(server.status === "failed" && server.error ? { error: server.error } : {}) } : { status: "not_configured" });
    const servers = [...(s.mcp ?? mcpConfigured(s)).values()];
    return { servers: servers.map((server) => ({ name: server.name, enabled: true, ...(server.source ? { source: server.source } : {}), ...(server.displayName ? { displayName: server.displayName } : {}), live: live(server) })) };
  },
  "mcp.reload"(s) {
    if (!s.mcp) {
      loadMcp(s);
      return {};
    }
    const servers = [...s.mcp.values()];
    for (const server of servers) emit(s, { type: "session.mcp_server_status_changed", data: { serverName: server.name, status: "pending" }, ephemeral: true });
    for (const server of servers) {
      if (server.reload) Object.assign(server, { status: server.reload.status ?? server.status, error: server.reload.error ?? null });
      sendMcpStatus(s, server);
    }
    return {};
  },
  "metadata.contextInfo": (s) => {
    // null until a usage figure exists, as on a resumed session before its first turn (design 3.6)
    if (!s.usage) return { contextInfo: null };
    const { used, size } = s.usage;
    return {
      contextInfo: {
        modelName: modelState(s).modelId ?? "", systemTokens: 0, conversationTokens: used, toolDefinitionsTokens: 0, mcpToolsTokens: 0,
        totalTokens: used, promptTokenLimit: size, compactionThreshold: Math.round(size * 0.8), limit: size, bufferTokens: 0,
      },
    };
  },
  "metadata.isProcessing": (s) => ({ processing: Boolean(s.turn) }),
  "options.update"(s, p) {
    if (p.execution) {
      if (noLimits) throw wireError("Unhandled method session.options.update", -32601);
      if (Object.hasOwn(p.execution, "limits")) setLimit(s, p.execution.limits?.maxAiCredits ?? null);
    }
    if (p.mcp?.servers) s.mcpServers = p.mcp.servers;
    // the tier of the inference options, as at a create: getCurrent() reports it from now on, with no event ([run] CLI
    // 1.0.119, a session without a turn), and the startup change of a first turn carries it (a guess: needs a turn)
    if (p.inference && Object.hasOwn(p.inference, "contextTier")) s.record.model.contextTier = p.inference.contextTier ?? null;
    const { sessionId, ...patch } = p;
    recordStart(s, "update", patch);
    return { success: true };
  },
};

function permissionMode(s) {
  const value = optionOf(s, "allow_all")?.currentValue;
  return PERMISSION_MODES[value] ?? s.record.permissionMode ?? "manual";
}

/** Sets the agent option; the runtime stores subagent.selected or subagent.deselected, so it reaches events.jsonl,
 *  where the app's reply fallback reads the agent's tools. */
function setAgent(s, option, value) {
  option.currentValue = value;
  save(s);
  emit(s, agentEvent(option, value, agentTools[value]));
}

const QUOTA = {
  premium_interactions: {
    isUnlimitedEntitlement: false, entitlementRequests: 1500, usedRequests: 42, usageAllowedWithExhaustedQuota: false,
    remainingPercentage: 97.2, overage: 0, overageAllowedWithExhaustedQuota: false, resetDate: "2027-01-01T00:00:00.000Z",
  },
};

/** The stored session of an id: the one this process holds, else from the store. */
function recordOf(id) {
  const s = live.get(id);
  if (s) return { record: s.record, events: s.events };
  return store.load(id);
}
const exists = (id) => live.has(id) || Boolean(store.load(id));

/** The calls of the server, by their full method name. */
const serverCalls = {
  ping: (p) => ({ message: `pong: ${p?.message ?? ""}`, timestamp: now(), protocolVersion: PROTOCOL_VERSION }),
  // pid and childPid are the double's own, for tests of the process handling
  "status.get": () => ({ version: "scripted-runtime", protocolVersion: PROTOCOL_VERSION, pid: process.pid, childPid }),
  "auth.getStatus": () =>
    flag("--signed-out") ? { isAuthenticated: false, statusMessage: "Not signed in (scripted)" } : { isAuthenticated: true, authType: "user", login: "scripted" },
  "account.getQuota": () => ({ quotaSnapshots: QUOTA }),
  "models.list": () => ({ models: modelList() }),
  "session.create"(p, conn) {
    const options = p ?? {};
    const cwd = options.workingDirectory ?? process.cwd();
    let id = options.sessionId ?? baseIdOf(cwd);
    let starts = [];
    let oldName = null;
    if (uniqueIds && !process.env.SCRIPTED_SESSION_ID && !options.sessionId) {
      // the n-th session of the folder (counted for ever, not from the sessions left) is scripted-<folder>-n
      let n = nextCount(cwd);
      id = n === 1 ? baseIdOf(cwd) : `${baseIdOf(cwd)}-${n}`;
      while (exists(id)) id = `${baseIdOf(cwd)}-${(n = nextCount(cwd))}`;
    } else if (exists(id)) {
      // as the scripted agent's session/new: a new session in the folder's id, which keeps the starts of the old one;
      // a create that names an id that exists is not refused either, as on the real runtime ([run], see the header)
      const old = recordOf(id).record;
      starts = old.starts ?? [];
      oldName = old.name ?? null;
      stopPlayers(live.get(id) ?? { players: new Set(), waiters: [] });
      live.delete(id);
      store.remove(id);
    }
    const record = { ...newRecord(id, cwd, options), starts };
    // the name stays, and with it the session is stored at its disconnect ([run], on a stored session that was named
    // at its create; on one named by name.set this was not run)
    if (options.sessionId && !record.name && oldName) Object.assign(record, { name: oldName, storeAtDetach: true });
    const s = hold(record, [], conn, options);
    recordStart(s, "create", options);
    const model = modelState(s);
    emit(s, {
      type: "session.start",
      data: { sessionId: id, version: 1, producer: "scripted-runtime", startTime: s.record.startTime, ...(model.modelId ? { selectedModel: model.modelId } : {}), contextTier: s.record.model.contextTier ?? null, context: { cwd }, alreadyInUse: false, ...limitsOf(s.record) },
    });
    emit(s, { type: "session.tool_baseline", data: {} }); // bookkeeping, a guess
    for (const u of early) {
      sideEffects(s, u);
      emitAll(s, s.converter.convert(u));
    }
    return { sessionId: id };
  },
  async "session.resume"(p, conn) {
    const { sessionId: id, ...options } = p ?? {};
    const stored = recordOf(id);
    // no events stored: a session that never was, and one without a turn (its folder kept or not) [run]
    if (!stored || !isStored(stored.record)) throw notStored(id);
    const detaches = conn.detaches.get(id) ?? 0;
    if (load.delay) await sleep(load.delay);
    if ((conn.detaches.get(id) ?? 0) !== detaches) throw wireError("session.resume was cancelled", -32800); // [run], see the header
    if (load.error) throw fail(String(load.error));
    // [run] spec2.log D, spec6.log G: the tier of the options is set; a resume without one keeps the session's tier,
    // where "default" is reported as no tier (getCurrent() then has no contextTier key)
    if (options.inference?.contextTier !== undefined) stored.record.model.contextTier = options.inference.contextTier ?? null;
    else if (stored.record.model.contextTier === "default") stored.record.model.contextTier = null;
    const s = hold(stored.record, stored.events, conn, options);
    recordStart(s, "resume", options);
    let model = modelState(s);
    if (ollama?.resumeDeselects && isLocalId(model.modelId)) {
      // the runtime has no such model after a resume: the session is left on none (design section 3, Resume)
      const previousModel = model.modelId;
      const option = optionOf(s, "model");
      if (option) option.currentValue = "";
      delete s.record.model.modelId;
      save(s);
      model = modelState(s);
      emit(s, { type: "session.model_deselected", data: { previousModel, reason: "provider_withdrawn" } });
    }
    emit(s, {
      type: "session.resume",
      data: { eventCount: s.events.length, resumeTime: now(), ...(model.modelId ? { selectedModel: model.modelId } : {}), ...(s.record.model.contextTier ? { contextTier: s.record.model.contextTier } : {}), ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}), alreadyInUse: false, sessionWasActive: false, context: { cwd: s.record.cwd }, ...limitsOf(s.record) },
    });
    return { sessionId: id };
  },
  "session.delete"(p) {
    if (!exists(p.sessionId)) return { success: false, error: `Session not found: ${p.sessionId}` };
    const s = live.get(p.sessionId);
    if (s) {
      stopPlayers(s);
      cutAdmissions(s);
      live.delete(s.id);
    }
    store.remove(p.sessionId); // Copilot removes the session's folder (design 7, [run])
    return { success: true };
  },
  "sessions.list"(p) {
    const ids = new Set([...store.ids(), ...live.keys()]);
    // a session without stored events is not listed, also while it is open [run]
    const entries = [...ids].map((id) => recordOf(id)).filter((r) => r && isStored(r.record)).map(({ record, events }) => sessionEntry(record, events));
    const cwd = p?.filter?.cwd;
    return { sessions: entries.filter((e) => !cwd || e.context.cwd === cwd).sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime)) };
  },
  // client.listSessions() (session.list) answers the same list; the SDK drops the name from it
  "session.list": (p) => serverCalls["sessions.list"](p),
  "sessions.fork"(p) {
    const source = recordOf(p.sessionId);
    if (!source) throw notFound(p.sessionId);
    if (!isStored(source.record)) throw noJournal(p.sessionId); // a guess: what readPersistedEvents answers
    let events = source.events;
    if (p.toEventId) {
      const i = events.findIndex((e) => e.id === p.toEventId);
      if (i < 0) throw fail(`Event ${p.toEventId} not found in session ${p.sessionId}`); // [run] probe-raw.log
      events = events.slice(0, i); // before the named event; ids are kept (V12)
    }
    const id = randomUUID();
    const record = { ...structuredClone(source.record), sessionId: id, name: p.name ?? null, startTime: now(), starts: [], prompts: events.filter(isPrompt).length, stored: true, storeAtDetach: false };
    const copied = structuredClone(events);
    store.copy(p.sessionId, id);
    store.rewrite(id, copied);
    store.put(record, copied, { saved: null });
    // the source keeps a note of the fork (fixture history 91; the words when no name is given are a guess)
    const note = { type: "session.info", data: { infoType: "fork", message: `Forked this session into "${p.name ?? id}" (${id})${p.toEventId ? ` before event ${p.toEventId}` : ""}.` } };
    const s = live.get(p.sessionId);
    if (s) emit(s, note);
    else {
      const event = { ...note, id: randomUUID(), timestamp: now(), parentId: lastInChain(source.events) };
      source.events.push(event);
      store.append(p.sessionId, event);
    }
    return { sessionId: id, ...(p.name ? { name: p.name } : {}) };
  },
  "sessions.readPersistedEvents"(p) {
    const stored = recordOf(p.sessionId);
    // the same words for a session without a turn, a deleted one and an id the runtime never had [run]
    if (!stored || !isStored(stored.record)) throw noJournal(p.sessionId);
    const max = Math.min(1000, Math.max(1, p.max ?? 200));
    const all = stored.events;
    // the cursor is an index into the stored events (its format is the runtime's own; a guess); a backward read
    // goes from the end, each page in the file's order
    if (p.direction === "backward") {
      const end = p.cursor != null ? Number(p.cursor) : all.length;
      const start = Math.max(0, end - max);
      return { events: all.slice(start, end), cursor: String(start), hasMore: start > 0, cursorStatus: "ok" };
    }
    const start = p.cursor != null ? Number(p.cursor) : 0;
    const end = Math.min(all.length, start + max);
    return { events: all.slice(start, end), cursor: String(end), hasMore: end < all.length, cursorStatus: "ok" };
  },
  "hooks.discover"(p) {
    if (!discoverHooks) throw wireError("Unhandled method hooks.discover", -32601);
    return discoverHooks(p);
  },
  "sessions.checkInUse"(p, conn) {
    // only other connections' sessions count: the holder's own call returns none (API notes 6, V16)
    return { inUse: (p.sessionIds ?? []).filter((id) => live.get(id)?.conn && live.get(id).conn !== conn) };
  },
  "runtime.shutdown"() {
    if (flag("--ignore-sigterm")) return null; // a stuck runtime: only SIGKILL ends it
    setImmediate(() => {
      process.stderr.write("scripted runtime: shutdown\n");
      process.exit(0);
    });
    return null;
  },
};

async function call(method, params, conn) {
  if (method === "connect") {
    const token = process.env.COPILOT_CONNECTION_TOKEN;
    // the real runtime's refusal of a wrong token was never seen; the code and wording are a guess
    if (token && params?.token !== token) throw wireError("Invalid connection token", -32001);
    conn.connected = true;
    return { protocolVersion: PROTOCOL_VERSION };
  }
  if (!conn.connected) throw wireError("Not connected: send connect first", -32001); // a guess
  if (serverCalls[method]) return serverCalls[method](params ?? {}, conn);
  if (method.startsWith("session.")) {
    const name = method.slice("session.".length);
    if (sessionCalls[name]) {
      const s = live.get(params?.sessionId);
      if (!s || s.detachedBy.has(conn)) throw notLoaded(params?.sessionId);
      return sessionCalls[name](s, params ?? {}, conn);
    }
  }
  throw wireError(`Unhandled method ${method}`, -32601);
}

// ---- the process -----------------------------------------------------------------------------------------------

let connections = 0;
let idleTimer = null;
function idleWatch() {
  clearTimeout(idleTimer);
  idleTimer = null;
  if (connections > 0 || !(IDLE_EXIT_MS > 0)) return;
  idleTimer = setTimeout(() => {
    process.stderr.write(`scripted runtime: no connection for ${IDLE_EXIT_MS} ms, exiting\n`);
    process.exit(0);
  }, IDLE_EXIT_MS);
}

// a parent that holds this process's stdin as a pipe (createCopilotRuntime's spawn does) is gone when the pipe ends
// (Node makes a pipe's stdin a net.Socket; fstat's isFIFO() is false for a Windows pipe, and an ignored stdin is a
// device that ends at once)
if (process.stdin instanceof net.Socket && !process.stdin.isTTY) {
  process.stdin.on("data", () => {});
  process.stdin.on("end", () => {
    process.stderr.write("scripted runtime: stdin ended, exiting\n");
    process.exit(0);
  });
}

const server = net.createServer((socket) => {
  connections++;
  idleWatch();
  const conn = {
    connected: false,
    detaches: new Map(), // session id -> how many detaches of it this connection sent (a resume under way is cancelled)
    send: (msg) => {
      if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n");
    },
    // the runtime's own requests to the client (userInput.request): id -> { resolve, reject }
    pending: new Map(),
    nextId: 0,
    /** A request to the client; its answer's result, or an Error with the client's message. */
    request(method, params) {
      if (socket.destroyed) return Promise.reject(new Error("Connection closed"));
      const id = `runtime-${++conn.nextId}`;
      return new Promise((resolve, reject) => {
        conn.pending.set(id, { resolve, reject });
        conn.send({ jsonrpc: "2.0", id, method, params });
      });
    },
  };
  socket.on("error", () => {}); // a client that went away
  socket.on("close", () => {
    connections--;
    idleWatch();
    for (const s of live.values()) if (s.conn === conn) s.conn = null;
    for (const { reject } of conn.pending.values()) reject(new Error("Connection closed"));
    conn.pending.clear();
  });
  createInterface({ input: socket }).on("error", () => {}).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    logRead(msg);
    if (!msg.method && msg.id != null && conn.pending.has(msg.id)) {
      // the client's answer to a request of the runtime
      const { resolve, reject } = conn.pending.get(msg.id);
      conn.pending.delete(msg.id);
      if (msg.error) reject(Object.assign(new Error(msg.error.message ?? "error"), { code: msg.error.code }));
      else resolve(msg.result ?? null);
      return;
    }
    if (msg.id == null || !msg.method) return;
    Promise.resolve()
      .then(() => call(msg.method, msg.params, conn))
      .then(
        (result) => conn.send({ id: msg.id, result: result ?? null }),
        (e) => {
          // worded as the JSON-RPC layer of the runtime words a failed call (vscode-jsonrpc; [run] spec2, spec4)
          const error = e?.wire ? { code: e.code, message: e.message } : { code: -32603, message: `Request ${msg.method} failed with message: ${e?.message ?? e}` };
          conn.send({ id: msg.id, error });
        },
      );
  });
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`CLI server listening on port ${server.address().port}\n`);
  idleWatch();
});
