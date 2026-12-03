// When each prompt of the SDK backend settles, and how (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// section 3.5). With ACP a prompt was one request that answered with a stop reason. With the SDK, `session.send()`
// answers a message id at once and the end of the turn has to be read from the event stream. This module holds
// every rule of that reading; the backend only feeds it calls and events. It is pure: no I/O, no timers, no SDK.
//
// A prompt is "sending" until send() answers, "waiting" until its root user.message arrives, "running" after it,
// and "settled" once. Prompts that run as one turn of the runtime (the first one and the steering messages that
// joined it) share a run; a run settles all its prompts the same way.

const CLOSED_TEXT = "The session was closed.";

/**
 * `onSettle(prompt, outcome)`: called exactly once per prompt, `outcome` is `{ result: "end_turn" | "cancelled" }`
 * or `{ error }`. `onNotice(text)`: a line for the session's log (an error nobody can fail with). `onBusy(busy)`:
 * the handle's `busy` changed. All three are optional and called synchronously.
 */
export function createTurns({ onSettle = () => {}, onNotice = () => {}, onBusy = () => {} } = {}) {
  const recs = new WeakMap(); // prompt token -> its record
  const live = new Set(); // records not settled yet
  const byId = new Map(); // message id -> record, kept after settling so that later events for it are known
  // Root user messages and errors seen while a send() is unanswered: they may belong to that send (section 3.5,
  // "either order"). A user message gets a run of its own at once, so that the events of its turn land on it.
  const early = new Map(); // message id -> run
  const earlyErrors = new Map(); // message id -> kept error
  let unanswered = 0;
  let running = null; // the run of the runtime's current turn, when it is one of ours
  let turnOpen = false; // a root assistant.turn_start was seen and no root idle since
  let closed = null; // the error every later prompt rejects with
  let busy = false;

  const newRun = () => ({ prompts: [], stopped: false, error: null, outcome: null });

  function updateBusy() {
    const now = !closed && turnOpen && !running;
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
    if (run.outcome) return;
    run.outcome = outcomeOf(run.error, run.stopped);
    if (running === run) running = null;
    for (const rec of run.prompts) settle(rec, run.outcome);
  }

  /** Keep an error on a run; a run keeps the first error, a second one is only shown. */
  function keepOnRun(run, error) {
    if (run.error) onNotice(error.message);
    else run.error = error;
  }

  function join(rec, run) {
    run.prompts.push(rec);
    rec.run = run;
    if (rec.error) keepOnRun(run, rec.error);
    rec.error = null;
    if (run.outcome) settle(rec, run.outcome);
    else rec.state = "running";
  }

  /** The runtime took a message: a steering one joins the running turn, any other starts a new run. */
  function startRun(steering) {
    if (steering && running) return running;
    if (running) settleRun(running); // the runtime went on to the next message
    running = newRun();
    return running;
  }

  function keepError(id, error) {
    if (!id) return onNotice(error.message); // session-wide
    const rec = byId.get(id);
    if (rec?.state === "waiting") {
      if (rec.error) onNotice(error.message);
      else rec.error = error;
      return;
    }
    if (rec?.state === "running") return keepOnRun(rec.run, error);
    if (!rec && early.has(id) && !early.get(id).outcome) return keepOnRun(early.get(id), error);
    if (!rec && !early.has(id) && unanswered > 0) {
      if (earlyErrors.has(id)) onNotice(error.message);
      else earlyErrors.set(id, error);
      return;
    }
    // the id names a prompt that has settled (the first message of a chain of turns), or nobody we know
    if (running) keepOnRun(running, error);
    else onNotice(error.message);
  }

  /** Every send() has answered: what was kept for an unanswered one and found no owner is the session's. */
  function flushEarly() {
    for (const run of early.values()) {
      if (run.prompts.length) continue;
      if (running === run) running = null;
      if (run.error) onNotice(run.error.message);
    }
    early.clear();
    const errors = [...earlyErrors.values()];
    earlyErrors.clear();
    for (const error of errors) {
      if (running) keepOnRun(running, error);
      else onNotice(error.message);
    }
  }

  function userMessage(data) {
    const id = data.messageId;
    if (!id) return;
    const steering = data.delivery === "steering";
    const rec = byId.get(id);
    if (rec) {
      if (rec.state === "waiting") join(rec, startRun(steering));
      return;
    }
    // A message the runtime injected (a skill's text, an autopilot continuation) is never a prompt of ours.
    if (unanswered > 0 && !early.has(id) && !data.source && !data.isAutopilotContinuation) early.set(id, startRun(steering));
  }

  function event(e) {
    if (closed || !e || e.agentId) return; // a sub-agent's events never settle a prompt of the session
    const data = e.data ?? {};
    switch (e.type) {
      case "user.message":
        userMessage(data);
        break;
      case "assistant.turn_start":
        turnOpen = true;
        break;
      case "assistant.message":
        // the turn went on after an error (the runtime may switch models by itself after a rate limit)
        if (running?.error) {
          onNotice(running.error.message);
          running.error = null;
        }
        break;
      case "abort":
        if (running) running.stopped = true; // text keeps arriving after a Stop: nothing settles yet
        break;
      case "assistant.idle":
        turnOpen = false;
        if (running) {
          if (data.aborted) running.stopped = true;
          settleRun(running);
        }
        break;
      case "session.error":
        keepError(data.originatingMessageId, { message: data.message ?? "Copilot reported an error.", errorType: data.errorType });
        break;
      case "session.idle":
        // the safety net: the runtime has nothing left to do, so nothing it was given is still to come
        turnOpen = false;
        if (running) {
          if (data.aborted) running.stopped = true;
          settleRun(running);
        }
        for (const run of early.values()) settleRun(run);
        for (const rec of [...live]) if (rec.state === "waiting") settle(rec, outcomeOf(rec.error, false));
        break;
      default:
        return;
    }
    updateBusy();
  }

  /** A slot for a prompt, taken before session.send(): a user.message that comes before send()'s answer is kept. */
  function sending() {
    let resolve, reject;
    const result = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    result.catch(() => {}); // the backend returns it; a test that only watches onSettle must not see it unhandled
    const rec = { state: "sending", messageId: null, run: null, error: null, interrupts: running, resolve, reject };
    rec.token = {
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
    if (closed) settle(rec, { error: closed });
    else unanswered++;
    return rec.token;
  }

  function sent(token, messageId) {
    const rec = recs.get(token);
    if (!rec || rec.state !== "sending") return;
    unanswered--;
    rec.messageId = messageId;
    byId.set(messageId, rec);
    rec.state = "waiting";
    if (earlyErrors.has(messageId)) {
      rec.error = earlyErrors.get(messageId);
      earlyErrors.delete(messageId);
    }
    if (early.has(messageId)) {
      const run = early.get(messageId);
      early.delete(messageId);
      join(rec, run);
    }
    if (unanswered === 0) flushEarly();
    updateBusy();
  }

  function sendFailed(token, error) {
    const rec = recs.get(token);
    if (!rec || rec.state !== "sending") return;
    unanswered--;
    settle(rec, { error: error instanceof Error ? error : new Error(String(error)) });
    if (unanswered === 0) flushEarly();
    updateBusy();
  }

  /** queue.clear() answered (cancel, section 4.2): the runtime no longer has the waiting prompts. */
  function queueCleared() {
    if (closed) return;
    for (const rec of [...live]) if (rec.state === "waiting") settle(rec, outcomeOf(rec.error, true));
  }

  /** close() or the runtime's exit: every prompt in flight rejects, and nothing settles after this. */
  function closedFn(error) {
    if (closed) return;
    closed = error instanceof Error ? error : new Error(error ? String(error) : CLOSED_TEXT);
    running = null;
    turnOpen = false;
    early.clear();
    earlyErrors.clear();
    unanswered = 0;
    for (const rec of [...live]) settle(rec, { error: closed });
    updateBusy();
  }

  /** Section 4.2: the prompt that was running when `token` was sent still runs, and `token` still waits. */
  function canInterrupt(token) {
    const rec = recs.get(token);
    return Boolean(rec && rec.state === "waiting" && rec.interrupts && rec.interrupts === running && !closed);
  }

  return {
    sending,
    sent,
    sendFailed,
    event,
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
    /** Copilot works on a turn no prompt of the backend is running (section 3.5). */
    get busy() {
      return busy;
    },
  };
}
