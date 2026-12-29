// The app's hook file of one scope on disk: the user's (`root` null) or one repository's, with its helpers in
// `copilot-relay/` beside it. No other hook file is read or written. The rules of the content are in hook-file.mjs.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dropHook, isEmpty, parseFile, putHook, runsOn, switchHook, validateHook } from "./hook-file.mjs";
import { PROMPT_SH } from "./hook-prompt.mjs";
import { isInside } from "./paths.mjs";

const NAME = "copilot-relay";

const inlinePrompt = (hook) => hook.kind === "prompt" && hook.source === "inline";

const readText = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

// Through a temp file and a rename, so Copilot never reads half a file.
function replaceFile(file, text) {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** `list(root)` and the writes `save`, `remove`, `setEnabled`; `root` null is the user's hooks. A write takes the
 *  `rev` of the list it is based on and throws (code HOOKS_CHANGED) when the files have changed since. */
export function createHookStore({ copilotHome, home, platform }) {
  const rules = platform === "win32" ? path.win32 : path.posix;
  const fromHome = (file) => (/^~[\\/]/.test(file) ? rules.join(home, file.slice(2)) : file);

  function pathsOf(root) {
    if (root !== null && !statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`The folder is gone: ${root}`);
    }
    const dir = root === null ? path.join(copilotHome(), "hooks") : path.join(root, ".github", "hooks");
    const helpers = path.join(dir, NAME);
    return { dir, helpers, file: path.join(dir, `${NAME}.json`), md: (id) => path.join(helpers, `${id}.md`) };
  }

  /** What is on disk; `rev` covers the JSON and the inline prompts' texts, "" without a file. */
  function read(at) {
    const none = { rev: "", error: "", hooks: [], foreign: [], data: { version: 1, hooks: {} } };
    let text;
    try {
      text = readFileSync(at.file, "utf8");
    } catch (e) {
      return e.code === "ENOENT" ? none : { ...none, error: e.message };
    }
    let parsed = none;
    let error = "";
    try {
      parsed = parseFile(text);
    } catch (e) {
      error = e.message;
    }
    const texts = parsed.hooks.filter(inlinePrompt).map((h) => [h.id, readText(at.md(h.id))]);
    const rev = createHash("sha256").update(JSON.stringify([text, texts])).digest("hex");
    const byId = new Map(texts);
    const hooks = parsed.hooks.map((h) => (inlinePrompt(h) ? { ...h, text: byId.get(h.id) } : h));
    return { rev, error, hooks, foreign: parsed.foreign, data: parsed.data };
  }

  function readForWrite(root, rev) {
    const at = pathsOf(root);
    const now = read(at);
    if (now.rev !== rev) {
      throw Object.assign(new Error("The hook file changed on disk. The list was read again."), { code: "HOOKS_CHANGED" });
    }
    if (now.error) throw new Error(now.error);
    return { at, now };
  }

  // The helpers go first and the unused ones last, so the JSON on disk never names a missing file.
  function write(at, before, data, changed) {
    const after = parseFile(JSON.stringify(data)).hooks;
    const kept = new Set(after.filter(inlinePrompt).map((h) => h.id));
    if (isEmpty(data)) {
      rmSync(at.file, { force: true });
    } else {
      mkdirSync(at.dir, { recursive: true });
      if (after.some((h) => h.kind === "prompt")) {
        mkdirSync(at.helpers, { recursive: true });
        const sh = path.join(at.helpers, "prompt.sh");
        if (readText(sh) !== PROMPT_SH) replaceFile(sh, PROMPT_SH);
        if (changed && inlinePrompt(changed)) replaceFile(at.md(changed.id), changed.text);
      }
      replaceFile(at.file, `${JSON.stringify(data, null, 2)}\n`);
    }
    for (const { id } of before.filter(inlinePrompt)) if (!kept.has(id)) rmSync(at.md(id), { force: true });
    if (!isEmpty(data)) return;
    rmSync(path.join(at.helpers, "prompt.sh"), { force: true });
    try {
      rmdirSync(at.helpers);
    } catch {
      // not there, or something else is in it
    }
  }

  // The form's file as it is stored: `~` expanded, relative when it is inside the repository.
  function storedFile(root, input) {
    const file = fromHome(input);
    const full = root === null ? file : rules.resolve(root, file);
    if (!isFile(full)) throw new Error(`The file does not exist: ${full}`);
    if (root === null || !rules.isAbsolute(file)) return file;
    // as written first, so a link inside the repository stays; then the real paths, for a linked repository
    for (const [child, parent] of [[full, rules.resolve(root)], [realpathSync(full), realpathSync(root)]]) {
      if (isInside(child, parent, platform)) return rules.relative(parent, child).split(rules.sep).join("/");
    }
    return file;
  }

  function list(root) {
    const at = pathsOf(root);
    const { rev, error, hooks, foreign } = read(at);
    const isMissing = (h) => {
      if (inlinePrompt(h)) return h.text === null;
      if (h.source !== "file") return false;
      return !isFile(rules.resolve(root ?? home, fromHome(h.file)));
    };
    return {
      file: at.file,
      rev,
      error,
      hooks: hooks.map((h) => ({ ...h, ...(inlinePrompt(h) ? { text: h.text ?? "" } : {}), missing: isMissing(h), runsHere: runsOn(h, platform) })),
      foreign,
    };
  }

  function save(root, input, rev) {
    const { at, now } = readForWrite(root, rev);
    const fields = validateHook(input, { scope: root === null ? "user" : "repo", platform });
    if (fields.source === "file") fields.file = storedFile(root, fields.file);
    fields.id ||= randomUUID();
    write(at, now.hooks, putHook(now.data, fields), fields);
    return fields.id;
  }

  function remove(root, id, rev) {
    const { at, now } = readForWrite(root, rev);
    if (now.hooks.some((h) => h.id === id)) write(at, now.hooks, dropHook(now.data, id));
  }

  function setEnabled(root, id, on, rev) {
    const { at, now } = readForWrite(root, rev);
    if (now.hooks.some((h) => h.id === id && h.enabled !== on)) write(at, now.hooks, switchHook(now.data, id, on));
  }

  return { list, save, remove, setEnabled };
}
