// Three-way merge of an edited file through `git merge-file`. Main process only, no electron import. It works on copies
// in a private folder: no index and no repository is written.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { GIT_ENV } from "./repo-git.mjs";

// git's default marker length, and the longest one asked for.
const MIN_MARKER = 7;
const MAX_MARKER = 1000;
// `git merge-file` exits with the number of conflicts, at most this; anything else is an error.
const MAX_CONFLICTS_EXIT = 127;

const endLine = (text) => (text === "" || text.endsWith("\n") ? text : `${text}\n`);
const lines = (text) => text.match(/[^\n]*\n/g) ?? [];

// One longer than any run of a marker character in the texts, so that no line of theirs reads as a marker.
function markerSize(texts) {
  let longest = 0;
  for (const text of texts) {
    for (const [run] of text.matchAll(/<+|>+|=+|\|+/g)) longest = Math.max(longest, run.length);
  }
  const size = Math.max(MIN_MARKER, longest + 1);
  if (size > MAX_MARKER) throw new Error(`Cannot merge: a run of ${longest} marker characters`);
  return size;
}

// The final newline is merged apart: mine's when mine changed it, else disk's. An empty text has none of its own.
function mergedEndNewline(base, mine, disk) {
  const ends = (text) => (text === "" ? base : text).endsWith("\n");
  return ends(mine) !== ends(base) ? ends(mine) : ends(disk);
}

// The output of `git merge-file --diff3` → pieces. The lines that both sides of a conflict start or end with are text.
function parsePieces(output, size) {
  const marker = (char, label = "") => new RegExp(`^\\${char}{${size}}${label}\\r?\\n$`);
  const open = marker("<", " mine");
  const baseStart = marker("|", " base");
  const separator = marker("=");
  const close = marker(">", " disk");

  const pieces = [];
  let text = "";
  const flush = () => {
    if (text !== "") pieces.push({ text });
    text = "";
  };
  const addConflict = (mine, disk) => {
    let start = 0;
    while (start < mine.length && start < disk.length && mine[start] === disk[start]) start++;
    let end = 0;
    while (end < mine.length - start && end < disk.length - start && mine.at(-1 - end) === disk.at(-1 - end)) end++;
    const own = { mine: mine.slice(start, mine.length - end).join(""), disk: disk.slice(start, disk.length - end).join("") };
    text += mine.slice(0, start).join("");
    if (own.mine !== "" || own.disk !== "") {
      flush();
      pieces.push(own);
    }
    text += mine.slice(mine.length - end).join("");
  };

  // null outside a conflict; in one, the part being read: "mine", "base" (dropped) or "disk".
  let part = null;
  let conflict;
  let conflicts = 0;
  for (const line of lines(output)) {
    if (part === null && open.test(line)) {
      part = "mine";
      conflict = { mine: [], base: [], disk: [] };
      conflicts++;
    } else if (part === "mine" && baseStart.test(line)) part = "base";
    else if (part === "base" && separator.test(line)) part = "disk";
    else if (part === "disk" && close.test(line)) {
      part = null;
      addConflict(conflict.mine, conflict.disk);
    } else if (part === null) text += line;
    else conflict[part].push(line);
  }
  if (part !== null) throw new Error("git merge-file: a conflict without an end");
  flush();
  return { pieces, conflicts };
}

// run: as runProgram. tmpRoot: an existing folder for the copies. merge(base, mine, disk) takes three LF texts and
// resolves to { pieces: [{ text } | { mine, disk }], endNewline }; whatever it throws, the texts were not merged.
export function createMerger({ run, tmpRoot, timeoutMs = 10_000 }) {
  return async function merge(base, mine, disk) {
    const endNewline = mergedEndNewline(base, mine, disk);
    const texts = { mine: endLine(mine), base: endLine(base), disk: endLine(disk) };
    const names = Object.keys(texts);
    const all = Object.values(texts);
    const size = markerSize(all);
    // Room for every text and, for each of their lines, the four marker lines of a conflict.
    const outputLimit = all.reduce((sum, text) => sum + text.length + (lines(text).length + 1) * 4 * (size + 8), 0);

    const dir = await mkdtemp(path.join(tmpRoot, "merge-"));
    try {
      for (const name of names) await writeFile(path.join(dir, name), texts[name], { mode: 0o600 });
      const args = ["merge-file", "-p", "--diff3", `--marker-size=${size}`, ...names.flatMap((name) => ["-L", name]), ...names];
      let failure = null;
      let result;
      try {
        result = await run("git", args, { cwd: dir, env: GIT_ENV, timeoutMs, outputLimit, label: "git merge-file" });
      } catch (err) {
        if (err.code !== "EXIT" || !(err.exitCode >= 1 && err.exitCode <= MAX_CONFLICTS_EXIT)) throw err;
        failure = err;
        result = err;
      }
      // Every line of the output ends in "\n", as those of the texts do: without the last one, its end is missing.
      const { stdout, truncated, incomplete } = result;
      if (truncated || incomplete || (stdout !== "" && !stdout.endsWith("\n"))) throw new Error("git merge-file: its output was cut");
      const { pieces, conflicts } = parsePieces(stdout, size);
      // The exit status counts the conflicts: when the output holds another number of them, it is not the merge.
      if ((failure?.exitCode ?? 0) !== Math.min(conflicts, MAX_CONFLICTS_EXIT)) {
        throw failure ?? new Error("git merge-file: conflicts without an exit status");
      }
      return { pieces, endNewline };
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };
}

// The merged text, or null when there is a conflict.
export function plainText({ pieces, endNewline }) {
  if (pieces.some((piece) => piece.text === undefined)) return null;
  const text = pieces.map((piece) => piece.text).join("");
  return endNewline ? text : text.replace(/\n$/, "");
}
