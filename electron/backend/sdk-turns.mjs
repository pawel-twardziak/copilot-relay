// When each prompt of the SDK backend settles, and how (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// section 3.5). With ACP a prompt was one request that answered with a stop reason. With the SDK, `session.send()`
// answers a message id at once and the end of the turn has to be read from the event stream. This module holds
// every rule of that reading; the backend only feeds it calls and events. It is pure: no I/O, no timers, no SDK.
//
// A prompt is "queued" in the backend's send chain (one send() at a time), "sending" until its user.message or
// send()'s answer, "waiting" until its root user.message arrives, "running" after it, and "settled" once. The
// backend gives every prompt a clientTurnId and passes it to send(); the runtime repeats it in the prompt's
// user.message, which is how a message is known to be ours whether send() has answered or not. Prompts that run as
// one turn of the runtime (the first one and the steering messages that joined it) share a run; a run settles all
// its prompts the same way.
//
// What the backend must know:
// - Only live events go to event(). A replayed history (getEvents()) has no idle events, so busy would stay on.
// - prompt() makes the token with queued(). One link of the send chain (one send() at a time) is:
//   `if (!turns.sending(t)) return;` then session.send(), then sent() or sendFailed(), then the interrupt of a
//   mid-turn send (section 4.2) inside the same link. For every sending() that returned true, exactly one of
//   sent() and sendFailed() follows; a second call is ignored.
// - cancel() is a gate the chain awaits before each sending(), not a link of it: cancelling(), a bounded wait for
//   the send() under way, queue.clear(), queueCleared(), abort(), then the gate opens. The backend keeps the
//   promise of the send() under way itself. A send() cut off by the cancel settles its prompt "cancelled" whenever
//   it fails. When the wait gives up on a send() that has not answered, the backend ends the link with sendFailed():
//   the prompt settles "cancelled" then, and the late answer is never handed to sent() (the runtime's late
//   user.message is then another client's turn: busy).
// - A runtime that does not repeat clientTurnId is repaired by message id (see otherClient and claim). A steering
//   message without the echo that arrives before send() answers is neither matched nor remembered: the backend
//   steers only behind the owner's option (design 4.2, task 4.7), and the runtime echoes a steering message too
//   ([types]; not run, backlog).

const CLOSED_TEXT = "The session was closed.";
const NOT_RUN_TEXT = "Copilot did not run this message.";
const NO_ECHO_TEXT = "Copilot did not repeat the clientTurnId of a message; its turn was found by the message id.";

/**
 * `onSettle(prompt, outcome)`: called exactly once per prompt, `outcome` is `{ result: "end_turn" | "cancelled" }`
 * or `{ error }`. `onNotice(text)`: a line for the session's log (an error nobody can fail with). `onBusy(busy)`:
 * the handle's `busy` changed. All three are optional and called synchronously.
 */
