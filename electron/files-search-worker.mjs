// The scan behind changes-search.mjs, in a worker thread so main never blocks on it. Protocol (content-search.mjs):
// main posts { seq, query, ids: [{ id, path }] } (real paths); the worker answers { seq, result } or
// { seq, cancelled: true } (a newer query came: the scan stops at the next file). result: { cancelled: false, files,
// total, matches, more }: the first MAX_FILES files with a match, in the order asked, as { id, count, more, hits }, and
// the numbers of all (more: a file has more matches than the find bar counts, the count is that limit). A hit is { k, line, snippet }: the k-th match of the file, as the find bar counts them, and its line (from 1).
// A file that is binary, larger than the preview's limit or unreadable is skipped.
import { createRequire } from "node:module";
import { stat } from "node:fs/promises";
import { parentPort } from "node:worker_threads";
import { readPreview } from "./file-access.mjs";

const FindText = createRequire(import.meta.url)("./renderer/find-text.js");

const MAX_FILES = 50;
const MAX_HITS = 3;
const MAX_CONCURRENT_READS = 8;
let latestSeq = 0;

/** The line [from, to) of text that holds position at. */
function lineAt(text, at) {
  const from = text.lastIndexOf("\n", at - 1) + 1;
  const to = text.indexOf("\n", at);
  return { from, to: to === -1 ? text.length : to };
}

function searchText(text, query) {
  const found = FindText.findInText(text, query, { limit: FindText.MATCH_LIMIT + 1 });
  let line = 1;
  let counted = 0; // the newlines before this position are in `line`
  const hits = found.slice(0, MAX_HITS).map(({ start, end }, k) => {
    for (let i = text.indexOf("\n", counted); i !== -1 && i < start; i = text.indexOf("\n", i + 1)) line++;
    counted = start;
    const { from, to } = lineAt(text, start);
    const raw = text.slice(from, to).trimEnd();
    const indent = raw.length - raw.trimStart().length;
    return { k, line, snippet: FindText.makeSnippet(raw.slice(indent), start - from - indent, end - from - indent) };
  });
  return { count: Math.min(found.length, FindText.MATCH_LIMIT), more: found.length > FindText.MATCH_LIMIT, hits };
}

async function scan({ seq, query, ids }) {
  const results = new Array(ids.length).fill(null);
  let next = 0;
  const read = async () => {
    while (next < ids.length && seq === latestSeq) {
      const i = next++;
      try {
        if (!(await stat(ids[i].path)).isFile()) continue; // opening a named pipe would hang
        const { text } = await readPreview(ids[i].path);
        const r = typeof text === "string" ? searchText(text, query) : null;
        if (r?.count) results[i] = { id: ids[i].id, ...r };
      } catch {} // unreadable or gone
    }
  };
  await Promise.all(Array.from({ length: MAX_CONCURRENT_READS }, read));
  if (seq !== latestSeq) return { seq, cancelled: true };
  const files = results.filter(Boolean);
  const matches = files.reduce((n, f) => n + f.count, 0);
  return { seq, result: { cancelled: false, files: files.slice(0, MAX_FILES), total: files.length, matches, more: files.some((f) => f.more) } };
}

parentPort.on("message", (msg) => {
  latestSeq = msg.seq;
  scan(msg).then((reply) => parentPort.postMessage(reply));
});
