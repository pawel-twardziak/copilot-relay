// The broker's own Copilot sessions (the web page's form, `startupSessions`) on @microsoft/copilot-sdk
// (docs/superpowers/specs/2026-12-03-broker-sdk-agent-design.md, section 5). An SdkAgent has the events and methods of
// the ACP agent it replaces, so server.mjs only builds, names and wires it:
//
//   status { state: "idle" | "working" | "exited", sessionId?, code? }   update (a session update)
//   queue (the agent's queue length)   turn_end ("end_turn" | "cancelled")   error (an Error)   log (a line, "\n" at the end)
//   permission { reqId, toolCall, options, relay, tool? }   permission_done { reqId }   notice (a text)
//
//   start()  enqueue(text)  answerPermission(reqId, optionId)  cancel()  stop()
//
// The SDK's events are read by the app's own pure modules (electron/backend/): the translator, the turn rules and the
// permission decisions; nothing of them is copied here. The runtime process is shared by every agent of the broker
// (one createCopilotRuntime, made in server.mjs); an agent holds a lease on it while its session lives.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createTranslator } from "../electron/backend/sdk-events.mjs";
import { isLostConnection } from "../electron/backend/sdk-options.mjs";
import { decide, RELAY_SERVER, resultFor } from "../electron/backend/sdk-permissions.mjs";
import { createTurns } from "../electron/backend/sdk-turns.mjs";
import { isRelayTool } from "../electron/delegation.mjs";

/** The name the runtime is told for the broker's sessions (the app's is "copilot-relay-desktop"). */
export const CLIENT_NAME = "copilot-relay-broker";
const CLOSED_TEXT = "The session was closed.";
const NO_ANSWER_TEXT = "Copilot did not answer the message.";
const OWNER_KEY = "github.com/copilot";

/**
 * `autoApproveTools` of relay.config.json as the agent's relay cards name a tool (`tool`, the bare name). A name may
 * also be written as the card's title (`relay-<tool>`), which today's rule took. `notRelay`: the names that are no
 * relay tool, and so never approve anything (the broker warns about them at start).
 */
export function autoApproveNames(list) {
  const names = new Set();
  const notRelay = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const name = typeof entry === "string" ? entry.trim().replace(/^relay-/, "") : "";
    if (name && isRelayTool(`relay-${name}`)) names.add(name);
    else notRelay.push(String(entry));
  }
  return { names, notRelay };
}

/** At most `ms`, then go on, whatever `promise` does; the timer keeps no process alive. */
function atMost(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(() => {}, () => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
      // not unref()ed: a Stop that waits for its bound must keep the process (and a test run) alive until it ends
    }),
  ]).finally(() => clearTimeout(timer));
}

const STDERR_SHOWN = 1000; // the end of the runtime's stderr that an exit's error carries

/** The words of a runtime that ended under the session: the exit, then the end of its stderr. */
function endText({ code = null, signal = null, stderr = "" } = {}) {
  const head = `Copilot stopped${signal ? ` (${signal})` : code != null ? ` (exit code ${code})` : ""}.`;
  const tail = String(stderr ?? "").trim().slice(-STDERR_SHOWN);
  return tail ? `${head}\n${tail}` : head;
}

const asError = (e) => (e instanceof Error ? e : new Error(String(e)));
const ownerOf = (update) => update?._meta?.[OWNER_KEY]?.agentId ?? null;

export class SdkAgent extends EventEmitter {
  #runtime;
  #command;
  #model;
  #relayUrl;
  #newId;
  #cancelWaitMs;
  #settleWaitMs;
  #lease = null;
  #offExit = () => {};
  #session = null;
  #translator = createTranslator();
  #turns;
  #queue = []; // the agent's own queue: one prompt is with the runtime at a time
  #active = null; // the prompt sent, until it settles (a token of the turn rules)
  #sendUnderWay = null; // its send(): never rejects
  #cancelling = false;
  #closed = false; // stop() or the exit: nothing is sent, no turn_end, error or status for a prompt
  #lost = false; // a call found the connection gone: the runtime is being stopped, the exit follows
  #lostOutcome = null; // the outcome of the prompt that settled while #lost: reported if the runtime is not stopped
  #starting = null;
  #startEnd = null; // the runtime ended while the session was being created
  #held = []; // events that came before createSession answered
  #perms = new Map(); // reqId -> { requestId, decided }: the cards shown and not answered
  #state = null; // the state last emitted

