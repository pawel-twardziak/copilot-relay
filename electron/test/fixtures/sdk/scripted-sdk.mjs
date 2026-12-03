// A fake of @microsoft/copilot-sdk 2.0.1 for tests and the UI checks: the part of its surface the app uses, spoken to
// the scripted runtime (scripted-runtime.mjs) over its TCP port, one JSON object per line. It has no dependency on the
// real SDK. The app loads it instead of the real one when COPILOT_RELAY_SDK_MODULE names this file
// (copilot-runtime.mjs, loadCopilotSdk).
//
// What it keeps of the real SDK (names and shapes from its .d.ts files):
// - RuntimeConnection.forTcp(host, port, { connectionToken }); new CopilotClient({ mode, runtime }); start() sends
//   `connect` with the token and checks the protocol version as the real start does (same error text).
// - client.rpc.* and session.rpc.* forward any method path: client.rpc.sessions.list(p) is "sessions.list",
//   session.rpc.model.switchTo(p) is "session.model.switchTo" with the session id added. The runtime answers what
//   it has; anything else fails with code -32601 and "Unhandled method <name>".
// - A failed call rejects with an Error that has the runtime's `code` (as vscode-jsonrpc's ResponseError has).
// - Messages from the runtime are handled one per macrotask, as vscode-jsonrpc does: the code that awaits an answer
//   runs before the next event reaches a handler, so an answer and the events after it keep their order.
// - Session events go to session.on(type, handler) and session.on(handler) (typed first), and to
//   options.events.onEvent, which is registered before the session is created, so the events a create sends reach it.
// - permission.requested calls options.permissions.onRequest(request, { sessionId, promptRequest }) as the real
//   session does; a result other than { kind: "no-result" } is sent with permissions.handlePendingPermissionRequest,
//   a handler that throws answers user-not-available.
// What it does not have: the other runtime connections (stdio, in-process), tools, hooks, canvases, sendAndWait,
// workflows, lifecycle events (onLifecycle registers nothing: no run saw one for a lost runtime).
import net from "node:net";
import { createInterface } from "node:readline";

const MIN_PROTOCOL_VERSION = 4;
const MAX_PROTOCOL_VERSION = 4;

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

/** A callable path: proxy.a.b(params) calls call("a.b", params). `then` is left out so that it is not a thenable. */
function methodProxy(call, path) {
  return new Proxy(function () {}, {
    get: (_, key) => (typeof key === "string" && key !== "then" ? methodProxy(call, [...path, key]) : undefined),
    apply: (_, __, [params]) => call(path.join("."), params),
  });
}

/** Options as they go to the runtime: functions (handlers) become true, so the runtime can record that one was
 *  given. */
function toWire(value) {
  if (typeof value === "function") return true;
  if (Array.isArray(value)) return value.map(toWire);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, toWire(v)]));
  return value;
}

class Connection {
  constructor(socket, onEvent, onClose) {
    this.socket = socket;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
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
    const waiting = this.pending.get(msg.id);
    if (!waiting) return;
    this.pending.delete(msg.id);
    if (msg.error) waiting.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code, data: msg.error.data }));
    else waiting.resolve(msg.result);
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
  #disconnected = false;

  /** @internal made by CopilotClient */
  constructor(sessionId, call, { onRequest, onEvent, forget }) {
    this.#id = sessionId;
    this.#call = call;
    this.#forget = forget;
    this.#permissionHandler = onRequest;
    if (onEvent) this.on(onEvent);
  }

  get sessionId() {
    return this.#id;
  }
  get rpc() {
    return methodProxy((method, params) => this.#call(method, { ...params, sessionId: this.#id }), ["session"]);
  }
  get capabilities() {
    return {};
  }
  get workspacePath() {
    return undefined;
  }

  async send(options) {
    const o = typeof options === "string" ? { prompt: options } : options;
    const params = toWire({
      prompt: o.prompt, source: o.source, displayPrompt: o.displayPrompt, clientTurnId: o.clientTurnId, attachments: o.attachments,
      mode: o.mode, agentMode: o.agentMode, requestHeaders: o.requestHeaders,
    });
    return (await this.#call("session.send", { ...params, sessionId: this.#id })).messageId;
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
  #conn = null;
  #starting = null;
  #stopped = false;
  #sessions = new Map(); // id -> CopilotSession
  #held = new Map(); // events of a session that is still being created: id -> events
  #models = null;

  constructor(options = {}) {
    this.options = options;
    if (options.runtime && options.runtime.kind !== "tcp") notHere(`a runtime of kind ${options.runtime.kind}`);
  }

  get rpc() {
    return methodProxy((method, params) => this.#call(method, params), []);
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
    const conn = new Connection(socket, (p) => this.#event(p), () => {
      if (this.#conn === conn) this.#conn = null;
    });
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

  #event({ sessionId, event }) {
    const session = this.#sessions.get(sessionId);
    if (session) return session._dispatch(event);
    // a session whose create has not been answered yet: its events wait for it
    if (!this.#held.has(sessionId)) this.#held.set(sessionId, []);
    this.#held.get(sessionId).push(event);
  }

  #session(id, options) {
    const session = new CopilotSession(id, (m, p) => this.#call(m, p), {
      onRequest: options.permissions?.onRequest,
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
    return errors;
  }
  async forceStop() {
    this.#stopped = true;
    for (const session of [...this.#sessions.values()]) session._markDisconnected();
    this.#conn?.close();
    this.#conn = null;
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
    const { sessionId } = await this.#call("session.create", toWire(options));
    const session = this.#session(sessionId, options);
    const held = this.#held.get(sessionId) ?? [];
    this.#held.delete(sessionId);
    for (const event of held) session._dispatch(event);
    return session;
  }
  async resumeSession(sessionId, options = {}) {
    await this.#started();
    const session = this.#session(sessionId, options); // the events of the resume reach its handlers
    try {
      await this.#call("session.resume", { ...toWire(options), sessionId });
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
    const { sessions } = await this.#call("sessions.list", filter ? { filter: { ...rest, cwd: workingDirectory } } : {});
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
