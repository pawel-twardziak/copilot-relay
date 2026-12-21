// Pure rules for the per-session message queue (no DOM): the wrapper around a message delivered mid-turn,
// the answer ending and the continue prompt, tool-call tracking, the chain of overlapping prompts, the follow-up
// state (a task waiting to be continued after the answers), when the queue may deliver, and when a message you type
// skips it for Copilot's own queue (canSteer, the Settings option of task 4.7).
// Loaded as a classic <script> (sets globalThis.MessageQueue) and via require() in tests.
//
// Queue item: { id, kind: "app" | "relay", text, prompt, from, fromKey, human, fromCwd, deliveryId, command }
// `text` is what the bubble shows, `prompt` what is sent, `command` is true for a slash command.
"use strict";

const MARKER = "[queued message, delivered during your work]";
const END = "[End of the queued message. Reply to it (to another session: with relay-send_message) and end your response there.]";
// used when more queued messages are still waiting behind this one
const END_MORE =
  "[End of the queued message. Reply to it (to another session: with relay-send_message) and end your response there. More queued messages follow; do not go back to your earlier task yet.]";
// endings of earlier app versions: messages already recorded in a session's history still unwrap on replay
const OLD_ENDS = [
  "[End of the queued message. Handle it now. Then go back to the task you were doing and finish it, unless this message changes or cancels that task.]",
  "[End of the queued message. If it asks you something, answer it now in a short visible reply to the user (your thinking is not shown to them), " +
    "then go back to the task you were doing and finish it, unless this message changes or cancels that task. " +
    "Repeat the answer in your final message if the task goes on after it.]",
];
// sent by the app after the last answer to queued messages, so the interrupted task goes on
const CONTINUE_PROMPT =
  "[continue after queued messages]\n" +
  "Continue the task you were working on before the queued message(s) above, taking them into account. " +
  "If they changed the task, follow the change; if they cancelled it, do not continue and say so in one sentence.";
const CONTINUE_LABEL = "↻ continuing the task";
const ABORT_TEXT = "Info: Operation cancelled by user";

const wrap = (text, { more = false } = {}) => `${MARKER}\n${text}\n\n${more ? END_MORE : END}`;

const isContinuePrompt = (text) => text === CONTINUE_PROMPT;

/** The inner text of a wrapped message, or null when `text` is not one. */
function unwrap(text) {
  const head = `${MARKER}\n`;
  for (const end of [END, END_MORE, ...OLD_ENDS]) {
    const tail = `\n\n${end}`;
    if (text.length >= head.length + tail.length && text.startsWith(head) && text.endsWith(tail)) return text.slice(head.length, text.length - tail.length);
  }
  return null;
}

const isAbortChunk = (text) => text === ABORT_TEXT;

const isTerminal = (status) => status === "completed" || status === "failed";

/**
 * Main agent's tools in flight: from `tool_call` until a `tool_call_update` with status completed or failed.
 * Subagent tools are ignored (they survive an interruption, so they are no boundary and nothing to drop).
 */
function createToolTracker() {
  const ids = new Set();
  return {
    /** True only when a tracked tool just finished and no other is in flight (a safe point between tools). */
    update(u) {
      const id = u?.toolCallId;
      if (id == null) return false;
      if (u._meta?.["github.com/copilot"]?.agentId) return false;
      if (u.sessionUpdate === "tool_call") {
        if (!isTerminal(u.status)) ids.add(id);
        return false;
      }
      if (u.sessionUpdate !== "tool_call_update") return false;
      if (isTerminal(u.status)) return ids.delete(id) && ids.size === 0;
      // an update without a status (content only) does not start a tool the tracker has not seen
      if (u.status === "pending" || u.status === "in_progress") ids.add(id);
      return false;
    },
    size: () => ids.size,
    /** Returns the ids still in flight and forgets them. */
    drop() {
      const out = [...ids];
      ids.clear();
      return out;
    },
    reset: () => ids.clear(),
  };
}

