// The broker (server.mjs, src/) loads some modules of electron/. It runs from the repository's top folder with only
// the root package.json installed, so everything it reaches there may import only Node's built-ins and other such
// files (docs/superpowers/specs/2026-12-03-broker-sdk-agent-design.md, section 2). Static imports, require() and
// dynamic imports are followed; a dynamic import of a package, a non-literal import() and createRequire are refused
// in a reached electron/ module, except where ALLOWED names them (the SDK, which the broker loads with its own loader).
import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ELECTRON = path.join(ROOT, "electron");
// What a reached electron/ module may do beyond Node's built-ins and relative imports, by file: `dynamic`, packages it
// may import() by name; `other`, how many imports it may make that cannot be read (a non-literal import()).
// copilot-runtime.mjs names the SDK in its default loader and loads $COPILOT_RELAY_SDK_MODULE in loadCopilotSdk; the
// broker uses neither (server.mjs passes its own loadSdk).
const ALLOWED = { [path.join(ELECTRON, "copilot-runtime.mjs")]: { dynamic: ["@microsoft/copilot-sdk"], other: 1 } };
const isBuiltin = (s) => s.startsWith("node:") || builtinModules.includes(s);

// ---- the scanner ----

const ID_START = /[A-Za-z_$\u0080-￿]/;
const ID_PART = /[\w$\u0080-￿]/;
// after these words a "/" starts a regular expression, not a division
const BEFORE_REGEX = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "instanceof", "yield", "await"]);

/**
 * The tokens of a module in one pass: comments are skipped; strings, template literals and regular expressions are
 * single tokens, so nothing inside them is read as code (the expressions of a template are). Each token is
 * { t: "id" | "str" | "tpl" | "re" | "num" | "punct", v }. Throws on what it cannot close (the test then fails with
 * the file's name: a scanner that guessed wrong must not pass silently).
 */
export function tokenize(src) {
  const tokens = [];
  const n = src.length;
  let i = src.startsWith("#!") ? src.indexOf("\n") + 1 || n : 0;
  let depth = 0; // open braces
  const templates = []; // the brace depth at each open ${ ... }
  const regexAllowed = () => {
    const p = tokens.at(-1);
    if (!p) return true;
    if (p.t === "id") return BEFORE_REGEX.has(p.v);
    if (p.t !== "punct") return false;
    return p.v !== ")" && p.v !== "]" && p.v !== "}";
  };
  const fail = (what) => {
    throw new Error(`${what} at line ${src.slice(0, i).split("\n").length}`);
  };
  /** From inside a template (after "`" or after the "}" of a ${ }): to its end or to the next "${". */
  function templatePart() {
    let text = "";
    while (i < n) {
      const c = src[i];
      if (c === "\\") {
        text += src.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        i++;
        return { text, open: false };
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2;
        templates.push(depth);
        return { text, open: true };
      } else {
        text += c;
        i++;
      }
    }
    return fail("an unterminated template literal");
  }
  while (i < n) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      i = end < 0 ? n : end;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) fail("an unterminated comment");
      i = end + 2;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let v = "";
      while (src[j] !== c) {
        if (j >= n || src[j] === "\n") fail("an unterminated string");
        if (src[j] === "\\") {
          v += src[j + 1];
          j += src[j + 1] === "\r" && src[j + 2] === "\n" ? 3 : 2;
        } else v += src[j++];
      }
      tokens.push({ t: "str", v });
      i = j + 1;
    } else if (c === "`") {
      i++;
      tokens.push({ t: "tpl", v: templatePart().text });
    } else if (c === "}" && templates.length && templates.at(-1) === depth) {
      // the end of a template's ${ }: the template goes on
      templates.pop();
      i++;
      templatePart();
    } else if (c === "/" && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      for (;;) {
        if (j >= n || src[j] === "\n") fail("an unterminated regular expression");
        const d = src[j];
        if (d === "\\") j += 2;
        else {
          if (inClass) inClass = d !== "]";
          else if (d === "[") inClass = true;
          else if (d === "/") break;
          j++;
        }
      }
      j++;
      while (j < n && ID_PART.test(src[j])) j++; // flags
      tokens.push({ t: "re", v: src.slice(i, j) });
      i = j;
    } else if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_PART.test(src[j])) j++;
      tokens.push({ t: "id", v: src.slice(i, j) });
      i = j;
    } else if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(src[j])) j++;
      tokens.push({ t: "num", v: src.slice(i, j) });
      i = j;
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      tokens.push({ t: "punct", v: c });
      i++;
    }
  }
  return tokens;
}