export function createTurns({ onSettle = () => {}, onNotice = () => {}, onBusy = () => {} } = {}) {
  const recs = new WeakMap(); // prompt token -> its record
  const live = new Set(); // records not settled yet
  const byTurn = new Map(); // clientTurnId -> record
  const byId = new Map(); // message id -> record, kept after settling so that an error naming it is known as ours
  const held = new Map(); // message id -> { error, idlePassed }: errors that may name the prompt of an unanswered send()
  // A runtime that does not repeat clientTurnId: plain messages taken for another client's while a send() of ours
  // was unanswered, by message id. send()'s answer may show that one of them was ours.
  const unclaimed = new Map(); // message id -> { stopped, error, ended }
  let foreign = null; // the entry of `unclaimed` whose turn runs now
  const others = new Set(); // message ids of other clients' messages, once the runtime has shown the echo
  let echoMissed = false; // the notice about a missing echo was given
  let echoSeen = false; // a user.message repeated a clientTurnId of ours: the runtime echoes, nothing to repair
  let unanswered = 0;
  let running = null; // the run of the runtime's current turn, when it is ours
  let work = false; // the runtime works on a turn that is not ours (a root turn event while nothing of ours ran)
  let closed = null; // the error every later prompt rejects with
  let busy = false;

  function updateBusy() {
    const now = !closed && work && !running;
    if (now !== busy) {
      busy = now;
      onBusy(now);
    }
  }

  const errorOf = (kept) => Object.assign(new Error(kept.message), kept.errorType ? { errorType: kept.errorType } : {});

  function settle(rec, outcome) {
    if (rec.state === "settled") return;
    rec.state = "settled";
    live.delete(rec);
    if (outcome.error) rec.reject(outcome.error);
    else rec.resolve(outcome.result);
    onSettle(rec.token, outcome);
  }

  /** A prompt that settles rejects with its kept error, resolves "cancelled" when stopped, else "end_turn". */
  const outcomeOf = (error, stopped) => (error ? { error: errorOf(error) } : { result: stopped ? "cancelled" : "end_turn" });

  function settleRun(run) {
    if (running === run) running = null;
    const outcome = outcomeOf(run.error, run.stopped);
    for (const rec of run.prompts) settle(rec, outcome);
  }

  /** A prompt or a run keeps the first error it gets; a second one is only shown. */
  function keep(holder, error) {
    if (holder.error) onNotice(error.message);
    else holder.error = error;
  }

  const waiting = (rec) => rec.state === "waiting";
  /** A waiting prompt with a kept error never starts (its turn could not run), unless the runtime may go on. */
  const cannotStart = (rec) => waiting(rec) && rec.error && !rec.error.eligibleForAutoSwitch;

  function noEcho() {
    if (echoMissed) return;
    echoMissed = true;
    onNotice(NO_ECHO_TEXT);
  }

  /** The turn of another client's message has ended (an idle, or the runtime went on to the next message). */
  function endForeign(aborted) {
    if (!foreign) return;
    if (aborted) foreign.stopped = true;
    foreign.ended = true;
    foreign = null;
  }

  function learnId(rec, messageId) {
    if (!messageId || rec.messageId === messageId) return;
    rec.messageId = messageId;
    byId.set(messageId, rec);
    const h = held.get(messageId);
    if (!h) return;
    held.delete(messageId);
    if (rec.state === "running") keep(rec.run, h.error);
    else keep(rec, h.error);
    // the idle that would have rejected it has passed already
    if (h.idlePassed && cannotStart(rec)) settle(rec, outcomeOf(rec.error, false));
  }

  /** The runtime took one of our messages: a steering one joins the running turn, any other starts a new run. */
  function start(rec, steering) {
    let run = steering ? running : null;
    if (!run) {
      if (running) settleRun(running); // the runtime went on to the next message
      endForeign(false);
      run = running = { prompts: [], stopped: false, error: null };
    }
    run.prompts.push(rec);
    rec.run = run;
    rec.state = "running";
    rec.ran = true;
    if (rec.error) keep(run, rec.error);
    rec.error = null;
  }

  /** A message that is not a prompt in flight: the runtime went on, and the turn that starts is not ours. */
  function otherClient(data) {
    if (running) settleRun(running);
    endForeign(false);
    work = true;
    // on a runtime that echoes, a message without the echo is surely not ours: an error naming it is shown at once
    if (echoSeen && !data.clientTurnId && data.messageId) others.add(data.messageId);
    if (!echoSeen && !data.clientTurnId && data.messageId && unanswered > 0) {
      foreign = { stopped: false, error: null, ended: false };
      unclaimed.set(data.messageId, foreign);
    }
  }

  function userMessage(data) {
    const steering = data.delivery === "steering";
    // An older runtime does not repeat clientTurnId: then only send()'s answer can name the message.
    const rec = data.clientTurnId ? byTurn.get(data.clientTurnId) : byId.get(data.messageId);
    if (rec && data.clientTurnId) echoSeen = true;
    // a queued prompt has not been sent: the runtime cannot have its message
    if (rec && rec.state !== "settled" && rec.state !== "queued") {
      if (rec.state === "running") return;
      if (!data.clientTurnId) noEcho();
      learnId(rec, data.messageId);
      if (rec.state !== "settled") start(rec, steering);
      return;
    }
    // A message the runtime injected (a skill's text, an autopilot continuation) or a steering one belongs to the
    // turn that runs. Any other is another client's, also one of a prompt that has settled already (its send()
    // failed, or a clear took it): its turn is nobody's prompt now.
    if (steering || data.source || data.isAutopilotContinuation) return;
    otherClient(data);
  }

  function sessionError(data) {
    const error = { message: data.message ?? "Copilot reported an error.", errorType: data.errorType, eligibleForAutoSwitch: data.eligibleForAutoSwitch === true };
    const id = data.originatingMessageId;
    if (!id) return onNotice(error.message); // session-wide
    const rec = byId.get(id);
    if (rec?.state === "running") return keep(rec.run, error);
    if (rec && rec.state !== "settled") return keep(rec, error);
    if (rec) {
      // the first message of a chain of turns: the error belongs to the turn that runs now
      if (running) keep(running, error);
      else onNotice(error.message);
      return;
    }
    if (others.has(id)) return onNotice(error.message);
    if (unclaimed.has(id) && unanswered > 0) return keep(unclaimed.get(id), error);
    if (unanswered > 0) {
      if (held.has(id)) onNotice(error.message);
      else held.set(id, { error, idlePassed: false });
      return;
    }
    onNotice(error.message); // another client's
  }

  function idlePassed() {
    for (const h of held.values()) h.idlePassed = true;
  }

  function event(e) {
    if (closed || !e || e.agentId) return; // a sub-agent's events never settle a prompt of the session
    const data = e.data ?? {};
    switch (e.type) {
      case "user.message":
        userMessage(data);
        break;
      case "assistant.turn_start":
      case "tool.execution_start":
        if (!running) work = true;
        break;
      case "assistant.message":
        if (!running) work = true;
        else if (running.error) {
          // the turn went on after the error (the runtime may switch models by itself after a rate limit)
          onNotice(running.error.message);
          running.error = null;
        }
        break;
      case "abort":
        // text keeps arriving after a Stop: nothing settles yet
        if (running) running.stopped = true;
        else if (foreign) foreign.stopped = true;
        break;
      case "assistant.idle":
        work = false;
        if (running) {
          if (data.aborted) running.stopped = true;
          settleRun(running);
        }
        endForeign(data.aborted);
        for (const rec of [...live]) if (cannotStart(rec)) settle(rec, outcomeOf(rec.error, false));
        idlePassed();
        break;
      case "session.error":
        sessionError(data);
        break;
      case "session.idle":
        // the safety net: the runtime has nothing left to do
        work = false;
        if (running) {
          if (data.aborted) running.stopped = true;
          settleRun(running);
        }
        endForeign(data.aborted);
        // an autopilot idle may be a boundary of a run that goes on: its waiting prompts may still come
        if (data.mode !== "autopilot")
          for (const rec of [...live]) if (waiting(rec)) settle(rec, rec.error ? outcomeOf(rec.error, false) : { error: new Error(NOT_RUN_TEXT) });
        idlePassed();
        if (unanswered === 0) dropUnclaimed();
        break;
      default:
        return;
    }
    updateBusy();
  }

  /** Nothing of ours can claim them any more; an error kept for one was another client's. */
  function dropUnclaimed() {
    for (const f of unclaimed.values()) if (f.error) onNotice(f.error.message);
    unclaimed.clear();
    others.clear();
    foreign = null;
  }

  /**
   * A prompt in the backend's send chain, made when prompt() is called. `clientTurnId` is the id the backend will
   * pass to send(); it must be new. Without one, the prompt's user.message is found by the message id send()
   * answers (an older runtime).
   */
  function queued(clientTurnId) {
    if (clientTurnId && byTurn.has(clientTurnId)) throw new Error(`clientTurnId ${clientTurnId} is in use already`);
    let resolve, reject;
    const result = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    result.catch(() => {}); // the backend returns it; a test that only watches onSettle must not see it unhandled
    const rec = { state: "queued", answered: false, cancelOnFail: false, messageId: null, run: null, error: null, interrupts: null, midTurn: false, ran: false, resolve, reject };
    rec.token = {
      clientTurnId: clientTurnId ?? null,
      get messageId() {
        return rec.messageId;
      },
      get state() {
        return rec.state;
      },
      /** A prompt of the backend was running when this one was sent: the backend sends with mode "enqueue" (or
       *  "immediate" for a steering one, design 4.2). */
      get midTurn() {
        return rec.midTurn;
      },
      /** The runtime took the message (its user.message came, or send()'s answer named a turn it had begun): Copilot
       *  read it. False for a prompt that settled before that (a Stop took it out of the queue, a failed send()). */
      get ran() {
        return rec.ran;
      },
      result,
    };
    recs.set(rec.token, rec);
    live.add(rec);
    if (clientTurnId) byTurn.set(clientTurnId, rec);
    if (closed) settle(rec, { error: closed });
    return rec.token;
  }

  /**
   * The chain sends `token` (made by queued()) now: call it right before session.send(). It answers false when the
   * prompt is no longer queued (a cancel or the close settled it): then the backend sends nothing.
   */
  function sending(token) {
    const rec = recs.get(token);
    if (!rec) throw new Error("sending() takes a prompt made by queued()");
    if (rec.state !== "queued") return false;
    rec.state = "sending";
    rec.interrupts = running;
    rec.midTurn = Boolean(running);
    unanswered++;
    return true;
  }

  /** queued() and sending() in one, for a caller without a chain: answers the token. */
  function send(clientTurnId) {
    const token = queued(clientTurnId);
    sending(token);
    return token;
  }

  /** The answer has come (or the send failed): an error still held names no prompt of ours. */
  function answered(rec) {
    rec.answered = true;
    unanswered--;
    if (unanswered > 0) return;
    for (const h of held.values()) onNotice(h.error.message);
    held.clear();
  }

  /** A message taken for another client's was this prompt's (a runtime without the echo). */
  function claim(rec, f) {
    noEcho();
    rec.ran = true;
    if (!f.ended && f === foreign) {
      foreign = null;
      rec.state = "running";
      rec.run = running = { prompts: [rec], stopped: f.stopped, error: f.error };
    } else settle(rec, outcomeOf(f.error, f.stopped));
  }

  function sent(token, messageId) {
    const rec = recs.get(token);
    if (!rec || rec.state === "queued" || rec.answered) return;
    if (rec.state === "sending") rec.state = "waiting";
    if (!closed && rec.state === "waiting" && unclaimed.has(messageId)) {
      const f = unclaimed.get(messageId);
      unclaimed.delete(messageId);
      // an error held for this id before the message came is that message's
      const h = held.get(messageId);
      if (h) {
        held.delete(messageId);
        keep(f, h.error);
      }
      rec.messageId = messageId;
      byId.set(messageId, rec);
      claim(rec, f);
    } else if (!closed && rec.state !== "settled") learnId(rec, messageId);
    else if (messageId) byId.set(messageId, rec);
    answered(rec);
    updateBusy();
  }

  /** send() threw: the prompt rejects, or settles "cancelled" when a cancel cut it off. */
  function sendFailed(token, error) {
    const rec = recs.get(token);
    if (!rec || rec.state === "queued" || rec.answered) return;
    // a message the runtime already took runs on; its turn settles it
    if (rec.state === "sending") settle(rec, rec.cancelOnFail ? { result: "cancelled" } : { error: error instanceof Error ? error : new Error(String(error)) });
    answered(rec);
    updateBusy();
  }

  /**
   * cancel() started (section 4.2): the prompts still queued in the chain settle "cancelled" at once. The send()
   * under way may be cut off by the clear or the abort; when it fails its prompt settles "cancelled". A send()
   * started later is not this cancel's.
   */
  function cancelling() {
    for (const rec of [...live]) {
      if (rec.state === "queued") settle(rec, { result: "cancelled" });
      else if (!rec.answered) rec.cancelOnFail = true;
    }
  }

  /** queue.clear() answered: the runtime no longer has the waiting prompts. */
  function queueCleared() {
    if (closed) return;
    for (const rec of [...live]) if (waiting(rec)) settle(rec, outcomeOf(rec.error, true));
  }

  /** close() or the runtime's exit: every prompt in flight rejects, and nothing settles after this. */
  function closedFn(error) {
    if (closed) return;
    closed = error instanceof Error ? error : new Error(error ? String(error) : CLOSED_TEXT);
    running = null;
    work = false;
    held.clear();
    unclaimed.clear();
    others.clear();
    foreign = null;
    for (const rec of [...live]) settle(rec, { error: closed });
    updateBusy();
  }

  /** Section 4.2: the prompt that was running when `token` was sent still runs, and `token` still waits. */
  function canInterrupt(token) {
    const rec = recs.get(token);
    return Boolean(rec && waiting(rec) && rec.interrupts && rec.interrupts === running && !closed);
  }

  return {
    queued,
    sending,
    send,
    sent,
    sendFailed,
    event,
    cancelling,
    queueCleared,
    closed: closedFn,
    canInterrupt,
    /** The first prompt of the runtime's current turn, when it is ours; null otherwise. */
    get running() {
      return running?.prompts[0]?.token ?? null;
    },
    /** Prompts not settled yet, queued ones and those whose send() is unanswered included. */
    get inFlight() {
      return live.size;
    },
    /** Sends under way: sending() returned true and neither sent() nor sendFailed() followed yet. */
    get unanswered() {
      return unanswered;
    },
    /** Copilot works on a turn that is not a running prompt of the backend (section 3.5). */
    get busy() {
      return busy;
    },
  };
}
