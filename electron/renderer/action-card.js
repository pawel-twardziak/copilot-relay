// The action cards of close_session, set_pinned and delete_session, and insert_input's text (design
// 2026-12-11-session-start-actions, 3.4 and 3.5), without the DOM: the words a card shows, the outcome the session that
// asked is told, and what an inserted text makes of the message box. The names are model-visible: plain text only.
// Loaded as a classic <script> (sets globalThis.ActionCard) and via require() in tests.
(function () {
  "use strict";

  const TITLES = { close: "Close a session", pin: "Pin a session", unpin: "Unpin a session", delete: "Delete a session" };
  const DONE = { close: "Closed", pin: "Pinned", unpin: "Unpinned", delete: "Deleted" };

  /** The card's title and its question: '<caller> asks to <op> "<target>"' (delete: "… from disk"), "itself" when
   *  the session asks about itself. */
  function actionText({ op, targetName, self, callerName }) {
    const target = self ? "itself" : `"${targetName}"`;
    return { title: TITLES[op] ?? "Change a session", body: `${callerName} asks to ${op} ${target}${op === "delete" ? " from disk" : ""}.` };
  }

  /** What the session that asked is told once the action ran. */
  const doneText = (op, name) => `${DONE[op] ?? "Done:"} "${name}".`;
  /** A pin or unpin of a session that already is so: the app answers it without a card. */
  const alreadyText = (op, name) => `"${name}" is already ${op === "pin" ? "pinned" : "unpinned"}.`;
  /** The answer to a pin of a sub-session. */
  const NOT_MAIN = "Only a main session can be pinned.";
  /** The target went away between the request and the approval. */
  const goneText = (name) => `"${name}" is no longer there.`;

  /** The message box after an insert: the text after what is there, never in its place (blanks only: the text alone).
   *  A space between them, or a line break when the text has lines of its own; nothing after a line break. */
  function insertText(current, text) {
    const now = typeof current === "string" ? current : "";
    if (!now.trim()) return text;
    if (now.endsWith("\n")) return now + text;
    return now + (text.includes("\n") ? "\n" : " ") + text;
  }

  const ActionCard = { actionText, doneText, alreadyText, NOT_MAIN, goneText, insertText };
  globalThis.ActionCard = ActionCard;
  if (typeof module !== "undefined") module.exports = ActionCard;
})();
