// The SDK backend: sessions of @microsoft/copilot-sdk on one Copilot runtime per command (copilot-runtime.mjs),
// behind the backend interface of docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md (section 2). The rules
// live in the pure modules this file calls: the translator (sdk-events.mjs), the turn rules (sdk-turns.mjs, whose
// header is the rule book for the send chain and the cancel gate), the permission decisions (sdk-permissions.mjs)
// and the call shapes (sdk-options.mjs), the config options and model switches (sdk-config.mjs). No Electron here:
// node --test drives it against the scripted runtime.
//
// Built so far: create, open with the replay, prompt, cancel, permissions, close and exit, the list (tasks 3.7 to
// 3.11, 3.16, 3.17), the config options and their sets (3.12, 3.13), the context tier (3.20, 4.2), the session prompt
// (3.18), the name (3.14), the title and the to-do rows after a replay and on the `todos` signal (3.4, 3.6), the slash
// commands and their list (3.9a, sdk-commands.mjs), the keeper's compaction (3.15), the mid-turn send (3.30), the
// session's MCP servers and their reload (4.7, design 3.7, sdk-mcp.mjs: an opened session starts none until its first
// prompt), and behind the owner's Settings option a message typed during a turn sent to Copilot's own queue
// (steering, 4.7). Every model switch waits until the session's model catalog is resolved (#catalogReady, design
// 4.5), and the switches of a session go one at a time, each made from the state the one before it left (#switch).
// History (3.22 to 3.25, design section 7): the backend's countFrom and fork and the handle's truncate cut where
// history-cut.mjs says, on the stored events read with readPersistedEvents; delete is the runtime's deleteSession.
// A truncate leaves the session open (4.3): the window cuts its view in place.
// A session before its first turn (design 4.6): Copilot stores nothing of it, so its close deletes it and an open of
// it in the same run creates it again with the same id (recreate), once Copilot has said it stores nothing of it.
// Questions from the agent (4.4, design 5.1, sdk-questions.mjs) and plan-mode exit requests (4.5, design 5.2,
// sdk-plan-exit.mjs): the SDK's handler, a card for main, the answer back; a Stop, the close and the runtime's end
// answer an open one as cancelled. Both go through one machinery (ASKS, #ask).
// A model switch Copilot asks to confirm (4.1, design 4.5): the question goes to the window as a dialog, its answer
// (compact, long context, cancel) back through the handle's switches (confirmModelSwitch).
// The credit limit (design 2026-12-21-credit-limit, sdk-limits.mjs): the handle tracks it (`creditLimit`), sets it
// (setCreditLimit) and says when the session is over it (`limitReached`: a turn's session.info, a refused compaction).
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { isNotFoundExit, startFailureText } from "../copilot-command.mjs";
import { normalizeTier } from "../context-tier.mjs";
import { writePromptDir } from "../session-prompts.mjs";
import { completeSnapshot, cutAt } from "./history-cut.mjs";
import {
  buildConfigOptions,
  confirmationOf,
  currentModelId,
  decisionCall,
  DECISIONS,
  observe,
  observeCurrent,
  observeResult,
  outcomeOf,
  overflowText,
  pendingAfter,
  pendingSeen,
  setCall,
  tierCall,
  tierEvent,
  tokensText,
} from "./sdk-config.mjs";
import { isLimitError, limitPatch, observeLimit } from "./sdk-limits.mjs";
import { compactedText, invokeOutcome, isBuiltin, offeredCommands, refusedText } from "./sdk-commands.mjs";
import { commandsUpdate, createTranslator, planUpdate } from "./sdk-events.mjs";
import { discoverLocalModels, holdText, isLocalModelId, LOCAL_RETRY_MS, localName } from "./sdk-local.mjs";
import { createMcpServers } from "./sdk-mcp.mjs";
import { cutName, isLostConnection, isUnknownMethod, sendOptions, sessionEntries, sessionOptions } from "./sdk-options.mjs";
import { decide, earlyRefusalText, RELAY_SERVER, resultFor } from "./sdk-permissions.mjs";
import { CANCELLED as PLAN_KEPT, decisionFor, planExitCard } from "./sdk-plan-exit.mjs";
import { answerFor, askToolCall, CANCELLED, questionCard } from "./sdk-questions.mjs";
import { createTurns } from "./sdk-turns.mjs";

export const LOGIN_HINT = "Run `copilot login` in a terminal, then try again.";

/** The runtime said it is not signed in (copilot-runtime.mjs acquire), or Copilot's own instruction to run
 *  `copilot login` (an exact phrase, not a guess from words). */
export const needsLogin = (err) => err?.needsLogin === true || /\bcopilot login\b/i.test(String(err?.message ?? err));

export const IN_USE_TEXT = "This session is also open in another Copilot. Changes made there are not shown here.";
const CLOSED_TEXT = "The session was closed.";
// Copilot compacts the conversation for a model switch (confirmModelSwitch "compact"), also after a Stop ended the
// wait for it: a cut, a switch and a command are refused until it answers (a prompt waits in the send chain)
const COMPACTING_TEXT = "Wait until Copilot finishes compacting the conversation.";

/** The line for a message sent to Copilot's own queue during a turn (steering, design 4.2) that ended "cancelled"
 *  before Copilot took it: the Stop's queue.clear() settled it while it waited (or cut its send off). Hedged: that the
 *  clear takes a steering message out of Copilot's queue is the types' word ("all pending queued items"), not a run
 *  (backlog 2026-12-04-sdk-native-queue-deferred.md, A1). */
export function unreadText(prompt) {
  const flat = String(prompt ?? "").replace(/\s+/g, " ").trim();
  const shown = flat.length > 80 ? `${flat.slice(0, 79).trimEnd()}…` : flat;
  return `Copilot may not have read your message "${shown}": it was still waiting when the turn was stopped.`;
}

/** At most `ms`, then go on: the timer does not keep the process alive. Resolves whether `promise` settled in time. */
function atMost(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(() => true, () => true),
    new Promise((r) => {
      timer = setTimeout(() => r(false), ms);
      // not unref()ed: a Stop that waits for its bound must keep the process (and a test run) alive until it ends
    }),
  ]).finally(() => clearTimeout(timer));
}

/** `promise`, or `text` as an error at `deadline` (ms since the epoch; none: no bound). A value that comes after the
 *  deadline goes to `late` (a lease to give back, a session to disconnect). */
function bounded(promise, deadline, text, late = () => {}) {
  if (deadline == null) return promise;
  let timer;
  let expired = false;
  const out = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error(text));
    }, Math.max(0, deadline - Date.now()));
  });
  promise.then((v) => expired && late(v), () => {});
  return Promise.race([promise, out]).finally(() => clearTimeout(timer));
}

/** The words of a runtime end, for the prompts it cut off. */
const endText = ({ code, signal } = {}) => `Copilot stopped${signal ? ` (${signal})` : code != null ? ` (exit code ${code})` : ""}.`;

/** `fn` run one at a time: a call while it runs asks for one more run after it, and gets the end of that run (a
 *  burst of calls costs two runs at most). Never rejects: `fn` keeps its own failures. */
function coalesced(fn) {
  let running = null;
  let again = false;
  return () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await fn();
        } while (again);
      } catch (e) {
        console.warn(`[sdk] ${e?.stack ?? e}`);
      } finally {
        running = null;
      }
    })();
    return running;
  };
}

const CONFIRMATION = "Copilot asks for a confirmation that this window cannot show yet.";
/** Why a switch was not applied, from its answer (a confirmation the window cannot show, Copilot's own words). */
const notAppliedReason = (r) =>
  (typeof r?.message === "string" && r.message) || (r?.status === "confirmation_required" || r?.confirmation ? CONFIRMATION : null) || (typeof r?.warning === "string" && r.warning) || String(r?.status ?? "Copilot kept the setting.");

const TIER_WORDS = { default: "default context window", long_context: "long context window" };

/** A switch's parameters in words, for a notice: "gpt-6 (high, long_context)". */
const switchText = (p = {}) => `${p.modelId ?? "?"}${[p.reasoningEffort, p.contextTier].some(Boolean) ? ` (${[p.reasoningEffort, p.contextTier].filter(Boolean).join(", ")})` : ""}`;

/** How many `user_input.requested` and `exit_plan_mode.requested` events a handle keeps for a request that has not
 *  come yet. */
const ASKED_MAX = 32;

/**
 * What the agent asks the user besides permissions, by kind (design 5.1, 5.2): the handle's events for a card and its
 * end, the pure module's card and answer, the answer a cancel sends, the id prefix of a request without an id of its
 * own, and the runtime's events of the request.
 */
const ASKS = {
  question: { shown: "question", done: "questionDone", card: questionCard, answer: answerFor, cancelled: CANCELLED, prefix: "question", requested: "user_input.requested" },
  planExit: { shown: "planExit", done: "planExitDone", card: planExitCard, answer: decisionFor, cancelled: PLAN_KEPT, prefix: "plan-exit", requested: "exit_plan_mode.requested" },
};
// the kind of an event of the translator's `question` and `planExit` signals
const ASK_EVENTS = { "user_input.requested": "question", "user_input.completed": "question", "exit_plan_mode.requested": "planExit", "exit_plan_mode.completed": "planExit" };

/**
 * One open session. Emits `update`, `permission` ({ reqId, toolCall, options, relay }), `question` ({ reqId,
 * question, choices, allowFreeform, toolCall }: a question of the agent, design 5.1), `questionDone` ({ reqId,
 * reason }: a question shown is no longer asked, "cancelled" by a Stop or "ended" by Copilot), `planExit` ({ reqId,
 * summary, planContent, actions, recommendedAction, toolCall }: a plan-mode exit request, design 5.2), `planExitDone`
 * ({ reqId, reason }: as questionDone), `notice` ({ text }),
 * `tier` ({ tier }: Copilot changed the context tier by itself, design 4.5), `busy` ({ busy }: `busy` changed, a turn
 * the app did not start began or ended, design 3.5), `agents` ({ agentId, toolCallId, status } for a live sub-agent
 * change, { status: "idle" } when session.idle cleared the remaining agents, design 3.5),
 * `local` ({ modelId }: the session's model became a local Ollama one. Null only for the owner's choice of a
 * non-local model in the Model select, never for a move the runtime made by itself or a switch
 * of the effort or the tier, design 2026-12-05-ollama-local-models, 5.2), `hold`
 * ({ held, modelId, name }: the turns wait for the session's local model, or no longer; #holdOn) and `exit`
 * ({ code, signal, stderr }: only for an end the app did not ask for), nothing before start().
 *
 * The config options (design section 6) are built by sdk-config.mjs from what the handle read and saw: the RPCs
 * (`#readConfig`), the root session events (`observe`) and the model switches still queued (`pending`). They are read
 * again on the translator's `config` signal and after every set; the window gets a `config_option_update` only when
 * the array (or the live tier, which main's Context select shows) changed since it last got one.
 *
 * Whether Copilot stores the session (design 4.6, `#stored`): one opened with a replay or created with a name is
 * stored; a new one from its first turn on (its first root user.message, or a send() the runtime took, which brings
 * it). Until then it is turnless: its close deletes it, and the backend creates it again with the same id when it is
 * opened in the same run, with what the handle carries (`#carry`: the name and the selects the app set, the credit
 * limit). A send() that went out and was not answered (Stop gave up on it, or it failed) makes it "maybe stored"
 * (`#maybeStored`): the runtime may have taken the message before the answer was lost, so the close neither deletes it
 * nor remembers it, and its next open is a resume.
 */
