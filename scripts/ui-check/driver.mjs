// Runs the real app on the SDK double and drives its window over the Chrome DevTools Protocol
// (scripts/ui-check/run.mjs). The double: the fake SDK module (electron/test/fixtures/sdk/scripted-sdk.mjs, which the
// unpackaged app loads instead of @microsoft/copilot-sdk when COPILOT_RELAY_SDK_MODULE names it) and the scripted
// runtime (scripted-runtime.mjs, the Copilot command of the launch's settings.json), which plays the check's scenario.
// Linux: under xvfb. Windows: on the user's own desktop, the window shown off the screen and never activated (the app's
// COPILOT_RELAY_UI_CHECK). What differs between the two is in `linux` and `windows` below (how the app starts and
// stops, how the launch's processes are found, the runtime's command); the rest is shared.
// Each launch gets a fresh config dir and work folder in the system temp dir; close() stops every process it started
// and removes them. With broker: true a relay broker of its own (this repo's server.mjs on the launch's relay port,
// its state files in the launch's folder) runs for the app.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { killTree } from "../../electron/kill-tree.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SDK_FIXTURES = path.join(ROOT, "electron", "test", "fixtures", "sdk");
/** The scripted Copilot runtime: the app starts one per Copilot command (`<command> --headless --no-auto-update
 *  --port 0`, through the system shell, in the home folder), and all sessions of that command live in it. */
const RUNTIME = path.join(SDK_FIXTURES, "scripted-runtime.mjs");
/** The fake SDK module the app loads instead of the real one (main.mjs, only in an unpackaged app). */
const SDK_MODULE = path.join(SDK_FIXTURES, "scripted-sdk.mjs");
const RUNTIME_SCRIPT = path.basename(RUNTIME);
const SERVER = path.join(ROOT, "server.mjs");
const TIMEOUT_MS = 20_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Polls fn until it returns a truthy value (a throw counts as not yet). */
export async function until(fn, what, ms = TIMEOUT_MS) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** Whether pid still runs. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stops a child process (SIGTERM, then SIGKILL after 5 s; on Windows both end it at once); resolves once it has
 *  exited. */
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  if (await Promise.race([exited.then(() => true), sleep(5000).then(() => false)])) return;
  child.kill("SIGKILL");
  await exited;
}

// ---------- Linux: xvfb, process groups, /proc ----------
// The functions take a launch (`l`): { tmp, namesFile, brokerLog, pidDir, port, args, started, proc }, started being
// Date.now() just before startApp and proc what startApp returned.

/** The processes running `script` (an argument ending with it) with this launch's names file in their environment. */
function launchProcesses(namesFile, script) {
  const pids = [];
  for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some((a) => a.endsWith(script))) continue;
      if (readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`COPILOT_RELAY_NAMES_FILE=${namesFile}`)) pids.push(Number(pid));
    } catch {} // gone meanwhile, or not ours to read
  }
  return pids;
}

const linux = {
  /** The Copilot command settings.json holds: the runtime itself (a script with a #! line). */
  runtimeCommand: RUNTIME,

  /** The app's own variables: X11 (see startApp), the launch's config folder. */
  appEnv: (l) => ({ XDG_SESSION_TYPE: "x11", XDG_CONFIG_HOME: path.join(l.tmp, "config") }),

  /** X11 only, so the window is on Xvfb's display even from a Wayland session (Electron would pick Wayland). Its own
   *  process group: stopApp() stops xvfb and Electron together (the runtimes lead groups of their own, see runtimesOf). */
  startApp(l, env) {
    const electron = path.join(ROOT, "electron", "node_modules", ".bin", "electron");
    return spawn("xvfb-run", ["-a", electron, "electron", "--ozone-platform=x11", `--remote-debugging-port=${l.port}`, ...l.args], {
      cwd: ROOT,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  },

  /** The app's process group: SIGTERM, then SIGKILL to what is left of it (Electron's helpers). */
  async stopApp(l, exited) {
    try {
      process.kill(-l.proc.pid, "SIGTERM");
    } catch {}
    const gone = await Promise.race([exited.then(() => true), sleep(5000).then(() => false)]);
    try {
      process.kill(-l.proc.pid, "SIGKILL");
    } catch {}
    if (!gone) await exited;
  },

  /** Stops a process that is not a child of this one: SIGTERM, then SIGKILL after 5 s; resolves once it is gone. */
  async stopPid(pid) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
    const end = Date.now() + 5000;
    while (alive(pid) && Date.now() < end) await sleep(50);
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    while (alive(pid)) await sleep(50);
  },

  /** The pid of the app's main process (Electron's, not a helper's), or null. */
  mainPid(l) {
    for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); // Electron joins its own arguments
        if (/\/dist\/electron /.test(cmd) && cmd.includes(` --remote-debugging-port=${l.port} `) && !cmd.includes(" --type=")) return Number(pid);
      } catch {} // gone meanwhile, or not ours to read
    }
    return null;
  },

  /** Brokers (server.mjs) of this launch: the driver's, and those the app started by itself (RelayClient's
   *  #autostart, detached: outside the app's process group). */
  brokersOf: (l) => launchProcesses(l.namesFile, "server.mjs"),

  /** The scripted runtimes of this launch. Each leads a process group of its own (copilot-runtime.mjs starts its shell
   *  detached), so the kill of the app's group does not reach one the app left running. Only the runtime matches, not
   *  the shell that started it (`sh -c "'…scripted-runtime.mjs' --headless …"`, whose last argument is the port). */
  runtimesOf: (l) => launchProcesses(l.namesFile, RUNTIME_SCRIPT),

  /** The window on Xvfb as it is (the checks were written against it): no emulation. */
  emulateFocus: false,
};

