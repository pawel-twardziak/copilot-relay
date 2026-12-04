// A fake of @microsoft/copilot-sdk 2.0.1 for tests and the UI checks: the part of its surface the app uses, spoken to
// the scripted runtime (scripted-runtime.mjs) over its TCP port, one JSON object per line. It has no dependency on the
// real SDK. An unpackaged app loads it instead of the real one when COPILOT_RELAY_SDK_MODULE names this file
// (main.mjs, copilot-runtime.mjs loadCopilotSdk).
//
// What it keeps of the real SDK (names and shapes from its .d.ts files and dist/client.js, session.js):
// - RuntimeConnection.forTcp(host, port, { connectionToken }); new CopilotClient({ mode, runtime }); start() sends
//   `connect` with the token and checks the protocol version as the real start does (same error text).
// - client.rpc and session.rpc have exactly the methods of the real SDK (rpc-paths.json, made from the installed
//   SDK by make-rpc-paths.mjs): a path the real SDK does not have is undefined here too, so calling it throws the same
//   TypeError. client.rpc throws "Client is not connected. Call start() first." before start(), as the real getter.
//   The runtime answers what it has; a method it does not have fails with code -32601 and "Unhandled method <name>".
//   The wire names only the class methods use (session.create, session.resume, session.getMessages, session.detach,
//   session.delete, status.get, …) are not on rpc, as in the real SDK.
// - A failed call rejects with an Error that has the runtime's `code` (as vscode-jsonrpc's ResponseError has).
// - Messages from the runtime are handled one per macrotask, as vscode-jsonrpc does: the code that awaits an answer
//   runs before the next event reaches a handler, so an answer and the events after it keep their order.
// - Session events go to session.on(type, handler) and session.on(handler) (typed first), and to
//   options.events.onEvent, which is registered before the session is created, so the events a create sends reach it.
// - create and resume send the options as the real SDK does where the runtime reads them: permissions.request is
//   whether a handler was given at create, and true at every resume (client.js: the resume compares the handler with
//   the SDK's default, which a caller never passes); events.includeSubAgentStreamingEvents defaults to true. Other
//   handlers (functions) are sent as true, the rest as given.
// - permission.requested calls options.permissions.onRequest(request, { sessionId, promptRequest }) as the real
//   session does; a result other than { kind: "no-result" } is sent with permissions.handlePendingPermissionRequest,
//   a handler that throws answers user-not-available.
// - A request of the runtime (a line with `method` and `id`, not session.event) is answered with { id, result } or
//   { id, error }, as vscode-jsonrpc answers one: a handler that throws gives code -32603 and "Request <method> failed
//   with message: <why>", a method the client has not -32601 "Unhandled method <name>". The one it has is
//   userInput.request (client.js handleUserInputRequest): options.interaction.onUserInputRequest(request, { sessionId })
//   with { question, choices, allowFreeform, requestId }, its answer as the result; no handler fails with the real
//   words. create and resume send interaction.requestUserInput as the real SDK does (only when `interaction` is given).
//   The other is exitPlanMode.request (client.js handleExitPlanModeRequest, the same checks and words):
//   options.interaction.onExitPlanModeRequest(request, { sessionId }) with { summary, planContent, actions,
//   recommendedAction, requestId }, its answer as the result; no handler answers { approved: true }, as the real
//   session does. create and resume send interaction.requestExitPlanMode: true when that handler is given.
// What it does not have: the other runtime connections (stdio, in-process), tools, hooks, canvases, sendAndWait,
// workflows, lifecycle events (onLifecycle registers nothing: no run saw one for a lost runtime), a session id made
// by the SDK (the runtime picks it: scripted-<folder>; a create's own `sessionId` goes to the runtime, which takes it,
// as the real SDK passes it on), capabilities (always {}).
import { readFileSync } from "node:fs";
import net from "node:net";
import { createInterface } from "node:readline";

const MIN_PROTOCOL_VERSION = 4;
const MAX_PROTOCOL_VERSION = 4;
const RPC_PATHS = JSON.parse(readFileSync(new URL("./rpc-paths.json", import.meta.url), "utf8"));