/**
 * The prompts of one view that are pending at once: a mid-turn delivery is a second prompt that
 * interrupts the running one, and the app treats the whole chain as one turn.
 *
 * Record (one per prompt, from start()): { midTurn, steer, command, delivery, interrupted, interrupts }
 *   command: a slash command (no message of yours is steered while it runs: chain.steerBlocked());
 *   interrupted: a later mid-turn prompt took over, so its "cancelled" answer is not a Stop of yours;
 *   interrupts: the records this mid-turn prompt marked interrupted (restored if it fails before its switch point);
 *   delivery: opaque, handed back at the switch point (the relay acknowledgement of a mid-turn relay item);
 *   steer: a message you typed during the turn, sent to Copilot's own queue (the Settings option, canSteer): it
 *   interrupts nothing and has no switch point; Copilot joins it to the running prompt (both settle together) or runs
 *   it right after that one.
 * The switch point is Copilot's abort marker (an agent chunk of exactly ABORT_TEXT) after a mid-turn send.
 */
function createChain() {
  const records = [];
  let tracker = createToolTracker(); // tools in flight in the running chain
  let pendingSwitch = null; // the mid-turn record until its abort marker shows it took over
  let stopping = false; // you stopped the chain: nothing more goes out mid-turn until it has ended
  let midTurnSent = false; // a queued item was delivered during this chain
  let failedAfterSwitch = false; // a prompt failed after its switch point: the chain ends as failed whichever prompt ends it
  let stopShown = false; // a "Stopped." of this chain was shown: a steering prompt cancelled with the prompt it joined shows none
  let steered = false; // a steering prompt went out in this chain: the prompts of one run reject with one error, shown once
  let errorsShown = new Set(); // the error texts shown for prompts of this chain (only read once steered)

  const none = { ended: false, stopped: false, failed: false, dropped: [] };
  /** The record's prompt is over; the chain ends with the last one (tools still in flight then are returned when
   *  a mid-turn prompt may have killed them: no switch point told). */
  function finish(record) {
    const i = records.indexOf(record);
    if (i < 0) return none;
    records.splice(i, 1);
    if (pendingSwitch === record) pendingSwitch = null;
    if (records.length) return none;
    pendingSwitch = null;
    const stopped = stopping;
    stopping = false;
    const failed = failedAfterSwitch;
    failedAfterSwitch = false;
    return { ended: true, stopped, failed, dropped: midTurnSent ? tracker.drop() : [] };
  }

  return {
    /** A prompt of the view is pending. */
    active: () => records.length > 0,
    /** A prompt goes out; midTurn: it interrupts the pending ones (they answer "cancelled" when it ends); steer: a
     *  message of yours to Copilot's own queue (no interruption, see the record). */
    start({ midTurn = false, delivery = null, steer = false, command = false } = {}) {
      if (!records.length) {
        tracker = createToolTracker();
        midTurnSent = false;
        stopping = false;
        failedAfterSwitch = false;
        stopShown = false;
        steered = false;
        errorsShown = new Set();
      }
      if (steer && !midTurn) steered = true;
      const record = { midTurn, steer: steer && !midTurn, command, delivery, interrupted: false, interrupts: [] };
      if (midTurn) {
        record.interrupts = records.filter((r) => !r.interrupted);
        for (const r of record.interrupts) r.interrupted = true;
        midTurnSent = true;
        pendingSwitch = record;
      }
      records.push(record);
      return record;
    },
    /** A tool update of the chain; true at a boundary (a tool finished and none is in flight). Ignored outside a chain. */
    toolUpdate: (u) => records.length > 0 && tracker.update(u),
    inFlight: () => tracker.size(),
    /** Nothing more of the app's queue goes out mid-turn: a switch is pending (the turn's tools are not known to be
     *  settled), you stopped, or a message of yours is in Copilot's own queue or joined the turn (steering): the
     *  interrupt of a mid-turn send would cut it, or run it out of its place (design 4.2, task 4.7). */
    midTurnBlocked: () => pendingSwitch !== null || stopping || records.some((r) => r.steer),
    /** No message of yours goes to Copilot's own queue now (canSteer's `blocked`): a mid-turn send of the app's queue
     *  waits for its switch point, you stopped, or a slash command runs (the backend runs no prompt then: the message
     *  would be a turn of its own, and the command's turn could not be told from it in the history's count). */
    steerBlocked: () => pendingSwitch !== null || stopping || records.some((r) => r.command),
    /** An agent chunk: the switch point when it is the abort marker of a pending mid-turn send (it is not shown).
     *  Returns { record, dropped } (the mid-turn record, the tools it killed) or null. */
    marker(text) {
      if (!pendingSwitch || !isAbortChunk(text)) return null;
      const record = pendingSwitch;
      pendingSwitch = null;
      return { record, dropped: tracker.drop() }; // a killed tool stays "pending" forever
    },
    /** The record's prompt answered `stop`. showStopped: a "cancelled" that was a Stop of yours, not an interruption,
     *  once per chain (a steering prompt settles with the prompt it joined: one Stop, one line). steerStopped: a
     *  steering prompt of yours ended with a Stop, not an interruption (its bubble says so). */
    returned(record, stop) {
      const showStopped = stop === "cancelled" && !record.interrupted && !stopShown;
      if (showStopped) stopShown = true;
      return { showStopped, steerStopped: record.steer && !record.interrupted && stop === "cancelled", ...finish(record) };
    },
    /** The record's prompt failed. Before its switch point it never took over: the prompts it was to interrupt are
     *  still running, and a Stop of them is reported again. beforeSwitch: it failed before its switch point. A steering
     *  prompt that fails while another prompt of the chain is pending leaves that one running: the chain is not failed
     *  by it (its error is shown); as the last one it is. showError: whether to show `text`, the prompt's error. In a
     *  chain with a steering prompt the prompts of one run reject with the turn's error: it is shown once. */
    failed(record, text = "") {
      const beforeSwitch = pendingSwitch === record;
      if (beforeSwitch) for (const r of record.interrupts) r.interrupted = false;
      else if (!record.steer || (records.length === 1 && records[0] === record)) failedAfterSwitch = true;
      const showError = !(steered && text && errorsShown.has(text));
      if (text) errorsShown.add(text);
      return { ...finish(record), beforeSwitch, showError };
    },
    /** You stopped the turn (no effect outside a chain). */
    stop() {
      if (records.length) stopping = true;
    },
    /** You stopped the running chain (until it has ended). */
    stopping: () => stopping,
  };
}