// ---------- Windows: electron.exe on the user's desktop, taskkill, CIM ----------
// Windows has no process groups and no /proc, and one process cannot read another's environment or working folder.
// So the runtimes record themselves ($SCRIPTED_PID_DIR, the launch's pids folder); a broker the app starts is a child
// of the app's main process (its ParentProcessId stays after that exits); everything else is a descendant of the
// main process, which taskkill /T reaches. Command lines come from one CIM query (PowerShell, about 1.5 s): it runs
// only when there is something to look at.
// Windows soon gives a freed pid to a new process, and a process keeps the pid of a parent that exited. So a pid
// counts only with a creation time that fits: a runtime created before it wrote its pid file, a broker created after
// the launch started. Otherwise close() could taskkill a stranger: a broker the relay extension of the user's Copilot
// started detached (relay-client.mjs #autostart) keeps the pid of that Copilot as its parent after it exits, and the
// launch's electron.exe may get that pid.

/** Windows: what the creation times may be off by. Process creation and file times may be stamped at the system
 *  clock's tick (up to 15.6 ms behind), Date.now() reads a finer clock. */
const CLOCK_SLACK_MS = 100;

/** Windows: the processes whose command line holds `word`: { pid, ppid, name, cmd, created } (created: ms since the
 *  epoch, null if not known). */
function winProcesses(word) {
  const created = "@{n='Created';e={if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null }}}";
  const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${word}%'" | Select-Object ProcessId,ParentProcessId,Name,CommandLine,${created} | ConvertTo-Json -Compress`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (r.status !== 0) throw new Error(`could not list the processes (${word}): ${r.error?.message ?? r.stderr.trim()}`);
  const out = r.stdout.trim();
  return (out ? [].concat(JSON.parse(out)) : []).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, cmd: p.CommandLine ?? "", created: typeof p.Created === "number" ? p.Created : null })); // one process: an object
}

/** Windows: taskkill /T /F of pid and its descendants; resolves once pid is gone. */
async function winKillTree(pid) {
  spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
  while (alive(pid)) await sleep(50);
}

/** Windows: the scripted runtimes of the launch that still run, as they recorded themselves: [{ pid, cwd }]. A pid
 *  counts only while a node process running scripted-runtime.mjs has it, created at or before its pid file was written
 *  (Windows gives a freed pid to the next process soon): not the shell that started the runtime, which has the script
 *  in its command line too, and not a later process that got the pid of a runtime that exited. */
function winRuntimes(l) {
  let files = [];
  try {
    files = readdirSync(l.pidDir);
  } catch {} // no runtime has started yet
  const live = files
    .flatMap((f) => {
      try {
        const file = path.join(l.pidDir, f);
        return [{ ...JSON.parse(readFileSync(file, "utf8")), written: statSync(file).mtimeMs }];
      } catch {
        return []; // being written: it counts the next time
      }
    })
    .filter((a) => alive(a.pid));
  if (!live.length) return [];
  const created = new Map(winProcesses(RUNTIME_SCRIPT).filter((p) => p.name === "node.exe" && p.created !== null).map((p) => [p.pid, p.created]));
  return live.filter((a) => created.has(a.pid) && created.get(a.pid) <= a.written + CLOCK_SLACK_MS).map(({ pid, cwd }) => ({ pid, cwd }));
}

