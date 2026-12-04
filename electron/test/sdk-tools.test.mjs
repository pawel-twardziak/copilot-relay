// Tests for the tool cards of the SDK backend (electron/backend/sdk-tools.mjs): title, kind, paths and result content
// (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 3.2). The fixture runs are in sdk-events.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeTool, diffContent, patchFiles, toolResult } from "../backend/sdk-tools.mjs";
import { isRelayCall } from "../relay-tools.mjs";

const text = (t) => ({ type: "content", content: { type: "text", text: t } });

test("patchFiles: the add, update, delete and move lines, in order, CRLF or not", () => {
  const patch = "*** Begin Patch\r\n*** Add File: C:\\r\\a.txt\r\n+x\r\n*** Update File: C:\\r\\b.txt\r\n*** Move to: C:\\r\\c.txt\r\n@@\r\n-y\r\n+z\r\n*** Delete File: C:\\r\\d.txt\r\n*** End Patch\r\n";
  assert.deepEqual(patchFiles(patch), [
    { op: "add", path: "C:\\r\\a.txt" },
    { op: "update", path: "C:\\r\\b.txt" },
    { op: "move", path: "C:\\r\\c.txt" },
    { op: "delete", path: "C:\\r\\d.txt" },
  ]);
  assert.deepEqual(patchFiles(undefined), []);
  assert.deepEqual(patchFiles({ patch: "x" }), []);
});

test("describeTool: the file tools name their file, with the verb of Copilot's label", () => {
  assert.deepEqual(describeTool({ toolName: "view", toolTitle: "Viewing file", arguments: { path: "C:\\r\\a.txt" } }), {
    title: "Viewing C:\\r\\a.txt",
    kind: "read",
    locations: [{ path: "C:\\r\\a.txt" }],
  });
  assert.deepEqual(describeTool({ toolName: "view", arguments: { path: "/r/a.txt", view_range: [12, 40] } }).locations, [{ path: "/r/a.txt", line: 12 }]);
  assert.deepEqual(describeTool({ toolName: "create", toolTitle: "Creating file", arguments: { path: "/r/n.txt", file_text: "hi" } }), {
    title: "Creating /r/n.txt",
    kind: "edit",
    locations: [{ path: "/r/n.txt" }],
  });
  assert.deepEqual(describeTool({ toolName: "edit", toolTitle: "Editing file", arguments: { path: "/r/a.txt", old_str: "a", new_str: "b" } }), {
    title: "Editing /r/a.txt",
    kind: "edit",
    locations: [{ path: "/r/a.txt" }],
  });
  // without a path the label stays
  assert.equal(describeTool({ toolName: "view", toolTitle: "Viewing file", arguments: {} }).title, "Viewing file");
});

test("describeTool: apply_patch is an edit, a delete when it only deletes, a move when it moves", () => {
  const patch = (body) => `*** Begin Patch\n${body}\n*** End Patch\n`;
  assert.deepEqual(describeTool({ toolName: "apply_patch", toolTitle: "Applying patch", arguments: patch("*** Add File: /r/a.txt\n+x\n*** Update File: /r/b.txt\n@@\n-y\n+z") }), {
    title: "apply_patch",
    kind: "edit",
    locations: [{ path: "/r/a.txt" }, { path: "/r/b.txt" }],
  });
  assert.equal(describeTool({ toolName: "apply_patch", arguments: patch("*** Delete File: /r/a.txt\n*** Delete File: /r/b.txt") }).kind, "delete");
  assert.equal(describeTool({ toolName: "apply_patch", arguments: patch("*** Delete File: /r/a.txt\n*** Update File: /r/b.txt\n@@\n-x\n+y") }).kind, "edit");
  const move = describeTool({ toolName: "apply_patch", arguments: patch("*** Update File: /r/a.txt\n*** Move to: /r/b.txt\n@@\n-x\n+y") });
  assert.deepEqual([move.kind, move.locations], ["move", [{ path: "/r/a.txt" }, { path: "/r/b.txt" }]]);
  // a patch the tool got in another shape: nothing to parse, still an edit card
  assert.deepEqual(describeTool({ toolName: "apply_patch", arguments: { input: "?" } }), { title: "apply_patch", kind: "edit", locations: [] });
});

