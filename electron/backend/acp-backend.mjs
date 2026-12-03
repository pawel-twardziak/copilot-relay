// The ACP backend: one `copilot --acp --stdio` process per session (acp.mjs), behind the backend interface of
// docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md (section 2). Moved out of main.mjs in Phase 1 of the SDK
// migration without a change of behaviour. No Electron here: node --test drives it against the scripted agent.
import { EventEmitter } from "node:events";
import os from "node:os";
import { AcpConnection } from "../acp.mjs";
import { nativeContextOption, nativeTierOf, nativeValueFor, tierArgs } from "../context-tier.mjs";
import { copilotEnv, isNotFoundExit, startFailureText } from "../copilot-command.mjs";
import { withDeadline } from "../delegation.mjs";
import { deleteSession, describeCut, forkSession, purgeDeleted, truncateSession } from "../history.mjs";
import { listAllPages } from "../session-list.mjs";
import { instructionsEnv, writePromptDir } from "../session-prompts.mjs";

// Sign-in problems are recognized by ACP's auth_required error code, not by guessing from the wording (Copilot
// uses other codes for other errors: -32002 resource not found, -32602 invalid params…).
const ACP_AUTH_REQUIRED = -32000;
export const LOGIN_HINT = "Run `copilot login` in a terminal, then try again.";

/** auth_required, or Copilot's own instruction to run `copilot login` (an exact phrase, not a guess from words). */
export const needsLogin = (err) => err?.code === ACP_AUTH_REQUIRED || /\bcopilot login\b/i.test(String(err?.message ?? err));

const LIVE_TIER_TIMEOUT_MS = 15_000;
const LIVE_TIER_TIMEOUT_TEXT = "Copilot did not answer in time. If it switches later, the header follows it.";
const STUCK_TEXT = "Copilot did not exit, so its files were left as they were. The session was closed; try again later.";

