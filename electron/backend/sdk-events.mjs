// SDK session events to session updates (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 3).
//
// The translator is pure: it holds only the small state section 3 names, so the tests run it on the fixture files of
// test/fixtures/sdk/events. The updates are the app's own contract (session-updates.mjs); the signals are for the
// backend only (refresh a list, a turn event, a permission), never for the window.

/** The chunk a Stop shows and the switch point of a mid-turn send (renderer/message-queue.js, ABORT_TEXT). */
export const CANCELLED_TEXT = "Info: Operation cancelled by user";

const text = (t) => ({ type: "text", text: t });
const meta = (owner) => (owner ? { _meta: { "github.com/copilot": { agentId: owner } } } : {});
const chunk = (kind, t, messageId, owner) => ({ sessionUpdate: kind, content: text(t), ...(messageId != null ? { messageId } : {}), ...meta(owner) });

/** A user message the runtime injected (a skill's hidden text, an autopilot continuation): not the user's. */
const injected = (data) => !!data.source || !!data.isAutopilotContinuation;

/**
 * `replay`: the events are a stored history (`session.getEvents()` after a resume), not a live stream.
 * `push(event)` returns `{ updates, signals }`; an event the translator does not know gives neither.
 */
export function createTranslator({ replay = false } = {}) {
  const streamedMessages = new Set(); // message ids whose deltas were translated
  const streamedReasoning = new Set(); // reasoning ids whose deltas were translated

  function translate(e, out) {
    const d = e.data ?? {};
    const owner = typeof e.agentId === "string" && e.agentId ? e.agentId : null;
    switch (e.type) {
      case "assistant.message_delta":
        if (d.messageId != null) streamedMessages.add(d.messageId);
        if (typeof d.deltaContent === "string" && d.deltaContent) out.updates.push(chunk("agent_message_chunk", d.deltaContent, d.messageId, owner));
        return;
      case "assistant.message":
        // the stored history has no reasoning events: the thought of a message is its reasoningText there
        if (replay && typeof d.reasoningText === "string" && d.reasoningText) {
          out.updates.push(chunk("agent_thought_chunk", d.reasoningText, `${d.messageId}:reasoning`, owner));
        }
        if (streamedMessages.has(d.messageId)) return;
        if (typeof d.content === "string" && d.content) out.updates.push(chunk("agent_message_chunk", d.content, d.messageId, owner));
        return;
      case "assistant.reasoning_delta":
        if (d.reasoningId != null) streamedReasoning.add(d.reasoningId);
        if (typeof d.deltaContent === "string" && d.deltaContent) out.updates.push(chunk("agent_thought_chunk", d.deltaContent, d.reasoningId, owner));
        return;
      case "assistant.reasoning":
        if (streamedReasoning.has(d.reasoningId)) return;
        if (typeof d.content === "string" && d.content) out.updates.push(chunk("agent_thought_chunk", d.content, d.reasoningId, owner));
        return;
      case "user.message":
        // a sub-agent's user message is the prompt of its task; an injected one was never typed
        if (owner || injected(d) || typeof d.content !== "string") return;
        out.updates.push({ sessionUpdate: "user_message_chunk", content: text(d.content) });
        return;
      case "session.info":
        // every abort is followed by one: the line a Stop shows, and the marker of a mid-turn send (section 4.2)
        if (!owner && d.infoType === "cancellation") out.updates.push(chunk("agent_message_chunk", CANCELLED_TEXT, null, null));
        return;
      default:
        return; // most events are nobody's business here (model.*, system.message, …)
    }
  }

  return {
    push(event) {
      const out = { updates: [], signals: [] };
      if (!event || typeof event.type !== "string") return out;
      translate(event, out);
      return out;
    },
  };
}