const windows = {
  /** The Copilot command settings.json holds: the shell (cmd.exe) would hand a .mjs file to its file association. */
  runtimeCommand: `"${process.execPath}" "${RUNTIME}"`,

  /** The app's own variables: COPILOT_RELAY_UI_CHECK keeps its window off the screen and inactive and its
   *  notifications in the log (electron/main.mjs); the runtimes it starts inherit SCRIPTED_PID_DIR. */
  appEnv: (l) => ({ COPILOT_RELAY_UI_CHECK: "1", SCRIPTED_PID_DIR: l.pidDir }),

  /** electron.exe itself is the app's main process. The user data folder is the launch's (XDG_CONFIG_HOME means
   *  nothing here), which also keeps the app's single-instance lock apart from a Copilot Sessions the user runs. */
  startApp(l, env) {
    const electron = path.join(ROOT, "electron", "node_modules", "electron", "dist", "electron.exe");
    return spawn(electron, [path.join(ROOT, "electron"), `--remote-debugging-port=${l.port}`, `--user-data-dir=${path.join(l.tmp, "config", "copilot-relay-desktop")}`, ...l.args], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  },

  /** taskkill /T /F of the main process: Electron's helpers, the shells and runtimes it started, the brokers it started. */
  async stopApp(l, exited) {
    killTree(l.proc, undefined, true);
    if (await Promise.race([exited.then(() => true), sleep(10_000).then(() => false)])) return;
    l.proc.kill();
    await exited;
  },

  stopPid: winKillTree,

  mainPid: (l) => (l.proc.exitCode === null && l.proc.signalCode === null ? l.proc.pid : null),

  /** Brokers the app's main process started (RelayClient's #autostart, the broker restart), also after it exited:
   *  created after the launch started, so not one whose parent had the pid before electron.exe got it. Every broker
   *  with the launch's environment writes the launch's broker log: without it there is none to look for. */
  brokersOf(l) {
    if (!existsSync(l.brokerLog)) return [];
    return winProcesses("server.mjs")
      .filter((p) => p.ppid === l.proc.pid && /server\.mjs"?\s*$/.test(p.cmd) && p.created !== null && p.created >= l.started - CLOCK_SLACK_MS)
      .map((p) => p.pid);
  },

  runtimesOf: (l) => winRuntimes(l).map((a) => a.pid),

  /** The window is never activated: the page is made to act as a focused one (focus events, :focus,
   *  document.hasFocus()), as the window of someone working in it. */
  emulateFocus: true,
};

const platform = process.platform === "win32" ? windows : linux;

/** The Copilot command a launch's settings.json holds (the scripted runtime): for checks that compare with it. */
export const RUNTIME_COMMAND = platform.runtimeCommand;
/** The scripted runtime's path, for checks that build a command line of their own. */
export const RUNTIME_PATH = RUNTIME;

/** Starts this repo's server.mjs with env (port and state files in it) and a config file that does not exist;
 *  resolves its process once it listens. */
function startBroker(env, config) {
  const proc = spawn(process.execPath, [SERVER, config], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  proc.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`timed out after ${TIMEOUT_MS / 1000} s waiting for the broker to listen`));
    }, TIMEOUT_MS);
    createInterface({ input: proc.stdout }).on("line", (line) => {
      if (!line.includes("copilot-relay broker:")) return;
      clearTimeout(timer);
      resolve(proc);
    });
    exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`the broker exited with ${code}${err ? `: ${err.trim()}` : ""}`));
    });
  });
}

