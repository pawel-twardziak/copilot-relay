// The disk check of an edited file: main keeps the bytes each edit started from (its bases), compares them with the
// disk before every save, merges and writes. Main process only, no electron import. Bytes are compared, never times.
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { decode, encode, notEditable } from "./edit-text.mjs";
import { localRealpath } from "./file-access.mjs";
import { plainText } from "./merge-text.mjs";

// How often a save compares again when the disk changes before its write.
const MAX_ROUNDS = 3;
const DELETED_TOKEN = "deleted";

const isString = (value) => typeof value === "string";
const ifExists = (promise) => promise.catch((err) => {
  if (err.code === "ENOENT") return null;
  throw err;
});

/**
 * allowed(path): files:read returned it in this run. isNetwork(path) resolves whether it is a network location. merge:
 * as createMerger gives it; replaceFile: as createFileWriter does. A base is { id, text }, its id valid until the edit
 * of its file ends. What is refused, and a failed write, throws a message for the user.
 */
export function createFileEdit({ allowed, isNetwork, merge, replaceFile }) {
  const edits = new Map(); // path -> Map(base id -> bytes)
  const turns = new Map(); // path -> the end of its last call
  const saves = new Set(); // the running and waiting ones
  let lastId = 0;

  // Equal bytes share one base.
  function addBase(bases, bytes) {
    let id = [...bases].find(([, known]) => known.equals(bytes))?.[0];
    if (id === undefined) bases.set((id = String(++lastId)), bytes);
    return { id, text: decode(bytes).text };
  }

  function checkRequest(file, ...strings) {
    if (![file, ...strings].every(isString)) throw new Error("Invalid edit request");
    if (!allowed(file)) throw new Error("This file was not opened in the preview");
  }

  // Looked up when the call comes, so that an end during it breaks nothing.
  function basesWith(file, baseId) {
    const bases = edits.get(file);
    if (!bases?.has(baseId)) throw new Error("This edit has ended. Copy your text and open the file again.");
    return bases;
  }

  // The calls of one file run one at a time: a read during a write in place would see half of it.
  function inTurn(file, job) {
    const result = (turns.get(file) ?? Promise.resolve()).then(job);
    const end = result.then(() => {}, () => {}).then(() => {
      if (turns.get(file) === end) turns.delete(file);
    });
    turns.set(file, end);
    return result;
  }

  // Is the file there? Throws when its path, or that of its folder when it is missing, now leads elsewhere.
  async function exists(file) {
    if (await isNetwork(file)) throw new Error(`Network paths are not opened: ${file}`);
    const real = await localRealpath(file);
    if (real === file) return true;
    if (real === null) {
      const folder = path.dirname(file);
      if ([folder, null].includes(await localRealpath(folder))) return false;
    }
    throw new Error(`This path now leads elsewhere: ${file}`);
  }

  /**
   * The disk now: null without a file, else { bytes, refused }, refused being why it cannot be edited (null for the
   * base's own bytes, whatever they are). Without `whole` a file that its size alone refuses is not read: no bytes.
   */
  async function readDisk(file, { base = null, whole = false } = {}) {
    const stats = await exists(file) ? await ifExists(lstat(file)) : null;
    if (!stats) return null;
    if (!stats.isFile()) throw new Error(`This is not a file any more: ${file}`);
    const tooLarge = stats.size === base?.length ? null : notEditable(Buffer.alloc(0), stats.size);
    if (tooLarge && !whole) return { refused: tooLarge };
    const bytes = await ifExists(readFile(file));
    return bytes && { bytes, refused: base?.equals(bytes) ? null : notEditable(bytes, bytes.length) };
  }

  // My text and a disk that is not the base, both text. `text`: the two together, when they do not overlap.
  async function combine(text, baseText, diskText) {
    if (text === diskText) return { status: "equal" };
    if (text === baseText) return { status: "merged", text: diskText };
    if (diskText === baseText) return { status: "merged", text }; // only its line ends or its BOM changed
    let result;
    try {
      result = await merge(baseText, text, diskText);
    } catch (err) {
      return { status: "unmerged", reason: err.message };
    }
    const both = plainText(result);
    return both === null ? { status: "conflicts", ...result } : { status: "merged", text: both };
  }

  // What the disk means for my text, before anything is written: the answer of refresh.
  async function compare(bases, base, text, disk) {
    if (!disk) return { status: "deleted", token: DELETED_TOKEN };
    if (disk.refused) return { status: "not-text", token: createHash("sha256").update(disk.bytes).digest("hex") };
    if (disk.bytes.equals(base)) return { status: "same" };
    const diskBase = addBase(bases, disk.bytes);
    return { ...await combine(text, decode(base).text, diskBase.text), base: diskBase };
  }

  async function write(file, text, disk, ref) {
    if (!disk && await localRealpath(path.dirname(file)) === null) {
      throw new Error(`The folder of this file is deleted: ${path.dirname(file)}`);
    }
    const bytes = encode(text, ref);
    return (await replaceFile(file, bytes, disk?.bytes ?? null)).written ? bytes : null;
  }

  async function saveRound(file, text, bases, base, confirmed) {
    const disk = await readDisk(file, { base, whole: true });
    const answer = await compare(bases, base, text, disk);
    if (answer.status === "merged") {
      if (answer.text === answer.base.text) return { ...answer, saved: answer.base };
      const written = await write(file, answer.text, disk, disk.bytes);
      return written && { ...answer, saved: addBase(bases, written) };
    }
    if (answer.status === "same" && text === decode(base).text) return { status: "equal", base: addBase(bases, base) };
    if (answer.status !== "same" && !(answer.token && answer.token === confirmed)) return answer;
    const written = await write(file, text, disk, base);
    return written && { status: "saved", base: addBase(bases, written) };
  }

  return {
    /** Starts an edit, or goes on with it: { base } or { refused: reason }. Earlier bases stay valid. */
    async edit(file) {
      checkRequest(file);
      if (!edits.has(file)) edits.set(file, new Map());
      const bases = edits.get(file);
      return inTurn(file, async () => {
        const disk = await readDisk(file);
        if (!disk) return { refused: "This file is deleted." };
        return disk.refused ? { refused: disk.refused } : { base: addBase(bases, disk.bytes) };
      });
    },

    /** The disk against a base: "same", "changed", "deleted" or "not-text" (no longer editable). */
    async peek(file, baseId) {
      checkRequest(file, baseId);
      const base = basesWith(file, baseId).get(baseId);
      return inTurn(file, async () => {
        const disk = await readDisk(file, { base });
        if (!disk) return "deleted";
        if (disk.refused) return "not-text";
        return disk.bytes.equals(base) ? "same" : "changed";
      });
    },

    /**
     * Takes the disk's changes into `text`, writing nothing. `base` is the disk now. Resolves to one of
     * { status: "same" }, { status: "equal", base }, { status: "merged", text, base },
     * { status: "conflicts", pieces, endNewline, base }, { status: "unmerged", reason, base } (the merge failed),
     * { status: "deleted" | "not-text", token }.
     */
    async refresh(file, text, baseId) {
      checkRequest(file, text, baseId);
      const bases = basesWith(file, baseId);
      const base = bases.get(baseId);
      return inTurn(file, async () => compare(bases, base, text, await readDisk(file, { base, whole: true })));
    },

    /**
     * Writes `text`, merged with the disk's changes. Answers as refresh, except: { status: "saved", base } when the
     * disk was the base, and "merged" has also `saved`, the base of what was written. With any other status nothing is
     * written; after "deleted" and "not-text" a save with `confirmed: token` writes, if the disk is still as it was.
     */
    async save(file, text, baseId, confirmed = null) {
      checkRequest(file, text, baseId, confirmed ?? "");
      const bases = basesWith(file, baseId);
      const base = bases.get(baseId);
      const saving = inTurn(file, async () => {
        for (let round = 1; round <= MAX_ROUNDS; round++) {
          const answer = await saveRound(file, text, bases, base, confirmed);
          if (answer) return answer;
        }
        throw new Error("The file keeps changing on disk. Try again.");
      });
      saves.add(saving);
      return saving.finally(() => saves.delete(saving));
    },

    /** Drops the bases of a file, or of all; a running save still ends. */
    end: (file) => void edits.delete(file),
    endAll: () => edits.clear(),

    /** Is a save running or waiting? idle() settles when none is. */
    saving: () => saves.size > 0,
    async idle() {
      while (saves.size) await Promise.allSettled(saves);
    },
  };
}