/**
 * What a module imports: `static` (import and export ... from), `dynamic` (import() of a string literal), `require`
 * (require() of a string literal), and `other`: an import that cannot be read (import() or require() of anything
 * else, createRequire).
 */
export function importsOf(source) {
  const tokens = tokenize(source);
  const found = { static: [], dynamic: [], require: [], other: [] };
  const literalCall = (k) => (tokens[k + 2]?.t === "str" && [")", ","].includes(tokens[k + 3]?.v) ? tokens[k + 2].v : null);
  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k];
    if (tok.t !== "id") continue;
    if (tokens[k - 1]?.t === "punct" && tokens[k - 1].v === ".") continue; // a property: x.import, x.require
    const next = tokens[k + 1];
    if (tok.v === "import") {
      if (next?.v === ".") continue; // import.meta
      if (next?.v === "(") {
        const spec = literalCall(k);
        if (spec != null) found.dynamic.push(spec);
        else found.other.push("import() of a value that is not a string literal");
        continue;
      }
      // an import clause holds no string: the first one after `import` is the specifier
      const spec = tokens.slice(k + 1).find((x) => x.t === "str");
      if (spec) found.static.push(spec.v);
    } else if (tok.v === "export") {
      // only a re-export names a module: export * [as x] from "m", export { ... } from "m"
      let j = k + 1;
      if (tokens[j]?.v === "*") j += tokens[j + 1]?.v === "as" ? 3 : 1;
      else if (tokens[j]?.v === "{") {
        while (j < tokens.length && tokens[j].v !== "}") j++;
        j++;
      } else continue;
      if (tokens[j]?.v === "from" && tokens[j + 1]?.t === "str") found.static.push(tokens[j + 1].v);
    } else if (tok.v === "require" && next?.v === "(") {
      const spec = literalCall(k);
      if (spec != null) found.require.push(spec);
      else found.other.push("require() of a value that is not a string literal");
    } else if (tok.v === "createRequire") {
      found.other.push("createRequire");
    }
  }
  return found;
}

// ---- the walk ----

/** The broker's own files: server.mjs and every .mjs of src/, in subfolders too. */
export function brokerFiles(root = ROOT) {
  const src = path.join(root, "src");
  const own = readdirSync(src, { recursive: true }).filter((f) => String(f).endsWith(".mjs")).map((f) => path.join(src, String(f)));
  return [path.join(root, "server.mjs"), ...own];
}

/** The electron/ files the broker's own files import, in any form. */
function brokerEntries(root = ROOT) {
  const electron = path.join(root, "electron");
  const entries = new Set();
  for (const file of brokerFiles(root)) {
    const found = importsOf(readFileSync(file, "utf8"));
    for (const spec of [...found.static, ...found.dynamic, ...found.require]) {
      if (!spec.startsWith(".")) continue;
      const target = path.resolve(path.dirname(file), spec);
      if (target.startsWith(electron + path.sep)) entries.add(target);
    }
  }
  return [...entries];
}

/** Every file reached from `entries` by relative imports of any form, and what each imports that is not allowed. */
function walk(entries, { read = (f) => readFileSync(f, "utf8"), exists = existsSync, allowed = ALLOWED, root = ROOT } = {}) {
  const seen = new Set();
  const bad = [];
  const todo = [...entries];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const name = path.relative(root, file);
    if (!exists(file)) {
      bad.push(`${name}: does not exist`);
      continue;
    }
    let found;
    try {
      found = importsOf(read(file));
    } catch (e) {
      bad.push(`${name}: cannot be read (${e.message})`);
      continue;
    }
    const allow = allowed[file] ?? { dynamic: [], other: 0 };
    for (const [kind, specs] of [["static", found.static], ["require", found.require], ["dynamic", found.dynamic]]) {
      for (const spec of specs) {
        if (isBuiltin(spec)) continue;
        if (spec.startsWith(".")) todo.push(path.resolve(path.dirname(file), spec));
        else if (!(kind === "dynamic" && allow.dynamic.includes(spec))) bad.push(`${name}: imports "${spec}"${kind === "static" ? "" : ` (${kind})`}`);
      }
    }
    if (found.other.length > allow.other) bad.push(`${name}: ${found.other.join(", ")}`);
  }
  return { seen, bad };
}

// ---- the tests ----

test("the electron/ modules the broker loads import only Node's built-ins and each other", () => {
  const entries = brokerEntries();
  assert.ok(entries.some((f) => f.endsWith("main-log.mjs")), "server.mjs's dynamic import of main-log.mjs was not found");
  const { seen, bad } = walk(entries);
  for (const f of ["copilot-runtime.mjs", "kill-tree.mjs", "delegation.mjs", "backend/sdk-events.mjs", "backend/sdk-turns.mjs", "backend/sdk-permissions.mjs"])
    assert.ok(seen.has(path.join(ELECTRON, f)), `the walk did not reach ${f}`);
  assert.deepEqual(bad, []);
});