test("describeTool: search, shell, task, read_agent, MCP and the rest", () => {
  assert.deepEqual(describeTool({ toolName: "rg", toolTitle: "Searching files", arguments: { pattern: "x" } }), { title: "Searching files", kind: "search", locations: [] });
  assert.equal(describeTool({ toolName: "glob", arguments: {} }).title, "glob");
  // a shell tool shows its command (the first line), not Copilot's generic title
  const shell = { toolName: "powershell", toolTitle: "Running command", arguments: { command: "node --version\nnpm -v" }, shellToolInfo: { possiblePaths: [] } };
  assert.deepEqual(describeTool(shell), { title: "node --version", kind: "execute", locations: [] });
  assert.equal(describeTool({ toolName: "zsh", toolTitle: "Running command", arguments: { command: "ls" }, shellToolInfo: {} }).kind, "execute");
  assert.equal(describeTool({ toolName: "bash", toolTitle: "Running command", arguments: {} }).title, "Running command");
  assert.equal(describeTool({ toolName: "task", arguments: { description: "Count files", name: "count-files", agent_type: "explore", prompt: "p" } }).title, "Count files");
  assert.equal(describeTool({ toolName: "task", arguments: { name: "count-files" } }).title, "count-files");
  assert.equal(describeTool({ toolName: "task", arguments: {} }).title, "task");
  assert.deepEqual(describeTool({ toolName: "read_agent", arguments: { agent_id: "x" } }), { title: "read_agent", kind: "other", locations: [] });
  const mcp = describeTool({ toolName: "relay-send_message", toolTitle: "send_message", mcpServerName: "relay", arguments: {} });
  assert.deepEqual(mcp, { title: "relay-send_message", kind: "other", locations: [] });
  assert.ok(isRelayCall(mcp.title, "send_message"), "the reply fallback recognises a relay tool by its title");
  assert.deepEqual(describeTool({ toolName: "sql", toolTitle: "Querying todos", arguments: { query: "x" } }), { title: "Querying todos", kind: "other", locations: [] });
  assert.deepEqual(describeTool({ toolName: "report_intent", arguments: "odd" }), { title: "report_intent", kind: "other", locations: [] });
  // nothing at all must not throw
  assert.deepEqual(describeTool(), { title: "tool", kind: "other", locations: [] });
  assert.deepEqual(describeTool({ toolName: 7, arguments: null }), { title: "tool", kind: "other", locations: [] });
});

// a diff as Copilot writes it (fixture tools-edit): forward slashes, a/ and b/, /dev/null, copilot: marker lines
const CREATE = "\ndiff --git a/~/r/new.txt b/~/r/new.txt\ncreate file mode 100644\nindex 0000000..0000000\n--- a/dev/null\n+++ b/~/r/new.txt\ncopilot:whole-file-v1\n@@ -1,0 +1,1 @@\n+hello\n\n";
const EDIT = "\ndiff --git a/~/r/notes.txt b/~/r/notes.txt\nindex 0000000..0000000 100644\n--- a/~/r/notes.txt\n+++ b/~/r/notes.txt\n@@ -1,4 +1,4 @@\n first line\n-the old value\n+the new value\n last line\n \n";
const DELETE = "\ndiff --git a/~/r/new.txt b/dev/null\nindex 0000000..0000000 100644\n--- a/~/r/new.txt\n+++ b/dev/null\ncopilot:whole-file-v1\n@@ -1,1 +0,0 @@\n-hello\n\n";

test("diffContent: one diff item per part with the native path of the same position; headers are never content", () => {
  assert.deepEqual(diffContent(CREATE, [{ path: "C:\\r\\new.txt", kind: "create" }]), [{ type: "diff", path: "C:\\r\\new.txt", oldText: null, newText: "hello" }]);
  assert.deepEqual(diffContent(EDIT, ["C:\\r\\notes.txt"]), [{ type: "diff", path: "C:\\r\\notes.txt", oldText: "the old value", newText: "the new value" }]);
  assert.deepEqual(diffContent(DELETE, ["C:\\r\\new.txt"]), [{ type: "diff", path: "C:\\r\\new.txt", oldText: "hello", newText: "" }]);
  assert.deepEqual(diffContent(CREATE + EDIT, ["/a", "/b"]).map((c) => [c.path, c.newText]), [["/a", "hello"], ["/b", "the new value"]]);
  // two hunks of one file, CRLF, and lines that look like headers inside a hunk
  const two = "diff --git a/x b/x\r\n--- a/x\r\n+++ b/x\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n@@ -9 +9 @@\r\n---x\r\n+++y\r\n\\ No newline at end of file\r\n";
  assert.deepEqual(diffContent(two, ["/x"]), [{ type: "diff", path: "/x", oldText: "a\n--x", newText: "b\n++y" }]);
});

test("diffContent: when parts and paths do not pair up, the whole text is one text item", () => {
  assert.deepEqual(diffContent(CREATE + EDIT, ["/a"]), [text(CREATE + EDIT)]);
  assert.deepEqual(diffContent(CREATE, []), [text(CREATE)]);
  assert.deepEqual(diffContent("no diff here", ["/a"]), [text("no diff here")]);
  assert.deepEqual(diffContent("", ["/a"]), []);
  assert.deepEqual(diffContent(undefined, undefined), []);
});