export const RuntimeConnection = {
  forTcp: (host, port, opts = {}) => ({ kind: "tcp", host, port, ...(opts.connectionToken ? { connectionToken: opts.connectionToken } : {}) }),
  forSpawnedStdio: () => notHere("RuntimeConnection.forSpawnedStdio"),
  forSpawnedTcp: () => notHere("RuntimeConnection.forSpawnedTcp"),
  forInProcess: () => notHere("RuntimeConnection.forInProcess"),
  forDefault: () => notHere("RuntimeConnection.forDefault"),
};
function notHere(what) {
  throw new Error(`scripted SDK: ${what} is not supported; connect with RuntimeConnection.forTcp`);
}

/** The rpc object: nested plain objects with a function at every path of `paths` (path -> wire name). */
function rpcObject(paths, call) {
  const root = {};
  for (const [p, wire] of Object.entries(paths)) {
    const keys = p.split(".");
    let node = root;
    for (const k of keys.slice(0, -1)) node = node[k] ??= {};
    node[keys.at(-1)] = (params) => call(wire, params);
  }
  return root;
}

/** Options as the runtime gets them (see the header). */
function wireOptions(options, { resume }) {
  const asFlags = (value) => {
    if (typeof value === "function") return true;
    if (Array.isArray(value)) return value.map(asFlags);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, asFlags(v)]));
    return value;
  };
  const { permissions, events, interaction, ...rest } = options;
  return {
    ...asFlags(rest),
    permissions: asFlags({ request: resume ? true : Boolean(permissions?.onRequest), sandbox: permissions?.sandbox, mode: permissions?.mode }),
    events: asFlags({ streaming: events?.streaming, includeSubAgentStreamingEvents: events?.includeSubAgentStreamingEvents ?? true }),
    // the real SDK names the user-input handler requestUserInput (client.js, create and resume)
    // and the exit-plan-mode handler requestExitPlanMode (sent here only when it is given: see the header)
    ...(interaction
      ? {
          interaction: asFlags({
            ...withoutKey(withoutKey(interaction, "onUserInputRequest"), "onExitPlanModeRequest"),
            requestUserInput: Boolean(interaction.onUserInputRequest),
            ...(interaction.onExitPlanModeRequest ? { requestExitPlanMode: true } : {}),
          }),
        }
      : {}),
  };
}
const withoutKey = (o, key) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

class Connection {
  constructor(socket, onEvent, onClose, onRequest = null) {
    this.socket = socket;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    this.onRequest = onRequest; // (method, params) => result: the requests of the runtime (see the header)
    const lines = [];
    let draining = false;
    const drain = () => {
      const line = lines.shift();
      if (line === undefined) {
        draining = false;
        return;
      }
      this.handle(line, onEvent);
      setImmediate(drain);
    };
    // readline passes the socket's errors on (ECONNRESET when the runtime dies): the close below reports them
    createInterface({ input: socket }).on("error", () => {}).on("line", (line) => {
      lines.push(line);
      if (!draining) {
        draining = true;
        setImmediate(drain);
      }
    });
    socket.on("error", () => {}); // reported as a close
    socket.on("close", () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error("Connection is disposed.")); // the real text ([run])
      this.pending.clear();
      onClose();
    });
  }
  handle(line, onEvent) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === "session.event") return onEvent(msg.params);
    if (msg.method && msg.id != null) return this.serve(msg);
    const waiting = this.pending.get(msg.id);
    if (!waiting) return;
    this.pending.delete(msg.id);
    if (msg.error) waiting.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code, data: msg.error.data }));
    else waiting.resolve(msg.result);
  }
  /** A request of the runtime, answered as vscode-jsonrpc answers one (see the header); the answer may come late. */
  serve(msg) {
    const reply = (answer) => {
      if (!this.closed) this.socket.write(JSON.stringify({ id: msg.id, ...answer }) + "\n");
    };
    Promise.resolve()
      .then(() => {
        if (!this.onRequest) throw Object.assign(new Error(`Unhandled method ${msg.method}`), { code: -32601 });
        return this.onRequest(msg.method, msg.params);
      })
      .then(
        (result) => reply({ result: result ?? null }),
        (e) => reply({ error: e?.code === -32601 ? { code: -32601, message: e.message } : { code: -32603, message: `Request ${msg.method} failed with message: ${e?.message ?? e}` } }),
      );
  }
  request(method, params) {
    if (this.closed) return Promise.reject(new Error("Connection is disposed."));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(JSON.stringify({ id, method, params: params ?? {} }) + "\n");
    });
  }
  close() {
    this.socket.end();
    this.socket.destroy();
  }
}