/** A CDP connection to the app's page, or with `type` "node" to its main process (started with --inspect). */
async function attach(port, type = "page") {
  const page = await until(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) })).json();
    return targets.find((t) => t.type === type && !t.url.startsWith("devtools"));
  }, type === "page" ? "the app's page" : "the app's main process");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS / 1000} s attaching to the page`)), TIMEOUT_MS);
    ws.addEventListener("open", () => resolve(clearTimeout(timer)), { once: true });
    ws.addEventListener("error", () => reject(new Error("could not attach to the page")), { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  /** A CDP call; what names it in the error when no answer comes within TIMEOUT_MS. */
  const cdp = (method, params = {}, what = method) =>
    new Promise((resolve, reject) => {
      const i = ++id;
      const timer = setTimeout(() => {
        pending.delete(i);
        reject(new Error(`timed out after ${TIMEOUT_MS / 1000} s: ${what}`));
      }, TIMEOUT_MS);
      pending.set(i, (m) => {
        clearTimeout(timer);
        if (m.error) reject(new Error(`${what}: ${m.error.message}`));
        else resolve(m.result);
      });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  return { ws, cdp };
}

/**
 * Starts the app. scenario: the scripted runtime's scenario module (path); settings: more fields for settings.json;
 * sessionId: the id the scripted runtime gives a new session instead of scripted-work (a UUID: main keeps some state
 * only for those). Copilot's home folder is <dir>/copilot-home: the runtime stores each session in
 * session-state/<id>/ there (events.jsonl, scripted-runtime.json). broker: start a broker on the app's relay port
 * first (the app reaches it only with settings.relay true); without it nothing listens there. env: more variables for
 * the app's environment. inspect: main can be driven too (inMain).
 * @returns the driver; every method that waits throws after 20 s.
 */
export async function launch({ scenario, settings = {}, width = 1280, height = 800, dir = null, sessionId: scriptedId = null, broker = false, env: extraEnv = {}, inspect = false }) {
  // dir: the folder of an earlier launch kept with close({ keep: true }); this launch uses its settings and stored UI
  // state, and removes it
  const tmp = dir ?? mkdtempSync(path.join(os.tmpdir(), "ui-check-"));
  const config = path.join(tmp, "config");
  const work = path.join(tmp, "work"); // the session folder: the session id is scripted-work
  if (!dir) {
    mkdirSync(path.join(config, "copilot-relay-desktop"), { recursive: true });
    mkdirSync(work);
    mkdirSync(path.join(tmp, "copilot-home"));
    writeFileSync(
      path.join(config, "copilot-relay-desktop", "settings.json"),
      JSON.stringify({ copilotCommand: platform.runtimeCommand, relay: false, ...settings }, null, 2),
    );
  }
  const port = await freePort();
  const relayPort = await freePort(); // the app's relay URL points here (nothing listens without broker): never the real broker on 7777
  const { WAYLAND_DISPLAY, COPILOT_RELAY_URL, COPILOT_RELAY_MANAGED, ...env } = process.env; // an inherited COPILOT_RELAY_URL would beat COPILOT_RELAY_PORT
  // the broker's state files, also in the app's environment: a broker the app starts by itself (RelayClient's
  // #autostart, when its connection is refused) inherits it and must never fall back to the real state files
  const namesFile = path.join(tmp, "relay-names.json");
  const brokerLog = path.join(tmp, "relay-broker.log");
  const relayEnv = { COPILOT_RELAY_PORT: String(relayPort), COPILOT_RELAY_NAMES_FILE: namesFile, COPILOT_RELAY_DELEGATIONS_FILE: path.join(tmp, "relay-delegations.json"), COPILOT_RELAY_COMMS_FILE: path.join(tmp, "relay-communications.jsonl"), COPILOT_RELAY_LOG_FILE: brokerLog };
  const brokerEnv = { ...env, ...relayEnv };
  const brokerConfig = path.join(tmp, "no-relay-config.json"); // does not exist: the broker's defaults, not relay.config.json
  let brokerProc = null;
  if (broker) {
    try {
      brokerProc = await startBroker(brokerEnv, brokerConfig);
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }
  // the launch as the platform's functions see it; pidDir: where the runtimes record themselves (Windows); started:
  // before the app's processes, all created after it (Windows: a broker created earlier is not the launch's)
  const l = { tmp, namesFile, brokerLog, pidDir: path.join(tmp, "runtime-pids"), port, args: [], started: Date.now(), proc: null };
  const inspectPort = inspect ? await freePort() : null;
  if (inspect) l.args.push(`--inspect=127.0.0.1:${inspectPort}`);
  // the questions main asks before something is lost (quit, close, reload), answered here: no dialog waits for a click
  const answersFile = path.join(tmp, "dialog-answers.json");
  writeFileSync(answersFile, JSON.stringify({ asked: [] }));
  let expected = false; // the check answers the questions itself
  // the app on the double: the fake SDK module (read by main only in an unpackaged app), the runtime's scenario
  const double = { COPILOT_RELAY_SDK_MODULE: SDK_MODULE, SCRIPTED_SCENARIO: path.resolve(scenario) };
  const proc = (l.proc = platform.startApp(l, { ...env, ...relayEnv, ...platform.appEnv(l), COPILOT_HOME: path.join(tmp, "copilot-home"), COPILOT_RELAY_ANSWERS_FILE: answersFile, ...double, ...extraEnv, ...(scriptedId ? { SCRIPTED_SESSION_ID: scriptedId } : {}) }));
  let output = "";
  const keep = (d) => (output = (output + d).slice(-4000));
  proc.stdout.on("data", keep);
  proc.stderr.on("data", keep);
  const exited = new Promise((resolve) => proc.once("exit", resolve));

  let ws = null;
  let closed = false;
  async function close({ keep = false } = {}) {
    if (closed) return;
    closed = true;
    const unexpected = expected ? [] : JSON.parse(readFileSync(answersFile, "utf8")).asked;
    // kept for another launch: first the app quits as when you close its window, which writes its localStorage to
    // disk (killed, it loses what it wrote in the last seconds)
    if (keep && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id: 0, method: "Runtime.evaluate", params: { expression: "window.close()" } }));
      await Promise.race([exited, sleep(5000)]);
    }
    ws?.close();
    await platform.stopApp(l, exited);
    for (const pid of platform.runtimesOf(l)) await platform.stopPid(pid);
    // the driver's broker, and any the app started by itself: none outlives the launch
    if (brokerProc) await stopChild(brokerProc);
    for (const pid of platform.brokersOf(l)) await platform.stopPid(pid);
    rmSync(l.pidDir, { recursive: true, force: true }); // all gone: a later launch with this dir must not see their pids
    // the retries: Windows releases the handles of a process that was just killed a moment later
    if (!keep) rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    if (unexpected.length) throw new Error(`main asked, and the check did not call answerDialogs: ${unexpected.map((q) => `${q.message} ${q.detail}`).join(" | ")}`);
  }

  try {
    const page = await attach(port);
    ws = page.ws;
    const { cdp } = page;
    if (platform.emulateFocus) await cdp("Emulation.setFocusEmulationEnabled", { enabled: true }, "emulating a focused page");

    /** Evaluates an expression in the page (promises awaited); returns its value, throws its exception, or throws
     *  after TIMEOUT_MS naming what (by default the expression). */
    async function ev(expr, what = `evaluating ${expr.replace(/\s+/g, " ").slice(0, 120)}`) {
      const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, what);
      if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    }
    const check = (expr, what) => until(() => ev(expr), what);

    async function resize(w, h) {
      await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, `resizing to ${w}×${h}`);
    }

    let sessionId = null;
    const view = () => `views.get(${JSON.stringify(sessionId)})`;

    await check("document.readyState === 'complete' && typeof views === 'object' && typeof newSession === 'function'", "the app to load");
    await resize(width, height);

    return {
      /** The launch's folder: pass it as dir to launch again with the same settings (after close({ keep: true })). */
      dir: tmp,
      /** With broker: its URL, and restart(): the broker stops and a new one starts on the same port with the same
       *  state files (pending link requests, held in memory only, are gone). Without: null. */
      broker: broker ? {
        url: `http://127.0.0.1:${relayPort}`,
        /** The broker stops for good (an app session that reconnects may start one itself: take the port at once). */
        async stop() {
          if (brokerProc) await stopChild(brokerProc);
          brokerProc = null;
        },
        async restart() {
          if (brokerProc) await stopChild(brokerProc);
          brokerProc = null;
          try {
            brokerProc = await startBroker(brokerEnv, brokerConfig);
          } catch (e) {
            // an app session that reconnected in the gap found the port free and started a broker itself: with the
            // app's environment, so on this port with these state files; close() stops it too
            if (!platform.brokersOf(l).length) throw e;
          }
        },
      } : null,
      ev,
      check,
      resize,
      /** A PNG of the window as it is now, written to file (for a look at a layout; no check compares it). */
      async screenshot(file) {
        const { data } = await cdp("Page.captureScreenshot", { format: "png" }, "taking a screenshot");
        writeFileSync(file, Buffer.from(data, "base64"));
      },
      /** Main's questions from now on are answered with the button `label`. Without a call one is answered with its first
       *  button, and close() fails for it: no check passes over a question it does not know of. */
      answerDialogs(label) {
        expected = true;
        writeFileSync(answersFile, JSON.stringify({ answer: label, asked: [] }));
      },
      /** What main asked since then: [{ message, detail }]. */
      dialogs: () => JSON.parse(readFileSync(answersFile, "utf8")).asked,
      /** Runs a statement in the main process a moment later (with inspect), `electron` being its module: a menu item's
       *  click or the window's close, which no key or call from the page reaches. */
      async inMain(statement) {
        const main = await attach(inspectPort, "node");
        const r = await main.cdp("Runtime.evaluate", { expression: `{ const electron = require("electron"); setTimeout(() => { ${statement}; }); }`, includeCommandLineAPI: true }, statement);
        main.ws.close(); // the app does not exit while it is connected
        if (r.exceptionDetails) throw new Error(`in main: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      },
      /** Lets go of the page for good: with a debugger on it Chromium waits for a page that hangs, for ever. */
      detach: () => ws.close(),
      /** The page's process dies. */
      crash: () => void cdp("Page.crash").catch(() => {}),
      /** The pid of the app's main process (Electron's, not a helper's), or null. */
      mainPid: () => platform.mainPid(l),
      /** The scripted runtimes of this launch that still run: one per Copilot command in use (all sessions of a
       *  command live in its runtime). */
      runtimes: () => platform.runtimesOf(l),
      /** A real Enter key press on the focused element (not a synthetic event: it takes the browser's own
       *  handling, such as a form's implicit submit). */
      async pressEnter({ ctrl = false } = {}) {
        const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: ctrl ? 2 : 0 };
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...key, text: "\r" }, "pressing Enter");
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key }, "releasing Enter");
      },
      /** A real mouse click at the middle of the element selector names (a user activation, unlike el.click(): a modal
       *  dialog opened by it gets its own Escape, not one shared with a dialog opened before it without one). */
      async click(selector) {
        const [x, y] = await ev(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`);
        for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, `clicking ${selector}`);
      },
      /** A real double click at the middle of the element selector names: the second click is at the same point, whatever is
       *  there by then. */
      async doubleClick(selector) {
        const [x, y] = await ev(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`);
        for (const clickCount of [1, 2]) {
          for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount }, `double-clicking ${selector}`);
          await ev("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
        }
      },
      /** Enter or Space (" ") held down on the focused element: a press, `repeats` repeated ones, the release. */
      async holdKey(key, repeats = 3) {
        const code = key === " " ? "Space" : key;
        const vk = key === " " ? 32 : 13;
        const init = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
        for (let i = 0; i <= repeats; i++) await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...init, text: key === " " ? " " : "\r", autoRepeat: i > 0 }, `holding ${code}`);
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...init }, `releasing ${code}`);
      },
      /** The pointer moved to the middle of the element selector names (real mouse events: its :hover, mouseenter). */
      async hover(selector) {
        const [x, y] = await ev(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`);
        await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, `moving the pointer to ${selector}`);
      },
      /** One half of a click: "mousePressed" or "mouseReleased" of the left button at x, y. */
      async mouse(type, x, y) {
        await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, `${type} at ${x},${y}`);
      },
      /** A real click at a point of the window. */
      async clickAt(x, y) {
        for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, `clicking at ${x},${y}`);
      },
      /** A real press of a letter key on the focused element; without ctrl it types the letter. */
      async pressLetter(letter, { ctrl = false, shift = false } = {}) {
        const code = letter.toUpperCase();
        const key = { key: shift ? code : letter, code: `Key${code}`, windowsVirtualKeyCode: code.charCodeAt(0), nativeVirtualKeyCode: code.charCodeAt(0), modifiers: (ctrl ? 2 : 0) + (shift ? 8 : 0) };
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...key, ...(ctrl ? {} : { text: key.key }) }, `pressing ${letter}`);
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key }, `releasing ${letter}`);
      },
      /** A real Escape key press on the focused element (a modal dialog's own cancel handling). */
      async pressEscape() {
        const key = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...key }, "pressing Escape");
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key }, "releasing Escape");
      },
      /** A real Tab key press on the focused element (the browser's own focus move, which a synthetic event lacks). */
      async pressTab({ shift = false } = {}) {
        const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, modifiers: shift ? 8 : 0 };
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...key }, "pressing Tab");
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key }, "releasing Tab");
      },
      /** A new session in the work folder (scripted-work, or the launch's sessionId), with own as its own prompt
       *  part; later calls act on it. */
      async newSession({ own } = {}) {
        sessionId = scriptedId ?? `scripted-${path.basename(work)}`;
        await this.startSession(work, { own });
        await check(`${view()} && !${view()}.busy`, "the new session");
        return sessionId;
      },
      /** The page's newSession(cwd) through its prompt dialog: waits for #prompt-dialog, puts own (if given) into the
       *  editor's text area and presses Start; resolves once newSession has returned (the view is built). Later calls
       *  still act on the session of newSession(). */
      async startSession(cwd, { own } = {}) {
        await ev(`(window.__newSession = newSession(${JSON.stringify(cwd)}), true)`);
        await check(`document.querySelector("#prompt-dialog").open`, "the prompt dialog");
        if (own != null) {
          await ev(`(() => { const t = document.querySelector("#prompt-dialog .pe-own"); t.value = ${JSON.stringify(own)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
        }
        await ev(`document.querySelector("#prompt-ok").click()`);
        await ev(`window.__newSession`, "newSession to return");
      },
      /** Types text into the message box and presses Enter; resolves once its message is in the log. */
      async send(text) {
        const mine = `${view()}.log.querySelectorAll(":scope > .msg.user").length`;
        const before = await ev(mine);
        await ev(`(() => { const v = ${view()}; v.input.value = ${JSON.stringify(text)}; v.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
        await check(`${mine} > ${before}`, "the message to be sent");
      },
      /** Waits for an open permission card and clicks its allow button. */
      async answerPermission() {
        await check(`!!${view()}.el.querySelector(".perm:not(.done) .opts button.primary")`, "a permission card");
        await ev(`${view()}.el.querySelector(".perm:not(.done) .opts button.primary").click()`);
        await check(`!${view()}.el.querySelector(".perm:not(.done)")`, "the permission to be answered");
      },
      /** Waits until no prompt runs and no update came for 300 ms, then for two frames (queued renders). */
      async idle() {
        await check(`(() => { const v = ${view()}; return v && !v.busy && !v.resuming && Date.now() - (v.lastUpdate ?? 0) > 300; })()`, "the session to be idle");
        await ev("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))", "two animation frames (is the window drawn: on Xvfb, or off the screen in a UI-check run?)");
      },
      /** Closes the view and opens the session again (a replay through session/load). */
      async reload() {
        await ev(`closeView(${JSON.stringify(sessionId)})`);
        await check(`!views.has(${JSON.stringify(sessionId)})`, "the view to close");
        await ev(`openSession({ sessionId: ${JSON.stringify(sessionId)}, cwd: ${JSON.stringify(work)} })`, "the session to reopen");
        await this.idle();
      },
      /** Sets "Tool and subagent details" in the Settings window (saved as it changes). Without that select only "off" exists. */
      async setMode(mode) {
        if (!(await ev(`!!document.querySelector("#set-activity")`))) {
          if (mode === "off") return;
          throw new Error(`setMode(${JSON.stringify(mode)}): this build has no activity panel setting`);
        }
        await ev(`document.querySelector("#btn-settings").click()`);
        await check(`document.querySelector("#settings").open`, "the Settings window");
        await ev(`(() => { const s = document.querySelector("#set-activity"); s.value = ${JSON.stringify(mode)}; s.dispatchEvent(new Event("change", { bubbles: true })); document.querySelector("#set-close").click(); })()`);
        await check(`!document.querySelector("#settings").open`, "the Settings window to close");
        await check(`api.getSettings().then((s) => s.activityPanel === ${JSON.stringify(mode)})`, "the mode to be saved");
      },
      /** thread: what Copy thread builds, without its two header lines; log: one row per log child (date lines left out). */
      async dump() {
        return ev(`(() => {
          const v = ${view()};
          const rows = [...v.log.children].filter((e) => !e.classList.contains("day-sep"));
          const thread = rows.map((e) => e._md?.()?.trim()).filter(Boolean).join("\\n\\n");
          const log = rows.map((e) => [e.className.replace(/\\s*\\bin-panel\\b/, ""), e._turn ?? null, e._kind ?? null, !!e.querySelector(".acts")]);
          return { thread, log };
        })()`);
      },
      close,
    };
  } catch (e) {
    await close();
    e.message += output ? `\n--- app output ---\n${output}` : "";
    throw e;
  }
}
