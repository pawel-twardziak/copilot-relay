// One prompt whose answer is model-written HTML that tries to pose as the app or reach out of the window, and a web
// image in Markdown: what app.js md() must take out (model-html.js), for the UI check md-sanitize
// (scripts/ui-check/checks.mjs).
export const HOSTILE =
  "Hostile reply.\n\n" +
  '<img src="https://example.com/track.png" onerror="window.__pwned = 1">\n\n' +
  "<style>body { display: none }</style>\n\n" +
  '<span class="toast" style="color: red" id="prompt-dialog" data-path="C:/secret.txt">styled</span>\n\n' +
  "![web image](https://example.com/pic.png)\n";

export default {
  prompts: [
    [
      { u: { sessionUpdate: "agent_message_chunk", messageId: "h1", content: { type: "text", text: HOSTILE } } },
      { end: "end_turn" },
    ],
  ],
};
