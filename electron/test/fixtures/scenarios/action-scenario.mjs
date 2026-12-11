// The scenario of the UI check action-e2e (scripts/ui-check/checks.mjs): like child-prompt-scenario.mjs (unique ids,
// every prompt plays { relay: "prompt" }, so "create_session <name> <task>" calls that relay tool), and a prompt whose
// last line is "relay_json <tool> <json>" calls any relay tool with those arguments (set_pinned, insert_input…). A
// close_session call keeps its turn running after the tool's answer: a tool waits for its permission, so the check
// can approve the close card while the turn runs.
const hold = (n) => [
  { u: { sessionUpdate: "tool_call", toolCallId: `h${n}`, title: "echo ok", kind: "execute", status: "pending" } },
  { perm: { toolCallId: `h${n}`, title: "echo ok", kind: "execute", status: "pending" } },
  { u: { sessionUpdate: "tool_call_update", toolCallId: `h${n}`, status: "completed" } },
  { end: "end_turn" },
];

export default {
  uniqueIds: true,
  prompts: (text, n) => (/(?:^|\n\n)relay_json close_session [^\n]*$/.test(text) ? [{ relay: "prompt" }, ...hold(n)] : [{ relay: "prompt" }]),
};
