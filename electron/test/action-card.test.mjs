// Tests for renderer/action-card.js: the words of an action card (close, pin, unpin, delete a session) and the text an
// insert_input leaves in a message box (design 2026-12-11-session-start-actions, 3.4 and 3.5), and their wiring in
// renderer/app.js and index.html, read from their text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ActionCard = require("../renderer/action-card.js");
const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "renderer");
const appJs = readFileSync(path.join(RENDERER, "app.js"), "utf8");
const indexHtml = readFileSync(path.join(RENDERER, "index.html"), "utf8");

test("the card's title and question for each action, about a child", () => {
  const ask = (op) => ActionCard.actionText({ op, targetName: "docs-9f8e7d", self: false, callerName: "backend-a1b2c3" });
  assert.deepEqual(ask("close"), { title: "Close a session", body: 'backend-a1b2c3 asks to close "docs-9f8e7d".' });
  assert.deepEqual(ask("pin"), { title: "Pin a session", body: 'backend-a1b2c3 asks to pin "docs-9f8e7d".' });
  assert.deepEqual(ask("unpin"), { title: "Unpin a session", body: 'backend-a1b2c3 asks to unpin "docs-9f8e7d".' });
  assert.deepEqual(ask("delete"), { title: "Delete a session", body: 'backend-a1b2c3 asks to delete "docs-9f8e7d" from disk.' });
});

test("the card's question when the session asks about itself", () => {
  const ask = (op) => ActionCard.actionText({ op, targetName: "backend-a1b2c3", self: true, callerName: "backend-a1b2c3" }).body;
  assert.equal(ask("close"), "backend-a1b2c3 asks to close itself.");
  assert.equal(ask("pin"), "backend-a1b2c3 asks to pin itself.");
  assert.equal(ask("unpin"), "backend-a1b2c3 asks to unpin itself.");
  assert.equal(ask("delete"), "backend-a1b2c3 asks to delete itself from disk.");
});

test("what the session that asked is told once the action ran, or when nothing was to be done", () => {
  assert.equal(ActionCard.doneText("close", "docs"), 'Closed "docs".');
  assert.equal(ActionCard.doneText("pin", "docs"), 'Pinned "docs".');
  assert.equal(ActionCard.doneText("unpin", "docs"), 'Unpinned "docs".');
  assert.equal(ActionCard.doneText("delete", "docs"), 'Deleted "docs".');
  assert.equal(ActionCard.alreadyText("pin", "docs"), '"docs" is already pinned.');
  assert.equal(ActionCard.alreadyText("unpin", "docs"), '"docs" is already unpinned.');
  assert.equal(ActionCard.NOT_MAIN, "Only a main session can be pinned.");
  assert.equal(ActionCard.goneText("docs"), '"docs" is no longer there.');
});

test("an inserted text is appended to the message box, never in place of it", () => {
  assert.equal(ActionCard.insertText("", "/rename x"), "/rename x");
  assert.equal(ActionCard.insertText("  \n ", "/rename x"), "/rename x", "blanks only: the text alone");
  assert.equal(ActionCard.insertText("abc\n", "/rename x"), "abc\n/rename x", "after a line break: right after it");
  assert.equal(ActionCard.insertText("abc", "/rename x"), "abc /rename x", "after a word: a space between");
  assert.equal(ActionCard.insertText("abc", "line 1\nline 2"), "abc\nline 1\nline 2", "a multi-line text starts on a line of its own");
  assert.equal(ActionCard.insertText(undefined, "x"), "x");
});

test("the window loads the module before app.js and shows the cards and inserts main sends", () => {
  assert.ok(indexHtml.indexOf('<script src="action-card.js"></script>') !== -1, "index.html loads action-card.js");
  assert.ok(indexHtml.indexOf('<script src="action-card.js"></script>') < indexHtml.indexOf('<script src="app.js"></script>'));
  assert.match(appJs, /api\.onActionRequest\(\(r\) => forView\(r\.sessionId, \(v\) => v\.actionCard\(r\)\)\);/);
  // an insert for a view that is not open here is dropped: forView would keep it for a view opened later
  assert.match(appJs, /api\.onInsertInput\(\(\{ sessionId, text \}\) => views\.get\(sessionId\)\?\.insertInput\(text\)\);/);
});

test("the delete card and the delete-tree dialog build their \"Delete too\" rows in one place", () => {
  assert.equal(appJs.match(/h\("label", \{\}, box, "Delete too"\)/g)?.length, 1, "one row builder");
  assert.match(appJs, /function askDeleteTree\([^]*?deleteRows\(idx, s\.sessionId, below\)/);
  assert.match(appJs, /actionCard\([^]*?deleteRows\(tree, targetSessionId, /);
});
