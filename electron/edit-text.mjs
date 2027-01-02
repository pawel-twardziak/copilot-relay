// The text of an edited file: which files can be edited, and the way from the disk's bytes to the editor's text
// and back. A byte the user did not touch does not change: the BOM and the line ends come from the disk.
import { isUtf8 } from "node:buffer";
import { lineDiff } from "./line-diff.mjs";

const EDIT_MAX = 2 * 1024 * 1024;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Why the file cannot be edited, or null. buf holds the whole file. */
export function notEditable(buf, size) {
  if (size > EDIT_MAX) return "Files over 2 MB cannot be edited.";
  if (buf.includes(0)) return "This file is not a text file.";
  if (!isUtf8(buf)) return "This file is not valid UTF-8.";
  return null;
}

/** { text, bom, eol }: text without the BOM and with "\n" for "\r\n" (a lone "\r" stays); eol "lf" | "crlf" | "mixed". */
export function decode(buf) {
  const bom = buf.subarray(0, BOM.length).equals(BOM);
  const raw = buf.toString("utf8", bom ? BOM.length : 0);
  const all = raw.split("\n").length - 1;
  const crlf = raw.split("\r\n").length - 1;
  const eol = crlf === 0 ? "lf" : crlf === all ? "crlf" : "mixed";
  return { text: raw.replace(/\r\n/g, "\n"), bom, eol };
}

/** The bytes of `text` written with the BOM and line ends of `ref`, the bytes the edit started from. */
export function encode(text, ref) {
  const { text: before, bom, eol } = decode(ref);
  const body = eol === "mixed" ? withOwnEnds(text, before, ref) : text.split("\n").join(eol === "crlf" ? "\r\n" : "\n");
  return Buffer.concat([bom ? BOM : Buffer.alloc(0), Buffer.from(body, "utf8")]);
}

/**
 * Mixed line ends: an unchanged line keeps its own end, the lines of a changed range take the ends of the removed
 * lines in order, and the ones beyond them get LF.
 */
function withOwnEnds(text, before, ref) {
  const ends = ref.toString("utf8").split("\n").slice(0, -1).map((l) => (l.endsWith("\r") ? "\r\n" : "\n"));
  const lines = text.split("\n");
  const own = []; // own[j]: the end of the disk's line that line j of the text stands for
  let i = 0;
  let j = 0;
  for (const r of lineDiff(before.split("\n"), lines)) {
    while (j < r.fromB) own[j++] = ends[i++];
    for (let k = r.fromA; j < r.toB; j++, k++) own[j] = k < r.toA ? ends[k] : undefined;
    i = r.toA;
  }
  while (j < lines.length) own[j++] = ends[i++];
  return lines.map((line, n) => (n < lines.length - 1 ? line + (own[n] ?? "\n") : line)).join("");
}