  /**
   * @param {object} o
   * @param {string} o.name        the session's name (reqIds are made of it)
   * @param {string} [o.role]      the role text, given to the session as an appended system message
   * @param {string} o.cwd         the session's folder
   * @param {string} [o.model]     a model id; none: the account's default
   * @param {{ url: string }} o.relay  the relay's MCP endpoint of this session
   * @param {object} o.runtime     createCopilotRuntime(): acquire(command)
   * @param {string} [o.command]   the Copilot command of the runtime
   * @param {number} [o.cancelWaitMs]  how long Stop waits for the send() under way (design 5.6: 5 s)
   * @param {number} [o.settleWaitMs]  how long Stop waits for the prompt to settle after the abort (5 s)
   * @param {() => string} [o.newId]   a new clientTurnId
   */
  constructor({ name, role = "", cwd, model, relay, runtime, command = "copilot", cancelWaitMs = 5000, settleWaitMs = 5000, newId = randomUUID }) {
    super();
    this.name = name;
    this.role = role;
    this.cwd = cwd;
    this.sessionId = null;
    this.#runtime = runtime;
    this.#command = command;
    this.#model = typeof model === "string" && model.trim() ? model.trim() : null;
    this.#relayUrl = relay?.url;
    this.#newId = newId;
    this.#cancelWaitMs = cancelWaitMs;
    this.#settleWaitMs = settleWaitMs;
    this.#turns = createTurns({
      onSettle: (token, outcome) => this.#settled(token, outcome),
      onNotice: (text) => this.#emit("notice", text),
      onBusy: () => this.#show(),
    });
  }

  /** The session's options (design 5.1). */
  #options() {
    return {
      clientName: CLIENT_NAME,
      workingDirectory: this.cwd,
      enableConfigDiscovery: true,
      ...(this.#model ? { model: this.#model } : {}),
      events: { streaming: true, includeSubAgentStreamingEvents: false, onEvent: (e) => this.#onEvent(e) },
      // every request is decided from its permission.requested event and answered by RPC (the app's design, section 5)
      permissions: { onRequest: () => ({ kind: "no-result" }) },
      mcp: { servers: { [RELAY_SERVER]: { type: "http", url: this.#relayUrl, headers: {}, tools: ["*"] } } },
      ...(this.role ? { systemMessage: { mode: "append", content: this.role } } : {}),
    };
  }

  /** A lease on the runtime and a new session. Rejects when either fails, or when stop() came first; then nothing is
   *  left held. Messages enqueued meanwhile are sent once it resolves. */
  start() {
    this.#starting ??= this.#start();
    return this.#starting;
  }

  async #start() {
    if (this.#closed) throw new Error(CLOSED_TEXT);
    const lease = await this.#runtime.acquire(this.#command);
    if (this.#closed) {
      lease.release();
      throw new Error(CLOSED_TEXT);
    }
    this.#lease = lease;
    this.#offExit = lease.onExit((end) => this.#runtimeEnded(end));
    let session;
    try {
      session = await lease.client.createSession(this.#options());
    } catch (e) {
      // a connection lost while the runtime lives: stopped, so that every session on it hears the end
      if (!this.#startEnd && !this.#closed && isLostConnection(e)) lease.lost();
      this.#offExit();
      lease.release();
      throw this.#startEnd ? new Error(endText(this.#startEnd)) : e;
    }
    if (this.#closed || this.#startEnd) {
      this.#offExit();
      if (!this.#startEnd) Promise.resolve().then(() => session.disconnect()).catch((e) => this.#log(`disconnect after a stop during the start: ${e?.message ?? e}`));
      lease.release();
      throw new Error(this.#startEnd ? endText(this.#startEnd) : CLOSED_TEXT);
    }
    this.#session = session;
    this.sessionId = session.sessionId ?? null;
    for (const event of this.#held.splice(0)) {
      if (this.#closed) break;
      this.#handle(event);
    }
    this.#show({ sessionId: this.sessionId });
    this.#pump();
    return this.sessionId;
  }

  /** Queues a prompt; false once the session is closed (the registry then keeps the message in the inbox). */
  enqueue(text) {
    if (this.#closed || this.#lost) return false; // lost: the exit follows, the message would be dropped there
    this.#queue.push(String(text ?? ""));
    this.#emit("queue", this.#queue.length);
    this.#pump();
    return true;
  }

  /**
   * Answers a card: true when the answer is sent. False for an unknown reqId and for an option the card did not offer
   * (the request stays open, its card stays). `optionId` null (the page's Cancel) rejects.
   */
  answerPermission(reqId, optionId) {
    const entry = this.#perms.get(reqId);
    if (!entry || this.#closed) return false;
    const result = resultFor(entry.decided, optionId);
    if (!result) return false;
    this.#perms.delete(reqId);
    const session = this.#session;
    Promise.resolve()
      .then(() => session.rpc.permissions.handlePendingPermissionRequest({ requestId: entry.requestId, result }))
      .then(
        // the request was completed meanwhile (a Stop, a hook): nothing to do ([run])
        (answer) => answer?.success === false && this.#log(`the answer to ${reqId} came too late`),
        (e) => this.#fail(e),
      );
    return true;
  }

  /**
   * Stop (design 5.6): the runtime's queue is cleared and the turn aborted; the agent's own queue is kept and goes on
   * once the Stop is through. Does nothing before the session exists, after a close, and while another Stop runs.
   * Never rejects.
   */
  cancel() {
    if (!this.#session || this.#closed || this.#cancelling) return Promise.resolve();
    this.#cancelling = true;
    return this.#cancelSteps()
      .catch((e) => this.#log(`stop: ${e?.stack ?? e}`))
      .finally(() => {
        this.#cancelling = false;
        this.#pump();
      });
  }

  async #cancelSteps() {
    const session = this.#session;
    this.#turns.cancelling();
    if (this.#sendUnderWay) await atMost(this.#sendUnderWay, this.#cancelWaitMs);
    if (this.#closed) return;
    const cleared = await Promise.resolve()
      .then(() => session.rpc.queue.clear())
      .then(() => true, (e) => (this.#fail(e), false));
    if (this.#closed) return;
    if (cleared) this.#turns.queueCleared();
    await Promise.resolve()
      .then(() => session.abort())
      .catch((e) => this.#fail(e));
    const token = this.#active;
    if (!token || this.#closed) return;
    await atMost(token.result, this.#settleWaitMs);
    if (this.#closed || this.#active !== token) return;
    // The Stop did not settle the prompt: a send() that never answered (given up: it settles "cancelled", a late answer
    // is ignored), or an answer that came after the clear and the abort. Either way the agent lets go of it; a late
    // settle is ignored, and if the runtime still runs the message its turn is one nobody of the agent sent.
    if (token.state === "sending") {
      this.#turns.sendFailed(token, new Error(NO_ANSWER_TEXT));
      if (this.#sendUnderWay) this.#sendUnderWay = null; // given up: a later Stop does not wait for it again
    }
    if (this.#active === token) {
      this.#active = null;
      this.#emit("turn_end", "cancelled");
      this.#show();
    }
  }

  /**
   * Closes the session for good (design 5.7): synchronous for the caller, the calls run behind it. The queued messages
   * are lost; nothing more is emitted for the prompt that ran. Does nothing on an agent that exited.
   */
  stop() {
    if (this.#closed) return;
    this.#closed = true;
    // first the queue: closing the turn rules settles the prompt in flight, and nothing may follow it into the session
    if (this.#queue.length) {
      this.#queue.length = 0;
      this.#emit("queue", 0);
    }
    this.#turns.closed(new Error(CLOSED_TEXT));
    this.#perms.clear();
    this.#held = [];
    this.#offExit();
    const session = this.#session;
    // no abort: a disconnect ends a running turn at once ([run])
    if (session) Promise.resolve().then(() => session.disconnect()).catch((e) => this.#log(`disconnect: ${e?.message ?? e}`));
    this.#lease?.release();
  }

  // ---- events ----

  #onEvent(event) {
    if (this.#closed) return;
    if (!this.#session) this.#held.push(event);
    else this.#handle(event);
  }

  /** A live event: its updates, the turn rules, then what the agent does on it. */
  #handle(event) {
    const { updates, signals } = this.#translator.push(event);
    for (const update of updates) {
      // the page has one column of text per session: a sub-agent's text is not shown, its tool cards are (B4)
      if ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") && ownerOf(update)) continue;
      this.#emit("update", update);
    }
    this.#turns.event(event);
    for (const signal of signals) {
      if (this.#closed) return;
      if (signal.type === "permission") this.#permission(event);
      else if (signal.type === "session") this.#sessionEvent(event);
      else if (signal.type === "error") this.#log(`could not read an event ${event?.type}: ${signal.error?.message ?? signal.error}`);
    }
  }

  #permission(event) {
    const data = event.data ?? {};
    if (event.type === "permission.completed") {
      // completed without an answer of the page (a Stop, a hook): its card goes
      const reqId = `${this.name}:${data.requestId}`;
      if (this.#perms.delete(reqId)) this.#emit("permission_done", { reqId });
      return;
    }
    const request = data.permissionRequest ?? {};
    const start = typeof request.toolCallId === "string" ? this.#translator.start(request.toolCallId) : null;
    // relay: true, every broker session has the relay
    const decided = decide(event, { relay: true, start });
    if (decided.answer === null) return; // a hook of Copilot answered it
    const requestId = decided.card.reqId;
    if (typeof requestId !== "string" || !requestId) return this.#log("a permission request without a requestId");
    const reqId = `${this.name}:${requestId}`;
    this.#perms.set(reqId, { requestId, decided });
    const tool = decided.relay ? (start?.data?.mcpToolName ?? String(request.toolName ?? "").replace(/^relay-/, "")) : null;
    this.#emit("permission", { reqId, toolCall: decided.card.toolCall, options: decided.card.options, relay: decided.relay, ...(tool ? { tool } : {}) });
  }

  #sessionEvent(event) {
    const data = event.data ?? {};
    if (event.type !== "session.shutdown" || data.shutdownType !== "error") return;
    const reason = typeof data.errorReason === "string" ? data.errorReason.trim() : "";
    this.#exit(new Error(`Copilot ended the session with an error${reason ? `: ${reason}` : "."}`), { code: null, disconnect: true });
  }

  // ---- prompts ----

  #pump() {
    if (this.#closed || this.#lost || this.#cancelling || this.#active || !this.#session || this.#queue.length === 0) return;
    const text = this.#queue.shift();
    this.#emit("queue", this.#queue.length);
    const token = this.#turns.send(this.#newId());
    this.#active = token;
    this.#show();
    const session = this.#session;
    const underWay = Promise.resolve()
      .then(() => session.send({ prompt: text, clientTurnId: token.clientTurnId }))
      .then(
        (messageId) => this.#turns.sent(token, messageId),
        (e) => {
          // only a failed call says the connection is gone; a session.error of the turn (whatever its text) does not
          if (isLostConnection(e)) this.#connectionLost(e);
          this.#turns.sendFailed(token, e);
        },
      );
    this.#sendUnderWay = underWay;
    underWay.then(() => {
      if (this.#sendUnderWay === underWay) this.#sendUnderWay = null;
    });
  }

  /** A prompt of the agent settled (the turn rules call this exactly once per prompt). */
  #settled(token, outcome) {
    if (this.#closed || token !== this.#active) return;
    this.#active = null;
    if (this.#lost) {
      // a send() found the connection gone: the runtime is being stopped, the exit reports it (kept for the case
      // where the runtime's check finds the client still answering: #connectionLost reports it then)
      this.#lostOutcome = outcome;
      return;
    }
    if (outcome.error) this.#emit("error", outcome.error);
    else this.#emit("turn_end", outcome.result);
    this.#show();
    // the next prompt goes out now, after the turn rules have finished with the event that settled this one
    queueMicrotask(() => this.#pump());
  }

  /** "working" while a prompt of the agent is out or the runtime runs a turn of its own, never one of the two alone. */
  #show(extra) {
    if (this.#closed || this.#lost || !this.#session) return;
    const state = this.#active || this.#turns.busy ? "working" : "idle";
    if (state === this.#state && !extra) return;
    this.#state = state;
    this.#emit("status", { state, ...extra });
  }

  // ---- the end ----

  #runtimeEnded(end) {
    if (!this.#session) {
      this.#startEnd ??= end ?? {}; // start() rejects with it
      return;
    }
    this.#exit(new Error(endText(end)), { code: end?.code ?? null, disconnect: false });
  }

  /** The session ended without a stop() (design 5.8): the runtime's exit, or a shutdown of type error. */
  #exit(error, { code = null, disconnect = false } = {}) {
    if (this.#closed) return;
    this.#closed = true;
    this.#offExit();
    if (this.#queue.length) {
      this.#queue.length = 0;
      this.#emit("queue", 0);
    }
    this.#turns.closed(error);
    const cards = [...this.#perms.keys()];
    this.#perms.clear();
    for (const reqId of cards) this.#emit("permission_done", { reqId });
    this.#emit("error", error);
    const session = this.#session;
    if (disconnect && session) Promise.resolve().then(() => session.disconnect()).catch(() => {});
    this.#lease?.release();
    this.#emit("status", { state: "exited", code });
  }

  /** A call failed: an answer of the runtime is shown, a lost connection stops the runtime (and so ends the session). */
  #fail(e) {
    if (isLostConnection(e)) this.#connectionLost(e);
    else if (!this.#closed) this.#emit("error", asError(e));
  }

  /** lost() resolves whether the runtime is stopped: false when its ping still answered (copilot-runtime.mjs), and no
   *  exit comes. The agent then goes on: the failed call's error (or the settled prompt's outcome) is reported, the
   *  turn ends, and the queue goes on. */
  #connectionLost(error) {
    if (this.#closed || this.#lost) return;
    this.#lost = true;
    this.#log("the connection to Copilot is lost: Copilot is stopped");
    Promise.resolve()
      .then(() => this.#lease?.lost())
      .then(
        (stopped) => {
          if (stopped !== false || this.#closed || !this.#lost) return;
          this.#lost = false;
          this.#log("Copilot still answers: it is not stopped");
          const outcome = this.#lostOutcome;
          this.#lostOutcome = null;
          if (!outcome) this.#emit("error", asError(error));
          else if (outcome.error) this.#emit("error", outcome.error);
          else this.#emit("turn_end", outcome.result);
          this.#show();
          queueMicrotask(() => this.#pump());
        },
        () => {},
      );
  }

  // ---- emitting ----

  /** A listener that throws must not cut an event short: the SDK would swallow the throw, and the turn rules and the
   *  rest of the event would not run. An `error` nobody listens to ends up here too. */
  #emit(name, payload) {
    try {
      this.emit(name, payload);
    } catch (e) {
      if (name !== "log") this.#log(`a listener of "${name}" threw: ${e?.stack ?? e}`);
    }
  }

  #log(line) {
    this.#emit("log", String(line).endsWith("\n") ? String(line) : `${line}\n`);
  }
}
