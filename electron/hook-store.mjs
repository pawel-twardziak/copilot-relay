// The app's hook file of one scope on disk: the user's (`root` null) or one repository's, with its helpers in
// `copilot-relay/` beside it. No other hook file is read or written. The rules of the content are in hook-file.mjs.
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dropHook, isEmpty, needsExecutable, parseFile, putHook, runsOn, switchHook, validateHook } from "./hook-file.mjs";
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

const isExecutable = (file) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// Through a temp file and a rename, so Copilot never reads half a file. The temp name is new and must not exist: a
// cloned repository may hold a link under a name it can guess.
function replaceFile(file, content) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    bestEffort(() => rmSync(tmp, { force: true }));
    throw e;
  }
}

// For what must not turn a finished write, or the error of a failed one, into another failure.
function bestEffort(fn) {
  try {
    fn();
  } catch (e) {
    console.warn(`[hooks] clean-up failed: ${e.message}`);
  }
}

// Replaces `file` and returns the way back to what it was.
function replaceUndoably(file, content) {
  const existed = existsSync(file);
  let previous = null;
  try {
    previous = readFileSync(file);
  } catch {
    // not there, or not a file that can be read
  }
  replaceFile(file, content);
  return () => {
    if (previous) replaceFile(file, previous);
    else if (!existed) rmSync(file, { force: true });
  };
}

/** The runtime's answer to hooks.discover for the read-only list, without the rows of `file`, the app's own. */
export function otherHooks(answer, file, platform) {
  const real = (f) => {
    try {
      return realpathSync(f);
    } catch {
      return f;
    }
  };
  const isOwn = ({ definitionFileUri }) => {
    try {
      return isInside(real(fileURLToPath(definitionFileUri)), real(file), platform);
    } catch {
      return false; // no file behind it
    }
  };
  const hooks = (answer?.hooks ?? []).filter((h) => !isOwn(h));
  return {
    hooks: hooks.map(({ hookType, origin, source, enabled }) => ({ event: hookType, origin, source: source ?? "", enabled })),
    warnings: answer?.warnings ?? [],
    errors: answer?.errors ?? [],
  };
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
    return { root, dir, helpers, file: path.join(dir, `${NAME}.json`), md: (id) => path.join(helpers, `${id}.md`) };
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

  // A link in a cloned repository must not lead the app's writes and deletions out of it.
  function checkInside({ root, helpers }) {
    if (root === null) return;
    let current = root;
    for (const part of path.relative(root, helpers).split(path.sep)) {
      current = path.join(current, part);
      if (!lstatSync(current, { throwIfNoEntry: false })) return;
      // a link to nothing has no real path and is refused too
      if (!existsSync(current) || !isInside(realpathSync(current), realpathSync(root), platform)) {
        throw new Error(`"${current}" leads outside the repository; the app does not write there.`);
      }
    }
  }

  // The helpers go first and the unused ones last, so the JSON on disk never names a missing file.
  function write(at, before, data, changed) {
    checkInside(at);
    const after = parseFile(JSON.stringify(data)).hooks;
    const kept = new Set(after.filter(inlinePrompt).map((h) => h.id));
    if (isEmpty(data)) {
      rmSync(at.file, { force: true });
    } else {
      mkdirSync(at.dir, { recursive: true });
      let undo = () => {};
      if (after.some((h) => h.kind === "prompt")) {
        mkdirSync(at.helpers, { recursive: true });
        const sh = path.join(at.helpers, "prompt.sh");
        if (readText(sh) !== PROMPT_SH) replaceFile(sh, PROMPT_SH);
        if (changed && inlinePrompt(changed)) undo = replaceUndoably(at.md(changed.id), changed.text);
      }
      try {
        replaceFile(at.file, `${JSON.stringify(data, null, 2)}\n`);
      } catch (e) {
        bestEffort(undo);
        throw e;
      }
    }
    // the change is saved from here on
    for (const { id } of before.filter(inlinePrompt)) {
      if (!kept.has(id)) bestEffort(() => rmSync(at.md(id), { force: true }));
    }
    if (!isEmpty(data)) return;
    bestEffort(() => rmSync(path.join(at.helpers, "prompt.sh"), { force: true }));
    try {
      rmdirSync(at.helpers);
    } catch {
      // not there, or something else is in it
    }
  }

  // Where a hook's file is: a relative one is in the repository.
  const fileOf = (root, file) => rules.resolve(root ?? home, fromHome(file));

  // on preToolUse a script that cannot run blocks every tool
  function checkFile(full, hook) {
    if (!isFile(full)) throw new Error(`The file does not exist: ${full}`);
    if (needsExecutable(hook, platform) && !isExecutable(full)) {
      throw new Error(`The file is not executable: ${full}. Make it executable (chmod +x), or use a .sh file, which runs in bash.`);
    }
  }

  // The form's file as it is stored: `~` expanded, relative when it is inside the repository.
  function storedFile(root, hook) {
    const file = fromHome(hook.file);
    const full = root === null ? file : rules.resolve(root, file);
    checkFile(full, hook);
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
      return !isFile(fileOf(root, h.file));
    };
    return {
      file: at.file,
      rev,
      error,
      hooks: hooks.map((h) => {
        const missing = isMissing(h);
        const notExecutable = !missing && needsExecutable(h, platform) && !isExecutable(fileOf(root, h.file));
        return { ...h, ...(inlinePrompt(h) ? { text: h.text ?? "" } : {}), missing, notExecutable, runsHere: runsOn(h, platform) };
      }),
      foreign,
    };
  }

  function save(root, input, rev) {
    const { at, now } = readForWrite(root, rev);
    const fields = validateHook(input, { scope: root === null ? "user" : "repo", platform });
    if (fields.source === "file") fields.file = storedFile(root, fields);
    fields.id ||= randomUUID();
    // a repository's file may come from anyone: a save leaves nothing in the item that the form does not show
    write(at, now.hooks, putHook(now.data, fields, { anew: root !== null }), fields);
    return fields.id;
  }

  function remove(root, id, rev) {
    const { at, now } = readForWrite(root, rev);
    if (now.hooks.some((h) => h.id === id)) write(at, now.hooks, dropHook(now.data, id));
  }

  function setEnabled(root, id, on, rev) {
    const { at, now } = readForWrite(root, rev);
    const hook = now.hooks.find((h) => h.id === id && h.enabled !== on);
    if (!hook) return;
    if (on && root !== null && hook.edited) {
      throw new Error("This hook was edited outside the app and may run something else than what is shown here. To switch it on, open it with Edit, check it and save it first.");
    }
    if (on && hook.source === "file") checkFile(fileOf(root, hook.file), hook);
    write(at, now.hooks, switchHook(now.data, id, on));
  }

  return { list, save, remove, setEnabled };
}
