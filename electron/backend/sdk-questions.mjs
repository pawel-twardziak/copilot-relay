// Questions from the agent (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 5.1, task 4.4): the
// SDK's user-input request (`interaction.onUserInputRequest`, the question-and-answer form of the `ask_user` tool) as
// the card the window shows, and the SDK's answer for what the window sends back. Pure: no SDK, no I/O.
//
// The request is `{ question, choices?, allowFreeform?, requestId? }` and the answer `{ answer, wasFreeform }`
// (types.d.ts UserInputRequest, UserInputResponse) [types]. No run has asked a question yet: it needs a model turn.

const OWNER_KEY = "github.com/copilot";

/**
 * What a cancel answers: a Stop, the close, the runtime's end, a card that went unanswered. The types give this
 * request no cancel (UserInputResponse is `{ answer, wasFreeform }`; only the elicitation form has one); the runtime
 * records a question the person dismissed with an empty answer (session-events.d.ts, the `user_input` response of a
 * human response: `answer` "empty when the person dismissed the question", `dismissed: true`). What the model is told
 * for it was never run (backlog).
 */
export const CANCELLED = Object.freeze({ answer: "", wasFreeform: false });

/** A value of a request as text: "" for none. */
export const text = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));

/** The texts of a list that are not blank, each once, in order; [] for what is no list. */
export const texts = (list) => [...new Set((Array.isArray(list) ? list : []).filter((c) => typeof c === "string" && c.trim()))];

/** The tool call of a card of the agent's (a question, a plan-mode exit request: design 5.2): `{ toolCallId }` with
 *  the owner's `_meta`, the shape of a permission card's tool call; `toolCallId` null when the backend does not know
 *  it. */
export function askToolCall(toolCallId, owner) {
  return { toolCallId: typeof toolCallId === "string" && toolCallId ? toolCallId : null, ...(owner ? { _meta: { [OWNER_KEY]: { agentId: owner } } } : {}) };
}

/**
 * The card of a request: `{ reqId, question, choices, allowFreeform, toolCall }`. `choices` are the request's texts
 * that are not empty, each once, in order. `allowFreeform` follows the request (the SDK's default is true); a question
 * without choices takes words whatever it says, since nothing else could answer it. `toolCall` is `{ toolCallId }`
 * with the owner's `_meta` (the shape of a permission card's tool call) when the backend knows them from the
 * `user_input.requested` event (the request itself names neither); `toolCallId` is null otherwise.
 */
export function questionCard(request, { reqId, toolCallId = null, owner = null } = {}) {
  const r = request && typeof request === "object" ? request : {};
  const choices = texts(r.choices);
  return {
    reqId,
    question: text(r.question),
    choices,
    allowFreeform: r.allowFreeform !== false || choices.length === 0,
    toolCall: askToolCall(toolCallId, owner),
  };
}

/**
 * The SDK's answer for what the window (or main) sends for `card`: null or undefined cancels (CANCELLED);
 * `{ answer, wasFreeform: false }` must be one of the card's choices; `{ answer, wasFreeform: true }` is any text that
 * is not blank, also where the card offers no text box (the keeper's refusal is words, and the model reads words for
 * any question). Returns null for anything else: no answer the request can take, so it stays open.
 */
export function answerFor(card, answer) {
  if (answer == null) return { ...CANCELLED };
  if (typeof answer !== "object" || typeof answer.answer !== "string" || typeof answer.wasFreeform !== "boolean") return null;
  if (!answer.wasFreeform) return (card?.choices ?? []).includes(answer.answer) ? { answer: answer.answer, wasFreeform: false } : null;
  return answer.answer.trim() ? { answer: answer.answer, wasFreeform: true } : null;
}
