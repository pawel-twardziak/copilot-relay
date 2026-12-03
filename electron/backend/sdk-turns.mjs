// When each prompt of the SDK backend settles, and how (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// section 3.5). With ACP a prompt was one request that answered with a stop reason. With the SDK, `session.send()`
// answers a message id at once and the end of the turn has to be read from the event stream. This module holds
// every rule of that reading; the backend only feeds it calls and events. It is pure: no I/O, no timers, no SDK.
//
// A prompt is "sending" until its user.message or send()'s answer, "waiting" until its root user.message arrives,
// "running" after it, and "settled" once. The backend gives every prompt a clientTurnId and passes it to send();
// the runtime repeats it in the prompt's user.message, which is how a message is known to be ours whether send()
// has answered or not. Prompts that run as one turn of the runtime (the first one and the steering messages that
// joined it) share a run; a run settles all its prompts the same way.

const CLOSED_TEXT = "The session was closed.";
const NOT_RUN_TEXT = "Copilot did not run this message.";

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
      run = running = { prompts: [], stopped: false, error: null };
    }
    run.prompts.push(rec);
    rec.run = run;
    rec.state = "running";
    if (rec.error) keep(run, rec.error);
    rec.error = null;
  }

  function userMessage(data) {
    const steering = data.delivery === "steering";
    // An older runtime does not repeat clientTurnId: then only send()'s answer can name the message.
    const rec = data.clientTurnId ? byTurn.get(data.clientTurnId) : byId.get(data.messageId);
    if (rec) {
      if (rec.state === "settled" || rec.state === "running") return;
      learnId(rec, data.messageId);
      if (rec.state !== "settled") start(rec, steering);
      return;
    }
    // A message the runtime injected (a skill's text, an autopilot continuation) or a steering one belongs to the
    // turn that runs. Any other is another client's: the runtime went on, and that turn is not ours.
    if (steering || data.source || data.isAutopilotContinuation) return;
    if (running) settleRun(running);
    work = true;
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
        if (running) running.stopped = true; // text keeps arriving after a Stop: nothing settles yet
        break;
      case "assistant.idle":
        work = false;
        if (running) {
          if (data.aborted) running.stopped = true;
          settleRun(running);
        }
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
        // an autopilot idle may be a boundary of a run that goes on: its waiting prompts may still come
        if (data.mode !== "autopilot")
          for (const rec of [...live]) if (waiting(rec)) settle(rec, rec.error ? outcomeOf(rec.error, false) : { error: new Error(NOT_RUN_TEXT) });
        idlePassed();
        break;
      default:
        return;
    }
    updateBusy();
  }

  /**
   * A prompt, taken right before session.send(). `clientTurnId` is the id the backend passes to send(); without
   * one, the prompt's user.message is found by the message id send() answers.
   */
  function sending(clientTurnId) {
    let resolve, reject;
    const result = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    result.catch(() => {}); // the backend returns it; a test that only watches onSettle must not see it unhandled
    const rec = { state: "sending", answered: false, cancelOnFail: false, messageId: null, run: null, error: null, interrupts: running, resolve, reject };
    rec.token = {
      clientTurnId: clientTurnId ?? null,
      get messageId() {
        return rec.messageId;
      },
      get state() {
        return rec.state;
      },
      midTurn: Boolean(running),
      result,
    };
    recs.set(rec.token, rec);
    live.add(rec);
    if (closed) {
      rec.answered = true;
      settle(rec, { error: closed });
      return rec.token;
    }
    if (clientTurnId) byTurn.set(clientTurnId, rec);
    unanswered++;
    return rec.token;
  }

  /** The answer has come (or the send failed): an error still held names no prompt of ours. */
  function answered(rec) {
    rec.answered = true;
    unanswered--;
    if (unanswered > 0) return;
    for (const h of held.values()) onNotice(h.error.message);
    held.clear();
  }

  function sent(token, messageId) {
    const rec = recs.get(token);
    if (!rec || rec.answered) return;
    if (rec.state === "sending") rec.state = "waiting";
    if (!closed && rec.state !== "settled") learnId(rec, messageId);
    else if (messageId) byId.set(messageId, rec);
    answered(rec);
    updateBusy();
  }

  /** send() threw: the prompt rejects, or settles "cancelled" when a cancel cut it off. */
  function sendFailed(token, error) {
    const rec = recs.get(token);
    if (!rec || rec.answered) return;
    // a message the runtime already took runs on; its turn settles it
    if (rec.state === "sending") settle(rec, rec.cancelOnFail ? { result: "cancelled" } : { error: error instanceof Error ? error : new Error(String(error)) });
    answered(rec);
    updateBusy();
  }

  /**
   * cancel() started (section 4.2). The send() under way may be cut off by the clear or the abort; when it fails
   * its prompt settles "cancelled". A send() started later is not this cancel's.
   */
  function cancelling() {
    for (const rec of live) if (!rec.answered) rec.cancelOnFail = true;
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
    for (const rec of [...live]) settle(rec, { error: closed });
    updateBusy();
  }

  /** Section 4.2: the prompt that was running when `token` was sent still runs, and `token` still waits. */
  function canInterrupt(token) {
    const rec = recs.get(token);
    return Boolean(rec && waiting(rec) && rec.interrupts && rec.interrupts === running && !closed);
  }

  return {
    sending,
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
    /** Prompts not settled yet, those whose send() is unanswered included. */
    get inFlight() {
      return live.size;
    },
    /** Prompts whose send() has neither answered nor failed (settled ones included: their send is still under way). */
    get unanswered() {
      return unanswered;
    },
    /** Copilot works on a turn that is not a running prompt of the backend (section 3.5). */
    get busy() {
      return busy;
    },
  };
}
