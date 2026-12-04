// Copilot SDK clients over the user's own Copilot command. The command runs through the system shell in headless TCP
// mode (`--headless --port 0`); the port it prints is where an SDK client connects, keyed by command. A process is
// started on first use, replaced if it died, and stopped after it has been idle for a while. No session options live
// here.
//
// Two ways to use a client:
// - withClient: one account-level call (`client.rpc.account.getQuota({})`); the process may stop when idle.
// - acquire: a lease, for sessions. A leased process is not stopped when idle; when it ends, every lease is told with
//   the exit code, the signal and the end of its stderr. A lease holder that finds the client unusable says so with
//   lost(), which stops the process (and so tells every lease) once a ping confirms that the client does not answer.
import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID as nodeRandomUUID } from "node:crypto";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { copilotEnv, RUNTIME_ARGS, shellLine } from "./copilot-command.mjs";
import { killTree as nodeKillTree } from "./kill-tree.mjs";

/** The SDK module: @microsoft/copilot-sdk, or the file $COPILOT_RELAY_SDK_MODULE names (an absolute path; the fake
 *  SDK of electron/test/fixtures/sdk/scripted-sdk.mjs). Not the runtime's default: a caller passes it as `loadSdk`
 *  on purpose (main does so only in an unpackaged app), so the variable cannot swap the SDK of a shipped app. */
export function loadCopilotSdk(env = process.env) {
  const file = env.COPILOT_RELAY_SDK_MODULE;
  return file ? import(pathToFileURL(file).href) : import("@microsoft/copilot-sdk");
}

const TAIL_MAX = 4000;
const PORT_RE = /listening on port (\d+)/i;
// client.start() checks the protocol version itself; this is its error (SDK 2.0.1, verifyProtocolVersion)
const PROTOCOL_RE = /protocol version mismatch/i;
const SERVER_PROTOCOL_RE = /server reports version (\d+)/i;
const SDK_PROTOCOLS_RE = /supports versions (\d+)-(\d+)/i;

/** What a start that failed on the protocol version says: which version the CLI speaks and which one is needed (the
 *  words name no reader: the app and the broker both show them); side: which of the two is behind ("cli-older",
 *  "cli-newer"), null when the message does not tell. */
function protocolFailure(message) {
  const server = SERVER_PROTOCOL_RE.exec(message)?.[1];
  const sdk = SDK_PROTOCOLS_RE.exec(message);
  const needed = sdk ? (sdk[1] === sdk[2] ? `version ${sdk[1]} is needed` : `versions ${sdk[1]} to ${sdk[2]} are needed`) : "another version is needed";
  const side = server && sdk ? (Number(server) < Number(sdk[1]) ? "cli-older" : Number(server) > Number(sdk[2]) ? "cli-newer" : null) : null;
  return { detail: `this Copilot speaks ${server ? `protocol version ${server}` : "no known protocol version"}; ${needed}`, side };
}
// an RPC the runtime does not have (JSON-RPC "method not found"): an older runtime, not a broken one
const isUnknownMethod = (e) => e?.code === -32601 || /unhandled method|method not found/i.test(String(e?.message ?? ""));

