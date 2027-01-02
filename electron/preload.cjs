// Exposes a narrow API to the sandboxed renderer.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

const call = async (channel, ...args) => {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const on = (channel) => (fn) => {
  const listener = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld("api", {
  listSessions: () => call("sessions:list"),
  // { sessions, complete }: complete is false when Copilot had more pages than main fetches
  listSessionsChecked: () => call("sessions:listChecked"),
  // fields: { cwd, name, tier, agent, model, effort, own, command } (see main's sessions:new). own: the session's own
  // part of its system prompt (see electron/session-prompts.mjs); command: its own Copilot command, "" for the
  // Settings command; name, tier, agent, model, effort: "" for none (the Settings tier, the default model);
  // parentSessionId (optional): the new session becomes a sub-session of it
  newSession: (fields) => call("sessions:new", fields),
  // restart: the user asked for this start (a Setup save, the reopen of a dead view), see main's sessions:open
  openSession: (sessionId, cwd, replayId, restart) => call("sessions:open", sessionId, cwd, replayId, restart === true),
  // source: "app" (typed here), "human" (relay web GUI) or "relay" (another session) – see sessions:prompt
  // meta: { seq, first, origin } for a prompt of a reply-fallback chain (see fallbackNote), else omitted
  // options: { steer: true } for a message typed during a turn, to Copilot's own queue (Settings option, task 4.7).
  // Answers "end_turn", "cancelled", another stop reason, or "unread" (cancelled before Copilot took the message)
  prompt: (sessionId, text, source = "relay", meta, options) => call("sessions:prompt", sessionId, text, source, meta, options),
  relayRename: (sessionId, name) => call("relay:rename", sessionId, name),
  // the Copilot session's title (Copilot's /rename), not the relay name
  renameSession: (sessionId, name) => call("sessions:rename", sessionId, name),
  // number of user messages recorded in the Copilot session history
  userMessages: (sessionId) => call("sessions:userMessages", sessionId),
  // times (ms) of the recorded messages: { users: in order, agents: by messageId }, see electron/history.mjs
  messageTimes: (sessionId) => call("sessions:messageTimes", sessionId),
  searchSessions: (query, ids) => call("sessions:search", query, ids),
  cancel: (sessionId) => call("sessions:cancel", sessionId),
  closeSession: (sessionId) => call("sessions:close", sessionId),
  // target: { ordinal, text, where } – the message to cut at, see electron/history.mjs
  countFrom: (sessionId, target) => call("sessions:countFrom", sessionId, target),
  forkSession: (sessionId, target) => call("sessions:fork", sessionId, target),
  // opts: { requests } – the delegation requests of the turns the cut removes (an SDK session cut in place drops them)
  truncateSession: (sessionId, target, opts) => call("sessions:truncate", sessionId, target, opts),
  // removes the whole session from disk (closes it first)
  deleteSession: (sessionId) => call("sessions:delete", sessionId),
  // the options after it; a model switch Copilot asks to confirm: { configOptions, confirm } (task 4.1)
  setConfig: (sessionId, configId, value) => call("sessions:setConfig", sessionId, configId, value),
  // the answer to that question ("compact" | "long_context" | "cancel"): { applied | cancelled | refused | confirm |
  // stopped, configOptions }, or null when it is not open any more
  confirmModelSwitch: (sessionId, confirmId, decision) => call("sessions:confirmModelSwitch", sessionId, confirmId, decision),
  // the session's MCP servers connect again (SDK sessions; refused during a turn): the list follows mcp_servers_update
  mcpReload: (sessionId) => call("sessions:mcpReload", sessionId),
  // closes the session for a restart with the new context window; the caller reopens it
  setContextTier: (sessionId, value) => call("sessions:setContextTier", sessionId, value),
  // { own, defaultPart, childPart, isChild, command, settingsCommand }: the parts of the session's prompt, its own
  // Copilot command and the one from Settings
  getPrompt: (sessionId) => call("sessions:getPrompt", sessionId),
  // a new own part and Copilot command ("" = the Settings command):
  // { refused } | { unchanged: true } | { reopen: true } (closed for the restart; the caller reopens it)
  setPrompt: (sessionId, own, command = "") => call("sessions:setPrompt", sessionId, own, command),
  // feedback: the text of "Reject with feedback" (sent with the reject option only); absent for every other answer
  answerPermission: (sessionId, reqId, optionId, feedback) => call("permission:answer", sessionId, reqId, optionId, feedback),
  // a question of the agent: answer { answer, wasFreeform }, or null to cancel it; false when it is no longer open
  answerQuestion: (sessionId, reqId, answer) => call("question:answer", sessionId, reqId, answer),
  // a plan-mode exit request: decision { approved: true, selectedAction } or { approved: false, feedback? }, or null to
  // cancel it; false when it is no longer open
  answerPlanExit: (sessionId, reqId, decision) => call("planExit:answer", sessionId, reqId, decision),
  // the session's credit limit and its card as they are now: the view of session:limit, { rev, limit, card }
  getCreditLimit: (sessionId) => call("limit:get", sessionId),
  // the session's credit limit: a number, or null for none → the view after it; rejects with the runtime's refusal
  setCreditLimit: (sessionId, value) => call("limit:set", sessionId, value),
  // the answer to the card of a reached limit: "continue" (only after a raise) or "stop" → the view after it, or
  // false when none is open. After "stop" it has the stopped card, or none when the limit was raised already, and
  // session:limit comes with it too; "continue" sends no event: the window starts `Continue.` first, then applies it
  limitAnswer: (sessionId, answer) => call("limit:answer", sessionId, answer),
  // a delivered report or notice has started its prompt: the broker may forget it
  // outcome: "discarded" when the app drops it, absent = "taken"
  relayAck: (sessionId, id, outcome) => call("relay:ack", sessionId, id, outcome),
  // the communication log of the tree: { root, keys, events, peers } | { unsupported: true } (older broker) | { error }
  getComms: (sessionId) => call("comms:get", sessionId),
  // the stored text of one event: { text } | { error }
  getCommsText: (sessionId, id) => call("comms:text", sessionId, id),
  onCommsEvent: on("comms:event"),
  answerDelegation: (requestId, approved, own, command, fields) => call("delegation:answer", requestId, approved, own, command, fields),
  // the broker's sub-session links ({ key: "cli:<id>", parent, name, task, createdAt, reported, parentDeleted, online,
  // busy }): the cached snapshot at once, the fresh one follows through onLinks
  getLinks: () => call("links:get"),
  // the per-session approval switch for replies from sub-sessions
  getHoldReplies: (sessionId) => call("held:get", sessionId),
  getFallbackApproval: (sessionId) => call("fallback:getApproval", sessionId),
  setFallbackApproval: (sessionId, on) => call("fallback:setApproval", sessionId, on),
  // the reply fallback (electron/fallback.mjs). origin: { kind: "relay", fromKey, fromName } | { kind: "owner" } | null;
  // the note for a chain's first prompt, or null when the session can answer with the relay tools
  fallbackNote: (sessionId, origin) => call("fallback:note", sessionId, origin),
  // the chain's last prompt returned: main forwards its last reply, or offers it (onRelayFallback)
  fallbackChainEnded: (sessionId, seq) => call("fallback:chainEnded", sessionId, seq),
  // Send (true) or Don't send (false) on a card: { result } | { old: true } | {} (not sent) | null (answered already)
  fallbackAnswer: (sessionId, id, send) => call("fallback:answer", sessionId, id, send),
  // the session's pending forwards [{ id, toName, kind, text }], for its view when it opens again
  fallbackList: (sessionId) => call("fallback:list", sessionId),
  // { [sessionId]: { noRelay, pending } } for the sidebar and the communication panel
  fallbackSummary: () => call("fallback:summary"),
  setHoldReplies: (sessionId, kind, on) => call("held:set", sessionId, kind, on),
  // keys are "cli:<sessionId>": removed from the tree by the user / no longer in Copilot's session list
  forgetLinks: (keys) => call("links:forget", keys),
  reportMissing: (keys) => call("links:missing", keys),
  // the user's answer to a reopen card; reason "missing" when the target session no longer exists
  answerReopen: (sessionId, requestId, approved, reason) => call("reopen:answer", sessionId, requestId, approved, reason),
  // the user's answer to a link card (adopt_session, release_session): { result, text }, or false when no longer pending
  answerLink: (sessionId, requestId, approved) => call("link:answer", sessionId, requestId, approved),
  // the user's answer to an action card (close, pin, unpin, delete): { result, text }, or false when no longer pending
  answerAction: (sessionId, requestId, approved) => call("action:answer", sessionId, requestId, approved),
  // what came of an approved action, for the session that asked (text is never empty); false when the broker dropped it
  actionDone: (sessionId, requestId, ok, text) => call("action:done", sessionId, requestId, ok, text),
  pickDir: (title, defaultPath) => call("dialog:pickDir", title, defaultPath),
  pickFile: (title, defaultPath) => call("dialog:pickFile", title, defaultPath),
  // Copilot hooks (electron/hook-store.mjs). root: null for all repositories, or one of the last hooksScopes answer (the
  // git roots of the known folders). hooksList → { file, rev, error, hooks, foreign, events }; hooksOthers → { hooks:
  // [{ event, origin, source, enabled }], warnings, errors, failed: null | text }. The writes take the `rev` of the list
  // they are based on and answer { id } (hooksSave) or {}, or { changed: true, message } when the file changed on disk
  // since (nothing written: read the list again)
  hooksScopes: () => call("hooks:scopes"),
  hooksList: (root) => call("hooks:list", root),
  hooksOthers: (root) => call("hooks:others", root),
  hooksSave: (root, input, rev) => call("hooks:save", root, input, rev),
  hooksDelete: (root, id, rev) => call("hooks:delete", root, id, rev),
  hooksSetEnabled: (root, id, on, rev) => call("hooks:setEnabled", root, id, on, rev),
  // an open session could not read the changed hooks { sessionId, message }: they apply to new sessions
  onHooksReloadFailed: on("hooks:reloadFailed"),
  // the Settings "Relay broker" section: status = the restart snapshot + working sessions + broker-web sessions
  brokerStatus: () => call("broker:status"),
  brokerRestart: (repo) => call("broker:restart", repo),
  onBrokerRestart: on("broker:restart"),
  // the cache keeper (electron/cache-keeper-runner.mjs): held = the queue or message box holds text; notNow = no pings
  // and no compaction for this pause; optOut = the per-session switch; keeperGet → { optedOut, state }
  keeperHeld: (sessionId, held) => call("keeper:held", sessionId, held),
  keeperNotNow: (sessionId) => call("keeper:notNow", sessionId),
  keeperOptOut: (sessionId, off) => call("keeper:optOut", sessionId, off),
  keeperGet: (sessionId) => call("keeper:get", sessionId),
  // { sessionId, phase ("off" | "idle" | "pinging" | "countdown" | "compacting" | "done"), pingsSent, pings, compactAt }
  onKeeperState: on("keeper:state"),
  getSettings: () => call("settings:get"),
  setSettings: (s) => call("settings:set", s),
  openPath: (p) => call("shell:openPath", p),
  copy: (text) => call("clipboard:write", text),
  openLink: (cwd, target) => call("open:link", cwd, target),
  // which of the mentioned paths (relative to base, or null) are existing files
  checkFiles: (base, candidates) => call("files:check", base, candidates),
  // text of a clicked file link: { notText } | { outside, path } until confirmed | { path, name, text?, tier, size, mtimeMs }
  readFile: (baseCwd, target, opts) => call("files:read", baseCwd, target, opts),
  // watch the file on show (a path files:read returned; null stops); onFileChanged gets the changed path
  watchFile: (p) => call("files:watch", p),
  onFileChanged: on("files:changed"),
  // editing a file (a path files:read returned), see electron/file-edit.mjs: editFile starts an edit ({ base: { id, text } }
  // or { refused }), peekFile compares the disk with a base, refreshEdit merges the disk's changes into the text,
  // saveFile writes it (confirmed: the token of a "deleted" or "not-text" answer), endEdit drops the edit's bases
  editFile: (p) => call("files:edit", p),
  peekFile: (p, baseId) => call("files:peek", p, baseId),
  refreshEdit: (p, text, baseId) => call("files:refresh-edit", p, text, baseId),
  saveFile: (p, text, baseId, confirmed) => call("files:save", p, text, baseId, confirmed),
  endEdit: (p) => call("files:edit-end", p),
  // the names of the files with unsaved changes, at every change: main asks before the page goes
  unsavedFiles: (names) => call("files:unsaved", names),
  // one folder of a session folder (electron/file-tree.mjs): { real, entries } | { network } | { skipped } (automatic)
  treeRead: (cwd, rel, opts) => call("tree:read", cwd, rel, opts),
  // git's states below it: { files: { rel: { state, root, path } }, ignored, error }; repos: rels of folders with a .git
  treeStatus: (cwd, repos) => call("tree:status", cwd, repos),
  // the changes browser (electron/repo-changes.mjs): { repos, loose, opened, quiet, error, signature } of a session
  // (rels: folders with a .git below its folder), that signature alone as of now, a file's commits since the start
  // point, one diff (version "uncommitted" or a commit sha), adding a repository by a folder dialog (null when
  // cancelled, else { root } or { message }) and removing one;
  // changesOpened records a file opened from a link (its real path), changesForgetOpened takes it off the list;
  // changesSearch looks for text in listed files ([root, rel] each), see electron/changes-search.mjs
  changesList: (sessionId, cwd, rels) => call("changes:list", sessionId, cwd, rels),
  changesSignature: (sessionId, cwd, rels) => call("changes:signature", sessionId, cwd, rels),
  changesCommits: (sessionId, root, rel) => call("changes:commits", sessionId, root, rel),
  changesDiff: (sessionId, root, rel, version, cwd) => call("changes:diff", sessionId, root, rel, version, cwd),
  changesSearch: (sessionId, query, items, cwd) => call("changes:search", sessionId, query, items, cwd),
  changesAdd: (sessionId) => call("changes:add", sessionId),
  changesRemove: (sessionId, root) => call("changes:remove", sessionId, root),
  changesOpened: (sessionId, p) => call("changes:opened", sessionId, p),
  changesForgetOpened: (sessionId, p) => call("changes:forget-opened", sessionId, p),
  buildInfo: () => call("app:build-info"),
  storage: () => call("storage:get"),
  openPastes: () => call("storage:openPastes"),
  clearPastes: () => call("storage:clearPastes"),
  imageConfig: () => call("images:config"),
  // a chat image as a data: URL; { outside } for a local file outside the session/paste folders unless clicked
  loadImage: (cwd, src, opts) => call("images:load", cwd, src, opts),
  savePastedImage: (bytes, mime) => call("paste:saveImage", bytes, mime),
  // real path of a File from paste / drag & drop ("" for in-memory data such as a copied screenshot)
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  jobsList: () => call("jobs:list"),
  jobsSave: (input) => call("jobs:save", input),
  jobsDelete: (id) => call("jobs:delete", id),
  jobsSetEnabled: (id, on) => call("jobs:setEnabled", id, on),
  jobsRunNow: (id) => call("jobs:runNow", id),
  jobsRuns: (jobId) => call("jobs:runs", jobId),
  jobsRun: (jobId, runId) => call("jobs:run", jobId, runId),
  jobsPreview: (expr) => call("jobs:previewSchedule", expr),
  onJobsChanged: on("jobs:changed"),
  onJobRunFinished: on("jobs:runFinished"),
  onJobOpenRun: on("jobs:openRun"),
  onUpdate: on("session:update"),
  onActivity: on("session:activity"),
  onReplayed: on("session:replayed"),
  onPermission: on("session:permission"),
  // a question of the agent { sessionId, reqId, question, choices, allowFreeform, toolCall }, and its end
  // { sessionId, reqId, reason } ("cancelled" by a Stop, "ended" by Copilot)
  onQuestion: on("session:question"),
  onQuestionDone: on("session:questionDone"),
  // a plan-mode exit request { sessionId, reqId, summary, planContent, actions, recommendedAction, toolCall }, and its
  // end { sessionId, reqId, reason } (as a question's)
  onPlanExit: on("session:planExit"),
  onPlanExitDone: on("session:planExitDone"),
  onExit: on("session:exit"),
  onUsage: on("usage:update"),
  onQuota: on("quota:update"),
  // the New session dialog's lists for a folder and a command: { models, agents, defaultModel, warning? }
  startLists: (cwd, command) => call("start:lists", cwd, command),
  quotaGet: (opts) => call("quota:get", opts),
  onNotice: on("session:notice"),
  // a session's turns wait for its local model, or run again { sessionId, held, modelId, name }
  onHold: on("session:hold"),
  // the session's credit limit and the card of a reached one { sessionId, rev, limit, card: null | { status
  // ("open" | "stopped"), kind ("cut" | "finished"), limit, used, raised, from, chain } }, see electron/credit-limit.mjs.
  // rev grows with every change: a view older than one already applied is to be ignored
  onLimit: on("session:limit"),
  onRelayMessage: on("relay:message"),
  onRelayStatus: on("relay:status"),
  // a forward waiting for approval { sessionId, id, toName, kind, text, old?, error? }; one sent { sessionId, toName, kind, result }
  onRelayFallback: on("relay:fallback"),
  onRelayFallbackSent: on("relay:fallbackSent"),
  // a session's agent gained or lost its relay tools { sessionId, noRelay }; the count of its waiting forwards changed { sessionId, count }
  onFallbackState: on("fallback:state"),
  onFallbackPending: on("fallback:pending"),
  onDelegationRequest: on("delegation:request"),
  onDelegationCreated: on("delegation:created"),
  onDelegationClosed: on("delegation:closed"),
  onLinks: on("links:update"),
  // { sessionId (the sender), requestId, targetSessionId, targetName, fromName, previews }
  onReopenRequest: on("reopen:request"),
  // { sessionId (the parent that asked), requestId, kind ("adopt" | "release"), childSessionId, childName, childCwd, parentName, task }
  onLinkRequest: on("link:request"),
  // { sessionId (the session that asked), requestId, op ("close" | "pin" | "unpin" | "delete"), targetSessionId, targetName, self, callerName }
  onActionRequest: on("action:request"),
  // { sessionId (the session whose input field gets the text), text }
  onInsertInput: on("input:insert"),
});