test("the scanner reads every form of import, and nothing inside strings, templates, regular expressions and comments", () => {
  const read = (src) => {
    const { static: s, dynamic: d, require: r, other: o } = importsOf(src);
    return { s, d, r, o };
  };
  const none = { s: [], d: [], r: [], o: [] };
  assert.deepEqual(read('import { Cron } from "croner";\nimport x from "./a.mjs";\nexport { y } from "./b.mjs";\nimport "./c.mjs";\nexport * as z from "./e.mjs";'), {
    ...none, s: ["croner", "./a.mjs", "./b.mjs", "./c.mjs", "./e.mjs"],
  });
  assert.deepEqual(read('import{x}from"croner"'), { ...none, s: ["croner"] });
  assert.deepEqual(read('const a = () => import("@microsoft/copilot-sdk");\nawait import("./x.mjs");\n// import("y")'), { ...none, d: ["@microsoft/copilot-sdk", "./x.mjs"] });
  // what the regular expressions of task 6.2 missed or misread
  assert.deepEqual(read('const s = "/* not a comment";\nimport a from "croner"; // */'), { ...none, s: ["croner"] });
  assert.deepEqual(read('const u = "http://x";\nimport b from "./b.mjs";'), { ...none, s: ["./b.mjs"] });
  assert.deepEqual(read("const q = \"'\"; // it's\nimport c from \"./c.mjs\";"), { ...none, s: ["./c.mjs"] });
  assert.deepEqual(read('const t = `import x from "croner" ${"and"} import("croner")`;'), none);
  assert.deepEqual(read("await import(`./x.mjs`);\nawait import(name);"), { ...none, o: ["import() of a value that is not a string literal", "import() of a value that is not a string literal"] });
  assert.deepEqual(read('const r = require("croner");\nconst req = createRequire(import.meta.url);\nrequire(x);'), {
    ...none, r: ["croner"], o: ["createRequire", "require() of a value that is not a string literal"],
  });
  assert.deepEqual(read("const re = /[\"'`]/g;\nimport z from \"./z.mjs\";\nconst h = a / 2 / b;"), { ...none, s: ["./z.mjs"] });
  assert.deepEqual(read('export const c = "croner";\nconst m = import.meta.url;\nx.import("croner");'), none);
  assert.deepEqual(read('const t = `a ${f({ k: "v" })} b`;\nimport w from "./w.mjs";'), { ...none, s: ["./w.mjs"] });
  assert.throws(() => importsOf('const s = "open'), /unterminated string/);
});

test("the walk fails on a package, a dynamic import of one, and the SDK outside copilot-runtime.mjs", () => {
  // the reason for kill-tree.mjs: the scheduler's runner reaches croner
  assert.ok(walk([path.join(ELECTRON, "job-runner.mjs")]).bad.some((b) => b.includes('"croner"')));
  const files = {
    [path.join(ELECTRON, "copilot-runtime.mjs")]: 'import("@microsoft/copilot-sdk"); import(file); import(other);',
    [path.join(ELECTRON, "a.mjs")]: 'import("@microsoft/copilot-sdk");\nimport "./b.mjs";',
    [path.join(ELECTRON, "b.mjs")]: 'const x = require("croner");',
  };
  const { bad } = walk(Object.keys(files).slice(0, 2), { read: (f) => files[f], exists: (f) => f in files });
  assert.deepEqual(bad.sort(), [
    'electron/a.mjs: imports "@microsoft/copilot-sdk" (dynamic)',
    'electron/b.mjs: imports "croner" (require)',
    "electron/copilot-runtime.mjs: import() of a value that is not a string literal, import() of a value that is not a string literal",
  ].map((b) => b.replaceAll("/", path.sep).replace(`: imports "@microsoft${path.sep}copilot-sdk"`, ': imports "@microsoft/copilot-sdk"')).sort());
});

test("the broker's files are found in subfolders of src/ too", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "broker-imports-"));
  try {
    mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    mkdirSync(path.join(root, "electron"), { recursive: true });
    writeFileSync(path.join(root, "server.mjs"), "");
    writeFileSync(path.join(root, "src", "deep", "x.mjs"), 'import { y } from "../../electron/y.mjs";');
    assert.deepEqual(brokerFiles(root).map((f) => path.relative(root, f)), ["server.mjs", path.join("src", "deep", "x.mjs")]);
    assert.deepEqual(brokerEntries(root), [path.join(root, "electron", "y.mjs")]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
