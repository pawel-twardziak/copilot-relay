// The scenario of the UI checks of the card of a reached credit limit (docs/superpowers/specs/2026-12-21-credit-limit-design.md;
// scripts/ui-check/checks.mjs, limit-card*, limit-relay). A prompt with CUT costs 47.26 credits and asks for a tool, so a
// limit it crosses cuts its work; one with FINISHED costs the same after its whole answer. `Continue.` is answered with
// WENT_ON, a moment later. Everything else (the relay tools, the agent without them, a delegated child's task) is
// fallback-scenario.mjs's.
import fallback from "./fallback-scenario.mjs";

export const CUT = "Check every file.";
export const FINISHED = "Say how many files there are.";
export const WENT_ON = "All the files are fine.";
export const COST = 47.26;

const RELAY_TOOL = /(?:^|\n\n)(?:send_message|create_session_json) /;
let n = 0;
const say = (text) => ({ u: { sessionUpdate: "agent_message_chunk", messageId: `limit-${++n}`, content: { type: "text", text } } });
const tool = () => {
  const toolCallId = `limit-tool-${++n}`;
  return [
    { u: { sessionUpdate: "tool_call", toolCallId, title: "ls", kind: "execute", status: "pending" } },
    { u: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" } },
  ];
};

export default {
  ...fallback,
  prompts: (text) => {
    if (RELAY_TOOL.test(text)) return fallback.prompts(text); // first: the prompt that sends CUT to another session holds it too
    if (text.includes(CUT)) return [say("I look at them."), ...tool(), { credits: COST }];
    if (text.includes(FINISHED)) return [say("Three."), { credits: COST }];
    if (text === "Continue.") return [{ wait: 200 }, say(WENT_ON)];
    const steps = fallback.prompts(text);
    return steps.length ? steps : [say("Noted.")];
  },
};