export function createCopilotRuntime({
  spawn = nodeSpawn,
  loadSdk = () => import("@microsoft/copilot-sdk"),
  killTree = nodeKillTree,
  platform = process.platform,
  homedir = os.homedir,
  randomUUID = nodeRandomUUID,
  now = Date.now,
  setTimeout: setTimer = globalThis.setTimeout,
  clearTimeout: clearTimer = globalThis.clearTimeout,
  idleMs = 300_000,
  portDeadlineMs = 20_000,
  startDeadlineMs = 10_000,
  failureHoldMs = 60_000,
  killGraceMs = 3_000,
  pingMs = 5_000,
} = {}) {
  const isWin = platform === "win32";
  const entries = new Map();
  let sdkPromise = null;
  let stopping = 0; // stopAll() calls in progress: no start while any runs
  const beingStopped = new Set(); // entries a stop is working on: they have left `entries`, stopAll still owes them a kill
  const unexited = new Set(); // entries whose stop gave up on the process (terminate's cap): killAllSync still kills them

  const timer = (fn, ms) => {
    const t = setTimer(fn, ms);
    t?.unref?.();
    return t;
  };
  const sdk = () => {
    sdkPromise ??= Promise.resolve().then(loadSdk).catch((e) => { sdkPromise = null; throw e; });
    return sdkPromise;
  };

  // Ends the process tree: Windows once without a signal, POSIX SIGTERM and SIGKILL after the grace. Resolves when
  // the process has exited, or at the latest killGraceMs + 500 ms after the call.
  function terminate(entry) {
    if (entry.terminating) return entry.terminating;
    entry.terminating = new Promise((resolve) => {
      if (entry.exited) return resolve();
      let killTimer = null;
      let capTimer = null;
      const done = () => { clearTimer(killTimer); clearTimer(capTimer); resolve(); };
      entry.exitedPromise.then(done);
      capTimer = timer(done, killGraceMs + 500);
      try { killTree(entry.proc, isWin ? undefined : "SIGTERM"); } catch { /* already gone */ }
      if (!isWin) {
        killTimer = timer(() => {
          if (!entry.exited) { try { killTree(entry.proc, "SIGKILL"); } catch { /* already gone */ } }
        }, killGraceMs);
      }
    });
    return entry.terminating;
  }

  // Stops an entry: drops it, then client.stop() (raced against the grace unless `quick`) and the process tree.
  // One stop per entry: a second caller (a lease's lost(), a failed check, a deadline) gets the first one's promise.
  // stopAll never comes here twice (the entry has left `entries`); it cuts a stop in progress short itself.
  function stop(entry, options) {
    return (entry.stopPromise ??= stopOnce(entry, options).finally(() => {
      beingStopped.delete(entry);
      if (entry.proc && !entry.exited) {
        unexited.add(entry);
        entry.exitedPromise?.then(() => unexited.delete(entry));
      }
    }));
  }

  async function stopOnce(entry, { quick = false } = {}) {
    beingStopped.add(entry);
    clearTimer(entry.idleTimer);
    entry.idleTimer = null;
    if (entries.get(entry.command) === entry) entries.delete(entry.command);
    if (entry.client && entry.started) {
      let graceTimer;
      const stopping = Promise.resolve().then(() => entry.client.stop()).catch(() => {});
      if (quick) { /* do not wait: only the process tree stops the CLI */ }
      else {
        await Promise.race([stopping, new Promise((r) => { graceTimer = timer(r, killGraceMs); })]);
        clearTimer(graceTimer);
      }
    }
    await terminate(entry);
    ended(entry, null, null); // a process that did not exit in time: its leases are told all the same
  }

  function begin(command) {
    const token = randomUUID();
    const entry = {
      command, proc: null, client: null, started: false, inFlight: 0, idleTimer: null, failedAt: null, error: null,
      exited: false, exitedPromise: null, terminating: null, stderrTail: "", starting: null,
      leases: new Set(), acquiring: 0, end: null, checking: false, stopPromise: null,
    };
    entries.set(command, entry);

    entry.starting = new Promise((resolve, reject) => {
      let settled = false;
      let portTimer = null;
      let startTimer = null;
      // The error carries `detail` (the reason alone, without the command and the stderr tail) for a caller that
      // words the failure itself (startFailureText); more: other fields for it (protocolMismatch, protocolSide)
      const fail = (detail, more = {}) => {
        if (settled) return;
        settled = true;
        clearTimer(portTimer);
        clearTimer(startTimer);
        const tail = entry.stderrTail.trim();
        entry.error = Object.assign(new Error(`Could not start "${command}": ${detail}${tail ? `\n${tail}` : ""}`), { detail }, more);
        entry.failedAt = now();
        if (entry.proc && !entry.exited) terminate(entry);
        reject(entry.error);
      };

      let proc;
      try {
        const line = shellLine(command, RUNTIME_ARGS, { platform });
        proc = spawn(line, {
          shell: true, detached: !isWin, windowsHide: true, cwd: homedir(),
          env: { ...copilotEnv(process.env), COPILOT_CONNECTION_TOKEN: token },
        });
      } catch (e) {
        entry.exitedPromise = Promise.resolve();
        entry.exited = true;
        return fail(e?.message ?? String(e));
      }
      entry.proc = proc;
      entry.exitedPromise = new Promise((r) => { entry.markExited = r; });
      const sdkLoading = sdk();
      sdkLoading.catch(() => {}); // reported through fail() once the port is known

      proc.stderr?.on("data", (b) => { entry.stderrTail = (entry.stderrTail + b.toString()).slice(-TAIL_MAX); });
      let out = "";
      proc.stdout?.on("data", (b) => {
        if (settled || entry.port != null) return; // stays drained after the port line
        out = (out + b.toString()).slice(-TAIL_MAX);
        const m = PORT_RE.exec(out);
        if (!m) return;
        entry.port = Number(m[1]);
        clearTimer(portTimer);
        connect(entry.port);
      });
      proc.on("error", (e) => {
        if (proc.pid == null) { entry.exited = true; entry.markExited(); }
        fail(e.message);
      });
      proc.on("exit", (code, signal) => {
        entry.exited = true;
        entry.markExited();
        clearTimer(portTimer);
        clearTimer(startTimer);
        if (!isWin) { try { killTree(proc, "SIGKILL"); } catch { /* group already gone */ } } // sweep the group
        if (!settled) {
          fail(`the process ended before it printed its port (${signal ? `signal ${signal}` : `exit code ${code}`})`);
        } else if (entry.failedAt == null && entries.get(command) === entry) {
          entries.delete(command);
          clearTimer(entry.idleTimer);
        }
        // last: a listener may acquire again at once, and must get a new process, not this entry
        ended(entry, code, signal);
      });
      portTimer = timer(() => fail(`no "listening on port" line within ${portDeadlineMs / 1000} s`), portDeadlineMs);

      async function connect(port) {
        try {
          const { CopilotClient, RuntimeConnection } = await sdkLoading;
          if (settled) return;
          const runtime = RuntimeConnection.forTcp("127.0.0.1", port, { connectionToken: token });
          const client = new CopilotClient({ mode: "coding-agent", runtime });
          entry.client = client;
          startTimer = timer(() => fail(`the client did not connect within ${startDeadlineMs / 1000} s`), startDeadlineMs);
          await client.start();
          if (entry.stopPromise || settled) {
            // stopped while it connected, or failed by its deadline meanwhile: nobody else closes this client
            Promise.resolve().then(() => client.stop()).catch(() => {});
            if (!settled) fail("it was stopped while it was starting");
            return;
          }
          clearTimer(startTimer);
          entry.started = true;
          settled = true;
          resolve(client);
        } catch (e) {
          const message = e?.message ?? String(e);
          // the SDK's own advice ("update your SDK or server") is not something the app's user can follow
          if (PROTOCOL_RE.test(message)) {
            const { detail, side } = protocolFailure(message);
            fail(detail, { protocolMismatch: true, protocolSide: side });
          } else fail(message);
        }
      }
    });
    entry.starting.catch(() => {});
    return entry;
  }

  // The process is gone (or given up on): every lease hears it, once.
  function ended(entry, code, signal) {
    if (entry.end) return;
    entry.end = { code: code ?? null, signal: signal ?? null, stderr: entry.stderrTail };
    const leases = [...entry.leases];
    entry.leases.clear();
    for (const lease of leases) {
      for (const fn of [...lease.listeners]) {
        if (lease.released) break; // released by one of its own listeners
        try { fn(entry.end); } catch { /* a listener's own problem */ }
      }
    }
  }

  const unused = (entry) => entry.inFlight === 0 && entry.leases.size === 0;
  // sessions use the entry, or are about to
  const held = (entry) => entry.leases.size > 0 || entry.acquiring > 0;

  // Whether the started client answers at all: one cheap call, with its own bound.
  async function answers(entry) {
    let pingTimer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => entry.client.ping()).then(() => true, () => false),
        new Promise((r) => { pingTimer = timer(() => r(false), pingMs); }),
      ]);
    } finally {
      clearTimer(pingTimer);
    }
  }

  // A held process whose account call ran out of time: is the client stuck for everybody? If the ping stalls too,
  // the sessions on it are stuck as well: the process is stopped, which tells them and lets the next call start a
  // new one. A process that is still starting is left alone: the start has its own deadlines, and a session waits
  // for it.
  async function checkAlive(entry) {
    if (entry.checking || entry.end || !entry.started) return;
    entry.checking = true;
    try {
      if (!(await answers(entry)) && !entry.end) stop(entry).catch(() => {});
    } finally {
      entry.checking = false;
    }
  }

  // The entry of a command for a new call: none while stopAll runs, the held failure of a recent start (unless the
  // user asked for this start: `retry`), else the running one or a new one. The caller counts as in flight until it
  // calls rest().
  function claim(command, { retry = false } = {}) {
    if (stopping > 0) throw new Error("Copilot is stopping");
    let entry = entries.get(command);
    if (entry?.failedAt != null) {
      if (!retry && now() - entry.failedAt < failureHoldMs) throw entry.error;
      entries.delete(command);
      entry = undefined;
    }
    entry ??= begin(command);
    entry.inFlight++;
    clearTimer(entry.idleTimer);
    entry.idleTimer = null;
    return entry;
  }
  function rest(entry) {
    entry.inFlight--;
    idleIfUnused(entry);
  }
  function idleIfUnused(entry) {
    if (unused(entry) && entry.started && !entry.exited && entries.get(entry.command) === entry) armIdle(entry);
  }

  function armIdle(entry) {
    clearTimer(entry.idleTimer);
    entry.idleTimer = timer(() => {
      entry.idleTimer = null;
      if (unused(entry)) stop(entry).catch(() => {});
    }, idleMs);
  }

  // `deadlineMs` (optional) bounds the whole call: past it the call rejects and the entry is stopped, so the next
  // call starts a fresh CLI. The SDK's rpc has no per-request timeout of its own. A process that sessions hold is
  // not stopped for one slow account call; it is asked whether it still answers at all (checkAlive).
  async function withClient({ command, deadlineMs }, fn) {
    const entry = claim(command);
    try {
      const run = (async () => fn(await entry.starting))();
      if (deadlineMs == null) return await run;
      run.catch(() => {}); // a late settle of a stuck call is not unhandled and touches no entry
      let deadlineTimer;
      const deadline = new Promise((_, reject) => {
        deadlineTimer = timer(() => {
          if (held(entry)) checkAlive(entry).catch(() => {});
          else stop(entry).catch(() => {});
          reject(new Error(`Copilot did not answer in ${deadlineMs / 1000} s`));
        }, deadlineMs);
      });
      try {
        return await Promise.race([run, deadline]);
      } finally {
        clearTimer(deadlineTimer);
      }
    } finally {
      rest(entry);
    }
  }

  // Whether the CLI is signed in. null: a runtime without the call; the caller goes on and a real problem shows at
  // the first session call. Any other failure is thrown (no answer in time included), for the caller to find out
  // whether the client is unusable (a lost connection, a stuck CLI) or only this call failed.
  async function signedIn(client) {
    let authTimer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => client.getAuthStatus()),
        new Promise((_, no) => { authTimer = timer(() => no(new Error(`no answer to the sign-in question in ${startDeadlineMs / 1000} s`)), startDeadlineMs); }),
      ]);
    } catch (e) {
      if (isUnknownMethod(e)) return null;
      throw e;
    } finally {
      clearTimer(authTimer);
    }
  }

  /**
   * A lease on the command's process, for sessions: `{ client, release(), onExit(fn), lost() }`. The process stays up
   * until the last lease is released (then the idle rule applies again). onExit(fn): fn({ code, signal, stderr })
   * once when the process ends for any reason, also when the app stops it; not after release(). It returns its own
   * remover. lost(): the holder found the client unusable (its calls fail with a lost connection while the process
   * lives); a ping confirms it (a client that answers is left alone), then the process is stopped, every lease hears
   * the end, and the next acquire starts a new one. It resolves true when the process is stopped (or had ended),
   * false when the client answered and nothing was stopped (no end comes).
   * Rejects like withClient when the start fails (`protocolMismatch` on the error when the CLI speaks another
   * protocol version), and with `needsLogin` on the error when the CLI is not signed in. That check is made on every
   * acquire and is not held as a failed start: after `copilot login` the next try works. When the question itself
   * fails or gets no answer in time, a ping decides: a client that answers it gives the lease (the CLI could not
   * say; a real problem shows at the first session call); one that does not is unusable, its process is stopped and
   * the acquire rejects. lost() is for a lost connection only: a holder whose session call fails with an answer of
   * the CLI (signed out, a refused request) must not call it, or one such answer would end every session.
   * `retry`: the user asked for this start (a Setup save, the reopen of a dead view): a failed start the module
   * still holds (failureHoldMs) is dropped and the command started again; every other acquire keeps the hold.
   */
  async function acquire(command, { retry = false } = {}) {
    const entry = claim(command, { retry });
    entry.acquiring++;
    try {
      const client = await entry.starting;
      let auth;
      try {
        auth = await signedIn(client);
      } catch (e) {
        // An error answer is still an answer: stopping the process for it would end every session on it. No answer
        // at all may be a stuck CLI: the ping tells.
        if (!(await answers(entry))) {
          if (!entry.end) stop(entry).catch(() => {});
          throw new Error(`Copilot ("${command}") does not answer: ${e?.message ?? e}`);
        }
        auth = null;
      }
      if (auth && auth.isAuthenticated === false) {
        const said = typeof auth.statusMessage === "string" && auth.statusMessage.trim() ? `: ${auth.statusMessage.trim()}` : "";
        throw Object.assign(new Error(`Copilot ("${command}") is not signed in${said}`), { needsLogin: true });
      }
      // ended, or being stopped (no longer the command's entry: by a lease's lost(), a failed check, or stopAll)
      if (entry.end || entry.exited || entries.get(command) !== entry) throw new Error(`Copilot ("${command}") stopped while it was starting`);
      const lease = { listeners: new Set(), released: false };
      entry.leases.add(lease);
      return {
        client,
        release() {
          if (lease.released) return;
          lease.released = true;
          lease.listeners.clear();
          if (entry.leases.delete(lease)) idleIfUnused(entry);
        },
        onExit(fn) {
          if (lease.released) return () => {};
          if (entry.end) {
            // it ended before the caller listened (between acquire's return and this call)
            let wanted = true;
            queueMicrotask(() => { if (wanted && !lease.released) fn(entry.end); });
            return () => { wanted = false; };
          }
          lease.listeners.add(fn);
          return () => lease.listeners.delete(fn);
        },
        lost() {
          // not from a lease that was given back: its session is closed, and others may still work
          // resolves whether the process is stopped (or ended): false when the client still answers, and no end comes
          if (lease.released || entry.end) return Promise.resolve(Boolean(entry.end));
          // confirmed first (design 4.6: lost "after the lease confirms the client is unusable"): a client that still
          // answers a ping is not stopped, so one session's failed call cannot end every session of the command.
          // One check at a time per entry: a second caller joins it
          entry.confirming ??= answers(entry)
            .then((ok) => {
              if (entry.end) return true;
              if (ok) return false;
              return stop(entry).then(() => true);
            })
            .catch(() => true)
            .finally(() => (entry.confirming = null));
          return entry.confirming;
        },
      };
    } finally {
      entry.acquiring--;
      rest(entry);
    }
  }

  async function stopAll() {
    const all = [...entries.values()];
    const slow = [...beingStopped]; // stops that wait for a client to close: the app is quitting, kill now
    stopping++;
    try {
      await Promise.all([
        ...all.map((e) => stop(e, { quick: true }).catch(() => {})),
        ...slow.map((e) => terminate(e)),
      ]);
    } finally {
      stopping--;
    }
  }

  /**
   * For a process that exits right after: every process tree still alive is killed now and synchronously (Windows:
   * taskkill /T /F, waited for; POSIX: SIGKILL to the group). An asynchronous kill would die with its caller, and on
   * Windows a process started through the shell outlives the caller's exit (only the shell is killed with it). Meant
   * after a bounded wait for stopAll(); nothing is told to the leases.
   */
  function killAllSync() {
    for (const entry of new Set([...entries.values(), ...beingStopped, ...unexited])) {
      if (!entry.proc || entry.exited) continue;
      try { killTree(entry.proc, "SIGKILL", true); } catch { /* already gone */ }
    }
  }

  return {
    withClient,
    acquire,
    stopAll,
    killAllSync,
    size: () => [...entries.values()].filter((e) => e.failedAt == null).length,
  };
}
