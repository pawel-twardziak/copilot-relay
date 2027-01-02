// No ACP is left in the code of the app and the broker (task 7.3 of docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md):
// both reach Copilot only through the SDK. No script of electron/ (without its tests, packages and build output), src/
// or server.mjs starts Copilot with --acp, builds an AcpConnection, names an ACP JSON-RPC method, or imports a module
// that was deleted with ACP. Comments may tell that history: the checks read the code without them. The files are read
// with fs, not git, so the test runs the same in CI and in an unpacked tree. The last tests feed the guard each kind of
// leftover, so a pattern that could no longer fail is seen.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ELECTRON = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.join(ELECTRON, "..");
// folders that hold no source of the app: its tests (they name the deleted things on purpose), packages, build output (vendor: the editor's bundle)
const SKIPPED = new Set(["test", "node_modules", "dist", "vendor", "build", ".git"]);

/** Every script under dir, as absolute paths. */
function scripts(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (SKIPPED.has(entry.name)) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(mjs|cjs|js)$/.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** The scripts the guard reads: the app's and the broker's. */
const sources = () => [...scripts(ELECTRON), ...scripts(path.join(REPO, "src")), path.join(REPO, "server.mjs")];

/** A path relative to the repository, with forward slashes. */
const rel = (file) => path.relative(REPO, file).split(path.sep).join("/");

/** The lines of a script with their comments blanked, so a hit keeps its line number: a line that starts a comment
 *  (//, /*, *) and a trailing " // …" (backend-seam.test.mjs's codeOf). A comment written another way is read as code,
 *  which can only give a false alarm. */
const codeLines = (src) => src.split(/\r?\n/).map((l) => (/^\s*(\/\/|\/\*|\*)/.test(l) ? "" : l.replace(/\s\/\/\s.*$/, "")));

// the modules that went with ACP (tasks 3.33 and 6.4), as paths from the repository
const DELETED = ["electron/acp.mjs", "electron/backend/acp-backend.mjs", "electron/session-list.mjs", "src/acp-agent.mjs"];
const DELETED_DIRS = ["electron/test/fixtures/acp/"];
const DELETED_NAMES = new Set(DELETED.map((f) => path.posix.basename(f)));

// The one place --acp may stay: the refusal of a delegated child's command (APP_FLAGS of child-command.mjs, both
// copies), where it keeps a child's Copilot from being started as an ACP server.
const APP_FLAGS_FILES = ["electron/child-command.mjs", "src/child-command.mjs"];
const APP_FLAGS_LINE = /^const APP_FLAGS = new Set\(\[(?:"--[a-z-]+", )*"--acp", (?:"--[a-z-]+"(?:, )?)*\]\);$/;

// ACP's JSON-RPC methods as the old client sent or handled them (electron/acp.mjs, backend/acp-backend.mjs,
// session-list.mjs and src/acp-agent.mjs until 2f22e97, and the rest of the protocol's client side): any session/…,
// and the file system and terminal requests an ACP agent sends its client. "request:" is how acp.mjs named a request
// event. MCP's own "initialize" is not ACP's and stays allowed.
const METHOD = /["'`](?:request:)?(?:session\/[a-z_]+|fs\/(?:read_text_file|write_text_file)|terminal\/(?:create|output|release|wait_for_exit|kill))["'`]/;
const SPECS = [
  /\bfrom\s*["']([^"']+)["']/g, // import … from "x", export … from "x"
  /\bimport\s*["']([^"']+)["']/g, // import "x"
  /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g, // import("x")
  /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g, // require("x")
];

/** The module a specifier of `file` names, as a path from the repository; the specifier itself when it is a package. */
function target(file, spec) {
  if (!spec.startsWith(".")) return spec.replace(/\\/g, "/");
  return rel(path.resolve(path.dirname(path.join(REPO, file)), spec));
}

/** What in a script still speaks ACP, as { line, what }; [] when nothing does. `file`: its path from the repository. */
function leftovers(file, src) {
  const found = [];
  codeLines(src).forEach((code, i) => {
    const line = i + 1;
    const hit = (what) => found.push({ line, what });
    if (/--acp\b/.test(code) && !(APP_FLAGS_FILES.includes(file) && APP_FLAGS_LINE.test(code.trim()))) hit("--acp outside APP_FLAGS");
    if (/\bAcpConnection\b/.test(code)) hit("AcpConnection");
    const method = METHOD.exec(code);
    if (method) hit(`the ACP method ${method[0]}`);
    for (const re of SPECS) {
      for (const m of code.matchAll(re)) {
        const to = target(file, m[1]);
        if (DELETED.includes(to) || DELETED_NAMES.has(path.posix.basename(to)) || DELETED_DIRS.some((d) => to.startsWith(d) || to.includes(`/${d}`)))
          hit(`imports ${to}, deleted with ACP`);
      }
    }
  });
  return found;
}

test("the walk reaches the app's main, backend and renderer scripts, the broker's modules and server.mjs, and no test", () => {
  const files = sources().map(rel);
  for (const f of ["electron/main.mjs", "electron/preload.cjs", "electron/backend/sdk-backend.mjs", "electron/renderer/app.js", "src/sdk-agent.mjs", "server.mjs", ...APP_FLAGS_FILES]) {
    assert.ok(files.includes(f), `not read: ${f}`);
  }
  assert.ok(!files.some((f) => f.startsWith("electron/test/") || f.includes("/node_modules/")), "a test or a package was read");
  for (const f of DELETED) assert.ok(!existsSync(path.join(REPO, f)), `${f} is back`);
  for (const d of DELETED_DIRS) assert.ok(!existsSync(path.join(REPO, d)), `${d} is back`);
});

test("no script of the app or the broker speaks ACP", () => {
  const hits = [];
  for (const file of sources()) {
    for (const { line, what } of leftovers(rel(file), readFileSync(file, "utf8"))) hits.push(`${rel(file)}:${line}: ${what}`);
  }
  assert.deepEqual(hits, [], `ACP left in the code:\n${hits.join("\n")}`);
});

test("the one --acp allowed is still where the guard allows it: APP_FLAGS of both child-command.mjs copies", () => {
  for (const f of APP_FLAGS_FILES) {
    const lines = codeLines(readFileSync(path.join(REPO, f), "utf8")).map((l) => l.trim());
    assert.equal(lines.filter((l) => APP_FLAGS_LINE.test(l)).length, 1, `${f}: the APP_FLAGS line changed; change APP_FLAGS_LINE with it`);
  }
});

test("the guard catches each kind of leftover, with its line", () => {
  const caught = {
    'spawn(shellLine(command, ["--acp", "--stdio"]));': "--acp outside APP_FLAGS",
    "const args = `--acp --stdio`;": "--acp outside APP_FLAGS",
    'const conn = new AcpConnection({ command });': "AcpConnection",
    'conn.request("session/prompt", { sessionId });': 'the ACP method "session/prompt"',
    "conn.notify('session/cancel', {});": "the ACP method 'session/cancel'",
    'conn.on("request:session/request_permission", answer);': 'the ACP method "request:session/request_permission"',
    'const m = "session/set_config_option";': 'the ACP method "session/set_config_option"',
    'handle("fs/read_text_file", read);': 'the ACP method "fs/read_text_file"',
    "handle(`terminal/create`, run);": "the ACP method `terminal/create`",
    'import * as acp from "./acp.mjs";': "imports electron/acp.mjs, deleted with ACP",
    'import "./backend/../acp.mjs";': "imports electron/acp.mjs, deleted with ACP",
    'export { createAcpBackend } from "./backend/acp-backend.mjs";': "imports electron/backend/acp-backend.mjs, deleted with ACP",
    'const { listAll } = await import("./session-list.mjs");': "imports electron/session-list.mjs, deleted with ACP",
    'const agent = require("../src/acp-agent.mjs");': "imports src/acp-agent.mjs, deleted with ACP",
    'import { run } from "./test/fixtures/acp/scripted-agent.mjs";': "imports electron/test/fixtures/acp/scripted-agent.mjs, deleted with ACP",
  };
  for (const [code, what] of Object.entries(caught)) {
    const src = `// a header\nconst ok = 1;\n${code}\n`;
    assert.deepEqual(leftovers("electron/main.mjs", src), [{ line: 3, what }], code);
  }
  // the APP_FLAGS line counts only in the two child-command.mjs copies
  const flags = 'const APP_FLAGS = new Set(["--headless", "--no-auto-update", "--port", "--acp", "--stdio", "--context"]);';
  assert.deepEqual(leftovers("electron/main.mjs", flags), [{ line: 1, what: "--acp outside APP_FLAGS" }]);
  assert.deepEqual(leftovers("electron/child-command.mjs", `${flags}\nconst extra = ["--acp"];`), [{ line: 2, what: "--acp outside APP_FLAGS" }]);
  // src/ resolves from its own folder
  assert.deepEqual(leftovers("src/registry.mjs", 'import { AcpAgent } from "./acp-agent.mjs";'), [{ line: 1, what: "imports src/acp-agent.mjs, deleted with ACP" }]);
});

test("the guard leaves alone what may stay: comments, the APP_FLAGS refusal, channels, MCP's initialize, other modules", () => {
  const flags = 'const APP_FLAGS = new Set(["--headless", "--no-auto-update", "--port", "--acp", "--stdio", "--context"]);';
  for (const f of APP_FLAGS_FILES) assert.deepEqual(leftovers(f, flags), [], f);
  const allowed = [
    "// Electron main process: owned the `copilot --acp` processes until the SDK",
    ' * (an AcpConnection once sent "session/prompt" here)',
    "/** ACP's `session/update` notifications are the contract's shape */",
    'send("session:update", { sessionId, update }); // not "session/update", not --acp',
    'if (msg.method === "initialize") reply(init);',
    'import { createBackend } from "./backend/index.mjs";',
    'import { readEvents } from "./history.mjs";',
    'const { RelayClient } = await import("./relay-client.mjs");',
    'import { CopilotClient } from "@microsoft/copilot-sdk";',
    'const url = `${base}/api/sessions/${id}`;',
    "const key = `broker:${wanted}`;",
  ];
  for (const line of allowed) assert.deepEqual(leftovers("electron/main.mjs", line), [], line);
});