test("toolResult: a result is text; a view's diff text stays text; an edit's diff becomes diff items with the paths of fileEdits", () => {
  assert.deepEqual(toolResult({ toolName: "rg", kind: "search" }, { success: true, result: { content: "a:1:x", detailedContent: "a:1:x" } }), {
    status: "completed",
    content: [text("a:1:x")],
    rawOutput: { content: "a:1:x" },
  });
  assert.deepEqual(toolResult({ toolName: "view", kind: "read" }, { success: true, result: { content: "body", detailedContent: EDIT } }).content, [text("body")]);
  assert.deepEqual(toolResult({ toolName: "apply_patch", kind: "edit" }, { success: true, fileEdits: [{ path: "C:\\r\\notes.txt", kind: "edit" }], result: { content: "Modified 1 file(s)", detailedContent: EDIT } }), {
    status: "completed",
    content: [{ type: "diff", path: "C:\\r\\notes.txt", oldText: "the old value", newText: "the new value" }],
    locations: [{ path: "C:\\r\\notes.txt" }],
    rawOutput: { content: "Modified 1 file(s)" },
  });
  // an edit without a diff text: its result as text, its files as locations
  assert.deepEqual(toolResult({ toolName: "edit", kind: "edit" }, { success: true, fileEdits: [{ path: "/r/a", kind: "edit" }], result: { content: "done" } }), {
    status: "completed",
    content: [text("done")],
    locations: [{ path: "/r/a" }],
    rawOutput: { content: "done" },
  });
});

test("toolResult: a tool the table does not know that changed files becomes an edit for the changes tracker", () => {
  const r = toolResult({ toolName: "write_file", kind: "other" }, { success: true, fileEdits: [{ path: "/r/a", kind: "create" }], result: { content: "ok", detailedContent: CREATE } });
  assert.equal(r.kind, "edit");
  assert.deepEqual(r.content, [{ type: "diff", path: "/r/a", oldText: null, newText: "hello" }]);
  assert.equal(toolResult({ toolName: "apply_patch", kind: "delete" }, { success: true, fileEdits: [{ path: "/r/a", kind: "delete" }], result: { content: "", detailedContent: DELETE } }).kind, undefined);
  // no start seen
  assert.equal(toolResult(null, { success: true, fileEdits: [{ path: "/r/a" }], result: { content: "ok" } }).kind, "edit");
});

test("toolResult: a failure carries the error's message and code", () => {
  assert.deepEqual(toolResult({ toolName: "task", kind: "other" }, { success: false, error: { message: "400 The requested model is not supported.", code: "failure" } }), {
    status: "failed",
    rawOutput: { message: "400 The requested model is not supported.", code: "failure" },
  });
  assert.equal(toolResult(null, {}).status, "failed");
  assert.equal(toolResult(null, undefined).status, "failed");
});

test("fix round: a shell title is the first non-blank line; a title is never empty", () => {
  assert.equal(describeTool({ toolName: "bash", arguments: { command: "\n  \nls -la\npwd" }, shellToolInfo: {} }).title, "ls -la");
  assert.equal(describeTool({ toolName: "bash", toolTitle: "Running command", arguments: { command: "\n \n" }, shellToolInfo: {} }).title, "Running command");
  assert.equal(describeTool({ toolName: "sql", toolTitle: "  " }).title, "sql");
  assert.equal(describeTool({ toolName: "task", arguments: { description: " " } }).title, "task");
  assert.equal(describeTool(null).title, "tool");
});

test("fix round: paths are unique, at start and at completion", () => {
  const patch = "*** Begin Patch\n*** Update File: /r/a\n@@\n-x\n+y\n*** Update File: /r/a\n@@\n-p\n+q\n*** End Patch\n";
  assert.deepEqual(describeTool({ toolName: "apply_patch", arguments: patch }).locations, [{ path: "/r/a" }]);
  assert.deepEqual(toolResult({ toolName: "edit", kind: "edit" }, { success: true, fileEdits: [{ path: "/r/a" }, { path: "/r/a" }], result: { content: "ok" } }).locations, [{ path: "/r/a" }]);
});

test("fix round: no rawOutput when no content items were sent", () => {
  assert.deepEqual(toolResult({ toolName: "rg", kind: "search" }, { success: true, result: { content: "" } }), { status: "completed", content: [] });
  assert.deepEqual(toolResult({ toolName: "rg", kind: "search" }, { success: true }), { status: "completed", content: [] });
});

test("fix round: a failure that changed files still names them, with an edit kind for a tool that is no edit", () => {
  assert.deepEqual(toolResult({ toolName: "apply_patch", kind: "edit" }, { success: false, fileEdits: [{ path: "/r/a", kind: "edit" }], error: { message: "hunk 2 failed" } }), {
    status: "failed",
    rawOutput: { message: "hunk 2 failed", code: undefined },
    locations: [{ path: "/r/a" }],
  });
  assert.equal(toolResult({ toolName: "write_file", kind: "other" }, { success: false, fileEdits: [{ path: "/r/a" }], error: { message: "x" } }).kind, "edit");
});