class SdkSession extends EventEmitter {
  #shared;
  #lease;
  #session = null;
  #offExit;
  #promptDir;
  #relayOn;
  #translator = createTranslator();
  #turns;
  #busy = false;
  // the sub-agents that run (agentId): live `subagent.started`, until its `subagent.completed` or `subagent.failed`.
  // A root `session.idle` comes only when nothing runs in the background (design 3.5): it clears one that lost its end
  #agents = new Set();
  #held = []; // before start(), and while an open replays: { event }, { notice } or { ask: reqId }, in order
  #holding = true;
  #started = null;
  #replay = false; // start() replays the stored history (an opened session)
  #perms = new Map(); // requestId -> what decide() said, for the cards shown and not answered
  #refused = new Set(); // requestId of the permission requests _permissionRequest refused before the open answered
  // reqId -> { kind, card, resolve, shown }: the questions of the agent (design 5.1) and the plan-mode exit requests
  // (5.2) not answered; `kind` is a key of ASKS
  #asks = new Map();
  #asked = new Map(); // requestId -> { toolCallId, agentId } of a user_input or exit_plan_mode .requested whose request has not come
  #stopping = null; // a Stop's gate before its abort went out: the cancel answers of the asks it took, sent after the abort
  #chain = Promise.resolve(); // the send chain: one send() at a time
  #underWay = null; // the promise of the send() under way, or of a mid-turn send's interrupt (#interrupt)
  #giveUp = null; // ends the link of the send() (or interrupt) under way unanswered (Stop's bounded wait passed, or close)
  #gate = null; // a cancel under way: the chain waits for it before each send
  #gone = false;
  #ownCommands = new Set(); // the names of the last command list's skills and clients' commands (#showCommands)
  // what the config options are built from (buildConfigOptions): the RPC answers, what the root events said
  // (`tracked`, by observe) and the switches still queued (`pending`: { params, count }, by pendingAfter/pendingSeen)
  #cfg = {
    tracked: { modelId: null, liveTier: null, mode: null },
    current: null,
    models: null,
    mode: null,
    agents: [],
    agent: null,
    agentRead: false, // the last agent.getCurrent() answered (currentAgent)
    permissionMode: null,
    permissionCapabilities: null,
    pending: null,
    localModels: [], // the entries provider.add answered for the session's local models (#discoverLocal)
  };
  #localAsked = false; // the discovery chain of local models went out: once per handle, a create or a resume
  #localModel = null; // the local model id the last "local" event named (#trackLocal), else main's pin: the session's pin
  #pinning = null; // a check of the pin under way (#checkPin): turns wait for it
  #holdChanged = null; // { promise, resolve }: what the turns held for the pin wait on (#heldWait); a change wakes them
  #holdWaiting = 0; // how many turns wait on the hold: the retry runs while any does
  #retry = null; // the timer of the next look for the pinned model while held (#armRetry)
  #leaveQueued = false; // the switches queued (`pending`) hold the owner's choice of a non-local model (#switch)
  #configReady = false; // start() built the first options (its answer carries them): later changes are told
  #selected = null; // the AgentInfo of the last agent.select's answer (currentAgent); null after a deselect
  #shown = null; // the options and the live tier the window was last given, as JSON
  #resending = false; // the switch still pending at an idle is being sent again
  #catalog = null; // the resolve of the session's model catalog (#catalogReady): shared while it runs, kept once done
  #switches = Promise.resolve(); // the last model switch asked for (#switch): the next one goes out after it
  #tierAsked = null; // { tier } of a live tier switch (setContextTier) until main's store is right again (#switchTier)
  // a model switch Copilot asks to confirm (task 4.1): the question the window was given, until it is answered or
  // replaced ({ id, modelId, name, currentTokens, targetLimit, longContextLimit })
  #confirm = null;
  #compacting = null; // the switch of a "compact" answer until Copilot answers it: the send chain and a cut wait for it
  #compactWait = null; // { stop } of the confirmModelSwitch call that waits for that compaction: a Stop ends its wait
  #switchCompacted = null; // { before, after } tokens of the last root compaction for a model switch
  #tierOf; // (sessionId) => the session's effective tier as main stores it, when main gave one
  #knownTier; // the effective tier as this handle last learned it: the create or resume option, a set, a `tier` event
  #refresh = coalesced(async () => {
    await this.#readConfig();
    this.#build();
  });
  #planShown = "[]"; // the entries of the last `plan` update, as JSON: an unchanged list is not shown again
  // the to-do rows on the `todos` signal (design 3.4): read, and shown when they changed
  #readTodos = coalesced(async () => {
    const session = this.#session;
    if (!session || this.#gone) return;
    let read;
    try {
      read = await session.rpc.plan.readSqlTodos();
    } catch (e) {
      if (this.#gone) return;
      this.#lostIf(e);
      throw e;
    }
    this.#showPlan(read?.rows);
  });
  #commandsShown = "[]"; // the list of the last available_commands_update, as JSON: an unchanged list is not sent again
  // the slash commands on the `commands` signal (design 3.4): read, and sent when they changed
  #readCommands = coalesced(async () => this.#showCommands(await this.#listCommands()));
  #mcp; // the session's MCP servers (sdk-mcp.mjs): the relay's own server is marked when the session has the relay
  #mcpListed = false; // mcp.list() was asked for: a listConfigured() is no longer sent (the list says more)
  // mcp.list() (design 3.7): the runtime loads a session's MCP servers lazily, at its first send or at this call, which
  // answers once the load is done (14 s when the relay's port refuses); the load's events come before the answer.
  // Asked for once a new session's start() played what was held, when the runtime starts the servers of an opened one
  // (its first MCP event or root user.message: a prompt, a turn from elsewhere), and after a reload; nothing waits for it
  #readMcp = coalesced(async () => {
    this.#mcpListed = true;
    const session = this.#session;
    if (!session || this.#gone) return;
    let answer;
    try {
      answer = await session.rpc.mcp.list();
    } catch (e) {
      if (this.#gone) return;
      this.#lostIf(e);
      throw e;
    }
    this.#showMcp(this.#mcp.list(answer));
  });
  // mcp.listConfigured() (design 3.7): an opened session's servers without starting one (the owner may only read the
  // session), each `not_started` until its first prompt; read after the replay and the held events, unless the list
  // was asked for meanwhile. Its answer is dropped once the list was asked for: it answers at once also during a load
  // [run], so it may come after the list's answer and would make every server `not_started` again. Nothing waits for it
  #peekMcp = async () => {
    const session = this.#session;
    if (!session || this.#gone || this.#mcpListed) return;
    let answer;
    try {
      answer = await session.rpc.mcp.listConfigured();
    } catch (e) {
      if (this.#gone) return;
      this.#lostIf(e);
      console.warn(`[sdk] mcp.listConfigured: ${e?.message ?? e}`);
      return;
    }
    if (this.#gone || this.#mcpListed) return;
    this.#showMcp(this.#mcp.configured(answer));
  };
  #stops = 0; // how many times cancel() ran: a command whose invoke a Stop overtook sends no prompt after it
  #waits = new Set(); // the rejects of the calls that wait outside the send chain (#untilEnd): the end rejects them
  #stored; // Copilot stores this session (see the class comment); false: turnless
  #maybeStored = false; // a send() went out and was not answered: Copilot may store the session (class comment)
  #turned; // a root user.message or an answered send() was seen, or the session was resumed (hadTurn)
  // what a recreate sets again (design 4.6): the name rename() set, the selects setConfigOption() set, by option id
  // in the order of their last change (a model before its effort, an agent after a model the user chose before it),
  // and the credit limit as it was last tracked
  #carry = { name: null, sets: new Map(), limit: null };
  #recreated; // created again from a turnless close: start() sets what was carried first
  #limit = null; // the session's credit limit (sdk-limits.mjs), null: none known
  #limitTold = 0; // counts the `limitReached` words: the credits of an older one are not told

  constructor(shared, lease, { cwd, promptDir, relayOn, replay, stored = false, carry = null, tier = null, tierOf = null, localPin = null }) {
    super();
    this.#knownTier = normalizeTier(tier);
    this.#tierOf = typeof tierOf === "function" ? tierOf : null;
    this.#shared = shared;
    this.#lease = lease;
    this.#promptDir = promptDir;
    this.#relayOn = relayOn;
    this.#mcp = createMcpServers({ own: relayOn ? RELAY_SERVER : null });
    this.#replay = replay;
    this.#stored = Boolean(replay || stored);
    this.#turned = Boolean(replay);
    this.#recreated = Boolean(carry);
    if (carry) this.#carry = { name: carry.name ?? null, sets: new Map(carry.sets ?? []), limit: carry.limit ?? null };
    this.cwd = cwd;
    this.sessionId = null;
    this.configOptions = []; // Copilot's own options, as the window reads them (sdk-config.mjs); main adds the Context select
    this.localModels = []; // { id, name, contextWindow } of the session's local models, once the chain ended (#discoverLocal)
    this.localHold = null; // { modelId, name }: no turn goes until the pinned local model is back or the owner picks another (#holdOn)
    if (isLocalModelId(localPin)) this.#localModel = localPin;
    this.#turns = createTurns({
      onNotice: (text) => this.#emit("notice", { text }),
      onBusy: (busy) => {
        this.#busy = busy;
        this.#emit("busy", { busy }); // main's keeper and context meter follow a turn the app did not start
      },
    });
    this.#offExit = lease.onExit((end) => this.#ended(end));
  }

  /** Internal to the backend: the client of the handle's lease (its runtime's connection), for heldElsewhere. */
  get _client() {
    return this.#lease.client;
  }

  /** Internal to the backend: the SDK session, once create or resume answered. */
  _attach(session) {
    this.#session = session;
    this.sessionId = session.sessionId;
  }

  /** Internal to the backend: the SDK's onEvent of this session. */
  _event(event) {
    if (this.#gone) return;
    // Copilot stores a session from its first turn on (design 4.6): the turn's root user.message, also of a turn the
    // app did not start
    if (event?.type === "user.message" && !event.agentId) this.#stored = this.#turned = true;
    // the SDK called _permissionRequest just before, in the same dispatch: refused, it gets a notice, not a card
    if (!this.#session && event?.type === "permission.requested" && !event.data?.resolvedByHook) this.#refused.add(event.data?.requestId);
    if (this.#holding) this.#held.push({ event });
    else this.#live(event);
  }

  /** Internal to the backend: a line held for start() (the in-use notice). */
  _notice(text) {
    this.#held.push({ notice: text });
  }

  /** Internal to the backend: the SDK's permission handler of this session. A request before the create, resume or
   *  recreate answered is refused: nobody can answer it then, and Copilot answers the open only after it
   *  (docs/superpowers/specs/2026-12-07-early-permission-requests-design.md). Every other one is answered by RPC
   *  from its event (design 5). */
  _permissionRequest() {
    return this.#session ? { kind: "no-result" } : { kind: "reject" };
  }

  /** Internal to the backend: the SDK's user-input handler of this session (design 5.1): #ask's question. */
  _userInput(request) {
    return this.#ask("question", request);
  }

  /** Internal to the backend: the SDK's exit-plan-mode handler of this session (design 5.2): #ask's plan exit. */
  _exitPlanMode(request) {
    return this.#ask("planExit", request);
  }

  /**
   * A handler of what the agent asks (`kind`, a key of ASKS). Resolves the SDK's answer: the one answerQuestion() or
   * answerPlanExit() takes, or the kind's cancel answer when a Stop, the close, the runtime's end or Copilot's own
   * end of the request comes first. The card is the kind's event, held like an event until start() has run; its id
   * is the request's `requestId` (a new one when the request has none or it is in use). A request that comes while a
   * Stop is under way gets no card and is answered as cancelled with the Stop's abort (at once after it, and after
   * the end).
   */
  #ask(kind, request) {
    const { card: cardOf, cancelled, prefix } = ASKS[kind];
    if (this.#gone) return Promise.resolve({ ...cancelled });
    if (this.#gate) return this.#stopping ? new Promise((resolve) => this.#stopping.push(() => resolve({ ...cancelled }))) : Promise.resolve({ ...cancelled });
    const asked = typeof request?.requestId === "string" && request.requestId ? request.requestId : null;
    const reqId = asked && !this.#asks.has(asked) ? asked : `${prefix}-${randomUUID()}`;
    // the tool call and owner, when the request's event came first (the request names neither)
    const seen = asked ? this.#asked.get(asked) : null;
    if (asked) this.#asked.delete(asked);
    const card = cardOf(request, { reqId, toolCallId: seen?.toolCallId, owner: seen?.agentId });
    return new Promise((resolve) => {
      const open = { kind, card, resolve, shown: false };
      // before the card goes out: main may answer it while it is emitted (the keeper's refusal)
      this.#asks.set(reqId, open);
      if (this.#holding) this.#held.push({ ask: reqId });
      else this.#showAsk(open);
    });
  }

  /** The card of an open ask goes to main (a copy: main may keep it). */
  #showAsk(open) {
    open.shown = true;
    this.#emit(ASKS[open.kind].shown, structuredClone(open.card));
  }

  /** The ask's handler promise resolves with `answer`; false when it is not open. */
  #settleAsk(reqId, answer) {
    const open = this.#asks.get(reqId);
    if (!open) return false;
    this.#asks.delete(reqId);
    open.resolve({ ...answer });
    return true;
  }

  /** A Stop: every open ask is no longer open, a card that was shown is told to go (its kind's done event), and the
   *  answer, cancelled, goes with the Stop's abort (#answerStopped; at once when the abort went out already). */
  #cancelAsks(reason) {
    for (const [reqId, open] of [...this.#asks]) {
      this.#asks.delete(reqId);
      const { cancelled, done } = ASKS[open.kind];
      const answer = () => open.resolve({ ...cancelled });
      if (this.#stopping) this.#stopping.push(answer);
      else answer();
      if (open.shown) this.#emit(done, { reqId, reason });
    }
  }

  /** The asks a Stop took are answered as cancelled: with its abort (or when the gate ended without one). */
  #answerStopped() {
    const waiting = this.#stopping ?? [];
    this.#stopping = null;
    for (const answer of waiting) answer();
  }

  /**
   * An event of a question (design 5.1) or of a plan-mode exit request (5.2). The `.requested` event names the tool
   * call and owner, which the request the handler gets does not: kept for a request that comes after it (a few at
   * most), or given to the card of a request that came while the events were held (before start(), during an open's
   * replay: the event plays after the request, the card goes after both). The `.completed` event ends it, also when another client of the session answered it or the runtime ended
   * it: one still open here is settled as cancelled (the runtime has its answer already) and its card goes. A plan
   * approved by anyone may have changed the session's mode: the config options are read again (the runtime's
   * `session.mode_changed` does that too, when it comes; whether it does after an approval was not run).
   */
  #askEvent(event) {
    const kind = ASK_EVENTS[event.type];
    const data = event.data ?? {};
    const id = data.requestId;
    if (!kind || typeof id !== "string" || !id) return;
    if (event.type === ASKS[kind].requested) {
      const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : null;
      const open = this.#asks.get(id);
      if (open) {
        // its request came first: a held card goes with them (one that went already was a copy: it keeps none)
        if (open.kind === kind) open.card.toolCall = askToolCall(toolCallId, event.agentId ?? null);
        return;
      }
      this.#asked.set(id, { toolCallId, agentId: event.agentId ?? null });
      while (this.#asked.size > ASKED_MAX) this.#asked.delete(this.#asked.keys().next().value);
      return;
    }
    this.#asked.delete(id);
    if (kind === "planExit" && data.approved === true && !event.agentId) this.#refresh();
    const open = this.#asks.get(id);
    if (open?.kind !== kind) return; // an id this handle never had, or one of the other kind
    if (this.#settleAsk(id, ASKS[kind].cancelled) && open.shown) this.#emit(ASKS[kind].done, { reqId: id, reason: "ended" });
  }

  /** The answer to an open ask of `kind`: false when it is not (or no longer) open, or the answer is none it can
   *  take (the kind's pure module says: answerFor, decisionFor): it stays open. */
  #answerAsk(kind, reqId, answer) {
    const open = this.#asks.get(reqId);
    if (!open || open.kind !== kind || this.#gone) return false;
    const result = ASKS[kind].answer(open.card, answer);
    if (!result) return false;
    return this.#settleAsk(reqId, result);
  }

  /** How many asks of `kind` are open. */
  #pending(kind) {
    let n = 0;
    for (const open of this.#asks.values()) if (open.kind === kind) n++;
    return n;
  }

  get capabilities() {
    return {
      images: this.#vision(),
      // always: a switchTo once the model is known, the session's options before (design 4.5, task 4.2)
      liveContextTier: true,
      modelConfirmation: true, // setConfigOption(…, { confirm: true }) and confirmModelSwitch (task 4.1)
    };
  }

  get pendingPermissions() {
    return this.#perms.size;
  }

  /** The session's current agent as Copilot last answered it: { name, tools }, null for the default agent or none
   *  known. `tools`: the agent's allowed tool names (its file's `tools:`), null when Copilot gave none (all tools).
   *  From the last answer of agent.getCurrent() (start, after every set), trusted as it is, a missing list too: it
   *  carries the file's list as select does [run]. Only while that read fails, from the answer of the app's own last
   *  agent.select (after a deselect, the last getCurrent's agent). Main's reply fallback reads it (relay-tools.mjs
   *  listRelayTools): the history file of a session Copilot does not store yet (a delegated child before its first
   *  turn, design 4.6) holds no subagent.selected to read them from. */
  get currentAgent() {
    const c = this.#cfg;
    const agent = c.agentRead ? c.agent : (this.#selected ?? c.agent);
    if (!agent || typeof agent.name !== "string" || !agent.name) return null;
    return { name: agent.name, tools: Array.isArray(agent.tools) ? agent.tools.map(String) : null };
  }

  /** The questions of the agent asked and not answered (design 5.1); main's "busy" facts read it. */
  get pendingQuestions() {
    return this.#pending("question");
  }

  /** The plan-mode exit requests made and not answered (design 5.2); main reads it with pendingQuestions. */
  get pendingPlanExits() {
    return this.#pending("planExit");
  }

  /** Live sub-agents can outlast their prompt. A stored history never contributes to this snapshot. */
  get runningAgents() {
    return [...this.#agents];
  }

  /** The session's credit limit (`maxAiCredits`), null: none known. */
  get creditLimit() {
    return this.#limit;
  }

  /** A turn runs, or Copilot compacts the conversation for a model switch (confirmModelSwitch; also after a Stop
   *  ended the wait for it): main refuses a cut meanwhile. */
  get busy() {
    return this.#busy || this.#compacting !== null;
  }

  /** Copilot compacts the conversation for a model switch (confirmModelSwitch), also after a Stop ended the wait for
   *  it: part of `busy`, and main's refusals say so (busyText) instead of speaking of a turn. */
  get compacting() {
    return this.#compacting !== null;
  }

  /** The model switch question Copilot asked and nobody answered yet (task 4.1: setConfigOption with `confirm`), a
   *  copy, else null. Main counts it as waiting for the user (the keeper stays away), and answers it "cancel" when a
   *  reloaded window has lost its dialog. */
  get modelQuestion() {
    return this.#confirm ? { ...this.#confirm } : null;
  }

  /** The tier the session runs with as Copilot last reported it (a switch still queued shows its own), null while
   *  nothing reported one (design 4.5); main's Context select shows it when it differs from the stored tier. */
  get liveTier() {
    return normalizeTier(this.#cfg.pending?.params?.contextTier) ?? this.#cfg.tracked.liveTier ?? null;
  }

  get exited() {
    return this.#gone;
  }

  /** Whether the session had a turn, as far as this handle knows (design 4.6): the facts of the stored rule without
   *  the name at the create. A root user.message, a send() the runtime answered, one under way, one not answered
   *  (maybe stored); a resumed session counts (its history is not looked at for this). Main deletes a delegated child
   *  it discards only when this is false. */
  get hadTurn() {
    return this.#turned || this.#maybeStored || Boolean(this.#underWay);
  }

  /** A listener that throws (main's) must not cut the event short: the SDK's onEvent would swallow the throw, and the
   *  turn rules and signals of that event would never run. */
  #emit(name, payload, { always = false } = {}) {
    if (this.#gone && !always) return;
    try {
      this.emit(name, payload);
    } catch (e) {
      console.warn(`[sdk] a listener of "${name}" threw: ${e?.stack ?? e}`);
    }
  }

  /** A live event: its updates, then what the backend does on it. */
  #live(event, { shown = false } = {}) {
    if (this.#gone) return;
    const { updates, signals } = this.#translator.push(event);
    if (!shown) for (const u of updates) this.#emit("update", u);
    this.#track(event);
    this.#trackAgents(event);
    // Every live event goes to the turn rules: they read tool.execution_start for `busy` too (section 3.5), which
    // the translator gives no `turn` signal; the rules ignore what they do not read, and every sub-agent event
    this.#turns.event(event);
    for (const s of signals) {
      if (s.type === "permission") this.#permission(event);
      else if (s.type === "question" || s.type === "planExit") this.#askEvent(event);
      else if (s.type === "session") {
        this.#sessionEvent(event);
        this.#build(); // a start or resume names the model and the tier: what `observe` took from it, no RPC needed
      } else if (s.type === "config") this.#refresh();
      else if (s.type === "todos") this.#readTodos();
      else if (s.type === "error") console.warn(`[sdk] could not translate ${event?.type}: ${s.error?.message ?? s.error}`);
      else if (s.type === "commands") this.#readCommands();
      else if (s.type === "mcp") this.#showMcp(this.#mcp.event(event));
      else if (s.type === "limit") this.#limitReached(s.kind);
      else if (s.type === "usage") this.#emit("usage", {}); // main reads the credits again (usageMetrics)
      // the runtime is starting an opened session's servers (a prompt, a turn from elsewhere): the list says how that
      // went (it answers once the load is done)
      if (!this.#mcpListed && (s.type === "mcp" || (s.type === "turn" && event.type === "user.message"))) this.#readMcp();
    }
    // a switch still queued when the turn is over: sent once more (design 6)
    if (event?.type === "assistant.idle" && !event.agentId && this.#cfg.pending) this.#resendPending().catch((e) => console.warn(`[sdk] resend: ${e?.message ?? e}`));
  }

  /** What a live root event says of the model, the tier and the mode, and of the switches still queued (sdk-config.mjs
   *  observe and pendingSeen skip what is not the session's own: a sub-agent's event, a checkpoint record). */
  #track(event) {
    const c = this.#cfg;
    c.tracked = observe(c.tracked, event);
    this.#setLimit(observeLimit(this.#limit, event));
    const queued = c.pending;
    c.pending = pendingSeen(c.pending, event);
    // the drain of the owner's deferred choice of a non-local model (pendingSeen counted it) leaves a local model;
    // any other change does not
    this.#trackLocal({ asked: queued != null && c.pending !== queued && this.#leaveQueued });
    const root = !event?.agentId && event?.checkpoint !== true;
    // a root change wins over the last getCurrent()/mode.get() answer until the next read succeeds: a read that fails
    // or times out after it must not leave the old model there for the next switch to name (it would undo the change)
    if (root && event?.type === "session.model_change" && c.current && typeof event.data?.newModel === "string" && event.data.newModel)
      c.current = { ...c.current, modelId: event.data.newModel };
    if (root && event?.type === "session.mode_changed" && typeof event.data?.newMode === "string" && event.data.newMode) c.mode = event.data.newMode;
    // the figures a "compact" answer to a model switch's question reports (confirmModelSwitch)
    if (root && event?.type === "session.compaction_complete" && event.data?.trigger === "model_switch" && event.data?.success === true) {
      const { preCompactionTokens: before, postCompactionTokens: after } = event.data;
      this.#switchCompacted = Number.isFinite(before) && Number.isFinite(after) ? { before, after } : null;
    }
    // Copilot changed the tier by itself: main stores it (followNativeTier), so the next start has it too. Only a root
    // model change can say so; the stored tier is read (two files in main) only then, not for every streamed delta.
    const tier = root && event?.type === "session.model_change" ? tierEvent(event, this.#effectiveTier()) : null;
    if (tier) {
      this.#knownTier = tier;
      this.#emit("tier", { tier });
    }
  }

  /** The tracked limit: told when it changes, and carried to a recreate. */
  #setLimit(limit) {
    if (limit === this.#limit) return;
    this.#limit = this.#carry.limit = limit;
    this.#emit("creditLimit", { limit });
  }

  /** The session is over its limit (`kind`: the translator's). Told at once, so it is in the window before the
   *  prompt's answer, and once more with the credits used when they can be read; not then when the limit changed or a
   *  newer word went out meanwhile. */
  #limitReached(kind) {
    const limit = this.#limit;
    const told = ++this.#limitTold;
    this.#emit("limitReached", { kind, limit, used: null });
    Promise.resolve()
      .then(() => this.#session.rpc.usage.getMetrics())
      .then((metrics) => {
        const total = metrics?.totalNanoAiu;
        const status = metrics?.aiCreditsStatus; // "partial" or "unavailable": the total is not what was used
        if (typeof total !== "number" || (status != null && status !== "complete")) return;
        if (told === this.#limitTold && limit === this.#limit) this.#emit("limitReached", { kind, limit, used: total / 1e9 });
      })
      .catch((e) => {
        if (this.#gone) return;
        this.#lostIf(e);
        console.warn(`[sdk] could not read the credits used: ${e?.message ?? e}`);
      });
  }

  #sessionEvent(event) {
    const data = event.data ?? {};
    if (event.type === "session.shutdown" && data.shutdownType === "error") {
      const stderr = typeof data.errorReason === "string" ? data.errorReason : "";
      this.#ended({ code: null, signal: null, stderr }, { error: new Error(stderr || "Copilot ended the session with an error."), disconnect: true });
    }
  }

  #permission(event) {
    const data = event.data ?? {};
    if (event.type === "permission.completed") {
      this.#perms.delete(data.requestId);
      return;
    }
    if (this.#refused.delete(data.requestId)) {
      const text = earlyRefusalText(data.permissionRequest);
      if (text) this.#emit("notice", { text });
      return;
    }
    const toolCallId = data.permissionRequest?.toolCallId;
    const decided = decide(event, { relay: this.#relayOn, start: this.#translator.start(toolCallId) });
    if (decided.answer === null) return; // a hook of Copilot answered it
    const reqId = decided.card.reqId;
    if (typeof reqId !== "string" || !reqId) return console.warn("[sdk] a permission request without a requestId");
    this.#perms.set(reqId, decided);
    this.#emit("permission", { ...decided.card, relay: decided.relay });
  }

  /** Plays what arrived before it, and for an opened session the stored history first. Resolves { configOptions }
   *  once the history and the events held during creation have been emitted and the config options read; the live
   *  events of an open come after it resolves, so that main takes them for live work, not for the replay. */
  start() {
    this.#started ??= this.#start();
    return this.#started;
  }

  async #start() {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    const notices = this.#held.filter((h) => h.notice);
    this.#held = this.#held.filter((h) => !h.notice);
    for (const { notice } of notices) this.#emit("notice", { text: notice });
    if (!this.#replay) {
      this.#drain();
      this.#readMcp(); // the MCP servers load now, not at the first send (design 3.7); not awaited (up to 14 s)
      if (this.#recreated) await this.#setCarried();
      if (this.#gone) throw new Error(CLOSED_TEXT);
      // the slash commands once after the create (design 3.4), read beside the first read of the options
      const [, commands] = await Promise.all([this.#refresh(), this.#listCommands()]);
      if (this.#gone) throw new Error(CLOSED_TEXT);
      this.#configStarted();
      this.#showCommands(commands);
      if (this.#localModel) this.#checkPin();
      return { configOptions: this.configOptions };
    }
    // not bounded: a long history takes its time, and Close ends the wait. The
    // options and the state shown after the replay are read meanwhile (their reads are bounded and never fail)
    let stored;
    let state;
    let commands;
    try {
      // through #untilEnd: a close (or the runtime's end) rejects a getEvents() that never answers
      [stored, , state, commands] = await Promise.all([this.#untilEnd(() => this.#session.getEvents()), this.#refresh(), this.#readState(), this.#listCommands()]);
    } catch (e) {
      this.#lostIf(e);
      throw e;
    }
    if (this.#gone) throw new Error(CLOSED_TEXT);
    this.#configStarted();
    // One synchronous loop between replaying(true) and replaying(false): a live event cannot come in between, and the
    // stored events never reach the turn rules or a signal (sdk-turns.mjs header)
    const replayed = new Set();
    this.#translator.replaying(true);
    try {
      for (const event of Array.isArray(stored) ? stored : []) {
        if (event?.id) replayed.add(event.id);
        for (const u of this.#translator.push(event).updates) this.#emit("update", u);
      }
    } finally {
      this.#translator.replaying(false);
    }
    // the session's state once, as part of the replay (design 3.6): the stored history has no title events and its
    // to-do rows are not events at all
    if (state.title) this.#emit("update", { sessionUpdate: "session_info_update", title: state.title });
    this.#showPlan(state.rows);
    this.#showCommands(commands);
    setImmediate(() => {
      this.#drain(replayed);
      this.#peekMcp(); // after the held events: the answer is newer than they are; starts no server (design 3.7)
      // a pinned session (main's localPin): back on its local model, or held, before any turn (design 5.2); after the
      // held events, which say what the resume left the session on (a deselect)
      if (this.#localModel) this.#checkPin();
    });
    return { configOptions: this.configOptions };
  }

  /** A session created again after a turnless close (design 4.6): the credit limit is set again, then the selects the
   *  app had set, in the order they were set, through setConfigOption (a limit or a select that fails is a notice: the
   *  header shows what runs), then the name, by name.set (a name at create would make Copilot store the session: it
   *  stays turnless). */
  async #setCarried() {
    const { name, sets, limit } = this.#carry;
    if (limit != null) {
      try {
        await this.setCreditLimit(limit);
      } catch (e) {
        if (this.#gone) return;
        this.#emit("notice", { text: `Copilot did not set the credit limit of ${limit} AI credits again after the restart: ${e?.message ?? e}` });
      }
    }
    if (sets.size) await this.#refresh(); // a set is built from the options as they are (setCall)
    for (const [id, value] of [...sets]) {
      if (this.#gone) return;
      try {
        await this.setConfigOption(id, value);
      } catch (e) {
        if (this.#gone) return;
        const option = this.configOptions.find((o) => o.id === id);
        const shown = option?.options?.find((o) => o.value === value)?.name ?? value;
        this.#emit("notice", { text: `Copilot did not set ${option?.name ?? id} to ${shown || "the default"} again after the restart: ${e?.message ?? e}` });
      }
    }
    if (!name || this.#gone) return;
    try {
      await this.rename(name);
    } catch (e) {
      if (!this.#gone) console.warn(`[sdk] the name of the session created again: ${e?.message ?? e}`);
    }
  }

  /** What an opened session shows after its replay: its title (the name the user set, else the list entry's) and
   *  its to-do rows. A call that fails or does not answer leaves its part out. */
  async #readState() {
    const session = this.#session;
    const client = this.#lease.client;
    const state = { title: null, rows: null };
    const read = (what, call, apply) =>
      Promise.resolve()
        .then(call)
        .then(
          (v) => {
            if (!this.#gone) apply(v);
          },
          (e) => {
            if (this.#gone) return;
            this.#lostIf(e);
            console.warn(`[sdk] ${what}: ${e?.message ?? e}`);
          },
        );
    const text = (v) => (typeof v === "string" && v.trim() ? v : null);
    const title = read("name.get", () => session.rpc.name.get(), (v) => (state.title = text(v?.name))).then(() =>
      state.title || this.#gone
        ? undefined
        : read("getSessionMetadata", () => client.getSessionMetadata(this.sessionId), (m) => (state.title = text(m?.name) ?? text(m?.summary))),
    );
    const rows = read("plan.readSqlTodos", () => session.rpc.plan.readSqlTodos(), (v) => (state.rows = Array.isArray(v?.rows) ? v.rows : null));
    await atMost(Promise.all([title, rows]), this.#shared.configReadMs);
    return state;
  }

  /** The to-do rows as a `plan` update (design 3.4), when they differ from the last one shown; an empty list is
   *  shown only to clear one that was. */
  #showPlan(rows) {
    if (!Array.isArray(rows) || this.#gone) return;
    const update = planUpdate(rows);
    const key = JSON.stringify(update.entries);
    if (key === this.#planShown) return;
    this.#planShown = key;
    this.#emit("update", update);
  }

  /** The session's slash commands (design 3.4, 4.3): commands.list with the built-ins and the skills (the
   *  `commands.changed` event carried an empty list in every run). null when the call fails or does not answer within
   *  configReadMs: the window keeps the list it has. */
  async #listCommands() {
    const session = this.#session;
    if (!session || this.#gone) return null;
    let list = null;
    const read = Promise.resolve()
      .then(() => session.rpc.commands.list({ includeBuiltins: true, includeSkills: true }))
      .then(
        (v) => {
          if (Array.isArray(v?.commands)) list = v.commands;
        },
        (e) => {
          if (this.#gone) return;
          this.#lostIf(e);
          console.warn(`[sdk] commands.list: ${e?.message ?? e}`);
        },
      );
    await atMost(read, this.#shared.configReadMs);
    return list;
  }

  /** The commands as an available_commands_update, when they differ from the last one sent; an empty list only clears
   *  one that was sent (as the plan). Main keeps its names and aliases for sessions:prompt. */
  #showCommands(commands) {
    if (!Array.isArray(commands) || this.#gone) return;
    // the skills' and clients' commands by name: one named like a refused built-in runs (command())
    this.#ownCommands = new Set(commands.filter((c) => !isBuiltin(c) && typeof c?.name === "string").map((c) => c.name));
    const update = commandsUpdate(offeredCommands(commands)); // not the built-ins the app refuses (sdk-commands.mjs)
    const key = JSON.stringify(update.availableCommands);
    if (key === this.#commandsShown) return;
    this.#commandsShown = key;
    this.#emit("update", update);
  }

  /** The MCP servers after an event or a list answer: an `mcp_servers_update` when they changed (`changed`, from
   *  sdk-mcp.mjs, which compares the whole list: an unchanged one is not sent again), then the relay's line when its
   *  server failed and that was not told yet (once per failure, design 3.7). */
  #showMcp(changed) {
    if (this.#gone) return;
    if (changed) this.#emit("update", this.#mcp.update());
    const line = this.#mcp.ownFailure();
    if (line) this.#emit("notice", { text: line });
  }

  /** The held live events, in order. One the replay showed already (it was stored by the time getEvents()
   *  answered) is not shown twice, but the backend still acts on it. */
  #drain(replayed = null) {
    // first: whatever happens in the loop, the handle does not hold events for ever (nothing can arrive during this
    // synchronous loop, so the order is kept)
    this.#holding = false;
    while (this.#held.length && !this.#gone) {
      const h = this.#held.shift();
      if (h.notice) this.#emit("notice", { text: h.notice });
      else if (h.ask) {
        const open = this.#asks.get(h.ask);
        if (open) this.#showAsk(open); // not when a Stop answered it meanwhile
      } else this.#live(h.event, { shown: Boolean(replayed && h.event?.id && replayed.has(h.event.id)) });
    }
  }

  /** A turn: "end_turn", "cancelled", or it throws; settles exactly once (sdk-turns.mjs). `steer`: the owner's Settings
   *  option (design 4.2, task 4.7) for a message typed during a turn: sent while a prompt of the backend runs, it goes
   *  to Copilot's own queue with mode "immediate" and interrupts nothing. `onUnread`: called, before the promise
   *  resolves, when the prompt settles "cancelled" and Copilot never took its message (sdk-turns token `ran`): no turn
   *  of the history (main tells the window, which takes the bubble out of the turn count). */
  prompt(blocks, how = null) {
    const steer = how?.steer === true;
    const onUnread = typeof how?.onUnread === "function" ? how.onUnread : null;
    let options;
    try {
      options = sendOptions(blocks);
    } catch (e) {
      return Promise.reject(e);
    }
    const token = this.#turns.queued(this.#shared.newId());
    if (this.#gone) return token.result; // settled already: the session is closed
    // registered before the caller's await on the same promise: onUnread runs first
    token.result.then((stop) => {
      if (stop !== "cancelled" || token.ran) return;
      onUnread?.();
      // a steering message the Stop's clear settled while it waited: Copilot may not have read it (unreadText)
      if (steer) this.#emit("notice", { text: unreadText(options.prompt) });
    }, () => {});
    if (this.localHold) this.#checkPin({ discover: true }); // a new prompt looks for the pinned model again
    this.#chain = this.#chain.then(() => this.#link(token, options, steer)).catch((e) => console.warn(`[sdk] send chain: ${e?.message ?? e}`));
    return token.result;
  }

  /** One link of the send chain (sdk-turns.mjs header). */
  async #link(token, options, steer = false) {
    // a Stop's gate, and a compaction Copilot runs for a model switch (confirmModelSwitch): what it does with a message
    // sent meanwhile was not run, so the message waits for the switch's answer (a Stop meanwhile cancels it)
    while (this.#gate || this.#compacting) await (this.#gate ?? this.#compacting);
    // a session pinned to a local model sends nothing on another one (design 5.2): back on it first, or held (#pinned)
    if (this.#localModel) {
      await this.#pinned(() => token.state === "queued");
      while (this.#gate || this.#compacting) await (this.#gate ?? this.#compacting);
    }
    if (this.#gone || !this.#turns.sending(token)) return;
    // a prompt sent while one of the backend's runs (token.midTurn, set by sending()) waits in the runtime's queue
    // behind that turn: "enqueue" (design 4.2); #interrupt below makes it the next turn. A steering one (the owner's
    // option, task 4.7) goes with "immediate": Copilot takes it into the running turn at its next model call
    // (delivery "steering") or runs it right after a turn that makes none (delivery "queued") [run], and nothing is
    // interrupted. With nothing running both are a plain send.
    const mode = token.midTurn ? { mode: steer ? "immediate" : "enqueue" } : {};
    const sending = Promise.resolve().then(() => this.#session.send({ ...options, ...mode, clientTurnId: token.clientTurnId }));
    // Stop gives up on a send() that has not answered after its bounded wait (and close on any): the link ends, so
    // the chain goes on. The prompt then settles cancelled (cancelling() set cancelOnFail); a late answer is ignored
    // by sent(), and the runtime's late user.message is another client's turn (busy).
    const GAVE_UP = Symbol("gave up");
    const givenUp = new Promise((r) => (this.#giveUp = () => r(GAVE_UP)));
    this.#underWay = sending;
    try {
      const answer = await Promise.race([sending, givenUp]);
      if (answer === GAVE_UP) {
        // the runtime may still take it (and store the session): maybe stored, never deleted at the close (design 4.6)
        this.#maybeStored = true;
        this.#turns.sendFailed(token, new Error("cancelled"));
        sending.catch(() => {});
        return;
      }
      // the runtime took the message: its user.message (and the stored session) follow; a close before that event
      // must not delete a session that is being stored (design 4.6)
      this.#stored = this.#turned = true;
      this.#turns.sent(token, answer);
    } catch (e) {
      // a send() that failed may have reached the runtime before its answer was lost (a dropped connection): maybe
      // stored, as one given up on (design 4.6)
      this.#maybeStored = true;
      this.#turns.sendFailed(token, e);
      this.#lostIf(e);
      return;
    } finally {
      if (this.#underWay === sending) this.#underWay = null;
      this.#giveUp = null;
    }
    if (!steer) await this.#interrupt(token);
  }

  /**
   * The mid-turn send (design 4.2, task 3.30), the end of its link: only while the prompt that ran when `token` was
   * sent still runs and `token` still waits (turns.canInterrupt), and no Stop is under way (it stops both), the
   * runtime is asked to end the running turn and go on with its queue. `interrupted: true` brings abort
   * { user_abort }, the cancellation line (the window's switch point) and this prompt's user.message: the first prompt
   * settles "cancelled" (sdk-turns.mjs). `interrupted: false` (the turn ended in between) brings no line: the first
   * prompt settles by its own idle. A failed interrupt only warns: the prompt runs when the turn ends, as a queued
   * one. Inside the link, so the next send() waits for it. A Stop waits for it as for a send() under way (bounded,
   * then given up); a close gives it up at once.
   */
  async #interrupt(token) {
    if (!token.midTurn || this.#gone || this.#gate || !this.#turns.canInterrupt(token)) return;
    const asking = Promise.resolve().then(() => this.#session.rpc.interruptMainTurn({ flushQueued: true }));
    const GAVE_UP = Symbol("gave up");
    const givenUp = new Promise((r) => (this.#giveUp = () => r(GAVE_UP)));
    this.#underWay = asking;
    try {
      if ((await Promise.race([asking, givenUp])) === GAVE_UP) asking.catch(() => {});
    } catch (e) {
      console.warn(`[sdk] interruptMainTurn: ${e?.message ?? e}`);
      this.#lostIf(e);
    } finally {
      if (this.#underWay === asking) this.#underWay = null;
      this.#giveUp = null;
    }
  }

  /** Stop: the gate of the turn rules' header, not a link of the chain. Open permission requests are cancelled by
   *  the runtime itself (V6); their entries go when permission.completed arrives. Open questions of the agent (design
   *  5.1) and plan-mode exit requests (5.2) are no longer open from here, their cards go at once, and their answer,
   *  cancelled, waits for the abort: an answer before the clear's round trip would let the model go on until the
   *  abort comes (whether the runtime ends a question or a plan exit by itself at an abort was not run; the SDK has
   *  to have an answer all the same). Never rejects. */
  cancel() {
    if (this.#gone) return Promise.resolve();
    // the wait for a compaction of a model switch ends here; Copilot goes on with it (confirmModelSwitch)
    this.#compactWait?.stop();
    this.#stops++; // a command invoked before this Stop sends no prompt after it (command())
    if (!this.#gate) this.#stopping ??= [];
    this.#cancelAsks("cancelled");
    this.#turns.cancelling(); // also for a second Stop while one runs: what was queued since then is cancelled too
    this.#wakeHeld(); // the turns held for the pin settled "cancelled" above; a held command or compaction ends too
    if (this.#gate) return this.#gate;
    const underWay = this.#underWay;
    const giveUp = this.#giveUp;
    this.#gate = (async () => {
      try {
        if (underWay) {
          await atMost(underWay, this.#shared.cancelWaitMs);
          giveUp?.(); // too late for a send() that answered meanwhile: its link has taken the answer already
        }
        if (this.#gone) return;
        // the clear and the abort are each bounded by cancelWaitMs: a clear that does not answer still lets the abort
        // go, and neither keeps the gate shut. A clear that answers after its bound settles nothing: by then the gate
        // may be open and a prompt sent after the Stop waits in the queue
        let clearInTime = true;
        const clearing = Promise.resolve()
          .then(() => this.#session.rpc.queue.clear())
          .then(
            () => {
              if (clearInTime) this.#turns.queueCleared();
            },
            (e) => {
              console.warn(`[sdk] queue.clear: ${e?.message ?? e}`);
              this.#lostIf(e);
            },
          );
        if (!(await atMost(clearing, this.#shared.cancelWaitMs))) {
          clearInTime = false;
          console.warn(`[sdk] queue.clear did not answer in ${this.#shared.cancelWaitMs} ms; the abort is sent all the same`);
        }
        if (this.#gone) return;
        let aborting;
        try {
          // the answers with the abort, not before it. The SDK writes the abort's request when abort() is called and
          // a handler's reply microtasks later, so the order of these two lines does not change the wire's
          aborting = Promise.resolve(this.#session.abort()).catch((e) => {
            console.warn(`[sdk] abort: ${e?.message ?? e}`);
            this.#lostIf(e);
          });
        } catch (e) {
          console.warn(`[sdk] abort: ${e?.message ?? e}`);
          this.#lostIf(e);
        }
        this.#answerStopped();
        if (aborting && !(await atMost(aborting, this.#shared.cancelWaitMs))) console.warn(`[sdk] abort did not answer in ${this.#shared.cancelWaitMs} ms`);
      } finally {
        this.#answerStopped();
      }
    })().finally(() => (this.#gate = null));
    return this.#gate;
  }

  /** false when the request is not (or no longer) open, or the option was not offered; null dismisses: reject.
   *  `feedback`: the text of the card's "Reject with feedback", sent with a reject for Copilot's model to read (a
   *  blank one, or one with another option, sends none: resultFor). */
  answerPermission(reqId, optionId, feedback) {
    const decided = this.#perms.get(reqId);
    if (!decided || this.#gone) return false;
    const result = resultFor(decided, optionId, feedback);
    if (!result) return false;
    this.#perms.delete(reqId);
    Promise.resolve()
      .then(() => this.#session.rpc.permissions.handlePendingPermissionRequest({ requestId: reqId, result }))
      .catch((e) => {
        console.warn(`[sdk] permission answer: ${e?.message ?? e}`);
        this.#lostIf(e);
      });
    return true;
  }

  /** The answer to a question of the agent (design 5.1): `{ answer, wasFreeform }` (one of the card's choices, or
   *  words), or null to cancel it. false when the question is not (or no longer) open, or the answer is none it can
   *  take (sdk-questions.mjs answerFor): it stays open. */
  answerQuestion(reqId, answer) {
    return this.#answerAsk("question", reqId, answer);
  }

  /** The decision on a plan-mode exit request (design 5.2): `{ approved: true, selectedAction }` (one of the card's
   *  actions; none when it offers none), `{ approved: false, feedback? }` (the plan is kept, the words go to the
   *  model), or null to cancel it. false when the request is not (or no longer) open, or the decision is none it
   *  can take (sdk-plan-exit.mjs decisionFor): it stays open. */
  answerPlanExit(reqId, decision) {
    return this.#answerAsk("planExit", reqId, decision);
  }

  /** The session's connection is gone while the process may live: the runtime stops it, every lease hears it. */
  #lostIf(error) {
    if (!this.#gone && isLostConnection(error)) this.#lease.lost();
  }

  // ---- config options (design section 6) ---------------------------------------------------------------------

  /** Reads what the options are built from. Each answer is applied as it arrives: answers and events of the
   *  connection keep their order, so an answer never overwrites what a later event said. A call that fails keeps what
   *  was known (and a lost connection is told); the whole read is bounded, so a call that never answers holds neither
   *  start() nor a set. */
  async #readConfig() {
    const session = this.#session;
    const client = this.#lease.client;
    const c = this.#cfg;
    if (!session || this.#gone) return;
    const read = (what, call, apply) =>
      Promise.resolve()
        .then(call)
        .then(
          (v) => {
            if (!this.#gone) apply(v);
          },
          (e) => {
            if (this.#gone) return;
            this.#lostIf(e);
            console.warn(`[sdk] ${what}: ${e?.message ?? e}`);
          },
        );
    const reads = Promise.all([
      read("listModels", () => client.listModels(), (v) => Array.isArray(v) && (c.models = v)),
      read("model.getCurrent", () => session.rpc.model.getCurrent(), (v) => {
        c.current = v && typeof v === "object" ? v : null;
        c.tracked = observeCurrent(c.tracked, v);
        this.#trackLocal();
      }),
      // mode.get answers the mode itself (SessionMode); an object with `mode` is read too
      read("mode.get", () => session.rpc.mode.get(), (v) => {
        const mode = typeof v === "string" ? v : v?.mode;
        if (typeof mode === "string" && mode) c.mode = mode;
      }),
      read("agent.list", () => session.rpc.agent.list({ includeBuiltInAgents: false }), (v) => Array.isArray(v?.agents) && (c.agents = v.agents)),
      read(
        "agent.getCurrent",
        () => ((c.agentRead = false), session.rpc.agent.getCurrent()),
        (v) => {
          c.agent = v?.agent ?? null;
          c.agentRead = true;
        },
      ),
      read("permissions.getMode", () => session.rpc.permissions.getMode(), (v) => typeof v?.mode === "string" && (c.permissionMode = v.mode)),
      read("permissions.getCapabilities", () => session.rpc.permissions.getCapabilities(), (v) => (c.permissionCapabilities = v && typeof v === "object" ? v : null)),
      this.#discoverLocal(session),
    ]);
    await atMost(reads, this.#shared.configReadMs);
  }

  /** The session's local models (sdk-local.mjs; design 2026-12-05-ollama-local-models, 5.2): the chain runs with the
   *  first read of the options, once per handle (provider.add holds them for this session object only, so a resume
   *  is a new handle and runs it again). It never throws and has its own deadline; one that ends after the read let
   *  go still builds, and #build tells the window. */
  async #discoverLocal(session) {
    if (this.#localAsked) return;
    this.#localAsked = true;
    await this.#findLocal(session);
  }

  /** The discovery chain and what its end changes; also run again, for a session held for its pinned model (#checkPin). */
  async #findLocal(session) {
    let enabled = false;
    try {
      enabled = this.#shared.localModels()?.enabled === true;
    } catch (e) {
      console.warn(`[sdk] local models: the setting: ${e?.message ?? e}`);
    }
    if (!enabled) return;
    const { found, models } = await discoverLocalModels(session.rpc);
    if (this.#gone) return;
    this.#cfg.localModels = models.map((m) => m.entry);
    this.localModels = models.map(({ id, name, contextWindow }) => ({ id, name, contextWindow }));
    try {
      this.#shared.onLocalDiscovery({ at: Date.now(), found, models: this.localModels.map((m) => ({ ...m })) });
    } catch (e) {
      console.warn(`[sdk] local models: the discovery's listener threw: ${e?.message ?? e}`);
    }
    this.#build();
  }

  /** "local" when the session's model becomes a local one ({ modelId }), from any path. { modelId: null } only when
   *  the owner's choice of a non-local model in the Model select (`asked`: its answer, or the drain of it queued)
   *  moved it from a local one: a move the runtime made by itself (a model_change it was not asked for, getCurrent
   *  after a resume), a switch of the effort or the tier and no model (a deselect) say nothing, so main keeps the
   *  session on its local model (design 5.2). */
  #trackLocal({ asked = false } = {}) {
    const id = this.#cfg.tracked.modelId;
    if (typeof id !== "string" || !id) return;
    const local = isLocalModelId(id) ? id : null;
    if (local === this.#localModel || (!local && !asked)) return;
    this.#localModel = local;
    this.#emit("local", { modelId: local });
    // the owner chose another model (or the session moved to another local one): the hold for the old pin ends
    if (this.localHold && this.localHold.modelId !== local) this.#endHold();
  }

  // ---- the pin: a session that ran on a local model stays on it (design 2026-12-05-ollama-local-models, 5.2) ------
  // The pin is #localModel: main's `localPin` at a resume, then what "local" says. Every turn (the send chain, a
  // command, the keeper's compaction) passes #pinned first: on the pinned model it goes; on another one (a resume left
  // the session on none, the runtime moved it) the session is switched back first; when the model is not in the
  // session's list (Ollama down, model removed, the feature off) the turn waits, held, until the owner picks another
  // model in the Model select (#trackLocal ends the hold) or a later look finds it (#checkPin with `discover`: on each
  // new prompt or command while held, and every localRetryMs while a turn waits). A Stop ends the wait: a held prompt
  // settles "cancelled" without having run. A turn that fails on the local model is a turn error: nothing switches.

  /** Resolves when a turn may go: the session runs on its pin, or has none, or `wanted()` went false (a Stop), or the
   *  handle ended. Waits while a check runs and while held. */
  async #pinned(wanted) {
    for (;;) {
      if (this.#gone || !wanted()) return;
      const pin = this.#localModel;
      if (!pin) return;
      if (this.#pinning) {
        await this.#pinning;
        continue;
      }
      if (this.localHold) {
        await this.#heldWait();
        continue;
      }
      if (this.#onPin(pin)) return;
      await this.#checkPin();
      // switched back, or the switch was applied without the session showing it yet (deferred): the turn goes, the
      // runtime makes the switch before it. Held: the loop waits
      if (!this.localHold) return;
    }
  }

  /** The pinned model is in the session's list and runs. */
  #onPin(pin) {
    const c = this.#cfg;
    return c.localModels.some((m) => m?.id === pin) && c.tracked.modelId === pin && currentModelId(c.current, c.tracked) === pin;
  }

  /** The check of the pin, one at a time (callers share it): `discover` runs the chain again first. Never rejects. */
  #checkPin({ discover = false } = {}) {
    this.#pinning ??= this.#restorePin(discover)
      .catch((e) => console.warn(`[sdk] local models: the check of the pinned model: ${e?.message ?? e}`))
      .finally(() => (this.#pinning = null));
    return this.#pinning;
  }

  /** The pinned model listed: the session is switched to it (when it runs another one) and the hold ends; not listed,
   *  or the switch not applied: held. */
  async #restorePin(discover) {
    const pin = this.#localModel;
    if (!pin || this.#gone) return;
    if (discover) await this.#findLocal(this.#session);
    if (this.#gone || this.#localModel !== pin) return; // the owner chose another model meanwhile
    if (!this.#cfg.localModels.some((m) => m?.id === pin)) return this.#holdOn(pin);
    if (!this.#onPin(pin)) {
      let applied = false;
      try {
        applied = await this.#switchToPin(pin);
      } catch (e) {
        if (this.#gone) return;
        console.warn(`[sdk] local models: the switch back to ${pin}: ${e?.message ?? e}`);
      }
      if (this.#gone || this.#localModel !== pin) return;
      if (!applied) return this.#holdOn(pin);
    }
    this.#endHold();
  }

  /** model.switchTo the pinned model through the handle's switches (#switch: after the catalog, requireAvailable).
   *  true when applied or deferred; a question (the conversation is larger than its window) is answered "cancel":
   *  nobody asked for this switch, the session is held. */
  async #switchToPin(pin) {
    // built when its turn in the switches comes: a choice of the owner's applied before it ended the pin, and nothing
    // goes out (#switch answers no call)
    const { call, result } = await this.#switch(() => (this.#localModel === pin ? setCall("model", pin, this.#switchState(pin)) : null));
    if (call?.method !== "model.switchTo") return Boolean(call?.unchanged);
    if (confirmationOf(result)) {
      await this.#switch(() => decisionCall("cancel", pin)).catch((e) => console.warn(`[sdk] the cancel of a switch back to ${pin}: ${e?.message ?? e}`));
      return false;
    }
    return outcomeOf("model", result, call.params).status !== "not_applied";
  }

  /** The turns wait for `pin`: "hold" and the notice, once per hold. */
  #holdOn(pin) {
    if (this.#gone || this.localHold?.modelId === pin) return;
    const name = this.localModels.find((m) => m.id === pin)?.name ?? localName(pin);
    this.localHold = { modelId: pin, name };
    this.#build(); // the Model select shows the pin, not available (buildConfigOptions `held`)
    this.#emit("hold", { held: true, modelId: pin, name });
    this.#emit("notice", { text: holdText(name) });
  }

  /** The hold ends (the pin is back, or the owner chose another model): the held turns go. */
  #endHold() {
    const hold = this.localHold;
    if (!hold) return;
    this.localHold = null;
    this.#stopRetry();
    this.#build();
    this.#emit("hold", { held: false, modelId: hold.modelId, name: hold.name });
    this.#wakeHeld();
  }

  /** What a held turn awaits: the next change (#wakeHeld). While any turn waits, the pin is looked for again every
   *  localRetryMs (#armRetry). */
  #heldWait() {
    if (!this.#holdChanged) {
      let resolve;
      const promise = new Promise((r) => (resolve = r));
      this.#holdChanged = { promise, resolve };
    }
    this.#holdWaiting++;
    this.#armRetry();
    return this.#holdChanged.promise.finally(() => {
      if (--this.#holdWaiting === 0) this.#stopRetry();
    });
  }

  /** The held turns ask again: the hold ended, a Stop, the end of the handle. */
  #wakeHeld() {
    const changed = this.#holdChanged;
    this.#holdChanged = null;
    changed?.resolve();
  }

  #armRetry() {
    if (this.#retry || !this.localHold || this.#gone) return;
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.#checkPin({ discover: true }).then(() => {
        if (this.localHold && this.#holdWaiting) this.#armRetry();
      });
    }, this.#shared.localRetryMs);
  }

  #stopRetry() {
    clearTimeout(this.#retry);
    this.#retry = null;
  }

  /** The options from what is known; the window gets them when they or the live tier changed since it last got
   *  them. Before start() has built the first ones (its answer carries them) they are only stored. */
  #build() {
    if (this.#gone) return;
    const c = this.#cfg;
    this.configOptions = buildConfigOptions({
      models: c.models ?? [],
      localModels: c.localModels,
      current: c.current,
      tracked: c.tracked,
      mode: c.mode,
      agents: c.agents,
      agent: c.agent,
      permissionMode: c.permissionMode,
      permissionCapabilities: c.permissionCapabilities,
      pending: c.pending,
      held: this.localHold,
    });
    const shown = JSON.stringify([this.configOptions, this.liveTier]);
    if (shown === this.#shown) return;
    this.#shown = shown;
    if (this.#configReady) this.#emit("update", { sessionUpdate: "config_option_update", configOptions: this.configOptions });
  }

  /** start() built the first options: from now on a change is told. */
  #configStarted() {
    this.#build();
    this.#configReady = true;
  }

  /** The model the next turn runs on (a switch still queued, else the live one) declares no vision: the only case in
   *  which images are refused (design 4.2). */
  #vision() {
    return this.#listed(this.#baseModel())?.capabilities?.supports?.vision !== false;
  }

  /** The reasoning efforts of each model of the Model select's lists, by id: the catalog's (client.listModels()) and
   *  the session's local models (none). A listed model that names none has []. `{}` while no catalog is known: the
   *  card of a new session then offers no effort. */
  modelEfforts() {
    const c = this.#cfg;
    const out = {};
    for (const m of c.models ?? []) {
      if (typeof m?.id === "string") out[m.id] = Array.isArray(m.supportedReasoningEfforts) ? [...m.supportedReasoningEfforts] : [];
    }
    for (const m of c.localModels) {
      if (typeof m?.id === "string" && !(m.id in out)) out[m.id] = [];
    }
    return out;
  }

  /** A model of the Model select's lists: client.listModels(), else the session's local models (#discoverLocal). */
  #listed(id) {
    const c = this.#cfg;
    return (c.models ?? []).find((m) => m?.id === id) ?? c.localModels.find((m) => m?.id === id);
  }

  /** The `state` of setCall / tierCall (sdk-config.mjs): the live model and effort, the session's tier, what is
   *  queued, and the effort lists of the base model and of a model being switched to (empty for a listed model that
   *  names none: the Effort select offers none for it; none for a model the list does not have). */
  #switchState(targetModel = null) {
    const c = this.#cfg;
    const effortsOf = (id) => {
      const model = this.#listed(id);
      if (!model) return undefined;
      return Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
    };
    const modelId = currentModelId(c.current, c.tracked);
    return {
      modelId,
      effort: typeof c.current?.reasoningEffort === "string" ? c.current.reasoningEffort : null,
      tier: this.#switchTier(),
      liveTier: c.tracked.liveTier,
      pending: c.pending,
      efforts: effortsOf(c.pending?.params?.modelId || modelId),
      ...(targetModel != null ? { targetEfforts: effortsOf(targetModel) } : {}),
    };
  }

  /** The tier a switch names (`state.tier`): the session's effective tier, except the tier of a live tier switch
   *  (setContextTier) while it runs and until main has put its old tier back. Main stores the new tier before it asks
   *  for the switch and puts its old one back only after a refusal returned (switchTier, context-tier.mjs), while a
   *  switch queued behind the tier switch is made as soon as that answer came: it would name a tier the session
   *  does not run with (a model switch after 1M refused on a model without it went out with 1M, and the session
   *  ran 1M while main's store said 200k). Then none: the switch names the tier the session runs with (liveTier,
   *  sdk-config.mjs switchBase), which is the asked one once the tier switch applied. */
  #switchTier() {
    const tier = this.#effectiveTier();
    return this.#tierAsked && tier === this.#tierAsked.tier ? null : tier;
  }

  /** The session's effective tier as the app sees it: main's store when main gave a reader, else what this handle
   *  learned; null while neither knows one (a switch then names the live tier). */
  #effectiveTier() {
    let stored = null;
    try {
      stored = normalizeTier(this.#tierOf?.(this.sessionId));
    } catch (e) {
      console.warn(`[sdk] the stored context tier: ${e?.message ?? e}`);
    }
    return stored ?? this.#knownTier;
  }

  /** The model a switch builds on: a queued one, else the live one (DEFAULT_MODEL while none is known). */
  #baseModel() {
    const c = this.#cfg;
    return c.pending?.params?.modelId || currentModelId(c.current, c.tracked);
  }

  /** A switch that named a tier and was applied with another one (the model has no such tier): the line that says
   *  so, else null. The answer's modelState is a snapshot: no tier there is the default window (design 4.5). */
  #tierKept(call, result) {
    const asked = normalizeTier(call?.params?.contextTier);
    if (!asked || result?.deferred === true || !result?.modelState || typeof result.modelState !== "object") return null;
    const got = normalizeTier(result.modelState.contextTier) ?? "default";
    if (got === asked) return null;
    const model = result.modelState.modelId || call.params.modelId;
    return `Copilot did not set the ${TIER_WORDS[asked]} for ${model}: the session runs with the ${TIER_WORDS[got]}.`;
  }

  /** The error a call that the handle's end overtook rejects with: the end's own (closed, or Copilot stopped). */
  #endError() {
    return this._endError ?? new Error(CLOSED_TEXT);
  }

  /** An SDK call as setCall / tierCall describe it: `method` is the path under session.rpc. */
  #rpcCall({ method, params }) {
    const [group, name] = method.split(".");
    const api = this.#session.rpc[group];
    return params === undefined ? api[name]() : api[name](params);
  }

  /**
   * Resolves once the session's model catalog is resolved, the prerequisite of every model.switchTo (design 4.5).
   * Until it is, Copilot answers every switchTo with requireAvailable `cancelled`, with no message: on a new session
   * and on one resumed in a fresh runtime, before their first turn ([run] CLI 1.0.119; client.listModels() does not
   * resolve it). model.startupAdmission says whether it is (a read of what the runtime holds); when not, model.list
   * resolves it (a fetch, about a second; no model request). Once per handle: callers share the promise while it runs,
   * and one that succeeded is kept. Not at the open: most sessions never switch, and the list is a fetch.
   * A list that fails rejects with its reason (and a lost connection is told); the promise is then dropped, so the next
   * switch tries again. A failed startupAdmission only leads to the list; a runtime without the list (an unknown
   * method) leaves the switch to answer for itself. A close or an end while it runs rejects the caller with the end.
   */
  #catalogReady() {
    if (this.#gone) return Promise.reject(new Error(CLOSED_TEXT));
    this.#catalog ??= this.#resolveCatalog().catch((e) => {
      this.#catalog = null;
      throw e;
    });
    return this.#untilEnd(() => this.#catalog);
  }

  async #resolveCatalog() {
    const model = this.#session.rpc.model;
    try {
      if ((await model.startupAdmission({}))?.catalogReady === true) return;
    } catch (e) {
      if (this.#gone) return;
      this.#lostIf(e);
      console.warn(`[sdk] model.startupAdmission: ${e?.message ?? e}`);
    }
    if (this.#gone) return;
    try {
      await model.list({});
    } catch (e) {
      if (this.#gone) return;
      if (isUnknownMethod(e)) return console.warn(`[sdk] model.list: ${e?.message ?? e}`);
      this.#lostIf(e);
      throw new Error(`Copilot could not list the models of this session: ${e?.message ?? e}`);
    }
  }

  /**
   * A model.switchTo, or the tier of a session without a model through its options (#tierOption), and what the answer
   * means for `pending` and the tracked state. The switches of a handle go one at a time, in the order they were asked
   * for: one goes out once the ones before it are answered, and a model.switchTo once the session's catalog is
   * resolved too (#catalogReady; a failure there sends nothing: `pending` stays). `build()` makes the call then, from
   * the state those answers left (setCall / tierCall on #switchState). A call made at the ask, while another switch
   * waited for the catalog, would name the state before that switch and undo it (an effort change after a model
   * change named the old model; a model switch asked for right after the tier of a new session named the old tier).
   * The catalog is asked for at the ask when the call is a model.switchTo then (the switches waiting together share
   * it); an options.update needs none and does not wait for it (a tier asked for before a model switch goes out
   * first), and a tier asked for without a model becomes a model.switchTo when a switch before it gave the session
   * one. Resolves { call, result }, or { call } when `build()` gives no call then (unchanged, refused). A failed call
   * tells a lost connection; a switch that throws ends `pending` (it named everything the app wants), and its error
   * goes on. A `cancelled` answer changes nothing known: its modelState names the running model only, or nothing
   * ([run]), and would drop the effort and the tier; nor does a `confirmation_required` one (task 4.1: a question,
   * no switch). An options.update answered other than `success: false` sets
   * `liveTier` at once (task 4.2: such an answer counts as set), so a switch after it names that tier. `resend`: the
   * queued switch sent again at the idle (#resendPending), whose answer alone says what stays queued. Every call
   * waits through #untilEnd: one never answered rejects at the end with the end's words.
   */
  #switch(build, resend = false, { leaves = false } = {}) {
    if (this.#gone) return Promise.reject(new Error(CLOSED_TEXT));
    const before = this.#switches;
    const ready = build()?.method === "model.switchTo" ? this.#catalogReady() : null;
    const run = Promise.all([this.#untilEnd(() => before), ready]).then(async () => {
      if (this.#gone) throw new Error(CLOSED_TEXT);
      let call = build();
      if (!ready && call?.method === "model.switchTo") {
        await this.#catalogReady(); // a model known only now: a switch before it gave the session one
        if (this.#gone) throw new Error(CLOSED_TEXT);
        call = build();
      }
      if (call?.method === "options.update") {
        let result;
        try {
          result = await this.#untilEnd(() => this.#rpcCall(call));
        } catch (e) {
          this.#lostIf(e);
          throw e;
        }
        if (result?.success !== false) this.#cfg.tracked = { ...this.#cfg.tracked, liveTier: call.params.inference.contextTier };
        return { call, result };
      }
      if (call?.method !== "model.switchTo") return { call };
      const c = this.#cfg;
      let result;
      try {
        result = await this.#untilEnd(() => this.#rpcCall(call)); // a switch never answered rejects at the end
      } catch (e) {
        c.pending = null;
        this.#lostIf(e);
        throw e;
      }
      const queued = resend ? null : c.pending;
      c.pending = pendingAfter(queued, call, result);
      // the queue holds the owner's choice of a non-local model until a queued switch to a local one replaces it
      if (c.pending) this.#leaveQueued = leaves || (queued != null && !isLocalModelId(call.params?.modelId) && this.#leaveQueued);
      // a question changes nothing either (task 4.1): what its answer may carry is no snapshot of the switch
      if (result?.status !== "cancelled" && !confirmationOf(result)) {
        c.tracked = observeResult(c.tracked, result);
        this.#trackLocal({ asked: leaves });
        // an applied switch's modelState is what getCurrent() says from now on ([run]); a deferred one's is the old state
        if (result?.deferred !== true && result?.modelState && typeof result.modelState === "object") c.current = { ...result.modelState };
      }
      return { call, result };
    });
    this.#switches = run.catch(() => {});
    return run;
  }

  /**
   * A select of the header (design 6): the options as they are after it. A switch during a
   * turn is deferred and shown at once (O5); a model switch that is not applied comes back with the old model, so the
   * window's own "not changed" line fires (configNotApplied); another option that is not applied gives a `notice`.
   * A change that cannot be made (the model is not known yet, an unknown value, a model Copilot does not have for this
   * session, a model catalog that could not be resolved) throws with the reason.
   * A model switch Copilot asks to confirm (the conversation is larger than the target's window, task 4.1): with
   * `confirm` (the window, which can show the question) the answer is { configOptions, confirm }, the options as they
   * are and the question (`id`, the target `modelId` and `name`, `currentTokens`, `targetLimit`, and
   * `longContextLimit` when Copilot offers the target's long context window, else null), kept open for
   * confirmModelSwitch; without it (a recreate's carry, a delegated child: nobody to ask) the question is answered
   * "cancel" and the change refused with the reason. A switch asked for while a question is open cancels it first.
   */
  async setConfigOption(id, value, { confirm = false } = {}) {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    // the held session's own model picked again: no choice of another model, nothing changes (design 5.2)
    if (id === "model" && this.localHold && value === this.localHold.modelId) return this.configOptions;
    const build = () => setCall(id, value, this.#switchState(id === "model" ? value : null));
    let call = build();
    if (call.unchanged) return this.configOptions;
    if (call.refused) throw new Error(call.refused);
    // a switch would wait in the handle's switches behind the compaction's, for as long as it takes (unmeasured): the
    // window says why at once and puts the select back
    if (call.method === "model.switchTo" && this.#compacting) throw new Error(COMPACTING_TEXT);
    if (call.method === "model.switchTo") this.#dropConfirm(); // asked first: it goes out before this switch
    let result;
    try {
      // a switch is made again in its turn, from the state the switches before it left (#switch)
      // the owner's choice of a non-local model ends a local one ("local"); no other switch does
      if (call.method === "model.switchTo") ({ call, result } = await this.#switch(build, false, { leaves: id === "model" && !isLocalModelId(value) }));
      else result = await this.#rpcCall(call);
    } catch (e) {
      if (call.method !== "model.switchTo") this.#lostIf(e);
      await this.#refresh(); // the header shows what runs (a failed switch ended what was queued)
      throw e;
    }
    if (this.#gone) throw new Error(CLOSED_TEXT);
    if (call.unchanged) return this.configOptions;
    if (call.refused) throw new Error(call.refused);
    if (call.method === "agent.select") this.#selected = result?.agent && typeof result.agent === "object" ? result.agent : null;
    else if (call.method === "agent.deselect") this.#selected = null;
    const outcome = outcomeOf(id, result, call.params);
    const asked = id === "model" ? confirmationOf(result) : null;
    if (asked) {
      if (confirm) {
        const card = this.#askSwitch(call.params.modelId, asked);
        await this.#refresh();
        if (this.#gone) throw new Error(CLOSED_TEXT);
        return { configOptions: this.configOptions, confirm: card };
      }
      const name = asked.name ?? this.#modelName(call.params.modelId);
      try {
        await this.#switch(() => decisionCall("cancel", call.params.modelId));
      } catch (e) {
        if (this.#gone) throw this.#endError();
        console.warn(`[sdk] the cancel of a model switch nobody can confirm: ${e?.message ?? e}`);
      }
      await this.#refresh();
      throw new Error(`Copilot did not switch to ${name}: ${overflowText(asked, name)}.`);
    }
    if (outcome.refused) {
      // a switch Copilot cancelled: the window says why and puts the select back (its own line would blame the context)
      await this.#refresh();
      throw new Error(outcome.refused);
    }
    if (outcome.notice) this.#emit("notice", { text: outcome.notice });
    const kept = outcome.status === "applied" ? this.#tierKept(call, result) : null;
    if (kept) this.#emit("notice", { text: kept });
    if (outcome.status !== "not_applied") {
      // carried to a recreate (design 4.6), in the order of the last change
      this.#carry.sets.delete(id);
      this.#carry.sets.set(id, value);
    }
    await this.#refresh();
    return this.configOptions;
  }

  /**
   * The context tier, live (design 4.5): a switchTo on the base model with the tier and the known effort; while the
   * session has no model yet, the session's options (#tierOption). { configOptions } when applied (or queued behind a
   * turn), { refused } with the reason when not. Never a reopen. Both go through the handle's switches (#switch), in
   * the order asked for. Rejects when the handle ends meanwhile, with the end's words (closed, or Copilot stopped).
   * Main has stored the tier before (switchTier): the switches made while it runs, and until main has put its old
   * tier back after a refusal, do not read it (#switchTier). Main does that synchronously once the answer returned:
   * the store counts again a macrotask later.
   */
  async setContextTier(tier) {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    if (this.#compacting) return { refused: COMPACTING_TEXT }; // as a model switch (setConfigOption)
    this.#dropConfirm(); // a model switch's question still open is cancelled first (task 4.1)
    const asked = (this.#tierAsked = { tier: normalizeTier(tier) });
    try {
      return await this.#liveTier(tier);
    } finally {
      setImmediate(() => {
        if (this.#tierAsked === asked) this.#tierAsked = null;
      });
    }
  }

  /** setContextTier's call and what its answer means. */
  async #liveTier(tier) {
    const build = () => tierCall(tier, this.#switchState());
    let call = build();
    if (call.refused) return { refused: call.refused };
    let result;
    try {
      ({ call, result } = await this.#switch(build)); // made again in its turn (#switch)
    } catch (e) {
      if (this.#gone) throw this.#endError(); // the end's own words: closed, or Copilot stopped
      await this.#refresh();
      return { refused: e?.message ?? String(e) };
    }
    if (this.#gone) throw this.#endError();
    if (call.method === "options.update") return this.#tierOption(call, result);
    if (call.refused) return { refused: call.refused };
    const outcome = outcomeOf("context_tier", result, call.params);
    if (outcome.status === "not_applied") {
      await this.#refresh();
      return { refused: outcome.refused ?? notAppliedReason(result) };
    }
    const kept = this.#tierKept(call, result);
    if (kept) {
      await this.#refresh();
      return { refused: kept };
    }
    this.#knownTier = normalizeTier(tier);
    if (outcome.notice) this.#emit("notice", { text: outcome.notice });
    await this.#refresh();
    return { configOptions: this.configOptions };
  }

  /**
   * The tier of a session whose model is not known yet (a new one before its first turn; design 4.5, task 4.2): the
   * session's options take it, options.update({ inference: { contextTier } }), sent by #switch in its turn (a failure
   * there is setContextTier's refusal). Copilot answers { success } and tells no event ([run] CLI 1.0.119), so an
   * answer of success counts as the tier set (#switch set `liveTier` with it), and the getCurrent() of the read after
   * it says what runs (`liveTier`): another tier there is refused, as a switch that kept another tier is. Only
   * `success: false` is a refusal of the answer (an answer without the key counts as set). A read that fails keeps the
   * tier of the answer. A close at any point, also one that cut the call off, rejects with the end's words. That the
   * first turn then runs on it was not measured (it needs a turn): its `startup` model change is expected to carry
   * it, as it carries the tier of the create.
   */
  async #tierOption(call, result) {
    const asked = call.params.inference.contextTier;
    if (result?.success === false) {
      await this.#refresh();
      return { refused: "Copilot kept the setting." };
    }
    await this.#refresh();
    if (this.#gone) throw this.#endError();
    const got = this.#cfg.tracked.liveTier ?? "default";
    if (got !== asked) return { refused: `Copilot did not set the ${TIER_WORDS[asked]}: the session runs with the ${TIER_WORDS[got]}.` };
    this.#knownTier = asked;
    return { configOptions: this.configOptions };
  }

  /** At the root assistant.idle a switch is still queued (a Stop emptied the queue it waited in, or it did not apply
   *  at the drain): it is sent once more, on an idle session it applies or fails. Then the options are read again;
   *  a failure is said in a notice (the window's own "not changed" line has no select change to compare here). */
  async #resendPending() {
    const c = this.#cfg;
    if (this.#resending || !c.pending || this.#gone) return;
    this.#resending = true;
    let asked = c.pending.params; // what a notice names: what was queued, or what was sent
    let why = null;
    try {
      // made in its turn (#switch): a switch asked for before it may have ended the queue, then nothing is sent. Its
      // answer alone says what stays queued: null when it applied or failed, tracked again when a new turn deferred it
      const { call, result } = await this.#switch(() => (c.pending ? { method: "model.switchTo", params: { ...c.pending.params, requireAvailable: true } } : {}), true, { leaves: this.#leaveQueued });
      if (result) {
        asked = call.params;
        const outcome = outcomeOf("model", result, call.params);
        if (outcome.status === "not_applied") why = outcome.refused ?? notAppliedReason(result);
        else if (outcome.notice) this.#emit("notice", { text: outcome.notice });
      }
    } catch (e) {
      c.pending = null; // a catalog that failed sent nothing: the switch ends, with its reason (#switch told a lost connection)
      why = e?.message ?? String(e);
    } finally {
      this.#resending = false;
    }
    if (why) this.#emit("notice", { text: `The switch to ${switchText(asked)} asked for during the turn was not applied: ${why}` });
    await this.#refresh();
  }

  // ---- a model switch Copilot asks to confirm (task 4.1, design 4.5) -----------------------------------------------

  /**
   * The answer to the question of a model switch (setConfigOption with `confirm`): `confirmId` names it, `decision` is
   * "compact", "long_context" or "cancel" (DECISIONS). Each is sent through the handle's switches (#switch), in the
   * order asked for, from the state the switches before it left (decisionCall):
   * - "cancel": compactionDecision "cancel"; the model stays.
   * - "compact": compactionDecision "compact": Copilot compacts the conversation (a model call, which takes a while),
   *   then switches. Until Copilot answers, a prompt waits in the send chain and a cut is refused (#compacting). A Stop
   *   ends the wait at once ({ stopped: true }), not the compaction: an abort does not stop one ([run] for
   *   history.compact, live turns run 2); the switch's outcome, when it comes, is then a notice.
   * - "long_context", only when Copilot offered it: "cancel", then the switch again with contextTier long_context and
   *   no decision ([run]: "long_context" is no decision value). Main stores the tier before it asks, as for a live tier
   *   switch (switchTier), and puts the old one back unless the answer is `applied`; until then a switch made after
   *   this one names the tier the session runs with (#tierAsked, #switchTier).
   * Resolves { applied: true, configOptions, compacted?, tierKept? } (`compacted`: { before, after } tokens of the
   * compaction; `tierKept`: a long context switch Copilot applied with another tier, a notice says which),
   * { cancelled: true, configOptions }, { refused, configOptions } (Copilot did not switch: why), { confirm,
   * configOptions } (Copilot asks again: a new question), { stopped: true, configOptions }, or null when the question
   * is not open (answered already, or a later switch replaced it). Throws for an answer that is none of these or a
   * long context window Copilot did not offer (the question stays open), and with the end's words when the handle
   * ends first. Settles once.
   */
  async confirmModelSwitch(confirmId, decision) {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    const open = this.#confirm;
    if (!open || open.id !== confirmId) return null;
    if (!DECISIONS.includes(decision)) throw new Error(`Unknown answer to a model switch: ${decision}`);
    if (decision === "long_context" && !open.longContextLimit) throw new Error(`Copilot did not offer a long context window for ${open.name}.`);
    this.#confirm = null;
    if (decision === "compact") return this.#compactSwitch(open);
    if (decision === "long_context") return this.#longContextSwitch(open);
    try {
      await this.#switch(() => decisionCall("cancel", open.modelId));
    } catch (e) {
      if (this.#gone) throw this.#endError();
      console.warn(`[sdk] the cancel of a model switch: ${e?.message ?? e}`); // the model stays all the same
    }
    await this.#refresh();
    if (this.#gone) throw this.#endError();
    return { cancelled: true, configOptions: this.configOptions };
  }

  /** "compact" (confirmModelSwitch): the switch with the decision, and the wait for it that a Stop ends. */
  #compactSwitch(open) {
    this.#switchCompacted = null; // the figures of this compaction, when its event comes (#track)
    const run = this.#switch(() => decisionCall("compact", open.modelId, this.#switchState(open.modelId)), false, { leaves: !isLocalModelId(open.modelId) });
    const compacting = run.then(
      () => {},
      () => {},
    );
    this.#compacting = compacting;
    compacting.then(() => {
      if (this.#compacting === compacting) this.#compacting = null;
    });
    return new Promise((resolve, reject) => {
      let waiting = true;
      const wait = {
        stop: () => {
          if (!waiting) return;
          waiting = false;
          if (this.#compactWait === wait) this.#compactWait = null;
          resolve({ stopped: true, configOptions: this.configOptions });
        },
      };
      this.#compactWait = wait;
      this.#decided(open, "compact", run).then(
        (out) => {
          if (this.#compactWait === wait) this.#compactWait = null;
          if (!waiting) return this.#lateOutcome(open, out);
          waiting = false;
          resolve(out);
        },
        (e) => {
          if (this.#compactWait === wait) this.#compactWait = null;
          if (!waiting) return;
          waiting = false;
          reject(e);
        },
      );
    });
  }

  /** "long_context" (confirmModelSwitch): "cancel", then the switch with the tier, asked back to back so that no other
   *  switch of the handle goes between them; the answer of the second decides. */
  async #longContextSwitch(open) {
    const asked = (this.#tierAsked = { tier: "long_context" });
    try {
      this.#switch(() => decisionCall("cancel", open.modelId)).catch((e) => {
        if (!this.#gone) console.warn(`[sdk] the cancel before the long context window: ${e?.message ?? e}`);
      });
      return await this.#decided(open, "long_context", this.#switch(() => decisionCall("long_context", open.modelId, this.#switchState(open.modelId)), false, { leaves: !isLocalModelId(open.modelId) }));
    } finally {
      setImmediate(() => {
        if (this.#tierAsked === asked) this.#tierAsked = null;
      });
    }
  }

  /** What the answer to a "compact" or "long_context" switch means (confirmModelSwitch); the options read again. */
  async #decided(open, decision, run) {
    let call;
    let result;
    try {
      ({ call, result } = await run);
    } catch (e) {
      if (this.#gone) throw this.#endError();
      await this.#refresh();
      if (this.#gone) throw this.#endError(); // a lost connection: its end came meanwhile
      return { refused: e?.message ?? String(e), configOptions: this.configOptions };
    }
    if (this.#gone) throw this.#endError();
    const reply = async (out) => {
      await this.#refresh();
      if (this.#gone) throw this.#endError();
      return { ...out, configOptions: this.configOptions };
    };
    if (!call?.method) return reply({ refused: call?.refused ?? `Copilot did not switch to ${open.name}.` });
    const again = confirmationOf(result);
    if (again) return reply({ confirm: this.#askSwitch(open.modelId, again) });
    const outcome = outcomeOf("model", result, call.params);
    if (outcome.status === "not_applied") {
      // Copilot's own words; its `cancelled` without them is no "not available" here: the question just passed it
      const words = (typeof result?.message === "string" && result.message) || (result?.status === "cancelled" ? `Copilot cancelled the switch to ${open.name}.` : notAppliedReason(result));
      return reply({ refused: words });
    }
    if (outcome.notice) this.#emit("notice", { text: outcome.notice });
    // the model switched with another tier than the long window asked for: applied, the line says which (main puts
    // the stored tier back: `tierKept`)
    const kept = this.#tierKept(call, result);
    if (kept) this.#emit("notice", { text: kept });
    // the tier it runs with now: the long window, or the one Copilot kept (#switchTier falls back to it when main
    // gives no stored tier)
    if (decision === "long_context") this.#knownTier = kept ? (normalizeTier(result?.modelState?.contextTier) ?? "default") : "long_context";
    // carried to a recreate (design 4.6), as a select the app set
    this.#carry.sets.delete("model");
    this.#carry.sets.set("model", open.modelId);
    const compacted = decision === "compact" ? this.#switchCompacted : null;
    // a switch during a turn is queued (O5): the options show it at once, as for a select
    return reply({
      applied: true,
      ...(outcome.status === "deferred" ? { deferred: true } : {}),
      ...(compacted ? { compacted: { ...compacted } } : {}),
      ...(kept && decision === "long_context" ? { tierKept: true } : {}),
    });
  }

  /** The outcome of a compaction whose wait a Stop ended: nobody waits for it, so it is a notice (a new question is
   *  answered "cancel": nobody can see it). */
  #lateOutcome(open, out) {
    if (out.applied) {
      const figures = out.compacted ? ` (${tokensText(out.compacted.before)} to ${tokensText(out.compacted.after)} tokens)` : "";
      return this.#emit("notice", { text: `Copilot compacted the conversation${figures} and switched to ${open.name}.` });
    }
    if (out.confirm) {
      // only its own question: one asked meanwhile (a switch made while the options were read again) is the window's
      if (this.#confirm?.id === out.confirm.id) this.#dropConfirm();
      return this.#emit("notice", { text: `Copilot did not switch to ${open.name}: ${overflowText(out.confirm, open.name)}.` });
    }
    if (out.refused) this.#emit("notice", { text: `Copilot did not switch to ${open.name}: ${out.refused}` });
  }

  /** The question of a switch to `modelId` (confirmationOf's answer), kept open; a copy goes to the window. One still
   *  open (asked again by a compaction whose wait a Stop ended, then replaced) is answered "cancel" first. */
  #askSwitch(modelId, asked) {
    this.#dropConfirm();
    const { name, currentTokens, targetLimit, longContextLimit } = asked;
    this.#confirm = { id: randomUUID(), modelId, name: name ?? this.#modelName(modelId), currentTokens, targetLimit, longContextLimit };
    return { ...this.#confirm };
  }

  /** A question still open is answered "cancel" (a new switch replaces it): asked now, so it goes out before what is
   *  asked after it. */
  #dropConfirm() {
    const open = this.#confirm;
    if (!open) return;
    this.#confirm = null;
    this.#switch(() => decisionCall("cancel", open.modelId)).catch((e) => {
      if (!this.#gone) console.warn(`[sdk] the cancel of an open model switch: ${e?.message ?? e}`);
    });
  }

  /** A model's name in the lists (#listed), else its id. */
  #modelName(modelId) {
    const name = this.#listed(modelId)?.name;
    return typeof name === "string" && name ? name : modelId;
  }

  // ---- the session's setup (design 4.5) ----------------------------------------------------------------------

  /**
   * A new session prompt, live: a new folder (whether the runtime reads a folder again is not known), the session's
   * instructions pointed at it, the old folder removed. { applied: true }; a failure leaves the session on the old
   * prompt and throws. An empty prompt points the instructions at no folder.
   */
  async setPrompt(promptText) {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    let dir = null;
    if (promptText) {
      try {
        dir = writePromptDir(this.#shared.promptRoot, promptText);
      } catch (e) {
        throw new Error(`Could not write this session's prompt to ${this.#shared.promptRoot}: ${e.message}`);
      }
    }
    try {
      await this.#session.rpc.options.update({ instructions: { directories: dir ? [dir.dir] : [] } });
    } catch (e) {
      this.#shared.removeDir(dir);
      this.#lostIf(e);
      throw e;
    }
    if (this.#gone) {
      // closed meanwhile: close() removed the old folder, this one is nobody's
      this.#shared.removeDir(dir);
      throw new Error(CLOSED_TEXT);
    }
    const old = this.#promptDir;
    this.#promptDir = dir;
    this.#shared.removeDir(old);
    return { applied: true };
  }

  /**
   * The session's credit limit, live (null: none): `options.update`. Resolves { limit }, the tracked limit; rejects
   * with the runtime's refusal (below its minimum, not above the credits used, a runtime without limits), and the
   * tracked limit stays.
   */
  async setCreditLimit(value) {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    let result;
    try {
      result = await this.#session.rpc.options.update(limitPatch(value));
    } catch (e) {
      this.#lostIf(e);
      throw e;
    }
    if (result?.success === false) throw new Error("Copilot did not set the credit limit.");
    if (this.#gone) throw new Error(CLOSED_TEXT);
    this.#carry.limit = value ?? null; // also when the tracked limit is this already: one carried but not set again goes
    this.#setLimit(value ?? null);
    return { limit: this.#limit };
  }

  /** The session's usage so far, as the runtime counts it (usage.getMetrics); null when it cannot be read. */
  async usageMetrics() {
    if (this.#gone) return null;
    try {
      return await this.#session.rpc.usage.getMetrics();
    } catch (e) {
      if (!this.#gone) this.#lostIf(e);
      return null;
    }
  }

  /** `call()`, or the handle's end error when the handle ends first (close, the runtime's end): for the calls that wait
   *  outside the send chain, whose answer a close would otherwise leave pending for ever (a compaction, a command). */
  #untilEnd(call) {
    return new Promise((resolve, reject) => {
      this.#waits.add(reject);
      Promise.resolve()
        .then(call)
        .then(resolve, reject)
        .finally(() => this.#waits.delete(reject));
    });
  }

  /**
   * One of Copilot's slash commands (design 4.3): commands.invoke, and its result shown or sent (sdk-commands.mjs,
   * invokeOutcome). An agent-prompt (a skill) is sent as a prompt through the send chain, with the text the user typed
   * as its displayPrompt, and settles like a prompt; any other result is shown (a chunk, a notice) and resolves
   * "end_turn". A Stop while the command is invoked sends no prompt after it: "cancelled". Rejects with the runtime's
   * error (an unknown command), or when the handle ends.
   */
  async command(name, input = "") {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    // a built-in that acts on the whole shared runtime, or sends prompts on a schedule (sdk-commands.mjs REFUSED)
    const refused = this.#ownCommands.has(name) ? null : refusedText(name);
    if (refused) throw new Error(refused);
    // commands.invoke goes out at once, outside the send chain: a /compact now would be a second model call racing the
    // one Copilot runs for a model switch (also after a Stop ended the wait for it)
    if (this.#compacting) throw new Error(COMPACTING_TEXT);
    const typed = typeof input === "string" ? input : "";
    const stops = this.#stops;
    if (this.#localModel) {
      // a built-in may run a model call (/compact): the pin first, as for a prompt (#pinned)
      if (this.localHold) this.#checkPin({ discover: true });
      await this.#pinned(() => this.#stops === stops);
      if (this.#gone) throw this.#endError();
      if (this.#stops !== stops) return "cancelled";
      if (this.#compacting) throw new Error(COMPACTING_TEXT); // a compaction for a model switch began meanwhile
    }
    let result;
    try {
      result = await this.#untilEnd(() => this.#session.rpc.commands.invoke({ name, ...(typed ? { input: typed } : {}) }));
    } catch (e) {
      this.#lostIf(e);
      throw e;
    }
    const out = invokeOutcome(name, result, typed);
    if (out.refresh) this.#refresh(); // the header shows what the command changed (never rejects)
    if (out.notice) this.#emit("notice", { text: out.notice });
    // no messageId: the line is no stored message (a command other than a skill records nothing)
    if (out.text) this.#emit("update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out.text } });
    if (!out.send) return "end_turn";
    if (this.#stops !== stops) return "cancelled";
    const token = this.#turns.queued(this.#shared.newId());
    if (this.#gone) return token.result; // settled already: the session is closed
    this.#chain = this.#chain.then(() => this.#link(token, out.send)).catch((e) => console.warn(`[sdk] send chain: ${e?.message ?? e}`));
    return token.result;
  }
  /** The session's name (design 4.4): cut to what the SDK takes, so a long name is shortened, not refused; the
   *  title arrives as session.title_changed. Resolves the name as set. */
  async rename(name) {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    const cut = cutName(name);
    if (!cut) throw new Error("The name can't be empty.");
    try {
      await this.#session.rpc.name.set({ name: cut });
    } catch (e) {
      this.#lostIf(e);
      throw e;
    }
    this.#carry.name = cut; // carried to a recreate (design 4.6)
    return cut;
  }

  /** The MCP servers connected again (design 3.7): `mcp.reload()`, whose events (every server pending, then its
   *  status) the window follows, then `mcp.list()` once more, so what an event may have missed is read. Resolves once
   *  both answered (the list's failure is logged, not thrown); rejects with the reload's error. Main refuses it during
   *  a turn. An opened session whose servers never loaded gets only the list, which starts them all: a reload there
   *  starts only the relay [run], and the list after it would wait for the relay a second time (28 s in all when its
   *  port refuses). */
  async reloadMcp() {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    if (!this.#mcpListed) return this.#readMcp();
    try {
      await this.#session.rpc.mcp.reload();
    } catch (e) {
      this.#lostIf(e);
      throw e;
    }
    await this.#readMcp();
  }
  /** The hook files read again (hooks-settings design goal 4): `plugins.reload` with the other parts off. An open
   *  session sees a changed hook file only after it. Rejects with the reload's error. */
  async reloadHooks() {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    try {
      await this.#session.rpc.plugins.reload({ reloadHooks: true, reloadMcp: false, reloadCustomAgents: false, reloadExtensions: false });
    } catch (e) {
      this.#lostIf(e);
      throw e;
    }
  }
  /**
   * The keeper's compaction (design 4.4): history.compact with the keeper's instructions as its customInstructions
   * (no `/compact ` in front: no command is typed). Resolves { success, text }: `success` as the runtime answers it
   * (tokensRemoved 0 is a success too, [run]); `text`, on success, the line the keeper's notice reads (compactedText).
   * Rejects with the runtime's error, or when the handle ends.
   */
  async compact(instructions) {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    const params = typeof instructions === "string" && instructions.trim() ? { customInstructions: instructions } : {};
    if (this.#localModel) {
      // a compaction is a model call: the pin first (#pinned); a Stop while held ends it before it began
      const stops = this.#stops;
      await this.#pinned(() => this.#stops === stops);
      if (this.#gone) throw this.#endError();
      if (this.#stops !== stops) throw new Error("Stopped before the compaction began.");
    }
    let result;
    try {
      result = await this.#untilEnd(() => this.#session.rpc.history.compact(params));
    } catch (e) {
      this.#lostIf(e);
      // refused over the credit limit: no turn says so (session.info), so this does
      if (isLimitError(e)) this.#limitReached("finished");
      throw e;
    }
    const success = result?.success === true;
    return { success, text: success ? compactedText(result) : "" };
  }
  /**
   * Cuts this session's history at `target` (design 7): where history-cut.mjs says on the stored events, by
   * `history.truncate`. The session stays open (task 4.3): the runtime cuts the live session too, and the next turn
   * no longer knows the turns it removed [run]. Resolves { removedUserMessages, plan }: `plan`, the to-do rows the
   * runtime has after the cut as the window shows them (planUpdate's entries), null when nothing was cut or they could
   * not be read. Refused while a turn runs, before the history is read and again before the cut (a prompt, the
   * keeper's ping or a cancel may start during the read). A target that is not found, or a history that cannot be read
   * whole, throws with the session still open and its history as it was; a `history.truncate` that fails closes the
   * handle and throws (the history may be cut or not: the window's reload shows what is stored).
   */
  async truncate(target) {
    this.#refuseCut();
    const { retryMs, timeoutMs, timeoutText } = this.#shared.cut;
    const deadline = Date.now() + timeoutMs;
    let cut;
    try {
      ({ cut } = await bounded(cutOf(this.#lease.client, this.sessionId, target, retryMs), deadline, timeoutText));
    } catch (e) {
      this.#lostIf(e);
      throw e;
    }
    this.#refuseCut(); // the read took a round trip (and maybe the retry's wait): the session stays open
    // no event id: the cut is the end of the history, nothing to remove
    if (!cut.eventId) return { removedUserMessages: cut.removedUserMessages, plan: null };
    // what the translator remembers of messages before the cut must not hide a reply after it (an id seen again).
    // Before the request, not after its answer: a reply that streams meanwhile (a relay prompt does not wait for the
    // cut) would lose its streamed state and be shown twice
    this.#translator.cut();
    try {
      const done = await bounded(Promise.resolve().then(() => this.#session.rpc.history.truncate({ eventId: cut.eventId })), deadline, timeoutText);
      // logged, not shown (design 7): the history is cut
      if (done?.checkpointCleanupFailed) console.warn(`[sdk] truncate: the checkpoint clean-up failed: ${done.checkpointCleanupError ?? "no detail"}`);
    } catch (e) {
      this.#lostIf(e);
      await this.close();
      throw e;
    }
    return { removedUserMessages: cut.removedUserMessages, plan: await this.#planAfterCut() };
  }

  /** The to-do rows after a cut, as the window shows them (planUpdate's entries), and from now on the last list shown:
   *  a reload would show them after its replay (#readState), and the window shows them in place of the plans the cut
   *  removed. null when the call fails or does not answer within configReadMs, or the handle ended meanwhile. */
  async #planAfterCut() {
    const session = this.#session;
    let rows = null;
    const read = Promise.resolve()
      .then(() => session.rpc.plan.readSqlTodos())
      .then(
        (v) => {
          if (Array.isArray(v?.rows)) rows = v.rows;
        },
        (e) => {
          if (this.#gone) return;
          this.#lostIf(e);
          console.warn(`[sdk] plan.readSqlTodos after a cut: ${e?.message ?? e}`);
        },
      );
    await atMost(read, this.#shared.configReadMs);
    if (!rows || this.#gone) return null;
    const { entries } = planUpdate(rows);
    this.#planShown = JSON.stringify(entries);
    return entries;
  }

  /** A cut is refused on a closed handle, and while a prompt is in flight, Copilot runs a turn the app did not start
   *  (`busy`) or a cancel is under way: the stored list must be at rest (design 7). */
  #refuseCut() {
    if (this.#gone) throw new Error(CLOSED_TEXT);
    if (this.#turns.inFlight || this.#busy || this.#gate) throw new Error("Wait until Copilot finishes this turn.");
    // Copilot compacts the history for a model switch (confirmModelSwitch), also after a Stop ended the wait for it
    if (this.#compacting) throw new Error(COMPACTING_TEXT);
    // a model switch question still open: its answer (a "cancel" too) names the target, and a cut that made the
    // conversation fit might let that switch apply (not run); the window's dialog is modal, so this is another caller
    if (this.#confirm) throw new Error(`Answer the question about the switch to ${this.#confirm.name} first.`);
    // the session stays open after a cut (task 4.3): a sub-agent started in a cut turn would go on, and its events and
    // its result would come back to a view and a model that no longer know its task. `busy` does not see it: the turn
    // rules ignore every sub-agent event, and a background task's turn ends while it runs
    if (this.#agents.size) throw new Error("Wait until Copilot's sub-agents have finished.");
  }

  /** The running sub-agents (#agents), from the live events; a `checkpoint: true` record is not news (#track). */
  #trackAgents(event) {
    if (!event || event.checkpoint === true) return;
    const { type, agentId } = event;
    if (type === "session.idle" && !agentId && this.#agents.size) {
      this.#agents.clear();
      this.#emit("agents", { status: "idle" });
      return;
    }
    if (!agentId) return;
    let status;
    if (type === "subagent.started") {
      if (this.#agents.has(agentId)) return;
      this.#agents.add(agentId);
      status = "running";
    } else if (type === "subagent.completed" || type === "subagent.failed") {
      if (!this.#agents.delete(agentId)) return;
      status = type === "subagent.completed" ? "completed" : "failed";
    } else return;
    this.#emit("agents", { agentId, toolCallId: event.data?.toolCallId, status });
  }

  /**
   * Disconnects, gives the lease back and removes the prompt folder; prompts in flight reject. No `exit`. A turnless
   * session (design 4.6) is deleted after the disconnect, on the same lease, bounded and never throwing, and the
   * backend remembers it for a recreate (dropTurnless). Never rejects.
   *
   * A disconnect detaches the session id on the connection, whichever SDK session object sends it: another resume of
   * the id on the same client loses its session with it [run] (design 4.6). So when another handle, or an open under
   * way, holds this session on the same runtime (main drops an open the window closed while it waited for its resume,
   * and the window's next open of the session is under way or done), the lease is only given back: no disconnect, no
   * delete. The SDK session object is left as it is; the client hands the id's events to the newer one. A turnless
   * session is still remembered for a recreate: the other holder may be a resume, which fails for a session without
   * a turn, and the next open must create it again (recreate asks Copilot first whether it stores it meanwhile).
   */
  async close() {
    if (this.#gone) return;
    const heldElsewhere = this.#shared.heldElsewhere(this, this.sessionId, this.#lease.client);
    const turnless = this.#turnless();
    const open = this.#confirm; // a model switch's question nobody answered: answered "cancel" (task 4.1)
    const session = this.#end(new Error(CLOSED_TEXT));
    if (open && session) {
      // sent before the disconnect (or the handover to the handle that holds it too), on the same connection; its
      // answer is not waited for
      const { params } = decisionCall("cancel", open.modelId);
      Promise.resolve()
        .then(() => session.rpc.model.switchTo(params))
        .catch(() => {});
    }
    if (heldElsewhere) {
      if (turnless && this.sessionId) this.#shared.rememberTurnless(this.sessionId, this.#carry);
      this.#lease.release();
      return;
    }
    let deleting = null; // the delete of a turnless session, once it went out (dropTurnless)
    const closing = (async () => {
      if (session) await atMost(this.#shared.detach(this.sessionId, this.#lease.client, session), this.#shared.closeWaitMs);
      if (turnless && session) deleting = this.#shared.dropTurnless(this.sessionId, this.#lease.client);
      if (deleting && !(await atMost(deleting, this.#shared.closeWaitMs))) {
        console.warn(`[sdk] the delete of the session ${this.sessionId}, closed before its first turn, did not answer within ${this.#shared.closeWaitMs} ms`);
      }
      this.#lease.release();
    })();
    if (turnless && session) {
      this.#shared.closing(closing); // a quit waits for it before the runtimes stop (stopAll)
      // remembered now, not once the disconnect answered: an open of the id meanwhile creates it again (recreate),
      // after the disconnect and the delete (a resume would fail: Copilot stores nothing of it)
      this.#shared.rememberTurnless(this.sessionId, this.#carry, closing.then(() => deleting ?? false));
    }
    await closing;
  }

  /** Copilot stores nothing of this session yet (design 4.6). A send under way counts as stored: the runtime may take
   *  it, and store the session, while the handle ends; so does one that went out and was not answered (maybe stored:
   *  the close neither deletes nor remembers such a session, its next open is a resume). */
  #turnless() {
    return !this.#stored && !this.#maybeStored && !this.#underWay;
  }

  /** The end of the handle: nothing is emitted after it. Returns the SDK session for a disconnect. */
  #end(error) {
    this.#gone = true;
    this._endError = error;
    this.#giveUp?.(); // a send() that never answers: its link ends (the prompt is settled below)
    for (const reject of this.#waits) reject(error); // a command or a compaction still waiting rejects with the end
    this.#waits.clear();
    this.#offExit();
    this.#stopRetry();
    this.#wakeHeld(); // the turns held for the pin end: their prompts are settled below
    this.#turns.closed(error);
    this.#agents.clear();
    this.#perms.clear();
    // a question still asked, a plan exit still requested, is answered as cancelled (design 5.1, 5.2): its handler
    // must not wait for ever
    for (const { kind, resolve } of this.#asks.values()) resolve({ ...ASKS[kind].cancelled });
    this.#asks.clear();
    this.#asked.clear(); // the asks a Stop took are answered by its gate, which ends at the end too
    this.#confirm = null; // a model switch's question: close() answered it; after an exit there is nobody to answer
    this.#held = [];
    this.#shared.handles.delete(this);
    this.#shared.removeDir(this.#promptDir);
    return this.#session;
  }

  /** An end the app did not ask for: the runtime's exit, or a shutdown of type error. A turnless session is
   *  remembered for a recreate (its folder may stay: a create with its id goes over it, design 4.6), not deleted. */
  #ended(end, { error = new Error(endText(end)), disconnect = false } = {}) {
    if (this.#gone) return;
    if (this.#turnless() && this.sessionId) this.#shared.rememberTurnless(this.sessionId, this.#carry);
    const session = this.#end(error);
    if (disconnect && session) Promise.resolve().then(() => session.disconnect()).catch(() => {});
    this.#lease.release();
    this.#emit("exit", { code: end?.code ?? null, signal: end?.signal ?? null, stderr: end?.stderr ?? "" }, { always: true });
  }

  /** Internal to the backend: quitting, the runtimes are stopped next. A turnless session is closed, so it is deleted
   *  as by a close (design 4.6); any other is dropped: no disconnect, no `exit`. */
  _quit() {
    if (this.#gone) return Promise.resolve();
    if (this.#turnless()) return this.close();
    this.#end(new Error(CLOSED_TEXT));
    this.#lease.release();
    return Promise.resolve();
  }
}

// ---- history (design section 7) ----------------------------------------------------------------------------------

const PAGE_MAX = 1000; // events per page of readPersistedEvents (its largest)
const PAGES_MAX = 10_000; // a cursor that never ends must not read for ever: the read then counts as not whole
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nonEmpty = (v) => (typeof v === "string" && v.trim() ? v : null);

/** The stored events of a session: every page of `sessions.readPersistedEvents`, read forward, joined by
 *  completeSnapshot, which refuses a snapshot that is not whole (an expired cursor, a read that stopped early). */
async function readStored(client, sessionId) {
  const pages = [];
  let cursor;
  while (pages.length < PAGES_MAX) {
    const page = await client.rpc.sessions.readPersistedEvents({ sessionId, max: PAGE_MAX, ...(cursor !== undefined ? { cursor } : {}) });
    pages.push(page);
    // the next page only on the runtime's word and with a new cursor; anything else ends the read, completeSnapshot says why
    if (page?.cursorStatus !== "ok" || page.hasMore !== true || typeof page.cursor !== "string" || page.cursor === cursor) break;
    cursor = page.cursor;
  }
  return completeSnapshot(pages);
}

// What sessions.readPersistedEvents answers for a session Copilot has stored nothing of, after the JSON-RPC layer's
// "Request ... failed with message: ", followed by the id. Measured on CLI 1.0.119 with SDK 2.0.1 (free calls,
// 2026-12-04): the same words for a session without a turn (open, disconnected or deleted), for a session named at
// its create while it is open, and for an id Copilot never had; a session named at its create answers after its
// disconnect. Only these words let the backend create a remembered session again (design 4.6): a create over a
// stored session replaces its history [run].
const NO_JOURNAL_TEXT = "Persisted event journal is unavailable for session ";

/**
 * Whether Copilot stores `sessionId` now (design 4.6, the recreate's check): true when its persisted events answer,
 * false when the call fails with exactly the measured words for this id (NO_JOURNAL_TEXT). Any other failure (a
 * lost connection, other words, no answer by `deadline`) throws: nobody can say, so nothing may be created over it.
 */
async function storedNow(client, sessionId, deadline, timeoutText) {
  try {
    await bounded(Promise.resolve().then(() => client.rpc.sessions.readPersistedEvents({ sessionId, max: 1 })), deadline, timeoutText);
    return true;
  } catch (e) {
    if (String(e?.message ?? "").endsWith(`${NO_JOURNAL_TEXT}${sessionId}`)) return false;
    throw e;
  }
}

/** Where `target` cuts the stored history of `sessionId` (history-cut.mjs cutAt): { cut, events }. Main refuses a cut
 *  while a turn runs, so the list is at rest; a target that is not found is looked for once more after `retryMs`, then
 *  the error is today's "not found" (design 7). */
async function cutOf(client, sessionId, target, retryMs) {
  const events = await readStored(client, sessionId);
  try {
    return { cut: cutAt(events, target), events };
  } catch (e) {
    if (e?.code !== "ECUTNOTFOUND") throw e;
  }
  await sleep(retryMs);
  const again = await readStored(client, sessionId);
  return { cut: cutAt(again, target), events: again };
}

/** A session's entry in Copilot's list (`rpc.sessions.list`, the source of the sidebar), undefined when it is not
 *  listed; null when the list cannot be read. */
async function listEntry(client, sessionId) {
  try {
    const { sessions } = await client.rpc.sessions.list({ source: "local" });
    return (Array.isArray(sessions) ? sessions : []).find((s) => s?.sessionId === sessionId);
  } catch (e) {
    console.warn(`[sdk] the session list: ${e?.message ?? e}`);
    return null;
  }
}

/** What a session's options call on its handle (sessionOptions): its events, the questions of the agent (design 5.1)
 *  and the plan-mode exit requests (5.2), at every create, resume and recreate. */
const handleCalls = (handle) => ({ onEvent: (e) => handle._event(e), onPermission: (r) => handle._permissionRequest(r), onUserInput: (r) => handle._userInput(r), onExitPlanMode: (r) => handle._exitPlanMode(r) });

/**
 * @param {object} deps
 * @param {object} deps.runtime           createCopilotRuntime(): acquire(command), stopAll()
 * @param {() => { command: string, source: string }} deps.settingsCommand  the command of the session list
 * @param {string} deps.promptRoot        the folder of the per-session prompt folders (see session-prompts.mjs)
 * @param {number} [deps.startTimeoutMs]  how long a runtime's start and a create may take
 * @param {string} [deps.setupTimeoutText] the error of a caller's deadline (a delegated child's setup)
 * @param {number} [deps.cancelWaitMs]    how long Stop waits for the send() under way (design 4.2: 5 s), and then for queue.clear() and abort() each
 * @param {number} [deps.closeWaitMs]     how long close() waits for the disconnect
 * @param {number} [deps.checkInUseMs]    how long an open waits for checkInUse before it goes on without the notice
 * @param {number} [deps.configReadMs]    how long a read of the config options waits for its calls (start(), a set)
 * @param {() => string} [deps.newId]     a new clientTurnId
 * @param {number} [deps.cutRetryMs]      how long a cut whose message is not found waits to read the history again
 *                                        (design 7: 500 ms)
 * @param {() => { enabled: boolean }} [deps.localModels]  whether a session looks for local Ollama models (asked once
 *                                        per create or resume; default off)
 * @param {(d: { at: number, found: boolean, models: { id: string, name: string, contextWindow: number | null }[] }) => void} [deps.onLocalDiscovery]
 *                                        the end of each discovery chain that ran
 * @param {number} [deps.localRetryMs]    how often a session held for its pinned local model looks for it again while a
 *                                        turn waits (design 2026-12-05-ollama-local-models, 5.2)
 */
export function createSdkBackend({
  runtime,
  settingsCommand,
  promptRoot,
  startTimeoutMs = 60_000,
  setupTimeoutText = "Copilot did not answer in time.",
  cancelWaitMs = 5000,
  closeWaitMs = 2000,
  checkInUseMs = 5000,
  configReadMs = 10_000,
  newId = randomUUID,
  cutRetryMs = 500,
  localModels = () => ({ enabled: false }),
  onLocalDiscovery = () => {},
  localRetryMs = LOCAL_RETRY_MS,
}) {
  const START_TIMEOUT_TEXT = `Copilot did not answer within ${startTimeoutMs / 1000} seconds.`;
  const shared = {
    newId,
    cut: { retryMs: cutRetryMs, timeoutMs: startTimeoutMs, timeoutText: START_TIMEOUT_TEXT }, // the handle's truncate
    cancelWaitMs,
    closeWaitMs,
    configReadMs,
    promptRoot,
    localModels,
    onLocalDiscovery,
    localRetryMs,
    handles: new Set(),
    removeDir(dir) {
      try {
        dir?.remove();
      } catch (e) {
        console.warn(`[session-prompts] could not remove ${dir.dir}: ${e.message}`); // it goes at the next start
      }
    },
    // the sessions closed (or ended) in this run before their first turn, which an open creates again (design 4.6):
    // id -> { carry: what the handle carried, deleting: its delete, settled true or false (never rejects) }
    turnless: new Map(),
    closings: new Set(), // the closes of turnless handles under way: a quit waits for them (stopAll)
    // a disconnect detaches the session id on the connection, not the SDK session object that sends it [run] (design
    // 4.6): the opens of a known id under way (handle -> session id; resume, recreate), and the disconnects under way
    // (session id -> client -> its promise), so that a close leaves another holder alone and an open does not ask
    // while a detach of its id on its runtime is still on the way
    opening: new Map(),
    detaching: new Map(),
    /** Whether a handle other than `self`, or an open under way, holds `sessionId` on `client`. */
    heldElsewhere(self, sessionId, client) {
      if (!sessionId) return false;
      for (const h of shared.handles) if (h !== self && !h.exited && h.sessionId === sessionId && h._client === client) return true;
      for (const [h, id] of shared.opening) if (h !== self && id === sessionId && h._client === client) return true;
      return false;
    },
    /** `session.disconnect()`, known while it is under way (detached). Rejects as the disconnect does. */
    detach(sessionId, client, session) {
      const done = Promise.resolve().then(() => session.disconnect());
      let byClient = shared.detaching.get(sessionId);
      if (!byClient) shared.detaching.set(sessionId, (byClient = new Map()));
      byClient.set(client, done);
      const forget = () => {
        if (byClient.get(client) === done) byClient.delete(client);
        if (!byClient.size && shared.detaching.get(sessionId) === byClient) shared.detaching.delete(sessionId);
      };
      done.then(forget, forget);
      return done;
    },
    /** The end of a disconnect of `sessionId` on `client` under way (a failed one ended too), at once when there is
     *  none. Bounded by the open's own `deadline` only: an open that asked while the detach is on its way would lose
     *  its session to it [run] (design 4.6), so it fails with the start's timeout instead. */
    detached(sessionId, client, deadline) {
      const done = shared.detaching.get(sessionId)?.get(client);
      return done ? bounded(done.catch(() => {}), deadline, START_TIMEOUT_TEXT) : Promise.resolve();
    },
    rememberTurnless(sessionId, carry, deleting = Promise.resolve(false)) {
      shared.turnless.set(sessionId, { carry: { name: carry.name, sets: [...carry.sets], limit: carry.limit }, deleting });
    },
    /** A turnless handle was closed: its session is deleted on the handle's own lease (the deleteSession of `delete`).
     *  Settles true or false, never rejects: a failure is logged. The close remembered the id already (rememberTurnless,
     *  with this delete as its `deleting`): Copilot stores nothing of it, and a create with its id goes over a folder
     *  that stayed [run]. */
    dropTurnless(sessionId, client) {
      return Promise.resolve()
        .then(() => client.deleteSession(sessionId))
        .then(
          () => true,
          (e) => {
            console.warn(`[sdk] could not delete the session ${sessionId}, closed before its first turn: ${e?.message ?? e}`);
            return false;
          },
        );
    },
    closing(promise) {
      shared.closings.add(promise);
      promise.finally(() => shared.closings.delete(promise)).catch(() => {});
    },
  };

  /** A lease of the command's runtime; a start that fails is worded by startFailureText. `retry`:
   *  the user asked for this start, so a failed start the runtime module still holds is tried again (acquire). */
  async function lease({ command, source }, { retry = false } = {}) {
    try {
      return await (retry ? runtime.acquire(command, { retry: true }) : runtime.acquire(command));
    } catch (e) {
      const message = String(e?.message ?? e);
      const exitCode = Number(/exit code (\d+)/.exec(message)?.[1]);
      const detail = e?.detail ? message.replace(/^Could not start "[\s\S]*?": /, "") : message;
      throw Object.assign(
        new Error(
          startFailureText({
            command,
            source,
            detail,
            notFound: isNotFoundExit({ exitCode }),
            stopped: Number.isFinite(exitCode),
            protocol: e?.protocolMismatch ? (e.protocolSide ?? true) : false,
            login: needsLogin(e),
            loginHint: LOGIN_HINT,
            generalHint: "If GitHub Copilot CLI is installed, check that you are signed in (`copilot login` in a terminal). Otherwise install it.",
          }),
        ),
        { startFailure: true, needsLogin: needsLogin(e) },
      );
    }
  }

  /** What create and open share: the lease, the relay (asked once the runtime runs, as main expects), the prompt
   *  folder and the handle (`stored`, `carry`: see SdkSession). `lease`: one the caller took of the same command
   *  already (the recreate's check); it is the handle's from here on, given back on a failure as one taken here.
   *  `timeoutText`: the words of a lease that misses `deadline` (a caller's deadline has its own, setupTimeoutText). */
  async function prepare({ cwd, command = settingsCommand(), promptText, relay, tier, tierOf, localPin = null, retry = false }, { deadline, timeoutText = START_TIMEOUT_TEXT, replay, stored = false, carry = null, lease: taken = null }) {
    const held = taken ?? (await bounded(lease(command, { retry }), deadline, timeoutText, (l) => l.release()));
    let promptDir = null;
    try {
      const server = typeof relay === "function" ? relay() : (relay ?? null);
      if (promptText) {
        try {
          promptDir = writePromptDir(promptRoot, promptText);
        } catch (e) {
          throw Object.assign(new Error(`Could not write this session's prompt to ${promptRoot}: ${e.message}`), { startFailure: true });
        }
      }
      const handle = new SdkSession(shared, held, { cwd, promptDir, relayOn: Boolean(server), replay, stored, carry, tier, tierOf, localPin });
      handle._command = command; // a history call on this session takes a lease of its runtime (onHistoryLease)
      return { lease: held, handle, server, promptDir };
    } catch (e) {
      shared.removeDir(promptDir);
      held.release();
      throw e;
    }
  }

  /** The create or resume call; a failure gives everything back, a lost connection is told. `sessionId`: the id a
   *  resume or a recreate opens, known before the call: the open counts as a holder of it on its runtime while it is
   *  under way, and it asks only once a disconnect of that id on the runtime has ended (heldElsewhere, detached),
   *  within `deadline`, the call's own bound. */
  async function open(prepared, call, sessionId = null, deadline = null) {
    const { lease: held, handle, promptDir } = prepared;
    if (sessionId) shared.opening.set(handle, sessionId);
    try {
      if (sessionId) await shared.detached(sessionId, held.client, deadline);
      const session = await call();
      if (handle.exited) {
        // the runtime ended while the call was under way and it answered all the same: nobody will hold that session
        Promise.resolve().then(() => session?.disconnect()).catch(() => {});
        throw handle._endError ?? new Error(CLOSED_TEXT);
      }
      handle._attach(session);
      shared.handles.add(handle);
      return handle;
    } catch (e) {
      if (isLostConnection(e)) held.lost();
      shared.removeDir(promptDir);
      if (!handle.exited) held.release(); // an ended handle gave its lease back already (#ended)
      throw e;
    } finally {
      shared.opening.delete(handle);
    }
  }

  /** The disconnect of a create or resume that answered after its bound (nobody holds it), unless another handle or
   *  open holds its id on the same runtime: a disconnect would end theirs (close). */
  const lateFor = (handle, client) => (s) => {
    if (shared.heldElsewhere(handle, s?.sessionId, client)) return;
    shared.detach(s.sessionId, client, s).catch(() => {});
  };

  /**
   * An open of a session this backend closed (or saw end) before its first turn, in this run (design 4.6): Copilot
   * has nothing stored to resume, so the session is created again with the same id, on the lease of the command it is
   * opened with and with the open's options (tier, prompt, relay). Its start() sets again what the handle carried and
   * replays nothing; the new handle is turnless again. The close's delete is awaited first: one that landed after the
   * create would remove the new session. Then, on the open's lease and within its bound, Copilot is asked whether it
   * stores the session after all (storedNow), because a create over a stored session replaces its history [run]: when
   * it does, the id is forgotten and the session resumed; when it answers the measured words of a session it has
   * nothing of, the session is created; any other answer fails the open and creates nothing. A failure leaves the id
   * remembered (unless Copilot said it stores the session), so a later open tries again.
   */
  async function recreate(params, closed) {
    const { sessionId, command = settingsCommand() } = params;
    shared.turnless.delete(sessionId); // claimed: a second open meanwhile takes the resume, which fails as before
    const deadline = Date.now() + startTimeoutMs;
    let held = null;
    let stored = false;
    try {
      await bounded(closed.deleting, deadline, START_TIMEOUT_TEXT);
      held = await bounded(lease(command, { retry: params.retry === true }), deadline, START_TIMEOUT_TEXT, (l) => l.release());
      try {
        stored = await storedNow(held.client, sessionId, deadline, START_TIMEOUT_TEXT);
      } catch (e) {
        if (isLostConnection(e)) held.lost();
        throw new Error(`Copilot did not say whether it has kept this session, so it was not opened: ${e?.message ?? e}`);
      }
      const taken = held;
      held = null; // from here on the handle's: prepare and open give it back on a failure
      if (stored) {
        console.warn(`[sdk] the session ${sessionId}, closed before its first turn, is stored after all: it is resumed`);
        return await resume(params, taken);
      }
      const prepared = await prepare(params, { deadline, replay: false, carry: closed.carry, lease: taken });
      const { handle } = prepared;
      // no name: a name at create makes Copilot store the session [run]; the carried one is set by name.set
      const options = { ...sessionOptions({ cwd: params.cwd, relay: prepared.server, promptDir: prepared.promptDir?.dir, tier: params.tier, ...handleCalls(handle), create: true }), sessionId };
      return await open(prepared, () => bounded(taken.client.createSession(options), deadline, START_TIMEOUT_TEXT, lateFor(handle, taken.client)), sessionId, deadline);
    } catch (e) {
      held?.release();
      if (!stored && !shared.turnless.has(sessionId)) shared.turnless.set(sessionId, closed);
      throw e;
    }
  }

  /** The resume of an existing session: checkInUse (a notice, and the open goes on: O2), then resumeSession; its
   *  start() replays the stored history. `taken`: a lease of the open's command the caller holds already (prepare). */
  async function resume(params, taken = null) {
    const prepared = await prepare(params, { replay: true, lease: taken });
    const { handle, lease: held } = prepared;
    try {
      // bounded: all it can add is a notice
      const ask = Promise.resolve().then(() => held.client.rpc.sessions.checkInUse({ sessionIds: [params.sessionId] }));
      const { inUse } = await bounded(ask, Date.now() + checkInUseMs, `no answer within ${checkInUseMs} ms`);
      if (Array.isArray(inUse) && inUse.includes(params.sessionId)) handle._notice(IN_USE_TEXT);
    } catch (e) {
      console.warn(`[sdk] checkInUse: ${e?.message ?? e}`); // only the notice is lost
    }
    const options = sessionOptions({ cwd: params.cwd, relay: prepared.server, promptDir: prepared.promptDir?.dir, tier: params.tier, ...handleCalls(handle) });
    // bounded like a create: main has no handle until the resume answers, so nothing could close a resume that
    // hangs. The history is read by start()
    // (getEvents()), which Close ends. A resume that answers after the bound is disconnected. The bound covers the
    // wait for a disconnect of the id still on its way (open).
    const deadline = Date.now() + startTimeoutMs;
    return open(prepared, () => bounded(held.client.resumeSession(params.sessionId, options), deadline, START_TIMEOUT_TEXT, lateFor(handle, held.client)), params.sessionId, deadline);
  }

  /** `work(client)` on a lease for a history call (design 4.1): the runtime of the session when it is open here, else
   *  that of `command`, the session's own command as main resolves it to open the session (a fork or delete of a
   *  session that is not open), else the Settings command's. Bounded like a start, so a call that hangs cannot hold
   *  main's history guards for ever; a lost connection is told, the lease given back. */
  async function onHistoryLease(sessionId, command, work) {
    const open = [...shared.handles].find((h) => h.sessionId === sessionId && !h.exited);
    const own = typeof command?.command === "string" && command.command ? command : null;
    const deadline = Date.now() + startTimeoutMs; // the lease and the calls together (main's delete guard waits for it)
    const held = await bounded(lease(open?._command ?? own ?? settingsCommand()), deadline, START_TIMEOUT_TEXT, (l) => l.release());
    try {
      return await bounded(Promise.resolve().then(() => work(held.client)), deadline, START_TIMEOUT_TEXT);
    } catch (e) {
      if (isLostConnection(e)) held.lost();
      throw e;
    } finally {
      held.release();
    }
  }

  return {
    needsLogin,
    /** Every handle's prompt() takes { steer }: Copilot's own queue for a message typed during a turn (design 4.2); the window offers the owner's option (task 4.7). */
    steering: true,

    /** Copilot's session list, by `rpc.sessions.list` with the lease of the Settings command (design 4.1). */
    async listSessions() {
      const held = await lease(settingsCommand());
      try {
        // bounded: a list that hangs would hold the lease (and the runtime) for ever
        const listing = Promise.resolve().then(() => held.client.rpc.sessions.list({ source: "local" }));
        const { sessions } = await bounded(listing, Date.now() + startTimeoutMs, START_TIMEOUT_TEXT);
        return { sessions: sessionEntries(sessions), complete: true };
      } catch (e) {
        if (isLostConnection(e)) held.lost();
        throw e;
      } finally {
        held.release();
      }
    },

    /** A new session. `params`: { cwd, command ({ command, source }), tier, tierOf?, promptText, name?, relay ({ url,
     *  headers } | null, or a function that gives it once the runtime runs), deadline? }. `tier` is the effective
     *  tier the session starts with; `tierOf(sessionId)` reads the one main stores later (a set, Settings), for the
     *  switches and the `tier` event (design 4.5). `localPin`: the local model main keeps for the session (its
     *  selection id, or null): no turn runs on another model until the owner picks one (design
     *  2026-12-05-ollama-local-models, 5.2; #pinned). `retry`: the user asked for this start (the New session
     *  dialog's Start): a failed start the runtime module holds is tried again (lease). Events that arrive before the
     *  create answers are held until start(). */
    async createSession(params) {
      const deadline = params.deadline ?? Date.now() + startTimeoutMs;
      const text = params.deadline != null ? setupTimeoutText : START_TIMEOUT_TEXT;
      // a session named at create (a delegated child) is stored from the start: listed and resumed without a turn [run]
      const prepared = await prepare(params, { deadline, timeoutText: text, replay: false, stored: Boolean(cutName(params.name)) });
      const { handle, lease: held } = prepared;
      const options = sessionOptions({ cwd: params.cwd, relay: prepared.server, promptDir: prepared.promptDir?.dir, tier: params.tier, name: params.name, ...handleCalls(handle), create: true });
      // a create that answers after the deadline: nobody holds that session, it is disconnected
      return open(prepared, () => bounded(held.client.createSession(options), deadline, text, (s) => Promise.resolve().then(() => s.disconnect()).catch(() => {})));
    },

    /** An existing session: checkInUse (a notice, and the open goes on: O2), then the resume. Its start() replays
     *  the stored history. `params` as createSession's, with `sessionId` and without `deadline`. A session this
     *  backend closed before its first turn is created again instead, unless Copilot stores it after all (recreate,
     *  design 4.6); any other id is resumed, and a resume Copilot refuses stays a failure. */
    async openSession(params) {
      const closed = shared.turnless.get(params.sessionId);
      if (closed) return recreate(params, closed);
      return resume(params);
    },

    /** What a cut at `target` would remove, for the confirm dialog: { removedUserMessages, removedEvents }. Read-only;
     *  throws for a target that is not in the history. `command`: the session's own (see onHistoryLease). */
    countFrom(sessionId, target, { command = null } = {}) {
      return onHistoryLease(sessionId, command, async (client) => {
        const { cut } = await cutOf(client, sessionId, target, cutRetryMs);
        return { removedUserMessages: cut.removedUserMessages, removedEvents: cut.removedEvents };
      });
    },

    /** A copy of the history before the cut at `target`, as a new session named "Fork of <title>" (design 7): { sessionId,
     *  cwd, name, prefill }. The runtime copies the files; the source stays as it is. `cwd` and `name` are what main
     *  knows of the source (its folder, the title it shows); without them the folder of the stored session.start and
     *  the title of Copilot's list are taken, and "session" when there is none.
     *  `command`: the session's own, whose runtime makes the fork when the session is not open (onHistoryLease). */
    fork(sessionId, target, { cwd = null, name = null, command = null } = {}) {
      return onHistoryLease(sessionId, command, async (client) => {
        const { cut, events } = await cutOf(client, sessionId, target, cutRetryMs);
        let title = nonEmpty(name);
        if (!title) {
          const entry = await listEntry(client, sessionId);
          title = nonEmpty(entry?.name) ?? nonEmpty(entry?.summary) ?? "session";
        }
        // cut as a name the SDK takes (rename cuts the same way, design 4.4)
        const forkName = cutName(`Fork of ${title}`);
        const res = await client.rpc.sessions.fork({ sessionId, ...(cut.eventId ? { toEventId: cut.eventId } : {}), name: forkName });
        if (!nonEmpty(res?.sessionId)) throw new Error("Copilot did not name the new session.");
        return { sessionId: res.sessionId, cwd: nonEmpty(cwd) ?? nonEmpty(events[0]?.data?.context?.cwd), name: forkName, prefill: cut.prefill };
      });
    },

    /** Removes the session for good (design 7): Copilot removes its folder and its rows of session-store.db. Main has
     *  closed an open handle first. Resolves to nothing: Copilot leaves nothing behind. A delete
     *  that fails for a session Copilot no longer lists counts as done, as a session without a folder did. `command`:
     *  the session's own, whose runtime deletes it (main closed it, so no handle names it; onHistoryLease). A
     *  deleted session is not created again by a later open (recreate). */
    delete(sessionId, { command = null } = {}) {
      shared.turnless.delete(sessionId);
      return onHistoryLease(sessionId, command, async (client) => {
        try {
          await client.deleteSession(sessionId);
        } catch (e) {
          if (isLostConnection(e) || (await listEntry(client, sessionId)) !== undefined) throw e;
        }
      });
    },

    /** For tests: the handles the backend still holds (a closed or ended one is not among them). */
    _openCount: () => shared.handles.size,

    /** Quitting: every handle is dropped (prompts in flight reject, prompt folders go), then the runtimes stop. A
     *  turnless session is closed and deleted first, as by a close (design 4.6); the runtimes stop once those closes,
     *  and those main started, are done, or after closeWaitMs. */
    async stopAll() {
      for (const handle of [...shared.handles]) handle._quit();
      if (shared.closings.size) await atMost(Promise.all([...shared.closings]), closeWaitMs);
      await runtime.stopAll();
    },
  };
}
