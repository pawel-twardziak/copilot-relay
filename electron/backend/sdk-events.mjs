// SDK session events to session updates (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 3).
//
// The translator is pure: it holds only the small state section 3 names, so the tests run it on the fixture files of
// test/fixtures/sdk/events. The updates are the app's own contract (session-updates.mjs); the signals are for the
// backend only (refresh a list, a turn event, a permission), never for the window.
import { describeTool, toolResult } from "./sdk-tools.mjs";

/** The chunk a Stop shows and the switch point of a mid-turn send (renderer/message-queue.js, ABORT_TEXT). */
export const CANCELLED_TEXT = "Info: Operation cancelled by user";

const text = (t) => ({ type: "text", text: t });
const meta = (owner) => (owner ? { _meta: { "github.com/copilot": { agentId: owner } } } : {});
const chunk = (kind, t, messageId, owner) => ({ sessionUpdate: kind, content: text(t), ...(messageId != null ? { messageId } : {}), ...meta(owner) });

/** A user message the runtime injected (a skill's hidden text, an autopilot continuation): not the user's. */
const injected = (data) => !!data.source || !!data.isAutopilotContinuation;

/** A task's arguments as rawInput. The window links a sub-agent to its sync task by `mode === "sync"`, and the model
 *  leaves the mode of a sync task out in some calls: the translator writes it then. Anything else stays unchanged. */
function taskInput(args) {
  const isTask = args && typeof args === "object" && !Array.isArray(args) && args.agent_type && args.prompt;
  return isTask && args.mode == null ? { ...args, mode: "sync" } : args;
}

/**
 * `replay`: the events are a stored history (`session.getEvents()` after a resume), not a live stream.
 * `push(event)` returns `{ updates, signals }`; an event the translator does not know gives neither.
 */
export function createTranslator({ replay = false } = {}) {
  const streamedMessages = new Set(); // message ids whose deltas were translated
  const streamedReasoning = new Set(); // reasoning ids whose deltas were translated
  // toolCallId -> { toolName, kind, owner, arguments, mcpServerName, mcpConfigSource, running, completed }: a completion
  // carries no tool name, and sub-agent rules need to know whether a task had completed
  const tools = new Map();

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
      case "tool.execution_start": {
        if (typeof d.toolCallId !== "string") return;
        const { title, kind, locations } = describeTool(d);
        tools.set(d.toolCallId, {
          toolName: d.toolName,
          kind,
          owner,
          arguments: d.arguments,
          mcpServerName: d.mcpServerName ?? null,
          mcpConfigSource: d.mcpConfigSource ?? null,
          running: false,
          completed: false,
        });
        out.updates.push({ sessionUpdate: "tool_call", toolCallId: d.toolCallId, title, kind, status: "pending", rawInput: taskInput(d.arguments), locations, ...meta(owner) });
        return;
      }
      case "subagent.failed": {
        // a background task completed long ago: the window learns of the failure from this line. A sync task's own
        // failed completion follows, and the error is shown once, there.
        const task = tools.get(d.toolCallId);
        if (owner && task?.completed) out.updates.push(chunk("agent_message_chunk", `Error: ${d.error ?? "the sub-agent failed"}`, null, owner));
        return;
      }
      case "permission.completed":
        if (String(d.result?.kind ?? "").startsWith("approved")) running(d.toolCallId, out);
        return;
      case "tool.execution_progress":
      case "tool.shell_output":
        running(d.toolCallId, out);
        return;
      case "tool.execution_complete": {
        if (typeof d.toolCallId !== "string") return;
        const tool = tools.get(d.toolCallId);
        const fields = toolResult(tool ?? null, d);
        if (tool) tool.completed = true;
        out.updates.push({ sessionUpdate: "tool_call_update", toolCallId: d.toolCallId, ...fields, ...meta(tool ? tool.owner : owner) });
        return;
      }
      default:
        return; // most events are nobody's business here (model.*, system.message, …)
    }
  }

  /** A known tool runs: `in_progress` once, never after it finished. A stored history has no use for it. */
  function running(toolCallId, out) {
    const tool = tools.get(toolCallId);
    if (replay || !tool || tool.running || tool.completed) return;
    tool.running = true;
    out.updates.push({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", ...meta(tool.owner) });
  }

  return {
    push(event) {
      const out = { updates: [], signals: [] };
      if (!event || typeof event.type !== "string") return out;
      translate(event, out);
      return out;
    },
    /** What the translator knows of a tool call from its start (the permission decisions of section 5 need the owner
     *  and the MCP source), or null. */
    tool(toolCallId) {
      const tool = tools.get(toolCallId);
      return tool ? { ...tool } : null;
    },
  };
}