/** Resolves once `conn`'s process has exited, or after `ms` (kill() escalates to SIGKILL after 3 s). */
function exited(conn, ms = 4000) {
  if (!conn || conn.exited) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    conn.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** The tier Copilot's own context option moved to by itself (before → after), or null: only a change of a tier it
 *  already had. Main stores it unless it is the session's effective tier already (followedTier, split in two). */
function changedTier(before, after) {
  const was = nativeTierOf(nativeContextOption(before));
  const now = nativeTierOf(nativeContextOption(after));
  return was && now && now !== was ? now : null;
}

/** The relay MCP server ({ name, url, headers } or null) in ACP's mcpServers shape. */
function mcpServersOf(relay) {
  if (!relay) return [];
  return [{ type: "http", name: relay.name, url: relay.url, headers: Object.entries(relay.headers ?? {}).map(([name, value]) => ({ name, value })) }];
}

/**
 * One open session: its own Copilot process. Emits `update` (a session update of this session), `permission`
 * ({ reqId, toolCall, options }), `tier` ({ tier }: Copilot's own context option changed by itself) and `exit`
 * ({ code, signal, stderr }: every end of the process, also one the app asked for; see the report of task 1.3a).
 * Nothing but `exit` is emitted before start().
 */
class AcpSession extends EventEmitter {
  #shared;
  #conn; // the AcpConnection: private, so nothing outside the backend can send ACP methods
  #queue = []; // what the agent sent before start(), played by it in order
  #started = false;
  #load = null; // { mcpServers } of an opened session: start() runs session/load
  #pending = new Map(); // reqId -> the JSON-RPC id of the agent's permission request
  #replaying = false;
  #renaming = false;
  #compacting = null; // { text } while compact() runs
  #gone = false; // close() or kill() was called, or the process ended

  constructor(shared, conn, cwd) {
    super();
    this.#shared = shared;
    this.#conn = conn;
    this.cwd = cwd;
    this.sessionId = null;
    this.configOptions = [];
    conn.on("notification", (method, params) => this.#arrived(() => this.#notification(method, params)));
    conn.on("request:session/request_permission", (rpcId, params) => this.#arrived(() => this.#permission(rpcId, params)));
    conn.on("exit", (info) => {
      this.#gone = true;
      this.emit("exit", info);
    });
  }

  get capabilities() {
    return {
      images: this.#conn.init?.agentCapabilities?.promptCapabilities?.image === true,
      liveContextTier: nativeContextOption(this.configOptions) !== null,
      nativeHistory: false,
      modelConfirmation: false,
      commands: false,
    };
  }

  get exited() {
    return this.#conn.exited;
  }

  get pendingPermissions() {
    return this.#pending.size;
  }

  /** Copilot works on the session although no prompt of the app is in flight. ACP has no signal for that. */
  get busy() {
    return false;
  }

  /** The tier Copilot's own context option is set to now, or null (no such option, or a value of neither tier). */
  get liveTier() {
    return nativeTierOf(nativeContextOption(this.configOptions));
  }

  #arrived(play) {
    if (this.#started) play();
    else this.#queue.push(play);
  }

  #notification(method, params) {
    if (method === "session/update" && params?.sessionId === this.sessionId) this.#update(params.update);
  }

  #update(u) {
    if (u?.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) {
      const tier = this.#replaying ? null : changedTier(this.configOptions, u.configOptions); // a load's steps are not Copilot's change
      if (tier) this.emit("tier", { tier });
      this.configOptions = u.configOptions;
    }
    if (this.#compacting && u?.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string") this.#compacting.text += u.content.text;
    // /rename answers with a chat line ("Session renamed to: …"); the new title arrives as session_info_update
    if (this.#renaming && u?.sessionUpdate === "agent_message_chunk") return;
    this.emit("update", u);
  }

  #permission(rpcId, params) {
    const reqId = `p${++this.#shared.permSeq}`;
    this.#pending.set(reqId, rpcId);
    this.emit("permission", { reqId, toolCall: params.toolCall, options: params.options });
  }

  /** Plays what arrived before it (a new session's early updates), then, for an opened session, runs session/load:
   *  the agent replays the history as updates before it answers. Resolves with { configOptions } of the load's
   *  answer (undefined for a new session or an answer without them). */
  async start() {
    if (this.#started) return {};
    this.#started = true;
    for (const play of this.#queue.splice(0)) play();
    if (!this.#load) return {};
    this.#replaying = true;
    const res = await this.#conn.request("session/load", { sessionId: this.sessionId, cwd: this.cwd, mcpServers: this.#load.mcpServers }).finally(() => (this.#replaying = false));
    this.configOptions = res?.configOptions ?? this.configOptions;
    return { configOptions: res?.configOptions };
  }

  /** A turn: resolves with its stop reason. `blocks` are ACP content blocks. */
  async prompt(blocks) {
    const res = await this.#conn.request("session/prompt", { sessionId: this.sessionId, prompt: blocks });
    return res?.stopReason ?? "end_turn";
  }

  async command() {
    throw new Error("Copilot's slash commands cannot be run over ACP.");
  }

  /** Stop the turn: pending permission questions are answered as cancelled, then session/cancel. */
  cancel() {
    for (const rpcId of this.#pending.values()) this.#conn.respond(rpcId, { outcome: { outcome: "cancelled" } });
    this.#pending.clear();
    this.#conn.notify("session/cancel", { sessionId: this.sessionId });
  }

  /** false when the request is not (or no longer) open; an optionId of null (or undefined) answers "cancelled", any
   *  other is selected as it is (main turns a falsy answer of the window into null). */
  answerPermission(reqId, optionId) {
    const rpcId = this.#pending.get(reqId);
    if (rpcId == null) return false;
    this.#pending.delete(reqId);
    this.#conn.respond(rpcId, optionId != null ?{ outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
    return true;
  }

  async #setRaw(configId, value) {
    const res = await this.#conn.request("session/set_config_option", { sessionId: this.sessionId, configId, value });
    if (res?.configOptions) this.configOptions = res.configOptions;
    return res?.configOptions ?? null;
  }

  /** Copilot may reset its own context option in the answer: a `tier` event tells main (followNativeTier). */
  async setConfigOption(configId, value) {
    const before = this.configOptions;
    const updated = await this.#setRaw(configId, value);
    if (updated) {
      const tier = changedTier(before, updated);
      if (tier) this.emit("tier", { tier });
    }
    return updated;
  }

  /** Whether setContextTier(tier) switches live (Copilot's own context option has a value for it) rather than
   *  answering { reopen: true }. Main asks first: the stored tier is written between this question and the switch. */
  canSetContextTier(tier) {
    return nativeValueFor(nativeContextOption(this.configOptions), tier) != null;
  }

  /** The live switch through Copilot's own context option: { configOptions } (Copilot's options, without the
   *  Context select), { refused } when the set failed or timed out, { reopen: true } when there is no such option. */
  async setContextTier(tier) {
    const native = nativeContextOption(this.configOptions);
    const target = nativeValueFor(native, tier);
    if (target == null) return { reopen: true };
    const before = this.configOptions;
    const set = target === native.currentValue ? null : this.#setRaw(native.id, target);
    let updated;
    try {
      updated = set && (await withDeadline(set, Date.now() + this.#shared.liveTierTimeoutMs,LIVE_TIER_TIMEOUT_TEXT).catch((e) => {
        // a late answer still changes Copilot: the stored tier follows it and the window gets the options
        set.then((late) => {
          if (!late || this.#gone) return;
          const now = changedTier(before, late);
          if (now) this.emit("tier", { tier: now });
          this.emit("update", { sessionUpdate: "config_option_update", configOptions: late });
        }, () => {});
        throw e;
      }));
    } catch (e) {
      return { refused: e?.message ?? String(e) };
    }
    // an answer without options: Copilot's option took the target (it did not throw), as the view must show
    if (set && !updated) this.configOptions = this.configOptions.map((o) => (o?.id === native.id ? { ...o, currentValue: target } : o));
    return { configOptions: updated ?? this.configOptions };
  }

  /** A new prompt takes a new Copilot process over ACP: the caller closes and reopens the session. */
  async setPrompt() {
    return { reopen: true };
  }

  /** Copilot's own /rename command: it runs no model turn and isn't stored in the history, so turn numbers used by
   *  fork/delete stay right. Its reply line is not emitted. */
  async rename(name) {
    this.#renaming = true;
    try {
      await this.#conn.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: `/rename ${name}` }] });
    } finally {
      this.#renaming = false;
    }
    return name;
  }

  /** Copilot's /compact with these instructions. The CLI answers a /compact it did not do with another line (e.g.
   *  too little to compact): success is the word "Compacted" in the reply. */
  async compact(instructions) {
    const turn = { text: "" };
    this.#compacting = turn;
    try {
      await this.#conn.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: `/compact ${instructions}` }] });
    } finally {
      if (this.#compacting === turn) this.#compacting = null;
    }
    return { success: turn.text.includes("Compacted"), text: turn.text };
  }

  /** session/close (at most 2 s), then the process is stopped. With `wait`, until it is gone: until then the agent
   *  may still write to its files, and could recreate a deleted session dir. One that outlives the SIGTERM→SIGKILL of
   *  kill() is killed again; one that still lives is "lingering" (see the backend's lingering()) and this throws. */
  async close({ wait = false } = {}) {
    this.#gone = true;
    const conn = this.#conn;
    await Promise.race([conn.request("session/close", { sessionId: this.sessionId }).catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
    conn.kill();
    if (!wait) return;
    await exited(conn);
    if (conn.exited) return;
    conn.forceKill();
    await exited(conn, 2000);
    if (conn.exited) return;
    // until it is really gone, nothing may open, rewrite or delete the session (a second agent on the same files)
    const { lingering } = this.#shared;
    lingering.set(this.sessionId, conn);
    conn.once("exit", () => lingering.get(this.sessionId) === conn && lingering.delete(this.sessionId));
    throw new Error(STUCK_TEXT);
  }

  /** Stop the process at once, without session/close (a failed start, quitting). */
  kill() {
    this.#gone = true;
    this.#conn.kill();
  }

  /** Internal to the backend: the session/load to run in start(). */
  _loadOnStart(mcpServers) {
    this.#load = { mcpServers };
  }
}

/**
 * @param {object} deps
 * @param {() => { command: string, source: string }} deps.settingsCommand  the command of a start without its own (the lister's)
 * @param {string} deps.promptRoot        the folder of the per-process instructions folders (see session-prompts.mjs)
 * @param {number} [deps.startTimeoutMs]  how long a start may take
 * @param {string} deps.setupTimeoutText  the error of a caller's deadline (a delegated child's setup)
 * @param {object} [deps.env]             the environment the processes start from (read at each start)
 * @param {number} [deps.liveTierTimeoutMs]  how long setContextTier waits for Copilot's answer (a test's is short)
 */
export function createAcpBackend({ settingsCommand, promptRoot, startTimeoutMs = 60_000, setupTimeoutText, env = process.env, liveTierTimeoutMs = LIVE_TIER_TIMEOUT_MS }) {
  const START_TIMEOUT_TEXT = `Copilot did not answer within ${startTimeoutMs / 1000} seconds.`;
  const promptProcs = new Set(); // connections whose prompt folder goes when they exit (the app waits for them at quit)
  const shared = { permSeq: 0, lingering: new Map(), liveTierTimeoutMs }; // lingering: id -> connection whose Copilot would not exit
  let lister = null; // one long-lived connection used for session/list
  let purging = Promise.resolve(); // leftovers of failed deletes are removed before the first list

  /** Start a Copilot process. A non-empty prompt goes into an instructions folder of this process's own (named in its
   *  environment, never on the command line), removed when the process exits; a folder that cannot be made fails the
   *  start, so no session runs without the prompt it was given. `command` is { command, source } (see
   *  resolveCommand); the start ends at `deadline` (the caller's) or after startTimeoutMs, whichever comes first. */
  async function connect(cwd, { deadline, args = [], prompt = "", command = settingsCommand() } = {}) {
    let procEnv = copilotEnv(env); // the extension stays out: the app registers the session (see copilotEnv)
    let promptDir = null;
    // never throws: it runs inside the exit event (before the session's own exit handling) and on failed starts, where
    // the start's error must win; a folder that can't be removed now (a Windows lock) goes at the next start
    const removeDir = () => {
      try {
        promptDir.remove();
      } catch (e) {
        console.warn(`[session-prompts] could not remove ${promptDir.dir}: ${e.message}`);
      }
    };
    if (prompt) {
      const failure = (text) => Object.assign(new Error(text), { startFailure: true });
      try {
        promptDir = writePromptDir(promptRoot, prompt);
      } catch (e) {
        throw failure(`Could not write this session's prompt to ${promptRoot}: ${e.message}`);
      }
      try {
        procEnv = instructionsEnv(procEnv, promptDir.dir);
      } catch (e) {
        removeDir();
        throw failure(e.message); // the data folder's path contains a comma
      }
    }
    const conn = new AcpConnection({ command: command.command, cwd, args, env: procEnv });
    const release = () => {
      promptProcs.delete(conn);
      removeDir();
    };
    if (promptDir) {
      promptProcs.add(conn);
      conn.once("exit", release);
    }
    try {
      const callers = deadline !== undefined && deadline <= Date.now() + startTimeoutMs;
      await withDeadline(conn.start(), callers ? deadline : Date.now() + startTimeoutMs, callers ? setupTimeoutText : START_TIMEOUT_TEXT);
    } catch (e) {
      conn.kill();
      // a process that never ran (spawn failed) sends no exit; one that runs removes its folder when it is gone
      if (promptDir && (conn.exited || !conn.proc?.pid)) release();
      // A start can fail because Copilot is missing (wrong command), crashed, or is signed out and quit; the error text
      // doesn't reliably say which, so unless Copilot answered auth_required both remedies are shown.
      const err = new Error(
        startFailureText({
          command: conn.command,
          source: command.source,
          detail: String(e?.message ?? e),
          notFound: isNotFoundExit(e),
          stopped: typeof e?.exitCode === "number", // it ended by itself and said why (see startFailureText)
          login: needsLogin(e),
          loginHint: LOGIN_HINT,
          generalHint: "If GitHub Copilot CLI is installed, check that you are signed in (`copilot login` in a terminal). Otherwise install it.",
        }),
      );
      err.startFailure = true;
      throw err;
    }
    return conn;
  }

  async function getLister() {
    if (lister && !lister.exited) return lister;
    const conn = await connect(os.homedir());
    lister = conn;
    // an exit comes only when the whole group is gone (a moment after a kill): by then a newer lister may have replaced this one
    conn.on("exit", () => lister === conn && (lister = null));
    return conn;
  }

  /** null when no process with a prompt folder is left, else a promise that resolves once all of them have exited,
   *  each after at most `ms`. */
  function waitForExits(ms) {
    const live = [...promptProcs].filter((c) => !c.exited);
    return live.length ? Promise.all(live.map((c) => exited(c, ms))) : null;
  }

  return {
    needsLogin,

    /** Copilot's session list, at most 50 pages (see session-list.mjs); complete is false when it stopped with pages
     *  left. `onPage(sessions)` sees each page. Briefly waits for a purge of failed deletes first: the leftovers have
     *  no workspace.yaml/events.jsonl left, so a slow purge of a big one must not hold up the sidebar. */
    async listSessions({ onPage } = {}) {
      await Promise.race([purging, new Promise((r) => setTimeout(r, 1000))]);
      const conn = await getLister();
      return listAllPages((method, params) => conn.request(method, params), { onPage });
    },

    /** Start a Copilot process with a new session (session/new, until `deadline` when given). The updates the agent
     *  sends before its answer (available_commands_update…) are held until start(). `params`: { cwd, command
     *  ({ command, source }), tier, promptText, relay: () => ({ name, url, headers } | null), deadline? }; `relay` is
     *  asked once the process has started. */
    async createSession({ cwd, command, tier, promptText, relay, deadline }) {
      const conn = await connect(cwd, { deadline, args: tierArgs(tier), prompt: promptText, command });
      const mcpServers = mcpServersOf(relay?.());
      const session = new AcpSession(shared, conn, cwd);
      try {
        const started = conn.request("session/new", { cwd, mcpServers });
        const res = await (deadline ? withDeadline(started, deadline, setupTimeoutText) : started);
        session.sessionId = res.sessionId;
        session.configOptions = res.configOptions ?? [];
        return session;
      } catch (e) {
        conn.kill();
        throw e;
      }
    },

    /** Start a Copilot process for an existing session; its start() runs session/load and replays the history.
     *  `params` as createSession's, with `sessionId` and without `deadline`. */
    async openSession({ cwd, sessionId, command, tier, promptText, relay }) {
      const conn = await connect(cwd, { args: tierArgs(tier), prompt: promptText, command });
      const mcpServers = mcpServersOf(relay?.());
      const session = new AcpSession(shared, conn, cwd);
      session.sessionId = sessionId;
      session._loadOnStart(mcpServers);
      return session;
    },

    /** Copy of the history up to `target` under a new session id ({ sessionId, cwd, name, prefill }); synchronous. */
    fork: (sessionId, target) => forkSession(sessionId, target),
    /** What a cut at `target` would remove; throws for a target that does not match. */
    countFrom: (sessionId, target) => describeCut(sessionId, target),
    /** Cut the history in place. The caller has closed the session (closeAndWait): over ACP a session that is not
     *  open can be cut too. */
    truncate: (sessionId, target) => ({ ...truncateSession(sessionId, target), reopen: true }),
    /** Remove the session for good; the caller has closed it. { leftover, store }. */
    delete: (sessionId) => deleteSession(sessionId, { missingOk: true }),

    /** Whether a process of this session would not exit when it was closed (it may still write the session's files). */
    lingering: (sessionId) => shared.lingering.has(sessionId),

    /** Remove what failed deletes left behind; the first list waits for it briefly. */
    purgeDeleted() {
      purging = purgeDeleted().catch(() => {});
      return purging;
    },

    /** The Copilot command in Settings may have changed: the next list starts a new lister. */
    settingsChanged() {
      lister?.kill();
      lister = null;
    },

    waitForExits,

    /** Quitting: the lister is stopped; the sessions' processes are stopped through their handles (kill()), and
     *  quitting waits for their prompt folders with waitForExits, which says at once whether there is anything to wait
     *  for. */
    async stopAll() {
      lister?.kill();
    },
  };
}
