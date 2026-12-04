// What a tool card shows for an SDK tool call: title, kind, paths and result content in the shapes of the session
// update contract (docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md, section 3.2). Pure; the translator in
// sdk-events.mjs calls it at a tool's start and at its completion.

const SEARCH = new Set(["rg", "grep", "glob"]);
const SHELLS = new Set(["powershell", "bash"]);
const FILE_KINDS = new Set(["edit", "delete", "move"]);

const str = (v) => (typeof v === "string" && v ? v : null);
const firstLine = (s) => s.split(/\r?\n/).find((l) => l.trim()) ?? "";
const textItem = (t) => ({ type: "content", content: { type: "text", text: t } });
const uniquePaths = (paths) => [...new Set(paths.filter((p) => typeof p === "string" && p))].map((path) => ({ path }));

const PATCH_LINE = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/;

/** The files an apply_patch text names, in order: `{ op: "add" | "update" | "delete" | "move", path }`. The patch is the
 *  tool's only argument; its paths are native, unlike the names of a diff text. */
export function patchFiles(patch) {
  if (typeof patch !== "string") return [];
  const ops = { "Add File": "add", "Update File": "update", "Delete File": "delete", "Move to": "move" };
  const out = [];
  for (const line of patch.split(/\r?\n/)) {
    const m = PATCH_LINE.exec(line);
    if (m && m[2].trim()) out.push({ op: ops[m[1]], path: m[2].trim() });
  }
  return out;
}

/**
 * The card of a tool at its start: `{ title, kind, locations }`. The paths of an edit are known here, before the file
 * changes, because the changes tracker takes its starting point from them. A tool not in the table gets `other`.
 */
export function describeTool(start = {}) {
  const card = describe(start ?? {});
  // a card always has a title: the window would show an empty badge
  return card.title.trim() ? card : { ...card, title: str(start?.toolName) ?? "tool" };
}

function describe({ toolName, toolTitle, arguments: args, mcpServerName, shellToolInfo }) {
  const name = str(toolName) ?? "tool";
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const label = str(toolTitle) ?? name;
  const filePath = str(a.path);
  switch (name) {
    case "view": {
      const line = Array.isArray(a.view_range) && Number.isInteger(a.view_range[0]) ? a.view_range[0] : null;
      return { title: filePath ? `Viewing ${filePath}` : label, kind: "read", locations: filePath ? [{ path: filePath, ...(line != null ? { line } : {}) }] : [] };
    }
    case "apply_patch": {
      const files = patchFiles(args);
      const kind = files.some((f) => f.op === "move") ? "move" : files.length && files.every((f) => f.op === "delete") ? "delete" : "edit";
      return { title: name, kind, locations: uniquePaths(files.map((f) => f.path)) };
    }
    case "create":
      return { title: filePath ? `Creating ${filePath}` : label, kind: "edit", locations: uniquePaths([filePath]) };
    case "edit":
      return { title: filePath ? `Editing ${filePath}` : label, kind: "edit", locations: uniquePaths([filePath]) };
    case "task":
      return { title: str(a.description) ?? str(a.name) ?? "task", kind: "other", locations: [] };
    case "read_agent":
      return { title: "read_agent", kind: "other", locations: [] };
  }
  if (SEARCH.has(name)) return { title: label, kind: "search", locations: [] };
  if (shellToolInfo || SHELLS.has(name)) {
    // the card shows the command (its first line); Copilot's own title is a generic "Running command"
    const command = str(a.command);
    return { title: (command && firstLine(command)) || label, kind: "execute", locations: [] };
  }
  if (mcpServerName) return { title: name, kind: "other", locations: [] }; // already <server>-<tool>, as isRelayTool expects
  return { title: label, kind: "other", locations: [] };
}

/**
 * Diff items from a `diff --git` text: one per part, in order, with the path of the edit at the same position (a diff
 * names files as `a/C:/…` or `/dev/null`, which the changes tracker would resolve to a wrong file). `newText` is the
 * added lines, `oldText` the removed ones or null when there are none. When the parts and the paths do not pair up,
 * the whole text is one text item and the caller puts the paths into `locations` only.
 */
export function diffContent(unifiedDiff, paths) {
  const text = typeof unifiedDiff === "string" ? unifiedDiff : "";
  const names = (Array.isArray(paths) ? paths : []).map((p) => (typeof p === "string" ? p : p?.path));
  const parts = [];
  let part = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      part = { added: [], removed: [], inHunk: false };
      parts.push(part);
      continue;
    }
    if (!part) continue;
    if (line.startsWith("@@")) {
      part.inHunk = true;
      continue;
    }
    // header lines (index, file modes, ---, +++, copilot:…) come before the first hunk; inside a hunk only + and -
    // lines are changes (context lines, "\ No newline", the blank line at the end are not)
    if (!part.inHunk) continue;
    if (line.startsWith("+")) part.added.push(line.slice(1));
    else if (line.startsWith("-")) part.removed.push(line.slice(1));
  }
  if (!parts.length || parts.length !== names.length || names.some((n) => typeof n !== "string" || !n)) return text ? [textItem(text)] : [];
  return parts.map((p, i) => ({ type: "diff", path: names[i], oldText: p.removed.length ? p.removed.join("\n") : null, newText: p.added.join("\n") }));
}

/**
 * The fields of a tool's completion update, from its start's description and the `tool.execution_complete` data.
 * `start` is `{ toolName, kind }` of the start, or null when no start was seen.
 */
export function toolResult(start, data) {
  const d = data ?? {};
  const edits = (Array.isArray(d.fileEdits) ? d.fileEdits : []).filter((f) => typeof f?.path === "string" && f.path);
  /** The files a tool changed, also when it failed half-way: the changes tracker must still see them. */
  const files = (out) => {
    if (!edits.length) return out;
    out.locations = uniquePaths(edits.map((f) => f.path));
    // a tool the table does not know still changed files: the changes tracker acts on edit kinds only
    if (!FILE_KINDS.has(start?.kind)) out.kind = "edit";
    return out;
  };
  if (d.success !== true) {
    const error = d.error ?? {};
    return files({ status: "failed", rawOutput: { message: error.message, code: error.code } });
  }
  const result = d.result ?? {};
  const content = typeof result.content === "string" ? result.content : "";
  const out = { status: "completed" };
  const detailed = typeof result.detailedContent === "string" ? result.detailedContent : "";
  // a view result is a diff text too (context lines only): only an edit's diff becomes diff items
  if ((edits.length || start?.toolName === "apply_patch") && detailed.includes("diff --git")) out.content = diffContent(detailed, edits);
  else out.content = content ? [textItem(content)] : [];
  // rawOutput is activity's fallback reader of the result text; without content items the window would print it raw
  if (out.content.length) out.rawOutput = { content };
  return files(out);
}