/**
 * A queued item delivered mid-turn interrupts the task; it is answered (the agent replies and ends its response),
 * and after the last answer the app sends the continue prompt. Tracks whether such a task is waiting.
 */
function createFollowUp() {
  let pending = false;
  return {
    /** A queued item was delivered mid-turn: a task waits to be continued. Returns an undo for a send that failed
     *  before its switch point (it never interrupted the task, which runs on): the state before it comes back. */
    interrupted() {
      const before = pending;
      pending = true;
      return () => {
        pending = before;
      };
    },
    /** An item delivered now goes as an answer prompt. */
    answerDue: () => pending,
    /** You sent your own prompt while idle: the waiting task is dropped. */
    userPrompt() {
      pending = false;
    },
    /** The waiting task is dropped without a prompt of yours (e.g. you emptied a queue paused by your Stop). */
    drop() {
      pending = false;
    },
    /** The chain ended: "continue" (send the continue prompt), "pump" (the next queued item goes as an answer) or "none".
     *  failed: the chain ended in an error (not a Stop): nothing is continued, the waiting task is dropped. */
    afterTurn({ stopped, failed, queued = 0, paused, dead, deleting } = {}) {
      if (!pending) return "none";
      if (dead || deleting || failed) {
        pending = false;
        return "none";
      }
      if (stopped) {
        // kept only when this Stop paused the queue: ▶ answers the items, then continues. An item queued while
        // Copilot winds down (not paused) must not be answered with the stopped task still pending.
        if (!paused) pending = false;
        return "none";
      }
      if (queued > 0) return "pump";
      if (paused) return "none";
      pending = false;
      return "continue";
    },
  };
}