export class CopilotSession {
  #id;
  #call;
  #forget;
  #typed = new Map();
  #all = new Set();
  #permissionHandler;
  #userInputHandler;
  #exitPlanModeHandler;
  #disconnected = false;
  #rpc = null;

  /** @internal made by CopilotClient */
  constructor(sessionId, call, { onRequest, onEvent, forget, onUserInputRequest, onExitPlanModeRequest }) {
    this.#id = sessionId;
    this.#call = call;
    this.#forget = forget;
    this.#permissionHandler = onRequest;
    this.#userInputHandler = onUserInputRequest;
    this.#exitPlanModeHandler = onExitPlanModeRequest;
    if (onEvent) this.on(onEvent);
  }

  get sessionId() {
    return this.#id;
  }
  get rpc() {
    this.#rpc ??= rpcObject(RPC_PATHS.session, (method, params) => this.#call(method, { ...params, sessionId: this.#id }));
    return this.#rpc;
  }
  get capabilities() {
    return {};
  }
  get workspacePath() {
    return undefined;
  }

  async send(options) {
    const o = typeof options === "string" ? { prompt: options } : options;
    const params = {
      prompt: o.prompt, source: o.source, displayPrompt: o.displayPrompt, clientTurnId: o.clientTurnId, attachments: o.attachments,
      mode: o.mode, agentMode: o.agentMode, requestHeaders: o.requestHeaders,
    };
    for (const k of Object.keys(params)) if (params[k] === undefined) delete params[k];
    return (await this.#call("session.send", { sessionId: this.#id, ...params })).messageId;
  }
  async abort() {
    await this.#call("session.abort", { sessionId: this.#id });
  }
  async getEvents() {
    return (await this.#call("session.getMessages", { sessionId: this.#id })).events;
  }
  async disconnect() {
    if (this.#disconnected) return;
    const response = await this.#call("session.detach", { sessionId: this.#id });
    if (!response?.success) throw new Error(`Failed to disconnect session ${this.#id}: ${response?.error || "Unknown error"}`);
    this._markDisconnected();
  }
  async setModel(model, options = {}) {
    await this.rpc.model.switchTo({ modelId: model, ...options });
  }
  on(typeOrHandler, handler) {
    if (this.#disconnected) throw new Error("Session is disconnected");
    if (typeof typeOrHandler === "string" && handler) {
      if (!this.#typed.has(typeOrHandler)) this.#typed.set(typeOrHandler, new Set());
      this.#typed.get(typeOrHandler).add(handler);
      return () => this.#typed.get(typeOrHandler)?.delete(handler);
    }
    this.#all.add(typeOrHandler);
    return () => this.#all.delete(typeOrHandler);
  }

  /** @internal */
  _markDisconnected() {
    this.#disconnected = true;
    this.#typed.clear();
    this.#all.clear();
    this.#forget();
  }
  /** @internal one event from the runtime, in order */
  _dispatch(event) {
    if (this.#disconnected) return;
    if (event.type === "permission.requested" && !event.data?.resolvedByHook && this.#permissionHandler) this.#askHandler(event.data);
    for (const handler of this.#typed.get(event.type) ?? []) {
      try {
        handler(event);
      } catch {} // a handler's own problem, as in the real session
    }
    for (const handler of this.#all) {
      try {
        handler(event);
      } catch {}
    }
  }
  /** @internal the runtime's userInput.request for this session (session.js _handleUserInputRequest) */
  async _handleUserInputRequest(request) {
    if (this.#disconnected) throw new Error("Session is disconnected");
    if (!this.#userInputHandler) throw new Error("User input requested but no handler registered");
    return this.#userInputHandler(request, { sessionId: this.#id });
  }
  /** @internal the runtime's exitPlanMode.request for this session (session.js _handleExitPlanModeRequest) */
  async _handleExitPlanModeRequest(request) {
    if (this.#disconnected) throw new Error("Session is disconnected");
    if (!this.#exitPlanModeHandler) return { approved: true };
    return this.#exitPlanModeHandler(request, { sessionId: this.#id });
  }
  async #askHandler({ requestId, permissionRequest, promptRequest }) {
    const answer = (result) => this.rpc.permissions.handlePendingPermissionRequest({ requestId, result });
    try {
      const handled = await this.#permissionHandler(permissionRequest, { sessionId: this.#id, ...(promptRequest ? { promptRequest } : {}) });
      const result = handled?.kind === "attributed" ? handled.result : handled;
      if (result?.kind === "no-result" || this.#disconnected) return;
      await answer(result);
    } catch {
      if (this.#disconnected) return;
      await answer({ kind: "user-not-available" }).catch(() => {});
    }
  }
}

export class CopilotClient {
  /** How long events of a session nobody created on this client are held (the fake's own; tests shorten it). */
  static holdEventsMs = 30_000;
  #conn = null;
  #starting = null;
  #stopped = false;
  #sessions = new Map(); // id -> CopilotSession
  #held = new Map(); // events of a session whose create has not answered yet: id -> { events, timer }
  #models = null;
  #rpc = null;

  constructor(options = {}) {
    this.options = options;
    if (options.runtime && options.runtime.kind !== "tcp") notHere(`a runtime of kind ${options.runtime.kind}`);
  }

  get rpc() {
    if (!this.#conn) throw new Error("Client is not connected. Call start() first."); // client.js, the rpc getter
    this.#rpc ??= rpcObject(RPC_PATHS.server, (method, params) => this.#call(method, params));
    return this.#rpc;
  }

  start() {
    if (this.#conn) return Promise.resolve();
    this.#starting ??= this.#connect().catch((e) => {
      this.#starting = null;
      throw e;
    });
    return this.#starting;
  }

  async #connect() {
    const runtime = this.options.runtime;
    if (!runtime) notHere("a client without RuntimeConnection.forTcp");
    const socket = net.connect({ host: runtime.host, port: runtime.port });
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const conn = new Connection(
      socket,
      (p) => this.#event(p),
      () => {
        if (this.#conn === conn) this.#conn = null;
      },
      (method, params) => this.#serve(method, params),
    );
    let result;
    try {
      result = await conn.request("connect", { token: runtime.connectionToken, supportedTaskKinds: ["agent", "client", "shell"] });
    } catch (e) {
      conn.close();
      throw e;
    }
    const version = result?.protocolVersion;
    // the real start's words (client.js, verifyProtocolVersion), which copilot-runtime.mjs reads
    const fault =
      version === undefined
        ? `SDK protocol version mismatch: SDK supports versions ${MIN_PROTOCOL_VERSION}-${MAX_PROTOCOL_VERSION}, but server does not report a protocol version. Please update your server to ensure compatibility.`
        : version < MIN_PROTOCOL_VERSION || version > MAX_PROTOCOL_VERSION
          ? `SDK protocol version mismatch: SDK supports versions ${MIN_PROTOCOL_VERSION}-${MAX_PROTOCOL_VERSION}, but server reports version ${version}. Please update your SDK or server to ensure compatibility.`
          : null;
    if (fault) {
      conn.close();
      throw new Error(fault);
    }
    this.#conn = conn;
  }

  async #call(method, params) {
    if (!this.#conn) {
      if (this.#stopped || !this.#starting) throw new Error("Client not connected");
      await this.#starting;
    }
    if (!this.#conn) throw new Error("Client not connected");
    return this.#conn.request(method, params);
  }

  async #started() {
    if (this.#stopped) throw new Error("Client not connected");
    if (!this.#conn) await this.start();
  }

  /** A request of the runtime (see the header): userInput.request as client.js handleUserInputRequest checks it,
   *  exitPlanMode.request as its handleExitPlanModeRequest does. */
  async #serve(method, params) {
    if (method === "exitPlanMode.request") return this.#exitPlanMode(params);
    if (method !== "userInput.request") throw Object.assign(new Error(`Unhandled method ${method}`), { code: -32601 });
    if (!params || typeof params.sessionId !== "string" || typeof params.question !== "string") throw new Error("Invalid user input request payload");
    const session = this.#sessions.get(params.sessionId);
    if (!session) throw new Error(`Session not found: ${params.sessionId}`);
    return session._handleUserInputRequest({ question: params.question, choices: params.choices, allowFreeform: params.allowFreeform, requestId: params.requestId });
  }

  async #exitPlanMode(params) {
    if (!params || typeof params.sessionId !== "string" || typeof params.summary !== "string" || !Array.isArray(params.actions) || typeof params.recommendedAction !== "string") {
      throw new Error("Invalid exit plan mode request payload");
    }
    const session = this.#sessions.get(params.sessionId);
    if (!session) throw new Error(`Session not found: ${params.sessionId}`);
    return session._handleExitPlanModeRequest({ summary: params.summary, planContent: params.planContent, actions: params.actions, recommendedAction: params.recommendedAction, requestId: params.requestId });
  }

  #event({ sessionId, event }) {
    const session = this.#sessions.get(sessionId);
    if (session) return session._dispatch(event);
    // a session whose create has not been answered yet: its events wait for it, for a while
    let held = this.#held.get(sessionId);
    if (!held) {
      held = { events: [], timer: setTimeout(() => this.#held.delete(sessionId), CopilotClient.holdEventsMs) };
      held.timer.unref?.();
      this.#held.set(sessionId, held);
    }
    held.events.push(event);
  }

  #session(id, options) {
    const session = new CopilotSession(id, (m, p) => this.#call(m, p), {
      onRequest: options.permissions?.onRequest,
      onUserInputRequest: options.interaction?.onUserInputRequest,
      onExitPlanModeRequest: options.interaction?.onExitPlanModeRequest,
      onEvent: options.events?.onEvent,
      forget: () => {
        if (this.#sessions.get(id) === session) this.#sessions.delete(id);
      },
    });
    this.#sessions.set(id, session);
    return session;
  }

  async stop() {
    const errors = [];
    for (const session of [...this.#sessions.values()]) {
      try {
        await session.disconnect();
      } catch (e) {
        errors.push(e);
      }
    }
    this.#stopped = true;
    this.#conn?.close();
    this.#conn = null;
    this.#models = null;
    this.#dropHeld();
    return errors;
  }
  async forceStop() {
    this.#stopped = true;
    for (const session of [...this.#sessions.values()]) session._markDisconnected();
    this.#conn?.close();
    this.#conn = null;
    this.#dropHeld();
  }
  #dropHeld() {
    for (const { timer } of this.#held.values()) clearTimeout(timer);
    this.#held.clear();
  }

  async ping(message) {
    await this.#started();
    return this.#call("ping", { message });
  }
  async getStatus() {
    await this.#started();
    return this.#call("status.get", {});
  }
  async getAuthStatus() {
    await this.#started();
    return this.#call("auth.getStatus", {});
  }
  async listModels() {
    await this.#started();
    this.#models ??= (await this.#call("models.list", {})).models;
    return [...this.#models];
  }

  async createSession(options = {}) {
    await this.#started();
    const { sessionId } = await this.#call("session.create", wireOptions(options, { resume: false }));
    const session = this.#session(sessionId, options);
    const held = this.#held.get(sessionId);
    this.#held.delete(sessionId);
    if (held) {
      clearTimeout(held.timer);
      for (const event of held.events) session._dispatch(event);
    }
    return session;
  }
  async resumeSession(sessionId, options = {}) {
    await this.#started();
    const session = this.#session(sessionId, options); // the events of the resume reach its handlers
    try {
      await this.#call("session.resume", { ...wireOptions(options, { resume: true }), sessionId });
    } catch (e) {
      session._markDisconnected();
      throw e;
    }
    return session;
  }
  async deleteSession(sessionId) {
    await this.#started();
    const { success, error } = await this.#call("session.delete", { sessionId });
    if (!success) throw new Error(`Failed to delete session ${sessionId}: ${error || "Unknown error"}`);
    this.#sessions.get(sessionId)?._markDisconnected();
  }
  async listSessions(filter) {
    await this.#started();
    const { workingDirectory, ...rest } = filter ?? {};
    // the wire name of the class method is session.list (client.js); rpc.sessions.list is another method
    const { sessions } = await this.#call("session.list", { filter: filter ? { ...rest, cwd: workingDirectory } : undefined });
    // as the real one: times as Date, and no `name` (design 4.1, [run])
    return sessions.map(({ name, startTime, modifiedTime, ...entry }) => ({ ...entry, startTime: new Date(startTime), modifiedTime: new Date(modifiedTime) }));
  }
  async getSessionMetadata(sessionId) {
    return (await this.listSessions()).find((s) => s.sessionId === sessionId);
  }
  async getLastSessionId() {
    return (await this.listSessions())[0]?.sessionId;
  }
  onLifecycle() {
    return () => {};
  }
}
