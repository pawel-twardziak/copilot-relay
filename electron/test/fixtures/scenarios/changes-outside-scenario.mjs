// A scenario of the UI check changes-places (scripts/ui-check/checks.mjs) for the scripted agent: one edit of a file in
// a repository beside the session folder.
export default {
  prompts: [
    [
      { u: { sessionUpdate: "tool_call", toolCallId: "o1", title: "apply_patch", kind: "edit", status: "pending" } },
      {
        u: {
          sessionUpdate: "tool_call_update",
          toolCallId: "o1",
          status: "completed",
          content: [{ type: "diff", path: "../outside-repository/notes.txt", oldText: "", newText: "hello\n" }],
        },
      },
      { u: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Wrote notes.txt." } } },
      { end: "end_turn" },
    ],
  ],
};