// `asking`: a question of the agent waits for its answer (design 5.1 of the SDK migration). Its tool is in flight
// when the runtime shows one, but the request may come before it: the interrupt of a mid-turn delivery must not run
// while Copilot waits for the answer. `limitHold`: the session is over its credit limit (its card waits for an answer, or
// you stopped there): nothing goes out before the limit is raised, in canDeliverIdle and canSteer too.
const canDeliverMidTurn = (s) =>
  !!(s.enabled && !s.paused && s.prompting && !s.edit && !s.historyOp && !s.holdInbox && !s.deleting && !s.dead && !s.asking && !s.limitHold && s.inFlight === 0 && s.head && !s.head.command);

const canDeliverIdle = (s) => !!(!s.busy && !s.paused && !s.edit && !s.historyOp && !s.holdInbox && !s.deleting && !s.dead && !s.limitHold && s.queued > 0);

const pauseOnStop = ({ enabled, queued }) => !!(enabled && queued > 0);

// Copilot's own queue for a message you type during a turn (the Settings option "Send messages during a turn to
// Copilot at once", docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md section 4.2): the note on its bubble
const STEER_NOTE = "sent during the turn";
const STEER_STOPPED = "sent during the turn · stopped with the turn";
// Copilot never took it: it was still waiting in Copilot's queue when the turn was stopped (no turn of the history)
const STEER_UNREAD = "sent during the turn · still waiting when the turn was stopped";

/**
 * Whether a message you type now goes to Copilot's own queue at once instead of the app's queue (or the hold of your
 * messages while busy): the option is on (`enabled`: also on the SDK path only), a prompt of this view runs, and it is
 * plain text of yours (`command`: a slash command, /agent or /rename, waits as before). Not during an edit or a
 * fork/delete, nor while a mid-turn send of the app's queue waits for its switch point or after your Stop
 * (`blocked`: chain.steerBlocked()), nor in a dead or deleting view, nor over the credit limit (`limitHold`).
 */
const canSteer = (s) => !!(s.enabled && s.prompting && !s.blocked && !s.command && !s.edit && !s.historyOp && !s.deleting && !s.dead && !s.limitHold);

function statusText({ busy, dead, deleting, queued = 0, paused, held = 0, agents = 0, limit = false }) {
  if (deleting) return "Deleting session…";
  if (busy) return `Working…${queued > 0 ? ` (${queued} queued)` : ""}${paused ? " (queue paused)" : ""}`;
  if (dead) return "Copilot process ended";
  if (limit) return `Credit limit reached${queued > 0 ? ` (${queued} queued)` : ""}`;
  if (queued > 0) return paused ? `Queue paused (${queued})` : `${queued} message(s) waiting`;
  if (held > 0) return held === 1 ? "1 message waiting for approval" : `${held} messages waiting for approval`;
  if (agents > 0) return "Waiting for subagents…";
  return "";
}

/**
 * Up in the first line of the message box takes your queued messages back (as Claude Code does): their texts go in
 * front of the draft, one per line, and leave the queue; relay items stay. `caret` is the end of the taken text.
 * Null when nothing of yours is queued.
 */
function takeBack(queue, draft) {
  const own = queue.filter((item) => item.kind === "app");
  if (!own.length) return null;
  const taken = own.map((item) => item.text).join("\n");
  return { text: draft.trim() ? `${taken}\n${draft}` : taken, caret: taken.length, rest: queue.filter((item) => item.kind !== "app") };
}

const MessageQueue = { MARKER, END, END_MORE, OLD_ENDS, CONTINUE_PROMPT, CONTINUE_LABEL, ABORT_TEXT, STEER_NOTE, STEER_STOPPED, STEER_UNREAD, wrap, unwrap, isContinuePrompt, isAbortChunk, createToolTracker, createChain, createFollowUp, canDeliverMidTurn, canDeliverIdle, pauseOnStop, canSteer, statusText, takeBack };
globalThis.MessageQueue = MessageQueue;
if (typeof module !== "undefined") module.exports = MessageQueue;
